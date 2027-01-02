import assert from "node:assert/strict";
import { test } from "node:test";
import { ACP_STATUS_OPEN, ACP_STATUS_CLOSE, createCore, defaultConfig, type CoreMessage } from "acp-kernel";
import { compressLoopResponsesJson } from "../src/compress-loop-responses.ts";
import { createResponsesAdapter, MAX_LOOP_ROUNDS, runCompressLoop } from "../src/loop/index.ts";
import type { ParsedStreamEvent, ParseStreamOpts } from "../src/loop/core.ts";
import { getStore } from "../src/persist.ts";
import { assembleIncrementalView, probeIncrResend, readLastAnchorRid } from "../src/server/egress-incremental.ts";
import { planEgressTurn } from "../src/server/egress-turn-planner.ts";
import { createHandoffReply } from "../src/server/handoff-response.ts";
import { CONVERTERS } from "../src/server/lane-converters.ts";
import { readResponsesWireTail, recordResponsesWireTail, resolveResponsesDelta, resolveResponsesRelay } from "../src/server/responses-delta-lane.ts";
import { getSession } from "../src/session.ts";
import { recordEgressTurn } from "../src/storage/egress-record.ts";

type Item = Record<string, unknown>;
type Frame = { type: string; item?: Item; item_id?: string; output_index?: number; delta?: string; response?: { output: Item[] } };
const lookup = { type: "function_call", id: "fc_get", name: "acp_status", call_id: "call_lookup", arguments: "{}" };
const native = { type: "function_call", id: "fc_native", name: "read", call_id: "call_native", arguments: '{ "file": "中文", "n": 0 }' };
const custom = { type: "custom_tool_call", id: "ctc_native", name: "exec", call_id: "call_custom", input: "run()\r\n" };
const reasoning = (id: string) => ({ type: "reasoning", id: "rs_" + id, encrypted_content: "opaque_" + id, summary: [] });
const message = (text: string) => ({ type: "message", id: "msg_reply", role: "assistant", content: [{ type: "output_text", text }] });
const added = (item: Item, output_index = 0) => ({ type: "response.output_item.added", output_index, item });
const done = (item: Item, output_index = 0) => ({ type: "response.output_item.done", output_index, item });
const completed = (...output: Item[]) => ({ type: "response.completed", response: { id: "resp_fixture", status: "completed", output } });

function stream(...items: Item[]): Response {
    return new Response(items.map(item => "data: " + JSON.stringify(item) + "\n\n").join(""));
}

function decode(buffer: Buffer): Frame[] {
    return buffer.toString().split(/\r?\n/).filter(line => line.startsWith("data: ")).map(line => JSON.parse(line.slice(6)));
}

async function collect(adapter: ReturnType<typeof createResponsesAdapter>, round: number, frames: Item[], opts?: ParseStreamOpts) {
    const wire: Frame[] = [];
    const calls: Extract<ParsedStreamEvent, { kind: "tool_call" }>[] = [];
    let text = "";
    for await (const event of adapter.parseStream(stream(...frames).body!, round, opts)) {
        if (event.kind === "meta" && (round === 1 || !event.firstRoundOnly)) wire.push(...decode(event.chunk));
        if (event.kind === "text") {
            text += event.delta;
            if (event.raw) wire.push(...decode(event.raw));
        }
        if (event.kind === "tool_call") calls.push(event);
    }
    const items = wire.filter(frame => frame.type === "response.output_item.done").map(frame => frame.item);
    return { wire, calls, text, items, terminal: decode(adapter.emitCompletion({}))[0] };
}

test("parallel anonymous private calls recover late IDs and fragmented arguments even at slot zero", async () => {
    const first = { ...lookup, id: undefined, name: undefined, arguments: "" };
    const second = { ...lookup, id: undefined, name: "search_context", call_id: undefined, arguments: "" };
    const search = { ...second, call_id: "call_search", arguments: '{"query":"x"}' };
    const result = await collect(createResponsesAdapter(), 1, [
        added(first), added(second, 1), added(native, 2),
        { type: "response.function_call_arguments.delta", output_index: 0, item_id: lookup.id, delta: "{}" },
        done(native, 2), done({ ...lookup, call_id: "", arguments: "" }), done(search, 1), done(search, 1), completed(lookup, search, native),
    ]);
    assert.deepEqual(result.calls.map(c => [c.name, c.callId, c.arguments]), [
        [lookup.name, lookup.call_id, "{}"], [search.name, search.call_id, search.arguments], [native.name, native.call_id, native.arguments],
    ]);
    assert.deepEqual(result.wire, [added(native), done(native)]);
    assert.deepEqual(result.terminal.response?.output, [native]);
});

test("distinct parallel private items with one recycled call ID still get separate replay pairs", async () => {
    const other = { ...lookup, id: "fc_other", arguments: '{"scope":"uncompressed"}' };
    const result = await collect(createResponsesAdapter(), 1, [
        added(lookup), added(other, 1), done(lookup), done(other, 1), completed(lookup, other),
    ]);
    assert.deepEqual(result.calls.map(c => c.arguments), [lookup.arguments, other.arguments]);
    assert.equal(result.calls[0].callId, lookup.call_id);
    assert.notEqual(result.calls[1].callId, lookup.call_id);
    assert.match(result.calls[1].callId, /^call_[a-z0-9-]{1,59}$/i);
    assert.deepEqual(result.wire, []);
});

test("a public done-only tool at a reused slot does not complete the pending private call", async () => {
    const internal = { ...lookup, id: undefined };
    const result = await collect(createResponsesAdapter(), 1, [added(internal), done(native), done(internal), completed(native, internal)]);
    assert.deepEqual(result.calls.map(c => [c.name, !!c.passthrough]), [[native.name, true], [lookup.name, false]]);
    assert.deepEqual(result.wire, [done(native)]);
});

for (const tool of [native, custom]) {
    test(tool.type + " retains public identity from added or completed and never receives a private ID", async () => {
        const partial = { ...tool, call_id: undefined };
        const args = "input" in tool ? tool.input : tool.arguments;
        for (const [start, end] of [[tool, partial], [partial, tool], [partial, partial]]) {
            const result = await collect(createResponsesAdapter(), 1, [added(start), done(partial), completed(end)]);
            const expected = start.call_id || end.call_id;
            assert.deepEqual(result.calls.map(c => [c.callId, c.arguments, c.passthrough]), [[expected ?? "", args, true]]);
            assert.deepEqual(result.items.map(i => i?.call_id), [expected]);
            assert.deepEqual(result.terminal.response?.output, result.items);
        }
    });
}

test("a late public function name releases its complete original lifecycle", async () => {
    const head = { ...native, name: undefined, arguments: "" };
    const delta = { type: "response.function_call_arguments.delta", item_id: native.id, output_index: 0, delta: native.arguments };
    const result = await collect(createResponsesAdapter(), 1, [
        added(head), delta, done({ ...native, id: undefined, call_id: undefined, arguments: "" }), completed(native),
    ]);
    assert.deepEqual(result.wire, [added({ ...native, arguments: "" }), delta, done(native)]);
});

test("mixed terminal output repairs missing native calls once, preserving shared reasoning", async () => {
    const rs = reasoning("shared");
    const result = await collect(createResponsesAdapter(), 1, [
        added(rs), done(rs), added(lookup, 1), done(lookup, 1), completed(rs, lookup, native, custom),
    ]);
    assert.deepEqual(result.calls.map(c => c.callId), [lookup.call_id, native.call_id, custom.call_id]);
    assert.deepEqual(result.items, [rs, native, custom]);
    assert.deepEqual(result.terminal.response?.output, result.items);
    assert.deepEqual(result.wire.map(frame => frame.output_index), [0, 0, 1, 1, 2, 2]);
});

test("terminal-only shared reasoning precedes already closed tools exactly once", async () => {
    const rs = reasoning("late_shared");
    const result = await collect(createResponsesAdapter(), 1, [done(lookup, 1), done(native, 2), completed(rs, lookup, native)]);
    assert.deepEqual(result.terminal.response?.output, [rs, native]);
    assert.deepEqual(result.wire, [added(rs), done(rs), done(native, 1)]);
    assert.deepEqual(result.calls.map(call => call.callId), [lookup.call_id, native.call_id]);
});

test("a terminal fills holes and completes the shared reasoning without duplicating public calls", async () => {
    const first = reasoning("early");
    const second = reasoning("second");
    const partial = { ...first, encrypted_content: undefined };
    const result = await collect(createResponsesAdapter(), 1, [
        added(partial), done(partial), done(lookup, 2), added(native, 3), done(native, 3), done(native, 3), done(custom, 4),
        completed(first, second, lookup, native, custom), completed(native),
    ]);
    assert.deepEqual(result.terminal, completed(first, second, native, custom));
    assert.deepEqual(result.items, [first, second, native, custom]);
    assert.deepEqual(result.wire.map(frame => frame.output_index), [0, 0, 1, 1, 2, 2, 3]);
    assert.deepEqual(result.calls.map(call => call.callId), [lookup.call_id, native.call_id, custom.call_id]);
});

test("a public call keeps terminal encrypted content even when its reasoning already streamed", async () => {
    const rs = reasoning("upgraded");
    const partial = { ...rs, encrypted_content: undefined };
    const result = await collect(createResponsesAdapter(), 1, [
        added(partial), done(partial), done(lookup, 1), done(native, 2), completed(rs, lookup, native),
    ]);
    assert.deepEqual(result.terminal, completed(rs, native));
    assert.deepEqual(result.items.map(item => item?.id), [rs.id, native.id]);
});

test("a new reasoning group isolates all opaque items belonging only to the private call", async () => {
    const first = reasoning("hidden_one");
    const second = reasoning("hidden_two");
    const visible = reasoning("visible");
    const output = [first, second, lookup, visible, native];
    const head = { type: "response.in_progress", response: { output } };
    const result = await collect(createResponsesAdapter(), 1, [head, done(lookup, 2), done(native, 4), completed(...output)]);
    assert.deepEqual(result.wire, [{ ...head, response: { output: [visible, native] } }, added(visible), done(visible), done(native, 1)]);
    assert.deepEqual(result.terminal, completed(visible, native));
    assert.deepEqual(result.calls.map(call => call.callId), [lookup.call_id, native.call_id]);
});

test("sparse repeated tool envelopes drain on failure and EOF without filling nonexistent slots", async () => {
    const index = Number.MAX_SAFE_INTEGER;
    const failed = { type: "response.failed", response: { status: "failed", output: [lookup, native] } };
    for (const end of [[], [failed]]) {
        const result = await collect(createResponsesAdapter(), 1, [done(lookup, 2), done(native, index), done(native, index), ...end]);
        assert.deepEqual(result.wire, [done(native)]);
        if (end.length) {
            assert.deepEqual(result.calls, []);
            assert.deepEqual(result.terminal, { ...failed, response: { ...failed.response, output: [native] } });
        }
    }
});

test("a missing earlier slot does not hold back public argument deltas until completion", async () => {
    const rs = reasoning("before_delta");
    const head = { ...native, arguments: "" };
    const delta = { type: "response.function_call_arguments.delta", item_id: native.id, output_index: 2, delta: native.arguments };
    const progress = { type: "response.in_progress", response: { output: [] } };
    const result = await collect(createResponsesAdapter(), 1, [
        done(lookup, 1), added(head, 2), delta, progress, done(native, 2), completed(rs, lookup, native),
    ]);
    assert.deepEqual(result.wire, [added(head), { ...delta, output_index: 0 }, progress, done(native)]);
    assert.deepEqual(result.terminal, completed(rs, native));
});

test("already published calls gain only their own late reasoning in the terminal", async () => {
    const rs = reasoning("shifted_shared");
    const hidden = reasoning("unrelated");
    const other = { ...lookup, id: "fc_another", call_id: "call_another" };
    const result = await collect(createResponsesAdapter(), 1, [
        done(lookup), done(native, 1), done(hidden, 2), done(other, 3), completed(rs, lookup, native, hidden, other),
    ]);
    assert.deepEqual(result.wire, [done(native)]);
    assert.deepEqual(result.terminal, completed(rs, native));
    assert.deepEqual(result.calls.map(call => call.callId), [lookup.call_id, native.call_id, other.call_id]);
});

test("a large sparse action streams without claiming opaque reasoning across a missing slot", async () => {
    const hidden = reasoning("large_private");
    const shared = reasoning("large_shared");
    const action = { ...custom, input: "x".repeat(65536) };
    const progress = { type: "response.in_progress", response: { output: [] } };
    const result = await collect(createResponsesAdapter(), 1, [
        done(hidden), done(lookup, 1), done(action, 3), progress, completed(hidden, lookup, shared, action),
    ]);
    assert.deepEqual(result.wire.map(frame => frame.item?.id ?? frame.type), [action.id, progress.type]);
    assert.deepEqual(result.terminal.response?.output.map(item => item.id), [shared.id, action.id]);
});

test("the proxy classifier uses the session's active name and also recognizes original-image reads", async () => {
    for (const name of ["acp_read_original_image", "dynamic_fixture", "read"]) {
        const item = { ...lookup, name, call_id: "  " };
        const opts = name === "acp_read_original_image" ? undefined : { isProxyTool: (tool: string) => tool === "dynamic_fixture" };
        const result = await collect(createResponsesAdapter(), 1, [added(item), done(item), completed(item)], opts);
        if (name === "read") {
            assert.deepEqual(result.items, [item]);
            assert.equal(result.calls[0].passthrough, true);
        } else {
            assert.deepEqual(result.wire, []);
            assert.match(result.calls[0].callId, /^call_[a-z0-9-]{1,59}$/i);
        }
    }
});

test("continuation merges a native search and an idless partial message with prior visible markers", async () => {
    const adapter = createResponsesAdapter();
    const first = await collect(adapter, 1, [completed(reasoning("private"), lookup)]);
    assert.deepEqual(first.wire, []);
    assert.deepEqual(first.terminal.response?.output, []);
    assert.deepEqual(first.calls.map(call => call.callId), [lookup.call_id]);
    const marker = decode(adapter.emitMarker(lookup.name, "local progress")).at(-1)!;
    const search = { type: "web_search_call", id: "ws_fixture", status: "completed" };
    const reply = { ...message("one two"), id: undefined };
    const result = await collect(adapter, 2, [
        added(search), { type: "response.web_search_call.searching", item_id: search.id, output_index: 0 }, done(search),
        added({ ...reply, content: [] }, 1), { type: "response.output_text.delta", output_index: 1, content_index: 0, delta: "one " },
        completed(search, reply),
    ]);
    assert.equal(marker.output_index, 0);
    assert.deepEqual(result.wire.map(frame => frame.output_index), [1, 1, 1, 2, 2, 2, 2, 2, 2]);
    assert.equal(result.text, "one two");
    assert.match(String(result.items[1]?.id), /^msg-proxy-2-/);
    assert.ok(result.wire.filter(frame => frame.type === "response.output_text.delta").every(frame => frame.item_id === result.items[1]?.id));
    assert.deepEqual(result.terminal.response?.output, [marker.item, ...result.items]);
});

for (const status of ["failed", "incomplete"]) {
    test(status + " strips private output without synthesizing a call or losing terminal details", async () => {
        const rs = reasoning("hidden");
        const response = { id: "resp_failed", status, output: [rs, lookup], error: { code: "upstream" } };
        const terminal = { type: "response." + status, response };
        const result = await collect(createResponsesAdapter(), 1, [terminal]);
        assert.deepEqual(result.calls, []);
        assert.deepEqual(result.terminal, { ...terminal, response: { ...response, output: [] } });
    });
}

const request = { model: "fixture", input: [{ type: "message", role: "user", content: "inspect" }] };
const options = { url: "https://example.invalid/responses", headers: {} };
function context(id: string, textProtocol: boolean) {
    return {
        core: createCore(), config: defaultConfig(200000), messages: [], session: getSession(id),
        log: () => {}, protocol: "responses" as const, textProtocol,
    };
}

const created = (id: string) => ({ type: "response.created", response: { id, status: "in_progress", output: [] } });

// Book the real first reply, then echo its issued anchor and the client's
// result through the incremental probe and the outbound Responses converter.
async function nextWire(id: string, frames: readonly Item[], expected: typeof native | typeof custom | null = native) {
    const ctx = context("wire-" + id, false);
    const { session, log } = ctx;
    const st = getStore().egressOpLogStore();
    assert.ok(st);
    const sessionId = session.id;
    const conversation: CoreMessage[] = [{ id: "u1", role: "user", contentType: "text", text: "inspect" }];
    recordEgressTurn(planEgressTurn({ store: st, sessionId, prev: undefined, conversation, systemText: "", nowMs: Date.now() }));
    recordResponsesWireTail(session, "resp_old");
    const reply = createHandoffReply(session, undefined, "responses");
    const output: Frame[] = [];
    for await (const bytes of runCompressLoop(stream(...frames).body!, { ...ctx, reply, messages: conversation },
        structuredClone(request), options, createResponsesAdapter())) output.push(...decode(bytes));
    assert.equal(output.at(-1)?.type, "response.completed");
    const visible = output.at(-1)!.response!.output;
    const calls = visible.filter(item => item.type === "function_call" || item.type === "custom_tool_call");
    assert.deepEqual(calls.map(item => item.call_id), expected ? [expected.call_id] : []);
    const result = expected ? { type: expected.type + "_output", call_id: calls[0].call_id, output: "read result" }
        : { role: "user", content: "continue" };
    const parsed = { ...request, input: [...request.input, ...visible, result], previous_response_id: "resp_client" };
    const probe = probeIncrResend({ gate: { protocol: "responses", pfOwned: false, responsesCompact: false },
        gateOn: true, bodyText: JSON.stringify(parsed) });
    assert.ok(probe);
    const lastAnchorRid = readLastAnchorRid(sessionId);
    assert.equal(probe.hit.anchorRid, lastAnchorRid);
    const view = assembleIncrementalView({ hit: probe.hit, st, sessionId, log, lastAnchorRid });
    assert.equal(view.tailCount, 1);
    const wire = CONVERTERS.responses.toWire({
        core: view.core, model: request.model, flowSystem: "", nudgeText: undefined, tools: undefined,
        parsed, session, stream: true, log, config: ctx.config, upstreamOrigin: options.url, strictEchoArmed: false,
        opts: {
            host: "127.0.0.1", port: 0, upstream: options.url, routes: {},
            kernelConfig: ctx.config, modelContextLimit: ctx.config.modelContextLimit,
            compress: { injectTool: false, injectNudge: false }, promptCache: { routing: "auto" },
            sessionHeader: "x-acp-session", log: false, debug: false, passthrough: false,
            autoUpdate: false, mitm: { enabled: false, domains: [] },
        },
        relay: { tailDelta: resolveResponsesDelta(view.reconcile, resolveResponsesRelay(session), view.seedCount) },
    });
    return { wire, tail: readResponsesWireTail(session) };
}

const renamed = { ...native, call_id: "call_renamed" };
for (const [name, tool, frames] of [
    ["mixed", native, [created("resp_fixture"), completed(reasoning("shared"), lookup, native)]],
    ["renamed-done", native, [created("resp_fixture"), added(native), done(renamed), completed(renamed)]],
    ["renamed-terminal", native, [created("resp_fixture"), added(native), done(native), completed(renamed)]],
    ["mixed-no-created", native, [completed(lookup, native)]],
    ["renamed-custom", custom, [created("resp_fixture"), added(custom), done(custom), completed({ ...custom, call_id: "call_new" })]],
] as const) {
    test("wire continuation rebuilds the public pair after " + name, async () => {
        const { wire, tail } = await nextWire(name, frames, tool);
        assert.equal(wire.previous_response_id, undefined);
        assert.equal(tail, undefined);
        const pair = (wire.input as Item[]).filter(item => item.call_id);
        assert.deepEqual(pair.map(item => item.call_id), [tool.call_id, tool.call_id]);
        assert.equal(pair[0].name, tool.name);
        assert.equal(pair[1].output, "read result");
    });
}

test("wire continuation keeps an aligned public call incremental", async () => {
    const { wire } = await nextWire("aligned", [created("resp_fixture"), added(native), done(native), completed(native)]);
    assert.equal(wire.previous_response_id, "resp_fixture");
    assert.deepEqual((wire.input as Item[]).map(item => [item.type, item.call_id]), [["function_call_output", native.call_id]]);
});

test("wire continuation keeps a text-only turn incremental", async () => {
    const { wire } = await nextWire("text", [created("resp_fixture"), completed(message("ready"))], null);
    assert.equal(wire.previous_response_id, "resp_fixture");
    assert.equal((wire.input as Item[]).length, 1);
});

test("wire continuation resumes at a fresh response after a private-only round", async t => {
    const fetch = t.mock.method(globalThis, "fetch", async () => stream(created("resp_fixture"), completed(native)));
    const { wire } = await nextWire("resumed", [created("resp_internal"), completed(lookup)]);
    assert.equal(fetch.mock.callCount(), 1);
    assert.equal(wire.previous_response_id, "resp_fixture");
    assert.deepEqual((wire.input as Item[]).map(item => [item.type, item.call_id]), [["function_call_output", native.call_id]]);
});

for (const textProtocol of [false, true]) {
    test("replay keeps reasoning with its matching pair across reused private IDs, textProtocol=" + textProtocol, async t => {
        const history: Item[][] = [];
        const first = reasoning("first");
        const second = reasoning("second");
        const visible = reasoning("public");
        const action = { ...custom, name: lookup.name };
        t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
            history.push(JSON.parse(String(init.body)).input);
            if (history.length === 1) return stream(completed(second, lookup));
            if (history.length === 2) return stream(completed(visible, action));
            return stream(completed(message("unexpected extra round")));
        });
        const adapter = createResponsesAdapter(textProtocol);
        const output: Frame[] = [];
        const initial = stream(added(first), done(first), added({ ...lookup, call_id: undefined }, 1), done(lookup, 1), completed(first, lookup));
        for await (const bytes of runCompressLoop(initial.body!, context("private-replay-" + textProtocol, textProtocol),
            structuredClone(request), options, adapter)) output.push(...decode(bytes));
        assert.equal(history.length, 2);
        assert.deepEqual(history[0].slice(-3).map(i => i.type), ["reasoning", "function_call", "function_call_output"]);
        assert.deepEqual(history[0].at(-3), first);
        assert.deepEqual(history[1].filter(i => i.type === "reasoning"), [first, second]);
        const ids = history[1].filter(i => i.call_id).map(i => i.call_id);
        assert.equal(ids.length, 4);
        assert.deepEqual(ids.slice(0, 2), [lookup.call_id, lookup.call_id]);
        assert.notEqual(ids[2], ids[0]);
        assert.equal(ids[2], ids[3]);
        const items = output.filter(frame => frame.type === "response.output_item.done");
        assert.deepEqual(items.slice(-2).map(frame => frame.item), [visible, action]);
        assert.deepEqual(items.map(frame => frame.output_index), items.map((_, index) => index));
        assert.deepEqual(output.at(-1)?.response?.output, items.map(frame => frame.item));
        assert.ok(!JSON.stringify(output).includes("opaque_first"));
        assert.ok(!JSON.stringify(output).includes("opaque_second"));
    });
}

test("JSON hides private calls and keeps custom input verbatim even with a reserved name", async t => {
    const fetch = t.mock.method(globalThis, "fetch", async () => Response.json(completed().response));
    const action = { ...custom, name: lookup.name };
    const rs = reasoning("shared");
    const result = await compressLoopResponsesJson(completed(rs, lookup, action).response,
        { ...context("private-json", true), visibilityMarkers: false }, structuredClone(request), options);
    assert.equal(fetch.mock.callCount(), 0);
    assert.deepEqual(result.output, [rs, action]);
});

test("completion keeps the public ID and exact arguments even if its snapshot lost both", async () => {
    for (const item of [native, custom]) {
        const partial = { ...item, call_id: undefined, [item.type === "function_call" ? "arguments" : "input"]: "" };
        const result = await collect(createResponsesAdapter(), 1, [added(item), done(item), completed(partial)]);
        assert.deepEqual(result.items, [item]);
        assert.deepEqual(result.terminal.response?.output, result.items);
    }
});

test("a terminal-only name, arguments and ID complete a deferred call together", async () => {
    for (const item of [lookup, native, custom]) {
        const partial = { ...item, name: undefined, call_id: undefined, [item.type === "custom_tool_call" ? "input" : "arguments"]: "" };
        const result = await collect(createResponsesAdapter(), 1, [added(partial), done(partial), completed(item)]);
        assert.deepEqual(result.calls.map(c => [c.name, c.callId, c.arguments]), [[item.name, item.call_id, "input" in item ? item.input : item.arguments]]);
        assert.deepEqual(result.items, item === lookup ? [] : [item]);
    }
});

test("whole message frames strip echoed markers while public arguments and reasoning stay byte-exact", async () => {
    const marker = "\u{1F4E6} [ACP] Compressed m00010–m00040 → 1 block(s).\n";
    const text = marker + "real";
    const reply = message(text);
    const rs = { ...reasoning("summary"), summary: [{ type: "summary_text", text }] };
    const action = { ...custom, input: text };
    const result = await collect(createResponsesAdapter(), 1, [
        added(rs), done(rs), added({ ...reply, content: [] }, 1),
        { type: "response.output_text.delta", output_index: 1, item_id: reply.id, delta: text },
        { type: "response.output_text.done", output_index: 1, item_id: reply.id, text },
        done(reply, 1), added(action, 2), done(action, 2), completed(rs, reply, action),
    ]);
    assert.equal(result.text, "real");
    assert.deepEqual(result.items, [rs, message("real"), action]);
    assert.deepEqual(result.terminal.response?.output, result.items);
});

test("a closed private item before an unsuccessful terminal does not run or continue", async t => {
    const fetch = t.mock.method(globalThis, "fetch", async () => stream(completed()));
    for (const status of ["failed", "incomplete"]) {
        const terminal = { type: "response." + status, response: { id: "resp_bad", status, output: [lookup] } };
        const upstream = stream(added(lookup), done(lookup), terminal);
        const output: Frame[] = [];
        for await (const bytes of runCompressLoop(upstream.body!, context("unsuccessful-" + status, false),
            structuredClone(request), options, createResponsesAdapter())) output.push(...decode(bytes));
        assert.deepEqual(output, [{ ...terminal, response: { ...terminal.response, output: [] } }]);
    }
    assert.equal(fetch.mock.callCount(), 0);
});

test("a summary streams before the private call and replays before its adjacent commentary", async t => {
    const rs = reasoning("comment");
    const text = "summarizing";
    const withSummary = { ...rs, summary: [{ type: "summary_text", text }] };
    const progress = message("checking");
    const inputs: Item[][] = [];
    t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
        inputs.push(JSON.parse(String(init.body)).input);
        return stream(completed(message("complete")));
    });
    const summary = { type: "response.reasoning_summary_text.delta", output_index: 0, item_id: rs.id, delta: text };
    const upstream = stream(added(rs), summary, done(withSummary), completed(withSummary, progress, lookup));
    const output: Frame[] = [];
    for await (const bytes of runCompressLoop(upstream.body!, context("summary-replay", false),
        structuredClone(request), options, createResponsesAdapter())) output.push(...decode(bytes));
    assert.deepEqual(output.slice(0, 3), [added(rs), summary, done(withSummary)]);
    assert.deepEqual(inputs[0].slice(-4).map(item => item.type), ["reasoning", "message", "function_call", "function_call_output"]);
    assert.deepEqual(inputs[0].at(-4), withSummary);
    assert.deepEqual(output.at(-1)?.response?.output, output.filter(frame => frame.type === "response.output_item.done").map(frame => frame.item));
});

for (const identified of [false, true]) {
    test("recycled call IDs resolve by slot when both done events omit id, identified=" + identified, async () => {
        const a = { ...lookup, id: identified ? "fc_a" : undefined, arguments: '{"scope":"compressed"}' };
        const b = { ...lookup, id: identified ? "fc_b" : undefined, arguments: '{"scope":"uncompressed"}' };
        const result = await collect(createResponsesAdapter(), 1, [
            added({ ...a, arguments: "" }), added({ ...b, arguments: "" }, 1),
            done({ ...b, id: undefined }, 1), done({ ...a, id: undefined }), completed(a, b),
        ]);
        assert.deepEqual(result.calls.map(call => call.arguments), [a.arguments, b.arguments]);
        assert.equal(result.calls[0].callId, lookup.call_id);
        assert.notEqual(result.calls[1].callId, lookup.call_id);
        assert.deepEqual(result.wire, []);
    });
}

test("private calls keep their output order when the first ID arrives in the terminal", async () => {
    const early = { ...lookup, call_id: undefined };
    const later = { ...lookup, call_id: "call_later", id: "fc_later" };
    const result = await collect(createResponsesAdapter(), 1, [
        added(early), done(early), added(later, 1), done(later, 1), completed(lookup, later),
    ]);
    assert.deepEqual(result.calls.map(call => call.callId), [lookup.call_id, later.call_id]);
});

for (const tool of [native, custom]) {
    test(tool.type + " incomplete delta gives way to the terminal arguments", async () => {
        const field = "input" in tool ? "input" : "arguments";
        const value = "input" in tool ? tool.input : tool.arguments;
        const head = { ...tool, [field]: "" };
        const type = "input" in tool ? "response.custom_tool_call_input.delta" : "response.function_call_arguments.delta";
        const delta = { type, output_index: 0, item_id: tool.id, delta: value.slice(0, 3) };
        const result = await collect(createResponsesAdapter(), 1, [added(head), delta, done(head), completed(tool)]);
        assert.deepEqual(result.calls.map(call => call.arguments), [value]);
        assert.deepEqual(result.items, [tool]);
        assert.deepEqual(result.terminal.response?.output, [tool]);
        assert.deepEqual(result.wire.filter(frame => frame.type === type), [delta]);
    });
}

test("failed and incomplete snapshots retain unfinished public output without inventing live events", async () => {
    const reply = message("partial");
    for (const status of ["failed", "incomplete"]) {
        const response = { status, id: "resp_error", output: [reply, lookup, native, custom] };
        const terminal = { type: "response." + status, response };
        const result = await collect(createResponsesAdapter(), 1, [terminal]);
        assert.deepEqual(result.wire, []);
        assert.deepEqual(result.calls, []);
        assert.deepEqual(result.terminal, { ...terminal, response: { ...response, output: [reply, native, custom] } });
    }
});

test("created and in-progress snapshots omit private tools without dropping client tools", async () => {
    const heads = ["response.created", "response.in_progress"].map(type => ({
        type, response: { id: "resp_snapshot", status: "in_progress", output: [lookup, native] },
    }));
    const result = await collect(createResponsesAdapter(), 1, [...heads, completed(lookup, native)]);
    assert.deepEqual(result.wire.slice(0, 2), heads.map(frame => ({ ...frame, response: { ...frame.response, output: [native] } })));
});

test("completed wrappers with a conflicting response status never authorize a closed call", async t => {
    const fetch = t.mock.method(globalThis, "fetch", async () => stream(completed(message("unexpected"))));
    const upstream = stream(added(lookup), done(lookup), { type: "response.completed", response: { status: "failed", output: [lookup] } });
    const output: Frame[] = [];
    for await (const bytes of runCompressLoop(upstream.body!, context("bad-wrapper", false),
        structuredClone(request), options, createResponsesAdapter())) output.push(...decode(bytes));
    assert.equal(fetch.mock.callCount(), 0);
    assert.equal(output.at(-1)?.type, "response.failed");
});

test("an incomplete private item in a completed response remains hidden without dispatch", async () => {
    const partial = { ...lookup, status: "incomplete" };
    for (const frames of [
        [completed(partial)],
        [added(lookup), done(lookup), completed(partial)],
        [added(lookup), done({ ...lookup, status: "completed", arguments: "" }), completed(partial)],
    ]) {
        const result = await collect(createResponsesAdapter(), 1, frames);
        assert.deepEqual(result.calls, []);
        assert.deepEqual(result.wire, []);
        assert.deepEqual(result.terminal.response?.output, []);
    }
});

test("a private call cannot attach its reasoning to a same-name historical call", async t => {
    const rs = reasoning("recent");
    const history: Item[][] = [];
    t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
        history.push(JSON.parse(String(init.body)).input);
        return stream(completed(message("ok")));
    });
    const prior = { toolName: lookup.name, toolCallId: lookup.call_id };
    const messages = [
        { ...prior, id: "prior", role: "assistant", contentType: "tool-call", text: "{}" },
        { ...prior, id: "prior_result", role: "tool", contentType: "tool-result", text: "ok" },
        { id: "go", role: "user", contentType: "text", text: "go" },
    ] satisfies CoreMessage[];
    const upstream = stream(completed(rs, lookup));
    const output: Frame[] = [];
    for await (const bytes of runCompressLoop(upstream.body!, { ...context("previous-id", false), messages },
        structuredClone(request), options, createResponsesAdapter())) output.push(...decode(bytes));
    assert.equal(output.at(-1)?.type, "response.completed");
    assert.deepEqual(history[0].filter(item => item.type === "reasoning"), [rs]);
    const ids = history[0].filter(item => item.call_id).map(item => item.call_id);
    assert.equal(ids.length, 4);
    assert.deepEqual(ids.slice(0, 2), [lookup.call_id, lookup.call_id]);
    assert.notEqual(ids[2], ids[0]);
    assert.equal(ids[2], ids[3]);
});

test("opaque reasoning arriving late replays only on the matching private continuation", async t => {
    const rs = reasoning("late");
    const partial = { ...rs, encrypted_content: undefined };
    const inputs: Item[][] = [];
    t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
        inputs.push(JSON.parse(String(init.body)).input);
        return stream(completed(message("ok")));
    });
    for (const early of [[], [added(partial), done(partial)]]) {
        const upstream = stream(...early, added(lookup, 1), done(lookup, 1), completed(rs, lookup));
        const output: Frame[] = [];
        for await (const bytes of runCompressLoop(upstream.body!, context("late-reasoning-" + early.length, false),
            structuredClone(request), options, createResponsesAdapter())) output.push(...decode(bytes));
        assert.deepEqual(inputs.at(-1)?.at(-3), rs);
        assert.ok(!JSON.stringify(output).includes(rs.id));
    }
});

test("a done-only message reaches the client and the private continuation exactly once", async t => {
    const progress = message("progress");
    const inputs: Item[][] = [];
    t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
        inputs.push(JSON.parse(String(init.body)).input);
        return stream(completed(message("ok")));
    });
    const upstream = stream(done(progress), done(lookup, 1), completed(progress, lookup));
    const output: Frame[] = [];
    for await (const bytes of runCompressLoop(upstream.body!, { ...context("done-only", false), visibilityMarkers: false },
        structuredClone(request), options, createResponsesAdapter())) output.push(...decode(bytes));
    assert.deepEqual(output.filter(frame => frame.delta).map(frame => frame.delta), ["progress", "ok"]);
    assert.equal(output[0].type, "response.output_item.added");
    assert.equal(inputs[0].at(-3)?.type, "message");
    assert.ok(JSON.stringify(inputs[0].at(-3)).includes("progress"));
});

test("a client-owned local shell action blocks private continuation without changing its payload", async t => {
    const fetch = t.mock.method(globalThis, "fetch", async () => stream(completed(message("unexpected"))));
    const shell = { type: "local_shell_call", id: "ls_one", call_id: "call_shell", action: { type: "exec", command: ["fixture"] } };
    const upstream = stream(completed(lookup, shell));
    const output: Frame[] = [];
    for await (const bytes of runCompressLoop(upstream.body!, { ...context("native-action", false), visibilityMarkers: false },
        structuredClone(request), options, createResponsesAdapter())) output.push(...decode(bytes));
    assert.equal(fetch.mock.callCount(), 0);
    assert.deepEqual(output.at(-1)?.response?.output, [shell]);
});

test("text protocol emits its cleaned partial message in the incomplete terminal", async () => {
    const reply = message("approved partial");
    const terminal = { type: "response.incomplete", response: { status: "incomplete", output: [reply] } };
    const upstream = stream(added({ ...reply, content: [] }),
        { type: "response.output_text.delta", item_id: reply.id, output_index: 0, content_index: 0, delta: reply.content[0].text },
        done(reply), terminal);
    const output: Frame[] = [];
    for await (const bytes of runCompressLoop(upstream.body!, context("partial-text", true),
        structuredClone(request), options, createResponsesAdapter(true))) output.push(...decode(bytes));
    const completedItems = output.filter(frame => frame.type === "response.output_item.done").map(frame => frame.item);
    assert.equal(completedItems.length, 1);
    assert.deepEqual(output.at(-1)?.response?.output, completedItems);
});

test("JSON keeps the original public text parts and the reasoning attached to the public action", async () => {
    const shared = reasoning("shared");
    const parts = { ...message("A😀 "), content: [{ type: "output_text", text: "A😀 " }, { type: "output_text", text: "\r\nB" }] };
    const response = { status: "completed", output: [parts, reasoning("private"), lookup, shared, native] };
    const result = await compressLoopResponsesJson(structuredClone(response),
        { ...context("json-parts", true), visibilityMarkers: false }, structuredClone(request), options);
    assert.deepEqual(result.output, [parts, shared, native]);
});

test("incomplete JSON strips text triggers and hidden items without running either", async t => {
    const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ output: [] }));
    const reply = message("brief " + ACP_STATUS_OPEN + "{}" + ACP_STATUS_CLOSE);
    const result = await compressLoopResponsesJson({ status: "incomplete", output: [reply, lookup] },
        context("json-incomplete", true), structuredClone(request), options);
    assert.deepEqual(result.output, [message("brief ")]);
    assert.equal(fetch.mock.callCount(), 0);
});

for (const status of [undefined, "completed"]) {
    for (const detail of [{ error: { message: "rejected" } }, { incomplete_details: { reason: "max_output_tokens" } }]) {
        const key = String(status) + "-" + Object.keys(detail)[0];
        test("JSON prevents private dispatch on contradictory metadata: " + key, async t => {
            const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ output: [] }));
            const logs: string[] = [];
            const ctx = { ...context("json-" + key, true), log: (line: string) => logs.push(line) };
            const compress = { ...lookup, name: "compress" };
            const reply = message("partial " + ACP_STATUS_OPEN + "{}" + ACP_STATUS_CLOSE);
            const result = await compressLoopResponsesJson({ status, ...detail, output: [reply, compress, native] },
                ctx, structuredClone(request), options);
            assert.deepEqual(result, { status, ...detail, output: [message("partial "), native] });
            assert.equal(fetch.mock.callCount(), 0);
            assert.equal(logs.some(line => line.includes("compress call had no valid ranges")), false);
        });
    }
}

test("JSON skips incomplete tools and keeps local shell actions out of the continuation loop", async t => {
    const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ output: [] }));
    const shell = { type: "local_shell_call", id: "ls_one", call_id: "call_shell", action: { type: "exec", command: ["fixture"] } };
    const compress = { ...lookup, name: "compress" };
    for (const output of [[{ ...compress, status: "incomplete" }], [compress, shell]]) {
        const ctx = { ...context("json-native-" + output.length, true), visibilityMarkers: false };
        const result = await compressLoopResponsesJson({ status: "completed", output }, ctx, structuredClone(request), options);
        assert.equal(fetch.mock.callCount(), 0);
        assert.deepEqual(result.output, output.slice(1));
    }
});

test("JSON filters the final snapshot even when the private loop reaches its limit", async t => {
    const compress = { ...lookup, name: "compress" };
    const response = { status: "completed", output: [reasoning("private"), compress] };
    const fetch = t.mock.method(globalThis, "fetch", async () => Response.json(response));
    const result = await compressLoopResponsesJson(structuredClone(response),
        { ...context("json-limit", true), visibilityMarkers: false }, structuredClone(request), options);
    assert.equal(fetch.mock.callCount(), MAX_LOOP_ROUNDS);
    assert.deepEqual(result.output, []);
});

test("text-trigger continuation pairs reasoning with cleaned commentary only", async t => {
    const rs = reasoning("text_trigger");
    const history: Item[][] = [];
    t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
        history.push(JSON.parse(String(init.body)).input);
        return stream(completed(message("ok")));
    });
    const upstream = stream(completed(rs, message("brief " + ACP_STATUS_OPEN + "{}" + ACP_STATUS_CLOSE)));
    const output: Frame[] = [];
    for await (const bytes of runCompressLoop(upstream.body!, context("trigger-only", true),
        structuredClone(request), options, createResponsesAdapter(true))) output.push(...decode(bytes));
    assert.equal(output.at(-1)?.type, "response.completed");
    assert.deepEqual(history[0].at(-4), rs);
    assert.ok(JSON.stringify(history[0].at(-3)).includes("brief "));
    assert.ok(!JSON.stringify(history[0]).includes(ACP_STATUS_OPEN));
});

test("separate reasoning and commentary groups replay in their upstream order", async t => {
    const first = reasoning("first_group");
    const next = reasoning("next_group");
    const history: Item[][] = [];
    t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
        history.push(JSON.parse(String(init.body)).input);
        return stream(completed(message("ok")));
    });
    const upstream = stream(completed(first, message("first note"), next, { ...message("next note"), id: "msg_next" }, lookup));
    const output: Frame[] = [];
    for await (const bytes of runCompressLoop(upstream.body!, context("ordered-comments", false),
        structuredClone(request), options, createResponsesAdapter())) output.push(...decode(bytes));
    assert.equal(output.at(-1)?.type, "response.completed");
    const actions = history[0].filter(item => item.role !== "user");
    assert.deepEqual(actions.map(item => item.type), ["reasoning", "message", "reasoning", "message", "function_call", "function_call_output"]);
    assert.deepEqual(actions[0], first);
    assert.deepEqual(actions[2], next);
    assert.ok(JSON.stringify(actions[1]).includes("first note"));
    assert.ok(JSON.stringify(actions[3]).includes("next note"));
});

test("public tool IDs stay aligned with the first published call across conflicting snapshots", async () => {
    for (const tool of [native, custom]) {
        const changed = { ...tool, call_id: "call_different" };
        for (const frames of [[added(tool), done(tool), completed(changed)], [added(tool), done(changed), completed(changed)]]) {
            const result = await collect(createResponsesAdapter(), 1, frames);
            assert.deepEqual(result.calls.map(c => c.callId), [tool.call_id]);
            assert.deepEqual(result.wire, [added(tool), done(tool)]);
            assert.deepEqual(result.terminal.response?.output, [tool]);
        }
    }
});

test("late reasoning and an assigned item ID replay a shifted private tool only once", async t => {
    const history: Item[][] = [];
    t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
        history.push(JSON.parse(String(init.body)).input);
        return stream(completed(message("ok")));
    });
    const late = reasoning("shifted");
    const anonymous = { ...lookup, id: undefined };
    const upstream = stream(added(anonymous), done(anonymous), completed(late, lookup), completed(lookup));
    const output: Frame[] = [];
    for await (const bytes of runCompressLoop(upstream.body!, context("shifted-private", false),
        structuredClone(request), options, createResponsesAdapter())) output.push(...decode(bytes));
    assert.equal(history.length, 1);
    assert.deepEqual(history[0].filter(i => i.call_id).map(i => i.call_id), [lookup.call_id, lookup.call_id]);
    assert.deepEqual(history[0].at(-3), late);
    assert.equal(output.at(-1)?.type, "response.completed");
});

for (const lane of ["stream", "json", "json-mixed"]) {
    test("abort while queued for the session lock skips private mutations and continuation: " + lane, async t => {
        const fetch = t.mock.method(globalThis, "fetch", async () => Response.json(completed(message("unexpected")).response));
        const ctx = context("abort-under-lock-" + lane, false);
        ctx.config.blockOps = { enabled: true };
        ctx.session.state.blocks.push({
            blockId: "b1", active: true, summary: "keep", runId: "r1", generation: "young", tier: 1,
            survivedCount: 0, compressedTokens: 1, createdAt: 0, directMessageIds: [], effectiveMessageIds: [], directBlockIds: [],
        });
        const retire = { ...lookup, name: "acp_retire", arguments: '{"blockId":"b1"}' };
        let release!: () => void;
        const held = new Promise<void>(resolve => { release = resolve; });
        ctx.session.lockChain = held;
        const abort = new AbortController();
        const run = (async () => {
            if (lane !== "stream") {
                const initial = lane === "json" ? completed(retire) : completed(retire, native);
                const result = await compressLoopResponsesJson(initial.response, { ...ctx, signal: abort.signal },
                    structuredClone(request), options);
                return result.output;
            }
            const output: Frame[] = [];
            for await (const bytes of runCompressLoop(stream(completed(retire)).body!, ctx,
                structuredClone(request), options, createResponsesAdapter(), abort.signal)) output.push(...decode(bytes));
            return output;
        })();
        await new Promise<void>(resolve => setImmediate(resolve));
        const queued = ctx.session.lockChain !== held;
        abort.abort();
        release();
        const output = await run;
        assert.ok(queued);
        assert.equal(ctx.session.state.blocks[0].retired, undefined);
        assert.deepEqual(output, lane === "json-mixed" ? [native] : []);
        assert.equal(fetch.mock.callCount(), 0);
    });
}

test("shifted parallel private calls with a shared ID preserve both payloads in order", async () => {
    const a = { ...lookup, arguments: '{"scope":"compressed"}' };
    const b = { ...lookup, id: "fc_second", arguments: '{"scope":"uncompressed"}' };
    const result = await collect(createResponsesAdapter(), 1, [
        done({ ...a, id: undefined }), done({ ...b, id: undefined }, 1), completed(reasoning("shifted"), a, b),
    ]);
    assert.deepEqual(result.calls.map(c => c.arguments), [a.arguments, b.arguments]);
    assert.equal(result.calls[0].callId, a.call_id);
    assert.notEqual(result.calls[1].callId, a.call_id);
    assert.deepEqual(result.wire, []);
});
