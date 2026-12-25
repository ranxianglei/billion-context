// Mode 2 (#8276) — responses-lane WIRE-NATIVE identity: unit surface for
// extractResponsesWireIds. codex mints a stable id on every wire element
// (`input[].id`); the server lifts them off the wire, aligned to the kernel
// projection's wire groups, all-or-nothing.
//
// Direction asserts (#3617): every accept shape lifts exactly the aligned ids;
// every reject class returns undefined (⇒ whole-turn degrade to content-derived
// h_) and NEVER lifts a partial / misaligned list.
// retired-module pin: identity-codex — src/identity-codex.ts has had no
// production caller since aa89b88 (prepare-responses thinned to a runLane
// shell, dropping the codex-specific wire-id extraction). This file pins the
// retired module's behavior (#8276 wire-native identity, #3617 direction
// asserts) so the algebra stays pinned if the lane is ever re-wired.
import { test } from "node:test";
import assert from "node:assert/strict";
import { responsesToCore } from "acp-kernel/wire";
import { extractResponsesWireIds } from "../src/identity-codex.js";
import { wirePinGroups } from "../src/msgid-pin.js";
import type { BiliMessage } from "acp-kernel/wire";

const core = (wireIndex: number): BiliMessage =>
    ({ id: `h_${wireIndex}`, role: "user", contentType: "text", text: "t", wireIndex }) as BiliMessage;
const msg = (id: string) => ({ type: "message", role: "user", content: "x", id });

test("1:1 — every element owns one core → ids lift verbatim in order", () => {
    const input = [msg("msg_a"), msg("msg_b")];
    assert.deepEqual(extractResponsesWireIds(input, [core(0), core(1)]), ["msg_a", "msg_b"]);
});

test("lead hoist — the hoisted leading sys/dev element owns NO core and is skipped", () => {
    // input[0] is a leading system item: responsesToCore hoists it into
    // systemParts (no core), so the projection's first core is wireIndex 1.
    const input = [{ type: "message", role: "system", content: "sys", id: "msg_sys" }, msg("msg_a"), msg("msg_b")];
    const msgs = [core(1), core(2)];
    assert.deepEqual(extractResponsesWireIds(input, msgs), ["msg_a", "msg_b"]);
});

test("split element — one input element → two cores still lifts ONE id for it", () => {
    // input[1] (an agentic assistant) splits into text + tool_call cores sharing
    // wireIndex 1; the group head carries the id, so the lift stays per-element.
    const input = [msg("msg_a"), msg("msg_b")];
    const msgs = [core(0), core(1), core(1)];
    assert.equal(wirePinGroups(msgs)!.split, true);
    assert.deepEqual(extractResponsesWireIds(input, msgs), ["msg_a", "msg_b"]);
});

test("all-or-nothing — any group element without a usable id degrades the WHOLE turn", () => {
    const missing = [msg("msg_a"), { type: "message", role: "user", content: "x" }];
    assert.equal(extractResponsesWireIds(missing, [core(0), core(1)]), undefined);
    const empty = [msg("msg_a"), { type: "message", role: "user", content: "x", id: "" }];
    assert.equal(extractResponsesWireIds(empty, [core(0), core(1)]), undefined);
    const nonString = [{ type: "message", role: "user", content: "x", id: 42 }, msg("msg_b")];
    assert.equal(extractResponsesWireIds(nonString, [core(0), core(1)]), undefined);
});

test("strict validation parity — dup / reserved-prefix / SIBMARK / whitespace / oversize all degrade", () => {
    const g = () => [core(0), core(1)];
    assert.equal(extractResponsesWireIds([msg("m"), msg("m")], g()), undefined); // duplicate
    assert.equal(extractResponsesWireIds([msg("acp_summary_a"), msg("b")], g()), undefined); // reserved
    assert.equal(extractResponsesWireIds([msg("xhostile"), msg("b")], g()), undefined); // SIBMARK namespace
    assert.equal(extractResponsesWireIds([msg("m 1"), msg("b")], g()), undefined); // space
    assert.equal(extractResponsesWireIds([msg("m".repeat(513)), msg("b")], g()), undefined); // oversize
});

test("structural degrades — gap / missing wireIndex / empty / non-array input", () => {
    assert.equal(extractResponsesWireIds([msg("a"), msg("b")], [core(0), core(2)]), undefined); // gap at 1
    const nowire = [{ id: "x", role: "user", contentType: "text", text: "t" }] as BiliMessage[];
    assert.equal(extractResponsesWireIds([msg("a")], nowire), undefined);
    assert.equal(extractResponsesWireIds([msg("a")], []), undefined);
    assert.equal(extractResponsesWireIds("not-an-array", [core(0)]), undefined);
    assert.equal(extractResponsesWireIds(undefined, [core(0)]), undefined);
});

test("provider-issued ids lift verbatim too — rs_ / fc_ / fco_ (never rewritten, #242/#1474)", () => {
    const input = [{ type: "reasoning", id: "rs_abc", summary: [] }, { type: "function_call", id: "fc_xyz", call_id: "c1", name: "f", arguments: "{}" }];
    const msgs = [core(0), core(1)];
    assert.deepEqual(extractResponsesWireIds(input, msgs), ["rs_abc", "fc_xyz"]);
});

// ── integration: real kernel projection (responsesToCore), not hand-built ──
// Proves the input[].id → wire-group alignment survives the kernel's actual
// hoist/split behavior (the unit cases above approximate it by hand).

test("REAL projection — leading sys/dev is hoisted (owns no core) and skipped by the lift", () => {
    const body = {
        model: "gpt-test",
        input: [
            { type: "message", role: "system", content: [{ type: "input_text", text: "sys" }], id: "msg_sys" },
            { type: "message", role: "user", content: [{ type: "input_text", text: "hello" }], id: "msg_user" },
            { type: "message", role: "assistant", content: [{ type: "output_text", text: "hi" }], id: "msg_asst" },
        ],
    };
    const projection = responsesToCore(body);
    // the leading system is hoisted into systemParts → first core is wireIndex 1
    assert.ok(projection.systemParts.length > 0);
    assert.equal(projection.msgs[0]!.wireIndex, 1);
    assert.deepEqual(extractResponsesWireIds(body.input, projection.msgs), ["msg_user", "msg_asst"]);
});

test("REAL projection — reasoning / function_call / function_call_output each lift their own id", () => {
    const body = {
        model: "gpt-test",
        input: [
            { type: "message", role: "user", content: [{ type: "input_text", text: "go" }], id: "msg_u1" },
            { type: "reasoning", id: "rs_1", summary: [] },
            { type: "function_call", call_id: "c1", name: "shell", arguments: "{}", id: "fc_1" },
            { type: "function_call_output", call_id: "c1", output: "done", id: "fco_1" },
        ],
    };
    const projection = responsesToCore(body);
    assert.deepEqual(extractResponsesWireIds(body.input, projection.msgs), ["msg_u1", "rs_1", "fc_1", "fco_1"]);
});

test("REAL projection — a group with no usable id degrades the whole turn (all-or-nothing)", () => {
    const body = {
        model: "gpt-test",
        input: [
            { type: "message", role: "user", content: [{ type: "input_text", text: "go" }], id: "msg_u1" },
            { type: "message", role: "user", content: [{ type: "input_text", text: "no id here" }] },
        ],
    };
    const projection = responsesToCore(body);
    assert.equal(extractResponsesWireIds(body.input, projection.msgs), undefined);
});
