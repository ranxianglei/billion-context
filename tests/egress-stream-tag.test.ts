/**
 * #8751 streaming rid stamp — EVERY reply (streaming included) gets the
 * server-issued rid rendered into the wire as an acp tag, not just the
 * non-streaming ones.
 *
 * Mechanism: the loop hands each adapter a one-shot callback
 * (ParseStreamOpts.getReplyStampTag). The adapter calls it when it builds the
 * turn's FIRST visible text frame and prepends the returned tag to the frame's
 * WIRE text — the event's delta stays clean (reply recording and round-2
 * rebuilds never see the tag). The rid prediction
 * (HandoffReply.peekStreamTagRid) is maxRid + 1 + (parts fed before the first
 * text part); save() records the first text part at exactly that rid, because
 * it records every part in arrival order and nothing else advances the flow
 * mid-stream.
 *
 * These tests pin: the exact tag format, each adapter's stamp site (wire
 * carries the tag, delta stays clean, one-shot), and the prediction → save()
 * agreement on a real egress op-log store.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { recordEgressTurn, type EgressOpLogStore, type EgressSourceMsg } from "../src/storage/egress-record.ts";
import { createSession } from "../src/session.ts";
import { createHandoffReply, egressStreamTagString, stripOwnStreamStamp } from "../src/server/handoff-response.ts";
import { createOpenaiAdapter } from "../src/loop/adapter-openai.ts";
import { createAnthropicAdapter } from "../src/loop/adapter-anthropic.ts";
import { createResponsesAdapter } from "../src/loop/adapter-responses.ts";
import { createGoogleAdapter } from "../src/loop/adapter-google.ts";
import { createCommandcodeAdapter } from "../src/loop/adapter-commandcode.ts";
import type { CompressLoopAdapter, ParsedStreamEvent } from "../src/loop/core.ts";

process.env.BILI_PERSIST_ZSTD = "0";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-egress-streamtag-"));
process.env.BILI_CONFIG_FILE = path.join(dir, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_TEST_FORCE_FULL_DDL = "1";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
setRegistryForTest({});

// An independent oracle for the tag a one-shot callback hands the adapter.
const TAG = `<acp tokens="1" type="text">m00007</acp>`;
// Every wire form here is JSON-serialized (SSE data lines / JSONL), so the
// tag's quotes arrive escaped inside the frame bytes.
const TAG_JSON = TAG.replace(/"/g, '\\"');

/** Mirrors the loop's takeStreamStampTag closure: TAG on the first call, null after. */
function stampOpts(): { opts: { getReplyStampTag: () => string | null }; calls: () => number } {
    let calls = 0;
    return {
        opts: { getReplyStampTag: () => { calls++; return calls === 1 ? TAG : null; } },
        calls: () => calls,
    };
}

const streamOf = (body: string): ReadableStream<Uint8Array> => new Response(body, { status: 200 }).body!;
const sse = (obj: unknown): string => `data: ${JSON.stringify(obj)}\n\n`;

async function collect(adapter: CompressLoopAdapter, body: string, round: number, opts?: { getReplyStampTag: () => string | null }): Promise<ParsedStreamEvent[]> {
    const events: ParsedStreamEvent[] = [];
    for await (const ev of adapter.parseStream(streamOf(body), round, opts)) events.push(ev);
    return events;
}

function texts(events: ParsedStreamEvent[]): any[] {
    return events.filter((e) => e.kind === "text") as any[];
}

// --- tag format ---

test("egressStreamTagString: kernel-shaped acp tag, tokens floored at 1, rid zero-padded to 5", () => {
    assert.equal(egressStreamTagString(7), `<acp tokens="1" type="text">m00007</acp>\n`);
    assert.equal(egressStreamTagString(42), `<acp tokens="1" type="text">m00042</acp>\n`);
    assert.equal(egressStreamTagString(12345), `<acp tokens="1" type="text">m12345</acp>\n`);
});

// --- relay echo-detector: own stamp stripped in its WIRE (escaped) form ---

test("stripOwnStreamStamp: the literal tag never matches the wire frame; the escaped form does, and a genuine echo survives", () => {
    const literal = egressStreamTagString(7); // <acp tokens="1" ...>m00007</acp>\n (real quotes + real newline)
    // A realistic relay wire chunk: the adapter JSON-serializes the frame, so the
    // stamp's quotes arrive as \" and its trailing newline as the two chars \n.
    const frame = sse({
        id: "c1", object: "chat.completion.chunk", created: 1, model: "gpt",
        choices: [{ index: 0, delta: { content: literal + "hello" }, finish_reason: null }],
    });
    // The original BLOCKER: matching the literal form against the wire bytes is a
    // no-op, so the echo detector false-warns on every stamped turn.
    assert.ok(!frame.includes(literal), "the literal stamp must NOT appear in the JSON-serialized wire frame");
    assert.ok(frame.includes(JSON.stringify(literal).slice(1, -1)), "the escaped stamp must appear in the wire frame");
    // The fix: strip the own stamp (escaped internally) before the detector runs.
    const scanned = stripOwnStreamStamp(frame, literal);
    assert.ok(!scanned.includes("<acp "), "after stripping the own stamp no acp tag remains — no false [tag-echo] warn");
    assert.ok(!scanned.includes("<acp>"), "no acp close tag remains either");
    assert.ok(scanned.includes("hello"), "the reply text survives the strip");
    // A genuine echo from an earlier turn carries a DIFFERENT rid — it must survive.
    const echoFrame = sse({
        id: "c2", object: "chat.completion.chunk", created: 1, model: "gpt",
        choices: [{ index: 0, delta: { content: `<acp tokens="177" type="text">m00155</acp>echo` }, finish_reason: null }],
    });
    assert.ok(stripOwnStreamStamp(echoFrame, literal).includes("<acp "), "a genuine earlier-turn echo (different rid) still trips the detector");
    // No own stamp (egress off / non-streaming turn) → chunk passes through untouched.
    assert.equal(stripOwnStreamStamp(frame, null), frame);
});

// --- adapter stamp sites: wire carries the tag, delta stays clean, one-shot ---

test("openai: the first text frame's raw carries the stamp; later frames don't", async () => {
    const adapter = createOpenaiAdapter({ model: "gpt", stream: true });
    const { opts, calls } = stampOpts();
    const chunk = (delta: Record<string, unknown>, finishReason: string | null = null) =>
        sse({ id: "c1", object: "chat.completion.chunk", created: 1, model: "gpt", choices: [{ index: 0, delta, finish_reason: finishReason }] });
    const t = texts(await collect(adapter, chunk({ content: "hel" }) + chunk({ content: "lo" }) + chunk({}, "stop"), 1, opts));
    assert.equal(t.length, 2);
    assert.equal(t[0].delta, "hel", "the delta stays clean");
    assert.ok(t[0].raw.toString("utf8").includes(TAG_JSON), "the first frame's wire bytes carry the stamp");
    assert.equal(t[1].delta, "lo");
    assert.ok(!t[1].raw.toString("utf8").includes(TAG_JSON), "one-shot: later frames are not stamped");
    assert.equal(calls(), 2, "every visible text frame consults the callback; the closure one-shots it");
});

test("anthropic: the first text_delta frame's raw carries the stamp (index remap intact)", async () => {
    const adapter = createAnthropicAdapter({ model: "claude", stream: true });
    const { opts } = stampOpts();
    const wire = (evs: Array<Record<string, unknown>>) => evs.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
    const body = wire([
        { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", content: [], model: "claude-test", usage: { input_tokens: 10, output_tokens: 0 } } },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hel" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "lo" } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 8 } },
        { type: "message_stop" },
    ]);
    const t = texts(await collect(adapter, body, 1, opts));
    assert.equal(t.length, 2);
    assert.equal(t[0].delta, "hel");
    assert.ok(t[0].raw.toString("utf8").includes(TAG_JSON), "the rewritten text_delta frame carries the stamp");
    assert.ok(!t[1].raw.toString("utf8").includes(TAG_JSON));
});

test("responses: round-1 output_text.delta — the first rebuilt frame carries the stamp", async () => {
    const adapter = createResponsesAdapter();
    const { opts } = stampOpts();
    const frame = (e: Record<string, unknown>) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`;
    const body =
        frame({ type: "response.created", response: { id: "resp_1", object: "response", status: "in_progress", output: [] } }) +
        frame({ type: "response.output_text.delta", item_id: "msg_1", output_index: 0, content_index: 0, delta: "hel" }) +
        frame({ type: "response.output_text.delta", item_id: "msg_1", output_index: 0, content_index: 0, delta: "lo" }) +
        frame({ type: "response.completed", response: { id: "resp_1", object: "response", status: "completed", output: [] } });
    const t = texts(await collect(adapter, body, 1, opts));
    assert.equal(t.length, 2);
    assert.equal(t[0].delta, "hel");
    assert.ok(t[0].raw.toString("utf8").includes(TAG_JSON), "the round-1 rebuilt frame carries the stamp");
    assert.ok(!t[1].raw.toString("utf8").includes(TAG_JSON));
});

test("google: the first prose frame's carrier rebuild carries the stamp; later frames don't", async () => {
    const adapter = createGoogleAdapter({}, undefined, undefined, "gemini-3-pro-preview");
    const { opts } = stampOpts();
    const body =
        sse({ candidates: [{ content: { role: "model", parts: [{ text: "hel" }] }, index: 0 }] }) +
        sse({ candidates: [{ content: { role: "model", parts: [{ text: "lo" }] }, index: 0 }] }) +
        sse({ candidates: [{ content: { role: "model", parts: [] }, finishReason: "STOP", index: 0 }] });
    const t = texts(await collect(adapter, body, 1, opts));
    assert.equal(t.length, 2);
    assert.equal(t[0].delta, "hel", "the delta stays clean");
    assert.ok(t[0].raw.toString("utf8").includes(TAG_JSON), "the carrier frame is rebuilt from the stamped editedParts");
    assert.ok(!t[1].raw.toString("utf8").includes(TAG_JSON));
});

test("commandcode: the first text-delta line's raw carries the stamp", async () => {
    const adapter = createCommandcodeAdapter({ model: "m", messages: [], stream: true });
    const { opts } = stampOpts();
    const body = '{"type":"text-delta","text":"hel"}\n{"type":"text-delta","text":"lo"}\n{"type":"finish","finishReason":"stop"}\n';
    const t = texts(await collect(adapter, body, 1, opts));
    assert.equal(t.length, 2);
    assert.equal(t[0].delta, "hel");
    assert.ok(t[0].raw.toString("utf8").includes(TAG_JSON), "the rewritten JSONL line carries the stamp");
    assert.ok(!t[1].raw.toString("utf8").includes(TAG_JSON));
});

// --- reply-level prediction on a real egress op-log store ---

const stores: SessionStore[] = [];
function openStore(): EgressOpLogStore {
    const s = new SessionStore({ dir: path.join(dir, "sessions"), enabled: true, debounceMs: 15 });
    stores.push(s);
    _setStoreForTest(s);
    const st = s.egressOpLogStore();
    assert.ok(st, "unified egress op-log store present");
    return st;
}
let now = 1_000;
const M = (id: string, text: string, role: "user" | "assistant" | "tool" = "user", contentType = "text") =>
    ({ id, role, contentType, text }) as EgressSourceMsg;
function turn(st: EgressOpLogStore, sid: string, msgs: EgressSourceMsg[]): void {
    recordEgressTurn({
        store: st, sessionId: sid, prev: st.egressStateView(sid), baseSeq: st.egressStateMaxSeq(sid),
        conversation: msgs, systemText: "SYS", nowMs: (now += 1_000), armed: false,
    });
}

test("peekStreamTagRid: empty view → null; rows present → maxRid+1+partsBefore; discarded → null", () => {
    const st = openStore();
    const session = createSession("s-peek");
    const reply = createHandoffReply(session);
    assert.equal(reply.peekStreamTagRid(0), null, "empty view → null (save() would record nothing — a predicted rid would be phantom)");
    turn(st, session.id, [M("u1", "q")]);
    assert.equal(reply.peekStreamTagRid(0), 2, "maxRid=1 → 1+1+0");
    assert.equal(reply.peekStreamTagRid(2), 4, "partsBefore shifts the prediction");
    reply.discard();
    assert.equal(reply.peekStreamTagRid(0), null, "a discarded reply never predicts");
});

test("prediction lands: peek → note → append → save() returns the same rid", () => {
    const st = openStore();
    const session = createSession("s-lands");
    session.stats.requests = 1;
    turn(st, session.id, [M("u1", "q")]);
    const reply = createHandoffReply(session);
    const rid = reply.peekStreamTagRid(0);
    assert.ok(rid !== null && rid > 0, "a prediction exists once the flow has rows");
    reply.noteStreamTag(rid);
    reply.append("0", "text", "the answer");
    const captureRid = reply.save();
    assert.equal(captureRid, rid, "the first text part records at exactly the predicted rid");
    assert.equal(reply.ownStreamStamp(), egressStreamTagString(rid), "the reply knows its own wire stamp (relay echo exclusion)");
});

test("multi-part: parts fed before the first text claim rids first — the prediction counts them", () => {
    const st = openStore();
    const session = createSession("s-multipart");
    session.stats.requests = 1;
    turn(st, session.id, [M("u1", "q")]);
    const reply = createHandoffReply(session);
    const rid = reply.peekStreamTagRid(1); // one tool part will be fed before the text
    assert.equal(rid, 3, "maxRid=1 + 1 (the tool part) + 1 (the text part itself)");
    reply.noteStreamTag(rid);
    reply.tool("tool_1", "compress", "call_1", "{}");
    reply.append("0", "text", "the answer");
    const captureRid = reply.save();
    assert.equal(captureRid, rid, "arrival-order recording: the tool part claims 2, the text part the predicted 3");
});

// --- plugin lane (host mode): the wire frame carries the stamp, the recorded
// bytes stay clean, and the prediction lands on the capture row's rid ---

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
        once() {},
        destroyed: false,
        writableEnded: false,
    } as unknown as import("node:http").ServerResponse;
}

/** Every data-line payload the client received, in order ([DONE] skipped). */
function dataPayloads(written: string[]): string[] {
    const out: string[] = [];
    for (const block of written.join("").split("\n\n")) {
        const line = block.split("\n").find((l) => l.startsWith("data:"));
        if (!line) continue;
        const s = line.slice(5).replace(/^ /, "").trim();
        if (!s || s === "[DONE]") continue;
        out.push(s);
    }
    return out;
}

function orphanRows(st: EgressOpLogStore, sid: string): Array<{ rid: number; text: string }> {
    const out: Array<{ rid: number; text: string }> = [];
    for (const row of st.egressStateView(sid)) {
        // #8751 capture rows land with an EMPTY msgid (the kernel h_… self-hash
        // is forbidden on the log by #8452) — the canonical content hash lives
        // only in bytes.id. System ("egress-system") and client rows carry a
        // non-empty msgid, so msgid === "" picks out exactly the capture rows.
        if (row.msgid !== "") continue;
        try {
            const b = JSON.parse(row.bytes) as { text?: string };
            out.push({ rid: row.rid ?? -1, text: String(b.text ?? "") });
        } catch {
            /* not a JSON row — skip */
        }
    }
    return out;
}

test("plugin chat pipe (openai): first wire frame carries the stamp; recorded bytes stay clean; prediction lands", async () => {
    const { pipePluginChatWithStrip } = await import("../src/plugin.ts");
    const st = openStore();
    const session = createSession("s-plugin-openai");
    session.stats.requests = 1;
    turn(st, session.id, [M("u1", "q")]);
    const reply = createHandoffReply(session, () => true, "openai");
    const chunk = (content: string) =>
        `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: "gpt", choices: [{ index: 0, delta: { content }, finish_reason: null }] })}\n\n`;
    const out: string[] = [];
    await pipePluginChatWithStrip(streamOf(chunk("hel") + chunk("lo") + "data: [DONE]\n\n"), makeRes(out), "openai", session, undefined, undefined, undefined, undefined, undefined, undefined, reply);
    const frames = dataPayloads(out).map((s) => JSON.parse(s) as Record<string, any>);
    const deltas = frames.flatMap((f) => (Array.isArray(f.choices) ? f.choices : []).map((c: any) => c?.delta?.content).filter((v: unknown) => typeof v === "string"));
    assert.deepEqual(deltas, [egressStreamTagString(2) + "hel", "lo"], "first wire frame stamped (predicted rid 2), later frames clean");
    assert.equal(reply.ownStreamStamp(), egressStreamTagString(2), "the reply knows its own stamp");
    const rows = orphanRows(st, session.id);
    assert.deepEqual(rows.map((r) => r.text), ["hello"], "the recorded text is the clean concatenation — the stamp never entered it");
    assert.deepEqual(rows.map((r) => r.rid), [2], "the capture row sits at exactly the predicted rid");
});

test("plugin chat pipe (anthropic): first text_delta's wire delta carries the stamp", async () => {
    const { pipePluginChatWithStrip } = await import("../src/plugin.ts");
    const st = openStore();
    const session = createSession("s-plugin-anthropic");
    session.stats.requests = 1;
    turn(st, session.id, [M("u1", "q")]);
    const reply = createHandoffReply(session, () => true, "anthropic");
    const ev = (type: string, obj: Record<string, unknown> = {}) => `event: ${type}\ndata: ${JSON.stringify({ type, ...obj })}\n\n`;
    const body =
        ev("message_start", { message: { id: "msg_1", type: "message", role: "assistant", content: [], model: "claude" } }) +
        ev("content_block_start", { index: 0, content_block: { type: "text", text: "" } }) +
        ev("content_block_delta", { index: 0, delta: { type: "text_delta", text: "hel" } }) +
        ev("content_block_delta", { index: 0, delta: { type: "text_delta", text: "lo" } }) +
        ev("content_block_stop", { index: 0 }) +
        ev("message_delta", { delta: { stop_reason: "end_turn" } }) +
        ev("message_stop");
    const out: string[] = [];
    await pipePluginChatWithStrip(streamOf(body), makeRes(out), "anthropic", session, undefined, undefined, undefined, undefined, undefined, undefined, reply);
    const frames = dataPayloads(out).map((s) => JSON.parse(s) as Record<string, any>);
    const textDeltas = frames.filter((f) => f["type"] === "content_block_delta").map((f) => f["delta"]?.["text"]);
    assert.deepEqual(textDeltas, [egressStreamTagString(2) + "hel", "lo"], "the first text_delta frame is stamped, the second is not");
    const rows = orphanRows(st, session.id);
    assert.deepEqual(rows.map((r) => r.text), ["hello"]);
    assert.deepEqual(rows.map((r) => r.rid), [2]);
});

test("plugin responses pipe: a reasoning item ahead of the text shifts the prediction; capture records clean at the predicted rid", async () => {
    const { pipePluginResponsesWithStrip } = await import("../src/plugin.ts");
    const st = openStore();
    const session = createSession("s-plugin-responses");
    session.stats.requests = 1;
    turn(st, session.id, [M("u1", "q")]);
    const reply = createHandoffReply(session, () => true, "responses");
    const sev = (type: string, data: Record<string, unknown>) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
    const body =
        sev("response.created", { response: { id: "resp_1", status: "in_progress" } }) +
        sev("response.output_item.added", { output_index: 0, item: { id: "rs_1", type: "reasoning", status: "in_progress" } }) +
        sev("response.reasoning_summary_part.added", { item_id: "rs_1", output_index: 0, summary_index: 0, part: { type: "summary_text", text: "" } }) +
        sev("response.reasoning_summary_text.delta", { item_id: "rs_1", output_index: 0, summary_index: 0, delta: "thinking" }) +
        sev("response.reasoning_summary_part.done", { item_id: "rs_1", output_index: 0, summary_index: 0, text: "thinking" }) +
        sev("response.output_item.done", { output_index: 0, item: { id: "rs_1", type: "reasoning", status: "completed", summary: [{ type: "summary_text", text: "thinking" }] } }) +
        sev("response.output_item.added", { output_index: 1, item: { id: "msg_1", type: "message", role: "assistant", content: [] } }) +
        sev("response.content_part.added", { item_id: "msg_1", output_index: 1, part: { type: "output_text", text: "" } }) +
        sev("response.output_text.delta", { item_id: "msg_1", output_index: 1, delta: "the answer" }) +
        sev("response.output_text.done", { item_id: "msg_1", output_index: 1, text: "the answer" }) +
        sev("response.content_part.done", { item_id: "msg_1", output_index: 1, part: { type: "output_text", text: "the answer" } }) +
        sev("response.output_item.done", { output_index: 1, item: { id: "msg_1", type: "message", role: "assistant", content: [{ type: "output_text", text: "the answer" }] } }) +
        sev("response.completed", {
            response: {
                id: "resp_1",
                status: "completed",
                output: [
                    { type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: "thinking" }] },
                    { type: "message", id: "msg_1", role: "assistant", content: [{ type: "output_text", text: "the answer" }] },
                ],
            },
        });
    const out: string[] = [];
    await pipePluginResponsesWithStrip(streamOf(body), makeRes(out), session, undefined, undefined, undefined, undefined, undefined, undefined, reply);
    const frames = dataPayloads(out).map((s) => JSON.parse(s) as Record<string, any>);
    const textDeltas = frames.filter((f) => f["type"] === "response.output_text.delta").map((f) => f["delta"]);
    assert.deepEqual(textDeltas, [egressStreamTagString(3) + "the answer"], "reasoning item counted → predicted rid 3 rides the first (only) text delta");
    const rows = orphanRows(st, session.id);
    // capture records the completed frame's output: reasoning part at 2, text part at 3
    assert.equal(rows.length, 2, "both recordable parts captured");
    assert.equal(rows[1].rid, 3, "the text part sits at exactly the predicted rid");
    assert.equal(rows[1].text, "the answer", "recorded text stays clean");
});

// --- relay lane: runCompressLoop's REAL one-shot closure end-to-end (the
// adapter tests above mock the callback — this pins the closure itself:
// exactly ONE frame of the whole turn carries the tag) ---

test("runCompressLoop: the real closure stamps exactly one wire frame; the capture row lands at the predicted rid", async () => {
    const { runCompressLoop } = await import("../src/loop/core.ts");
    const { buildCompressSystemPrompt } = await import("../src/compress-tool.ts");
    const { createCore, createInitialState } = await import("acp-kernel");
    const st = openStore();
    const session = createSession("s-loop-stamp");
    session.stats.requests = 1;
    turn(st, session.id, [M("u1", "q")]);
    const reply = createHandoffReply(session, () => true, "responses");
    const ctx = {
        core: createCore(),
        config: { modelContextLimit: 200000 },
        messages: [],
        session,
        log: () => {},
        protocol: "responses" as const,
        reply,
    };
    const frame = (delta: string) => `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", item_id: "msg_1", delta })}\n\n`;
    const raw =
        frame("hel") + frame("lo") +
        `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp_1", status: "completed", output: [] } })}\n\n`;
    const chunks: Buffer[] = [];
    for await (const chunk of runCompressLoop(streamOf(raw), ctx as never, { input: [], stream: true }, { url: "http://mock", headers: {} }, createResponsesAdapter(), buildCompressSystemPrompt())) chunks.push(chunk);
    const wire = Buffer.concat(chunks).toString("utf8");
    // the wire carries the PREDICTED rid (2), JSON-escaped inside the data line
    // (quotes AND the trailing newline escape — JSON.stringify gives the exact bytes)
    const wireTag = JSON.stringify(egressStreamTagString(2)).slice(1, -1);
    const tagCount = wire.split(wireTag).length - 1;
    assert.equal(tagCount, 1, "the tag rides EXACTLY one frame of the turn — the closure is one-shot");
    assert.ok(wire.indexOf(wireTag) < wire.indexOf("hel"), "the stamp precedes the first delta");
    // the loop itself called reply.save() at stream end
    const rows = orphanRows(st, session.id);
    assert.deepEqual(rows.map((r) => r.text), ["hello"], "recorded bytes stay clean — the stamp never entered them");
    assert.deepEqual(rows.map((r) => r.rid), [2], "the capture row sits at exactly the predicted rid (maxRid 1 + 0 parts before + 1)");
});