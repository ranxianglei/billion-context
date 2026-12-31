/**
 * #9801 — the client's tool declaration is stored as the SECOND egress head
 * row (mirrors the system head row), written only when it changes (#8908
 * upsert) and served from the authoritative flow. These tests pin:
 *   - bootstrap: a fresh tools declaration enters as I at the sentinel rid -1
 *     (msgid "egress-tools"), outside the message numbering;
 *   - unchanged tools bytes emit NO op; changed bytes emit exactly ONE U at
 *     rid -1, byte-faithful (never a new number, never an I);
 *   - system (rid 0) and tools (rid -1) coexist without disturbing the dense
 *     message numbering (1..n) or each other;
 *   - replay round-trips the tools head row verbatim at rid -1;
 *   - buildEgressViewRows emits the tools row only for a non-empty declaration;
 *   - the serve path reads the tools bytes from the flow and never rebuilds the
 *     tools row into the conversation core;
 *   - clientToolsInput extracts the declaration for all four protocols
 *     (anthropic / openai / google top-level tools; responses additional_tools).
 *
 * Pure-function tests: EgressViewRow arrays are built directly, no DB.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import {
    upsertEgressRows,
    egressReplay,
    EGRESS_SYSTEM_MSGID,
    EGRESS_TOOLS_MSGID,
    EGRESS_TOOLS_RID,
    isEgressHeadRow,
    egressHeadRowRid,
    type EgressOp,
    type EgressViewRow,
    type InsertOp,
    type UpdateOp,
} from "../src/storage/egress-state.ts";
import { buildEgressViewRows } from "../src/storage/egress-view.ts";
import { readFlowTools, rebuildCoreFromLog } from "../src/storage/egress-serve.ts";
import { clientToolsInput } from "../src/server/egress-lane-io.ts";
import { CONVERTERS } from "../src/server/lane-converters.ts";
import type { ToWireArgs } from "../src/server/lane-runtime.ts";

// A tools head row exactly as buildEgressViewRows emits it (no role/direction).
function toolsRow(bytes: string): EgressViewRow {
    return { msgid: EGRESS_TOOLS_MSGID, tokens: Math.max(1, Math.ceil(bytes.length / 4)), type: "tools", bytes };
}
function systemRow(bytes: string): EgressViewRow {
    return { msgid: EGRESS_SYSTEM_MSGID, tokens: 10, type: "system", bytes, role: "system", direction: "req" };
}
function stampedRow(rid: number, bytes: string, declaredRid?: number): EgressViewRow {
    return { rid, msgid: "", tokens: Math.ceil(bytes.length / 4), type: "text", bytes, role: "user", direction: "req", declaredRid };
}
function countType(ops: EgressOp[], t: string): number { return ops.filter((o) => o.type === t).length; }

const TOOLS_A = '[{"name":"exec","description":"run a command"}]';
const TOOLS_B = '[{"name":"exec","description":"run a command"},{"name":"read_file"}]';

test("head-row helpers: tools is a head row at sentinel rid -1, system at 0", () => {
    assert.equal(EGRESS_TOOLS_RID, -1);
    assert.equal(isEgressHeadRow(EGRESS_TOOLS_MSGID), true);
    assert.equal(isEgressHeadRow(EGRESS_SYSTEM_MSGID), true);
    assert.equal(isEgressHeadRow("r5"), false);
    assert.equal(egressHeadRowRid(EGRESS_TOOLS_MSGID), -1);
    assert.equal(egressHeadRowRid(EGRESS_SYSTEM_MSGID), 0);
});

test("bootstrap: a fresh tools declaration enters as I at rid -1 (msgid egress-tools)", () => {
    const ops = upsertEgressRows([], [toolsRow(TOOLS_A)], 0);
    assert.equal(countType(ops, "I"), 1);
    const i = ops[0] as InsertOp;
    assert.equal(i.type, "I");
    assert.equal(i.rid, -1, "tools head row takes the negative sentinel, never a message number");
    assert.equal(i.msgid, EGRESS_TOOLS_MSGID);
    assert.equal(i.typeTag, "tools");
    assert.equal(i.bytes, TOOLS_A, "declaration stored verbatim");
});

test("tools unchanged → no op at all (no repeated write)", () => {
    const prev = [toolsRow(TOOLS_A)];
    const ops = upsertEgressRows(prev, [toolsRow(TOOLS_A)], 0);
    assert.equal(ops.length, 0, `unchanged tools must emit nothing, got ${JSON.stringify(ops)}`);
});

test("tools changed → exactly ONE U at rid -1, byte-faithful (never I, never a new number)", () => {
    const prev = [toolsRow(TOOLS_A)];
    const ops = upsertEgressRows(prev, [toolsRow(TOOLS_B)], 0);
    assert.equal(ops.length, 1);
    const u = ops[0] as UpdateOp;
    assert.equal(u.type, "U");
    assert.equal(u.rid, -1, "U keeps the tools sentinel rid");
    assert.equal(u.bytes, TOOLS_B, "U carries the new declaration verbatim");
});

test("system + tools + messages coexist: heads at 0/-1, message numbering stays dense 1..n", () => {
    const prev = [systemRow("SYS"), toolsRow(TOOLS_A), stampedRow(1, '{"id":"r1","role":"user","text":"a"}')];
    const next = [
        systemRow("SYS"),
        toolsRow(TOOLS_A),
        stampedRow(1, '{"id":"r1","role":"user","text":"a"}', 1),
        { msgid: "", tokens: 5, type: "text", bytes: '{"id":"","role":"user","text":"b"}', role: "user", direction: "req" } as EgressViewRow,
    ];
    const ops = upsertEgressRows(prev, next, 1);
    // Only the fresh message enters; both heads and the bound message are unchanged.
    assert.equal(countType(ops, "I"), 1);
    assert.equal(countType(ops, "U"), 0);
    assert.equal(countType(ops, "D"), 0);
    const i = ops[0] as InsertOp;
    assert.equal(i.rid, 2, "fresh message takes the number above the frontier, not a head sentinel");
    assert.equal(i.after, 1);
});

test("changing tools does not disturb the system row or message rids", () => {
    const prev = [systemRow("SYS"), toolsRow(TOOLS_A), stampedRow(1, '{"id":"r1","role":"user","text":"a"}')];
    const next = [systemRow("SYS"), toolsRow(TOOLS_B), stampedRow(1, '{"id":"r1","role":"user","text":"a"}', 1)];
    const ops = upsertEgressRows(prev, next, 1);
    assert.equal(ops.length, 1);
    const u = ops[0] as UpdateOp;
    assert.equal(u.rid, -1);
    assert.equal(u.bytes, TOOLS_B);
});

test("tools removal emits no D (head rows are never retired by the upsert)", () => {
    const prev = [toolsRow(TOOLS_A), stampedRow(1, '{"id":"r1","role":"user","text":"a"}')];
    const next = [stampedRow(1, '{"id":"r1","role":"user","text":"a"}', 1)];
    const ops = upsertEgressRows(prev, next, 1);
    assert.equal(countType(ops, "D"), 0, "the upsert never emits D");
});

test("replay round-trips the tools head row verbatim at rid -1", () => {
    const boot = upsertEgressRows([], [systemRow("SYS"), toolsRow(TOOLS_A)], 0);
    let view = egressReplay([], boot);
    const toolsAfterBoot = view.find((r) => r.msgid === EGRESS_TOOLS_MSGID);
    assert.ok(toolsAfterBoot, "tools row present after bootstrap replay");
    assert.equal(toolsAfterBoot!.rid, -1);
    assert.equal(toolsAfterBoot!.bytes, TOOLS_A);
    const upd = upsertEgressRows(view, [systemRow("SYS"), toolsRow(TOOLS_B)], 0);
    view = egressReplay(view, upd);
    const toolsAfterUpd = view.find((r) => r.msgid === EGRESS_TOOLS_MSGID);
    assert.equal(toolsAfterUpd!.rid, -1);
    assert.equal(toolsAfterUpd!.bytes, TOOLS_B, "replay applies the tools U byte-faithfully");
    assert.equal(view.filter((r) => r.msgid === EGRESS_TOOLS_MSGID).length, 1, "exactly one tools row");
});

test("buildEgressViewRows emits the tools row only for a non-empty declaration", () => {
    const withTools = buildEgressViewRows([], "SYS", TOOLS_A);
    assert.equal(withTools.length, 2);
    assert.equal(withTools[0].msgid, EGRESS_SYSTEM_MSGID);
    assert.equal(withTools[1].msgid, EGRESS_TOOLS_MSGID);
    assert.equal(withTools[1].type, "tools");
    assert.equal(withTools[1].bytes, TOOLS_A);
    // Absent / empty declaration → no tools row; system row unaffected.
    assert.equal(buildEgressViewRows([], "SYS", undefined).some((r) => r.msgid === EGRESS_TOOLS_MSGID), false);
    assert.equal(buildEgressViewRows([], "SYS", "").some((r) => r.msgid === EGRESS_TOOLS_MSGID), false);
    assert.equal(buildEgressViewRows([], undefined, TOOLS_A).length, 1, "tools row without a system row");
});

test("serve reads tools bytes from the flow and never rebuilds them into the core", () => {
    const view: EgressViewRow[] = [
        { rid: 0, msgid: EGRESS_SYSTEM_MSGID, tokens: 10, type: "system", bytes: "SYS", role: "system" },
        { rid: -1, msgid: EGRESS_TOOLS_MSGID, tokens: 10, type: "tools", bytes: TOOLS_A },
        { rid: 1, msgid: "", tokens: 5, type: "text", bytes: '{"id":"r1","role":"user","content":[{"type":"text","text":"hi"}]}', role: "user" },
    ];
    assert.equal(readFlowTools(view), TOOLS_A);
    assert.equal(readFlowTools([view[0], view[2]]), undefined, "no tools row → undefined");
    const core = rebuildCoreFromLog(view);
    assert.ok(core, "core rebuilds from the message rows");
    assert.equal(core!.length, 1, "system and tools head rows are both skipped");
});

test("clientToolsInput: top-level tools for anthropic / openai / google", () => {
    const tools = [{ name: "t1", description: "d" }];
    for (const protocol of ["anthropic", "openai", "google"]) {
        const got = clientToolsInput({ tools }, protocol, "messages");
        assert.equal(got, JSON.stringify(tools), `${protocol} stores the top-level tools declaration`);
    }
    assert.equal(clientToolsInput({ tools: [] }, "openai", "messages"), "[]", "explicit empty declaration → removal marker");
    assert.equal(clientToolsInput({}, "anthropic", "messages"), undefined, "absent declaration → none");
});

test("clientToolsInput: responses stores the leading additional_tools items", () => {
    const decl = [{ type: "additional_tools", tools: [{ type: "custom", name: "exec" }] }];
    const parsed = { input: [...decl, { type: "message", role: "user", content: "hi" }] };
    assert.equal(clientToolsInput(parsed, "responses", "input"), JSON.stringify(decl));
    // preambleToolItems (incremental hit) takes precedence.
    assert.equal(clientToolsInput({ input: [] }, "responses", "input", decl), JSON.stringify(decl));
    assert.equal(clientToolsInput({ input: [{ type: "message", role: "user", content: "hi" }] }, "responses", "input"), undefined);
});

test("F8 regression: incremental tail-append beside a tools head row appends AFTER history, never before it", () => {
    // prev: system + tools head rows plus two numbered messages.
    const prev: EgressViewRow[] = [
        systemRow("SYS"),
        toolsRow(TOOLS_A),
        stampedRow(1, '{"id":"r1","role":"user","content":[{"type":"text","text":"a"}]}'),
        stampedRow(2, '{"id":"r2","role":"assistant","content":[{"type":"text","text":"b"}]}'),
    ];
    // incremental tail-append: next carries the unchanged tools head row and a
    // fresh unnumbered tail (no system row, no bound seed rows). Before the fix
    // the tools head row's rid -1 was mistaken for the message anchor, so the
    // fresh turn was inserted BEFORE the history (I after:-1).
    const next: EgressViewRow[] = [
        toolsRow(TOOLS_A),
        { msgid: "", tokens: 5, type: "text", bytes: '{"id":"","role":"user","content":[{"type":"text","text":"NEW TURN"}]}', role: "user", direction: "req" },
    ];
    const ops = upsertEgressRows(prev, next, 2);
    assert.equal(countType(ops, "U"), 0, "unchanged tools head row emits no op");
    assert.equal(countType(ops, "I"), 1);
    const ins = ops.find((o) => o.type === "I") as InsertOp;
    assert.equal(ins.rid, 3, "fresh message takes the next dense number, not a head sentinel");
    assert.equal(ins.after, 2, "anchored after the last message (rid 2), NOT after the tools head row (rid -1)");
    const view = egressReplay(prev, ops);
    assert.deepEqual(view.map((r) => r.rid), [0, -1, 1, 2, 3], "history order preserved; new turn appended at the end");
});

// #9801 review-B: the non-idless patchResponsesInput path preserves the client's
// leading additional_tools run via slot.original. Serving the authoritative
// head-row declaration must emit it EXACTLY ONCE at input[0] — strip the
// preserved run first, never double-prepend.
test("serve: non-idless patch path emits the authoritative additional_tools exactly once (no double-prepend)", () => {
    const fn = { type: "function", name: "shell", description: "run a command", parameters: { type: "object", properties: {} }, strict: false };
    const toolsDecl = [{ type: "additional_tools", tools: [fn] }];
    const parsed = {
        model: "gpt-test",
        input: [...toolsDecl, { type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] }],
        tools: [fn],
    };
    // egressPlaneOn:false keeps canonical ids → a NON-idless projection, so toWire
    // takes patchResponsesInput (which preserves the leading additional_tools).
    const conv = CONVERTERS.responses.toCore(parsed, { egressPlaneOn: false });
    const projection = (conv.laneState as { projection?: { msgs: Array<{ id?: string }> } }).projection;
    assert.ok(projection && projection.msgs.length > 0 && projection.msgs.every((m) => m.id), "precondition: non-idless projection");
    const body = CONVERTERS.responses.toWire({
        core: conv.msgs, nudgeText: undefined, model: "gpt-test", flowSystem: "", tools: parsed.tools,
        parsed, session: { id: "sess-tools-serve", metadata: {} }, stream: true, opts: {}, config: {},
        upstreamOrigin: "http://127.0.0.1:1", strictEchoArmed: false, log: () => {},
        laneState: conv.laneState, storedToolsInput: JSON.stringify(toolsDecl),
    } as unknown as ToWireArgs);
    const input = body.input as Array<{ type?: string }>;
    let lead = 0;
    while (lead < input.length && input[lead].type === "additional_tools") lead++;
    assert.equal(lead, 1, "exactly ONE leading additional_tools item at input[0]");
    assert.equal(input.filter((i) => i.type === "additional_tools").length, 1, "no duplicated additional_tools anywhere in the body");
});
