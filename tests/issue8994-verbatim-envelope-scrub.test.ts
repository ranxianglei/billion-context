/** #8994 envelope retirement (review F1): x_bili_env / x_bili_system are
 *  bili-internal carriers. With the envelope wire retired, a version-skewed
 *  old client can still ship an envelope-only body; the verbatim-forward
 *  lanes must scrub those internal fields before relaying them to an external
 *  upstream — the #6539/#1757 contract ("bili-internal fields never reach the
 *  upstream"), the same scrub treatment the msgid carriers get in
 *  scrubMsgIdFields. A body WITHOUT the fields must pass back byte-identical
 *  (same Buffer object), so #661's fingerprinting contract is untouched in
 *  the normal case. */
import test from "node:test";
import assert from "node:assert/strict";
import { scrubBiliEnvelopeFields } from "../src/server.ts";

const log = (_level: string, _msg: string) => {};

test("scrubBiliEnvelopeFields: strips both envelope fields when present", () => {
    const body = {
        model: "m",
        x_bili_env: { cmd: "append", entries: [{ id: "a0" }] },
        x_bili_system: "sys-payload",
    };
    const out = scrubBiliEnvelopeFields(Buffer.from(JSON.stringify(body), "utf8"), log);
    const parsed = JSON.parse(out.toString("utf8")) as Record<string, unknown>;
    assert.ok(!Object.prototype.hasOwnProperty.call(parsed, "x_bili_env"));
    assert.ok(!Object.prototype.hasOwnProperty.call(parsed, "x_bili_system"));
    // the rest of the body survives
    assert.equal(parsed.model, "m");
});

test("scrubBiliEnvelopeFields: strips a lone field", () => {
    const body = { x_bili_env: { cmd: "base" } };
    const out = scrubBiliEnvelopeFields(Buffer.from(JSON.stringify(body), "utf8"), log);
    const parsed = JSON.parse(out.toString("utf8")) as Record<string, unknown>;
    assert.ok(!Object.prototype.hasOwnProperty.call(parsed, "x_bili_env"));
    assert.deepEqual(parsed, {});
});

test("scrubBiliEnvelopeFields: body without the fields passes back the SAME buffer (byte-identical, #661)", () => {
    const body = { model: "m", messages: [{ role: "user", content: "hi" }] };
    const buf = Buffer.from(JSON.stringify(body), "utf8");
    const out = scrubBiliEnvelopeFields(buf, log);
    assert.strictEqual(out, buf, "must be the same Buffer object — zero re-serialization in the normal case");
});

test("scrubBiliEnvelopeFields: non-JSON body passes through untouched", () => {
    const buf = Buffer.from("not json at all", "utf8");
    assert.strictEqual(scrubBiliEnvelopeFields(buf, log), buf);
});

test("scrubBiliEnvelopeFields: JSON array body passes through untouched (top-level must be an object)", () => {
    const buf = Buffer.from(JSON.stringify([{ x_bili_env: {} }]), "utf8");
    assert.strictEqual(scrubBiliEnvelopeFields(buf, log), buf);
});

test("scrubBiliEnvelopeFields: null body passes through untouched", () => {
    const buf = Buffer.from("null", "utf8");
    assert.strictEqual(scrubBiliEnvelopeFields(buf, log), buf);
});

test("scrubBiliEnvelopeFields: empty buffer passes through untouched", () => {
    const buf = Buffer.alloc(0);
    assert.strictEqual(scrubBiliEnvelopeFields(buf, log), buf);
});
