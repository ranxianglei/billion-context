// Unified wire-contract gate (#1304 item 3). Consolidates:
//   - tests/kernel-pin-wire-schema.test.ts (#1302, kernel-export layer)
//   - tests/issue1299-anthropic-top-level.test.ts (#1301, bili served-surface layer)
// into one module with four layers:
//   A. kernel exports — every tool constant the pinned acp-kernel ships, per wire
//   B. bili surfaces — everything bili itself builds/serves (BILI_* tools, synthesized
//      variants, retrieveToolsFor)
//   C. plugin manifest — what handlePluginManifest advertises (default + opt-in configs)
//   D. live forward matrix — scripted client request -> proxy -> validation-parity fake
//      upstream, one lane per protocol (item 1 + item 4 phase (a)): the forwarded body
//      must be ACCEPTED by the fake (it enforces the real upstream's strictest known
//      validation) and must carry exactly the tools bili intends to serve.
//
// Rule provenance lives in WIRE_RULES (tests/wire-contract-fakes.ts). Institutional
// rule (AGENTS.md "Wire-constraint ledger"): every new upstream rejection or documented
// constraint becomes a permanent entry there + a validator clause in THIS module,
// inside the fixing PR. The ledger only grows.

import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { emitStreamError } from "../src/stream-error.ts";
import { contentRejectionEnvelope, validateResponsesContentIndex } from "./wire-contract-fakes.ts";

process.env.NODE_ENV = "test";

import * as K from "acp-kernel";
import { defaultConfig } from "acp-kernel";
import { startServer } from "../src/server.ts";
import { type ProxyOptions } from "../src/config.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { handlePluginManifest } from "../src/plugin.ts";
import {
    BILI_ACP_TOOLS_ANTHROPIC,
    BILI_ACP_TOOLS_OPENAI,
    BILI_ACP_TOOLS_RESPONSES,
    BILI_ACP_TOOLS_GOOGLE,
    BILI_ACP_READONLY_TOOLS_RESPONSES,
    BILI_SEARCH_CONTEXT_TOOL,
    BILI_SEARCH_CONTEXT_TOOL_OPENAI,
    BILI_SEARCH_CONTEXT_TOOL_RESPONSES,
    BILI_SEARCH_CONTEXT_TOOL_GOOGLE,
    BILI_DECOMPRESS_TOOL,
    BILI_DECOMPRESS_TOOL_OPENAI,
    BILI_DECOMPRESS_TOOL_RESPONSES,
    BILI_DECOMPRESS_TOOL_GOOGLE,
    ABSORB_TOOL_RESPONSES,
    READ_ORIGINAL_IMAGE_TOOL_NAME,
    RULE_TOOL,
    RULE_TOOL_OPENAI,
    RULE_TOOL_RESPONSES,
    RULE_TOOL_GOOGLE,
    retrieveToolsFor,
} from "../src/compress-tool.ts";
import { verifySdkHmac, WIRE_RULES, WIRE_HEADER_RULES, VALIDATORS, startFakeUpstream, validateResponsesWsCreate, validateCodexResponsesWsCreate, validateGoSessionHeaders, validateVertexAnthropicBody, vertexAnthropicPathInfo, vertexErrorEnvelope, type Wire } from "./wire-contract-fakes.ts";

type ToolShape = Record<string, unknown>;

test("WC-026 Responses content-part indices are explicit, including legacy error completions", () => {
    for (const type of ["response.content_part.added", "response.output_text.delta", "response.output_text.done", "response.content_part.done"]) {
        for (const content_index of [0, 2]) assert.deepEqual(validateResponsesContentIndex({ type, content_index }), []);
        for (const content_index of [undefined, null, "0", -1, 0.5]) assert.match(validateResponsesContentIndex({ type, content_index })[0], /WC-026/);
    }
    assert.deepEqual(validateResponsesContentIndex({ type: "response.output_item.done" }), []);
    const frames: Record<string, unknown>[] = [];
    const res = {
        write(chunk: string) {
            for (const line of chunk.split("\n")) if (line.startsWith("data: ")) frames.push(JSON.parse(line.slice(6)));
            return true;
        },
        end() { return this; },
    } as unknown as http.ServerResponse;
    emitStreamError(res, "responses", "fixture failure", undefined, "completion");
    assert.equal(frames.length, 7);
    assert.deepEqual(frames.flatMap(validateResponsesContentIndex), []);
});

test("WC-013: WebSocket transport envelopes omit HTTP-only fields", () => {
    assert.deepEqual(validateResponsesWsCreate({ type: "response.create", input: [] }), []);
    for (const key of ["stream", "background", "stream_options"]) assert.match(validateResponsesWsCreate({ type: "response.create", [key]: true })[0], /WC-013/);
});

test("WC-012 validates compaction IDs without changing function-call ID rules", () => {
    assert.deepEqual(VALIDATORS.responses({ input: [{ type: "compaction", id: "cmp_real", encrypted_content: "opaque" }] }), []);
    assert.deepEqual(VALIDATORS.responses({ input: [{ type: "function_call", id: "fc_real" }] }), []);
    assert.match(VALIDATORS.responses({ input: [{ type: "compaction", id: "fc_bili_local" }] })[0], /WC-012/);
});

test("WC-015 validates message-item IDs without constraining provider namespaces", () => {
    assert.deepEqual(VALIDATORS.responses({ input: [{ type: "message", role: "assistant", id: "msg_real", content: "x" }] }), []);
    assert.deepEqual(VALIDATORS.responses({ input: [{ type: "message", role: "assistant", id: "msg-proxy-1750000000000-0", content: "x" }] }), []);
    assert.deepEqual(VALIDATORS.responses({ input: [{ type: "message", role: "user", content: "no id" }] }), []);
    assert.deepEqual(VALIDATORS.responses({ input: [{ type: "reasoning", id: "rs_1" }] }), []);
    assert.deepEqual(VALIDATORS.responses({ input: [{ type: "function_call", id: "fc_1", call_id: "c1", name: "f", arguments: "{}" }] }), []);
    assert.match(VALIDATORS.responses({ input: [{ type: "message", role: "assistant", id: "marker-1791393957942-2", content: "x" }] })[0], /WC-015/);
});

test("WC-022 tool_addition/tool_removal blocks are only valid inside role:system messages", () => {
    const addition = { type: "tool_addition", tool: { type: "tool_definition", definition: { name: "t", input_schema: { type: "object", properties: {} } } } };
    assert.deepEqual(VALIDATORS.anthropic({
        messages: [
            { role: "user", content: [{ type: "text", text: "u" }] },
            { role: "system", content: [{ type: "text", text: "tools changed" }, addition] },
        ],
    }), []);
    // The master-b156c02f shape: the system message re-emitted as user.
    assert.match(VALIDATORS.anthropic({
        messages: [{ role: "user", content: [{ type: "text", text: "tools changed" }, addition] }],
    })[0], /WC-022/);
    assert.match(VALIDATORS.anthropic({
        messages: [{ role: "user", content: [{ type: "tool_removal", tool_name: "t" }] }],
    })[0], /WC-022/);
});

test("WC-023 mid-conversation system messages satisfy the two-sided positional contract", () => {
    const sysDelta = { role: "system", content: [{ type: "text", text: "delta" }] };
    // Legal: follows a user, precedes an assistant.
    assert.deepEqual(VALIDATORS.anthropic({
        messages: [
            { role: "user", content: [{ type: "text", text: "u" }] },
            sysDelta,
            { role: "assistant", content: [{ type: "text", text: "a" }] },
        ],
    }), []);
    // Legal: follows an assistant ending in a SERVER tool result — the real
    // wire shape is the <name>_tool_result family riding inside the assistant
    // message (plain tool_result is user-role only).
    assert.deepEqual(VALIDATORS.anthropic({
        messages: [
            { role: "assistant", content: [{ type: "text", text: "call" }, { type: "web_search_tool_result", tool_use_id: "s1", content: [{ type: "text", text: "hits" }] }] },
            sysDelta,
            { role: "assistant", content: [{ type: "text", text: "found" }] },
        ],
    }), []);
    // Legal: trailing run at array end after a user turn (the pi/dsh tail shape).
    assert.deepEqual(VALIDATORS.anthropic({
        messages: [
            { role: "user", content: [{ type: "text", text: "u" }] },
            sysDelta,
            { role: "system", content: [{ type: "text", text: "tail" }] },
        ],
    }), []);
    // Legal: directive-only form anywhere (empty content + output_config).
    assert.deepEqual(VALIDATORS.anthropic({
        messages: [
            { role: "assistant", content: [{ type: "text", text: "done" }] },
            { role: "system", content: [], output_config: { effort: "high" } },
        ],
    }), []);
    // Illegal (follow side): #5432 case-1 — system directly behind a plain assistant.
    assert.match(VALIDATORS.anthropic({
        messages: [
            { role: "assistant", content: [{ type: "text", text: "reply" }] },
            sysDelta,
            { role: "assistant", content: [{ type: "text", text: "next" }] },
        ],
    })[0], /WC-023.*follow/);
    // Illegal (precede side): #4457 half — run's first non-system follower is a user.
    assert.match(VALIDATORS.anthropic({
        messages: [
            { role: "user", content: [{ type: "text", text: "u" }] },
            sysDelta,
            { role: "user", content: [{ type: "text", text: "v" }] },
        ],
    })[0], /WC-023.*precede/);
});

test("WC-024 thinking blocks must carry a signature (#5998)", () => {
    // Legal: signed thinking replayed verbatim.
    assert.deepEqual(VALIDATORS.anthropic({
        messages: [
            { role: "assistant", content: [{ type: "thinking", thinking: "t", signature: "sig_A" }, { type: "text", text: "a" }] },
        ],
    }), []);
    // Illegal: unsigned thinking — the DSH transcript shape (reasoning stored as {type, text}).
    assert.match(VALIDATORS.anthropic({
        messages: [
            { role: "assistant", content: [{ type: "thinking", thinking: "t" }, { type: "tool_use", id: "tu1", name: "n", input: {} }] },
        ],
    })[0], /WC-024/);
    // Illegal: an empty-string signature counts as missing.
    assert.match(VALIDATORS.anthropic({
        messages: [{ role: "assistant", content: [{ type: "thinking", thinking: "t", signature: "" }] }],
    })[0], /WC-024/);
});

test("WC-025 TTS-shaped requests must not carry a leading system message (#6636)", () => {
    // Illegal: the #6636 shape — audio output + a leading system message is
    // what bili injected (ACP tags prompt) and what the TTS upstream 400s.
    assert.match(VALIDATORS["openai-chat"]({
        model: "mimo-v2.5-tts",
        messages: [
            { role: "system", content: "ACP TAGS\n\nAddressable messages…" },
            { role: "user", content: "read this aloud" },
            { role: "assistant", content: "the text to speak." },
        ],
        audio: { format: "mp3", voice: "mimo_default" },
        stream: false,
    })[0], /WC-025/);
    // Legal: the same TTS call without the leading system (the issue's
    // control experiment — returns 200).
    assert.deepEqual(VALIDATORS["openai-chat"]({
        model: "mimo-v2.5-tts",
        messages: [
            { role: "user", content: "read this aloud" },
            { role: "assistant", content: "the text to speak." },
        ],
        audio: { format: "mp3", voice: "mimo_default" },
        stream: false,
    }), []);
    // Legal: a leading system message with no audio object is a plain chat
    // turn, not a TTS request — the rule keys on the audio shape.
    assert.deepEqual(VALIDATORS["openai-chat"]({
        model: "fake-a",
        messages: [
            { role: "system", content: "ACP TAGS\n\nAddressable messages…" },
            { role: "user", content: "hello" },
        ],
        stream: false,
    }), []);
    // Legal: an empty audio object carries no media request.
    assert.deepEqual(VALIDATORS["openai-chat"]({
        model: "mimo-v2.5-tts",
        messages: [
            { role: "system", content: "ACP TAGS" },
            { role: "user", content: "hello" },
        ],
        audio: {},
        stream: false,
    }), []);
    // Legal: a tool-carrying audio request is a main turn, not a TTS call —
    // its model has an action surface and accepts a leading system message,
    // so bili's ACP decoration there is legal (no-tools veto, mirrors
    // isAudioOutputCall).
    assert.deepEqual(VALIDATORS["openai-chat"]({
        model: "voice-chat",
        messages: [
            { role: "system", content: "ACP TAGS" },
            { role: "user", content: "hello" },
        ],
        audio: { format: "wav", voice: "alloy" },
        tools: [{ type: "function", function: { name: "bash", parameters: { type: "object", properties: {} } } }],
        stream: false,
    }), []);
});

test("WC-016 validates global-scope breakpoint ordering (render order: tools → system → messages)", () => {
    // #2648 shape: unmarked tools render ahead of a global system block.
    assert.match(VALIDATORS.anthropic({
        tools: [{ name: "t", input_schema: { type: "object", properties: {} } }],
        system: [{ type: "text", text: "s", cache_control: { type: "ephemeral", scope: "global" } }],
    })[0], /WC-016/);
    // A narrower-scope breakpoint in messages poisons a later global breakpoint.
    assert.match(VALIDATORS.anthropic({
        system: [{ type: "text", text: "s", cache_control: { type: "ephemeral", scope: "global" } }],
        messages: [
            { role: "user", content: [{ type: "text", text: "u", cache_control: { type: "ephemeral" } }] },
            { role: "assistant", content: [{ type: "text", text: "a", cache_control: { type: "ephemeral", scope: "global" } }] },
        ],
    })[0], /WC-016/);
    // Legal: everything globally scoped until the first narrowing (global → ephemeral tail).
    assert.deepEqual(VALIDATORS.anthropic({
        tools: [{ name: "t", input_schema: { type: "object", properties: {} }, cache_control: { type: "ephemeral", scope: "global" } }],
        system: [{ type: "text", text: "s", cache_control: { type: "ephemeral", scope: "global" } }],
        messages: [{ role: "user", content: [{ type: "text", text: "u", cache_control: { type: "ephemeral" } }] }],
    }), []);
    // Legal: ordinary ephemeral marks without any global scope, in any order.
    assert.deepEqual(VALIDATORS.anthropic({
        system: [{ type: "text", text: "s", cache_control: { type: "ephemeral" } }],
        tools: [{ name: "t", input_schema: { type: "object", properties: {} } }],
        messages: [{ role: "user", content: [{ type: "text", text: "u", cache_control: { type: "ephemeral" } }] }],
    }), []);
});

test("WC-018 validates user-side part order on the Google wire (plain text before functionResponse)", () => {
    // #3159 shape: plain text AFTER a functionResponse part → Vertex 400.
    assert.match(VALIDATORS.google({
        contents: [{ role: "user", parts: [{ functionResponse: { name: "add", response: { result: 66 } } }, { text: "nudge" }] }],
    })[0], /WC-018/);
    // Legal: text leads, functionResponse trails (the A/B-accepted order).
    assert.deepEqual(VALIDATORS.google({
        contents: [{ role: "user", parts: [{ text: "nudge" }, { functionResponse: { name: "add", response: { result: 66 } } }] }],
    }), []);
    // Signed plain text is excluded from the movable set (signature-bound) — the
    // validator mirrors the kernel's normalizeGoogleUserPartOrder predicate.
    assert.deepEqual(VALIDATORS.google({
        contents: [{ role: "user", parts: [{ functionResponse: { name: "add", response: {} } }, { text: "signed", thoughtSignature: "sig" }] }],
    }), []);
});

function syntheticBody(wire: Wire, tool: unknown): Record<string, unknown> {
    if (wire === "google") return { tools: [{ functionDeclarations: [tool] }] };
    return { tools: [tool] };
}

function toolNameOf(wire: Wire, t: ToolShape): string | undefined {
    if (wire === "openai-chat") {
        const fn = t.function;
        return fn && typeof fn === "object" ? (fn as ToolShape).name as string | undefined : undefined;
    }
    return typeof t.name === "string" ? t.name : undefined;
}

// #4252, structural since 2026-10-26: exactly one advertised form —
// content as ONE plain string. Legacy flat-form fields
// (startId/endId/startRef/endRef/summary/topic) and array content remain
// functional in parseCompressInput but are deliberately not advertised.
const COMPRESS_FORM_PROPS = ["content"];

function assertCompressFormsKept(tool: ToolShape | undefined, source: string): void {
    assert.ok(tool, `${source}: compress tool present`);
    const schema = tool.input_schema as ToolShape | undefined;
    const props = schema?.properties as ToolShape | undefined;
    assert.ok(props, `${source}:compress: properties kept`);
    for (const p of COMPRESS_FORM_PROPS) {
        assert.ok(p in props, `${source}:compress: advertised form property "${p}" kept`);
    }
}

// ---------------------------------------------------------------------------
// Ledger self-check: every rule must have a live enforcement clause.
// ---------------------------------------------------------------------------

test("wire-contract ledger: every rule has a live enforcement clause", () => {
    const probes: Record<Wire, unknown[]> = {
        anthropic: [
            { tools: [{ name: "t", input_schema: { type: "object", properties: {}, anyOf: [] } }] },
            { tools: [{ name: "t", input_schema: { properties: {} } }] },
            { tools: [{ name: "bad name!", input_schema: { type: "object", properties: {} } }] },
            { model: "m", max_tokens: 1, messages: [], prompt_cache_key: "sess" },
            {
                system: [{ type: "text", text: "s", cache_control: { type: "ephemeral" } }],
                tools: [{ name: "t", input_schema: { type: "object", properties: {} }, cache_control: { type: "ephemeral" } }],
                messages: [1, 2, 3].map((i) => ({ role: "user", content: [{ type: "text", text: `x${i}`, cache_control: { type: "ephemeral" } }] })),
            },
            // WC-016: the #2648 shape — unmarked tools render ahead of a global system block.
            {
                tools: [{ name: "t", input_schema: { type: "object", properties: {} } }],
                system: [{ type: "text", text: "s", cache_control: { type: "ephemeral", scope: "global" } }],
            },
            // WC-022: a pi mid-conversation system message re-emitted as user.
            { messages: [{ role: "user", content: [{ type: "tool_removal", tool_name: "t" }] }] },
            // WC-023: #5432 case-1 shape — sidecar system directly behind an assistant.
            { messages: [
                { role: "assistant", content: [{ type: "text", text: "a" }] },
                { role: "system", content: [{ type: "text", text: "s" }] },
            ] },
            // WC-024: the DSH transcript shape (#5998) — assistant thinking without a signature.
            { messages: [{ role: "assistant", content: [{ type: "thinking", thinking: "t" }] }] },
        ],
        "openai-chat": [
            { model: "gemini-synthetic", tools: [{ type: "function", function: { name: "compress", parameters: { type: "object", properties: { content: { type: ["array", "string"] } } } } }] },
            { tools: [{ type: "function", function: { name: "x".repeat(65), parameters: { type: "object", properties: {} } } }] },
            { tools: [{ type: "function", function: { name: "ok", parameters: { anyOf: [] } } }] },
            // WC-025: the #6636 shape — TTS audio object + a leading system message.
            { model: "mimo-v2.5-tts", messages: [{ role: "system", content: "ACP TAGS" }, { role: "user", content: "hi" }], audio: { format: "mp3", voice: "mimo_default" } },
        ],
        responses: [
            { input: [{ type: "function_call_output", call_id: "", output: "completion" }] },
            { type: "response.create", input: [], stream: true },
            { input: [{ type: "message", role: "assistant", id: "marker-1791393957942-2", content: "marker" }] },
            { input: [{ type: "compaction", id: "fc_bili_local", encrypted_content: "bili:acp:summary" }] },
            { tools: [{ type: "function", name: "bad name", parameters: { type: "object", properties: {} } }] },
            { tools: [{ type: "function", name: "ok", parameters: { type: "array" } }] },
            { tools: [{ type: "function", name: "ok", parameters: { type: "object", properties: {}, anyOf: [] } }] },
            { tools: [], input: [{ type: "function_call", id: "fc-1", call_id: "c1", name: "f", arguments: "{}" }] },
            { input: [{ type: "configuration_update", reasoning: { effort: "medium" } }, { type: "configuration_update", reasoning: { effort: "high" } }] },
            { model: "m", input: [], reasoning: { effort: "high", summary: "auto" } },
            { input: [{ role: "user", content: "u" }, { role: "system", content: "s" }] },
        ],
        google: [
            { tools: [{ functionDeclarations: [{ name: "bad-name", parameters: { type: "object", properties: {} } }] }] },
            { tools: [{ functionDeclarations: [{ name: "ok", parameters: { anyOf: [] } }] }] },
            // WC-018: the #3159 shape — plain text after a functionResponse part.
            { contents: [{ role: "user", parts: [{ functionResponse: { name: "add", response: {} } }, { text: "nudge" }] }] },
        ],
    };
    for (const rule of WIRE_RULES) {
        if (rule.lane) continue; // lane-scoped rules are gated by their own lane's fake — see the lane probe gate below
        const enforced = probes[rule.wire].some((body) =>
            VALIDATORS[rule.wire](body).some((v) => v.startsWith(rule.id)),
        );
        assert.ok(enforced, `rule ${rule.id} (${rule.summary}) has no live enforcement clause in the fakes`);
    }
});

test("wire-contract ledger: every lane-scoped rule has a live enforcement clause", () => {
    // Lane-scoped constraints hold on ONE client's lane only — the shared wire validator
    // cannot enforce them (WC-013 forbids exactly what WC-017 requires, same frame shape).
    const laneProbes: Array<{ ruleId: string; validate: (body: unknown) => string[]; body: unknown }> = [
        {
            ruleId: "WC-027", body: null,
            validate: () => {
                const rejection = contentRejectionEnvelope();
                const error = JSON.parse(rejection.body).error;
                return rejection.status === 400 && error.code === "content-blocked" && error.type === "agent_router_content_blocked"
                    ? ["WC-027 explicit content rejection envelope"] : [];
            },
        },
        { ruleId: "WC-026", validate: validateResponsesContentIndex, body: { type: "response.output_text.delta", output_index: 0, delta: "x" } },
        { ruleId: "WC-017", validate: validateCodexResponsesWsCreate, body: { type: "response.create", input: [] } },
        // WC-019/020/021 are the Vertex Anthropic lane (lane: "vertex-anthropic") — the wire rules that
        // hold only on that lane, so the shared anthropic validator must not carry them. WC-019 is
        // body-level; WC-020 is path-level (its clause is the parser returning null, which the fake
        // turns into the 404 Vertex itself answers); WC-021 is envelope-level (the clause is the error
        // envelope the fake actually returns). End-to-end assertions live in
        // tests/vertex-fake-upstream.test.ts, including that the fake accepts the captured client bytes.
        { ruleId: "WC-019", validate: validateVertexAnthropicBody, body: { max_tokens: 1 } },
        {
            ruleId: "WC-020",
            validate: (body: unknown) => (vertexAnthropicPathInfo(String(body)) ? [] : ["WC-020 not a Vertex Anthropic publisher path"]),
            body: "/v1/messages",
        },
        {
            ruleId: "WC-021",
            validate: (streaming: unknown) =>
                Array.isArray(JSON.parse(vertexErrorEnvelope(streaming === true, "x").body)) ? ["WC-021 stream errors are array-wrapped"] : [],
            body: true,
        },
    ];
    for (const { ruleId, validate, body } of laneProbes) {
        assert.ok(validate(body).some(v => v.startsWith(ruleId)), `lane-scoped rule ${ruleId} has no live enforcement clause in its lane fake`);
    }
    for (const rule of WIRE_RULES) if (rule.lane) assert.ok(laneProbes.some(p => p.ruleId === rule.id), `lane-scoped rule ${rule.id} is missing from the lane probe table`);
});

test("wire-contract ledger: every header rule has a live enforcement clause", () => {
    const apig = verifySdkHmac({ method: "POST", url: "https://api.example.com/v1/chat/completions", headers: {}, body: Buffer.alloc(0), sk: "fixture-key" });
    const violations = [...validateGoSessionHeaders({}), ...(apig.reason ? [apig.reason] : [])];
    for (const rule of WIRE_HEADER_RULES) {
        const enforced = violations.some((v) => v.startsWith(rule.id));
        assert.ok(enforced, `header rule ${rule.id} (${rule.summary}) has no live enforcement clause in the fakes`);
    }
});

// ---------------------------------------------------------------------------
// Layer A: kernel exports (supersedes tests/kernel-pin-wire-schema.test.ts #1302)
// ---------------------------------------------------------------------------

const KERNEL_ARRAYS: Array<[string, Wire]> = [
    ["ACP_TOOLS_ANTHROPIC", "anthropic"],
    ["ACP_TOOLS_OPENAI", "openai-chat"],
    ["ACP_TOOLS_RESPONSES", "responses"],
    ["ACP_READONLY_TOOLS_RESPONSES", "responses"],
    ["ACP_TOOLS_GOOGLE", "google"],
];

const KERNEL_INDIVIDUALS: Array<[string, Wire]> = [
    ["COMPRESS_TOOL", "anthropic"], ["COMPRESS_TOOL_OPENAI", "openai-chat"], ["COMPRESS_TOOL_RESPONSES", "responses"], ["COMPRESS_TOOL_GOOGLE", "google"],
    ["DECOMPRESS_TOOL", "anthropic"], ["DECOMPRESS_TOOL_OPENAI", "openai-chat"], ["DECOMPRESS_TOOL_RESPONSES", "responses"], ["DECOMPRESS_TOOL_GOOGLE", "google"],
    ["SEARCH_CONTEXT_TOOL", "anthropic"], ["SEARCH_CONTEXT_TOOL_OPENAI", "openai-chat"], ["SEARCH_CONTEXT_TOOL_RESPONSES", "responses"], ["SEARCH_CONTEXT_TOOL_GOOGLE", "google"],
    ["ACP_STATUS_TOOL", "anthropic"], ["ACP_STATUS_TOOL_OPENAI", "openai-chat"], ["ACP_STATUS_TOOL_RESPONSES", "responses"], ["ACP_STATUS_TOOL_GOOGLE", "google"],
    ["ACP_CACHE_TOOL", "anthropic"], ["ACP_CACHE_TOOL_OPENAI", "openai-chat"], ["ACP_CACHE_TOOL_RESPONSES", "responses"],
    // opt-in tools the kernel ships individually (host-registered)
    ["ABSORB_TOOL", "anthropic"], ["ABSORB_TOOL_OPENAI", "openai-chat"], ["ABSORB_TOOL_GOOGLE", "google"],
    ["RETRIEVE_TOOL", "anthropic"], ["RETRIEVE_TOOL_OPENAI", "openai-chat"], ["RETRIEVE_TOOL_RESPONSES", "responses"],
];

test("wire-contract A: every kernel-exported tool passes its wire validator", () => {
    const failures: string[] = [];
    for (const [constName, wire] of KERNEL_ARRAYS) {
        const arr = (K as Record<string, unknown>)[constName];
        assert.ok(Array.isArray(arr), `${constName}: expected array`);
        for (const t of arr as ToolShape[]) {
            failures.push(...VALIDATORS[wire](syntheticBody(wire, t)).map((s) => `${constName}[${t.name ?? "?"}]: ${s}`));
        }
    }
    for (const [constName, wire] of KERNEL_INDIVIDUALS) {
        const t = (K as Record<string, unknown>)[constName] as ToolShape;
        assert.ok(t && typeof t === "object", `${constName}: expected tool object`);
        failures.push(...VALIDATORS[wire](syntheticBody(wire, t)).map((s) => `${constName}: ${s}`));
    }
    assert.equal(failures.length, 0, `pinned kernel serves wire-illegal tool schemas:\n${failures.join("\n")}\nDo NOT pin this kernel version — fix the kernel first.`);
});

// ---------------------------------------------------------------------------
// Layer B: bili surfaces (supersedes tests/issue1299-anthropic-top-level.test.ts #1301)
// ---------------------------------------------------------------------------

const BILI_ARRAYS: Array<[string, Wire]> = [
    ["BILI_ACP_TOOLS_ANTHROPIC", "anthropic"],
    ["BILI_ACP_TOOLS_OPENAI", "openai-chat"],
    ["BILI_ACP_TOOLS_RESPONSES", "responses"],
    ["BILI_ACP_TOOLS_GOOGLE", "google"],
    ["BILI_ACP_READONLY_TOOLS_RESPONSES", "responses"],
];

const BILI_INDIVIDUALS: Array<[string, Wire]> = [
    ["BILI_SEARCH_CONTEXT_TOOL", "anthropic"], ["BILI_SEARCH_CONTEXT_TOOL_OPENAI", "openai-chat"], ["BILI_SEARCH_CONTEXT_TOOL_RESPONSES", "responses"], ["BILI_SEARCH_CONTEXT_TOOL_GOOGLE", "google"],
    ["BILI_DECOMPRESS_TOOL", "anthropic"], ["BILI_DECOMPRESS_TOOL_OPENAI", "openai-chat"], ["BILI_DECOMPRESS_TOOL_RESPONSES", "responses"], ["BILI_DECOMPRESS_TOOL_GOOGLE", "google"],
    ["ABSORB_TOOL_RESPONSES", "responses"],
    ["RULE_TOOL", "anthropic"], ["RULE_TOOL_OPENAI", "openai-chat"], ["RULE_TOOL_RESPONSES", "responses"], ["RULE_TOOL_GOOGLE", "google"],
];

const BILI_CONSTANTS: Record<string, unknown> = {
    BILI_ACP_TOOLS_ANTHROPIC, BILI_ACP_TOOLS_OPENAI, BILI_ACP_TOOLS_RESPONSES, BILI_ACP_TOOLS_GOOGLE, BILI_ACP_READONLY_TOOLS_RESPONSES,
    BILI_SEARCH_CONTEXT_TOOL, BILI_SEARCH_CONTEXT_TOOL_OPENAI, BILI_SEARCH_CONTEXT_TOOL_RESPONSES, BILI_SEARCH_CONTEXT_TOOL_GOOGLE,
    BILI_DECOMPRESS_TOOL, BILI_DECOMPRESS_TOOL_OPENAI, BILI_DECOMPRESS_TOOL_RESPONSES, BILI_DECOMPRESS_TOOL_GOOGLE,
    ABSORB_TOOL_RESPONSES, RULE_TOOL, RULE_TOOL_OPENAI, RULE_TOOL_RESPONSES, RULE_TOOL_GOOGLE,
    RETRIEVE_TOOLS: retrieveToolsFor("acp_retrieve"),
};

test("wire-contract B: every bili-built tool surface passes its wire validator", () => {
    const failures: string[] = [];
    for (const [constName, wire] of BILI_ARRAYS) {
        const arr = BILI_CONSTANTS[constName] as ToolShape[];
        for (const t of arr) {
            failures.push(...VALIDATORS[wire](syntheticBody(wire, t)).map((s) => `${constName}[${toolNameOf(wire, t) ?? "?"}]: ${s}`));
        }
    }
    for (const [constName, wire] of BILI_INDIVIDUALS) {
        const t = BILI_CONSTANTS[constName] as ToolShape;
        failures.push(...VALIDATORS[wire](syntheticBody(wire, t)).map((s) => `${constName}: ${s}`));
    }
    // retrieveToolsFor keys are {anthropic, openai, responses, google} — map onto this module's Wire names.
    const r = BILI_CONSTANTS.RETRIEVE_TOOLS as { anthropic: ToolShape; openai: ToolShape; responses: ToolShape; google: ToolShape };
    const retrieve: [Wire, ToolShape][] = [["anthropic", r.anthropic], ["openai-chat", r.openai], ["responses", r.responses], ["google", r.google]];
    for (const [wire, t] of retrieve) {
        failures.push(...VALIDATORS[wire](syntheticBody(wire, t)).map((s) => `retrieveToolsFor(acp_retrieve).${wire}: ${s}`));
    }
    assert.equal(failures.length, 0, `bili serves wire-illegal tool schemas:\n${failures.join("\n")}`);
});

test("wire-contract B: compress keeps every advertised call-form property", () => {
    const compress = BILI_ACP_TOOLS_ANTHROPIC.find((t) => t.name === "compress") as ToolShape;
    assertCompressFormsKept(compress, "served");
});

// ---------------------------------------------------------------------------
// Layer C: plugin manifest (the MCP bridge's verbatim schema source)
// ---------------------------------------------------------------------------

interface ManifestDoc {
    ok: boolean;
    protocolVersion: number;
    version: string;
    toolNames: string[];
    tools: { anthropic: ToolShape[]; openai: ToolShape[]; responses: ToolShape[] };
}

function captureManifest(config: Parameters<typeof handlePluginManifest>[1]): ManifestDoc {
    let raw: unknown;
    const res = {
        writeHead(): void { /* noop */ },
        end(b: unknown): void { raw = b; },
    } as unknown as http.ServerResponse;
    handlePluginManifest(res, config);
    return JSON.parse(String(raw)) as ManifestDoc;
}

function assertManifestLegal(m: ManifestDoc, label: string): void {
    assert.equal(m.ok, true, `${label}: manifest ok`);
    const failures: string[] = [];
    for (const t of m.tools.anthropic) failures.push(...VALIDATORS.anthropic(syntheticBody("anthropic", t)).map((s) => `manifest[${label}].anthropic[${t.name ?? "?"}]: ${s}`));
    for (const t of m.tools.openai) failures.push(...VALIDATORS["openai-chat"](syntheticBody("openai-chat", t)).map((s) => `manifest[${label}].openai[${toolNameOf("openai-chat", t) ?? "?"}]: ${s}`));
    for (const t of m.tools.responses) failures.push(...VALIDATORS.responses(syntheticBody("responses", t)).map((s) => `manifest[${label}].responses[${t.name ?? "?"}]: ${s}`));
    assert.equal(failures.length, 0, failures.join("\n"));
}

test("wire-contract C: default manifest serves only legal base tools", () => {
    const m = captureManifest(defaultConfig(100_000));
    assertManifestLegal(m, "default");
    const anthNames = new Set(m.tools.anthropic.map((t) => t.name));
    for (const n of BILI_ACP_TOOLS_ANTHROPIC.map((t) => t.name)) assert.ok(anthNames.has(n), `default manifest: base tool ${n} present`);
    for (const optIn of ["absorb", "acp_retrieve"]) assert.ok(!anthNames.has(optIn), `default manifest: ${optIn} absent when disabled (#1192)`);
    assert.ok(!anthNames.has("acp_rule"), "default manifest: acp_rule absent — opt-in like absorb (#1192 discipline)");
    const offM = captureManifest({ ...defaultConfig(100_000), rules: { enabled: false } });
    assert.ok(!new Set(offM.tools.anthropic.map((t) => t.name)).has("acp_rule"), "disabled manifest: acp_rule absent (#1192)");
    assertCompressFormsKept(m.tools.anthropic.find((t) => t.name === "compress") as ToolShape, "manifest-default");
});

test("wire-contract C: opt-in manifest advertises absorb/acp_rule/acp_retrieve legally", () => {
    const config = { ...defaultConfig(100_000), absorb: { ...K.DEFAULT_ABSORB_CONFIG, enabled: true }, rules: { enabled: true }, ccr: { ...K.DEFAULT_CCR_CONFIG, enabled: true } };
    const m = captureManifest(config);
    assertManifestLegal(m, "optin");
    const anthNames = new Set(m.tools.anthropic.map((t) => t.name));
    const openAiNames = new Set(m.tools.openai.map((t) => toolNameOf("openai-chat", t)));
    const respNames = new Set(m.tools.responses.map((t) => t.name));
    for (const n of ["absorb", "acp_rule", "acp_retrieve"]) {
        assert.ok(anthNames.has(n), `optin manifest: anthropic advertises ${n}`);
        assert.ok(openAiNames.has(n), `optin manifest: openai advertises ${n}`);
    }
    for (const n of ["absorb", "acp_rule"]) assert.ok(respNames.has(n), `optin manifest: responses advertises ${n}`);
    assert.ok(!respNames.has("acp_retrieve"), "optin manifest: responses does NOT advertise acp_retrieve (#1271)");
    assertCompressFormsKept(m.tools.anthropic.find((t) => t.name === "compress") as ToolShape, "manifest-optin");
});

// ---------------------------------------------------------------------------
// Layer D: live forward matrix — 4 protocols x proxy mode (items 1 + 4a)
// ---------------------------------------------------------------------------

interface Lane {
    wire: Wire;
    /** Protocol marker for the `/bili/<protocol>/<url>` form. Unset keeps the bare
     *  `/bili/<url>` URL every pre-existing lane uses, byte for byte. */
    protocol?: string;
    /** When set, the fake enforces this lane's own contract instead of the wire's. */
    lane?: "vertex-anthropic";
    model: string;
    path: string;
    clientBody: Record<string, unknown>;
    clientToolNames: string[];
}

/** Phase 0's captured client body, replayed through the proxy here so the contract
 *  layer sees the bytes a real Claude Code-on-Vertex turn sends (45 KB, twelve
 *  client tools). The client tool names are derived from the same bytes rather
 *  than listed: the assertion is "everything the client owned survives", and a
 *  hardcoded copy would quietly stop asserting that the day the capture changes. */
const VERTEX_CAPTURED_BODY = JSON.parse(
    readFileSync(new URL("./fixtures/vertex-anthropic/turn-streaming.body.json", import.meta.url), "utf8"),
) as Record<string, unknown>;
const VERTEX_CAPTURED_TOOL_NAMES = ((VERTEX_CAPTURED_BODY.tools ?? []) as Array<{ name?: unknown }>)
    .map((t) => t.name)
    .filter((n): n is string => typeof n === "string");

const LANES: Lane[] = [
    {
        wire: "anthropic",
        model: "claude-test",
        path: "/v1/messages",
        clientBody: {
            model: "claude-test",
            max_tokens: 1024,
            stream: true,
            messages: [{ role: "user", content: "hello" }],
            tools: [{ name: "client_tool", description: "client-owned", input_schema: { type: "object", properties: {} } }],
        },
        clientToolNames: ["client_tool"],
    },
    {
        // Anthropic on Vertex: the same wire, a different endpoint contract —
        // the model lives in the publisher path, the version in the body, and
        // the stream ends at message_stop with no [DONE]. The lane-scoped fake
        // holds WC-019/WC-020/WC-021; this row is what runs them through the
        // proxy instead of against the fake directly.
        wire: "anthropic",
        protocol: "anthropic",
        lane: "vertex-anthropic",
        model: "claude-opus-5-5",
        path: "/v1/projects/aolshev-playground/locations/global/publishers/anthropic/models/claude-opus-5-5:streamRawPredict",
        clientBody: VERTEX_CAPTURED_BODY,
        clientToolNames: VERTEX_CAPTURED_TOOL_NAMES,
    },
    {
        wire: "openai-chat",
        model: "gpt-test",
        path: "/v1/chat/completions",
        clientBody: { model: "gpt-test", max_tokens: 64_000, stream: true, messages: [{ role: "user", content: "hello" }] },
        clientToolNames: [],
    },
    {
        wire: "responses",
        model: "resp-test",
        path: "/v1/responses",
        clientBody: {
            model: "resp-test",
            stream: true,
            instructions: "wire-contract smoke",
            input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] }],
        },
        clientToolNames: [],
    },
    {
        wire: "google",
        model: "gemini-test",
        path: "/v1beta/models/gemini-test:streamGenerateContent?alt=sse",
        clientBody: { contents: [{ role: "user", parts: [{ text: "hello" }] }], generationConfig: { maxOutputTokens: 4096 } },
        clientToolNames: [],
    },
];

// #1399: acp_rule is part of the default injected surface on every wire, so
// it joins the base expectation here (opt-in lanes below no longer add it).
// #3400: acp_read_original_image likewise — the egress rescale pass defaults ON,
// so proxy-injection lanes forward it on every wire (tool-rejecting lanes
// like codex degrade to size-only notes and never run these rigs).
const BASE_EXPECTED: Record<Wire, string[]> = {
    anthropic: [...BILI_ACP_TOOLS_ANTHROPIC.map((t) => t.name), READ_ORIGINAL_IMAGE_TOOL_NAME],
    "openai-chat": [...BILI_ACP_TOOLS_OPENAI.map((t) => t.function.name), READ_ORIGINAL_IMAGE_TOOL_NAME],
    responses: [...BILI_ACP_TOOLS_RESPONSES.map((t) => t.name), READ_ORIGINAL_IMAGE_TOOL_NAME],
    google: [...BILI_ACP_TOOLS_GOOGLE.map((t) => t.name), READ_ORIGINAL_IMAGE_TOOL_NAME],
};

function extractForwardedNames(wire: Wire, body: unknown): string[] {
    const b = body as ToolShape;
    if (!Array.isArray(b.tools)) return [];
    if (wire === "google") {
        const out: string[] = [];
        for (const entry of b.tools as ToolShape[]) {
            const decls = entry.functionDeclarations;
            if (!Array.isArray(decls)) continue;
            for (const d of decls) out.push(typeof (d as { name?: unknown }).name === "string" ? (d as { name: string }).name : "");
        }
        return out;
    }
    return (b.tools as ToolShape[]).map((t) => toolNameOf(wire, t)).filter((n): n is string => typeof n === "string");
}

interface Rig {
    proxyUrl: string;
    close(): Promise<void>;
}

// Opt-in features arm through bili's CompressSettings namespace (`opts.compress`),
// resolved per request by resolveCompress + applyCompressSettings — not through
// the raw kernelConfig (server.ts stamps effectiveCcr from compressCfg.ccr only).
async function startRig(fakeUrl: string, model: string, compressOverrides: Record<string, unknown>, rigOpts?: { dropFields?: string[]; protocol?: string }): Promise<Rig> {
    _setStoreForTest(new SessionStore({ enabled: false }));
    setRegistryForTest({});
    const opts: ProxyOptions = {
        port: 0,
        host: "127.0.0.1",
        upstream: fakeUrl,
        routes: { [fakeUrl]: { models: { [model]: { context: 100_000 } }, ...(rigOpts?.dropFields ? { compat: { dropFields: rigOpts.dropFields } } : {}) } },
        modelContextLimit: 100_000,
        kernelConfig: defaultConfig(100_000),
        compress: { injectTool: true, injectNudge: true, ...compressOverrides },
        promptCache: { routing: "auto" },
        log: false,
        sessionHeader: "x-acp-session",
        debug: false,
        passthrough: false,
        autoUpdate: false,
        compat: { roles: {} },
        passthroughSource: null,
        autoRestartOnUpdate: false,
        updateTag: "latest",
        streamErrorShape: "protocol",
        advisoryCheck: false,
        releaseNotesCheck: false,
        mitm: { enabled: false, domains: [] },
    };
    const proxy = await startServer(opts);
    await once(proxy, "listening");
    const port = (proxy.address() as { port: number }).port;
    return {
        // The protocol marker is additive: without it the URL is exactly the
        // bare form the four wire lanes have always used.
        proxyUrl: `http://127.0.0.1:${port}/bili/${rigOpts?.protocol ? `${rigOpts.protocol}/` : ""}${fakeUrl}`,
        close: () => new Promise<void>((resolve, reject) => proxy.close((e) => (e ? reject(e) : resolve()))),
    };
}

for (const lane of LANES) {
    test(`wire-contract D: proxied ${lane.lane ? `${lane.wire}/${lane.lane}` : lane.wire} turn is accepted by the validation-parity fake`, async () => {
        const fake = await startFakeUpstream(lane.wire, lane.lane ? { lane: lane.lane } : undefined);
        let rig: Rig | undefined;
        try {
            rig = await startRig(fake.url, lane.model, {}, lane.protocol ? { protocol: lane.protocol } : undefined);
            const res = await fetch(`${rig.proxyUrl}${lane.path}`, {
                method: "POST",
                headers: { "content-type": "application/json", "x-api-key": "test", "x-acp-session": `wc-${lane.wire}` },
                body: JSON.stringify(lane.clientBody),
            });
            assert.equal(res.status, 200, `${lane.wire}: turn completed (a fake-upstream 400 would relay here)`);
            const text = await res.text();
            assert.ok(text.includes("ok"), `${lane.wire}: reply round-tripped`);

            assert.equal(fake.requests.length, 1, `${lane.wire}: exactly one upstream request`);
            assert.equal(fake.violations.length, 0, `${lane.wire}: fake upstream rejected the forwarded body:\n${fake.violations.join("\n")}`);
            // Vertex: the body carries no model at all, so the fake's reading of
            // the forwarded path is the only evidence the proxy resolved the id
            // and passed the publisher path through intact. The path is asserted
            // by the fake's own matcher (a non-Vertex path 404s → status 404).
            if (lane.lane === "vertex-anthropic") {
                assert.equal(fake.requests[0].model, lane.model, "the forwarded Vertex path still names the model the client asked for");
            }

            const fwdNames = extractForwardedNames(lane.wire, fake.requests[0].body);
            const expected = [...BASE_EXPECTED[lane.wire], ...lane.clientToolNames].sort();
            assert.deepEqual(fwdNames.sort(), expected, `${lane.wire}: forwarded tool set is exactly bili's intended surface (+ client tools)`);
        } finally {
            if (rig) await rig.close();
            await fake.close();
        }
    });
}

test("WC-027: explicit content rejection is forwarded once without a cache-key probe", async () => {
    const lane = LANES.find((candidate) => candidate.wire === "responses")!;
    const fake = await startFakeUpstream("responses", { lane: "agentrouter-content-rejected" });
    let rig: Rig | undefined;
    try {
        rig = await startRig(fake.url, lane.model, {});
        const response = await fetch(`${rig.proxyUrl}${lane.path}`, {
            method: "POST", headers: { "content-type": "application/json", "x-acp-session": "wc-content" },
            body: JSON.stringify({ ...lane.clientBody, prompt_cache_key: "wc-content-key" }),
        });
        assert.equal(response.status, 400);
        assert.equal(await response.text(), contentRejectionEnvelope().body);
        assert.equal(fake.requests.length, 1, "no internal retry for the explicit upstream verdict");
        assert.deepEqual(fake.violations, [], "the fixture rejects content independently of wire validity");
    } finally {
        if (rig) await rig.close();
        await fake.close();
    }
});

test("wire-contract D: opt-in lane (absorb+rules+ccr) forwards the extended surface legally", async () => {
    const lane = LANES[0];
    const fake = await startFakeUpstream(lane.wire);
    let rig: Rig | undefined;
    try {
        rig = await startRig(fake.url, lane.model, { absorb: { enabled: true }, rules: true, ccr: { enabled: true } });
        const res = await fetch(`${rig.proxyUrl}${lane.path}`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-api-key": "test", "x-acp-session": "wc-anth-optin" },
            body: JSON.stringify(lane.clientBody),
        });
        assert.equal(res.status, 200, "opt-in turn completed");
        await res.text();
        assert.equal(fake.violations.length, 0, `opt-in fake violations:\n${fake.violations.join("\n")}`);
        const fwdNames = extractForwardedNames(lane.wire, fake.requests[0].body);
        const expected = [...BASE_EXPECTED[lane.wire], ...lane.clientToolNames, "acp_rule", "absorb", "acp_retrieve"].sort();
        assert.deepEqual(fwdNames.sort(), expected, "opt-in lane forwards base + acp_rule (rules:true) + absorb/acp_retrieve + client tools");
        const fwdTools = (fake.requests[0].body as ToolShape).tools;
        const compress = (Array.isArray(fwdTools) ? fwdTools : []).find((t) => (t as ToolShape).name === "compress") as ToolShape;
        assert.ok(compress, "opt-in forwarded body carries compress");
        assertCompressFormsKept(compress, "forwarded-optin");
    } finally {
        if (rig) await rig.close();
        await fake.close();
    }
});

// ---------------------------------------------------------------------------
// WC-013 gates (#1757): pi-ai-style fixed reasoning.summary vs a strict-schema
// upstream. Negative control pins the opt-in default (untouched forward ⇒ the
// fake's native 400 relays); positive control pins compat.dropFields stripping.
// ---------------------------------------------------------------------------

const PI_AI_RESPONSES_BODY = {
    model: "resp-test",
    stream: true,
    reasoning: { effort: "high", summary: "auto" },
    input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }],
};

test("WC-013 negative control: unconfigured bili forwards reasoning.summary untouched; the strict upstream's 400 relays", async () => {
    const fake = await startFakeUpstream("responses");
    let rig: Rig | undefined;
    try {
        rig = await startRig(fake.url, "resp-test", {});
        const res = await fetch(`${rig.proxyUrl}/v1/responses`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-api-key": "test", "x-acp-session": "wc-wc013-neg" },
            body: JSON.stringify(PI_AI_RESPONSES_BODY),
        });
        assert.equal(res.status, 400, "dropFields is opt-in — without config the field reaches the strict upstream and its 400 relays");
        const err = (await res.json()) as { error?: { message?: string } };
        assert.ok(err.error?.message?.includes("WC-013"), `relayed error envelope names WC-013, got: ${err.error?.message}`);
        assert.ok(fake.violations.some((v) => v.includes("WC-013")), "fake recorded a WC-013 violation");
        const fwd = fake.requests[0].body as Record<string, unknown>;
        assert.deepEqual(fwd.reasoning, { effort: "high", summary: "auto" }, "unconfigured forward carries reasoning.summary byte-for-byte");
    } finally {
        if (rig) await rig.close();
        await fake.close();
    }
});

test("WC-013 configured: compat.dropFields strips reasoning.summary before forward; sibling keys survive", async () => {
    const fake = await startFakeUpstream("responses");
    let rig: Rig | undefined;
    try {
        rig = await startRig(fake.url, "resp-test", {}, { dropFields: ["reasoning.summary"] });
        const res = await fetch(`${rig.proxyUrl}/v1/responses`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-api-key": "test", "x-acp-session": "wc-wc013-pos" },
            body: JSON.stringify(PI_AI_RESPONSES_BODY),
        });
        assert.equal(res.status, 200, "configured bili strips the field — the strict upstream accepts the turn");
        await res.text();
        assert.equal(fake.violations.length, 0, `no violations expected:\n${fake.violations.join("\n")}`);
        const fwd = fake.requests[0].body as Record<string, unknown>;
        const reasoning = fwd.reasoning as Record<string, unknown> | undefined;
        assert.equal(reasoning?.effort, "high", "sibling key reasoning.effort survives the drop");
        assert.ok(!reasoning || !("summary" in reasoning), "reasoning.summary stripped before forward");
    } finally {
        if (rig) await rig.close();
        await fake.close();
    }
});
