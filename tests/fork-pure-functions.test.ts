// #9355: Rebuilt pure function tests from the legacy dsh-fork-adopt.test.ts
// (deleted in 22a7f56) against the new egress protocol. These tests pin the
// core fork logic that's still used: identity hashing, body projection, and
// prefix matching. They're protocol-independent and don't require an egress
// plane.

import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import type { CoreMessage } from "acp-kernel";
import { forkMessageIdentityHash } from "../src/plugin.ts";
import { forkIdentityHashOf, forkOrderHashOf, matchForkPrefix, openaiBodyToCore } from "../src/agent/fork-adopt.ts";
import { sideShapedBody } from "../src/agent/dsh-native.ts";

const hash = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");

// ---------------------------------------------------------------------------
// Hash parity with the server (#2399): the proxy's publicForkInputCheck
// rejects a child replay whose prefix hashes drift from the receipt, so the
// agent-side recipe must stay byte-identical to src/plugin.ts.
// ---------------------------------------------------------------------------

test("forkIdentityHashOf stays byte-identical to plugin.ts forkMessageIdentityHash (#2399 parity)", () => {
    const identityMatrix: Array<CoreMessage & { toolIsError?: boolean; thinkingSignature?: string; googleThoughtSignature?: string; rawAnthropicBlock?: { type?: unknown; data?: unknown } }> = [
        { id: "a", role: "user", contentType: "text", text: "hello" },
        { id: "b", role: "assistant", contentType: "text" },
        { id: "c", role: "assistant", contentType: "tool-call", toolName: "compress", toolCallId: "tc-1", text: "{}" },
        { id: "d", role: "tool", contentType: "tool-result", toolName: "compress", toolCallId: "tc-1", text: "ok", toolIsError: true },
        { id: "d2", role: "tool", contentType: "tool-result", toolName: "compress", toolCallId: "tc-1", text: "ok", toolIsError: false },
        { id: "e", role: "assistant", contentType: "reasoning", text: "hmm", thinkingTokens: 42 },
        { id: "e2", role: "assistant", contentType: "reasoning", text: "signed thought", thinkingSignature: "sig-a", googleThoughtSignature: "sig-b" },
        { id: "f", role: "assistant", contentType: "text", text: "carrier", summaryOfBlockId: "b3" },
        { id: "g", role: "system", contentType: "text", text: "mid-history system" },
        { id: "h", role: "assistant", contentType: "text", text: "[redacted_thinking]", rawAnthropicBlock: { type: "redacted_thinking", data: "cmVkYWN0ZWQtZGF0YT0=" } },
    ];
    for (const message of identityMatrix) {
        assert.equal(forkIdentityHashOf(message), forkMessageIdentityHash(message), JSON.stringify(message));
    }
});

test("forkOrderHashOf matches the plugin.ts recipe (plain JSON.stringify, literal key order)", () => {
    const identities = [
        { rawId: "a", ref: "m00001", identityHash: "x1" },
        { rawId: "b", ref: "m00002", identityHash: "x2" },
    ];
    assert.equal(forkOrderHashOf(identities), hash(identities));
});

// ---------------------------------------------------------------------------
// openaiBodyToCore: projects an outgoing OpenAI body exactly like the
// server's incomingCoreMessages openai branch.
// ---------------------------------------------------------------------------

test("openaiBodyToCore hoists the leading system prefix like the server projection", () => {
    const core = openaiBodyToCore({ model: "m", messages: [
        { role: "system", content: "system prompt" },
        { role: "user", content: "hi" },
        { role: "assistant", content: "yo" },
    ] });
    assert.notEqual(core, null);
    assert.equal(core!.length, 2);
    assert.equal(core![0]!.role, "user");
    assert.equal(core![0]!.text, "hi");
});

test("openaiBodyToCore strips ACP status markers before projecting", () => {
    const marker = "\u{1F4E6} [ACP] Compressed m00001\u2013m00002\n";
    const core = openaiBodyToCore({ messages: [
        { role: "user", content: `${marker}real question` },
        { role: "assistant", content: marker },
    ] });
    assert.notEqual(core, null);
    assert.equal(core!.length, 2);
    assert.equal(core![0]!.text, "real question");
    assert.equal(core![1]!.text, " ");
});

test("openaiBodyToCore degrades malformed bodies to null", () => {
    assert.equal(openaiBodyToCore(null), null);
    assert.equal(openaiBodyToCore("string"), null);
    assert.equal(openaiBodyToCore({ model: "m" }), null);
    assert.equal(openaiBodyToCore({ messages: "not-an-array" }), null);
});

// ---------------------------------------------------------------------------
// matchForkPrefix
// ---------------------------------------------------------------------------

function identitiesOf(core: CoreMessage[]): Array<{ rawId: string; ref: string; identityHash: string }> {
    return core.map((m, i) => ({ rawId: m.id, ref: `m${String(i + 1).padStart(5, "0")}`, identityHash: forkIdentityHashOf(m) }));
}

const seedCore: CoreMessage[] = [
    { id: "a", role: "user", contentType: "text", text: "question one" },
    { id: "b", role: "assistant", contentType: "text", text: "answer one" },
    { id: "c", role: "user", contentType: "text", text: "question two" },
];

test("matchForkPrefix returns the longest hash-equal prefix", () => {
    const identities = identitiesOf(seedCore);
    assert.equal(matchForkPrefix(seedCore, identities), 3);
    const diverged: CoreMessage[] = [seedCore[0]!, seedCore[1]!, { id: "z", role: "user", contentType: "text", text: "different" }];
    assert.equal(matchForkPrefix(diverged, identities), 2);
    const unrelated: CoreMessage[] = [{ id: "q", role: "user", contentType: "text", text: "unrelated" }];
    assert.equal(matchForkPrefix(unrelated, identities), 0);
    assert.equal(matchForkPrefix([], identities), 0);
});

// ---------------------------------------------------------------------------
// sideShapedBody (#2399 spec gate ④): an early sidecar must not consume the
// per-sid adoption budget, or it N=0-degrades the sid before the real replay
// can adopt.
// ---------------------------------------------------------------------------

test("sideShapedBody: no tools + small budget is side-shaped; tools or big budget are not (#2399)", () => {
    assert.equal(sideShapedBody({ messages: [{ role: "user", content: "t" }], max_tokens: 100 }), true);
    assert.equal(sideShapedBody({ messages: [], max_tokens: 200 }), true);
    assert.equal(sideShapedBody({ messages: [], max_completion_tokens: 150 }), true);
    assert.equal(sideShapedBody({ messages: [], max_completion_tokens: 201 }), false);
    assert.equal(sideShapedBody({ messages: [], tools: [{ type: "function", function: { name: "x" } }], max_tokens: 100 }), false);
    assert.equal(sideShapedBody({ messages: [], tools: [], max_tokens: 4096 }), false);
    assert.equal(sideShapedBody({ messages: [] }), false);
    assert.equal(sideShapedBody(null), false);
    assert.equal(sideShapedBody("not-an-object"), false);
});
