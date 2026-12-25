// [#9371/#9293] responses WS lane — persistent position-based delta continuation unit tests.
//
// The retired transport checkpoint (PR #9297, reverted) compared the rendered request against an
// in-memory baseline BYTE-FOR-BYTE and failed two ways: (1) bili's own injected <acp> tracking
// markers made the comparison never match, so every turn degraded to full replay; (2) the
// checkpoint died with the connection, so a restart lost the anchor. This module replaces it with
// a tiny persisted anchor { responseId, confirmedCount } in session_ext and cuts the delta by
// POSITION (slice at confirmedCount), never by byte/text — so markers are irrelevant and a restart
// keeps working. These tests pin that contract in isolation; the e2e file
// (e2e-pi-codex-ws.test.ts scenario B) drives the same decision through the real proxy.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
    resolveResponsesRelay,
    recordResponsesContinuation,
    clearResponsesAnchor,
    currentAnchorKey,
    RESPONSES_CONTINUATION_ANCHOR_KEY,
} from "../src/server/responses-lane.ts";
import { _setStoreForTest } from "../src/persist.ts";
import { enterSessionContext } from "../src/logger.ts";
import type { SessionStore } from "../src/persist.ts";

const TEST_SESSION = "sess-responses-lane-unit";
const silentLog = () => {};

// A Map-backed store stub: session_ext survives across "restarts" (the same Map is the durable
// store), which is exactly the property the in-memory checkpoint lacked.
function mapStore(): SessionStore & { ext: Map<string, Map<string, unknown>> } {
    const ext = new Map<string, Map<string, unknown>>();
    const stub = {
        ext,
        getSessionExt: (sid: string, key: string) => ext.get(sid)?.get(key),
        setSessionExt: (sid: string, key: string, value: unknown) => {
            if (!ext.has(sid)) ext.set(sid, new Map());
            ext.get(sid)!.set(key, value);
        },
        deleteSessionExt: (sid: string, key?: string) => {
            const m = ext.get(sid);
            if (!m) return 0;
            if (key === undefined) { ext.delete(sid); return 1; }
            return m.delete(key) ? 1 : 0;
        },
        setSessionCommitListener: () => {},
    };
    return stub as unknown as SessionStore & { ext: Map<string, Map<string, unknown>> };
}

let store: ReturnType<typeof mapStore>;
test.beforeEach(() => {
    store = mapStore();
    _setStoreForTest(store);
    enterSessionContext(TEST_SESSION);
});

// --- resolveResponsesRelay: the create-vs-continue decision --------------------

test("resolveResponsesRelay: no anchor → create (full replay)", () => {
    assert.deepEqual(resolveResponsesRelay(TEST_SESSION, [{ type: "message" }], silentLog), { mode: "create" });
});

test("resolveResponsesRelay: after a completed response → continue citing it, cut at confirmedCount", () => {
    // First turn: full input of 2 items, response outputs 1 item → confirmed = 0 + 2 + 1 = 3.
    recordResponsesContinuation(TEST_SESSION, { input: [{}, {}] }, { id: "resp_1", status: "completed", output: [{}] }, silentLog);
    // Second turn renders 5 items (the 3 confirmed + 2 new) → continue, tail from index 3.
    const d = resolveResponsesRelay(TEST_SESSION, [{}, {}, {}, {}, {}], silentLog);
    assert.deepEqual(d, { mode: "continue", previousResponseId: "resp_1", tailFrom: 3 });
});

test("resolveResponsesRelay: marker resistance — injected ACP tags do not move the cut (the #9371 hard fail 1 fix)", () => {
    // The old byte-prefix comparison would see the marker-laden text and never match the raw-text
    // baseline. The position cut is blind to content: same confirmedCount → same tailFrom.
    recordResponsesContinuation(TEST_SESSION, { input: [{}, {}] }, { id: "resp_1", status: "completed", output: [{}] }, silentLog);
    // Rendered input now carries <acp dir="req">m00001</acp> markers on the items — irrelevant.
    const marked = [
        { type: "message", content: '<acp dir="req" tokens="4" type="text">m00001</acp>hello' },
        { type: "message", content: "world" },
        { type: "function_call", id: "fc_1" },
        { type: "message", content: "new turn" },
    ];
    const d = resolveResponsesRelay(TEST_SESSION, marked, silentLog);
    assert.deepEqual(d, { mode: "continue", previousResponseId: "resp_1", tailFrom: 3 });
});

test("resolveResponsesRelay: restart persistence — the anchor lives in session_ext, a fresh resolve reads it back (the #9371 hard fail 2 fix)", () => {
    recordResponsesContinuation(TEST_SESSION, { input: [{}] }, { id: "resp_1", status: "completed", output: [{}] }, silentLog);
    // The anchor is durably in the store's ext namespace (not process memory).
    const raw = store.ext.get(TEST_SESSION)!.get(RESPONSES_CONTINUATION_ANCHOR_KEY);
    assert.deepEqual(raw, { responseId: "resp_1", confirmedCount: 2 });
    // A "restarted" process resolving against the same durable store continues, not recreates.
    assert.deepEqual(resolveResponsesRelay(TEST_SESSION, [{}, {}, {}], silentLog), { mode: "continue", previousResponseId: "resp_1", tailFrom: 2 });
});

test("resolveResponsesRelay: a stale anchor (confirmedCount beyond the rendered input) → create + drop it", () => {
    recordResponsesContinuation(TEST_SESSION, { input: [{}, {}, {}] }, { id: "resp_1", status: "completed", output: [{}] }, silentLog);
    // confirmedCount = 4, but the conversation shrank (fold) to 2 items → full replay, anchor cleared.
    assert.deepEqual(resolveResponsesRelay(TEST_SESSION, [{}, {}], silentLog), { mode: "create" });
    assert.equal(store.ext.get(TEST_SESSION)!.has(RESPONSES_CONTINUATION_ANCHOR_KEY), false);
});

test("resolveResponsesRelay: a zero confirmedCount anchor → create (the fold-receipt / bootstrap edge)", () => {
    store.setSessionExt(TEST_SESSION, RESPONSES_CONTINUATION_ANCHOR_KEY, { responseId: "resp_1", confirmedCount: 0 });
    assert.deepEqual(resolveResponsesRelay(TEST_SESSION, [{}, {}], silentLog), { mode: "create" });
});

// --- recordResponsesContinuation: when the anchor is (not) stamped --------------

test("recordResponsesContinuation: an incomplete/failed response is NOT recorded (the id is read only at completion — #9371 'resid one round slow' fix)", () => {
    recordResponsesContinuation(TEST_SESSION, { input: [{}] }, { id: "resp_1", status: "incomplete", output: [{}] }, silentLog);
    assert.ok(!store.ext.get(TEST_SESSION)?.has(RESPONSES_CONTINUATION_ANCHOR_KEY));
    recordResponsesContinuation(TEST_SESSION, { input: [{}] }, { id: "resp_1", status: "failed", output: [] }, silentLog);
    assert.ok(!store.ext.get(TEST_SESSION)?.has(RESPONSES_CONTINUATION_ANCHOR_KEY));
});

test("recordResponsesContinuation: a response with no id is NOT recorded", () => {
    recordResponsesContinuation(TEST_SESSION, { input: [{}] }, { status: "completed", output: [{}] }, silentLog);
    assert.ok(!store.ext.get(TEST_SESSION)?.has(RESPONSES_CONTINUATION_ANCHOR_KEY));
});

test("recordResponsesContinuation: no session key → not recorded (loud, never fatal)", () => {
    recordResponsesContinuation(undefined, { input: [{}] }, { id: "resp_1", status: "completed", output: [{}] }, silentLog);
    // Nothing thrown; nothing stored.
    assert.equal(store.ext.size, 0);
});

test("recordResponsesContinuation: a continue request cites the prior anchor → base recovers, confirmedCount grows", () => {
    // Turn 1 (full): input 2, output 1 → confirmed 3, anchor resp_1.
    recordResponsesContinuation(TEST_SESSION, { input: [{}, {}], previous_response_id: undefined }, { id: "resp_1", status: "completed", output: [{}] }, silentLog);
    // Turn 2 (continue citing resp_1): input is the tail (2 new items), output 1 → base 3 + 2 + 1 = 6.
    recordResponsesContinuation(TEST_SESSION, { input: [{}, {}], previous_response_id: "resp_1" }, { id: "resp_2", status: "completed", output: [{}] }, silentLog);
    assert.deepEqual(store.ext.get(TEST_SESSION)!.get(RESPONSES_CONTINUATION_ANCHOR_KEY), { responseId: "resp_2", confirmedCount: 6 });
});

test("recordResponsesContinuation: a full request (no citation) after a continue resets base to 0", () => {
    recordResponsesContinuation(TEST_SESSION, { input: [{}, {}] }, { id: "resp_1", status: "completed", output: [{}] }, silentLog);
    // A create (no previous_response_id) carries the whole conversation → base 0, confirmed = 0 + 3 + 1 = 4.
    recordResponsesContinuation(TEST_SESSION, { input: [{}, {}, {}] }, { id: "resp_2", status: "completed", output: [{}] }, silentLog);
    assert.deepEqual(store.ext.get(TEST_SESSION)!.get(RESPONSES_CONTINUATION_ANCHOR_KEY), { responseId: "resp_2", confirmedCount: 4 });
});

// --- clearResponsesAnchor -------------------------------------------------------

test("clearResponsesAnchor: removes the anchor; a missing/undefined key is a no-op", () => {
    recordResponsesContinuation(TEST_SESSION, { input: [{}] }, { id: "resp_1", status: "completed", output: [{}] }, silentLog);
    clearResponsesAnchor(TEST_SESSION, silentLog);
    assert.ok(!store.ext.get(TEST_SESSION)?.has(RESPONSES_CONTINUATION_ANCHOR_KEY));
    clearResponsesAnchor(undefined, silentLog); // no-op, no throw
    clearResponsesAnchor("sess-nonexistent", silentLog); // no-op, no throw
});

// --- currentAnchorKey -----------------------------------------------------------

test("currentAnchorKey: reads the resolved session id from the request async flow", () => {
    enterSessionContext(TEST_SESSION);
    assert.equal(currentAnchorKey(), TEST_SESSION);
});
