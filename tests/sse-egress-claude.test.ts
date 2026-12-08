// Claude / Message-Threads sse-egress lane tests (owner ruling 2026-12-07,
// docs/sse-egressplane.md; claude lane adds Anthropic traffic to the same
// op-log plane as the Interactions lane).
//
// Covers the claude-specific pieces:
//   1. lane detection — `isThreadsBody` is the discriminator that routes
//      Anthropic traffic onto the egress plane (eg ON) vs the legacy threads
//      mirror (eg OFF); tested BOTH directions (misroute guard);
//   2. the response-capture parser (`src/server/sse-egress/claude.ts`) —
//      parse the upstream Anthropic SSE stream, fold `text_delta` into ONE
//      assistant BiliMessage, append to the op log (fail-open);
//   3. the request-side conversion — `anthropicToCore` + `extractSystem` turn a
//      threads body into core messages + system text (kernel wire, read-only);
//   4. the shared capture skeleton (`src/server/sse-egress/capture.ts`) — the
//      e2e proof the NEXT turn's reconstructLiveView sees the captured reply.
//
// The mock stateful upstream is tests/helpers/claude-mock.ts (Anthropic SSE).

import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { openSqliteDatabase } from "../src/storage/driver.ts";
import { migrateSchema } from "../src/storage/schema.ts";
import { egressAppendTurn, egressFlowWalkBack, egressMaterializeState, egressStateAt, egressStateRead } from "../src/storage/egress-state.ts";
import { recordEgressTurn, type EgressOpLogStore } from "../src/storage/egress-record.ts";
import { reconstructLiveView } from "../src/server/sse-egress/inbound.ts";
import { parseClaudeStreamFrame, parseClaudeStream, reconstructClaudeMessage, captureClaudeResponse, type ClaudeStreamEvent } from "../src/server/sse-egress/claude.ts";
import { isThreadsBody } from "../src/server/threads-lane.ts";
import { anthropicToCore, extractSystem } from "acp-kernel/wire";
import { ClaudeMock } from "./helpers/claude-mock.ts";
import type { BiliMessage } from "acp-kernel/wire";

// The egress plane gate reads this env at call time; set before any test runs.
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";

const M = (id: string, text: string, role: BiliMessage["role"] = "user"): BiliMessage => ({ id, role, contentType: "text", text });

function open() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-sse-claude-"));
    const { db } = openSqliteDatabase(path.join(dir, "index.db"));
    migrateSchema(db);
    const store: EgressOpLogStore = {
        egressAppendTurn: (sid, ops, baseSeq, nowMs) => egressAppendTurn(db, sid, ops, nowMs, { baseSeq }),
        egressStateView: (sid) => egressStateRead(db, sid),
        egressStateViewAt: (sid, seq) => egressStateAt(db, sid, seq),
        egressStateMaxSeq: (sid) => (db.prepare(`SELECT COALESCE(MAX(op_seq), 0) AS mx FROM egress_flow WHERE session_id = ?`).get(sid) as { mx: number }).mx,
        egressStateTruncateAfter: (sid, seq) => {
            const b = db.prepare(`DELETE FROM egress_flow WHERE session_id = ? AND op_seq > ?`).run(sid, seq);
            egressMaterializeState(db, sid, egressStateAt(db, sid, seq), Date.now());
            return Number(b.changes);
        },
        egressFlowWalkBack: (sid) => egressFlowWalkBack(db, sid),
    };
    return { db, store, dir };
}

const noopLog = (): void => {};

// ── lane detection: isThreadsBody (the routing discriminator) ────────────────
// The claude lane routes on `egressPlaneGateOn() && isThreadsBody(body)`. This
// MUST match every Message-Threads turn and NEVER a legacy wire body (a
// misroute would put a non-incremental request on the op-log plane).

test("claude detect: isThreadsBody matches a threads create / continue turn", () => {
    assert.equal(
        isThreadsBody({ model: "claude-x", max_tokens: 1024, stream: true, thread: { type: "create" }, messages: [{ role: "user", content: "hi" }] }),
        true,
        "a threads create turn routes onto the lane",
    );
    assert.equal(
        isThreadsBody({ model: "claude-x", thread: { type: "continue", previous_message_id: "msg_1" }, messages: [{ role: "user", content: "more" }] }),
        true,
        "a threads continue turn routes onto the lane",
    );
});

test("claude detect: isThreadsBody never matches a non-threads body (misroute guard)", () => {
    // Legacy Anthropic (no thread{}) — the common stateless Messages call.
    assert.equal(isThreadsBody({ model: "claude-x", messages: [{ role: "user", content: "hi" }], max_tokens: 1024, stream: true }), false);
    assert.equal(isThreadsBody({ model: "claude-x", messages: [{ role: "user", content: "hi" }] }), false);
    // Other wires.
    assert.equal(isThreadsBody({ initial_steps: [{ type: "user_input", content: "hi" }] }), false, "Interactions body");
    assert.equal(isThreadsBody({ model: "gpt-4o", messages: [{ role: "user", content: "hi" }] }), false, "OpenAI body");
    // Degenerate / hostile inputs.
    assert.equal(isThreadsBody(null), false);
    assert.equal(isThreadsBody(undefined), false);
    assert.equal(isThreadsBody("thread"), false);
    assert.equal(isThreadsBody(42), false);
    assert.equal(isThreadsBody([]), false);
    assert.equal(isThreadsBody({}), false);
    assert.equal(isThreadsBody({ thread: "create" }), false, "thread must be an object");
    assert.equal(isThreadsBody({ thread: { type: "ping" } }), false, "only create / continue are threads turns");
    assert.equal(isThreadsBody({ thread: null }), false);
});

// ── response capture: frame parsing ──────────────────────────────────────────

test("claude parse: parseClaudeStreamFrame reads event + data into an event", () => {
    const ev = parseClaudeStreamFrame(
        `event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}`,
    );
    assert.ok(ev, "the frame parses");
    assert.equal(ev!.type, "content_block_delta");
    assert.equal(ev!.index, 0);
    assert.equal(ev!.delta?.type, "text_delta");
    assert.equal(ev!.delta?.text, "hi");
});

test("claude parse: parseClaudeStreamFrame falls back to the event: line when data has no type", () => {
    const ev = parseClaudeStreamFrame(`event: message_stop\ndata: {}`);
    assert.ok(ev);
    assert.equal(ev!.type, "message_stop");
});

test("claude parse: parseClaudeStreamFrame returns null for non-JSON / empty / typeless frames", () => {
    assert.equal(parseClaudeStreamFrame(`data: not json`), null);
    assert.equal(parseClaudeStreamFrame(`: keep-alive comment`), null);
    assert.equal(parseClaudeStreamFrame(``), null);
    // Valid JSON but no `type` key AND no `event:` line → nothing to key on.
    assert.equal(parseClaudeStreamFrame(`data: {"other":1}`), null);
    // A frame WITH an event: line keys off it even when the data has no type
    // (covered above); here the point is the truly-typeless frame is null.
});

// ── response capture: fold deltas into one assistant message ─────────────────

test("claude capture: reconstructClaudeMessage folds text_delta blocks into one assistant message", () => {
    const events: ClaudeStreamEvent[] = [
        { type: "message_start", message: { id: "msg_1" }, raw: {} },
        { type: "content_block_start", index: 0, raw: {} },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hello " }, raw: {} },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "world" }, raw: {} },
        { type: "content_block_stop", index: 0, raw: {} },
        { type: "message_delta", delta: { stop_reason: "end_turn" }, raw: {} },
        { type: "message_stop", raw: {} },
    ];
    const msg = reconstructClaudeMessage(events);
    assert.ok(msg, "the deltas fold into a message");
    assert.equal(msg!.role, "assistant");
    assert.equal(msg!.contentType, "text");
    assert.equal(msg!.text, "hello world");
    assert.match(msg!.id, /^h_/, "the id is content-derived (bili mints nothing)");
});

test("claude capture: reconstructClaudeMessage ignores non-text deltas and returns null with no prose", () => {
    // A pure tool-use / thinking turn (input_json_delta, thinking_delta) has no
    // text → null (the caller records nothing — fail-open).
    const toolOnly: ClaudeStreamEvent[] = [
        { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{\"a\":1}" }, raw: {} },
        { type: "content_block_delta", index: 1, delta: { type: "thinking_delta", thinking: "hmm" }, raw: {} },
        { type: "message_stop", raw: {} },
    ];
    assert.equal(reconstructClaudeMessage(toolOnly), null);
    // No events at all → null.
    assert.equal(reconstructClaudeMessage([]), null);
    // An error event carries no text → null.
    assert.equal(reconstructClaudeMessage([{ type: "error", error: { type: "overloaded_error" }, raw: {} }]), null);
});

test("claude parse: parseClaudeStream drains a stream and stops at message_stop", async () => {
    const sse = [
        `event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1"}}\n\n`,
        `event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}\n\n`,
        `event: message_stop\ndata: {"type":"message_stop"}\n\n`,
        `event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"AFTER"}}\n\n`,
    ].join("");
    const stream = new ReadableStream<Uint8Array>({
        start(c) { c.enqueue(new TextEncoder().encode(sse)); c.close(); },
    });
    const events: ClaudeStreamEvent[] = [];
    for await (const ev of parseClaudeStream(stream)) events.push(ev);
    assert.ok(events.some((e) => e.type === "message_start"));
    assert.ok(events.some((e) => e.type === "content_block_delta"));
    assert.ok(events.some((e) => e.type === "message_stop"));
    // The stream stops at message_stop — the post-stop delta is never yielded.
    assert.ok(!events.some((e) => e.delta?.text === "AFTER"), "parse stops at the terminal message_stop");
});

// ── M1 regression: the stateful framer must survive adversarial chunking ──────
// createSseFramer (sse-util.ts) is STATEFUL: it holds the unfinished event across
// push() calls and expects ONLY the newly decoded chunk. parseClaudeStream must
// feed each decoded chunk once — re-feeding an accumulated buffer duplicates the
// held partial line and silently corrupts/drops any frame split across reads
// (review M1, probe-confirmed). A stream where every event boundary falls inside
// a read is exactly the real-wire case the old accumulator got wrong.

// Enqueue each byte chunk as its own read, so a read may end mid-event.
function chunkedStream(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
    return new ReadableStream<Uint8Array>({
        start(c) { for (const ch of chunks) c.enqueue(ch); c.close(); },
    });
}

const SSE_FIXTURE = [
    `event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1"}}\n\n`,
    `event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n`,
    `event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hello "}}\n\n`,
    `event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"world"}}\n\n`,
    `event: message_stop\ndata: {"type":"message_stop"}\n\n`,
].join("");

async function drainChunks(chunks: Uint8Array[]): Promise<ClaudeStreamEvent[]> {
    const events: ClaudeStreamEvent[] = [];
    for await (const ev of parseClaudeStream(chunkedStream(chunks))) events.push(ev);
    return events;
}

const deltaTexts = (events: ClaudeStreamEvent[]): (string | undefined)[] =>
    events.filter((e) => e.delta?.type === "text_delta").map((e) => e.delta?.text);

test("claude framer M1: byte-by-byte drip keeps every event intact", async () => {
    const bytes = new TextEncoder().encode(SSE_FIXTURE);
    const drip = Array.from(bytes, (b) => new Uint8Array([b]));
    const events = await drainChunks(drip);
    assert.deepEqual(deltaTexts(events), ["hello ", "world"], "both text_delta events survive a byte-by-byte drip");
    assert.ok(events.some((e) => e.type === "message_start"));
    assert.ok(events.some((e) => e.type === "message_stop"));
    const msg = reconstructClaudeMessage(events);
    assert.ok(msg);
    assert.equal(msg!.text, "hello world", "the folded text is complete — no event lost, none corrupted");
});

test("claude framer M1: a two-read split inside the FIRST event is not corrupted", async () => {
    // Split INSIDE the first event, so read 1 holds a partial frame and yields no
    // complete frame — the exact double-feed case the old accumulator got wrong:
    // the accumulated buffer was re-fed on the next read, duplicating the held
    // partial line and losing/corrupting the first event (probe-confirmed).
    const bytes = new TextEncoder().encode(SSE_FIXTURE);
    const splitAt = SSE_FIXTURE.indexOf("\n\n") - 4;
    const events = await drainChunks([bytes.slice(0, splitAt), bytes.slice(splitAt)]);
    assert.ok(events.some((e) => e.type === "message_start"), "the first event survives a split inside it");
    assert.deepEqual(deltaTexts(events), ["hello ", "world"]);
    const msg = reconstructClaudeMessage(events);
    assert.ok(msg);
    assert.equal(msg!.text, "hello world");
});

test("claude framer M1: a split multi-byte UTF-8 character survives", async () => {
    const sse = [
        `event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1"}}\n\n`,
        `event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"你好"}}\n\n`,
        `event: message_stop\ndata: {"type":"message_stop"}\n\n`,
    ].join("");
    const bytes = new TextEncoder().encode(sse);
    // Split between the 1st and 2nd byte of 你 (E4 BD A0) — a naive decoder would mangle it.
    const byteIdx = new TextEncoder().encode(sse.slice(0, sse.indexOf("你"))).length;
    const events = await drainChunks([bytes.slice(0, byteIdx + 1), bytes.slice(byteIdx + 1)]);
    assert.deepEqual(deltaTexts(events), ["你好"], "the multi-byte character is intact across the split");
});

test("claude framer: a final event with no trailing blank line is still drained at EOF", async () => {
    // The last event ends without the usual blank-line terminator; the tail-push
    // + finish() drain must still surface it so no event is lost at EOF.
    const sse = [
        `event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1"}}\n\n`,
        `event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"final"}}\n\n`,
        `event: message_stop\ndata: {"type":"message_stop"}`, // no trailing \n\n
    ].join("");
    const events = await drainChunks([new TextEncoder().encode(sse)]);
    assert.deepEqual(deltaTexts(events), ["final"], "the text_delta survives");
    assert.ok(events.some((e) => e.type === "message_stop"), "the final event (no trailing blank line) is still drained");
});

// ── e2e: the reply lands in the op log; the NEXT turn sees it ────────────────

test("claude capture e2e: the reply is appended to the op log so the next turn's reconstructLiveView sees it", async () => {
    const { store, db, dir } = open();
    const sessionId = "sess-claude-capture-e2e";
    const mock = new ClaudeMock({ reply: "mock claude reply" });
    const base = await mock.start();
    try {
        // The request side (prepare-claude-egress) recorded the user turn + sys.
        const reqMsgs: BiliMessage[] = [M("u1", "hello", "user")];
        const viewBefore = recordEgressTurn({
            store, sessionId, prev: undefined, baseSeq: 0,
            conversation: reqMsgs, systemText: "sys", nowMs: 1000,
        });
        assert.equal(viewBefore.length, 2, "sys + the user turn");

        // The relay tee's capture leg drains the upstream Anthropic SSE stream.
        const upstream = await fetch(`${base}/v1/messages`, {
            method: "POST",
            headers: { "content-type": "application/json", accept: "text/event-stream" },
            body: JSON.stringify({ model: "claude-mock", stream: true, thread: { type: "create" }, messages: [{ role: "user", content: "hello" }] }),
        });
        await captureClaudeResponse({
            st: store, sessionId,
            conversation: reqMsgs, systemText: "sys",
            body: upstream.body, log: noopLog,
        });

        const viewAfter = store.egressStateView(sessionId);
        assert.equal(viewAfter.length, viewBefore.length + 1, "exactly one row appended (the assistant reply)");
        const reply = viewAfter[viewAfter.length - 1]!;
        assert.match(reply.msgid, /^h_/, "the reply id is content-derived");
        const rec = JSON.parse(reply.bytes) as { role: string; contentType: string; text: string };
        assert.equal(rec.role, "assistant");
        assert.equal(rec.contentType, "text");
        assert.equal(rec.text, "mock claude reply", "the captured reply text matches the upstream delta");

        // The incremental loop closes: a delta turn's reconstructLiveView sees
        // the captured reply in the base (even though the client never re-sent it).
        const full = reconstructLiveView(store, sessionId, [M("u2", "next", "user")]);
        assert.ok(full !== null);
        assert.ok(full!.some((m) => m.text === "mock claude reply"), "the base carries the captured reply");
        assert.deepEqual(full!.map((m) => m.id).slice(-1), ["u2"], "the client tail appends after the base");
    } finally {
        await mock.stop();
        db.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("claude capture e2e: a split reply folds across multiple text_delta events", async () => {
    const { store, db, dir } = open();
    const sessionId = "sess-claude-split";
    const mock = new ClaudeMock({ reply: "split across deltas", splitReply: true });
    const base = await mock.start();
    try {
        const reqMsgs: BiliMessage[] = [M("u1", "hello", "user")];
        recordEgressTurn({ store, sessionId, prev: undefined, baseSeq: 0, conversation: reqMsgs, systemText: "sys", nowMs: 1000 });
        const upstream = await fetch(`${base}/v1/messages`, {
            method: "POST",
            headers: { "content-type": "application/json", accept: "text/event-stream" },
            body: JSON.stringify({ model: "claude-mock", stream: true, thread: { type: "create" }, messages: [{ role: "user", content: "hello" }] }),
        });
        await captureClaudeResponse({ st: store, sessionId, conversation: reqMsgs, systemText: "sys", body: upstream.body, log: noopLog });
        const viewAfter = store.egressStateView(sessionId);
        const rec = JSON.parse(viewAfter[viewAfter.length - 1]!.bytes) as { text: string };
        assert.equal(rec.text, "split across deltas", "the split deltas fold into the full reply");
    } finally {
        await mock.stop();
        db.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("claude capture: fail-open — an unrecorded session records nothing and never throws", async () => {
    const { store, db, dir } = open();
    // The lane never recorded this session (no request side) → capture is a no-op.
    await captureClaudeResponse({
        st: store, sessionId: "sess-claude-unrecorded",
        conversation: [M("u1", "hello", "user")], systemText: "sys",
        body: null, log: noopLog,
    });
    assert.equal(store.egressStateView("sess-claude-unrecorded").length, 0, "nothing was recorded");
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
});

// ── request-side conversion: anthropicToCore + extractSystem ─────────────────

test("claude request: a threads create body converts to core messages + system text", () => {
    const body = {
        model: "claude-x",
        max_tokens: 1024,
        stream: true,
        system: "be helpful",
        thread: { type: "create" },
        messages: [
            { role: "user" as const, content: "hi" },
            { role: "assistant" as const, content: [{ type: "text" as const, text: "hello" }] },
        ],
    };
    assert.equal(isThreadsBody(body), true, "the body routes onto the lane");
    const { msgs } = anthropicToCore(body as Parameters<typeof anthropicToCore>[0]);
    assert.ok(msgs.length >= 2, "the conversation converts to core messages");
    assert.ok(msgs.some((m) => m.text === "hi"), "the user turn is present");
    assert.ok(msgs.some((m) => m.text === "hello"), "the assistant turn is present");
    assert.equal(extractSystem(body.system), "be helpful", "the system text is extracted");
});

test("claude request: a system block array extracts to joined text", () => {
    assert.equal(extractSystem([{ type: "text", text: "part one" }, { type: "text", text: "part two" }]), "part one\n\npart two");
});
