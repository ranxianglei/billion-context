// #9940: the degenerate-turn retry (#732/#821) took over by discarding the
// first attempt's held done-family frames. Those frames close items the
// client had ALREADY seen announced (added went out before the turn was known
// degenerate — #1061 made that ordering non-optional), so dropping them left
// a dangling reasoning lifecycle entry client-side; the #9054 anchor's
// added(reasoning) at the retry's terminal then tripped opencode v2's
// responses validator ("started reasoning before the previous item ended" →
// provider.invalid-output) and killed the whole stream. The takeover now
// flushes the held family before re-issuing.
//
// Like fix-1061-held-done-ordering.test.ts, the tag-echo machine is pinned
// ARMED here (switch on; plane at its default).
process.env.BILI_ROLLOUT_TAG_ECHO_IN_EGRESS = "1";
import { test } from "node:test";
import assert from "node:assert/strict";
import { pipePluginResponsesWithStrip } from "../src/plugin.ts";
import type { Session } from "../src/session.ts";
import type { HandoffReply } from "../src/server/handoff-response.ts";

function makeSession(): Session {
    return {
        id: "testsess",
        protocol: "responses",
        upstreamOrigin: "http://127.0.0.1:9/v1",
        label: "test",
        createdAt: 0,
        lastUsedAt: 0,
        requests: 0,
        lastInputTokens: 0,
        stats: {},
        dirty: false,
    } as unknown as Session;
}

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

function sse(event: string, data: Record<string, unknown>): string {
    return `event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`;
}

function streamOf(events: string[]): ReadableStream<Uint8Array> {
    const enc = new TextEncoder();
    let i = 0;
    return new ReadableStream<Uint8Array>({
        pull(controller) {
            if (i < events.length) {
                controller.enqueue(enc.encode(events[i]));
                i += 1;
            } else {
                controller.close();
            }
        },
    });
}

const TAG_OPEN = "\x3cacp tokens=\"247\" type=\"text\"\x3e";
const TAG_CLOSE = "\x3c/acp\x3e";

/** sglang-dialect reasoning item: reasoning_text.* frames (NOT
 *  reasoning_summary_*), each closed by content_part.done + output_item.done. */
function sgReasoning(id: string, idx: number, text: string): string[] {
    return [
        sse("response.output_item.added", { output_index: idx, item: { id, type: "reasoning", status: "in_progress" } }),
        sse("response.content_part.added", { item_id: id, output_index: idx, content_index: 0, part: { type: "reasoning_text", text: "" } }),
        sse("response.reasoning_text.delta", { item_id: id, output_index: idx, content_index: 0, delta: "thinking... " }),
        sse("response.reasoning_text.delta", { item_id: id, output_index: idx, content_index: 0, delta: text }),
        sse("response.reasoning_text.done", { item_id: id, output_index: idx, content_index: 0, text: `thinking... ${text}` }),
        sse("response.content_part.done", { item_id: id, output_index: idx, content_index: 0, part: { type: "reasoning_text", text: `thinking... ${text}` } }),
        sse("response.output_item.done", { output_index: idx, item: { id, type: "reasoning", status: "completed", content: [{ type: "reasoning_text", text: `thinking... ${text}` }] } }),
    ];
}

function sgMessage(id: string, idx: number, text: string): string[] {
    return [
        sse("response.output_item.added", { output_index: idx, item: { id, type: "message", role: "assistant", status: "in_progress", content: [] } }),
        sse("response.content_part.added", { item_id: id, output_index: idx, content_index: 0, part: { type: "output_text", text: "" } }),
        sse("response.output_text.delta", { item_id: id, output_index: idx, content_index: 0, delta: text }),
        sse("response.output_text.done", { item_id: id, output_index: idx, content_index: 0, text }),
        sse("response.content_part.done", { item_id: id, output_index: idx, content_index: 0, part: { type: "output_text", text } }),
        sse("response.output_item.done", { output_index: idx, item: { id, type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text }] } }),
    ];
}

function completed(id: string): string {
    return sse("response.completed", { response: { id, status: "completed", output: [] } });
}

function makeReply(anchorTag: string | null): HandoffReply {
    const state = { saved: false, discarded: false };
    return {
        get discarded() { return state.discarded; },
        save() { state.saved = true; },
        discard() { state.discarded = true; },
        foldEarly() {},
        append() {},
        setText() {},
        replace() {},
        mintEarly() { return null; },
        anchorTag() { return anchorTag; },
    } as unknown as HandoffReply;
}

/** Every data line the client received, in client-visible order. */
function frames(raw: string): Array<Record<string, unknown>> {
    return raw
        .split("\n")
        .filter((l) => l.startsWith("data:"))
        .map((l) => JSON.parse(l.slice(5).trim()) as Record<string, unknown>);
}

function itemId(ev: Record<string, unknown>): string | undefined {
    const item = ev.item as Record<string, unknown> | undefined;
    return (item?.id as string | undefined) ?? (ev.item_id as string | undefined);
}

/** Trimmed replica of opencode v2's reasoning-lifecycle validation
 *  (packages/ai/src/protocols/open-responses.ts @ v2.0.8, the
 *  "started reasoning before the previous item ended" check): announcing a
 *  reasoning item id that is not registered while ANY reasoning lifecycle
 *  entry is still open is a hard error. Returns the offending frame, or null
 *  when the stream is clean. */
function danglingReasoningError(fs: Array<Record<string, unknown>>): Record<string, unknown> | null {
    const open = new Set<string>();
    const items = new Map<string, string[]>();
    for (const ev of fs) {
        if (ev.type === "response.output_item.added") {
            const item = ev.item as Record<string, unknown> | undefined;
            if (item?.type !== "reasoning") continue;
            const id = item.id as string;
            if (!items.has(id)) {
                if (open.size > 0) return ev;
                items.set(id, ["0"]);
                open.add(`${id}:0`);
            }
        } else if (ev.type === "response.output_item.done") {
            const item = ev.item as Record<string, unknown> | undefined;
            if (item?.type !== "reasoning") continue;
            const id = item.id as string;
            const parts = items.get(id);
            if (parts) {
                for (const p of parts) open.delete(`${id}:${p}`);
                items.delete(id);
            }
        } else if (ev.type === "response.reasoning_summary_text.delta") {
            const id = ev.item_id as string;
            const index = String(ev.summary_index ?? 0);
            let parts = items.get(id);
            if (!parts) {
                parts = [];
                items.set(id, parts);
            }
            if (!parts.includes(index)) {
                for (const p of parts) open.delete(`${id}:${p}`);
                parts.push(index);
                open.add(`${id}:${index}`);
            }
        }
    }
    return null;
}

const ANCHOR_TAG = "\x3cacp dir=\"res\" tokens=\"5\" type=\"reasoning\"\x3em00002\x3c/acp\x3e";

async function runPlugin(attempt1: string[], refetch: () => Promise<ReadableStream<Uint8Array>>, logs: string[]) {
    const out: string[] = [];
    await pipePluginResponsesWithStrip(
        streamOf(attempt1),
        makeRes(out),
        makeSession(),
        (m) => logs.push(m),
        refetch,
        undefined,
        undefined,
        undefined,
        undefined,
        makeReply(ANCHOR_TAG),
    );
    return frames(out.join(""));
}

test("#9940: a reasoning-only degenerate attempt's done reaches the client before the retry's anchor", async () => {
    const logs: string[] = [];
    // Attempt 1: the model stalls on a reasoning-only turn — no answer text,
    // no function call. Exactly the #732/#821 degenerate shape.
    const attempt1 = [
        sse("response.created", { response: { id: "resp_1", status: "in_progress" } }),
        ...sgReasoning("rs_1", 0, "hmm, let me think"),
        completed("resp_1"),
    ];
    // Attempt 2: the real answer — a message item, NO reasoning item.
    const refetch = () =>
        Promise.resolve(
            streamOf([
                sse("response.created", { response: { id: "resp_2", status: "in_progress" } }),
                ...sgMessage("msg_2", 0, "the real answer"),
                completed("resp_2"),
            ]),
        );
    const fs = await runPlugin(attempt1, refetch, logs);
    assert.ok(logs.some((l) => l.includes("retrying")), "the degenerate retry must fire");

    const anchorIdx = fs.findIndex((ev) => ev.type === "response.output_item.added" && (ev.item as Record<string, unknown>)?.type === "reasoning" && String(itemId(ev)).startsWith("rs_bili-anchor_"));
    assert.ok(anchorIdx > 0, "the #9054 anchor must be emitted");
    const doneRs1 = fs.findIndex((ev) => ev.type === "response.output_item.done" && itemId(ev) === "rs_1" && (ev.item as Record<string, unknown>)?.type === "reasoning");
    assert.ok(doneRs1 > 0, "attempt 1's reasoning done must reach the client");
    assert.ok(doneRs1 < anchorIdx, "done(rs_1) must precede the anchor's added(reasoning)");
    assert.equal(danglingReasoningError(fs), null, "no dangling reasoning lifecycle when the anchor arrives");
});

test("#9940 control: a retry attempt carrying its own reasoning item still leaves a clean stream", async () => {
    const logs: string[] = [];
    const attempt1 = [
        sse("response.created", { response: { id: "resp_1", status: "in_progress" } }),
        ...sgReasoning("rs_1", 0, "hmm, let me think"),
        completed("resp_1"),
    ];
    // Attempt 2 carries a reasoning item of its own — its rewritten done
    // folds into the announced slot (rs_1) as before.
    const refetch = () =>
        Promise.resolve(
            streamOf([
                sse("response.created", { response: { id: "resp_2", status: "in_progress" } }),
                ...sgReasoning("rs_9", 0, "second pass thinking"),
                ...sgMessage("msg_2", 1, "the real answer"),
                completed("resp_2"),
            ]),
        );
    const fs = await runPlugin(attempt1, refetch, logs);
    assert.ok(logs.some((l) => l.includes("retrying")), "the degenerate retry must fire");
    assert.ok(!fs.some((ev) => ev.type === "response.output_item.added" && itemId(ev) === "rs_9"), "the retry's reasoning added must stay suppressed");
    const anchorIdx = fs.findIndex((ev) => ev.type === "response.output_item.added" && (ev.item as Record<string, unknown>)?.type === "reasoning" && String(itemId(ev)).startsWith("rs_bili-anchor_"));
    assert.ok(anchorIdx > 0, "the #9054 anchor must be emitted");
    assert.equal(danglingReasoningError(fs), null, "no dangling reasoning lifecycle when the anchor arrives");
});

test("#9940: the takeover flush delivers the echo turn's done frames without the echo payload", async () => {
    const logs: string[] = [];
    // Attempt 1: reasoning + a message whose only text is a re-rendered
    // compression tag (the stripped-echo shape). The visible delta channel
    // swallows the echo; the done frames still belong to announced items.
    const attempt1 = [
        sse("response.created", { response: { id: "resp_1", status: "in_progress" } }),
        ...sgReasoning("rs_1", 0, "hmm, let me think"),
        ...sgMessage("msg_1", 1, `${TAG_OPEN}m00155${TAG_CLOSE}`),
        completed("resp_1"),
    ];
    const refetch = () =>
        Promise.resolve(
            streamOf([
                sse("response.created", { response: { id: "resp_2", status: "in_progress" } }),
                ...sgMessage("msg_2", 0, "the real answer"),
                completed("resp_2"),
            ]),
        );
    const fs = await runPlugin(attempt1, refetch, logs);
    assert.ok(logs.some((l) => l.includes("retrying")), "the degenerate retry must fire");
    // #1061 invariant still holds: done(rs_1) precedes added(msg_1)...
    const doneRs1 = fs.findIndex((ev) => ev.type === "response.output_item.done" && itemId(ev) === "rs_1");
    const addedMsg1 = fs.findIndex((ev) => ev.type === "response.output_item.added" && itemId(ev) === "msg_1");
    assert.ok(doneRs1 > 0 && addedMsg1 > 0 && doneRs1 < addedMsg1, "done(rs_1) must precede added(msg_1)");
    // ...and the takeover flush closes msg_1 too, with the echo payload gone.
    const doneMsg1 = fs.findIndex((ev) => ev.type === "response.output_item.done" && itemId(ev) === "msg_1");
    assert.ok(doneMsg1 > 0, "attempt 1's message done must reach the client");
    // The anchor's own summary legitimately carries an ACP tag (#9054) —
    // the residue check applies to everything EXCEPT the anchor frames.
    const nonAnchor = fs.filter((ev) => !String(itemId(ev)).startsWith("rs_bili-anchor_"));
    const raw = JSON.stringify(nonAnchor);
    assert.ok(!raw.includes("m00155"), "the re-rendered tag must not reach the client");
    assert.ok(!raw.includes("<acp"), "no render-tag residue in the client-visible stream");
    assert.equal(danglingReasoningError(fs), null, "no dangling reasoning lifecycle when the anchor arrives");
});
