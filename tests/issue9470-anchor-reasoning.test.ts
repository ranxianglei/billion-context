// #9470 — the #9036 wire anchor rides the REASONING channel: OpenCode renders
// reasoning folded, so the anchor no longer interleaves with the client's
// tool-call grouping (a text-block anchor did — it surfaced as a separate
// visible entry between tool calls and broke the auto-fold). The anchor stays
// at the END of the reply (the incremental-parse fork point, #9036); only its
// carrier moved. Pins, per wire:
//   - probe: the anchor element is accepted on every reasoning carrier
//     (the responses reasoning item has NO role — the type gate is the only
//     thing that can accept it);
//   - full-parse strip: bili's own UNSIGNED reasoning carriers get an
//     anchor-only strip + splice-when-empty; SIGNED carriers ride byte-for-byte
//     (KDD #10 — signature-verified thinking is never rewritten);
//   - client cut finder: findLastAnchorIndex/pickCutIndex see the anchor on
//     thinking / reasoning_content / reasoning-item / thought-part carriers;
//   - adapter-responses: buildReasoningItemSequence's six-event SSE shape.
//
// In test source the angle brackets are hex-escaped per AGENTS.md KDD 2
// (\x3c / \x3e), as in the server-side egress-anchor-9036 tests.

import { test } from "node:test";
import assert from "node:assert/strict";
import { renderAnchorTag } from "../src/server/egress-anchor.ts";
import { probeIncrResend, type IncrGate } from "../src/server/egress-incremental.ts";
import { stripRawStage } from "../src/marker/engine.ts";
import { appendAnchorToWire } from "../src/server/acp-tag-wire.ts";
import { findLastAnchorIndex, pickCutIndex } from "../src/agent/envelope-client.ts";
import { buildReasoningItemSequence, createResponsesAdapter } from "../src/loop/adapter-responses.ts";

const LT = "\x3c";
const GT = "\x3e";
/** The strict rendered anchor form (#9036) exactly as the server mints it. */
const anchor = (rid: number) => renderAnchorTag(rid);
const baseGate = (over: Partial<IncrGate> = {}): IncrGate => ({
    protocol: "openai",
    hasIdentity: true,
    pfOwned: false,
    responsesCompact: false,
    ...over,
});

// ─── A. the probe: the anchor element on every wire's reasoning carrier ─────

test("probe: the anchor element is accepted on every wire's reasoning carrier (#9470)", () => {
    // responses — a bare reasoning item has NO role: the type gate
    // (anchorElementIsServerReply) is the only thing that can accept it.
    const responses = JSON.stringify({ model: "test-model", input: [
        { role: "user", content: "hello" },
        { type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: anchor(5) }] },
        { role: "user", content: "tool result" },
    ] });
    const rr = probeIncrResend({ gate: baseGate({ protocol: "responses" }), bodyText: responses, gateOn: true });
    assert.ok(rr !== null, "responses reasoning-item anchor: hit expected");
    assert.equal(rr.hit.anchorRid, 5);
    assert.equal(rr.hit.anchorIndex, 1);
    // anthropic — unsigned thinking block inside the assistant message (the
    // role gate passes; the anchor rides the block's .thinking).
    const anthropic = JSON.stringify({ model: "test-model", max_tokens: 64, messages: [
        { role: "user", content: [{ type: "text", text: "hello" }] },
        { role: "assistant", content: [{ type: "thinking", thinking: anchor(5) }] },
        { role: "user", content: [{ type: "text", text: "tool result" }] },
    ] });
    const ra = probeIncrResend({ gate: baseGate({ protocol: "anthropic" }), bodyText: anthropic, gateOn: true });
    assert.ok(ra !== null, "anthropic thinking-block anchor: hit expected");
    assert.equal(ra.hit.anchorRid, 5);
    // openai — message-level reasoning_content (role gate passes).
    const openai = JSON.stringify({ model: "test-model", messages: [
        { role: "user", content: "hello" },
        { role: "assistant", content: "reply", reasoning_content: anchor(5) },
        { role: "user", content: "tool result" },
    ] });
    const ro = probeIncrResend({ gate: baseGate(), bodyText: openai, gateOn: true });
    assert.ok(ro !== null, "openai reasoning_content anchor: hit expected");
    assert.equal(ro.hit.anchorRid, 5);
    // google — thought part inside the model content (role gate passes).
    const google = JSON.stringify({ model: "test-model", contents: [
        { role: "user", parts: [{ text: "hello" }] },
        { role: "model", parts: [{ text: anchor(5), thought: true }] },
        { role: "user", parts: [{ text: "tool result" }] },
    ] });
    const rg = probeIncrResend({ gate: baseGate({ protocol: "google" }), bodyText: google, gateOn: true });
    assert.ok(rg !== null, "google thought-part anchor: hit expected");
    assert.equal(rg.hit.anchorRid, 5);
});

// ─── B. the full-parse strip: reasoning carriers ────────────────────────────

test("strip: anthropic — unsigned thinking carrier gets the anchor-only strip; signed rides byte-for-byte (#9470)", () => {
    const A = anchor(7);
    {
        // anchor-only unsigned thinking block → spliced whole (an
        // anchor-less empty unsigned block is invalid upstream).
        const body = { messages: [{ role: "assistant", content: [
            { type: "thinking", thinking: A },
            { type: "text", text: "reply" },
        ] }] };
        stripRawStage(body, "anthropic");
        assert.deepEqual(body.messages[0].content, [{ type: "text", text: "reply" }], "anchor-only unsigned thinking block spliced out");
    }
    {
        // mixed unsigned thinking → anchor-only strip keeps the prose.
        const body = { messages: [{ role: "assistant", content: [
            { type: "thinking", thinking: `hmm${A}` },
        ] }] };
        stripRawStage(body, "anthropic");
        assert.equal(body.messages[0].content[0].thinking, "hmm", "anchor stripped from mixed thinking");
    }
    {
        // SIGNED thinking rides byte-for-byte (KDD #10): its text lives in
        // .thinking under a signature — any rewrite desyncs text from
        // signature. An anchor-shaped match inside is a look-alike the
        // probe's gates reject, never rewritten here.
        const body = { messages: [{ role: "assistant", content: [
            { type: "thinking", thinking: `signed${A}`, signature: "sig123" },
        ] }] };
        stripRawStage(body, "anthropic");
        assert.equal(body.messages[0].content[0].thinking, `signed${A}`, "signed thinking byte-intact");
        assert.equal(body.messages[0].content[0].signature, "sig123", "signature untouched");
    }
    {
        // look-alike in an unsigned block rides byte-intact (strict form only).
        const look = `${LT}bili-anchor rid="7" extra="1"${GT}${LT}/bili-anchor${GT}`;
        const body = { messages: [{ role: "assistant", content: [
            { type: "thinking", thinking: look },
        ] }] };
        stripRawStage(body, "anthropic");
        assert.equal(body.messages[0].content[0].thinking, look, "look-alike byte-intact");
    }
    {
        // text block anchor strip — pre-existing behavior, still pinned.
        const body = { messages: [{ role: "assistant", content: [
            { type: "text", text: `reply${A}` },
        ] }] };
        stripRawStage(body, "anthropic");
        assert.equal(body.messages[0].content[0].text, "reply");
    }
});

test("strip: openai — message-level reasoning_content (#9470)", () => {
    const A = anchor(7);
    {
        // anchor-only reasoning_content → field DELETED: the kernel maps a
        // present-but-empty reasoning_content to blankEcho/reasoningPresent
        // (kernel/src/wire/openai.ts), which would drift the echoed core off
        // the frozen ledger row. Deleting restores the pre-#9470 echo shape.
        const body = { messages: [{ role: "assistant", content: "reply", reasoning_content: A }] };
        stripRawStage(body, "openai");
        assert.equal("reasoning_content" in body.messages[0], false, "anchor-only reasoning_content deleted");
    }
    {
        const body = { messages: [{ role: "assistant", content: "reply", reasoning_content: `think${A}` }] };
        stripRawStage(body, "openai");
        assert.equal(body.messages[0].reasoning_content, "think", "anchor stripped from mixed reasoning_content");
    }
    {
        // an ALREADY-empty reasoning_content is the #9176 blankEcho signal —
        // not ours to reclaim, left untouched.
        const body = { messages: [{ role: "assistant", content: "reply", reasoning_content: "" }] };
        stripRawStage(body, "openai");
        assert.equal(body.messages[0].reasoning_content, "", "pre-existing empty reasoning_content untouched");
    }
});

test("strip: google — unsigned thought parts; signed thoughtSignature rides byte-for-byte (#9470)", () => {
    const A = anchor(7);
    {
        const body = { contents: [{ role: "model", parts: [{ text: A, thought: true }, { text: "reply" }] }] };
        stripRawStage(body, "google");
        assert.deepEqual(body.contents[0].parts, [{ text: "reply" }], "anchor-only thought part spliced out");
    }
    {
        const body = { contents: [{ role: "model", parts: [{ text: `hmm${A}`, thought: true }] }] };
        stripRawStage(body, "google");
        assert.equal(body.contents[0].parts[0].text, "hmm", "anchor stripped from mixed thought part");
    }
    {
        // KDD #10 / #1960: a SIGNED thought part rides byte-for-byte —
        // upstream Gemini thought parts always carry thoughtSignature.
        const body = { contents: [{ role: "model", parts: [{ text: `signed${A}`, thought: true, thoughtSignature: "ts1" }] }] };
        stripRawStage(body, "google");
        assert.equal(body.contents[0].parts[0].text, `signed${A}`, "signed thought part byte-intact");
        assert.equal(body.contents[0].parts[0].thoughtSignature, "ts1", "thoughtSignature untouched");
    }
});

test("strip: responses — reasoning items; message items keep the text strip (#9470)", () => {
    const A = anchor(7);
    {
        // anchor-only summary → the whole item is spliced (an anchor-less
        // empty reasoning item serves nothing).
        const body = { input: [
            { role: "user", content: "hello" },
            { type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: A }] },
            { role: "user", content: "tool result" },
        ] };
        stripRawStage(body, "responses");
        assert.deepEqual(body.input.map((r: Record<string, unknown>) => r.type ?? r.role), ["user", "user"], "anchor-only reasoning item spliced out");
    }
    {
        const body = { input: [
            { type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: `think${A}` }] },
        ] };
        stripRawStage(body, "responses");
        assert.equal(body.input[0].summary[0].text, "think", "anchor stripped from mixed summary");
    }
    {
        // message item output_text strip — pre-existing behavior, still pinned.
        const body = { input: [
            { role: "assistant", type: "message", content: [{ type: "output_text", text: `reply${A}` }] },
        ] };
        stripRawStage(body, "responses");
        assert.equal(body.input[0].content[0].text, "reply");
    }
});

// ─── C. the client cut finder: reasoning carriers ───────────────────────────

test("client cut finder: the anchor is seen on every wire's reasoning carrier (#9470)", () => {
    {
        // anthropic — thinking block.
        const conv = [
            { role: "user", content: "hi" },
            { role: "assistant", content: [{ type: "thinking", thinking: `hmm${anchor(7)}` }] },
        ];
        assert.equal(findLastAnchorIndex(conv, "anthropic"), 1, "thinking-block anchor found");
        assert.equal(pickCutIndex(conv, "anthropic"), 1, "cut by the wire anchor only");
    }
    {
        // openai — message-level reasoning_content.
        const conv = [
            { role: "user", content: "hi" },
            { role: "assistant", content: "hello", reasoning_content: anchor(9) },
        ];
        assert.equal(findLastAnchorIndex(conv, "openai"), 1, "reasoning_content anchor found");
    }
    {
        // responses — bare reasoning item (no role: the type gate accepts it).
        const conv = [
            { role: "user", content: "hi" },
            { type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: anchor(3) }] },
        ];
        assert.equal(findLastAnchorIndex(conv, "responses"), 1, "reasoning-item anchor found");
    }
    {
        // google — thought part (bare {text} parts were already visible;
        // the thought gate must NOT hide the anchor).
        const conv = [
            { role: "user", parts: [{ text: "hi" }] },
            { role: "model", parts: [{ text: anchor(4), thought: true }] },
        ];
        assert.equal(findLastAnchorIndex(conv, "google"), 1, "thought-part anchor found");
    }
    {
        // a look-alike is still NOT an anchor (strict form, fail closed).
        const conv = [
            { role: "user", content: "hi" },
            { role: "assistant", content: "hello", reasoning_content: `${LT}bili-anchor rid="9" extra="1"${GT}${LT}/bili-anchor${GT}` },
        ];
        assert.equal(findLastAnchorIndex(conv, "openai"), -1, "look-alike reasoning_content: full branch");
    }
});

// ─── D. adapter-responses: the reasoning-item SSE sequence ──────────────────

test("adapter-responses: buildReasoningItemSequence emits the six-event reasoning-summary lifecycle (#9470)", () => {
    const text = anchor(5);
    const wire = buildReasoningItemSequence("rs_bili-anchor_1", 2, text).toString("utf8");
    const events = wire.split("\n\n").filter((s) => s.length > 0).map((block) => {
        const dataLine = block.split("\n").find((l) => l.startsWith("data: "));
        assert.ok(dataLine, `event block has a data line: ${block}`);
        return JSON.parse(dataLine!.slice(6));
    });
    assert.deepEqual(events.map((e: Record<string, unknown>) => e.type), [
        "response.output_item.added",
        "response.reasoning_summary_part.added",
        "response.reasoning_summary_text.delta",
        "response.reasoning_summary_text.done",
        "response.reasoning_summary_part.done",
        "response.output_item.done",
    ], "the reasoning-summary lifecycle, in order");
    assert.equal(events[0].item.type, "reasoning");
    assert.equal(events[0].item.id, "rs_bili-anchor_1");
    assert.deepEqual(events[0].item.summary, [], "the added item carries an empty summary");
    assert.equal(events[0].output_index, 2);
    assert.equal(events[1].part.type, "summary_text");
    assert.equal(events[1].summary_index, 0);
    assert.equal(events[1].item_id, "rs_bili-anchor_1");
    assert.equal(events[2].delta, text, "the anchor rides the summary text delta");
    assert.equal(events[3].text, text);
    assert.deepEqual(events[4].part, { type: "summary_text", text });
    assert.deepEqual(events[5].item, { type: "reasoning", id: "rs_bili-anchor_1", summary: [{ type: "summary_text", text }] }, "the done item carries the whole summary");
    // emitReasoning is a REQUIRED interface member now (#9470 rule 0: no
    // silent anchor loss) — every adapter, responses included, has it.
    assert.equal(typeof createResponsesAdapter().emitReasoning, "function");
});

// ===================== review round 2: MAJOR-1 =====================

test("appendAnchorToWire openai: refuses to merge the anchor into an EMPTY reasoning_content (#9470 review MAJOR-1)", () => {
    const anchor = renderAnchorTag(5);
    // A booked reply whose kernel render carries reasoning_content:"" (the
    // blankEcho provenance — kernel/src/wire/openai.ts re-emits the key for
    // strict-echo thinking models, which reject the key's absence, not its
    // emptiness). Merging ""+anchor would collapse into an anchor-only field;
    // the full-parse strip walk cannot then tell "anchor-only from an absent
    // field" from "was empty, anchor merged in" and deletes it — the echo
    // loses reasoningPresent:true, diverges from the frozen ledger row, and
    // the armed U-gate hard-500s the turn. The append must SKIP instead: an
    // anchor-less reply degrades to the tested anchor-less full-parse path
    // (#9359) — rule-0 degradation, never a merge that corrupts the ledger.
    const json = { choices: [{ message: { role: "assistant", content: "hi", reasoning_content: "" } }] };
    assert.equal(appendAnchorToWire(json, "openai", anchor), false, "empty rc: the append is refused");
    assert.equal((json.choices![0]!.message as Record<string, unknown>).reasoning_content, "", "the empty field stays byte-identical — no merge, no corruption");
    // The full-parse strip walk leaves the untouched "" alone (nothing to
    // strip): the echo keeps its blankEcho provenance (reasoningPresent:true)
    // and matches the booked row — no U op, no fault.
    const echo = { messages: [{ role: "assistant", content: "hi", reasoning_content: "" }] };
    stripRawStage(echo, "openai");
    assert.equal((echo.messages![0] as Record<string, unknown>).reasoning_content, "", "strip leaves the host's empty field untouched");
    // Contrast: a NON-EMPTY rc merges — the anchor is identifiable inside
    // text and the strip removes exactly it.
    const j2 = { choices: [{ message: { role: "assistant", content: "hi", reasoning_content: "think" } }] };
    assert.equal(appendAnchorToWire(j2, "openai", anchor), true);
    assert.equal((j2.choices![0]!.message as Record<string, unknown>).reasoning_content, "think" + anchor);
    // Contrast: null/absent rc gets a fresh field — the #9036 tool-call shape.
    const j3 = { choices: [{ message: { role: "assistant", content: null, reasoning_content: null } }] };
    assert.equal(appendAnchorToWire(j3, "openai", anchor), true);
    assert.equal((j3.choices![0]!.message as Record<string, unknown>).reasoning_content, anchor);
});
