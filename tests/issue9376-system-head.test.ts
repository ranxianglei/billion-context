/**
 * #9376 — the system-head seam contract, pinned directly.
 *
 * The two decisions of the seam (src/server/lane-run.ts) are pure functions:
 *   - shouldBookSystemHead: WHEN a turn writes the system row.
 *   - resolveFlowSystemFromTable: WHAT a turn renders after the table spoke.
 * This file pins both truth tables, the loud-fault branch, and the table's
 * byte fidelity for a large multi-byte (CJK) head end to end through
 * recordEgressTurn -> readFlowSystem.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

process.env.NODE_ENV = "test";

import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { recordEgressTurn, EgressInvariantFaultError, type EgressSourceMsg } from "../src/storage/egress-record.ts";
import { planEgressTurn } from "../src/server/egress-turn-planner.ts";;
import { readFlowSystem } from "../src/storage/egress-serve.ts";
import { EGRESS_SYSTEM_MSGID } from "../src/storage/egress-state.ts";
import { shouldBookSystemHead, resolveFlowSystemFromTable } from "../src/server/lane-run.ts";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-issue9376-head-"));
process.env.BILI_CONFIG_FILE = path.join(dir, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_TEST_FORCE_FULL_DDL = "1";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
process.env.BILI_PERSIST_ZSTD = "0";

// --- booking truth table ---------------------------------------------------

test("#9376 shouldBookSystemHead: a payload-declared system is always booked", () => {
    assert.equal(shouldBookSystemHead({ clientProvidedSystem: true, egressArmed: true, establishedHead: true }), true, "declare re-books over an established head (#9229/#9275)");
    assert.equal(shouldBookSystemHead({ clientProvidedSystem: true, egressArmed: true, establishedHead: false }), true);
    assert.equal(shouldBookSystemHead({ clientProvidedSystem: true, egressArmed: false, establishedHead: false }), true, "the pre-#9376 client-provided clause is NOT armed-gated — an internal lane's declared system is the session's own host system, or keys to the lane's own session");
});

test("#9376 shouldBookSystemHead: ESTABLISH-if-absent is armed-gated (the #9376 headline)", () => {
    assert.equal(shouldBookSystemHead({ clientProvidedSystem: false, egressArmed: true, establishedHead: false }), true, "armed + no head yet -> the assembled head IS booked; an egress-on session never runs without a system row");
    assert.equal(shouldBookSystemHead({ clientProvidedSystem: false, egressArmed: true, establishedHead: true }), false, "omission with an established head keeps the table (#9275)");
    assert.equal(shouldBookSystemHead({ clientProvidedSystem: false, egressArmed: false, establishedHead: false }), false, "an internal/unarmed lane never establishes — its lane-local head must not enter the session's table");
});

// --- table-read truth table ------------------------------------------------

const READ_INPUT = {
    systemToBook: "",
    egressArmed: true,
    assembledHead: "ASSEMBLED-HEAD",
    sessionId: "sess-9376",
};

test("#9376 resolveFlowSystemFromTable: the row wins, as-is", () => {
    assert.equal(resolveFlowSystemFromTable({ ...READ_INPUT, fromTable: "TABLE-TEXT" }), "TABLE-TEXT", "the table is the sole authority — what it says, renders");
});

test("#9376 resolveFlowSystemFromTable: booked a head but no row -> loud fault (rule 0), never a dynamic re-render", () => {
    assert.throws(
        () => resolveFlowSystemFromTable({ ...READ_INPUT, fromTable: undefined, systemToBook: "BOOKED-HEAD" }),
        (err: unknown) => err instanceof EgressInvariantFaultError && String((err as Error).message).includes("sess-9376") && String((err as Error).message).includes("#9376"),
        "the fault names the session and refuses to re-render beside the ledger",
    );
});

test("#9376 resolveFlowSystemFromTable: nothing booked, no row -> unarmed renders its own head; armed renders the table's truth", () => {
    assert.equal(resolveFlowSystemFromTable({ ...READ_INPUT, fromTable: undefined }), "", "armed + nothing booked + no row: the table's truth is no system");
    assert.equal(resolveFlowSystemFromTable({ ...READ_INPUT, fromTable: undefined, egressArmed: false }), "ASSEMBLED-HEAD", "an unarmed (internal) lane on a never-established session renders the pre-#9376 bytes");
});

// --- table byte fidelity, end to end ---------------------------------------

test("#9376 a large multi-byte (CJK) head survives the table byte-exact (recordEgressTurn -> readFlowSystem)", { timeout: 60_000 }, () => {
    const store = new SessionStore({ dir: path.join(dir, "s1"), enabled: true, debounceMs: 15 });
    _setStoreForTest(store);
    const st = store.egressOpLogStore()!;
    assert.ok(st, "unified egress op-log store present");
    const sid = "sess-9376-cjk";
    // >100k chars of CJK + emoji throughout: every layer (row bytes, encoding,
    // the view rebuild) must round-trip it exactly — the table carries the
    // head byte-exact, with no chunking, re-encoding or truncation.
    const unit = "系统提示词权威表；flow 表是啥渲染啥；egress 平面；缓存锚点；🔒🙂";
    const big = unit.repeat(3000);
    assert.ok(big.length > 100_000, `head is >100k chars (got ${big.length})`);
    const M = (id: string, text: string): EgressSourceMsg =>
        ({ id, role: "user", contentType: "text", text }) as EgressSourceMsg;
    const view = recordEgressTurn(planEgressTurn({ store: st, sessionId: sid, prev: undefined, conversation: [M("m1", "q1")], systemText: big, nowMs: 1000 }));
    assert.equal(readFlowSystem(view), big, "the table carries the head byte-exact");
    const row = view.find((r) => r.msgid === EGRESS_SYSTEM_MSGID);
    assert.ok(row !== undefined && row.rid === 0 && row.bytes === big, "the system row is rid 0 and its bytes are the head verbatim");
});

