import assert from "node:assert";
import test from "node:test";

process.env.NODE_ENV = "test";

import { kimiMetadataUserId } from "../src/session-id.ts";

// #8982: kimi's anthropic lane sends no conversation header, but stamps the
// session id into the body (metadata.user_id = cacheKey = sessionId) and the
// role into X-Msh-Client-Metadata. The identity promotion must take metadata
// .user_id for main roles and REFUSE it for subagent roles (they share the
// parent's sessionId — promoting blindly would merge them into the main
// session, the exact #8974 pollution).

const kimi = (role: string | undefined): Record<string, string> =>
    role === undefined
        ? {}
        : { "x-msh-client-metadata": JSON.stringify({ agent_role: role }) };

const bodyWith = (userId: unknown): unknown => ({ metadata: { user_id: userId } });

test("kimi main role promotes metadata.user_id", () => {
    assert.equal(kimiMetadataUserId(kimi("main"), bodyWith("sess-123")), "sess-123");
});

test("kimi btw / other roles promote metadata.user_id", () => {
    assert.equal(kimiMetadataUserId(kimi("btw"), bodyWith("sess-123")), "sess-123");
    assert.equal(kimiMetadataUserId(kimi("other"), bodyWith("sess-123")), "sess-123");
});

test("kimi absent agent_role promotes metadata.user_id (main-like)", () => {
    // header present but no agent_role field → treated as main
    const headers = { "x-msh-client-metadata": JSON.stringify({ session_mode: "interactive" }) };
    assert.equal(kimiMetadataUserId(headers, bodyWith("sess-123")), "sess-123");
});

test("kimi subagent roles are NOT promoted (keep content fingerprint)", () => {
    assert.equal(kimiMetadataUserId(kimi("subagent"), bodyWith("sess-123")), undefined);
    assert.equal(kimiMetadataUserId(kimi("tower_worker"), bodyWith("sess-123")), undefined);
    assert.equal(kimiMetadataUserId(kimi("swarm_member"), bodyWith("sess-123")), undefined);
});

test("non-kimi traffic (no X-Msh-Client-Metadata) is untouched", () => {
    // even with metadata.user_id present, no kimi header → no promotion
    assert.equal(kimiMetadataUserId({}, bodyWith("sess-123")), undefined);
    assert.equal(kimiMetadataUserId({ "x-session-id": "sess-123" }, bodyWith("sess-123")), undefined);
});

test("kimi header present but no/empty/whitespace user_id → undefined", () => {
    assert.equal(kimiMetadataUserId(kimi("main"), { metadata: {} }), undefined);
    assert.equal(kimiMetadataUserId(kimi("main"), {}), undefined);
    assert.equal(kimiMetadataUserId(kimi("main"), bodyWith("")), undefined);
    assert.equal(kimiMetadataUserId(kimi("main"), bodyWith("   ")), undefined);
    assert.equal(kimiMetadataUserId(kimi("main"), bodyWith(123)), undefined);
});

test("kimi header present but malformed JSON → undefined (safe fail)", () => {
    assert.equal(kimiMetadataUserId({ "x-msh-client-metadata": "not json" }, bodyWith("sess-123")), undefined);
});

test("kimi header trims surrounding whitespace on user_id", () => {
    assert.equal(kimiMetadataUserId(kimi("main"), bodyWith("  sess-123  ")), "sess-123");
});

test("kimi header case-insensitive (X-Msh-Client-Metadata)", () => {
    const headers = { "X-Msh-Client-Metadata": JSON.stringify({ agent_role: "main" }) };
    assert.equal(kimiMetadataUserId(headers, bodyWith("sess-123")), "sess-123");
});

test("kimi array-valued header (Node multi-header) reads first", () => {
    const headers = { "x-msh-client-metadata": [JSON.stringify({ agent_role: "main" }), "ignored"] };
    assert.equal(kimiMetadataUserId(headers, bodyWith("sess-123")), "sess-123");
});
