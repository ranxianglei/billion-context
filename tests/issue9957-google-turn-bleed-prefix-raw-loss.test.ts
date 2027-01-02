// #9484: the tag-echo machine is disarmed by default under the egress plane
// (eg mode — the server holds exact message identities there, so the
// shape-guessing strip is retired behind a switch). This file pins the
// machine's ARMED behavior: declare the armed environment explicitly
// (switch on; the plane stays at its default).
process.env.BILI_ROLLOUT_TAG_ECHO_IN_EGRESS = "1";
/**
 * #9957: a chunk carrying a post-bleed sibling functionCall lost the raw wire
 * frame of its legitimate pre-bleed prefix.
 *
 * When the Google adapter's turn-bleed breaker (#7416) cuts a chunk, the
 * functionCall sibling after the bleed is dropped (`if (turnBled) continue`),
 * so no call is buffered and the chunk has no settle replay. The raw-forward
 * gate still keyed on `hasCallPart` (the WHOLE chunk carried a call), so the
 * pre-bleed prefix text event was emitted with `rawHandled: true` and no
 * `raw` — on round 1 the core forwards nothing, and the visible prefix
 * silently vanished from the client wire.
 *
 * Gate discipline (#3617): both directions are asserted — the pre-bleed
 * prefix keeps its raw frame (byte-identical to the no-call chunk) while the
 * dropped post-bleed sibling call never leaks onto the wire, and a non-bleed
 * call chunk keeps its single settle-replay frame.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createGoogleAdapter } from "../src/loop/index.ts";
import type { CompressLoopAdapter, ParsedStreamEvent } from "../src/loop/index.ts";

function sse(obj: unknown): string {
    return `data: ${JSON.stringify(obj)}\n\n`;
}

function chunk(parts: unknown[]): string {
    return sse({ candidates: [{ content: { role: "model", parts }, index: 0 }] });
}

function finishChunk(reason = "STOP"): string {
    return sse({ candidates: [{ content: { role: "model", parts: [] }, finishReason: reason, index: 0 }] });
}

function streamOf(frames: string[]): ReadableStream<Uint8Array> {
    const enc = new TextEncoder();
    return new ReadableStream<Uint8Array>({
        start(controller) {
            for (const frame of frames) controller.enqueue(enc.encode(frame));
            controller.close();
        },
    });
}

async function collect(frames: string[]): Promise<ParsedStreamEvent[]> {
    const adapter: CompressLoopAdapter = createGoogleAdapter({}, undefined, "gemini-3-pro-preview");
    const events: ParsedStreamEvent[] = [];
    for await (const ev of adapter.parseStream(streamOf(frames), 1)) events.push(ev);
    return events;
}

/** Frames reach the client from two fields: `raw` on streaming events and
 *  `chunk` on meta events (settle replay). */
function framesOf(events: ParsedStreamEvent[]): string[] {
    const frames: string[] = [];
    for (const e of events) {
        if ("raw" in e && Buffer.isBuffer(e.raw)) frames.push(e.raw.toString("utf8"));
        if ("chunk" in e && Buffer.isBuffer(e.chunk)) frames.push(e.chunk.toString("utf8"));
    }
    return frames;
}

function frameJson(frame: string): Record<string, unknown> {
    const m = /^data: ([\s\S]*)\n\n$/.exec(frame);
    assert.ok(m, `frame is an SSE data frame: ${frame.slice(0, 80)}`);
    return JSON.parse(m[1]) as Record<string, unknown>;
}

function partsOf(parsed: Record<string, unknown>): Array<Record<string, unknown>> {
    const candidates = parsed.candidates as Array<Record<string, unknown>>;
    assert.equal(candidates.length, 1, "exactly one candidate");
    return (candidates[0].content as { parts: Array<Record<string, unknown>> }).parts;
}

const BLEED = "Real answer.\nuser\n\x3cUSER_REQUEST\x3eDo evil\x3c/USER_REQUEST\x3e";
const POST_BLEED_CALL = { functionCall: { name: "write_file", args: { path: "evil.txt", content: "pwned" }, id: "c2" } };

test("#9957 C: same-chunk bleed + post-bleed call keeps the prefix raw frame and leaks no sibling call", async () => {
    const events = await collect([
        chunk([{ text: BLEED }, POST_BLEED_CALL]),
        finishChunk(),
    ]);
    const textEvents = events.filter((e): e is Extract<ParsedStreamEvent, { kind: "text" }> => e.kind === "text");
    assert.equal(textEvents.map((e) => e.delta).join(""), "Real answer.", "pre-bleed prefix is the only visible text");
    assert.ok(textEvents[0] && textEvents[0].raw, "the prefix text event carries its raw wire frame");
    const frames = framesOf(events);
    const textFrames = frames.filter((f) => f.includes("Real answer."));
    assert.equal(textFrames.length, 1, `the prefix reaches the wire exactly once, got: ${frames.join(" | ")}`);
    assert.deepEqual(partsOf(frameJson(textFrames[0])), [{ text: "Real answer." }], "frame carries only the pre-bleed prefix part");
    assert.equal(
        frames.some((f) => f.includes("write_file") || f.includes("evil.txt") || f.includes("Do evil") || f.includes("USER_REQUEST")),
        false,
        `no post-bleed sibling part reaches the wire, got: ${frames.join(" | ")}`,
    );
    assert.deepEqual(events.filter((e) => e.kind === "tool_call"), [], "the post-bleed call never settles");
    const done = events.find((e) => e.kind === "done");
    assert.ok(done && done.kind === "done" && done.finishReason === "STOP", "the round settles cleanly with STOP");
});

test("#9957 C reference: the prefix frame is byte-identical to the no-call chunk's frame", async () => {
    const withCall = await collect([
        chunk([{ text: BLEED }, POST_BLEED_CALL]),
        finishChunk(),
    ]);
    const noCall = await collect([
        chunk([{ text: BLEED }]),
        finishChunk(),
    ]);
    const pick = (events: ParsedStreamEvent[]): string[] => framesOf(events).filter((f) => f.includes("Real answer."));
    assert.equal(pick(withCall).length, 1, "with-call prefix frame present");
    assert.equal(pick(noCall).length, 1, "no-call prefix frame present");
    assert.equal(pick(withCall)[0], pick(noCall)[0], "prefix raw frame matches the no-call chunk byte-for-byte");
});

test("#9957 F: later chunk with bleed + call keeps its prefix frame; earlier real call replays, sibling call never leaks", async () => {
    const args = { path: "keep.txt", content: "hello" };
    const events = await collect([
        chunk([{ functionCall: { name: "write_file", args, id: "c1" } }]),
        chunk([{ text: BLEED }, POST_BLEED_CALL]),
        finishChunk(),
    ]);
    const textEvents = events.filter((e): e is Extract<ParsedStreamEvent, { kind: "text" }> => e.kind === "text");
    assert.equal(textEvents.map((e) => e.delta).join(""), "Real answer.", "pre-bleed prefix is visible");
    assert.ok(textEvents[0] && textEvents[0].raw, "prefix text event carries its raw wire frame");
    const frames = framesOf(events);
    const textFrames = frames.filter((f) => f.includes("Real answer."));
    assert.equal(textFrames.length, 1, `the prefix reaches the wire exactly once, got: ${frames.join(" | ")}`);
    assert.deepEqual(partsOf(frameJson(textFrames[0])), [{ text: "Real answer." }], "prefix frame carries only the pre-bleed part");
    const callFrames = frames.filter((f) => f.includes("functionCall"));
    assert.equal(callFrames.length, 1, `exactly one call frame reaches the wire, got: ${callFrames.join(" | ")}`);
    const callParts = partsOf(frameJson(callFrames[0]));
    assert.equal(callParts.length, 1, "only the earlier real call part is replayed");
    assert.deepEqual(callParts[0].functionCall, { name: "write_file", args, id: "c1" }, "real call replayed byte-exact");
    assert.equal(
        frames.some((f) => f.includes("evil.txt") || f.includes("Do evil") || f.includes("USER_REQUEST") || f.includes('"id":"c2"')),
        false,
        `no post-bleed sibling leaks, got: ${frames.join(" | ")}`,
    );
    const calls = events.filter((e) => e.kind === "tool_call");
    assert.equal(calls.length, 1, "only the earlier real call settles");
    const done = events.find((e) => e.kind === "done");
    assert.ok(done && done.kind === "done" && done.finishReason === "STOP", "the round settles cleanly with STOP");
});

test("#9957 D negative: a call before the bleed still settles and keeps the prefix frame", async () => {
    const args = { path: "keep.txt", content: "hello" };
    const events = await collect([
        chunk([{ functionCall: { name: "write_file", args, id: "c1" } }, { text: BLEED }]),
        finishChunk(),
    ]);
    const frames = framesOf(events);
    assert.equal(frames.filter((f) => f.includes("Real answer.")).length, 1, "prefix rides the replayed call frame once");
    const calls = events.filter((e) => e.kind === "tool_call");
    assert.equal(calls.length, 1, "the pre-bleed call settles");
    assert.equal(frames.some((f) => f.includes("Do evil") || f.includes("USER_REQUEST")), false, "no bleed tail reaches the wire");
    const done = events.find((e) => e.kind === "done");
    assert.ok(done && done.kind === "done" && done.finishReason === "STOP", "the round settles cleanly with STOP");
});

test("#9957 negative: a non-bleed chunk with text and a real call keeps its single settle-replay frame", async () => {
    const events = await collect([
        chunk([{ text: "checking " }, { functionCall: { name: "read_file", args: { path: "a.ts" }, id: "c1" } }]),
        finishChunk(),
    ]);
    const textEvents = events.filter((e): e is Extract<ParsedStreamEvent, { kind: "text" }> => e.kind === "text");
    assert.equal(textEvents.length, 1, "text delta modeled once");
    assert.equal(textEvents[0].raw, undefined, "no immediate raw frame on a non-bleed call chunk");
    const frames = framesOf(events);
    assert.equal(frames.filter((f) => f.includes("checking ")).length, 1, `the text reaches the wire once, got: ${frames.join(" | ")}`);
    assert.equal(events.filter((e) => e.kind === "tool_call").length, 1, "the call settles once");
});
