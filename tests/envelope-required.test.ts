/**
 * #8552 (owner ruling 2026-12-14, "开工"): the `envelope_required` fault —
 * the CLEAR form of an egress_identity fault whose cause is a MISSING client
 * id channel (vs. an id that was sent and lost).
 *
 * When a recordable turn reaches the egress record and FAULTS the host-id gate
 * (EgressIdentityFaultError → x-bili-env-fault:egress_identity), there are two
 * very different causes and the client's recovery differs:
 *   (a) the turn carried NO client id channel at all — neither an x_bili_env
 *       envelope nor the legacy biliMsgIds carrier. The host id seam bailed and
 *       the kernel fell back to a content hash → 400 `envelope_required` (the
 *       "逼迫出来" forcing function: attach an id channel). This is what
 *       assertEnvelopeRequiredForRecord refines the generic fault into.
 *   (b) the turn DID offer a channel but the id still did not land → keep
 *       `egress_identity` (the harder root-cause case, #8552's open
 *       investigation). assertEnvelopeRequiredForRecord stays SILENT so the
 *       caller throws its original egress_identity fault.
 *
 * The exemption key is "has a client id channel" (envelope OR biliMsgIds), NOT
 * "must have envelope": the incremental-lane re-entry (server self-stamps
 * biliMsgIds) and envelope-bail fallback turns therefore keep recording — and
 * keep the egress_identity fault — never 400'd here. proxy mode (pluginMode:
 * false) is exempt (an idless proxy client is the legitimate #8514 target).
 * gate off is exempt (no envelope contract exists).
 *
 * Pinned here (both directions, AGENTS.md §7.3):
 *   1. gate on + plugin mode + no envelope + no msgids → throws
 *      EnvelopeRejectError("envelope_required");
 *   2. gate off                       → silent (no throw);
 *   3. not plugin mode (proxy)        → silent;
 *   4. envelope present               → silent (keeps egress_identity);
 *   5. biliMsgIds present             → silent (keeps egress_identity).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { assertEnvelopeRequiredForRecord, EnvelopeRejectError } from "../src/server/envelope.ts";

const ORIG = "egress_identity: content-derived id in a host-id session";

test("1: gate on + plugin mode + NO channel → throws envelope_required", () => {
    assert.throws(
        () => assertEnvelopeRequiredForRecord("s-req-1", { gateOn: true, pluginMode: true, hasEnvelope: false, hasMsgIds: false }, ORIG),
        (err: unknown) => {
            assert.ok(err instanceof EnvelopeRejectError, "throws the EnvelopeRejectError class");
            assert.equal(err.fault, "envelope_required", "the fault is envelope_required, not the generic egress_identity");
            assert.equal(err.sessionId, "s-req-1");
            // the original egress fault is preserved in the detail for forensics
            assert.match(err.message, /egress_identity/);
            return true;
        },
        "a recordable plugin-mode turn with no id channel is the clear, actionable 400",
    );
});

test("2: gate off → silent (no envelope contract exists)", () => {
    assert.doesNotThrow(() => assertEnvelopeRequiredForRecord("s-req-2", { gateOn: false, pluginMode: true, hasEnvelope: false, hasMsgIds: false }, ORIG));
});

test("3: not plugin mode (proxy) → silent (legitimate #8514 idless target)", () => {
    assert.doesNotThrow(() => assertEnvelopeRequiredForRecord("s-req-3", { gateOn: true, pluginMode: false, hasEnvelope: false, hasMsgIds: false }, ORIG));
});

test("4: envelope present → silent (keeps egress_identity — the id was sent, case b)", () => {
    assert.doesNotThrow(() => assertEnvelopeRequiredForRecord("s-req-4", { gateOn: true, pluginMode: true, hasEnvelope: true, hasMsgIds: false }, ORIG));
});

test("5: biliMsgIds present → silent (keeps egress_identity — incremental-lane / bail-fallback re-entry)", () => {
    assert.doesNotThrow(() => assertEnvelopeRequiredForRecord("s-req-5", { gateOn: true, pluginMode: true, hasEnvelope: false, hasMsgIds: true }, ORIG));
});

test("6: BOTH channels present → still silent (exemption is 'has ANY channel')", () => {
    assert.doesNotThrow(() => assertEnvelopeRequiredForRecord("s-req-6", { gateOn: true, pluginMode: true, hasEnvelope: true, hasMsgIds: true }, ORIG));
});