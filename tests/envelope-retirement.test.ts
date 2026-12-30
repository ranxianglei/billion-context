/**
 * The x-bili-env envelope protocol is RETIRED — no lane accepts it anymore. A
 * request that still carries any part of the envelope's surface must be
 * rejected with a hard 400 instead of being silently processed through a dead
 * protocol. This suite pins `inspectEnvelopeRetirement`, the pure request-side
 * probe the handler calls before consuming the body, in BOTH directions (#3617):
 *
 *   - every piece of the envelope surface is detected and surfaced sorted: the
 *     two body fields (`x_bili_env`, `x_bili_system`), the two envelope-only
 *     RESPONSE headers (`x-bili-ack`, `x-bili-env-fault`) echoed back on a
 *     request, in any casing, and in combination;
 *   - envelope-free traffic is NOT flagged: a plain vendor body, a null / array
 *     / string body, unrelated x-bili-* plugin / pf / hop headers, and a nested
 *     (non-top-level) `x_bili_env` all return [].
 */
import { strict as assert } from "node:assert";
import test from "node:test";

import { inspectEnvelopeRetirement } from "../src/server/envelope.js";

test("inspectEnvelopeRetirement detects both envelope body fields", () => {
    assert.deepEqual(inspectEnvelopeRetirement({}, { x_bili_env: { v: 1, cmd: "create" } }), ["x_bili_env"]);
    assert.deepEqual(inspectEnvelopeRetirement({}, { x_bili_system: "sys" }), ["x_bili_system"]);
    assert.deepEqual(
        inspectEnvelopeRetirement({}, { x_bili_env: { v: 1 }, x_bili_system: "sys" }),
        ["x_bili_env", "x_bili_system"],
    );
});

test("inspectEnvelopeRetirement detects the envelope-only response headers on a request", () => {
    // x-bili-ack / x-bili-env-fault are RESPONSE headers; a request carrying
    // them back is off-protocol noise with no consumer in the request path.
    assert.deepEqual(inspectEnvelopeRetirement({ "x-bili-ack": "42" }, null), ["x-bili-ack"]);
    assert.deepEqual(inspectEnvelopeRetirement({ "x-bili-env-fault": "x" }, null), ["x-bili-env-fault"]);
});

test("inspectEnvelopeRetirement is case-insensitive on header names", () => {
    // Header names are case-insensitive on the wire; the probe lowercases them.
    assert.deepEqual(inspectEnvelopeRetirement({ "X-Bili-Ack": "1", Accept: "*/*" }, null), ["x-bili-ack"]);
    assert.deepEqual(inspectEnvelopeRetirement({ "X-BILI-ENV-FAULT": "x" }, null), ["x-bili-env-fault"]);
});

test("inspectEnvelopeRetirement returns a sorted list of everything found", () => {
    const found = inspectEnvelopeRetirement(
        { "x-bili-env-fault": "x", "x-bili-ack": "1" },
        { x_bili_system: "sys", model: "m", x_bili_env: { v: 1 } },
    );
    assert.deepEqual(found, ["x-bili-ack", "x-bili-env-fault", "x_bili_env", "x_bili_system"]);
});

test("inspectEnvelopeRetirement flags a real-looking request that still carries the envelope", () => {
    // A normal vendor body plus an envelope field is still an envelope request.
    assert.deepEqual(
        inspectEnvelopeRetirement(
            { "content-type": "application/json" },
            { model: "gpt-4", messages: [{ role: "user", content: "hi" }], x_bili_env: { v: 1, cmd: "append" } },
        ),
        ["x_bili_env"],
    );
});

test("inspectEnvelopeRetirement leaves envelope-free traffic alone", () => {
    // Plain vendor bodies.
    assert.deepEqual(inspectEnvelopeRetirement({}, { model: "gpt-4", messages: [] }), []);
    // Non-object / empty bodies never carry the envelope.
    assert.deepEqual(inspectEnvelopeRetirement({}, null), []);
    assert.deepEqual(inspectEnvelopeRetirement({}, ["a", "b"]), []);
    assert.deepEqual(inspectEnvelopeRetirement({}, "a string body"), []);
    // Unrelated x-bili-* plugin / pf / hop headers are NOT the envelope.
    assert.deepEqual(
        inspectEnvelopeRetirement(
            {
                "x-bili-plugin": "opencode",
                "x-bili-plugin-conversation": "ses_x",
                "x-bili-pf-seq": "12",
                "x-bili-pf-count": "12",
                "x-bili-msg-ids": "a,b",
                "x-bili-hop": "1",
            },
            { model: "gpt-4", messages: [] },
        ),
        [],
    );
    // The envelope keys must be TOP-LEVEL; a nested x_bili_env is not the envelope.
    assert.deepEqual(inspectEnvelopeRetirement({}, { outer: { x_bili_env: { v: 1 } } }), []);
});
