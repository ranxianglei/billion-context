// Plugin envelope (discussions/7978) — unit tests for the CLIENT-side pieces
// that survive the #8994 retirement of the x_bili_env wire: the res-tag anchor
// finder (findLastResTagIndex) and the fault-observability seam
// (EnvelopeClientState.markSent / noteResponse / lastError). The retired
// create/append/base envelope state machine (shape / EnvPayload / acks) is gone.

import assert from "node:assert/strict";
import test from "node:test";
import { EnvelopeClientState, findLastResTagIndex } from "../src/agent/envelope-client.js";

const LT = "\x3c";
const GT = "\x3e";
const tag = (rid: number, dir: "req" | "res") => `${LT}acp dir="${dir}" tokens="3" type="text"${GT}m${String(rid).padStart(5, "0")}${LT}/acp${GT}\n`;

/** A conversation element carrying the server's record-time tag. */
const El = (rid: number, dir: "req" | "res", role = "user") => ({ role, content: `${tag(rid, dir)}text` });

// ── findLastResTagIndex: the anchor for the client-side full→incremental cut ──

test("findLastResTagIndex finds the LAST dir=res element", () => {
    const conv = [El(1, "req"), El(2, "res"), El(3, "req")];
    assert.equal(findLastResTagIndex(conv), 1);
});

test("findLastResTagIndex returns the last element when the reply is last", () => {
    const conv = [El(1, "req"), El(2, "req"), El(3, "res")];
    assert.equal(findLastResTagIndex(conv), 2);
});

test("findLastResTagIndex returns -1 when no element carries dir=res", () => {
    const conv = [El(1, "req"), El(2, "req")];
    assert.equal(findLastResTagIndex(conv), -1);
});

test("findLastResTagIndex returns -1 on an empty or tagless conversation", () => {
    assert.equal(findLastResTagIndex([]), -1);
    assert.equal(findLastResTagIndex([{ role: "user", content: "plain" }]), -1);
});

test("findLastResTagIndex skips non-object elements", () => {
    const conv = [El(1, "res"), null, "string", El(2, "req")];
    assert.equal(findLastResTagIndex(conv), 0);
});

// ── EnvelopeClientState: fault-observability seam (markSent / noteResponse / lastError) ──

test("a non-200 on a sent sid surfaces the fault (+ fault header) in lastError", () => {
    const c = new EnvelopeClientState();
    c.markSent("s1");
    c.noteResponse("s1", 400, { "x-bili-env-fault": "envelope_malformed" });
    assert.equal(c.lastError, "status=400 fault=envelope_malformed");
});

test("a non-200 without a fault header surfaces just the status", () => {
    const c = new EnvelopeClientState();
    c.markSent("s1");
    c.noteResponse("s1", 502, {});
    assert.equal(c.lastError, "status=502");
});

test("a 200 + well-formed ack on a sent sid clears the surfaced fault", () => {
    const c = new EnvelopeClientState();
    c.markSent("s1");
    c.noteResponse("s1", 400, { "x-bili-env-fault": "envelope_malformed" });
    assert.equal(c.lastError, "status=400 fault=envelope_malformed");
    c.markSent("s1");
    c.noteResponse("s1", 200, { "x-bili-ack": "4" });
    assert.equal(c.lastError, "", "a healthy response clears the last fault");
});

test("a response for a session that never sent never touches the state", () => {
    const c = new EnvelopeClientState();
    c.noteResponse("nope", 400, { "x-bili-env-fault": "envelope_malformed" });
    assert.equal(c.lastError, "", "an unsent sid's response is ignored");
});

test("a 200 without a well-formed ack keeps the in-flight marker (concurrent response)", () => {
    const c = new EnvelopeClientState();
    c.markSent("s1");
    c.noteResponse("s1", 400, { "x-bili-env-fault": "envelope_malformed" });
    c.markSent("s1"); // re-send after the fault
    c.noteResponse("s1", 200, {}); // a concurrent/duplicate no-ack 200 lands first
    assert.equal(c.lastError, "status=400 fault=envelope_malformed", "a no-ack 200 is not a fault — it must not clear the surfaced error");
    c.noteResponse("s1", 200, { "x-bili-ack": "2" }); // the real acked response lands
    assert.equal(c.lastError, "", "the real acked response clears the fault");
});
