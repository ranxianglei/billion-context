import test from "node:test";
import assert from "node:assert/strict";
import { anthropicToCore, type AnthropicRequestBody } from "acp-kernel/wire";
import { createAnthropicAdapter } from "../src/loop/adapter-anthropic.ts";

// #4570 egress companion on the round-2 compression-loop builder: proxy-mode
// servers rebuild the Anthropic body through adapter.buildRequest after a fold,
// and coreMessages can still carry client mid-conversation content systems
// (tool_addition/tool_removal deltas). The builder must hoist them before the
// #5688 directive collapse so they keep their system role and tool deltas.

const TOOL_ADDITION = {
    type: "tool_addition",
    tool: { type: "tool_definition", definition: { name: "t", input_schema: { type: "object" } } },
};

function directive(effort: string) {
    return { role: "system", content: [], output_config: { effort } };
}

function contentSystem() {
    return { role: "system", content: [{ type: "text", text: "tools updated" }, TOOL_ADDITION] };
}

function build(messages: AnthropicRequestBody["messages"]) {
    const body = { model: "l4570-loop-model", max_tokens: 1024, system: "sys", messages };
    const adapter = createAnthropicAdapter(body as unknown as Record<string, unknown>);
    const out = adapter.buildRequest(
        anthropicToCore(body as unknown as AnthropicRequestBody).msgs,
        "sys",
        body as unknown as Record<string, unknown>,
    );
    return out.messages as Array<{ role?: unknown; content?: unknown; output_config?: unknown }>;
}

test("#4570 round-2: a content-bearing mid-system is hoisted before the directive with its tool deltas", () => {
    const out = build([
        { role: "user", content: "q1" },
        contentSystem() as never,
        directive("high") as never,
        { role: "assistant", content: [{ type: "text", text: "a1" }] } as never,
    ]);
    assert.deepEqual(out.map((m) => m.role), ["user", "system", "system", "assistant"]);
    assert.deepEqual(out[1]!.content, []);
    assert.deepEqual(out[1]!.output_config, { effort: "high" });
    assert.equal(out[2]!.role, "system");
    const content = JSON.stringify(out[2]!.content);
    assert.ok(content.includes("tools updated"), "system text kept");
    assert.ok(content.includes("tool_addition"), "tool delta stays on the system role");
});

test("#4570 + #5688 round-2: directives left adjacent by the hoist collapse to the later effort", () => {
    const out = build([
        { role: "user", content: "q1" },
        directive("max") as never,
        contentSystem() as never,
        directive("low") as never,
        { role: "assistant", content: [{ type: "text", text: "a1" }] } as never,
    ]);
    assert.deepEqual(out.map((m) => m.role), ["user", "system", "system", "assistant"]);
    const directives = out.filter((m) => m.role === "system" && Array.isArray(m.content) && m.content.length === 0);
    assert.equal(directives.length, 1, "adjacent directives collapse to one");
    assert.deepEqual(directives[0]!.output_config, { effort: "low" });
    assert.ok(JSON.stringify(out).includes("tool_addition"), "tool delta survives the collapse");
});
