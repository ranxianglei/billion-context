/**
 * #9275 — 多轮会话丢失客户端系统提示词：sys_in 持久化客户端原文 + 重注。
 *
 * The bug: the outbound system = the CURRENT request's clientSystem + bili's
 * compress prompt. A multi-turn client that declares its system once and stops
 * re-sending it (「发一次 + 依赖服务端缓存」) lost its system from turn 2 on:
 * bookedSystem degraded to the bili blocks alone, the system row (rid 0) was
 * U-overwritten with the degraded text, and the flow-authority render shipped
 * the blocks as the whole system.
 *
 * The fix (two halves):
 *   WRITE — the system row carries TWO texts: `bytes` = the assembled outbound
 *     (client system + server blocks, what the wire renders) and `sys_in` =
 *     the client's RAW system (what recordEgressLaneTurn persists via the new
 *     `systemInput` argument). This restores the 2026-11-25 renumber contract
 *     every sys_in consumer already documents (pf-lane delta arm, incremental
 *     lane loadSystem, plugin-render).
 *   READ — lane-run re-injects the established RAW system from `sys_in` when
 *     the current request carries none (`establishedSystemFor`), so the
 *     assembly pushes the client head + blocks exactly as turn 1 did and the
 *     booked system row stops churning.
 *
 * Pinned here (positive + negative per the gate discipline):
 *   1. the split: sys_in = RAW, bytes = assembled (NOT equal — the pre-fix
 *      bug stamped both with the assembled text);
 *   2. an omission turn (same raw + same assembled text, new message) keeps
 *      both stable — readFlowSystem still renders the FULL system;
 *   3. the client's own truth wins: a new system overwrites sys_in;
 *   4. a DECLARED no-system ("") never overwrites an established sys_in;
 *   5. legacy single-text callers (systemInput omitted) keep the old stamp;
 *   6. establishedSystemFor: the re-injection read, including the empty cases;
 *   7. the deferred (#8970) booking carries the split in the buffered batch;
 *   8. wire integration: the turn-2 render (issue repro) carries the full
 *      client system + blocks on the anthropic and openai wires;
 *   9. BLOCKER-1 (reviewer-2): a REANCHOR turn that books NO system row
 *      (the write-skip) must NOT destroy the established rid-0 row + sys_in —
 *      diffEgressView's system-row D-run exempts rid 0 (the fix);
 *  10. write-skip pin: an omission turn emits NO rid-0 op — the established
 *      row is read, not rewritten (owner directive: do not write on omission).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

process.env.NODE_ENV = "test";

import { defaultConfig } from "acp-kernel";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { recordEgressTurn, type EgressSourceMsg } from "../src/storage/egress-record.ts";
import { readFlowSystem } from "../src/storage/egress-serve.ts";
import { EGRESS_SYSTEM_MSGID } from "../src/storage/egress-state.ts";
import { establishedSystemFor } from "../src/server/egress-lane-io.ts";
import { CONVERTERS } from "../src/server/lane-converters.ts";
import type { ProxyOptions } from "../src/config.ts";
import type { Session } from "../src/session.ts";
import type { ToWireArgs } from "../src/server/lane-runtime.ts";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-issue9275-sysprompt-"));
process.env.BILI_CONFIG_FILE = path.join(dir, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_TEST_FORCE_FULL_DDL = "1";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
process.env.BILI_PERSIST_ZSTD = "0";

const RAW = "CLIENT-RAW-SYSTEM (28K of client instructions, abridged)";
const BLOCKS = "Compression Philosophy: ... (the bili compress prompt, abridged)";
const ASSEMBLED = RAW + "\n\n" + BLOCKS;

function fakeSession(id: string): Session {
    return { id, meta: {}, state: {}, stats: { requests: 0 }, metadata: {} } as unknown as Session;
}

const M = (id: string, text: string, role = "user"): EgressSourceMsg =>
    ({ id, role, contentType: "text", text }) as EgressSourceMsg;

function wireArgs(over: Partial<ToWireArgs>): ToWireArgs {
    return {
        core: [],
        nudgeText: undefined,
        model: undefined,
        clientSystem: "",
        systemParts: [],
        tools: [],
        parsed: {},
        session: fakeSession("9275"),
        stream: false,
        opts: {} as ProxyOptions,
        config: defaultConfig(100_000),
        upstreamOrigin: "http://127.0.0.1",
        log: () => {},
        ...over,
    };
}

test("#9275 the split: sys_in carries the client RAW system, bytes the assembled outbound — never the same text", { timeout: 60_000 }, () => {
    const store = new SessionStore({ dir: path.join(dir, "s1"), enabled: true, debounceMs: 15 });
    _setStoreForTest(store);
    const st = store.egressOpLogStore()!;
    assert.ok(st, "unified egress op-log store present");
    const sid = "sess-9275-split";

    const view1 = recordEgressTurn({ store: st, sessionId: sid, prev: undefined, conversation: [M("m1", "q1")], systemText: ASSEMBLED, systemInput: RAW, nowMs: 1000 });
    assert.equal(readFlowSystem(view1), ASSEMBLED, "bytes = the assembled outbound (what the wire renders)");
    assert.equal(st.egressSystemInput!(sid), RAW, "sys_in = the client RAW system — NOT the assembled text (the pre-fix bug stamped both)");
    const sysRow = view1.find((r) => r.msgid === EGRESS_SYSTEM_MSGID);
    assert.ok(sysRow !== undefined && sysRow.rid === 0, "the system row is the sentinel rid 0");
    // The pf-lane delta arm compares the client's raw head against sys_in for
    // head-drift; the incremental lane serves it to the host as the client
    // system. Both contracts require RAW — assert the two differ so a future
    // re-merge can silently collapse them again.
    assert.notEqual(st.egressSystemInput!(sid), readFlowSystem(view1), "the two texts are distinct by contract");
});

test("#9275 the omission turn: same raw + same assembled text over a new message — both stable, the full system still renders", { timeout: 60_000 }, () => {
    const store = new SessionStore({ dir: path.join(dir, "s2"), enabled: true, debounceMs: 15 });
    _setStoreForTest(store);
    const st = store.egressOpLogStore()!;
    const sid = "sess-9275-omission";

    const view1 = recordEgressTurn({ store: st, sessionId: sid, prev: undefined, conversation: [M("m1", "q1")], systemText: ASSEMBLED, systemInput: RAW, nowMs: 1000 });
    // Turn 2: the client omits its system; lane-run re-injects RAW (systemInput)
    // and assembles the same text (systemText). The pre-fix bug booked the
    // BLOCKS alone here and U-overwrote rid 0 — the degradation this fix ends.
    const view2 = recordEgressTurn({ store: st, sessionId: sid, prev: view1, conversation: [M("m2", "q2")], systemText: ASSEMBLED, systemInput: RAW, nowMs: 2000 });
    assert.equal(readFlowSystem(view2), ASSEMBLED, "the system row survives the omission turn untouched — the wire still renders the FULL system");
    assert.equal(st.egressSystemInput!(sid), RAW, "sys_in stays the client RAW system — no degradation, no churn");
    assert.equal(establishedSystemFor(sid), RAW, "the re-injection read returns the established RAW system for the NEXT omission turn");
});

test("#9275 the client's truth wins: a new system overwrites sys_in (re-injection never resists a client change)", { timeout: 60_000 }, () => {
    const store = new SessionStore({ dir: path.join(dir, "s3"), enabled: true, debounceMs: 15 });
    _setStoreForTest(store);
    const st = store.egressOpLogStore()!;
    const sid = "sess-9275-override";

    recordEgressTurn({ store: st, sessionId: sid, prev: undefined, conversation: [M("m1", "q1")], systemText: ASSEMBLED, systemInput: RAW, nowMs: 1000 });
    const RAW2 = "CLIENT-RAW-SYSTEM-V2";
    const view2 = recordEgressTurn({ store: st, sessionId: sid, prev: undefined, conversation: [M("m2", "q2")], systemText: RAW2 + "\n\n" + BLOCKS, systemInput: RAW2, nowMs: 2000 });
    assert.equal(st.egressSystemInput!(sid), RAW2, "the new client system is the new sticky copy");
    assert.equal(readFlowSystem(view2), RAW2 + "\n\n" + BLOCKS, "the assembled outbound follows the new client head");
});

test("#9275 a DECLARED no-system never overwrites an established sys_in; a fresh no-system session stays null", { timeout: 60_000 }, () => {
    const store = new SessionStore({ dir: path.join(dir, "s4"), enabled: true, debounceMs: 15 });
    _setStoreForTest(store);
    const st = store.egressOpLogStore()!;
    const sid = "sess-9275-declared-empty";

    recordEgressTurn({ store: st, sessionId: sid, prev: undefined, conversation: [M("m1", "q1")], systemText: ASSEMBLED, systemInput: RAW, nowMs: 1000 });
    // A turn whose systemInput is "" (declared no-system — cannot normally
    // follow an established RAW, the re-injection would have filled it) must
    // leave the sys_in column alone: the U op carries no sysIn, so the store
    // never touches the column.
    recordEgressTurn({ store: st, sessionId: sid, prev: undefined, conversation: [M("m2", "q2")], systemText: BLOCKS, systemInput: "", nowMs: 2000 });
    assert.equal(st.egressSystemInput!(sid), RAW, "the established RAW survives a declared-empty turn");

    const sid2 = "sess-9275-never";
    const view = recordEgressTurn({ store: st, sessionId: sid2, prev: undefined, conversation: [M("m1", "q1")], systemText: BLOCKS, systemInput: "", nowMs: 1000 });
    assert.equal(st.egressSystemInput!(sid2), null, "a session that never had a system: sys_in stays null (pf-lane reanchors on it)");
    assert.equal(readFlowSystem(view), BLOCKS, "the blocks-only outbound still books its row");
    assert.equal(establishedSystemFor(sid2), "", "the re-injection read is empty for a never-system session");
});

test("#9275 legacy single-text callers (systemInput omitted) keep stamping the assembled text", { timeout: 60_000 }, () => {
    const store = new SessionStore({ dir: path.join(dir, "s5"), enabled: true, debounceMs: 15 });
    _setStoreForTest(store);
    const st = store.egressOpLogStore()!;
    const sid = "sess-9275-legacy";

    recordEgressTurn({ store: st, sessionId: sid, prev: undefined, conversation: [M("m1", "q1")], systemText: ASSEMBLED, nowMs: 1000 });
    assert.equal(st.egressSystemInput!(sid), ASSEMBLED, "the record-at-generation / fold callers keep the pre-#9275 single-text stamp");
});

test("#9275 establishedSystemFor: empty without a recording, exact with one; unknown session is empty", { timeout: 60_000 }, () => {
    const store = new SessionStore({ dir: path.join(dir, "s6"), enabled: true, debounceMs: 15 });
    _setStoreForTest(store);
    const st = store.egressOpLogStore()!;
    assert.equal(establishedSystemFor("sess-9275-unknown"), "", "no ledger → no re-injection");
    const sid = "sess-9275-helper";
    recordEgressTurn({ store: st, sessionId: sid, prev: undefined, conversation: [M("m1", "q1")], systemText: ASSEMBLED, systemInput: RAW, nowMs: 1000 });
    assert.equal(establishedSystemFor(sid), RAW, "the established RAW system comes back verbatim");
});

test("#9275 the deferred (#8970) booking carries the split in the buffered batch", { timeout: 60_000 }, () => {
    const store = new SessionStore({ dir: path.join(dir, "s7"), enabled: true, debounceMs: 15 });
    _setStoreForTest(store);
    const st = store.egressOpLogStore()!;
    let captured: { ops: Array<{ type: string; rid?: number; sysIn?: string; bytes?: string }> } | undefined;
    recordEgressTurn({
        store: st, sessionId: "sess-9275-deferred", prev: undefined,
        conversation: [M("m1", "q1")], systemText: ASSEMBLED, systemInput: RAW, nowMs: 1000,
        deferTo: (batch) => { captured = batch as never; },
    });
    assert.ok(captured !== undefined, "the defer handler received the batch");
    const sysOp = captured!.ops.find((op) => op.rid === 0);
    assert.ok(sysOp !== undefined, "the batch carries the system row op");
    assert.equal(sysOp.sysIn, RAW, "the buffered batch's sysIn is the client RAW system");
});

test("#9275 wire integration (the issue repro): the turn-2 render carries the FULL client system on anthropic and openai", { timeout: 60_000 }, () => {
    const store = new SessionStore({ dir: path.join(dir, "s8"), enabled: true, debounceMs: 15 });
    _setStoreForTest(store);
    const st = store.egressOpLogStore()!;
    const sid = "sess-9275-wire";

    const view1 = recordEgressTurn({ store: st, sessionId: sid, prev: undefined, conversation: [M("m1", "q1")], systemText: ASSEMBLED, systemInput: RAW, nowMs: 1000 });
    // Turn 2 — the omission turn as lane-run books it after the re-injection.
    const view2 = recordEgressTurn({ store: st, sessionId: sid, prev: view1, conversation: [M("m2", "q2")], systemText: ASSEMBLED, systemInput: RAW, nowMs: 2000 });
    const flowSystem = readFlowSystem(view2);
    assert.equal(flowSystem, ASSEMBLED, "the table read is the full system — not the pre-fix blocks-only degradation");

    const aBody = { model: "m", max_tokens: 100, messages: [{ role: "user", content: "q2" }] };
    const aCore = CONVERTERS.anthropic.toCore(aBody as never, { egressPlaneOn: false }).msgs;
    const aOut = CONVERTERS.anthropic.toWire(wireArgs({ core: aCore, parsed: aBody, flowSystem }));
    assert.equal(aOut["system"], ASSEMBLED, "anthropic: the model receives client system + compress prompt on turn 2");

    const oBody = { model: "m", messages: [{ role: "user", content: "q2" }] };
    const oCore = CONVERTERS.openai.toCore(oBody as never, { egressPlaneOn: false }).msgs;
    const oOut = CONVERTERS.openai.toWire(wireArgs({ core: oCore, parsed: oBody, flowSystem }));
    const messages = oOut["messages"] as Array<{ role: string; content: unknown }>;
    assert.equal(messages[0]["role"], "system");
    assert.equal(messages[0]["content"], ASSEMBLED, "openai: the leading system message carries the full system");
});

// BLOCKER-1 (reviewer-2, #9275): the write-skip pivot books systemText:"" on a
// turn whose client carries no system. On a REANCHOR turn (forkFirstTurn / a
// create envelope) that empty next view reaches diffEgressView's force-retire,
// and the system-row positional match — which iterates the NEXT view — found no
// match for prev's rid 0, so it emitted a D that DELETED the established system
// row + sys_in PERMANENTLY (DELETE FROM egress_state WHERE pos BETWEEN). Pre-
// pivot the re-injection always filled clientSystem, so the next view always
// carried the row and this was unreachable; the write-skip exposed it. The fix
// (src/storage/egress-state.ts diffEgressView) exempts the system row from the
// D-run. Repro A drives the identical path with an explicit reanchor:true.
test("#9275 BLOCKER-1: a reanchor turn that books NO system row (write-skip) must not destroy the established rid-0 row + sys_in", { timeout: 60_000 }, () => {
    const store = new SessionStore({ dir: path.join(dir, "s9"), enabled: true, debounceMs: 15 });
    _setStoreForTest(store);
    const st = store.egressOpLogStore()!;
    const sid = "sess-9275-reanchor-blocker";

    // Turn 1 establishes the system row: bytes = assembled, sys_in = RAW.
    const view1 = recordEgressTurn({ store: st, sessionId: sid, prev: undefined, conversation: [M("m1", "q1")], systemText: ASSEMBLED, systemInput: RAW, nowMs: 1000 });
    assert.equal(readFlowSystem(view1), ASSEMBLED);
    assert.equal(st.egressSystemInput!(sid), RAW);

    // Turn 2: a REANCHOR turn whose client omits its system — the write-skip
    // books systemText:"" (no rid-0 row in the next view). Pre-fix this D-ran rid 0.
    const view2 = recordEgressTurn({ store: st, sessionId: sid, prev: view1, conversation: [M("m2", "q2")], systemText: "", systemInput: "", nowMs: 2000, reanchor: true });

    const sysRow2 = view2.find((r) => r.msgid === EGRESS_SYSTEM_MSGID);
    assert.ok(sysRow2 !== undefined, "the established rid-0 system row survives a write-skip reanchor (BLOCKER-1)");
    assert.equal(readFlowSystem(view2), ASSEMBLED, "readFlowSystem still renders the FULL system — the wire does not fall back to blocks-only");
    assert.equal(st.egressSystemInput!(sid), RAW, "sys_in is NOT deleted — the RAW system stays recoverable for the next omission turn");
    assert.equal(establishedSystemFor(sid), RAW, "the re-injection read still returns the established RAW system");

    // Turn 3 (normal, chains view2): the system is STILL there. Pre-fix the
    // reanchor D destroyed it permanently — it never came back.
    const view3 = recordEgressTurn({ store: st, sessionId: sid, prev: view2, conversation: [M("m3", "q3")], systemText: "", systemInput: "", nowMs: 3000 });
    assert.equal(establishedSystemFor(sid), RAW, "the system persists into subsequent turns — no permanent loss");
    assert.equal(readFlowSystem(view3), ASSEMBLED, "subsequent turns still render the full system from the table");
});

// Write-skip pin (reviewer-2 MINOR-1): on an omission turn the lane books
// systemText:"" (systemToBook = clientProvidedSystem ? bookedSystem : ""), so the
// per-row upsert emits NO op against the system row — the established row is
// read, not rewritten. This is the owner's directive (do not write on omission).
test("#9275 write-skip pin: an omission turn over an established row emits NO rid-0 op", { timeout: 60_000 }, () => {
    const store = new SessionStore({ dir: path.join(dir, "s10"), enabled: true, debounceMs: 15 });
    _setStoreForTest(store);
    const st = store.egressOpLogStore()!;
    const sid = "sess-9275-write-skip-pin";

    recordEgressTurn({ store: st, sessionId: sid, prev: undefined, conversation: [M("m1", "q1")], systemText: ASSEMBLED, systemInput: RAW, nowMs: 1000 });

    // Omission turn (client sends no system, so systemText:""), capture the batch.
    let captured: { ops: Array<{ type: string; rid?: number }> } | undefined;
    recordEgressTurn({
        store: st, sessionId: sid, prev: undefined,
        conversation: [M("m2", "q2")], systemText: "", systemInput: "", nowMs: 2000,
        deferTo: (batch) => { captured = batch as never; },
    });
    assert.ok(captured !== undefined, "the defer handler received the batch");
    const sysOp = captured!.ops.find((op) => op.rid === 0);
    assert.equal(sysOp, undefined, "an omission turn emits NO rid-0 op — the system row is read, not rewritten (write-skip)");
});
