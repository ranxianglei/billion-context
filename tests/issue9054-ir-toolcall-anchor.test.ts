// #9054 regression — the IR (responses) plugin pipe must emit a wire anchor
// message item BEFORE the terminal event for every booked completed turn,
// especially a reply ending on a tool-call part. Such a reply carries no text
// and no res tag, so without the anchor the client's incremental cut
// (pickCutIndex = max(lastAnchor, lastResTag)) keeps forking at the stale last
// TEXT row while the ledger's last res row has advanced to the tool-call row —
// stale-anchor 500 on the next request (dsh-IR-IR-S0-CB). Mirrors the streaming
// kernel loop's emitText(anchorTag) (core.ts, #9041) and the chat pipe's
// synthetic tail (#9051); the responses plugin pipe was the one STREAMING
// emission site #9041 missed.

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pipePluginResponsesWithStrip } from "../src/plugin.ts";
import { createHandoffReply } from "../src/server/handoff-response.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { recordEgressTurn, type EgressOpLogStore, type EgressSourceMsg } from "../src/storage/egress-record.ts";
import { planEgressTurn } from "../src/server/egress-turn-planner.ts";;
import { registerEgressPending, type EgressPendingTurn } from "../src/server/egress-pending.ts";
import { createSession, type Session } from "../src/session.ts";

// hermetic env — same contract as tests/egress-anchor-9036.test.ts
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-9054-ir-anchor-"));
process.env.BILI_CONFIG_FILE = path.join(dir, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_TEST_FORCE_FULL_DDL = "1";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
process.env.BILI_PERSIST_ZSTD = "0";

const LT = "\x3c";
const GT = "\x3e";

function makeRes(chunks: string[]) {
    return {
        writes: chunks,
        write(b: Buffer | string) {
            chunks.push(typeof b === "string" ? b : b.toString("utf8"));
            return true;
        },
        end(b?: Buffer | string) {
            if (b !== undefined) chunks.push(typeof b === "string" ? b : b.toString("utf8"));
        },
        once() { /* no-op */ },
        destroyed: false,
        writableEnded: false,
    } as unknown as import("node:http").ServerResponse;
}

function streamOf(events: string[]): ReadableStream<Uint8Array> {
    const enc = new TextEncoder();
    let i = 0;
    return new ReadableStream<Uint8Array>({
        pull(controller) {
            if (i < events.length) controller.enqueue(enc.encode(events[i++]));
            else controller.close();
        },
    });
}

function sse(event: string, data: Record<string, unknown>): string {
    return `event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`;
}

function frames(raw: string): Array<Record<string, unknown>> {
    return raw.split("\n").filter((l) => l.startsWith("data:")).map((l) => JSON.parse(l.slice(5).trim()));
}

type M = { id: string; role: string; contentType: string; text: string };
const M = (id: string, text: string, role = "user"): M => ({ id, role, contentType: "text", text });

// A real pending (deferred) turn so reply.save() books against the ledger and
// anchorTag() is non-null — the immediate path books nothing against an empty
// view (see tests/egress-anchor-9036.test.ts).
function prepareTurn(st: EgressOpLogStore, sid: string, conversation: EgressSourceMsg[], tailKey: string, nowMs: number): EgressPendingTurn {
    let handle: EgressPendingTurn | undefined;
    recordEgressTurn(planEgressTurn({ store: st, sessionId: sid, prev: undefined, conversation, systemText: "SYS", nowMs, deferTo: (batch) => { handle = registerEgressPending(sid, batch, tailKey); } }));
    assert.ok(handle, "deferred turn must register a pending handle");
    return handle;
}

function makeSession(sid: string): Session {
    const s = createSession(sid, { protocol: "responses" });
    s.stats.requests = 1; // stable across the pipe => save()'s request guard passes
    return s;
}

// A tool-call-ending turn: one function_call item, NO message/text item. This
// is the shape the gate stub (irSseTool) and real upstreams emit for a turn
// that ends on a tool call.
function toolCallTurn(): string[] {
    const iid = "fc_stub_r14";
    const args = JSON.stringify({ path: "corpus5.md" });
    const done = { type: "function_call", id: iid, call_id: "call_stub_r14", name: "read", arguments: args, status: "completed" };
    return [
        sse("response.created", { response: { id: "resp_1", status: "in_progress", output: [] } }),
        sse("response.output_item.added", { output_index: 0, item: { type: "function_call", id: iid, call_id: "call_stub_r14", name: "read", arguments: "" } }),
        sse("response.function_call_arguments.delta", { item_id: iid, output_index: 0, delta: args }),
        sse("response.function_call_arguments.done", { item_id: iid, output_index: 0, arguments: args }),
        sse("response.output_item.done", { output_index: 0, item: done }),
        sse("response.completed", { response: { id: "resp_1", status: "completed", output: [done], usage: { input_tokens: 10, output_tokens: 5 } } }),
    ];
}

// A text-ending turn (message item with output_text) — for the consistency
// check that the anchor rides EVERY booked completed turn, not just tool ones.
function textTurn(): string[] {
    const iid = "msg_1";
    const item = { type: "message", id: iid, role: "assistant", content: [{ type: "output_text", text: "the answer" }] };
    return [
        sse("response.created", { response: { id: "resp_1", status: "in_progress", output: [] } }),
        sse("response.output_item.added", { output_index: 0, item: { type: "message", id: iid, role: "assistant", content: [] } }),
        sse("response.content_part.added", { item_id: iid, output_index: 0, content_index: 0, part: { type: "output_text", text: "" } }),
        sse("response.output_text.delta", { item_id: iid, output_index: 0, content_index: 0, delta: "the answer" }),
        sse("response.output_text.done", { item_id: iid, output_index: 0, content_index: 0, text: "the answer" }),
        sse("response.content_part.done", { item_id: iid, output_index: 0, content_index: 0, part: { type: "output_text", text: "the answer" } }),
        sse("response.output_item.done", { output_index: 0, item }),
        sse("response.completed", { response: { id: "resp_1", status: "completed", output: [item], usage: { input_tokens: 10, output_tokens: 5 } } }),
    ];
}

// A mixed text+tool-call turn: a message item at output_index 0, then a
// function_call item at output_index 1. save() books TWO res rows in wire
// order; the anchor must name the LAST one (the tool-call row — the B-1
// wire-order behavior) and take the slot after the highest upstream item.
function mixedTurn(): string[] {
    const msgId = "msg_1";
    const fcId = "fc_stub_r1";
    const args = JSON.stringify({ path: "corpus5.md" });
    const msgItem = { type: "message", id: msgId, role: "assistant", content: [{ type: "output_text", text: "let me look" }] };
    const fcDone = { type: "function_call", id: fcId, call_id: "call_stub_r1", name: "read", arguments: args, status: "completed" };
    return [
        sse("response.created", { response: { id: "resp_1", status: "in_progress", output: [] } }),
        sse("response.output_item.added", { output_index: 0, item: { type: "message", id: msgId, role: "assistant", content: [] } }),
        sse("response.content_part.added", { item_id: msgId, output_index: 0, content_index: 0, part: { type: "output_text", text: "" } }),
        sse("response.output_text.delta", { item_id: msgId, output_index: 0, content_index: 0, delta: "let me look" }),
        sse("response.output_text.done", { item_id: msgId, output_index: 0, content_index: 0, text: "let me look" }),
        sse("response.content_part.done", { item_id: msgId, output_index: 0, content_index: 0, part: { type: "output_text", text: "let me look" } }),
        sse("response.output_item.done", { output_index: 0, item: msgItem }),
        sse("response.output_item.added", { output_index: 1, item: { type: "function_call", id: fcId, call_id: "call_stub_r1", name: "read", arguments: "" } }),
        sse("response.function_call_arguments.delta", { item_id: fcId, output_index: 1, delta: args }),
        sse("response.function_call_arguments.done", { item_id: fcId, output_index: 1, arguments: args }),
        sse("response.output_item.done", { output_index: 1, item: fcDone }),
        sse("response.completed", { response: { id: "resp_1", status: "completed", output: [msgItem, fcDone], usage: { input_tokens: 10, output_tokens: 5 } } }),
    ];
}

function anchorDeltaFrame(raw: string): Record<string, unknown> | undefined {
    // #9470: the anchor rides a reasoning item — its delta event is
    // response.reasoning_summary_text.delta, not output_text.delta.
    return frames(raw).find((ev) => ev["type"] === "response.reasoning_summary_text.delta" && typeof ev["delta"] === "string" && (ev["delta"] as string).includes("bili-anchor"));
}

test("#9054: a tool-call-ending IR turn emits the wire anchor before the terminal", async () => {
    const store = new SessionStore({ dir: path.join(dir, "s-tool"), enabled: true, debounceMs: 15 });
    _setStoreForTest(store);
    const st = store.egressOpLogStore()!;
    const session = makeSession("sess-9054-tool");
    const handle = prepareTurn(st, session.id, [M("m1", "read corpus5")], "tail-9054-tool", 1000);
    const reply = createHandoffReply(session, () => true, "responses", handle);

    const out: string[] = [];
    await pipePluginResponsesWithStrip(streamOf(toolCallTurn()), makeRes(out), session, undefined, undefined, undefined, undefined, undefined, undefined, reply);

    const raw = out.join("");
    const fs2 = frames(raw);
    const terminalIdx = fs2.findIndex((ev) => ev["type"] === "response.completed");
    assert.ok(terminalIdx >= 0, "terminal event present");
    const anchor = anchorDeltaFrame(raw);
    assert.ok(anchor, "a tool-call turn MUST emit a wire anchor item (#9054)");
    const anchorIdx = fs2.indexOf(anchor);
    assert.ok(anchorIdx < terminalIdx, "the anchor rides BEFORE response.completed");
    assert.ok((anchor["output_index"] as number) > 0, "the anchor item takes a slot after the function_call item (index 0)");
    const expected = reply.anchorTag();
    assert.ok(expected !== null, "a booked tool-call reply has an anchor (ledger last res row)");
    assert.equal(anchor["delta"], expected, "anchor delta === reply.anchorTag()");
    store.closeQuietly();
});

// finding 6.3: the anchor rides the wire with write(frame, false) (cite=false),
// so it bypasses mapReplyEvents/captureDoneEvent and must NOT become a captured
// reply part. Observable: a tool-call turn books exactly ONE res row (the
// tool-call); a leaked anchor would add a second row whose bytes carry the
// anchor text (and would double-book the ledger). Pins the cite=false contract
// at the pipe level (the gate cell only covers it end-to-end).
test("#9054: the anchor is NOT captured as a reply part / booked row (cite=false)", async () => {
    const store = new SessionStore({ dir: path.join(dir, "s-cite"), enabled: true, debounceMs: 15 });
    _setStoreForTest(store);
    const st = store.egressOpLogStore()!;
    const session = makeSession("sess-9054-cite");
    const handle = prepareTurn(st, session.id, [M("m1", "read corpus5")], "tail-9054-cite", 1000);
    const reply = createHandoffReply(session, () => true, "responses", handle);

    const out: string[] = [];
    await pipePluginResponsesWithStrip(streamOf(toolCallTurn()), makeRes(out), session, undefined, undefined, undefined, undefined, undefined, undefined, reply);

    const raw = out.join("");
    const anchor = anchorDeltaFrame(raw);
    assert.ok(anchor, "the anchor rides the wire");
    const resRows = st.egressStateView(session.id).filter((r) => r.direction === "res");
    assert.equal(resRows.length, 1, "a tool-call turn books exactly one res row — the anchor is not captured (cite=false)");
    assert.ok(!resRows.some((r) => (r.bytes ?? "").includes("bili-anchor")), "no booked row carries the anchor text — cite=false keeps it out of the reply");
    const anchorRid = /bili-anchor rid="(\d+)"/.exec(anchor["delta"] as string)![1];
    assert.equal(resRows[0].rid, Number(anchorRid), "the anchor names the one booked tool-call row");
    store.closeQuietly();
});

test("#9054: a text-ending IR turn also emits the wire anchor (consistency)", async () => {
    const store = new SessionStore({ dir: path.join(dir, "s-text"), enabled: true, debounceMs: 15 });
    _setStoreForTest(store);
    const st = store.egressOpLogStore()!;
    const session = makeSession("sess-9054-text");
    const handle = prepareTurn(st, session.id, [M("m1", "hello")], "tail-9054-text", 1000);
    const reply = createHandoffReply(session, () => true, "responses", handle);

    const out: string[] = [];
    await pipePluginResponsesWithStrip(streamOf(textTurn()), makeRes(out), session, undefined, undefined, undefined, undefined, undefined, undefined, reply);

    const raw = out.join("");
    const anchor = anchorDeltaFrame(raw);
    assert.ok(anchor, "a booked text turn emits the wire anchor too");
    assert.equal(anchor["delta"], reply.anchorTag());
    store.closeQuietly();
});

test("#9054: a mixed text+tool-call turn anchors on the LAST (tool-call) row, output_index = maxOutputIndex+1", async () => {
    const store = new SessionStore({ dir: path.join(dir, "s-mixed"), enabled: true, debounceMs: 15 });
    _setStoreForTest(store);
    const st = store.egressOpLogStore()!;
    const session = makeSession("sess-9054-mixed");
    const handle = prepareTurn(st, session.id, [M("m1", "read corpus5")], "tail-9054-mixed", 1000);
    const reply = createHandoffReply(session, () => true, "responses", handle);

    const out: string[] = [];
    await pipePluginResponsesWithStrip(streamOf(mixedTurn()), makeRes(out), session, undefined, undefined, undefined, undefined, undefined, undefined, reply);

    const raw = out.join("");
    const fs2 = frames(raw);
    const terminalIdx = fs2.findIndex((ev) => ev["type"] === "response.completed");
    assert.ok(terminalIdx >= 0, "terminal event present");
    const anchor = anchorDeltaFrame(raw);
    assert.ok(anchor, "a mixed turn emits a wire anchor");
    const anchorIdx = fs2.indexOf(anchor);
    assert.ok(anchorIdx < terminalIdx, "the anchor rides BEFORE response.completed");
    // finding 6.2: message@0 + function_call@1 => the anchor takes output_index 2
    assert.equal(anchor["output_index"], 2, "the anchor takes the slot after the highest upstream item (maxOutputIndex+1)");
    // finding 6.1: the anchor names the LAST booked row — the tool-call row, not the text row
    const view = st.egressStateView(session.id);
    const resRows = view.filter((r) => r.direction === "res");
    assert.ok(resRows.length >= 2, "text + tool-call booked two res rows");
    const lastRid = resRows.at(-1)!.rid!;
    const anchorRid = /bili-anchor rid="(\d+)"/.exec(anchor["delta"] as string)![1];
    assert.equal(Number(anchorRid), lastRid, "the anchor names the LAST booked row — the tool-call row, not the text row");
    assert.equal(anchor["delta"], reply.anchorTag(), "anchor delta === reply.anchorTag()");
    store.closeQuietly();
});

test("#9054: without a reply (plane off / passthrough) no anchor is emitted", async () => {
    const out: string[] = [];
    await pipePluginResponsesWithStrip(streamOf(toolCallTurn()), makeRes(out), undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined);
    assert.ok(!out.join("").includes("bili-anchor"), "no reply => nothing booked => no anchor");
});

test("#9054: a failed IR turn emits no anchor (reply discarded)", async () => {
    const store = new SessionStore({ dir: path.join(dir, "s-fail"), enabled: true, debounceMs: 15 });
    _setStoreForTest(store);
    const st = store.egressOpLogStore()!;
    const session = makeSession("sess-9054-fail");
    const handle = prepareTurn(st, session.id, [M("m1", "read corpus5")], "tail-9054-fail", 1000);
    const reply = createHandoffReply(session, () => true, "responses", handle);

    const failed = [
        sse("response.created", { response: { id: "resp_1", status: "in_progress", output: [] } }),
        sse("response.failed", { response: { id: "resp_1", status: "failed", output: [], error: { code: "server_error", message: "boom" } } }),
    ];
    const out: string[] = [];
    await pipePluginResponsesWithStrip(streamOf(failed), makeRes(out), session, undefined, undefined, undefined, undefined, undefined, undefined, reply);
    assert.ok(!out.join("").includes("bili-anchor"), "a failed turn is discarded => no anchor");
    store.closeQuietly();
});

// review round-2 nit: the !replySaved once-per-stream guard needs a regression
// pin. A rule-violating upstream that repeats response.completed must emit the
// anchor EXACTLY once — the guard nesting (src/plugin.ts, the anchor block sits
// inside `if (... && !replySaved)`) is what makes that true. Without the pin, a
// future refactor could drop the guard and double-emit / double-book silently.
test("#9054: a repeated response.completed emits the anchor exactly once (once-per-stream guard)", async () => {
    const store = new SessionStore({ dir: path.join(dir, "s-dup"), enabled: true, debounceMs: 15 });
    _setStoreForTest(store);
    const st = store.egressOpLogStore()!;
    const session = makeSession("sess-9054-dup");
    const handle = prepareTurn(st, session.id, [M("m1", "read corpus5")], "tail-9054-dup", 1000);
    const reply = createHandoffReply(session, () => true, "responses", handle);

    // tool-call turn, then a SECOND response.completed (rule-violating upstream).
    const dup = toolCallTurn();
    dup.push(dup[dup.length - 1]); // repeat the terminal completed frame
    const out: string[] = [];
    await pipePluginResponsesWithStrip(streamOf(dup), makeRes(out), session, undefined, undefined, undefined, undefined, undefined, undefined, reply);

    const raw = out.join("");
    const fs2 = frames(raw);
    const completedCount = fs2.filter((ev) => ev["type"] === "response.completed").length;
    const anchorFrames = fs2.filter((ev) => ev["type"] === "response.reasoning_summary_text.delta" && typeof ev["delta"] === "string" && (ev["delta"] as string).includes("bili-anchor"));
    assert.equal(completedCount, 2, "both response.completed frames are processed — the loop does not stop at the first terminal");
    assert.equal(anchorFrames.length, 1, "the anchor is emitted EXACTLY once despite the repeated terminal (!replySaved guard)");
    const resRows = st.egressStateView(session.id).filter((r) => r.direction === "res");
    assert.equal(resRows.length, 1, "the repeated terminal does not book a second res row");
    store.closeQuietly();
});
