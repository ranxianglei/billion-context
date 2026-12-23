import { test } from "node:test";
import assert from "node:assert/strict";
import { createCore, defaultConfig } from "acp-kernel";
import { createSession } from "../src/session.ts";
import { composeCrossProtocol, serveFromLedger, type CrossWireProtocol } from "../src/server/core-pipeline.ts";
import { EgressInvariantFaultError } from "../src/storage/egress-record.ts";
import { type EgressViewRow } from "../src/storage/egress-state.ts";

// #9174 — the three-layer split makes inbound ≠ outbound expressible. These
// tests prove it END-TO-END at the composition level: a request that speaks
// protocol A on the way IN is rendered in protocol B on the way OUT, through the
// ONE protocol-agnostic kernel middle (egressKernelPass → processTurn). Before
// the split the four prepare* lanes fused inbound+outbound into one function
// bound to a single `protocol` variable, so A could never be paired with a
// different B.

const ANTHROPIC_BODY = {
    model: "claude-test",
    max_tokens: 1024,
    messages: [
        { role: "user", content: [{ type: "text", text: "hello, fold the early history" }] },
        { role: "assistant", content: [{ type: "text", text: "working on it" }] },
        { role: "user", content: [{ type: "text", text: "continue please" }] },
    ],
};

const OPENAI_BODY = {
    model: "gpt-test",
    messages: [
        { role: "user", content: "hello, fold the early history" },
        { role: "assistant", content: "working on it" },
        { role: "user", content: "continue please" },
    ],
};

function run(inbound: CrossWireProtocol, inboundBody: unknown, outbound: CrossWireProtocol, model?: string) {
    const core = createCore();
    const session = createSession(`test-9174-${inbound}-to-${outbound}`);
    const config = defaultConfig(200000);
    return composeCrossProtocol({
        core,
        session,
        config,
        inboundProtocol: inbound,
        inboundBody,
        outboundProtocol: outbound,
        model,
    });
}

test("#9174: inbound anthropic → outbound openai composes through the shared kernel middle", () => {
    const { outbound, turn } = run("anthropic", ANTHROPIC_BODY, "openai", "gpt-4o");
    // The kernel middle ran and produced a turn.
    assert.ok(Array.isArray(turn.messages), "kernel middle produced turn.messages");
    assert.ok(turn.messages.length > 0, "kernel middle kept the conversation");
    // Outbound is rendered in OPENAI shape: a messages ARRAY where each element
    // carries a role AND a STRING content. This is the in≠out proof: A=anthropic
    // in, B=openai out. The string-content assertion is the real discriminator —
    // coreToAnthropic also returns an array of {role, content}, but its content is
    // a BLOCK ARRAY (pinned by the anthropic→anthropic test below). So if the
    // outbound adapter wrongly rendered anthropic, content would be an array and
    // `typeof m.content === "string"` would fail here.
    assert.ok(Array.isArray(outbound), "openai outbound is a messages array");
    for (const m of outbound as Array<Record<string, unknown>>) {
        assert.equal(typeof m.role, "string", "each openai message has a role");
        assert.equal(typeof m.content, "string", "openai content is a string (not anthropic's block array)");
    }
});

test("#9174: inbound openai → outbound google renders google wire (parts, not content)", () => {
    const { outbound, turn } = run("openai", OPENAI_BODY, "google");
    assert.ok(Array.isArray(turn.messages) && turn.messages.length > 0, "kernel middle ran");
    // Google wire content is { role, parts } — structurally distinct from the
    // openai/anthropic content shape. Asserting parts-present/content-absent
    // proves the OUTBOUND adapter rendered B=google, not the inbound A=openai.
    assert.ok(Array.isArray(outbound), "google outbound is a contents array");
    for (const c of outbound as Array<Record<string, unknown>>) {
        assert.ok(Array.isArray(c.parts), "google content has parts");
        assert.ok(!("content" in c), "google content does NOT carry openai-style content");
    }
});

test("#9174: same-protocol composition (anthropic → anthropic) still works (A = B)", () => {
    const { outbound, turn } = run("anthropic", ANTHROPIC_BODY, "anthropic");
    assert.ok(Array.isArray(turn.messages) && turn.messages.length > 0, "kernel middle ran");
    // Anthropic wire is an array of { role, content: [blocks] } where each block
    // has a type. Confirms the adapters round-trip when A = B.
    assert.ok(Array.isArray(outbound), "anthropic outbound is a messages array");
    for (const m of outbound as Array<Record<string, unknown>>) {
        assert.equal(typeof m.role, "string", "each anthropic message has a role");
        const content = m.content as Array<Record<string, unknown>>;
        assert.ok(Array.isArray(content) && content.length > 0, "anthropic message content is a non-empty block array");
        assert.equal(typeof content[0].type, "string", "anthropic blocks carry a type");
    }
});


// #9174 — serve-order: the render leg consumes the table read (⑤ 读表 → ③ 渲染
// → ⑥ 出站). A null rebuild on an AUTHORITATIVE turn is a ledger/outbound
// desync and must fail loud (rule 0), never silently serve kernel output
// beside the ledger. Non-authoritative turns have no table to read and serve
// the kernel output (null → the caller renders), which is not a fault.
test("#9174 serveFromLedger: authoritative + null rebuild fails loud (rule 0)", () => {
    const gapped: EgressViewRow[] = [{ type: "msg", msgid: "x", tokens: 0, bytes: "" }];
    assert.throws(() => serveFromLedger(gapped, true, true), EgressInvariantFaultError);
});

test("#9174 serveFromLedger: non-authoritative / unarmed / no-record serve null (kernel output, not a fault)", () => {
    const gapped: EgressViewRow[] = [{ type: "msg", msgid: "x", tokens: 0, bytes: "" }];
    assert.equal(serveFromLedger(gapped, false, true), null);
    assert.equal(serveFromLedger(gapped, true, false), null);
    assert.equal(serveFromLedger(null, true, true), null);
});

test("#9174 serveFromLedger: clean authoritative turn serves the rebuilt ledger", () => {
    const clean: EgressViewRow[] = [{
        type: "msg", msgid: "m1", tokens: 0,
        bytes: JSON.stringify({ id: "m1", role: "user", contentType: "text", text: "hi" }),
    }];
    const served = serveFromLedger(clean, true, true);
    assert.ok(served !== null && Array.isArray(served));
    assert.equal(served!.length, 1);
});
