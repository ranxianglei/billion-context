// #9041 — the client-side half of the wire anchor: since #9041 the server
// appends \x3cbili-anchor rid="N"\x3e to the END of every booked reply
// (#9036: a reply ending on a tool-call / reasoning part carries no res tag),
// and the client's full→incremental cut must fork at the SAME marker instead
// of the stale res tag. Pins:
//   - findLastAnchorIndex: role gate, strict rendered form, last-wins;
//   - pickCutIndex: cuts by the wire anchor ONLY (res-tag fallback retired,
//     #9036/rule 0) — no anchor → -1 (ship the full branch);
//   - attach() cutting at the anchor on a tool-call-ending reply — the #9036
//     client-channel regression (the cut must NOT stick on the last TEXT row).
//
// In test source the angle brackets are hex-escaped per AGENTS.md KDD 2
// (\x3c / \x3e), as in the server-side egress-anchor-9036 tests.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { findLastAnchorIndex, pickCutIndex } from "../src/agent/envelope-client.ts";
import { createEnvelopeAttach } from "../src/agent/envelope-attach.ts";

const LT = "\x3c";
const GT = "\x3e";
const bslash = String.fromCharCode(92);

/** The strict rendered anchor form (#9041) exactly as the server mints it. */
const anchor = (rid: number) => `${LT}bili-anchor rid="${rid}"${GT}${LT}/bili-anchor${GT}`;
/** The server's record-time reply tag as it rides a text element (dir="res"). */
const resTag = (rid: string) => `${LT}acp dir="res" tokens="2" type="text"${GT}${rid}${LT}/acp${GT}`;

// ── findLastAnchorIndex: the client twin of the probe's anchor selection ──

test("openai: finds the anchor at the end of the last assistant reply", () => {
    const conv = [
        { role: "user", content: "hi" },
        { role: "assistant", content: `hello ${anchor(5)}` },
    ];
    assert.equal(findLastAnchorIndex(conv, "openai"), 1);
});

test("openai: a tool-call-ending reply — the anchor rides a text block beside tool_calls (#9036 shape)", () => {
    const A2 = {
        role: "assistant",
        content: [{ type: "text", text: anchor(7) }],
        tool_calls: [{ id: "call_1", type: "function", function: { name: "search", arguments: "{}" } }],
    };
    const conv = [
        { role: "user", content: "do the thing" },
        A2,
    ];
    assert.equal(findLastAnchorIndex(conv, "openai"), 1);
    // The stale res tag sits on an EARLIER text reply — the anchor still wins
    // (the res-tag fallback is retired; only the anchor is a cut point).
    const conv2 = [
        { role: "assistant", content: `${resTag("m00002")}earlier text` },
        A2,
    ];
    assert.equal(pickCutIndex(conv2, "openai"), 1);
});

test("openai: finds the anchor in a non-leading text block of a content array", () => {
    const conv = [{ role: "assistant", content: [{ type: "text", text: "done" }, { type: "text", text: anchor(3) }] }];
    assert.equal(findLastAnchorIndex(conv, "openai"), 0);
});

test("google wire: role=model parts carry the anchor", () => {
    const conv = [
        { role: "user", parts: [{ text: "hi" }] },
        { role: "model", parts: [{ text: "ok" }, { text: anchor(5) }] },
    ];
    assert.equal(findLastAnchorIndex(conv, "google"), 1);
});

test("responses wire: a message item with output_text carries the anchor", () => {
    const conv = [
        { role: "user", content: "hi" },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: anchor(9) }] },
    ];
    assert.equal(findLastAnchorIndex(conv, "responses"), 1);
});

test("google wire: a functionResponse part carries the compress receipt anchor (#9076)", () => {
    // The compress receipt is a tool result; on google it rides a user-side
    // functionResponse part (jsonValue wraps the plain receipt text as
    // {output: text}), so the anchor sits in response.output.
    const conv = [
        { role: "user", parts: [{ text: "hi" }] },
        { role: "user", parts: [{ functionResponse: { name: "compress", response: { output: `folded ${anchor(7)}` } } }] },
    ];
    assert.equal(findLastAnchorIndex(conv, "google"), 1);
});

test("responses wire: a function_call_output item carries the compress receipt anchor (#9076)", () => {
    // The compress receipt is a tool result; on responses it rides a
    // function_call_output item (no role/content; the anchor is in `output`).
    const conv = [
        { type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] },
        { type: "function_call_output", call_id: "c1", output: `folded ${anchor(7)}` },
    ];
    assert.equal(findLastAnchorIndex(conv, "responses"), 1);
});

test("google wire: a bare-text user part quoting the anchor is never the cut (#9076)", () => {
    // The functionResponse gate must NOT widen to bare-text user parts: a
    // quote of the anchor in a user text part stays plain text (the model
    // reply at index 0 is the cut, not the user quote at index 1).
    const conv = [
        { role: "model", parts: [{ text: `real ${anchor(7)}` }] },
        { role: "user", parts: [{ text: `look: ${anchor(7)}` }] },
    ];
    assert.equal(findLastAnchorIndex(conv, "google"), 0);
});

test("role gate: an anchor quoted into a USER element is plain text, never the cut", () => {
    const conv = [
        { role: "assistant", content: `real ${anchor(5)}` },
        { role: "user", content: `look: ${anchor(5)}` },
    ];
    assert.equal(findLastAnchorIndex(conv, "openai"), 0);
});

test("role gate: the role must match the wire (google wants model, others assistant)", () => {
    const conv = [{ role: "model", parts: [{ text: anchor(5) }] }];
    assert.equal(findLastAnchorIndex(conv, "google"), 0);
    assert.equal(findLastAnchorIndex(conv, "openai"), -1);
    const conv2 = [{ role: "assistant", content: anchor(5) }];
    assert.equal(findLastAnchorIndex(conv2, "openai"), 0);
    assert.equal(findLastAnchorIndex(conv2, "google"), -1);
});

test("last wins: the newest anchor element is the ledger's real last row", () => {
    const conv = [
        { role: "assistant", content: anchor(5) },
        { role: "user", content: "more" },
        { role: "assistant", content: anchor(9) },
    ];
    assert.equal(findLastAnchorIndex(conv, "openai"), 2);
});

test("strict form: look-alikes are plain text and never a cut point", () => {
    const lookAlikes = [
        `${LT}bili-anchor rid="5"${GT}`,                                // no close tag
        `${LT}bili-anchor extra="1" rid="5"${GT}${LT}/bili-anchor${GT}`, // foreign attr
        `${LT}bili-anchor  rid="5"${GT}${LT}/bili-anchor${GT}`,        // double space
        `${LT}bili-anchor rid="abc"${GT}${LT}/bili-anchor${GT}`,       // non-numeric rid
        `${LT}bili-anchor rid="1234567890123456"${GT}${LT}/bili-anchor${GT}`, // 16 digits (> 15)
        `${LT}BILI-ANCHOR rid="5"${GT}${LT}/BILI-ANCHOR${GT}`,         // wrong case
        `${LT}bili-anchor rid=${bslash}"5${bslash}"${GT}${LT}/bili-anchor${GT}`, // the true wire-escaped form (backslash-quote on BOTH sides — the raw-wire spelling inside a JSON string); parsed text never carries backslashes, so a literal one here means double-encoded/quoted content
        anchor(5).slice(0, -1),                                           // partial (close tag truncated)
    ];
    for (const text of lookAlikes) {
        const conv = [{ role: "assistant", content: text }];
        assert.equal(findLastAnchorIndex(conv, "openai"), -1, "rejected: " + JSON.stringify(text));
    }
    // Sanity: the real form itself matches (the loop above rejects look-alikes, not the form).
    assert.ok(findLastAnchorIndex([{ role: "assistant", content: anchor(5) }], "openai") === 0);
});

test("skips non-object elements without crashing", () => {
    const conv = [null, "string", { role: "assistant", content: anchor(5) }, 42];
    assert.equal(findLastAnchorIndex(conv, "openai"), 2);
});

// ── pickCutIndex: cuts by the wire anchor ONLY (res-tag fallback retired) ──

test("pickCutIndex: anchor only → the anchor element", () => {
    const conv = [
        { role: "user", content: "hi" },
        { role: "assistant", content: `reply ${anchor(2)}` },
    ];
    assert.equal(pickCutIndex(conv, "openai"), 1);
});

test("pickCutIndex: res tag only (no anchor) → -1, ship the FULL branch (res-tag fallback retired)", () => {
    const conv = [
        { role: "user", content: "hi" },
        { role: "assistant", content: `${resTag("m00002")}reply` },
        { role: "user", content: "next" },
    ];
    assert.equal(findLastAnchorIndex(conv, "openai"), -1);
    assert.equal(pickCutIndex(conv, "openai"), -1, "no anchor → no cut; the res tag is NOT a fallback cut point");
});

test("pickCutIndex: a text reply carrying both res tag and anchor → cuts at the anchor (res tag ignored)", () => {
    const conv = [
        { role: "assistant", content: `${resTag("m00003")}text reply ${anchor(3)}` },
    ];
    assert.equal(pickCutIndex(conv, "openai"), 0);
});

test("pickCutIndex: res tag LATER than the anchor → the anchor wins (res-tag fallback retired)", () => {
    const conv = [
        { role: "assistant", content: `reply ${anchor(5)}` },
        { role: "user", content: "continue" },
        { role: "assistant", content: `${resTag("m00006")}interrupted row` },
    ];
    assert.equal(findLastAnchorIndex(conv, "openai"), 0);
    assert.equal(pickCutIndex(conv, "openai"), 0, "the later res tag is NOT a fallback cut point — the anchor holds");
});

test("pickCutIndex: neither marker → -1 (ship the FULL conversation)", () => {
    const conv = [{ role: "user", content: "hi" }];
    assert.equal(pickCutIndex(conv, "openai"), -1);
});

// ── attach(): the shared SDK cut (dsh / opencode V1+V2 / pi / omp all ride it) ──

const XDG_KEYS = ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"] as const;

function saveEnv(): Record<string, string | undefined> {
    const saved: Record<string, string | undefined> = {};
    for (const k of XDG_KEYS) saved[k] = process.env[k];
    return saved;
}
function restoreEnv(saved: Record<string, string | undefined>): void {
    for (const k of XDG_KEYS) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k]!;
    }
}
function armEgress(dir: string): void {
    for (const k of XDG_KEYS) process.env[k] = dir;
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
}

test("attach(): a tool-call-ending reply with an anchor cuts at the anchor, NOT the stale res tag (#9036 client channel)", () => {
    const dir = mkdtempSync(join(tmpdir(), "client-anchor-1-"));
    const saved = saveEnv();
    test.after(() => { rmSync(dir, { recursive: true, force: true }); restoreEnv(saved); });
    armEgress(dir);

    const sdk = createEnvelopeAttach();
    // [system, u1, a1(res-tagged TEXT reply — the stale cut point), a2(tool-call reply
    // with the #9041 anchor and NO res tag — the ledger's real last row), u2].
    const SYS = { role: "system", content: "you are t" };
    const U1 = { role: "user", content: "hi" };
    const A1 = { role: "assistant", content: `${resTag("m00002")}here you go` };
    const A2 = {
        role: "assistant",
        content: [{ type: "text", text: anchor(3) }],
        tool_calls: [{ id: "call_1", type: "function", function: { name: "search", arguments: "{}" } }],
    };
    const U2 = { role: "user", content: "thanks" };
    const out = sdk.attach({ model: "gpt-test", stream: false, messages: [SYS, U1, A1, A2, U2] }, "sess-1", () => undefined) as Record<string, unknown>;
    assert.ok(out !== undefined, "gate on + sid → shaped body");
    // Cut at A2 (index 3) with the leading system run preserved: [SYS, A2, U2]. The OLD
    // res-tag-only cut (index 2) would have re-sent A1 — the stale prefix — every turn.
    assert.deepEqual(out.messages, [SYS, A2, U2], "cut at the anchor element, stale res-tag prefix dropped");
    assert.equal(sdk.lastBail, "");
});

test("attach(): an anchor quoted into a user message is not the cut point (role gate)", () => {
    const dir = mkdtempSync(join(tmpdir(), "client-anchor-2-"));
    const saved = saveEnv();
    test.after(() => { rmSync(dir, { recursive: true, force: true }); restoreEnv(saved); });
    armEgress(dir);

    const sdk = createEnvelopeAttach();
    const SYS = { role: "system", content: "you are t" };
    const U1 = { role: "user", content: "hi" };
    const A1 = { role: "assistant", content: `done ${anchor(2)}` };
    const U2 = { role: "user", content: `you said: ${anchor(2)} — again?` };
    const U3 = { role: "user", content: "yes" };
    const out = sdk.attach({ model: "gpt-test", messages: [SYS, U1, A1, U2, U3] }, "sess-2", () => undefined) as Record<string, unknown>;
    assert.ok(out !== undefined);
    // The cut stays at A1 (index 2) — the user element quoting the anchor (index 3) is
    // plain text. A role-gate miss would cut at U2 and drop A1.
    assert.deepEqual(out.messages, [SYS, A1, U2, U3]);
    assert.equal(sdk.lastBail, "");
});

test("attach(): res-tag-only conversation → ships the FULL branch (res-tag fallback retired, #9036)", () => {
    const dir = mkdtempSync(join(tmpdir(), "client-anchor-3-"));
    const saved = saveEnv();
    test.after(() => { rmSync(dir, { recursive: true, force: true }); restoreEnv(saved); });
    armEgress(dir);

    const sdk = createEnvelopeAttach();
    const SYS = { role: "system", content: "you are t" };
    const U1 = { role: "user", content: "hi" };
    const A1 = { role: "assistant", content: `${resTag("m00002")}hello` };
    const U2 = { role: "user", content: "follow-up" };
    const out = sdk.attach({ model: "gpt-test", messages: [SYS, U1, A1, U2] }, "sess-3", () => undefined) as Record<string, unknown>;
    assert.ok(out !== undefined);
    assert.deepEqual(out.messages, [SYS, U1, A1, U2], "no anchor → full branch; the res tag is not a fallback cut");
    assert.equal(sdk.lastBail, "");
});

test("attach(): google wire cuts contents at the model-role anchor", () => {
    const dir = mkdtempSync(join(tmpdir(), "client-anchor-4-"));
    const saved = saveEnv();
    test.after(() => { rmSync(dir, { recursive: true, force: true }); restoreEnv(saved); });
    armEgress(dir);

    const sdk = createEnvelopeAttach();
    const conv = [
        { role: "user", parts: [{ text: "hi" }] },
        { role: "model", parts: [{ text: "ok" }, { text: anchor(2) }] },
        { role: "user", parts: [{ text: "next" }] },
    ];
    const out = sdk.attach({ model: "gemini-test", contents: conv }, "sess-4", () => undefined) as Record<string, unknown>;
    assert.ok(out !== undefined);
    // google carries no leading system run inside contents → cut at index 1.
    assert.deepEqual(out.contents, [conv[1], conv[2]]);
    assert.equal(sdk.lastBail, "");
});

test("attach(): responses wire cuts input at the assistant message item carrying the anchor", () => {
    const dir = mkdtempSync(join(tmpdir(), "client-anchor-5-"));
    const saved = saveEnv();
    test.after(() => { rmSync(dir, { recursive: true, force: true }); restoreEnv(saved); });
    armEgress(dir);

    const sdk = createEnvelopeAttach();
    const input = [
        { role: "user", content: "hi" },
        { type: "function_call", call_id: "c1", name: "search", arguments: "{}" },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: anchor(2) }] },
        { role: "user", content: "next" },
    ];
    const out = sdk.attach({ model: "gpt-test", input }, "sess-5", () => undefined) as Record<string, unknown>;
    assert.ok(out !== undefined);
    // No leading system/developer run in input → cut at index 2 (the anchor message item).
    assert.deepEqual(out.input, [input[2], input[3]]);
    assert.equal(sdk.lastBail, "");
});

test("attach(): anthropic wire preserves the top-level system field and cuts messages at the anchor", () => {
    const dir = mkdtempSync(join(tmpdir(), "client-anchor-6-"));
    const saved = saveEnv();
    test.after(() => { rmSync(dir, { recursive: true, force: true }); restoreEnv(saved); });
    armEgress(dir);

    const sdk = createEnvelopeAttach();
    // anthropic carries the system prompt in a TOP-LEVEL field (not inside messages) —
    // the `{ ...rest }` spread must preserve it while messages is re-cut, and the
    // leading-system-run helper must contribute 0 (the anthropic branch, otherwise
    // untested end-to-end).
    const U1 = { role: "user", content: "hi" };
    const A1 = { role: "assistant", content: [{ type: "text", text: `done ${anchor(2)}` }] };
    const U2 = { role: "user", content: "next" };
    const out = sdk.attach({ model: "claude-test", system: "you are t", messages: [U1, A1, U2] }, "sess-6", () => undefined) as Record<string, unknown>;
    assert.ok(out !== undefined);
    assert.equal(out.system, "you are t", "top-level system field preserved through the re-cut");
    assert.deepEqual(out.messages, [A1, U2], "messages cut at the anchor element");
    assert.equal(sdk.lastBail, "");
});
