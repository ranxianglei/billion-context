/**
 * #8878 — two-phase kernel split: the flow rid and the model-visible ref must
 * be the SAME number.
 *
 * The bug: the Responses turn separator (acp_turn_sep_*) is inserted by the
 * host AFTER the kernel has run, so a prospective stamp taken on the PRE-separator
 * view numbers the new rows differently from the record diff taken on the
 * POST-separator view (the separator occupies a rid and shifts every row behind
 * it). With #8863's record-time citation stamper that mismatch becomes two
 * divergent <acp> tags on the same message; the gate stub reads the first (the
 * ledger rid) to anchor a compress and the kernel anchors on the registry ref →
 * "known but dead", the fold never lands (IC-CB / IR-CB A2/A3 red).
 *
 * The fix: restamp (stampEgressRids) runs on the FINAL view — the kernel output
 * WITH the separators already inserted — so the stamp and the record diff see the
 * same conversation and mint the same rids. finalizeTurn (kernel assignRefs) then
 * reads those ledgerSeqs, so registry ref == ledgerSeq == flow rid by construction.
 *
 * These tests pin the invariant at the stamp/record seam (the place the two
 * numbers diverge): stamping the separator-bearing view is what makes the record's
 * rids predictable; stamping the pre-separator view is what broke it.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { recordEgressTurn, type EgressOpLogStore, type EgressSourceMsg } from "../src/storage/egress-record.ts";
import { stampEgressRids } from "../src/server/egress-lane-io.ts";

process.env.BILI_PERSIST_ZSTD = "0";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-8878-"));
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

const M = (id: string, text: string, role: "user" | "assistant" = "user", contentType = "text") =>
    ({ id, role, contentType, text }) as EgressSourceMsg;
/** The exact separator the Responses ordering repair inserts (responses-separator.ts). */
const SEP = (n: number) =>
    ({ id: `acp_turn_sep_${n}`, role: "user", contentType: "text", text: "[The exchange between these two assistant turns was compressed.]" }) as EgressSourceMsg;

let now = 1_000;
function turn(st: EgressOpLogStore, sid: string, msgs: EgressSourceMsg[]): void {
    recordEgressTurn({
        store: st,
        sessionId: sid,
        prev: st.egressStateView(sid),
        baseSeq: st.egressStateMaxSeq(sid),
        conversation: msgs,
        systemText: "SYS",
        nowMs: (now += 1_000),
        armed: false,
    });
}

/**
 * The shared shape: two rows already in the ledger (u1/a1 → rids 1/2 under the
 * system carrier's 0), then a NEW user/assistant pair. On the final view a turn
 * separator sits between them, exactly as repairResponsesAssistantOrdering would
 * place it between two adjacent assistant runs after a fold.
 */
function buildViews() {
    const preSep = [M("u1", "q1"), M("a1", "a1", "assistant"), M("u2", "q2"), M("a2", "a2", "assistant")];
    const withSep = [M("u1", "q1"), M("a1", "a1", "assistant"), M("u2", "q2"), SEP(1), M("a2", "a2", "assistant")];
    return { preSep, withSep };
}

test("#8878 regression: stamping the PRE-separator view while the record runs on the POST-separator view splits the rid (the bug #8863 made visible)", () => {
    const st = openStore();
    const sid = "s-8878-bug";
    turn(st, sid, [M("u1", "q1"), M("a1", "a1", "assistant")]);
    const { preSep, withSep } = buildViews();

    // Master's ordering: the prospective stamp runs on the kernel input, which
    // still has NO separator (the host inserts it only after the kernel returns).
    const stamped = stampEgressRids(st, sid, preSep as never, "SYS") as Array<EgressSourceMsg & { ledgerSeq?: number }>;
    const ledgerA2 = stamped.find((m) => m.id === "a2")?.ledgerSeq;

    // The record then diffs the FINAL view — separator included — so the separator
    // takes a rid and pushes a2 one place higher than the stamp predicted.
    const recorded = recordEgressTurn({
        store: st,
        sessionId: sid,
        prev: st.egressStateView(sid),
        baseSeq: st.egressStateMaxSeq(sid),
        conversation: withSep,
        systemText: "SYS",
        nowMs: (now += 1_000),
        armed: false,
    });
    const ridA2 = recorded.find((r) => r.msgid === "a2")?.rid;

    assert.equal(ledgerA2, 4, "the pre-separator stamp predicts a2 = rid 4");
    assert.equal(ridA2, 5, "the post-separator record actually assigns a2 = rid 5 (the separator took 4)");
    assert.notEqual(ledgerA2, ridA2, "the two numbers diverge — this is the #8878 split");
});

test("#8878 fix: restamping the POST-separator (final) view makes the record's rid equal the stamped ledgerSeq", () => {
    const st = openStore();
    const sid = "s-8878-fix";
    turn(st, sid, [M("u1", "q1"), M("a1", "a1", "assistant")]);
    const { withSep } = buildViews();

    // The fix: the host restamps on the FINAL view — separators already inserted —
    // so the stamp and the record diff run over the identical conversation.
    const stamped = stampEgressRids(st, sid, withSep as never, "SYS") as Array<EgressSourceMsg & { ledgerSeq?: number }>;
    const ledgerA2 = stamped.find((m) => m.id === "a2")?.ledgerSeq;
    const ledgerSep = stamped.find((m) => m.id === "acp_turn_sep_1")?.ledgerSeq;

    const recorded = recordEgressTurn({
        store: st,
        sessionId: sid,
        prev: st.egressStateView(sid),
        baseSeq: st.egressStateMaxSeq(sid),
        conversation: withSep,
        systemText: "SYS",
        nowMs: (now += 1_000),
        armed: false,
    });
    const ridA2 = recorded.find((r) => r.msgid === "a2")?.rid;
    const ridSep = recorded.find((r) => r.msgid === "acp_turn_sep_1")?.rid;

    assert.equal(ledgerSep, 4, "the separator is stamped at rid 4");
    assert.equal(ledgerA2, 5, "a2 is stamped at rid 5");
    assert.equal(ridSep, 4, "the record assigns the separator rid 4");
    assert.equal(ridA2, 5, "the record assigns a2 rid 5");
    assert.equal(ledgerA2, ridA2, "stamped ledgerSeq == flow rid — the two numbers agree");
    assert.equal(ledgerSep, ridSep, "the separator's ledgerSeq == its flow rid too");
});