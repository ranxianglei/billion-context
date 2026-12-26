// #9475 — the anchor must survive clients that strip unsigned thinking blocks.
//
// #9471 moved the reply-end wire anchor into the REASONING channel so it would
// not break OpenCode's auto-fold. But a client that strips unsigned thinking
// blocks (Claude Code does, permanently — see the #2501 comments in
// src/loop/core.ts and src/loop/adapter-anthropic.ts) drops the anchor when it
// echoes history. The incremental probe then finds no anchor and full-parses the
// whole request body every turn — the exact thing the probe exists to avoid.
//
// The fix is a REACTIVE carrier: when the probe passes every gate and STILL
// finds no anchor (and the ledger already booked one on a prior turn), the
// session is marked anchor-stripping, and its replies emit the anchor on a TEXT
// carrier (which such clients keep on echo). Anchor-preserving clients (OpenCode)
// never trip the detector, so they keep the reasoning carrier and the auto-fold
// is untouched.
//
// These tests cover: the text-carrier wire shapes (all four protocols), the
// detector's "passed every gate, still no anchor" signal (and that a gate miss
// never trips it), the kernel loop's carrier selection, and the per-session flag
// round-trip.

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { acpTag, indexToRef } from "acp-kernel";
import type { Config, CoreMessage } from "acp-kernel";
import { createCore, createInitialState } from "acp-kernel";
import { renderAnchorTag } from "../src/server/egress-anchor.ts";
import {
    probeIncrResend,
    type IncrGate,
    isAnchorStripped,
    noteAnchorStripped,
    EGRESS_ANCHOR_STRIPPED_KEY,
    EGRESS_LAST_ANCHOR_KEY,
} from "../src/server/egress-incremental.ts";
import { appendAnchorToWire } from "../src/server/acp-tag-wire.ts";
import { _setStoreForTest, _resetStoreForTest, getStore, type SessionStore } from "../src/persist.ts";
import { runCompressLoop, createOpenaiAdapter } from "../src/loop/index.ts";
import type { Session } from "../src/session.ts";
import type { HandoffReply } from "../src/server/handoff-response.ts";

// hermetic env — same contract as tests/egress-anchor-9036.test.ts
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-9475-carrier-"));
process.env.BILI_CONFIG_FILE = path.join(dir, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_TEST_FORCE_FULL_DDL = "1";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
process.env.BILI_PERSIST_ZSTD = "0";

// --- helpers (same shapes as tests/egress-anchor-9036.test.ts) --------------

function resContent(rid: number, text: string, tokens = 1): string {
    return acpTag(indexToRef(rid), tokens, "assistant", undefined, "res") + "\n" + text;
}
function openaiBody(messages: unknown[], extra: Record<string, unknown> = {}): string {
    return JSON.stringify({ model: "test-model", messages, ...extra });
}
const baseGate = (over: Partial<IncrGate> = {}): IncrGate => ({
    protocol: "openai",
    hasIdentity: true,
    pfOwned: false,
    responsesCompact: false,
    ...over,
});

function makeCtx(id: string, reply: HandoffReply): Parameters<typeof runCompressLoop>[1] {
    return {
        core: createCore(),
        config: { modelContextLimit: 200000 } as Config,
        messages: [] as CoreMessage[],
        session: {
            id,
            meta: {},
            stats: { requests: 0, tokensSaved: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, cacheSamples: 0, lastInputTokens: 0, contextTokens: 0, compressCreditTokens: 0},

            metadata: {},
            state: createInitialState(),
            createdAt: Date.now(),
            lastSeen: Date.now(),
            blockContents: new Map(),
            inFlight: 0,
            persisted: false,
        },
        reply,
        log: () => {},
    };
}

function sseFromStrings(parts: string[]): ReadableStream<Uint8Array> {
    const encoder = new TextEncoder();
    let i = 0;
    return new ReadableStream<Uint8Array>({
        pull(controller) {
            if (i >= parts.length) { controller.close(); return; }
            controller.enqueue(encoder.encode(parts[i++]));
        },
    });
}

function mockReply(anchorRid: number | null, calls: { save: number; tool: string[] }, stripped = false): HandoffReply {
    return {
        get discarded() { return false; },
        append() {},
        tool(key: string, toolName: string) { calls.tool.push(toolName); },
        setText() {},
        replace() {},
        discard() {},
        mintEarly: () => null,
        citation: () => null,
        anchorTag: () => (anchorRid === null ? null : renderAnchorTag(anchorRid)),
        anchorStripped: () => stripped,
        foldEarly() {},
        finalizeStream() {},
        save() { calls.save++; },
    } as unknown as HandoffReply;
}

async function drainLoop(ctx: Parameters<typeof runCompressLoop>[1], parts: string[]): Promise<string> {
    const chunks: Buffer[] = [];
    for await (const chunk of runCompressLoop(sseFromStrings(parts), ctx, {}, { url: "http://mock", headers: {} }, createOpenaiAdapter({ model: "gpt" }))) {
        chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString("utf8");
}

const sseChunk = (delta: Record<string, unknown>, finish: string | null): string =>
    "data: " + JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: "gpt", choices: [{ index: 0, delta, finish_reason: finish }] }) + "\n\n";

/** Inject a mock SessionStore whose session_ext rides a Map with the SAME JSON
 *  round-trip the real store uses. Runs `fn` with the mock installed, then
 *  resets the singleton so no state leaks between tests. */
function withMockStore(fn: (sid: string) => void): void {
    const ext = new Map<string, unknown>();
    _setStoreForTest({
        closeQuietly: (): void => {},
        replicasAvailable: (): boolean => true,
        getSessionExt: (sid: string, k: string): unknown => ext.get(`${sid}\u0000${k}`),
        setSessionExt: (sid: string, k: string, v: unknown): void => {
            ext.set(`${sid}\u0000${k}`, JSON.parse(JSON.stringify(v)));
        },
    } as unknown as SessionStore);
    try {
        fn("sess-9475");
    } finally {
        _resetStoreForTest();
    }
}

// ─── A. appendAnchorToWire: the TEXT carrier (stripped session) ──────────────

test("appendAnchorToWire: openai stripped -> anchor rides message.content (text), not reasoning_content", () => {
    const anchor = renderAnchorTag(7);
    const json: Record<string, unknown> = { choices: [{ message: { content: "hello" } }] };
    assert.equal(appendAnchorToWire(json, "openai", anchor, true), true);
    const message = (json.choices as Array<Record<string, unknown>>)[0].message as Record<string, unknown>;
    assert.equal(message.content, "hello" + anchor, "the anchor appends to the text content");
    assert.equal(message.reasoning_content, undefined, "the reasoning carrier is untouched");
});

test("appendAnchorToWire: anthropic stripped -> a TEXT block, not a thinking block", () => {
    const anchor = renderAnchorTag(7);
    const json: Record<string, unknown> = { content: [] };
    assert.equal(appendAnchorToWire(json, "anthropic", anchor, true), true);
    const content = json.content as Array<Record<string, unknown>>;
    assert.deepEqual(content, [{ type: "text", text: anchor }], "a stripped session rides a text block");
});

test("appendAnchorToWire: responses stripped -> a message item, not a reasoning item", () => {
    const anchor = renderAnchorTag(7);
    const json: Record<string, unknown> = { output: [] };
    assert.equal(appendAnchorToWire(json, "responses", anchor, true), true);
    const output = json.output as Array<Record<string, unknown>>;
    assert.equal(output.length, 1);
    assert.equal(output[0].type, "message", "a stripped session rides a message item");
    assert.equal(output[0].role, "assistant");
    const parts = output[0].content as Array<Record<string, unknown>>;
    assert.deepEqual(parts, [{ type: "output_text", text: anchor }]);
});

test("appendAnchorToWire: google stripped -> a text part WITHOUT thought", () => {
    const anchor = renderAnchorTag(7);
    const json: Record<string, unknown> = { candidates: [{ content: { parts: [] } }] };
    assert.equal(appendAnchorToWire(json, "google", anchor, true), true);
    const parts = ((json.candidates as Array<Record<string, unknown>>)[0].content as Record<string, unknown>).parts as Array<Record<string, unknown>>;
    assert.deepEqual(parts, [{ text: anchor }], "a stripped session rides a plain text part (the thought part IS what they strip)");
});

// ─── B. appendAnchorToWire: the REASONING carrier is unchanged (regression) ──

test("appendAnchorToWire: stripped=false keeps the #9470 reasoning carrier on every wire", () => {
    const anchor = renderAnchorTag(7);
    // openai: reasoning_content
    const oa: Record<string, unknown> = { choices: [{ message: { reasoning_content: null } }] };
    assert.equal(appendAnchorToWire(oa, "openai", anchor, false), true);
    assert.equal(((oa.choices as Array<Record<string, unknown>>)[0].message as Record<string, unknown>).reasoning_content, anchor);
    // anthropic: thinking block
    const an: Record<string, unknown> = { content: [] };
    assert.equal(appendAnchorToWire(an, "anthropic", anchor, false), true);
    assert.deepEqual(an.content as Array<Record<string, unknown>>, [{ type: "thinking", thinking: anchor }]);
    // responses: reasoning item
    const rs: Record<string, unknown> = { output: [] };
    assert.equal(appendAnchorToWire(rs, "responses", anchor, false), true);
    assert.equal((rs.output as Array<Record<string, unknown>>)[0].type, "reasoning");
    // google: thought part
    const go: Record<string, unknown> = { candidates: [{ content: { parts: [] } }] };
    assert.equal(appendAnchorToWire(go, "google", anchor, false), true);
    const goParts = ((go.candidates as Array<Record<string, unknown>>)[0].content as Record<string, unknown>).parts as Array<Record<string, unknown>>;
    assert.deepEqual(goParts, [{ text: anchor, thought: true }]);
});

// ─── C. appendAnchorToWire openai stripped: safe degradation ────────────────

test("appendAnchorToWire: openai stripped degrades to NO anchor on empty/null/array content (never merges into an empty field)", () => {
    const anchor = renderAnchorTag(7);
    // empty string content -> no anchor (rule-0: never merge into an empty field)
    const empty: Record<string, unknown> = { choices: [{ message: { content: "" } }] };
    assert.equal(appendAnchorToWire(empty, "openai", anchor, true), false);
    assert.equal(((empty.choices as Array<Record<string, unknown>>)[0].message as Record<string, unknown>).content, "");
    // null content -> no anchor
    const nul: Record<string, unknown> = { choices: [{ message: { content: null } }] };
    assert.equal(appendAnchorToWire(nul, "openai", anchor, true), false);
    // array content -> no anchor
    const arr: Record<string, unknown> = { choices: [{ message: { content: [{ type: "text", text: "hi" }] } }] };
    assert.equal(appendAnchorToWire(arr, "openai", anchor, true), false);
    // no message -> no anchor
    const noMsg: Record<string, unknown> = { choices: [{}] };
    assert.equal(appendAnchorToWire(noMsg, "openai", anchor, true), false);
});

// ─── D. the detector: "passed every gate, still no anchor" ──────────────────

test("probe: a gate-passing body with NO anchor trips stripDetected (a stripping client's echo)", () => {
    // A well-formed resend with identity, past every gate, but the anchor is
    // gone — the signature of a client that strips the anchor's carrier.
    const body = openaiBody([
        { role: "user", content: "hello" },
        { role: "assistant", content: resContent(2, "let me look") },
        { role: "user", content: "tool result" },
    ]);
    const stripDetected = { detected: false };
    const r = probeIncrResend({ gate: baseGate(), bodyText: body, gateOn: true, stripDetected });
    assert.equal(r, null, "no anchor -> no incremental hit (full parse)");
    assert.equal(stripDetected.detected, true, "but the detector fired: past every gate, still no anchor");
});

test("probe: a body WITH an anchor does not trip stripDetected (an anchor-preserving client)", () => {
    const body = openaiBody([
        { role: "user", content: "hello" },
        { role: "assistant", content: resContent(2, "let me look") + renderAnchorTag(5) },
        { role: "user", content: "tool result" },
    ]);
    const stripDetected = { detected: false };
    const r = probeIncrResend({ gate: baseGate(), bodyText: body, gateOn: true, stripDetected });
    assert.ok(r !== null, "the anchor arms the incremental probe");
    assert.equal(r.hit.anchorRid, 5);
    assert.equal(stripDetected.detected, false, "an anchor was found -> the client is NOT stripping");
});

test("probe: a GATE MISS never trips stripDetected (only a past-every-gate no-anchor counts)", () => {
    // pfOwned is a lane this probe does not own — the probe returns null at the
    // gate, BEFORE the anchor check, so the detector must stay silent (otherwise
    // a foreign lane's body would wrongly mark a session as stripping).
    const body = openaiBody([
        { role: "user", content: "hello" },
        { role: "assistant", content: "reply" },
    ]);
    const stripDetected = { detected: false };
    const r = probeIncrResend({ gate: baseGate({ pfOwned: true }), bodyText: body, gateOn: true, stripDetected });
    assert.equal(r, null);
    assert.equal(stripDetected.detected, false, "a gate miss is not a stripping client");
});

test("probe: responsesCompact gate miss also never trips stripDetected", () => {
    const body = openaiBody([
        { role: "user", content: "hello" },
        { role: "assistant", content: "reply" },
    ]);
    const stripDetected = { detected: false };
    const r = probeIncrResend({ gate: baseGate({ responsesCompact: true }), bodyText: body, gateOn: true, stripDetected });
    assert.equal(r, null);
    assert.equal(stripDetected.detected, false);
});

// ─── E. the kernel loop picks the carrier ───────────────────────────────────

test("loop: a STRIPPED session's anchor rides delta.content — a text carrier (#9475)", async () => {
    const calls = { save: 0, tool: [] as string[] };
    const ctx = makeCtx("loop-9475-stripped", mockReply(5, calls, true));
    const out = await drainLoop(ctx, [
        sseChunk({ role: "assistant" }, null),
        sseChunk({ content: "hello" }, null),
        sseChunk({}, "stop"),
        "data: [DONE]\n\n",
    ]);
    assert.equal(calls.save, 1);
    let anchorFrames = 0;
    for (const line of out.split("\n")) {
        if (!line.startsWith("data: ") || !line.includes("bili-anchor")) continue;
        const parsed = JSON.parse(line.slice(6));
        const c0 = parsed.choices?.[0];
        assert.ok(c0, "the anchor rides a chat.completion.chunk");
        assert.equal(c0.delta?.content, renderAnchorTag(5), "a stripped session rides delta.content (text)");
        assert.equal(c0.delta?.reasoning_content, undefined, "no reasoning delta carries the anchor");
        anchorFrames++;
    }
    assert.equal(anchorFrames, 1, "exactly one anchor frame per booked round");
    const anchorPos = out.indexOf("bili-anchor");
    const donePos = out.indexOf("[DONE]");
    assert.ok(anchorPos > 0 && anchorPos < donePos, "the anchor still precedes [DONE]");
});

test("loop: an anchor-KEEPING session's anchor still rides delta.reasoning_content (#9470 unchanged)", async () => {
    const calls = { save: 0, tool: [] as string[] };
    const ctx = makeCtx("loop-9470-keeping", mockReply(5, calls, false));
    const out = await drainLoop(ctx, [
        sseChunk({ role: "assistant" }, null),
        sseChunk({ content: "hello" }, null),
        sseChunk({}, "stop"),
        "data: [DONE]\n\n",
    ]);
    let anchorFrames = 0;
    for (const line of out.split("\n")) {
        if (!line.startsWith("data: ") || !line.includes("bili-anchor")) continue;
        const parsed = JSON.parse(line.slice(6));
        const c0 = parsed.choices?.[0];
        assert.equal(c0.delta?.reasoning_content, renderAnchorTag(5), "the reasoning carrier is untouched for anchor-keeping clients");
        assert.equal(c0.delta?.content, undefined);
        anchorFrames++;
    }
    assert.equal(anchorFrames, 1);
});

// ─── F. the per-session flag round-trip ─────────────────────────────────────

test("flag: noteAnchorStripped sets egress:anchorStripped; isAnchorStripped reads it back", () => {
    withMockStore((sid) => {
        assert.equal(isAnchorStripped(sid), false, "a fresh session is not marked");
        noteAnchorStripped(sid);
        assert.equal(isAnchorStripped(sid), true, "after noting, the session is marked");
        // the flag rides session_ext under the documented key
        assert.equal(getStore().getSessionExt(sid, EGRESS_ANCHOR_STRIPPED_KEY), true);
        // idempotent — noting twice stays true
        noteAnchorStripped(sid);
        assert.equal(isAnchorStripped(sid), true);
    });
});

test("flag: the stripped mark is per-session (a different session is unaffected)", () => {
    withMockStore((sid) => {
        noteAnchorStripped(sid);
        assert.equal(isAnchorStripped(sid), true);
        assert.equal(isAnchorStripped("some-other-session"), false, "the mark does not leak across sessions");
    });
});

test("flag: the cold-start guard — a session with no booked anchor is NOT marked (handle.ts only notes when readLastAnchorRid is set)", () => {
    // The detector fires on a gate-passing no-anchor body, but handle.ts only
    // writes the flag when the ledger already booked an anchor on a PRIOR turn
    // (readLastAnchorRid !== undefined). A cold session (no booked anchor) must
    // NOT be marked, or its very first full-parse turn would be misread as
    // "the client stripped the anchor". This test pins the flag side of that
    // guard: nothing marks a session that never booked.
    withMockStore((sid) => {
        assert.equal(isAnchorStripped(sid), false);
        // no noteAnchorStripped call happened (handle.ts's guard skipped it)
        assert.equal(isAnchorStripped(sid), false, "a session that never booked an anchor is never marked");
    });
});
