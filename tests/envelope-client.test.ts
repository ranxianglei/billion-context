// Plugin envelope (discussions/7978) — unit tests for the CLIENT-side pieces
// that survive the #8994 retirement of the x_bili_env wire: the wire-anchor
// cut (findLastAnchorIndex / pickCutIndex — unit-tested in
// issue9041-client-anchor.test.ts) and the fault-observability seam
// (EnvelopeClientState.markSent / noteResponse / lastError). The res-tag
// anchor finder (findLastResTagIndex) is RETIRED (#9036, rule 0 — no silent
// fallback): the cut is by wire anchor only, never a res-tag fallback, and a
// conversation carrying no anchor sends the full branch. The retired
// create/append/base envelope state machine (shape / EnvPayload / acks) is
// gone (#8994).

import assert from "node:assert/strict";
import test from "node:test";
import { EnvelopeClientState } from "../src/agent/envelope-client.js";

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
