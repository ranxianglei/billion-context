// Test-side helper for the anchored incremental egress protocol (#9675, #9732).
//
// Since #9633 the egress plane refuses a request that carries neither a
// server-minted <bili-anchor> nor a stamped model reply ("bootstrap hit …
// against a NON-EMPTY egress ledger", HTTP 500). A real host never sends
// that: it keeps the proxy's reply — stamps and all — in its conversation and
// resends it on the next turn. That echoed reply is the fork point the probe
// cuts on. This helper extracts exactly that client-visible reply element
// from a proxy response body, per wire, for both the JSON and the SSE
// flavours. Nothing here talks to the server: pure body parsing.
//
// Verified shapes of a stamped reply (the stamps are minted by the proxy):
//   openai     { role: "assistant", content: "<acp dir="res" …>m00002</acp>TEXT",
//                              reasoning_content: "<bili-anchor rid="2"></bili-anchor>" }
//   anthropic  { role: "assistant", content: [ { type: "text", text: "<acp dir="res" …>…</acp>TEXT" },
//                                            { type: "thinking", thinking: "<bili-anchor rid="2"></bili-anchor>" } ] }
//   responses  output: [ { type: "message", …, content: [ { type: "output_text", text: "<acp dir="res" …>…</acp>TEXT" } ] },
//                       { type: "reasoning", id: "rs_bili-anchor_…", summary: [ { type: "summary_text", text: "<bili-anchor …>" } ] } ]
//   google     parts:  [ { text: "<acp dir="res" …>m00002</acp>" }, { text: "…" }, { text: "<bili-anchor …>", thought: true } ]
// With the plane OFF the same call returns the plain reply (no stamps), so a
// harness built on it runs under both regimes.

export type EchoWire = "openai" | "anthropic" | "responses" | "google";

type Json = Record<string, unknown>;

/** Every `data:` payload of an SSE body, JSON-parsed (non-JSON lines skipped). */
export function sseJson(text: string): Json[] {
    const out: Json[] = [];
    for (const block of text.split(/\r?\n\r?\n/)) {
        for (const line of block.split(/\r?\n/)) {
            if (!line.startsWith("data:")) continue;
            const data = line.slice(5).trim();
            if (data === "" || data === "[DONE]") continue;
            try {
                const parsed = JSON.parse(data) as unknown;
                if (parsed !== null && typeof parsed === "object") out.push(parsed as Json);
            } catch { /* a keep-alive or a partial frame: not ours */ }
        }
    }
    return out;
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");

/**
 * The client-visible model reply of ONE proxy response, shaped the way the
 * wire resends it (a messages[] element for openai/anthropic, the output[]
 * items for responses, the parts[] for google). Returns null when the body
 * carries no model text/reasoning at all (e.g. a bare usage-only stub).
 */
export function clientReplyFromProxy(wire: EchoWire, body: string, stream: boolean): unknown | null {
    if (wire === "openai") {
        if (!stream) {
            const message = (JSON.parse(body) as { choices?: { message?: unknown }[] }).choices?.[0]?.message;
            return message === undefined ? null : message;
        }
        let content = "";
        let reasoning: string | undefined;
        const toolCalls: Json[] = [];
        for (const ev of sseJson(body)) {
            const delta = (ev.choices as { delta?: Json }[] | undefined)?.[0]?.delta;
            if (delta === undefined) continue;
            content += str(delta.content);
            if (typeof delta.reasoning_content === "string") reasoning = (reasoning ?? "") + delta.reasoning_content;
            for (const call of (delta.tool_calls as Json[] | undefined) ?? []) {
                const index = typeof call.index === "number" ? call.index : toolCalls.length;
                const acc = (toolCalls[index] ??= { index }) as Json;
                for (const key of ["id", "type", "function"] as const) {
                    if (call[key] !== undefined) {
                        if (key === "function") {
                            const fn = (acc.function ??= {}) as Json;
                            const inc = call.function as Json | undefined;
                            if (typeof inc?.name === "string") fn.name = inc.name;
                            if (typeof inc?.arguments === "string") fn.arguments = str(fn.arguments) + inc.arguments;
                        } else acc[key] = call[key];
                    }
                }
            }
        }
        if (content === "" && reasoning === undefined && toolCalls.length === 0) return null;
        const message: Json = { role: "assistant", content };
        if (reasoning !== undefined) message.reasoning_content = reasoning;
        if (toolCalls.length > 0) message.tool_calls = toolCalls;
        return message;
    }
    if (wire === "anthropic") {
        if (!stream) {
            const message = JSON.parse(body) as { content?: unknown };
            return Array.isArray(message.content) ? { role: "assistant", content: message.content } : null;
        }
        // content blocks arrive as start + deltas; index-keyed accumulation.
        const blocks = new Map<number, Json>();
        for (const ev of sseJson(body)) {
            const type = str(ev.type);
            const index = typeof ev.index === "number" ? ev.index : 0;
            if (type === "content_block_start") {
                const block = (ev.content_block as Json | undefined) ?? {};
                blocks.set(index, { ...block });
            } else if (type === "content_block_delta") {
                const block = blocks.get(index);
                const delta = (ev.delta as Json | undefined) ?? {};
                if (block === undefined) continue;
                if (typeof delta.text === "string") block.text = str(block.text) + delta.text;
                if (typeof delta.thinking === "string") block.thinking = str(block.thinking) + delta.thinking;
                if (typeof delta.partial_json === "string") block.input = str(block.input) + delta.partial_json;
            }
        }
        if (blocks.size === 0) return null;
        return { role: "assistant", content: [...blocks.entries()].sort((a, b) => a[0] - b[0]).map(([, block]) => block) };
    }
    if (wire === "responses") {
        if (!stream) return (JSON.parse(body) as { output?: unknown }).output ?? null;
        // A client builds its conversation from the done items; the final
        // response.completed envelope is only a fallback for stubs that skip them.
        const items: unknown[] = [];
        let completed: unknown[] | undefined;
        for (const ev of sseJson(body)) {
            if (ev.type === "response.output_item.done") items.push(ev.item);
            if (ev.type === "response.completed") completed = (ev.response as Json | undefined)?.output as unknown[] | undefined;
        }
        if (items.length > 0) return items;
        return completed ?? null;
    }
    // google
    const parts = (candidate: unknown): Json[] => {
        const content = (candidate as { content?: { parts?: Json[] } } | undefined)?.content;
        return Array.isArray(content?.parts) ? content.parts : [];
    };
    if (!stream) {
        const candidates = (JSON.parse(body) as { candidates?: unknown[] }).candidates;
        return candidates === undefined ? null : parts(candidates[0]);
    }
    const all: Json[] = [];
    for (const ev of sseJson(body)) {
        const candidates = ev.candidates as unknown[] | undefined;
        if (candidates !== undefined) all.push(...parts(candidates[0]));
    }
    return all.length > 0 ? all : null;
}

/** True when the element carries the proxy's stamps (plane ON); false when plain. */
export function isStampedReply(element: unknown): boolean {
    const text = JSON.stringify(element);
    return text.includes('dir="res"') || text.includes("bili-anchor");
}
