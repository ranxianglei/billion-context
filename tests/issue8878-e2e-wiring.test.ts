/**
 * #8878 — end-to-end wiring test (reviewer MAJOR-4): drives the REAL host
 * sequence planTurn → repairResponsesAssistantOrdering → stampEgressRids →
 * finalizeTurn → recordEgressTurn over a conversation where the ordering
 * repair inserts a Responses turn separator, and pins the owner's invariant
 * end-to-end: every recorded row carries exactly ONE leading <acp> tag whose
 * rid IS the row's flow rid, and the kernel-rendered ref is that same number.
 *
 * The primitive test (issue8878-two-phase-ref.test.ts) pins the stamp/record
 * seam itself; THIS test pins the wiring that feeds it. If someone moves the
 * restamp ahead of the separator insertion, drops the finalizeTurn, feeds the
 * record a different conversation than the one that was stamped, or passes
 * different systemText/flags than the stamp used, the numbers diverge here
 * even though the primitive seam still "passes" — which is exactly the blind
 * spot the review flagged.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createCore, createInitialState, defaultConfig, refToIndex } from "acp-kernel";
import type { CoreMessage } from "acp-kernel";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import {
    recordEgressTurn,
    LEADING_ACP_TAG_RE,
    type EgressOpLogStore,
} from "../src/storage/egress-record.ts";
import { stampEgressRids } from "../src/server/egress-lane-io.ts";
import { repairResponsesAssistantOrdering } from "../src/server/responses-ordering.ts";
import { RESPONSES_TURN_SEPARATOR } from "../src/server/responses-separator.ts";

process.env.BILI_PERSIST_ZSTD = "0";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-8878-e2e-"));
process.env.BILI_CONFIG_FILE = path.join(dir, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_TEST_FORCE_FULL_DDL = "1";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";

setRegistryForTest({});
function openStore(): EgressOpLogStore {
    const s = new SessionStore({ dir: path.join(dir, "sessions"), enabled: true, debounceMs: 15 });
    _setStoreForTest(s);
    const st = s.egressOpLogStore();
    assert.ok(st, "unified egress op-log store present");
    return st;
}

const M = (
    id: string,
    text: string,
    role: "user" | "assistant" = "user",
    contentType: CoreMessage["contentType"] = "text",
): CoreMessage => ({ id, role, contentType, text });

let now = 1_000;

test("#8878 e2e: the full host sequence keeps ref == ledgerSeq == flow rid with a separator in the middle", () => {
    const st = openStore();
    const sid = "s-8878-e2e";
    const core = createCore();
    const config = defaultConfig(100_000);

    // Turn 1 seeds the ledger: u1/a1 enter at rids 1/2 (system row takes 0).
    recordEgressTurn({
        store: st,
        sessionId: sid,
        prev: st.egressStateView(sid),
        baseSeq: st.egressStateMaxSeq(sid),
        conversation: [M("u1", "q1"), M("a1", "a1 body", "assistant")],
        systemText: "SYS",
        nowMs: (now += 1_000),
        armed: false,
    });

    // Turn 2's client view: the two existing rows plus two NEW assistant rows,
    // the second a reasoning tail. The trailing reasoning after a message run
    // is what makes repairResponsesAssistantOrdering mint a turn separator
    // (responses-ordering.ts:193 — reasoning with phase>0), exactly the shape
    // a fold produces (#564).
    const input: CoreMessage[] = [
        M("u1", "q1"),
        M("a1", "a1 body", "assistant"),
        M("a2", "a2 body", "assistant"),
        M("a3", "thinking", "assistant", "reasoning"),
    ];

    // Phase 1 — planTurn decides the visible set WITHOUT minting refs.
    let state = createInitialState();
    const plan = core.planTurn({
        messages: input,
        state,
        config,
        tokenCount: 0,
        renderTags: "text-plus-tool-result",
    });
    state = plan.state;

    // Host transforms would run here (absorb/summaries); the ordering repair
    // then inserts the separator on the folded view.
    const ordered = repairResponsesAssistantOrdering(plan.messages, input);
    assert.equal(ordered.slots.length, 1, "the ordering repair minted exactly one separator slot");
    assert.equal(ordered.slots[0].id, "acp_turn_sep_1");
    let processed: CoreMessage[] = ordered.messages;
    assert.ok(
        processed.some((m) => m.id === "acp_turn_sep_1"),
        "the separator sits in the final view between a2 and a3",
    );

    // Phase 2a — restamp on the FINAL view (separator included), the same
    // conversation and systemText the record will see.
    const restamped = stampEgressRids(st, sid, processed, "SYS");
    const sepStamp = (restamped as Array<CoreMessage & { ledgerSeq?: number }>).find(
        (m) => m.id === "acp_turn_sep_1",
    );
    const a3Stamp = (restamped as Array<CoreMessage & { ledgerSeq?: number }>).find(
        (m) => m.id === "a3",
    );
    assert.equal(sepStamp?.ledgerSeq, 4, "the separator occupies flow number 4");
    assert.equal(a3Stamp?.ledgerSeq, 5, "a3 — behind the separator — is stamped 5, not 4");

    // Phase 2b — finalizeTurn mints refs FROM those ledgerSeqs and renders.
    const finalized = core.finalizeTurn({
        messages: restamped as CoreMessage[],
        state,
        config,
        renderTags: "text-plus-tool-result",
        contentStore: plan.contentStore,
        tokenCount: 0,
    });
    state = finalized.state;

    // The registry ref IS the direct display of the flow number.
    assert.equal(finalized.state.messageRefs.byRaw["u1"], "m00001");
    assert.equal(finalized.state.messageRefs.byRaw["a1"], "m00002");
    assert.equal(finalized.state.messageRefs.byRaw["a2"], "m00003");
    assert.equal(
        finalized.state.messageRefs.byRaw["a3"],
        "m00005",
        "a3's ref skips the separator's ledgerSeq slot",
    );
    assert.equal(
        finalized.state.messageRefs.byRaw["acp_turn_sep_1"],
        undefined,
        "the separator is never a citable message — no ref",
    );

    // The separator stays byte-clean in the kernel output (no tag), so the
    // single-user-run sidecar branch still emits the canonical carrier.
    const sepMsg = finalized.messages.find((m) => m.id === "acp_turn_sep_1");
    assert.ok(sepMsg, "separator survived finalizeTurn");
    assert.equal(sepMsg!.text, RESPONSES_TURN_SEPARATOR, "separator text carries no acp tag");

    // The rendered tag on a citable row holds the ledgerSeq-derived ref —
    // what the model sees IS the flow number.
    const a2Msg = finalized.messages.find((m) => m.id === "a2");
    assert.match(a2Msg!.text!, />m00003<\/acp>/, "a2's rendered tag holds its flow-number ref");

    // Record — the SAME finalized conversation the finalizeTurn saw, with the
    // same systemText the restamp used.
    const recorded = recordEgressTurn({
        store: st,
        sessionId: sid,
        prev: st.egressStateView(sid),
        baseSeq: st.egressStateMaxSeq(sid),
        conversation: finalized.messages,
        systemText: "SYS",
        nowMs: (now += 1_000),
        armed: false,
    });

    // The owner's invariant, per row: exactly ONE leading acp tag, and the
    // tag's rid IS the row's flow rid. The pre-#8878 bug showed TWO divergent
    // tags (the record-time canonical rid + the kernel's pre-separator ref);
    // a second tag anywhere below fails this loop.
    let addressable = 0;
    for (const row of recorded) {
        if (typeof row.rid !== "number" || row.rid < 1) continue; // system row (rid 0) is not addressable
        addressable++;
        const rec = JSON.parse(row.bytes) as { text?: string };
        const text = rec.text ?? "";
        const tagCount = (text.match(/\x3cacp\b/g) ?? []).length;
        assert.equal(
            tagCount,
            1,
            `row ${row.msgid} (rid ${row.rid}) carries exactly one acp tag — got ${tagCount}`,
        );
        const m = LEADING_ACP_TAG_RE.exec(text);
        assert.ok(m, `row ${row.msgid} (rid ${row.rid}) has a leading acp tag`);
        assert.equal(
            refToIndex(m![1]),
            row.rid,
            `row ${row.msgid}: its tag's rid (${m![1]}) IS its flow rid (${row.rid})`,
        );
    }
    assert.ok(addressable >= 5, `all five rows are addressable in the view (saw ${addressable})`);

    // The row behind the separator landed at the number the restamp predicted.
    const a3Row = recorded.find((r) => r.msgid === "a3");
    assert.ok(a3Row, "a3 recorded");
    assert.equal(a3Row!.rid, 5, "a3's flow rid == its stamped ledgerSeq == its ref m00005");
    const sepRow = recorded.find((r) => r.msgid === "acp_turn_sep_1");
    assert.ok(sepRow, "separator recorded");
    assert.equal(sepRow!.rid, 4, "the separator occupies its own flow rid");
});