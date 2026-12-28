/**
 * #8153 × #8098 (PR review, egress interaction): the line-form retirement
 * rewrites an AGED successful compress pair in place (the call's args and
 * the receipt become recall-pointer stubs — the rows STAY, the bytes
 * change). The egress plane's D-gate exemption (f) only covers the
 * kernel-HIDDEN shape (rows D'ing out); the stub shape reaches the ledger
 * FREEZE instead: same wire id + same (role, type) + drifted content →
 * the ledger bytes win, the drift is dropped, and NO U op is emitted — so
 * the U-gate's "non-system U = 500" (assertEgressOpsInvariants) is
 * unreachable for the stub rewrite.
 *
 * This test drives the REAL kernel output (hideConsumedCompressCalls, the
 * stub bytes exactly as the lane sends them) into the REAL recorder
 * (recordEgressTurn, armed = the pinned plugin lanes) and pins the
 * reviewer's previously-reasoned conclusion as tested behavior:
 *
 *   1. no EgressInvariantFaultError (no 500) on the turn that retires the pair;
 *   2. zero U ops — the drift is frozen, not updated in place;
 *   3. the ledger keeps the ORIGINAL full bytes (the stub never becomes the
 *      accepted record — consistent with the owner model "the server
 *      accepted it, so it is frozen");
 *   4. the turn's other rows (the new fold's call/receipt) record normally.
 *
 * Scope note: egress-served sessions rebuild the outbound from the ledger
 * (egress-serve, prepare-openai.ts), so the stub mass-saving does not
 * materialize on egress-ON log-served sessions — the ledger byte-wins is
 * the designed freeze behavior, not a stub bypass. Egress is off by
 * default; the legacy / non-log-served path carries the stubs.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { recordEgressTurn, EgressInvariantFaultError, EGRESS_SYSTEM_MSGID, type EgressOpLogStore, type EgressSourceMsg } from "../src/storage/egress-record.ts";
import { planEgressTurn } from "../src/server/egress-turn-planner.ts";;
import { openSqliteDatabase } from "../src/storage/driver.ts";
import { hideConsumedCompressCalls } from "acp-kernel";
import { createInitialState } from "acp-kernel";
import type { CompressionBlock, CoreMessage } from "acp-kernel";

process.env.BILI_PERSIST_ZSTD = "0";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-egress-8153-"));
process.env.BILI_CONFIG_FILE = path.join(dir, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_TEST_FORCE_FULL_DDL = "1";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";

setRegistryForTest({});
const stores: SessionStore[] = [];
function openStore(): EgressOpLogStore {
    const s = new SessionStore({ dir: path.join(dir, "sessions"), enabled: true, debounceMs: 15 });
    stores.push(s);
    _setStoreForTest(s);
    const st = s.egressOpLogStore();
    assert.ok(st, "unified egress op-log store present");
    return st;
}
const dbOf = (st: EgressOpLogStore) => (st as unknown as { db: ReturnType<typeof openSqliteDatabase>["db"] }).db;
const uRows = (db: ReturnType<typeof openSqliteDatabase>["db"], sid: string) =>
    (db.prepare("SELECT rid, msgid FROM egress_flow WHERE session_id = ? AND row_type = 'U' ORDER BY op_seq").all(sid) as Array<{ rid: number; msgid: string }>);

let now = 1_000;
function turn(st: EgressOpLogStore, sid: string, msgs: EgressSourceMsg[]): void {
    recordEgressTurn(planEgressTurn({
        store: st,
        sessionId: sid,
        prev: st.egressStateView(sid),
        baseSeq: st.egressStateMaxSeq(sid),
        conversation: msgs,
        systemText: "SYS",
        nowMs: (now += 1_000),
        armed: true,
    }));
}

function block(overrides: Partial<CompressionBlock>): CompressionBlock {
    return {
        blockId: "b0",
        runId: "r0",
        tier: 1,
        summary: "summary",
        directMessageIds: [],
        effectiveMessageIds: [],
        directBlockIds: [],
        createdAt: Date.now(),
        survivedCount: 0,
        generation: "young",
        active: true,
        compressedTokens: 1000,
        ...overrides,
    };
}
const textMsg = (id: string, content: string): CoreMessage => ({ id, role: "user", contentType: "text", text: content });
const lineCall = (callId: string, startRef: string, endRef: string, topic: string, summary: string): CoreMessage => ({
    id: `call-${callId}`,
    role: "assistant",
    contentType: "tool-call",
    toolName: "compress",
    toolCallId: callId,
    text: JSON.stringify({ content: `${startRef}–${endRef} ${topic}\n${summary}` }),
});
const receipt = (callId: string, blockId: string, detail: string): CoreMessage => ({
    id: `result-${callId}`,
    role: "tool",
    contentType: "tool-result",
    toolName: "compress",
    toolCallId: callId,
    text: `[Compressed ${detail}\n · ${blockId} full summary 200ch "…"]`,
});
const toSource = (msgs: CoreMessage[]): EgressSourceMsg[] =>
    msgs.map((m) => ({ id: m.id, role: m.role, contentType: m.contentType, text: m.text }));

test("#8153 × #8098: the line-form stub rewrite hits the ledger FREEZE, never the 500 U-gate", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-egress-8153";

    // Turn 1 — the session after fold A: callA is the newest successful
    // line-form pair, so the kernel keeps it full. The ledger accepts the
    // pair's full bytes.
    const stateA = createInitialState();
    stateA.blocks.push(block({ blockId: "b1", compressCallId: "callA", startRef: "m00001", endRef: "m00010" }));
    const longA = "s".repeat(4_000);
    const view1 = hideConsumedCompressCalls(stateA, [
        textMsg("u1", "work"),
        lineCall("callA", "m00001", "m00010", "setup", longA),
        receipt("callA", "b1", "m00001–m00010 setup → 1 block(s), ~1000 tokens saved."),
    ]).messages;
    turn(st, sid, toSource(view1));
    const before = st.egressStateView(sid);
    const aCallRow = before.find((r) => r.msgid === "call-callA")!;
    assert.ok(aCallRow, "the compress call row is recorded");
    assert.ok(aCallRow.bytes.includes(longA.slice(0, 64)), "the ledger holds the call's FULL args");

    // Turn 2 — fold B landed: the kernel now retires the aged pair A to a
    // recall-pointer stub (rows stay, bytes change) and appends the new
    // pair B. The egress recorder must treat the A drift as a frozen no-op.
    const stateB = createInitialState();
    stateB.blocks.push(
        block({ blockId: "b1", compressCallId: "callA", startRef: "m00001", endRef: "m00010" }),
        block({ blockId: "b2", compressCallId: "callB", startRef: "m00011", endRef: "m00020" }),
    );
    const view2 = hideConsumedCompressCalls(stateB, [
        textMsg("u1", "work"),
        lineCall("callA", "m00001", "m00010", "setup", longA),
        receipt("callA", "b1", "m00001–m00010 setup → 1 block(s), ~1000 tokens saved."),
        textMsg("u2", "more work"),
        lineCall("callB", "m00011", "m00020", "second", "y".repeat(4_000)),
        receipt("callB", "b2", "m00011–m00020 second → 1 block(s), ~1000 tokens saved."),
    ]).messages;
    // sanity: the kernel really produced the stub shape (the interaction
    // under test) — callA's args are the recall pointer, receipt stubbed too.
    const stubbedCall = view2.find((m) => m.toolCallId === "callA")!;
    assert.ok(stubbedCall.text!.includes("[stale compress"), "kernel output carries the stub (precondition)");

    let fault: unknown = null;
    try {
        turn(st, sid, toSource(view2));
    } catch (err) {
        fault = err;
    }
    assert.ok(
        !(fault instanceof EgressInvariantFaultError),
        `the stub rewrite must not trip the 500 U-gate (got: ${String(fault)})`,
    );
    assert.equal(fault, null, `no egress fault at all on the retirement turn (got: ${String(fault)})`);

    // 1. zero U ops — the drift was frozen (ledger bytes win), not updated.
    assert.equal(uRows(dbOf(st), sid).length, 0, "no U op for the stubbed pair (freeze = no-op + drift drop)");
    // 2. the ledger rows keep the ORIGINAL full bytes — the stub never
    //    becomes the accepted record.
    const after = st.egressStateView(sid);
    const aCallAfter = after.find((r) => r.msgid === "call-callA")!;
    assert.ok(aCallAfter.bytes.includes(longA.slice(0, 64)), "the frozen call row still holds the full args");
    assert.ok(!aCallAfter.bytes.includes("[stale compress"), "the stub bytes never entered the ledger");
    const aResAfter = after.find((r) => r.msgid === "result-callA")!;
    assert.ok(aResAfter.bytes.includes("full summary 200ch"), "the frozen receipt row keeps its original text");
    // 3. the new fold's rows recorded normally (the freeze is per-row).
    assert.ok(after.some((r) => r.msgid === "call-callB"), "the new call row recorded");
    assert.ok(after.some((r) => r.msgid === "result-callB"), "the new receipt row recorded");
    assert.ok(after.some((r) => r.msgid === EGRESS_SYSTEM_MSGID), "system row present");
});
