/**
 * #9229 — steady wire ↔ compress fold round-2 system parity (review round 2,
 * BLOCKER 1): the fold re-request routes through the SAME flow-table system
 * row the main request rendered, so the system element is byte-identical
 * across main → fold → next turn (#6922 seam parity, by construction).
 *
 * #9376: flowSystem is ALWAYS defined at the seam — the degenerate "" (the
 * table's truth: this session has no system) renders no system at all on
 * either path, and buildRequest no longer takes a transient section string:
 * the fold round and the steady render read the SAME flowSystem value.
 *
 * Pinned per wire: CONVERTERS.X.toWire({ flowSystem }) system-carrying field
 * deep-equals pickAdapter(..., flowSystem).buildRequest([], body) —
 * the steady and round-2 emissions, same table bytes, same shaping.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

process.env.NODE_ENV = "test";

import { defaultConfig } from "acp-kernel";
import { CONVERTERS } from "../src/server/lane-converters.ts";
import { pickAdapter } from "../src/loop/index.ts";
import { createCommandcodeAdapter } from "../src/loop/adapter-commandcode.ts";
import type { AnthropicRequestBody } from "acp-kernel/wire";
import type { ProxyOptions } from "../src/config.ts";
import type { Session } from "../src/session.ts";
import type { ToWireArgs } from "../src/server/lane-runtime.ts";

const FLOW = "FLOW-TABLE-TEXT";

function fakeSession(id: string): Session {
    return { id, meta: {}, state: {}, stats: { requests: 0 }, metadata: {} } as unknown as Session;
}

function wireArgs(over: Partial<ToWireArgs>): ToWireArgs {
    return {
        core: [],
        nudgeText: undefined,
        model: undefined,
        // #9376: flowSystem is ALWAYS defined at the seam — "" is the
        // degenerate "the table says this session has no system".
        flowSystem: "",
        tools: [],
        parsed: {},
        session: fakeSession("9229"),
        stream: false,
        opts: {} as ProxyOptions,
        config: defaultConfig(100_000),
        upstreamOrigin: "http://127.0.0.1",
        strictEchoArmed: false,
        log: () => {},
        ...over,
    };
}

test("#9229 round-2 parity: anthropic steady system ≡ fold-round system (flow routed through buildRequest)", () => {
    const body = { model: "m", max_tokens: 100, system: "CLIENT-HEAD", messages: [{ role: "user", content: "q" }] };
    const steady = CONVERTERS.anthropic.toWire(wireArgs({ parsed: body, flowSystem: FLOW }));
    const adapter = pickAdapter("anthropic", body, undefined, undefined, "CLIENT-HEAD", undefined, undefined, undefined, undefined, undefined, undefined, FLOW);
    const round2 = adapter.buildRequest([], body);
    assert.deepEqual(round2["system"], steady["system"], "same table bytes, same shaping — #6922 seam parity");
    assert.equal(steady["system"], FLOW, "the flow text is the whole system (string head passthrough)");
});

test("#9229 round-2 parity: openai steady system message ≡ fold-round system message", () => {
    const body = { model: "m", messages: [{ role: "user", content: "q" }] };
    const steady = CONVERTERS.openai.toWire(wireArgs({ parsed: body, flowSystem: FLOW }));
    const adapter = pickAdapter("openai", body, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, FLOW);
    const round2 = adapter.buildRequest([], body);
    assert.deepEqual(round2["messages"], steady["messages"], "both render injectOpenaiSystem([], [flow])");
    assert.deepEqual((steady["messages"] as Array<{ role: string; content: unknown }>)[0], { role: "system", content: FLOW });
});

test("#9229 round-2 parity: google steady systemInstruction ≡ fold-round systemInstruction", () => {
    const body = { contents: [{ role: "user", parts: [{ text: "q" }] }] };
    const steady = CONVERTERS.google.toWire(wireArgs({ parsed: body, flowSystem: FLOW }));
    const adapter = pickAdapter("google", body, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, FLOW);
    const round2 = adapter.buildRequest([], body);
    assert.deepEqual(round2["systemInstruction"], steady["systemInstruction"], "single-part instruction both sides");
    assert.deepEqual(steady["systemInstruction"], { parts: [{ text: FLOW }] });
});

test("#9229 round-2 parity: commandcode adapter renders the flow text like the openai steady wire (review round 3 NIT-3)", () => {
    const body = { model: "m", messages: [{ role: "user", content: "q" }] };
    const steady = CONVERTERS.openai.toWire(wireArgs({ parsed: body, flowSystem: FLOW }));
    const adapter = createCommandcodeAdapter(body, undefined, FLOW);
    const round2 = adapter.buildRequest([], body);
    assert.deepEqual(round2["messages"], steady["messages"], "commandcode fold-round ≡ openai steady — both inject the flow text as the leading system message");
    assert.deepEqual((round2["messages"] as Array<{ role: string; content: unknown }>)[0], { role: "system", content: FLOW });
});

test("#9229 round-2 parity: anthropic ARRAY client head collapses to the same single stamped block on both emissions (review round 3 NIT-3)", () => {
    const headSystem: AnthropicRequestBody["system"] = [{ type: "text", text: "CLIENT-HEAD-1", cache_control: { type: "ephemeral" } }, { type: "text", text: "CLIENT-HEAD-2" }];
    const body = { model: "m", max_tokens: 100, system: headSystem, messages: [{ role: "user", content: "q" }] };
    const steady = CONVERTERS.anthropic.toWire(wireArgs({ parsed: body, flowSystem: FLOW }));
    const adapter = pickAdapter("anthropic", body, undefined, undefined, headSystem, undefined, undefined, undefined, undefined, undefined, undefined, FLOW);
    const round2 = adapter.buildRequest([], body);
    const expected = [{ type: "text", text: FLOW, cache_control: { type: "ephemeral" } }];
    assert.deepEqual(steady["system"], expected, "flow text replaces the array, first client cache_control carried");
    assert.deepEqual(round2["system"], steady["system"], "array-head parity — the fold round renders the same single block");
});

test("#9229 round-2 parity: responses steady developer head ≡ fold-round developer head", () => {
    const body = { model: "m", input: [{ type: "message", role: "user", content: "q" }] };
    const steady = CONVERTERS.responses.toWire(wireArgs({ parsed: body, flowSystem: FLOW }));
    const adapter = pickAdapter("responses", body, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, FLOW);
    const round2 = adapter.buildRequest([], body);
    assert.deepEqual(round2["input"], steady["input"], "same developer head, same input rebuild");
    const head = (steady["input"] as Array<{ type: string; role: string }>)[0];
    assert.equal(head["role"], "developer");
});

test("#9229 round-2 parity: anthropic steady ≡ fold-round with cache marks defined (stamp branch — review round 3 NIT-1)", () => {
    const body = { model: "m", max_tokens: 100, system: "CLIENT-HEAD", messages: [{ role: "user", content: "q" }] };
    const marks = new Map<string, { type: "ephemeral" }>();
    const cacheMarks = { marks, clientControls: new Map<string, unknown>() };
    const steady = CONVERTERS.anthropic.toWire(wireArgs({ parsed: body, flowSystem: FLOW, cacheMarks }));
    const adapter = pickAdapter("anthropic", body, undefined, undefined, "CLIENT-HEAD", undefined, undefined, undefined, marks, undefined, undefined, FLOW);
    const round2 = adapter.buildRequest([], body);
    assert.deepEqual(round2["system"], steady["system"], "both emissions stamp the same deterministic block — #6922 seam parity");
    assert.deepEqual(steady["system"], [{ type: "text", text: FLOW, cache_control: { type: "ephemeral" } }], "string head converts to ONE stamped block on both sides");
});

test('#9376 degenerate flowSystem "": no system on either emission — the table\'s truth renders identically on the steady and fold-round paths', () => {
    const body = { model: "m", max_tokens: 100, system: "CLIENT-HEAD", messages: [{ role: "user", content: "q" }] };
    const steady = CONVERTERS.anthropic.toWire(wireArgs({ parsed: body, flowSystem: "" }));
    const adapter = pickAdapter("anthropic", body, undefined, undefined, "CLIENT-HEAD", undefined, undefined, undefined, undefined, undefined, undefined, "");
    const round2 = adapter.buildRequest([], body);
    assert.deepEqual(round2["system"], steady["system"], 'degenerate "" renders identically on both paths — nothing dynamic left to drift');
    assert.deepEqual(round2["messages"], steady["messages"], "message rendering agrees on both paths (tools belong to buildTools, not buildRequest)");
    assert.equal(steady["system"], "", 'buildSystem("", "CLIENT-HEAD") = "" — no system, no legacy head re-stitch');
});
