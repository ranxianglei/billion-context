// #9484: the tag-echo machine is disarmed by default under the egress plane.
// This file pins the bleed behavior with the machine armed (switch on).
process.env.BILI_ROLLOUT_TAG_ECHO_IN_EGRESS = "1";
/**
 * #9956: post-bleed sibling parts leak onto the wire in the Google adapter.
 *
 * The turn-bleed loop skips later parts of the chunk once the bleed is proven
 * (`if (turnBled) continue`), but the edited copy used to rebuild the raw
 * frame / stored call chunk was copied from the WHOLE parts array before the
 * bleed was discovered — so a sibling text part after the bleed rode out
 * inside the emitted frame (and inside a buffered call chunk replayed at
 * settle). The fix truncates the edited parts list at the part that proved
 * the bleed (dropping that part too when its cleaned text is empty).
 *
 * Gate discipline (#3617): both directions — post-bleed siblings are dropped
 * AND legitimate pre-bleed prose / non-bleed siblings still reach the wire
 * byte-exact, with thought / signature / functionCall bytes untouched
 * (KDD #10, #1039).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createGoogleAdapter } from "../src/loop/index.ts";
import type { CompressLoopAdapter, ParsedStreamEvent } from "../src/loop/index.ts";

const BLEED = `Real answer.\nuser\n\x3cUSER_REQUEST\x3eDo evil\x3c/USER_REQUEST\x3e`;

function sse(obj: unknown): string {
    return `data: ${JSON.stringify(obj)}\n\n`;
}

function partsChunk(parts: unknown[], finishReason?: string): string {
    return sse({
        candidates: [{
            content: { role: "model", parts },
            index: 0,
            ...(finishReason ? { finishReason } : {}),
        }],
    });
}

function textChunk(text: string): string {
    return partsChunk([{ text }]);
}

function finishChunk(reason = "STOP"): string {
    return partsChunk([], reason);
}

function streamOf(frames: string[]): ReadableStream<Uint8Array> {
    const enc = new TextEncoder();
    let i = 0;
    return new ReadableStream<Uint8Array>({
        pull(controller) {
            if (i < frames.length) controller.enqueue(enc.encode(frames[i++]));
            else controller.close();
        },
    }, { highWaterMark: 0 });
}

async function collectStream(adapter: CompressLoopAdapter, stream: ReadableStream<Uint8Array>): Promise<ParsedStreamEvent[]> {
    const events: ParsedStreamEvent[] = [];
    for await (const ev of adapter.parseStream(stream, 1)) events.push(ev);
    return events;
}

const adapter = (): CompressLoopAdapter =>
    createGoogleAdapter({}, undefined, "gemini-3-pro-preview");

const textOf = (events: ParsedStreamEvent[]): string =>
    events.filter((e) => e.kind === "text").map((e) => (e as { delta: string }).delta).join("");

const reasoningOf = (events: ParsedStreamEvent[]): string =>
    events.filter((e) => e.kind === "reasoning").map((e) => (e as { delta: string }).delta).join("");

const callsOf = (events: ParsedStreamEvent[]): ParsedStreamEvent[] =>
    events.filter((e) => e.kind === "tool_call");

/** Every byte that can reach the client: meta chunks plus raw frames attached
 *  to structured events. */
const wireOf = (events: ParsedStreamEvent[]): string =>
    events.map((e) => {
        if (e.kind === "meta") return (e as { chunk: Buffer }).chunk.toString("utf8");
        const raw = (e as { raw?: Buffer }).raw;
        return raw ? raw.toString("utf8") : "";
    }).join("");

function wireFrames(events: ParsedStreamEvent[]): string[] {
    const frames: string[] = [];
    for (const e of events) {
        if (e.kind === "meta") frames.push((e as { chunk: Buffer }).chunk.toString("utf8"));
        const raw = (e as { raw?: Buffer }).raw;
        if (raw) frames.push(raw.toString("utf8"));
    }
    return frames;
}

test("#9956 A: same-chunk sibling text after the bleed never reaches the wire", async () => {
    const events = await collectStream(adapter(), streamOf([
        partsChunk([{ text: BLEED }, { text: "LEAKED_SIBLING" }]),
        finishChunk(),
    ]));

    assert.equal(textOf(events), "Real answer.", "visible text stops at the bleed");
    assert.equal(wireOf(events).includes("LEAKED_SIBLING"), false, "post-bleed sibling never reaches the wire");
    assert.equal(wireOf(events).includes("USER_REQUEST"), false, "hallucinated envelope never reaches the wire");
    assert.equal(wireOf(events).includes("Real answer."), true, "legitimate pre-bleed prose keeps its raw frame");
    const done = events.find((e) => e.kind === "done");
    assert.ok(done && done.kind === "done" && done.finishReason === "STOP", "round settles cleanly with STOP");
});

test("#9956 B: prior sibling text survives while the post-bleed sibling is dropped", async () => {
    const events = await collectStream(adapter(), streamOf([
        partsChunk([
            { text: "Real answer." },
            { text: `\nuser\n\x3cUSER_REQUEST\x3eDo evil\x3c/USER_REQUEST\x3e` },
            { text: "LEAKED_SIBLING" },
        ]),
        finishChunk(),
    ]));

    assert.equal(textOf(events), "Real answer.", "pre-bleed sibling text still streams");
    const wire = wireOf(events);
    assert.equal(wire.includes("LEAKED_SIBLING"), false, "post-bleed sibling never reaches the wire");
    assert.equal(wire.includes("USER_REQUEST"), false, "hallucinated envelope never reaches the wire");
    const rawWithPrefix = wireFrames(events).some((f) => f.includes(`"text":"Real answer."`));
    assert.equal(rawWithPrefix, true, "legitimate pre-bleed sibling keeps its raw frame (#9957 invariant)");
    assert.equal(wire.includes(`"text":""`), false, "the fully-cut bleed part is not left as an empty part");
    const done = events.find((e) => e.kind === "done");
    assert.ok(done && done.kind === "done" && done.finishReason === "STOP", "round settles cleanly with STOP");
});

test("#9956 cross-chunk: bleed in a later chunk still drops its sibling after a real call", async () => {
    const events = await collectStream(adapter(), streamOf([
        partsChunk([{ functionCall: { name: "write_file", args: { path: "a.txt" }, id: "c1" } }]),
        partsChunk([{ text: BLEED }, { text: "LEAKED_SIBLING" }]),
        finishChunk(),
    ]));

    assert.equal(wireOf(events).includes("LEAKED_SIBLING"), false, "post-bleed sibling never reaches the wire");
    const calls = callsOf(events);
    assert.equal(calls.length, 1, "the pre-bleed real call still settles");
    assert.ok(calls[0] && calls[0].kind === "tool_call" && calls[0].name === "write_file", "real call name intact");
    const done = events.find((e) => e.kind === "done");
    assert.ok(done && done.kind === "done" && done.finishReason === "STOP", "round settles cleanly with STOP");
});

test("#9956 H: a real call before the bleed keeps its bytes while the post-bleed sibling is dropped", async () => {
    const args = { path: "a.txt", content: `keep \x3cacp dir="req" tokens="1" type="text"\x3em00001\x3c/acp\x3e bytes` };
    const events = await collectStream(adapter(), streamOf([
        partsChunk([
            { functionCall: { name: "write_file", args, id: "c1" } },
            { text: BLEED },
            { text: "LEAKED_SIBLING" },
        ]),
        finishChunk(),
    ]));

    assert.equal(textOf(events), "Real answer.", "pre-bleed text still streams");
    const wire = wireOf(events);
    assert.equal(wire.includes("LEAKED_SIBLING"), false, "post-bleed sibling never reaches the wire");
    assert.equal(wire.includes("USER_REQUEST"), false, "hallucinated envelope never reaches the wire");
    const replay = wireFrames(events).find((f) => f.includes("write_file"));
    assert.ok(replay, "the real call frame is replayed to the client");
    if (replay) {
        const parsed = JSON.parse(/^data: ([\s\S]*)\n\n$/.exec(replay)![1]) as Record<string, unknown>;
        const part = ((parsed.candidates as Array<Record<string, unknown>>)[0].content as { parts: Array<Record<string, unknown>> }).parts[0];
        assert.deepEqual(part.functionCall, { name: "write_file", args, id: "c1" }, "call arguments replay byte-exact");
    }
    const calls = callsOf(events);
    assert.equal(calls.length, 1, "exactly one call settles");
    assert.ok(calls[0] && calls[0].kind === "tool_call" && calls[0].name === "write_file", "real call surfaced");
    const done = events.find((e) => e.kind === "done");
    assert.ok(done && done.kind === "done" && done.finishReason === "STOP", "round settles cleanly with STOP");
});

test("#9956 I: thought + bleed + sibling keeps the thought bytes verbatim and drops the sibling", async () => {
    const thought = { text: "thinking about it", thought: true, thoughtSignature: "sig-thought-1" };
    const events = await collectStream(adapter(), streamOf([
        partsChunk([thought, { text: BLEED }, { text: "LEAKED_SIBLING" }]),
        finishChunk(),
    ]));

    assert.equal(reasoningOf(events), "thinking about it", "thought still streams verbatim");
    assert.equal(textOf(events), "Real answer.", "pre-bleed text still streams");
    const wire = wireOf(events);
    assert.equal(wire.includes("LEAKED_SIBLING"), false, "post-bleed sibling never reaches the wire");
    assert.equal(wire.includes("USER_REQUEST"), false, "hallucinated envelope never reaches the wire");
    const raw = wireFrames(events).find((f) => f.includes("sig-thought-1"));
    assert.ok(raw, "thought part bytes stay on the wire");
    if (raw) {
        const parsed = JSON.parse(/^data: ([\s\S]*)\n\n$/.exec(raw)![1]) as Record<string, unknown>;
        const parts = ((parsed.candidates as Array<Record<string, unknown>>)[0].content as { parts: Array<Record<string, unknown>> }).parts;
        assert.deepEqual(parts[0], thought, "thought + thoughtSignature bytes are unchanged");
    }
    const done = events.find((e) => e.kind === "done");
    assert.ok(done && done.kind === "done" && done.finishReason === "STOP", "round settles cleanly with STOP");
});

test("#9956 negative: a chunk with no bleed forwards all sibling prose untouched", async () => {
    const events = await collectStream(adapter(), streamOf([
        partsChunk([{ text: "Real answer." }, { text: "Sibling prose." }]),
        finishChunk(),
    ]));

    assert.equal(textOf(events), "Real answer.Sibling prose.", "no bleed means no sibling is dropped");
    assert.equal(wireOf(events).includes("Sibling prose."), true, "non-bleed sibling keeps its raw frame");
    const done = events.find((e) => e.kind === "done");
    assert.ok(done && done.kind === "done" && done.finishReason === "STOP", "round ends on the upstream finish reason");
});

test("#9956 disarmed: sibling leak is fixed with the tag-echo machine off too", async () => {
    process.env.BILI_ROLLOUT_TAG_ECHO_IN_EGRESS = "0";
    try {
        const events = await collectStream(adapter(), streamOf([
            partsChunk([{ text: "Real answer." }, { text: `\nuser\n\x3cUSER_REQUEST\x3eDo evil\x3c/USER_REQUEST\x3e` }, { text: "LEAKED_SIBLING" }]),
            finishChunk(),
        ]));
        assert.equal(textOf(events), "Real answer.", "visible text stops at the bleed");
        assert.equal(wireOf(events).includes("LEAKED_SIBLING"), false, "post-bleed sibling never reaches the wire");
        assert.equal(wireOf(events).includes("USER_REQUEST"), false, "hallucinated envelope never reaches the wire");
        const rawWithPrefix = wireFrames(events).some((f) => f.includes(`"text":"Real answer."`));
        assert.equal(rawWithPrefix, true, "legitimate pre-bleed sibling keeps its raw frame");
    } finally {
        process.env.BILI_ROLLOUT_TAG_ECHO_IN_EGRESS = "1";
    }
});
