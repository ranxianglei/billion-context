// #9876: the loop adapters' proxy-tool whitelist had drifted from the server's
// single adjudication source (`isProxyToolFor`, src/absorb.ts), so bili-owned
// tools (acp_read_original_image, acp_rule, block ops) raw-replayed to the
// client while the loop also executed them server-side.
import test from "node:test";
import assert from "node:assert/strict";
import { ABSORB_TOOL_NAME, BLOCK_OP_TOOL_NAMES, ACP_TOOL_NAMES } from "acp-kernel";
import type { Config } from "acp-kernel";
import { createOpenaiAdapter } from "../src/loop/adapter-openai.ts";
import { createCommandcodeAdapter } from "../src/loop/adapter-commandcode.ts";
import { createResponsesAdapter } from "../src/loop/adapter-responses.ts";
import { createGoogleAdapter } from "../src/loop/adapter-google.ts";
import type { ParsedStreamEvent } from "../src/loop/core.ts";
import { ADAPTER_PROXY_TOOL_SET, isAdapterProxyTool } from "../src/loop/core.ts";
import { isProxyToolFor } from "../src/absorb.ts";
import { BILI_TOOL_NAMES } from "../src/server/side-request.ts";
import { READ_ORIGINAL_IMAGE_TOOL_NAME, RULE_TOOL_NAME } from "../src/compress-tool.ts";

const ALL_ON_CONFIG = {
    modelContextLimit: 200000,
    absorb: { enabled: true },
    blockOps: { enabled: true },
    rules: { enabled: true },
} as unknown as Config;

const ALL_OFF_CONFIG = { modelContextLimit: 200000 } as unknown as Config;

const LEGACY_ALIASES = ["bili_compress", "bili_decompress", "bili_search_context", "bili_status"];

async function collect(adapter: ReturnType<typeof createOpenaiAdapter>, body: string, round = 1): Promise<ParsedStreamEvent[]> {
    const events: ParsedStreamEvent[] = [];
    for await (const ev of adapter.parseStream(new Response(body, { status: 200 }).body!, round)) events.push(ev);
    return events;
}

const openaiBody = (name: string): string => [
    `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: "gpt", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_x", type: "function", function: { name, arguments: "{}" } }] }, finish_reason: null }] })}\n\n`,
    `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: "gpt", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\n`,
    "data: [DONE]\n\n",
].join("");

const commandcodeBody = (name: string): string => [
    JSON.stringify({ type: "tool-call", toolCallId: "c1", toolName: name, input: {} }),
    JSON.stringify({ type: "finish", finishReason: "tool_calls" }),
].join("\n");

const sse = (event: string, obj: Record<string, unknown>): string => `event: ${event}\ndata: ${JSON.stringify({ type: event, ...obj })}\n\n`;

const responsesBody = (name: string): string => [
    sse("response.output_item.added", { output_index: 0, item: { type: "function_call", id: "fc_1", call_id: "call_1", name, arguments: "" } }),
    sse("response.function_call_arguments.done", { item_id: "fc_1", output_index: 0, arguments: "{}" }),
    sse("response.output_item.done", { output_index: 0, item: { type: "function_call", id: "fc_1", call_id: "call_1", name, arguments: "{}" } }),
].join("");

const googleBody = (name: string): string => `data: ${JSON.stringify({
    candidates: [{ content: { role: "model", parts: [{ functionCall: { name, args: {} } }] }, finishReason: "STOP", index: 0 }],
})}\n\n`;

function replayedMetas(events: ParsedStreamEvent[]): string[] {
    return events
        .filter((e): e is Extract<ParsedStreamEvent, { kind: "meta" }> => e.kind === "meta")
        .map((m) => m.chunk.toString("utf8"))
        .filter((s) => s.includes("tool_calls") || s.includes("tool-call") || s.includes("function_call") || s.includes("functionCall"));
}

test("#9876 parity: adapter whitelist covers every statically-adjudicated bili tool", () => {
    const required = [
        ...ACP_TOOL_NAMES,
        ...BLOCK_OP_TOOL_NAMES,
        RULE_TOOL_NAME,
        READ_ORIGINAL_IMAGE_TOOL_NAME,
        ...BILI_TOOL_NAMES,
    ].filter((n) => n !== ABSORB_TOOL_NAME);
    for (const name of required) {
        assert.ok(ADAPTER_PROXY_TOOL_SET.has(name), `${name} missing from ADAPTER_PROXY_TOOL_SET`);
        assert.equal(isAdapterProxyTool(name), true, `${name} must classify as proxy tool`);
        assert.equal(isProxyToolFor(name, undefined, ALL_ON_CONFIG), true, `${name} must classify as proxy tool server-side`);
    }
    // absorb is opt-in per session (tests/loop-adapters.test.ts pins that without
    // absorbName it is raw-replayed); it joins only when the configured name is passed.
    assert.equal(ADAPTER_PROXY_TOOL_SET.has(ABSORB_TOOL_NAME), false, "absorb must not be a static whitelist entry");
    assert.equal(isAdapterProxyTool(ABSORB_TOOL_NAME), false, "absorb without absorbName is not a proxy tool");
    assert.equal(isAdapterProxyTool(ABSORB_TOOL_NAME, ABSORB_TOOL_NAME), true, "configured absorbName must classify as proxy tool");
    for (const alias of LEGACY_ALIASES) {
        assert.ok(ADAPTER_PROXY_TOOL_SET.has(alias), `legacy alias ${alias} must stay classified as proxy tool`);
    }
});

test("#9876 negative: real client tools and unknown non-bili names are NOT proxy tools", () => {
    for (const name of ["bash", "read", "write", "edit", "compress_v2", "acp_unknown", "acp_status_extra", "bili_unknown", ""]) {
        assert.equal(isAdapterProxyTool(name), false, `${name} must not classify as proxy tool`);
    }
    assert.equal(isAdapterProxyTool("acp_rule", "custom_absorb"), true);
    assert.equal(isAdapterProxyTool("custom_absorb", "custom_absorb"), true);
    assert.equal(isAdapterProxyTool("custom_absorb"), false, "dynamic absorb name only counts when passed in");
    assert.equal(isProxyToolFor(RULE_TOOL_NAME, undefined, ALL_OFF_CONFIG), false, "acp_rule is opt-in server-side");
    assert.equal(isProxyToolFor("acp_retire", undefined, ALL_OFF_CONFIG), false, "block ops are opt-in server-side");
});

test("#9876 openai/commandcode/responses/google: no whitelisted bili tool leaks its raw frame", async () => {
    for (const name of ADAPTER_PROXY_TOOL_SET) {
        const openai = await collect(createOpenaiAdapter({ model: "gpt" }), openaiBody(name));
        const openaiCalls = openai.filter((e) => e.kind === "tool_call") as Array<{ name: string; passthrough?: boolean }>;
        assert.equal(openaiCalls.length, 1, `openai ${name}: one structured tool_call`);
        assert.equal(openaiCalls[0].passthrough, undefined, `openai ${name}: proxy call must not passthrough`);
        assert.equal(replayedMetas(openai).length, 0, `openai ${name}: raw tool_calls chunk must not replay`);

        const cc = await collect(createCommandcodeAdapter({ model: "m", messages: [], stream: true }), commandcodeBody(name));
        const ccCalls = cc.filter((e) => e.kind === "tool_call") as Array<{ name: string; passthrough?: boolean }>;
        assert.equal(ccCalls.length, 1, `commandcode ${name}: one structured tool_call`);
        assert.equal(ccCalls[0].passthrough, undefined, `commandcode ${name}: proxy call must not passthrough`);
        assert.equal(replayedMetas(cc).length, 0, `commandcode ${name}: raw tool-call line must not replay`);

        const resp = await collect(createResponsesAdapter(), responsesBody(name));
        const respCalls = resp.filter((e) => e.kind === "tool_call") as Array<{ name: string; passthrough?: boolean }>;
        assert.equal(respCalls.length, 1, `responses ${name}: one structured tool_call`);
        assert.equal(respCalls[0].passthrough, undefined, `responses ${name}: proxy call must not passthrough`);
        assert.equal(replayedMetas(resp).length, 0, `responses ${name}: raw function_call events must not replay`);

        const google = await collect(createGoogleAdapter({}, undefined, "gemini-3-pro-preview"), googleBody(name));
        const googleCalls = google.filter((e) => e.kind === "tool_call") as Array<{ name: string; passthrough?: boolean }>;
        assert.equal(googleCalls.length, 1, `google ${name}: one structured tool_call`);
        assert.equal(googleCalls[0].passthrough, undefined, `google ${name}: proxy call must not passthrough`);
        assert.equal(replayedMetas(google).length, 0, `google ${name}: raw functionCall part must not replay`);
    }
});

test("#9876 positive: real client tools and unknown tools still forward verbatim with passthrough", async () => {
    for (const name of ["bash", "compress_v2", "acp_unknown"]) {
        const openai = await collect(createOpenaiAdapter({ model: "gpt" }), openaiBody(name));
        const openaiCalls = openai.filter((e) => e.kind === "tool_call") as Array<{ name: string; passthrough?: boolean; arguments: string }>;
        assert.equal(openaiCalls.length, 1);
        assert.equal(openaiCalls[0].passthrough, true, `openai ${name}: must passthrough`);
        assert.equal(openaiCalls[0].arguments, "{}", `openai ${name}: arguments verbatim`);
        assert.ok(replayedMetas(openai).some((s) => s.includes(name)), `openai ${name}: raw chunk replayed`);

        const cc = await collect(createCommandcodeAdapter({ model: "m", messages: [], stream: true }), commandcodeBody(name));
        const ccCalls = cc.filter((e) => e.kind === "tool_call") as Array<{ name: string; passthrough?: boolean; arguments: string }>;
        assert.equal(ccCalls.length, 1);
        assert.equal(ccCalls[0].passthrough, true, `commandcode ${name}: must passthrough`);
        assert.equal(ccCalls[0].arguments, "{}");
        assert.ok(replayedMetas(cc).some((s) => s.includes(name)), `commandcode ${name}: raw line replayed`);

        const resp = await collect(createResponsesAdapter(), responsesBody(name));
        const respCalls = resp.filter((e) => e.kind === "tool_call") as Array<{ name: string; passthrough?: boolean; arguments: string }>;
        assert.equal(respCalls.length, 1);
        assert.equal(respCalls[0].passthrough, true, `responses ${name}: must passthrough`);
        assert.equal(respCalls[0].arguments, "{}");
        assert.ok(replayedMetas(resp).some((s) => s.includes(name)), `responses ${name}: raw events replayed`);

        const google = await collect(createGoogleAdapter({}, undefined, "gemini-3-pro-preview"), googleBody(name));
        const googleCalls = google.filter((e) => e.kind === "tool_call") as Array<{ name: string; passthrough?: boolean }>;
        assert.equal(googleCalls.length, 1);
        assert.equal(googleCalls[0].passthrough, true, `google ${name}: must passthrough`);
        assert.ok(replayedMetas(google).some((s) => s.includes(name)), `google ${name}: raw part replayed`);
    }
});

test("#9876 dynamic absorb name: configured absorb tool is intercepted on every adapter", async () => {
    const name = "bili_custom_absorb";
    assert.equal(isAdapterProxyTool(name), false);
    assert.equal(isAdapterProxyTool(name, name), true);

    const openai = await collect(createOpenaiAdapter({ model: "gpt" }, name), openaiBody(name));
    const openaiCalls = openai.filter((e) => e.kind === "tool_call") as Array<{ passthrough?: boolean }>;
    assert.equal(openaiCalls.length, 1);
    assert.equal(openaiCalls[0].passthrough, undefined);
    assert.equal(replayedMetas(openai).length, 0);

    const cc = await collect(createCommandcodeAdapter({ model: "m", messages: [], stream: true }, name), commandcodeBody(name));
    const ccCalls = cc.filter((e) => e.kind === "tool_call") as Array<{ passthrough?: boolean }>;
    assert.equal(ccCalls.length, 1);
    assert.equal(ccCalls[0].passthrough, undefined);
    assert.equal(replayedMetas(cc).length, 0);

    const resp = await collect(createResponsesAdapter(false, undefined, name), responsesBody(name));
    const respCalls = resp.filter((e) => e.kind === "tool_call") as Array<{ passthrough?: boolean }>;
    assert.equal(respCalls.length, 1);
    assert.equal(respCalls[0].passthrough, undefined);
    assert.equal(replayedMetas(resp).length, 0);

    const google = await collect(createGoogleAdapter({}, name, "gemini-3-pro-preview"), googleBody(name));
    const googleCalls = google.filter((e) => e.kind === "tool_call") as Array<{ passthrough?: boolean }>;
    assert.equal(googleCalls.length, 1);
    assert.equal(googleCalls[0].passthrough, undefined);
    assert.equal(replayedMetas(google).length, 0);
});

test("#9876 mixed turn: real call replays verbatim while proxy call stays server-side", async () => {
    const realLine = JSON.stringify({ type: "tool-call", toolCallId: "c1", toolName: "bash", input: { cmd: "ls" } });
    const proxyLine = JSON.stringify({ type: "tool-call", toolCallId: "c2", toolName: "acp_read_original_image", input: { ref: "m1" } });
    const events = await collect(
        createCommandcodeAdapter({ model: "m", messages: [], stream: true }),
        [realLine, proxyLine, JSON.stringify({ type: "finish", finishReason: "tool_calls" })].join("\n"),
    );
    const calls = events.filter((e) => e.kind === "tool_call") as Array<{ name: string; passthrough?: boolean; arguments: string }>;
    assert.equal(calls.length, 2);
    const real = calls.find((c) => c.name === "bash")!;
    const proxy = calls.find((c) => c.name === "acp_read_original_image")!;
    assert.equal(real.passthrough, true);
    assert.equal(real.arguments, '{"cmd":"ls"}');
    assert.equal(proxy.passthrough, undefined);
    const replayed = events
        .filter((e): e is Extract<ParsedStreamEvent, { kind: "meta" }> => e.kind === "meta")
        .map((m) => m.chunk.toString("utf8"))
        .filter((s) => s.includes("tool-call"));
    assert.deepEqual(replayed, [realLine + "\n"]);
});
