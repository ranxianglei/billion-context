import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import type { CoreMessage } from "../kernel/src/types.js";
import { identityOfStoredContent, splitMediaContent } from "../src/storage/identity.ts";
import { planIngest, planIngestDelta, planIngestReanchor, planStoredMessageRow, type LegacySessionLike } from "../src/storage/ingest.ts";

function session(lastMessages: CoreMessage[]): LegacySessionLike {
    return {
        id: "parse", createdAt: 1, lastSeen: 2, meta: {}, stats: {}, metadata: {},
        state: { blocks: [], messageRefs: { byRaw: {}, byRef: {} }, nextBlockId: 1, nextRunId: 1 },
        blockContents: new Map(), lastMessages,
    };
}

const head: CoreMessage = { id: "head", role: "user", contentType: "text", text: "hello" };
const boundary = { msgId: head.id, contentHash: splitMediaContent(JSON.stringify(head)).hash };
const plain = { id: "reply", role: "assistant", contentType: "text", text: "a reply", wireIndex: 3, ledgerSeq: 4 } as const;

for (const [name, plan] of Object.entries({
    full: () => planIngest(session([plain])).messages[0],
    delta: () => planIngestDelta(session([head, plain]), 0, [0], boundary, true)?.messages[0],
    reanchor: () => planIngestReanchor(session([plain]))?.messages[0],
    handoff: () => planStoredMessageRow(plain),
})) {
    test(`#9723: ${name} parses a plain message once for metadata and identity`, (t) => {
        const raw = JSON.stringify(plain);
        const parse = t.mock.method(JSON, "parse");
        const row = plan();
        parse.mock.restore();
        assert.ok(row);
        assert.equal(row.content, raw);
        assert.equal(row.role, plain.role);
        assert.equal(row.kind, plain.contentType);
        const logical = JSON.stringify({ role: "assistant", contentType: "text", text: "a reply" });
        assert.equal(row.identity, createHash("sha256").update(logical).digest("hex"));
        assert.equal(parse.mock.calls.filter(({ arguments: [input] }) => input === raw).length, 1);
    });
}

test("#9723: read role and kind from the serialized message, not the live object", () => {
    const message = { ...plain, toJSON: () => ({ id: plain.id, role: "tool", contentType: "tool-result" }) };
    const row = planIngest(session([message])).messages[0];
    assert.equal(row.role, "tool");
    assert.equal(row.kind, "tool-result");
    assert.equal(row.identity, identityOfStoredContent(row.content));
});

test("#9723: derive identity from the stored bytes when media splitting rewrites the message", () => {
    const payload = "A".repeat(4096);
    const image = { ...plain, imageBase64: payload, rawOpenaiContent: `data:image/png;base64,${payload}` };
    const raw = JSON.stringify(image);
    const split = splitMediaContent(raw);
    assert.notEqual(split.content, raw);
    const row = planIngest(session([{ ...image, ts: 42 }])).messages[0];
    assert.equal(row.content, split.content);
    assert.equal(row.contentHash, split.hash);
    assert.equal(row.identity, identityOfStoredContent(split.content));
    assert.notEqual(row.identity, identityOfStoredContent(raw));
    assert.deepEqual(row.media, split.media);
    assert.equal(row.ts, 42);
});
