/**
 * #9229/#9376 — the flow table is the authority for the outbound system prompt.
 *
 * The ruling: 「flow 表是啥渲染啥」. Every booked turn writes its assembled
 * outbound system into the flow table's system row (sentinel rid 0, msgid
 * egress-system); the outbound render READS that row back and renders its
 * bytes as-is on all four wires. #9376 removed the last dynamic fallback:
 * flowSystem is ALWAYS defined at the seam (the table row when the table
 * served the turn, else the turn's own assembled head), and the degenerate
 * "" (the table's truth: this session has no system) renders no system at
 * all — never a re-stitched head, never the request's own system passed
 * through.
 *
 * Pinned here:
 *   1. readFlowSystem picks the booked system row out of the recorded view;
 *      no row → undefined (the lane-run seam turns that into "" or a fault,
 *      never a dynamic re-render).
 *   2. per-wire render with flowSystem set: anthropic whole-system string /
 *      block array keeping the client cache breakpoint; openai single leading
 *      system message; google single-part systemInstruction; responses single
 *      head developer message.
 *   3. degenerate "" (the table's truth: no system): every wire renders NO
 *      system — anthropic system "" (even when the client sent one), google
 *      systemInstruction absent, no injection (openai/responses). No legacy
 *      re-stitch or request passthrough exists any more.
 *   4. recordEgressTurn integration: the table carries the CURRENT outbound
 *      system across turns — SYS-A then a changed SYS-B overwrites rid 0 and
 *      readFlowSystem follows the table (the authority, not the client head).
 *   5. the deferred (#8970) PROJECTED view carries this turn's system row —
 *      the flow read consumes it exactly like a stamped view.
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
import { planEgressTurn } from "../src/server/egress-turn-planner.ts";;
import { readFlowSystem } from "../src/storage/egress-serve.ts";
import { EGRESS_SYSTEM_MSGID, type EgressViewRow } from "../src/storage/egress-state.ts";
import { CONVERTERS } from "../src/server/lane-converters.ts";
import type { ProxyOptions } from "../src/config.ts";
import type { Session } from "../src/session.ts";
import type { ToWireArgs } from "../src/server/lane-runtime.ts";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-issue9229-flow-"));
process.env.BILI_CONFIG_FILE = path.join(dir, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_TEST_FORCE_FULL_DDL = "1";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
process.env.BILI_PERSIST_ZSTD = "0";

const FLOW = "FLOW-TABLE-TEXT";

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
        // #9376: flowSystem is ALWAYS defined at the seam — "" is the
        // degenerate "the table says this session has no system".
        flowSystem: "",
        tools: [],
        parsed: {},
        session: fakeSession("9229"),
        stream: false,
        opts: {} as ProxyOptions,
        config: defaultConfig(100_000),
        upstreamOrigin: "http://127.0.0.1",
        strictEchoArmed: false,
        log: () => {},
        ...over,
    };
}

// ---------------------------------------------------------------------------
// 1. readFlowSystem — the table read
// ---------------------------------------------------------------------------

test("#9229 readFlowSystem: the booked system row (sentinel rid 0) is the sole authority; absent row → undefined", () => {
    const sysRow: EgressViewRow = { rid: 0, msgid: EGRESS_SYSTEM_MSGID, tokens: 10, type: "system", role: "system", bytes: FLOW };
    const msgRow: EgressViewRow = { rid: 1, msgid: "m1", tokens: 5, type: "text", role: "user", bytes: "{}" };
    assert.equal(readFlowSystem([sysRow, msgRow]), FLOW, "the system row's bytes render as-is");
    assert.equal(readFlowSystem([msgRow]), undefined, "no system row → undefined (the seam never re-renders a head)");
    assert.equal(readFlowSystem([]), undefined, "empty view → undefined");
    // #9013: the sentinel IS the rid — an un-stamped row (no rid assigned yet)
    // is not the booked carrier.
    const unStamped: EgressViewRow = { msgid: EGRESS_SYSTEM_MSGID, tokens: 1, type: "system", role: "system", bytes: "X" };
    assert.equal(readFlowSystem([unStamped]), undefined, "un-stamped rows carry no sentinel rid → not the carrier");
});

// ---------------------------------------------------------------------------
// 2. per-wire render with flowSystem set
// ---------------------------------------------------------------------------

test("#9229 anthropic toWire: flowSystem renders as the whole system (string passthrough; block array keeps the client cache breakpoint)", () => {
    const body = { model: "m", max_tokens: 100, messages: [{ role: "user", content: "q" }] };
    const core = CONVERTERS.anthropic.toCore(body as never, { egressPlaneOn: false }).msgs;
    const plain = CONVERTERS.anthropic.toWire(wireArgs({ core, parsed: body, flowSystem: FLOW }));
    assert.equal(plain["system"], FLOW, "no client system → the flow text renders as the system string");

    const ccBody = {
        model: "m", max_tokens: 100,
        system: [{ type: "text", text: "OLD", cache_control: { type: "ephemeral" } }],
        messages: [{ role: "user", content: "q" }],
    };
    const ccCore = CONVERTERS.anthropic.toCore(ccBody as never, { egressPlaneOn: false }).msgs;
    const ccOut = CONVERTERS.anthropic.toWire(wireArgs({ core: ccCore, parsed: ccBody, flowSystem: FLOW }));
    assert.deepEqual(
        ccOut["system"],
        [{ type: "text", text: FLOW, cache_control: { type: "ephemeral" } }],
        "block system keeps the client cache breakpoint, the text is the flow row's",
    );
});

test("#9229 openai toWire: flowSystem renders as the single leading system message", () => {
    const body = { model: "m", messages: [{ role: "user", content: "q" }] };
    const core = CONVERTERS.openai.toCore(body as never, { egressPlaneOn: false }).msgs;
    const out = CONVERTERS.openai.toWire(wireArgs({ core, parsed: body, flowSystem: FLOW }));
    const messages = out["messages"] as Array<{ role: string; content: unknown }>;
    assert.equal(messages[0]["role"], "system", "the flow text is the leading system message");
    assert.equal(messages[0]["content"], FLOW, "rendered as-is — no client-head merge, no divider");
});

test("#9229 google toWire: flowSystem renders as a single-part systemInstruction (the client instruction is replaced, not stacked)", () => {
    const body = { contents: [{ role: "user", parts: [{ text: "q" }] }], systemInstruction: { parts: [{ text: "OLD" }] } };
    const core = CONVERTERS.google.toCore(body as never, { egressPlaneOn: false }).msgs;
    const out = CONVERTERS.google.toWire(wireArgs({ core, parsed: body, flowSystem: FLOW }));
    assert.deepEqual(out["systemInstruction"], { parts: [{ text: FLOW }] });
});

test("#9229 responses toWire: flowSystem renders as the single head developer message", () => {
    const body = { model: "m", input: [{ type: "message", role: "user", content: "q" }] };
    const core = CONVERTERS.responses.toCore(body as never, { egressPlaneOn: false }).msgs;
    const out = CONVERTERS.responses.toWire(wireArgs({ core, parsed: body, flowSystem: FLOW }));
    const input = out["input"] as Array<{ type: string; role: string; content: unknown }>;
    assert.equal(input[0]["type"], "message");
    assert.equal(input[0]["role"], "developer", "the flow text is the head developer message");
    assert.equal(input[0]["content"], FLOW, "rendered as-is — a single section, no divider");
    assert.equal(out["instructions"], undefined, "instructions stay deleted");
});

// ---------------------------------------------------------------------------
// 3. degenerate "" (#9376) — the table's truth is "no system"; NO dynamic
//    fallback re-stitches a head on any wire.
// ---------------------------------------------------------------------------

test('#9376 degenerate "": the table\'s truth wins — the request\'s own system is NOT re-stitched (no fallback)', () => {
    const body = { model: "m", max_tokens: 100, messages: [{ role: "user", content: "q" }] };
    const core = CONVERTERS.anthropic.toCore(body as never, { egressPlaneOn: false }).msgs;
    const out = CONVERTERS.anthropic.toWire(wireArgs({ core, parsed: body, flowSystem: "" }));
    assert.equal(out["system"], "", 'buildSystem("", undefined) = "" — no system, no legacy head');

    const withSys = { model: "m", max_tokens: 100, system: "CLIENT-RAW", messages: [{ role: "user", content: "q" }] };
    const wsCore = CONVERTERS.anthropic.toCore(withSys as never, { egressPlaneOn: false }).msgs;
    const wsOut = CONVERTERS.anthropic.toWire(wireArgs({ core: wsCore, parsed: withSys, flowSystem: "" }));
    assert.equal(wsOut["system"], "", 'buildSystem("", "CLIENT-RAW") = "" — the table says no system; the request\'s own head is never a source (#9376)');
});

test('#9376 degenerate "": openai injects NO system message; responses injects NO developer message', () => {
    const body = { model: "m", messages: [{ role: "user", content: "q" }] };
    const core = CONVERTERS.openai.toCore(body as never, { egressPlaneOn: false }).msgs;
    const out = CONVERTERS.openai.toWire(wireArgs({ core, parsed: body, flowSystem: "" }));
    const messages = out["messages"] as Array<{ role: string }>;
    assert.equal(messages[0]["role"], "user", "no leading system message is injected");
    assert.ok(!messages.some((m) => m["role"] === "system"), "no system message at all");

    const rBody = { model: "m", input: [{ type: "message", role: "user", content: "q" }] };
    const rCore = CONVERTERS.responses.toCore(rBody as never, { egressPlaneOn: false }).msgs;
    const rOut = CONVERTERS.responses.toWire(wireArgs({ core: rCore, parsed: rBody, flowSystem: "" }));
    const input = rOut["input"] as Array<{ type: string; role: string }>;
    assert.equal(input[0]["role"], "user", "no head developer message is injected");
    assert.ok(!input.some((i) => i["role"] === "developer"), "no developer message at all");
});

test('#9376 degenerate "": google renders NO systemInstruction — the request\'s own instruction is never a source (#9376)', () => {
    const body = { contents: [{ role: "user", parts: [{ text: "q" }] }] };
    const core = CONVERTERS.google.toCore(body as never, { egressPlaneOn: false }).msgs;
    const out = CONVERTERS.google.toWire(wireArgs({ core, parsed: body, flowSystem: "" }));
    assert.equal(out["systemInstruction"], undefined, "absent instruction stays absent — nothing is synthesized");

    const withSys = { contents: [{ role: "user", parts: [{ text: "q" }] }], systemInstruction: { parts: [{ text: "CLIENT-RAW" }] } };
    const wsCore = CONVERTERS.google.toCore(withSys as never, { egressPlaneOn: false }).msgs;
    const wsOut = CONVERTERS.google.toWire(wireArgs({ core: wsCore, parsed: withSys, flowSystem: "" }));
    assert.equal(wsOut["systemInstruction"], undefined, 'the table\'s truth (no system) wins — no instruction, no request fallback');
});

// ---------------------------------------------------------------------------
// 4. recordEgressTurn integration — the table follows the CURRENT outbound system
// ---------------------------------------------------------------------------

test("#9229 recordEgressTurn integration: SYS-A then a changed SYS-B — rid 0 is overwritten, readFlowSystem follows the table", { timeout: 60_000 }, () => {
    const store = new SessionStore({ dir: path.join(dir, "s1"), enabled: true, debounceMs: 15 });
    _setStoreForTest(store);
    const st = store.egressOpLogStore()!;
    assert.ok(st, "unified egress op-log store present");
    const sid = "sess-9229-flow-authority";

    const view1 = recordEgressTurn(planEgressTurn({ store: st, sessionId: sid, prev: undefined, conversation: [M("m1", "q1")], systemText: "SYS-A", nowMs: 1000 }));
    assert.equal(readFlowSystem(view1), "SYS-A", "turn 1 books SYS-A as the system row");
    const sysRow = view1.find((r) => r.msgid === EGRESS_SYSTEM_MSGID);
    assert.ok(sysRow !== undefined, "the system row is in the view");
    assert.equal(sysRow.rid, 0, "the system row is the sentinel rid 0");

    // The client changes its system prompt mid-session: turn 2 books the NEW
    // outbound system over rid 0 (the only legal U) — the table, not the
    // client head, is what the next turn renders.
    const view2 = recordEgressTurn(planEgressTurn({ store: st, sessionId: sid, prev: view1, conversation: [M("m2", "q2")], systemText: "SYS-B", nowMs: 2000 }));
    assert.equal(readFlowSystem(view2), "SYS-B", "the changed system overwrites rid 0 — the table is the authority");

    const view3 = recordEgressTurn(planEgressTurn({ store: st, sessionId: "sess-9229-no-system", prev: undefined, conversation: [M("m1", "q1")], systemText: "", nowMs: 1000 }));
    assert.equal(readFlowSystem(view3), undefined, 'no system text → no system row (the seam renders "" — the table\'s truth)');
});

test("#9229 deferred (#8970) booking: the PROJECTED view carries this turn's system row — the flow read consumes it like a stamped view", { timeout: 60_000 }, () => {
    const store = new SessionStore({ dir: path.join(dir, "s2"), enabled: true, debounceMs: 15 });
    _setStoreForTest(store);
    const st = store.egressOpLogStore()!;
    assert.ok(st, "unified egress op-log store present");
    let captured: EgressViewRow[] | undefined;
    const returned = recordEgressTurn(planEgressTurn({
        store: st, sessionId: "sess-9229-deferred", prev: undefined,
        conversation: [M("m1", "q1")], systemText: "DEFERRED-SYS", nowMs: 1000,
        deferTo: (batch) => { captured = batch.projected; },
    }));
    assert.ok(captured !== undefined, "the defer handler received the batch");
    assert.equal(returned, captured, "the PROJECTED view is returned in place of the stamped view");
    assert.equal(readFlowSystem(returned), "DEFERRED-SYS", "the projection carries this turn's system row");
});
