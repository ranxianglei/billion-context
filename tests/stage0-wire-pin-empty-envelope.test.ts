// 2026-12-15 eg-profile field repro (ses_d88a8998affe7OIPly03Zh3Oy3,
// egress_identity 400 on the continuation turn): an opencode V2 turn whose
// assistant element splits (text + tool_calls → 2+ cores sharing one
// wireIndex) AND whose tool-result elements ride the envelope as "" (§14 —
// no host id). f93c3ad94 threaded `allowEmpty` through the per-core pin
// path and the envelope parser but missed the WIRE-form validator:
// validateWireMsgIds rejected "" (bad-entry) → the whole pin degraded to
// content-derived h_ ids → the egress gate 400'd the turn (egress_identity).
// Pinned here at the runStage0 seam (the production path the openai lane
// actually runs), not just the validator unit.
import { test } from "node:test";
import assert from "node:assert/strict";
import { runStage0 } from "../src/snapshot/stage0.ts";
import type { BiliMessage } from "acp-kernel/wire";

const core = (id: string, wireIndex: number, extra: Partial<BiliMessage> = {}): BiliMessage =>
    ({ id, role: "user", contentType: "text", text: `t-${id}`, wireIndex, ...extra }) as BiliMessage;

const STAGE0_BASE = { lane: "openai", incomingSeqs: null, log: () => {} } as const;

/** 4 wire elements → 5 cores: element 1 (assistant) splits into [text, tool_call];
 *  elements 2-3 are tool results with no host id (they ride as ""). */
const splitFieldMsgs = (): BiliMessage[] => [
    core("h_u", 0),
    core("h_a", 1, { role: "assistant", contentType: "text", text: "a0" }),
    core("h_a2", 1, { role: "assistant", contentType: "tool-call", text: '{"x":1}', toolCallId: "tc1", toolName: "f" }),
    core("h_t1", 2, { role: "tool", contentType: "tool-result", toolCallId: "tc1", text: "ok" }),
    core("h_t2", 3, { role: "tool", contentType: "tool-result", toolCallId: "tc2", text: "ok" }),
];

test("runStage0: split element + \"\" tool-result entries pin instead of degrading to h_ (eg-profile repro)", () => {
    const msgs = splitFieldMsgs();
    // Envelope create-form ids: one host msgid per WIRE element; the
    // id-less tool results ride as "" (§14).
    const r = runStage0({
        sessionId: "ses_fieldrepro",
        msgs,
        incomingMsgIds: ["msg_u", "msg_a", "", ""],
        pluginMode: true,
        convBound: true,
        ...STAGE0_BASE,
    });
    assert.ok(r.pinned, "the pin must not degrade");
    assert.deepEqual(r.pinned.map((m) => m.id), ["msg_u", "msg_a", "msg_a#p1", "", ""]);
    // The egress gate's precondition: no content-derived h_ id survives pinning.
    for (const m of r.pinned) assert.ok(!/^h_/.test(m.id), `no content-derived id survives: ${m.id}`);
    // Pinning copies — the source messages keep their derived ids.
    assert.deepEqual(msgs.map((m) => m.id), ["h_u", "h_a", "h_a2", "h_t1", "h_t2"]);
});

test("runStage0: the 1:1 form with \"\" entries pins too (the per-core path f93c3ad94 already fixed)", () => {
    // 4 elements → 4 cores (no split): the per-core validateMsgIds path.
    const msgs = [
        core("h_u", 0),
        core("h_a", 1, { role: "assistant", contentType: "text", text: "a0" }),
        core("h_t1", 2, { role: "tool", contentType: "tool-result", toolCallId: "tc1", text: "ok" }),
        core("h_t2", 3, { role: "tool", contentType: "tool-result", toolCallId: "tc2", text: "ok" }),
    ];
    const r = runStage0({
        sessionId: "ses_fieldrepro2",
        msgs,
        incomingMsgIds: ["msg_u", "msg_a", "", ""],
        pluginMode: true,
        convBound: true,
        ...STAGE0_BASE,
    });
    assert.ok(r.pinned, "the pin must not degrade");
    assert.deepEqual(r.pinned.map((m) => m.id), ["msg_u", "msg_a", "", ""]);
});
