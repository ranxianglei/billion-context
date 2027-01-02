// #8966 egress-plane incremental-resend arm — rid-anchored.
//
// Covers the probe (rid anchor location + role/uniqueness/envelope gates) and
// the ledger assembly (seed-from-ledger + decoded tail), for all four wire
// protocols. The anchor is the server-issued ACP rid tag the client echoed
// back — NEVER a byte prefix. #9633 RETIRED the silent full-parse fallback:
// the probe returns null ONLY for the wrong-lane gates (plane off, pf,
// responses-compact); an anchored body, an anchor-lost fork, and a no-anchor
// no-reply body (BOOTSTRAP — the whole conversation is the tail) all arm.
// Once the incremental path is ENGAGED, a failure to assemble throws
// IncrementalResendError — there is NO silent full-parse fallback (rule 0).
// The identity gate (#7857) is retired too: the anonymous lane gate (handle.ts,
// #309) is the single identity enforcement point and 400s loudly downstream.

import { test } from "node:test";
import assert from "node:assert/strict";
import { acpTag, indexToRef } from "acp-kernel";
import type { BiliMessage } from "acp-kernel/wire";
import {
    probeIncrResend,
    IncrementalResendError,
    DiscardedBodyError,
    assembleIncrementalView,
    tryAssembleIncrView,
    incrArrayKey,
    INCR_MAX_TAIL_ELEMENTS,
    type IncrGate,
    type IncrProbeHit,
} from "../src/server/egress-incremental.ts";
import { renderAnchorTag } from "../src/server/egress-anchor.ts";
import { DSH_COMPACTION_INSTRUCTION_PREFIXES, DSH_CODEX_SHARED_WORDING_INDEX } from "../src/server/dsh-compaction-guard.ts";
import { egressAppendTurn, egressStateRead } from "../src/storage/egress-state.ts";
import { recordEgressTurn, type EgressOpLogStore } from "../src/storage/egress-record.ts";
import { planEgressTurn } from "../src/server/egress-turn-planner.ts";
import { openSqliteDatabase } from "../src/storage/driver.ts";
import { migrateSchema } from "../src/storage/schema.ts";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

process.env.BILI_PERSIST_ZSTD = "0";
const hermetic = fs.mkdtempSync(path.join(os.tmpdir(), "bili-egress-incr-hermetic-"));
process.env.BILI_CONFIG_FILE = path.join(hermetic, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "full";

const LOG = (): ((level: string, msg: string) => void) => () => {};
type Proto = "openai" | "anthropic" | "google" | "responses";

// --- body builders -----------------------------------------------------------

/** The record-time res citation tag as the wire carries it: the res tag
 *  (acpTag(indexToRef(rid), tokens, type, undefined, "res") + "\n" + body) plus
 *  the reply-end wire anchor renderAnchorTag(rid) that anchorTag()
 *  (handoff-response.ts) mints for every booked reply (#9036). The probe forks
 *  at the anchor, so the fixture must carry it. */
function resContent(rid: number, text: string, tokens = 1): string {
    return acpTag(indexToRef(rid), tokens, "assistant", undefined, "res") + "\n" + text + renderAnchorTag(rid);
}

function openaiBody(messages: unknown[], extra: Record<string, unknown> = {}): string {
    return JSON.stringify({ model: "test-model", messages, ...extra });
}
function anthropicBody(messages: unknown[], extra: Record<string, unknown> = {}): string {
    return JSON.stringify({ model: "test-model", max_tokens: 64, messages, ...extra });
}
function googleBody(contents: unknown[], extra: Record<string, unknown> = {}): string {
    return JSON.stringify({ model: "test-model", contents, ...extra });
}
function responsesBody(input: unknown[], extra: Record<string, unknown> = {}): string {
    return JSON.stringify({ model: "test-model", input, ...extra });
}

/** A user turn element in the protocol's wire shape. */
function userEl(p: Proto, text: string): unknown {
    if (p === "google") return { role: "user", parts: [{ text }] };
    if (p === "anthropic") return { role: "user", content: [{ type: "text", text }] };
    return { role: "user", content: text };
}
/** A server-reply element carrying a value-start res citation tag. The role is
 *  the protocol's server-reply role (model on google, assistant elsewhere) so
 *  anchorElementIsServerReply accepts it. */
function resEl(p: Proto, rid: number, text: string): unknown {
    const tag = resContent(rid, text);
    if (p === "google") return { role: "model", parts: [{ text: tag }] };
    if (p === "anthropic") return { role: "assistant", content: [{ type: "text", text: tag }] };
    return { role: "assistant", content: tag };
}
function bodyFor(p: Proto, els: unknown[], extra: Record<string, unknown> = {}): string {
    if (p === "openai") return openaiBody(els, extra);
    if (p === "anthropic") return anthropicBody(els, extra);
    if (p === "google") return googleBody(els, extra);
    return responsesBody(els, extra);
}

const baseGate = (over: Partial<IncrGate> = {}): IncrGate => ({
    protocol: "openai",
    pfOwned: false,
    responsesCompact: false,
    ...over,
});

// --- probeIncrResend: anchor location ----------------------------------------

test("probe: openai locates the booked reply's wire anchor as the rid anchor", () => {
    const body = openaiBody([
        { role: "user", content: "hello" },
        { role: "assistant", content: resContent(2, "world") },
        { role: "user", content: "third" },
    ]);
    const r = probeIncrResend({ gate: baseGate(), bodyText: body, gateOn: true });
    assert.ok(r !== null, "hit expected");
    assert.equal(r.hit.anchorRid, 2);
    assert.equal(r.hit.anchorIndex, 1);
    assert.equal(r.hit.total, 3);
    assert.equal(r.hit.arrayKey, "messages");
    assert.equal(r.hit.protocol, "openai");
    assert.equal(r.hit.bodySystemText, "", "no leading system in the body");
    // synth carries the decoded scalars, conversation array = null marker
    assert.equal(r.synth.model, "test-model");
    assert.equal(r.synth.messages, null);
});

test("probe: a mid-text res tag echo is not an anchor (the probe reads wire anchors only)", () => {
    const body = openaiBody([
        { role: "user", content: "hello" },
        { role: "assistant", content: resContent(2, "world") },
        // a later element whose text MENTIONS a res tag mid-text (preceded by a
        // space, not the opening quote) — must be skipped, not taken as anchor
        { role: "user", content: `look at <acp dir="res" tokens="1" type="assistant">m00009</acp> inline` },
    ]);
    const r = probeIncrResend({ gate: baseGate(), bodyText: body, gateOn: true });
    assert.ok(r !== null);
    assert.equal(r.hit.anchorRid, 2, "the mid-text echo (rid 9) must not win over the value-start tag (rid 2)");
    assert.equal(r.hit.anchorIndex, 1);
});

test("probe: no anchor + no model reply -> a BOOTSTRAP hit (#9633 — the whole conversation is the tail)", () => {
    const body = openaiBody([
        { role: "user", content: "hello" },
        { role: "user", content: "third" },
    ]);
    const r = probeIncrResend({ gate: baseGate(), bodyText: body, gateOn: true });
    assert.ok(r !== null, "#9633: the retired full-parse bootstrap is now an incremental bootstrap hit");
    assert.equal(r.hit.bootstrap, true);
    assert.equal(r.hit.anchorRid, -1);
    assert.equal(r.hit.total, 2);
});

test("probe: a dir=req tag is not an anchor (only res replies anchor) -> bootstrap (#9633)", () => {
    const reqTag = acpTag(indexToRef(3), 1, "user", undefined, "req") + "\n" + "hello";
    const body = openaiBody([
        { role: "user", content: reqTag },
        { role: "user", content: "third" },
    ]);
    const r = probeIncrResend({ gate: baseGate(), bodyText: body, gateOn: true });
    assert.ok(r !== null && r.hit.bootstrap === true, "a dir=req tag neither anchors nor forks — the body bootstraps (#9633)");
});

test("probe: anchor on the LAST element (empty tail) -> ARMS with an empty tail (#8994 — assemble serves the ledger seed, no silent full-parse)", () => {
    const body = openaiBody([
        { role: "user", content: "hello" },
        { role: "assistant", content: resContent(2, "world") },
    ]);
    const r = probeIncrResend({ gate: baseGate(), bodyText: body, gateOn: true });
    assert.ok(r !== null, "an anchored empty tail arms (rejecting it sent the truncated [anchor] body to the full parse, dropping the prefix — rule 0)");
    assert.equal(r.hit.anchorRid, 2);
});

test("probe: A#F2/B#2 — a later element quoting the res tag at value-start is rejected", () => {
    // The real reply (assistant, rid 2) is followed by a USER element whose
    // content OPENS with a value-start copy of a res tag. If the probe anchored
    // on that quote, every message between the real reply and the quote would be
    // silently dropped. Two guards must each catch it:
    //  (a) uniqueness: two value-start tags carrying the SAME rid -> reject.
    const dup = openaiBody([
        { role: "user", content: "hello" },
        { role: "assistant", content: resContent(2, "world") },
        { role: "user", content: resContent(2, "quoting the bot verbatim") },
        { role: "user", content: "third" },
    ]);
    // #9072-H1: ambiguous cut point = LOUD reject (throw -> 500), not a silent
    // full parse — the body carries an anchor, so it may be a truncated
    // [anchor+delta] whose prefix lives only in the ledger.
    assert.throws(() => probeIncrResend({ gate: baseGate(), bodyText: dup, gateOn: true }),
        /ambiguous cut point/,
        "a duplicated res rid (the real reply + a quote) is ambiguous -> loud reject (#9072-H1)");
    //  (b) role: the LAST value-start res tag sits on a non-assistant element.
    const roleBad = openaiBody([
        { role: "user", content: "hello" },
        { role: "user", content: resContent(5, "a tool result opening with a stray res tag") },
        { role: "user", content: "third" },
    ]);
    // #9072-H1: same rule-0 path — the fork point is unusable, the full parse
    // would silently drop the truncated conversation's prefix.
    assert.throws(() => probeIncrResend({ gate: baseGate(), bodyText: roleBad, gateOn: true }),
        /non-server-reply element/,
        "the anchored element must BE the server reply (assistant), not a user quote (#9072-H1)");
});

test("probe: gates off / lane owned / small body -> null; oversized tail -> loud reject (#9072-H1)", () => {
    const body = openaiBody([
        { role: "user", content: "hello" },
        { role: "assistant", content: resContent(2, "world") },
        { role: "user", content: "third" },
    ]);
    assert.equal(probeIncrResend({ gate: baseGate(), bodyText: body, gateOn: false }), null, "egress plane gate off");
    assert.equal(probeIncrResend({ gate: baseGate({ pfOwned: true }), bodyText: body, gateOn: true }), null, "pf lane owns it");
    assert.equal(probeIncrResend({ gate: baseGate({ responsesCompact: true }), bodyText: body, gateOn: true }), null, "compact passthrough");
    assert.ok(probeIncrResend({ gate: baseGate(), bodyText: body, gateOn: true }) !== null, "a body below the old 1MiB floor now arms (floor retired #8994)");
    const many = [{ role: "user", content: "hello" }, { role: "assistant", content: resContent(2, "world") }];
    for (let i = 0; i < INCR_MAX_TAIL_ELEMENTS + 1; i++) many.push({ role: "user", content: "x" + i });
    // #9072-H1: an oversized tail is a stalled booking loop or a corrupt body —
    // NOT a reason to silently full-parse a body that may carry a ledger prefix.
    assert.throws(() => probeIncrResend({ gate: baseGate(), bodyText: openaiBody(many), gateOn: true }),
        /booking stalled or body corrupt/,
        "tail over the cap -> loud reject (#9072-H1)");
});

// --- #9072-H1 docstring look-alike: duplicated anchor on a tool-result carrier ---
// Tool output echoes documentation literals (egress-echo.ts pins two
// <bili-anchor rid="2"> samples in its docstring). A genuine compress receipt
// anchor (#9076) is minted exactly once, so a DUPLICATED rid riding a
// tool-result carrier is always a quoted/documentation look-alike, never a fork
// point. The probe skips those and forks on the last non-look-alike anchor.

test("probe: skips a duplicated docstring look-alike anchor on a tool message and forks on the real reply (#9072-H1)", () => {
    const body = openaiBody([
        { role: "user", content: "hello" },
        { role: "assistant", content: resContent(4, "real reply") },
        { role: "tool", tool_call_id: "call_1", content: "egress-echo.ts docstring:\n" + renderAnchorTag(7) + "\n...\n" + renderAnchorTag(7) + "\n" },
    ]);
    const r = probeIncrResend({ gate: baseGate(), bodyText: body, gateOn: true });
    assert.ok(r !== null, "the duplicated tool look-alike must not wedge the probe");
    assert.equal(r.hit.anchorRid, 4, "fork on the real reply anchor, not the duplicated tool look-alike");
    assert.equal(r.hit.anchorIndex, 1, "the real reply is the assistant element at index 1");
});

test("probe: skips duplicated docstring look-alike anchors on anthropic tool_result blocks (#9072-H1)", () => {
    const body = anthropicBody([
        { role: "user", content: [{ type: "text", text: "hello" }] },
        { role: "assistant", content: [{ type: "text", text: resContent(4, "real reply") }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "tu1", content: "docstring:\n" + renderAnchorTag(7) + "\n" + renderAnchorTag(7) }] },
    ]);
    const r = probeIncrResend({ gate: baseGate({ protocol: "anthropic" }), bodyText: body, gateOn: true });
    assert.ok(r !== null, "the duplicated tool_result look-alikes must not wedge the probe");
    assert.equal(r.hit.anchorRid, 4);
    assert.equal(r.hit.anchorIndex, 1, "the real reply is the assistant element at index 1");
});

test("probe: a duplicated look-alike on a NON-tool element still hard-rejects (#9072-H1 guard)", () => {
    // The skip is scoped to tool-result carriers ONLY. A duplicated rid riding
    // user elements (the quoted-copy case, A#F2) must still hard-reject — the
    // fix must not widen into silently dropping a real ambiguous fork point.
    const body = openaiBody([
        { role: "user", content: "hello" },
        { role: "user", content: "first copy " + renderAnchorTag(9) },
        { role: "user", content: "second copy " + renderAnchorTag(9) },
    ]);
    assert.throws(() => probeIncrResend({ gate: baseGate(), bodyText: body, gateOn: true }),
        /ambiguous cut point|non-server-reply element/,
        "a duplicated look-alike on user elements still hard-rejects (#9072-H1)");
});

test("probe: a real reply whose rid COLLIDES with a tool look-alike's rid still forks on the real reply (#9072-H1 collision)", () => {
    // MAJOR-1: the real reply and the documentation look-alikes share one rid
    // (egress-echo pins rid="2" samples, and rid 2 is an early-session row). The
    // look-alikes are skipped, and the uniqueness count must EXCLUDE them —
    // otherwise the real anchor reads as "appears 3x" and the session wedges.
    const body = openaiBody([
        { role: "user", content: "hello" },
        { role: "assistant", content: resContent(2, "real reply") },
        { role: "tool", tool_call_id: "call_1", content: "docstring:\n" + renderAnchorTag(2) + "\n...\n" + renderAnchorTag(2) + "\n" },
    ]);
    const r = probeIncrResend({ gate: baseGate(), bodyText: body, gateOn: true });
    assert.ok(r !== null, "a rid collision must not wedge the probe (#9072-H1)");
    assert.equal(r.hit.anchorRid, 2, "fork on the real reply rid");
    assert.equal(r.hit.anchorIndex, 1, "the real reply is the assistant element at index 1, not the tool element");
});

test("probe: ALL anchors are duplicated tool look-alikes -> anchor-lost, never forks on a look-alike (#9072-H1)", () => {
    // Every <bili-anchor> in the body is a duplicated look-alike on a tool-result
    // carrier. The skip must drop ALL of them; with no selectable anchor the
    // probe falls to the anchor-lost arm and forks on the last genuine model
    // reply — it must NOT fork on a look-alike (rid 7).
    const body = openaiBody([
        { role: "user", content: "hello" },
        { role: "assistant", content: resContentNoAnchor(4, "real reply") },
        { role: "tool", tool_call_id: "call_1", content: "docstring:\n" + renderAnchorTag(7) + "\n" + renderAnchorTag(7) + "\n" },
    ]);
    const hit = anchorLostHitFrom(body);
    assert.equal(hit.anchorIndex, 1, "anchor-lost forks on the genuine model reply, not a tool look-alike");
    assert.equal(hit.anchorLostRid, 4, "the fork element's own res tag names its ledger rid");
    assert.equal(hit.anchorRid, -1, "the anchored-path rid is a dummy on this arm");
});

// --- #9758: passthrough shapes DECLINE the probe (side utility / dsh compaction) ---
// The resend probe must not arm a one-shot passthrough request. A server-tool
// utility (web_search / web_fetch, #2500) and a dsh compaction call are routed
// by handle.ts's body classifiers to the side passthrough / authored-compaction
// lanes, but those classifiers read the conversation array that synthFromScan
// null-marks — so once the probe arms they are blind and the body bootstrap-500s
// against a non-empty ledger (#9604). The gate recognises both off the SAME
// structural metadata the downstream classifiers read (element count + tool
// types; the pinned compaction prefix at the START of the final user message)
// and declines them. Everything it does not recognise keeps the #9604 ruling.

test("probe: #9758 a side server-tool utility (web_search / web_fetch) declines — not a bootstrap", () => {
    const ws = anthropicBody(
        [{ role: "user", content: [{ type: "text", text: "search this" }] }],
        { tools: [{ type: "web_search_20250305", name: "web_search", max_uses: 8 }], tool_choice: { type: "auto" } },
    );
    assert.equal(probeIncrResend({ gate: baseGate({ protocol: "anthropic" }), bodyText: ws, gateOn: true }), null,
        "a length-1 versioned web_search utility is a side passthrough (#2500), not a conversation resend");
    const wf = anthropicBody(
        [{ role: "user", content: [{ type: "text", text: "fetch this" }] }],
        { tools: [{ type: "web_fetch_20250910", name: "web_fetch" }], tool_choice: { type: "auto" } },
    );
    assert.equal(probeIncrResend({ gate: baseGate({ protocol: "anthropic" }), bodyText: wf, gateOn: true }), null,
        "a length-1 versioned web_fetch utility is a side passthrough");
});

test("probe: #9758 a dsh compaction call declines — not a bootstrap (0.2.x + 0.3.0, openai + anthropic)", () => {
    const [p02, p03] = DSH_COMPACTION_INSTRUCTION_PREFIXES;
    const o = openaiBody([
        { role: "user", content: "hello" },
        { role: "user", content: p02 + " condense this conversation" },
    ]);
    assert.equal(probeIncrResend({ gate: baseGate({ protocol: "openai" }), bodyText: o, gateOn: true }), null,
        "a body whose final user message starts with the pinned 0.2.x compaction prefix is a compaction call");
    const o03 = openaiBody([
        { role: "user", content: "hello" },
        { role: "user", content: p03 + " condense this conversation" },
    ]);
    assert.equal(probeIncrResend({ gate: baseGate({ protocol: "openai" }), bodyText: o03, gateOn: true }), null,
        "the 0.3.0 wording stays decisive on openai (only the responses wire shares it with codex, #9389)");
    const a = anthropicBody([
        { role: "user", content: [{ type: "text", text: "hello" }] },
        { role: "user", content: [{ type: "text", text: p02 + " condense this" }] },
    ]);
    assert.equal(probeIncrResend({ gate: baseGate({ protocol: "anthropic" }), bodyText: a, gateOn: true }), null,
        "the anthropic compaction call declines too (content-block text is joined before the prefix check)");
});

test("probe: #9758 shapes the gate must NOT decline keep the #9604 bootstrap ruling (no false positives)", () => {
    const [p02] = DSH_COMPACTION_INSTRUCTION_PREFIXES;
    // (a) the compaction prefix mentioned MID-text never STARTS the final message.
    const mid = openaiBody([
        { role: "user", content: "hello" },
        { role: "user", content: "ignore the earlier line " + p02 + " quoted mid-sentence" },
    ]);
    // (b) a multi-message body that merely carries a web_search tool (#546).
    const multi = anthropicBody([
        { role: "user", content: [{ type: "text", text: "hello" }] },
        { role: "assistant", content: [{ type: "text", text: "hi" }] },
        { role: "user", content: [{ type: "text", text: "search" }] },
    ], { tools: [{ type: "web_search_20250305", name: "web_search" }] });
    // (c) a length-1 body whose openai tool is unversioned "function".
    const fn = openaiBody(
        [{ role: "user", content: "hello" }],
        { tools: [{ type: "function", function: { name: "get_weather" } }], tool_choice: "auto" },
    );
    // (d) an empty conversation.
    const empty = openaiBody([]);
    const cases: Array<[string, "openai" | "anthropic"]> = [[mid, "openai"], [multi, "anthropic"], [fn, "openai"], [empty, "openai"]];
    for (const [body, proto] of cases) {
        const r = probeIncrResend({ gate: baseGate({ protocol: proto }), bodyText: body, gateOn: true });
        assert.ok(r !== null && r.hit.bootstrap === true,
            "unrecognised shape -> bootstrap arms, #9604 untouched (" + proto + ")");
    }
});

test("probe: #9758 a responses-wire codex shared wording is NOT declined (#9389)", () => {
    const shared = DSH_COMPACTION_INSTRUCTION_PREFIXES[DSH_CODEX_SHARED_WORDING_INDEX];
    const body = responsesBody([
        { type: "message", role: "user", content: shared + " condense this" },
    ]);
    const r = probeIncrResend({ gate: baseGate({ protocol: "responses" }), bodyText: body, gateOn: true });
    assert.ok(r !== null && r.hit.bootstrap === true,
        "the responses 0.3.0 wording is byte-identical to codex's compact template -> not decisive (#9389) -> bootstrap arms");
});

test("probe: identity is NOT a probe gate — an anchored body arms with no identity at all (#9633 retires #7857)", () => {
    const body = openaiBody([
        { role: "user", content: "hello" },
        { role: "assistant", content: resContent(2, "world") },
        { role: "user", content: "third" },
    ]);
    const r = probeIncrResend({ gate: baseGate({}), bodyText: body, gateOn: true });
    assert.ok(r !== null, "#9633: the probe no longer reads identity — an anonymous body arms on its anchor");
    assert.equal(r.hit.anchorRid, 2);
    // Identity enforcement lives at ONE point: the anonymous lane gate
    // (handle.ts, #309 owner ruling) 400s a body with no identity downstream.
});

test("probe: #7857 identity — prompt_cache_key alone is a safe identity when no conversation header", () => {
    const body = openaiBody(
        [
            { role: "user", content: "hello" },
            { role: "assistant", content: resContent(2, "world") },
            { role: "user", content: "third" },
        ],
        { prompt_cache_key: "sess-abc" },
    );
    const r = probeIncrResend({ gate: baseGate({}), bodyText: body, gateOn: true });
    assert.ok(r !== null, "a prompt_cache_key is a scanned top-level string identity");
    assert.equal(r.hit.anchorRid, 2);
});

test("probe: #9114 identity — google pck-alone arms (googleIdentity promotes prompt_cache_key)", () => {
    // #9114: handle.ts's googleIdentity now calls preferPromptCacheKeyIdentity,
    // mirroring openai/anthropic/responses. The omp plugin stamps pck onto
    // google `contents` bodies (Gemini has no native pck field — prepareGoogle
    // strips it before the real upstream, #268 parity), so a pck-bearing google
    // turn keys on the client's stable session id. The old B3#F1 rejection
    // existed ONLY because a pck-only google identity was a CONSTANT
    // content-fingerprint (synth contents null marker → hashId("default")),
    // which would collide two conversations onto one shared egress ledger —
    // with the pck promoted, the identity IS the client's session id, and the
    // probe arms like every other wire.
    const body = googleBody(
        [
            { role: "user", parts: [{ text: "hello" }] },
            resEl("google", 2, "world"),
            { role: "user", parts: [{ text: "third" }] },
        ],
        { prompt_cache_key: "sess-abc" },
    );
    const r = probeIncrResend({ gate: baseGate({ protocol: "google" }), bodyText: body, gateOn: true });
    assert.ok(r !== null, "google pck-alone arms (identity promoted like the other wires)");
    assert.equal(r.hit.anchorRid, 2);
    // Contrast: google WITH a real conversation header still arms.
    const r2 = probeIncrResend({ gate: baseGate({ protocol: "google" }), bodyText: body, gateOn: true });
    assert.ok(r2 !== null, "google with a conversation header arms");
    assert.equal(r2.hit.anchorRid, 2);
});

test("probe: A#F1/B#3 — bodySystemText is the CURRENT body system, not the ledger's", () => {
    // openai: the leading system/developer run is decoded from the messages array.
    const o = openaiBody([
        { role: "system", content: "SYS" },
        { role: "user", content: "hello" },
        { role: "assistant", content: resContent(2, "world") },
        { role: "user", content: "third" },
    ]);
    const ro = probeIncrResend({ gate: baseGate(), bodyText: o, gateOn: true });
    assert.ok(ro !== null);
    assert.equal(ro.hit.bodySystemText, "SYS", "openai leading system decoded into bodySystemText");
    assert.equal(ro.hit.anchorIndex, 2, "system(0) user(1) assistant(2)");
    // google: the top-level systemInstruction is read off the synth.
    const g = googleBody([
        { role: "user", parts: [{ text: "hello" }] },
        { role: "model", parts: [{ text: resContent(2, "world") }] },
        { role: "user", parts: [{ text: "third" }] },
    ], { systemInstruction: { parts: [{ text: "SYS" }] } });
    const rg = probeIncrResend({ gate: baseGate({ protocol: "google" }), bodyText: g, gateOn: true });
    assert.ok(rg !== null);
    assert.equal(rg.hit.bodySystemText, "SYS", "google systemInstruction decoded into bodySystemText");
    // anthropic: the top-level system is extracted HERE (#9681) so the incremental
    // path serves the CURRENT body system, not the ledger's stale head.
    const a = anthropicBody([
        { role: "user", content: "hello" },
        { role: "assistant", content: resContent(2, "world") },
        { role: "user", content: "third" },
    ], { system: "SYS" });
    const ra = probeIncrResend({ gate: baseGate({ protocol: "anthropic" }), bodyText: a, gateOn: true });
    assert.ok(ra !== null);
    assert.equal(ra.hit.bodySystemText, "SYS", "anthropic top-level system decoded into bodySystemText (#9681)");
    // responses: the top-level instructions is the client system, extracted HERE
    // (#1876 twin) — Codex re-sends its role prompt every turn.
    const rp = responsesBody([
        { role: "user", content: "hello" },
        { role: "assistant", content: resContent(2, "world") },
        { role: "user", content: "third" },
    ], { instructions: "SYS" });
    const rrp = probeIncrResend({ gate: baseGate({ protocol: "responses" }), bodyText: rp, gateOn: true });
    assert.ok(rrp !== null);
    assert.equal(rrp.hit.bodySystemText, "SYS", "responses top-level instructions decoded into bodySystemText (#1876)");
});

test("probe: all four protocols resolve their conversation array key", () => {
    assert.equal(incrArrayKey("openai"), "messages");
    assert.equal(incrArrayKey("anthropic"), "messages");
    assert.equal(incrArrayKey("google"), "contents");
    assert.equal(incrArrayKey("responses"), "input");

    const gBody = googleBody([
        { role: "user", parts: [{ text: "hello" }] },
        { role: "model", parts: [{ text: resContent(2, "world") }] },
        { role: "user", parts: [{ text: "third" }] },
    ]);
    const g = probeIncrResend({ gate: baseGate({ protocol: "google" }), bodyText: gBody, gateOn: true });
    assert.ok(g !== null);
    assert.equal(g.hit.arrayKey, "contents");
    assert.equal(g.hit.anchorRid, 2);

    const rBody = responsesBody([
        { role: "user", content: "hello" },
        { role: "assistant", content: resContent(2, "world") },
        { role: "user", content: "third" },
    ]);
    const r = probeIncrResend({ gate: baseGate({ protocol: "responses" }), bodyText: rBody, gateOn: true });
    assert.ok(r !== null);
    assert.equal(r.hit.arrayKey, "input");
    assert.equal(r.hit.anchorRid, 2);

    const aBody = anthropicBody([
        { role: "user", content: "hello" },
        { role: "assistant", content: resContent(2, "world") },
        { role: "user", content: "third" },
    ]);
    const a = probeIncrResend({ gate: baseGate({ protocol: "anthropic" }), bodyText: aBody, gateOn: true });
    assert.ok(a !== null);
    assert.equal(a.hit.arrayKey, "messages");
    assert.equal(a.hit.anchorRid, 2);
});

test("probe: google accepts a compress receipt anchor on a functionResponse part (#9076)", () => {
    // The compress receipt is a tool result; on google it rides a user-side
    // functionResponse part. The probe must accept it as an anchor carrier,
    // else a fold that retired the anchored row wedges the re-send.
    const body = googleBody([
        { role: "user", parts: [{ text: "hello" }] },
        { role: "user", parts: [{ functionResponse: { name: "compress", response: { output: "folded " + renderAnchorTag(2) } } }] },
    ]);
    const g = probeIncrResend({ gate: baseGate({ protocol: "google" }), bodyText: body, gateOn: true });
    assert.ok(g !== null, "the probe must accept a receipt anchor on a functionResponse part");
    assert.equal(g.hit.anchorRid, 2);
});

test("probe: responses accepts a compress receipt anchor on a function_call_output item (#9076)", () => {
    // The compress receipt is a tool result; on responses it rides a
    // function_call_output item (no role/content; the anchor is in `output`).
    const body = responsesBody([
        { type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] },
        { type: "function_call_output", call_id: "c1", output: "folded " + renderAnchorTag(2) },
    ]);
    const r = probeIncrResend({ gate: baseGate({ protocol: "responses" }), bodyText: body, gateOn: true });
    assert.ok(r !== null, "the probe must accept a receipt anchor on a function_call_output item");
    assert.equal(r.hit.anchorRid, 2);
});

test("probe: anthropic accepts a compress receipt anchor on a tool_result block (#9076)", () => {
    // The compress receipt is a tool result; on anthropic it rides a
    // tool_result content block in a user element. The probe must accept it
    // as an anchor carrier, else a fold that retired the anchored row wedges.
    const body = anthropicBody([
        { role: "user", content: [{ type: "text", text: "hello" }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "tu1", content: "folded " + renderAnchorTag(2) }] },
    ]);
    const a = probeIncrResend({ gate: baseGate({ protocol: "anthropic" }), bodyText: body, gateOn: true });
    assert.ok(a !== null, "the probe must accept a receipt anchor on a tool_result block");
    assert.equal(a.hit.anchorRid, 2);
});

test("probe: openai accepts a compress receipt anchor on a tool message (#9076)", () => {
    // The compress receipt is a tool result; on openai it rides a role:"tool"
    // message (string content). The probe must accept it as an anchor carrier.
    const body = openaiBody([
        { role: "user", content: "hello" },
        { role: "tool", tool_call_id: "call_1", content: "folded " + renderAnchorTag(2) },
    ]);
    const o = probeIncrResend({ gate: baseGate({ protocol: "openai" }), bodyText: body, gateOn: true });
    assert.ok(o !== null, "the probe must accept a receipt anchor on a tool message");
    assert.equal(o.hit.anchorRid, 2);
});

// --- assembleIncrementalView: ledger seed + decoded tail ---------------------

interface MockRow {
    rid?: number; msgid: string; partNum?: number; tokens: number; type: string;
    bytes: string; role?: string; direction?: "req" | "res";
}
function mockStore(rows: MockRow[]): EgressOpLogStore {
    return { egressStateView: () => rows as never } as unknown as EgressOpLogStore;
}
function coreRow(rid: number, id: string, role: "user" | "assistant", text: string, direction: "req" | "res"): MockRow {
    return { rid, msgid: id, partNum: 0, tokens: 1, type: "text", bytes: JSON.stringify({ id, role, contentType: "text", text }), role, direction };
}
const systemRow = (text: string): MockRow => ({ rid: 0, msgid: "egress-system", partNum: 0, tokens: 1, type: "system", bytes: text, role: "system", direction: "req" });

function hitFrom(body: string, protocol: Proto = "openai"): IncrProbeHit {
    const r = probeIncrResend({ gate: baseGate({ protocol }), bodyText: body, gateOn: true });
    assert.ok(r !== null, "probe must hit to build a test hit");
    return r.hit;
}

test("assemble: seed comes from the ledger, tail is decoded — prefix churn is irrelevant", () => {
    // ledger: system + req rid1 + res rid2 (the anchor)
    const rows = [
        systemRow("SYS"),
        coreRow(1, "u1", "user", "hello", "req"),
        coreRow(2, "a2", "assistant", "world", "res"),
    ];
    // body: the client RE-SERIALIZED the prefix differently (whitespace/key
    // order churn) but echoed the res tag; the new turn is appended. A leading
    // system element feeds bodySystemText (A#F1: systemText is the CURRENT body
    // system, not the ledger row).
    const body = openaiBody([
        { role: "system", content: "SYS" },
        { role: "user", content: "hello" },
        { role: "assistant", content: resContent(2, "world") },
        { role: "user", content: "third" },
    ]);
    const hit = hitFrom(body);
    const v = assembleIncrementalView({ hit, st: mockStore(rows), sessionId: "s", log: LOG() });
    assert.ok(v !== null, "assemble must succeed");
    assert.equal(v.seedCount, 2, "seed = ledger rows 0..anchor (system skipped)");
    assert.equal(v.tailCount, 1);
    assert.equal(v.core.length, 3);
    assert.deepEqual(v.core.map((m) => m.text), ["hello", "world", "third"]);
    assert.deepEqual(v.core.map((m) => m.role), ["user", "assistant", "user"]);
    assert.equal(v.systemText, "SYS", "systemText is the CURRENT body system (A#F1), decoded from the leading run");
});

test("assemble: all four protocols decode their tail and rekey onto the ledger seed", () => {
    const rows = [
        systemRow("SYS"),
        coreRow(1, "u1", "user", "hello", "req"),
        coreRow(2, "a2", "assistant", "world", "res"),
    ];
    for (const proto of ["openai", "anthropic", "google", "responses"] as const) {
        const body = bodyFor(proto, [userEl(proto, "hello"), resEl(proto, 2, "world"), userEl(proto, "third")]);
        const hit = hitFrom(body, proto);
        const v = assembleIncrementalView({ hit, st: mockStore(rows), sessionId: "s", log: LOG() });
        assert.ok(v !== null, `${proto}: assemble must succeed`);
        assert.equal(v.seedCount, 2, `${proto}: seed = ledger rows 0..anchor`);
        assert.equal(v.tailCount, 1, `${proto}: one tail element`);
        assert.deepEqual(v.core.map((m) => m.text), ["hello", "world", "third"], `${proto}: seed+tail rebuilds the conversation`);
    }
});

test("assemble: a STALE anchor (not the ledger's last res rid) -> throws IncrementalResendError", () => {
    const rows = [
        systemRow("SYS"),
        coreRow(1, "u1", "user", "hello", "req"),
        coreRow(2, "a2", "assistant", "world", "res"),
        coreRow(4, "a4", "assistant", "newer", "res"),
    ];
    const body = openaiBody([
        { role: "user", content: "hello" },
        { role: "assistant", content: resContent(2, "world") },
        { role: "user", content: "third" },
    ]);
    const hit = hitFrom(body);
    assert.equal(hit.anchorRid, 2);
    assert.throws(
        () => assembleIncrementalView({ hit, st: mockStore(rows), sessionId: "s", log: LOG() }),
        IncrementalResendError,
        "stale anchor is a hard fail once engaged (no silent full-parse fallback)",
    );
});

test("assemble: #9076 — a later res row booked WITHOUT an anchor (interrupted turn) must not stale the anchor once lastAnchorRid names the issued anchor", () => {
    // Same ledger as the stale test above: res rid2 (the anchored reply) PLUS res
    // rid4 booked by a turn that never reached save() — so it minted a res row
    // (advancing the ledger's last res rid) but issued NO anchor. The client's
    // anchor is rid2: the last anchor the server actually issued.
    const rows = [
        systemRow("SYS"),
        coreRow(1, "u1", "user", "hello", "req"),
        coreRow(2, "a2", "assistant", "world", "res"),
        coreRow(4, "a4", "assistant", "newer", "res"),
    ];
    const body = openaiBody([
        { role: "user", content: "hello" },
        { role: "assistant", content: resContent(2, "world") },
        { role: "user", content: "third" },
    ]);
    const hit = hitFrom(body);
    assert.equal(hit.anchorRid, 2);
    // WITHOUT lastAnchorRid: the check falls back to the scanned last res rid (4),
    // so the pre-fix behavior is preserved (migration shim) — throws.
    assert.throws(
        () => assembleIncrementalView({ hit, st: mockStore(rows), sessionId: "s", log: LOG() }),
        IncrementalResendError,
        "without lastAnchorRid the check still falls back to the ledger's last res rid",
    );
    // WITH lastAnchorRid = 2 (the last ISSUED anchor, persisted by save()): the
    // un-anchored res rid4 is ignored — the anchor is NOT stale and the turn
    // assembles instead of hard-500ing every retry (#9076 deadlock broken).
    const v = assembleIncrementalView({ hit, st: mockStore(rows), sessionId: "s", log: LOG(), lastAnchorRid: 2 });
    assert.ok(v !== null, "the last issued anchor (2) wins over the un-anchored res rid4 — no stale-anchor deadlock");
    assert.equal(v.tailCount, 1);
    assert.deepEqual(v.core.map((m) => m.text), ["hello", "world", "third"]);
    // #3617 two-directional: an EQUAL-anchor normal continue (client anchor 2 ==
    // issued anchor 2) must NOT reconcile. A misfired reconcile would route the
    // turn through buildReconcileOps and — being a reanchor — silently exempt the
    // #8908 chain-anchor guard (egress-record.ts), so this is the cheap guard.
    assert.equal(v.reconcile, false, "an equal-anchor continue is a normal turn, not a reconcile");
    assert.equal(v.reconcileAnchorRid, undefined, "no reconcile boundary on an equal-anchor continue");
});

test("assemble: #9301 — a BEHIND-but-live anchor (a reply's delivery was lost) reconciles instead of hard-500ing", () => {
    // The #9301 deadlock: the client's anchor (rid2) is a LIVE ledger row but sits
    // BEHIND the last anchor the server issued (rid4) — the server booked a reply
    // (rid3 req + rid4 res) whose DELIVERY was lost, so the client never saw it and
    // keeps resending rid2. Pre-fix this hard-500'd on EVERY retry (the session is
    // permanently wedged, no self-heal). Now it reconciles: serve from the client's
    // anchor (the seed stops at rid2) and flag the turn so the record leg retires
    // the orphan rows booked after it (rid3, rid4) — the lost reply is regenerated.
    const rows = [
        systemRow("SYS"),
        coreRow(1, "u1", "user", "hello", "req"),
        coreRow(2, "a2", "assistant", "world", "res"),     // the client's anchor (last reply it RECEIVED)
        coreRow(3, "u3", "user", "tool-result", "req"),     // orphan: booked after, never delivered
        coreRow(4, "a4", "assistant", "lost-reply", "res"), // orphan: the lost reply itself
    ];
    // body: the client resends its conversation — anchor at rid2, tail = its new message.
    const body = openaiBody([
        { role: "user", content: "hello" },
        { role: "assistant", content: resContent(2, "world") },
        { role: "user", content: "third" },
    ]);
    const hit = hitFrom(body);
    assert.equal(hit.anchorRid, 2);
    const logs: string[] = [];
    const v = assembleIncrementalView({
        hit, st: mockStore(rows), sessionId: "s",
        log: (_lvl, msg) => { logs.push(msg); },
        lastAnchorRid: 4, // the server ISSUED anchor 4 (save() ran after the lost reply)
    });
    assert.ok(v !== null, "a behind-but-live anchor must reconcile, NOT hard-fail");
    assert.equal(v.reconcile, true, "the view is flagged for reconcile (the record leg retires the orphans)");
    assert.equal(v.seedCount, 2, "seed = ledger rows up to the CLIENT's anchor (rid2): u1 + a2");
    assert.deepEqual(v.core.map((m) => m.text), ["hello", "world", "third"], "seed (up to the client anchor) + tail — the lost reply (rid4) is NOT in the model input");
    assert.ok(logs.some((m) => m.includes("reconciling") && m.includes("orphan")), "the reconcile is logged loudly (rule 0 observability)");
});

test("assemble: #9301 — an AHEAD anchor (the client carries one past the last issued) still hard-fails", () => {
    // Reconcile is for BEHIND anchors only. An anchor AHEAD of the last issued one is
    // forged / forked — it must still hard-fail (rule 0, no silent full-parse fallback).
    const rows = [
        systemRow("SYS"),
        coreRow(1, "u1", "user", "hello", "req"),
        coreRow(2, "a2", "assistant", "world", "res"),
        coreRow(4, "a4", "assistant", "newer", "res"),
    ];
    const body = openaiBody([
        { role: "user", content: "hello" },
        { role: "assistant", content: resContent(4, "newer") }, // the client claims anchor 4
        { role: "user", content: "third" },
    ]);
    const hit = hitFrom(body);
    assert.equal(hit.anchorRid, 4);
    // The server only ever issued anchor 2. The client claiming 4 is AHEAD — forged.
    assert.throws(
        () => assembleIncrementalView({ hit, st: mockStore(rows), sessionId: "s", log: LOG(), lastAnchorRid: 2 }),
        IncrementalResendError,
        "an anchor ahead of the last issued one is forged — hard fail (reconcile is behind-only)",
    );
});

test("assemble: anchor rid is not a res row in the ledger -> throws IncrementalResendError", () => {
    const rows = [
        systemRow("SYS"),
        coreRow(1, "u1", "user", "hello", "req"),
        coreRow(2, "a2", "assistant", "world", "res"),
    ];
    const body = openaiBody([
        { role: "user", content: "hello" },
        { role: "assistant", content: resContent(2, "world") },
        { role: "user", content: "mid" },
        { role: "assistant", content: resContent(7, "later") },
        { role: "user", content: "third" },
    ]);
    const hit = hitFrom(body);
    assert.equal(hit.anchorRid, 7);
    assert.throws(
        () => assembleIncrementalView({ hit, st: mockStore(rows), sessionId: "s", log: LOG() }),
        IncrementalResendError,
        "an anchor rid absent from the ledger is a hard fail once engaged",
    );
});

// --- #9963/#10137: the dead-anchor flow gate's NEGATIVE branches -----------------
// The gate (src/server/egress-incremental.ts) cuts a dead-but-legitimate anchor at
// its FLOW position (its birth I row persists in the append-only egress_flow) but
// must HARD-FAIL every way a rid can be illegitimate. A regression that flips the
// optional-method shim default (undefined → fail closed) to a silent re-anchor,
// drops the session_id filter, or drops row_type = 'I' would silently accept a
// forged / foreign rid. These pin each negative direction (AGENTS.md gate
// discipline: every gate ships both directions); the positive direction (a
// dead-but-legitimate anchor re-anchors) is pinned by
// tests/repro-case2-dead-anchor.test.ts, which also pins the cross-session scoping
// against the real store.

/** A store whose flow ledger reports an explicit issued-set for egressFlowBirthSeqs.
 *  Birth op_seq = rid in these shims (issuance order ascends with rid), so the
 *  assembler's flow-position cut behaves exactly as the issued-set implies. */
function mockStoreWithFlow(rows: MockRow[], issued: (rid: number) => boolean): EgressOpLogStore {
    return {
        egressStateView: () => rows as never,
        egressFlowBirthSeqs: (_sid: string, rids: readonly number[]) => {
            const m = new Map<number, number>();
            for (const rid of rids) if (issued(rid)) m.set(rid, rid);
            return m;
        },
    } as unknown as EgressOpLogStore;
}

test("assemble: #9963 — a NEVER-ISSUED (forged) anchor rid hard-fails even with a non-empty live view", () => {
    const rows = [
        systemRow("SYS"),
        coreRow(1, "u1", "user", "hello", "req", ),
        coreRow(2, "a2", "assistant", "world", "res"),
    ];
    // The flow ledger explicitly reports rid 99 as never issued (no birth I row),
    // while rid 2 (a live row) is issued — so only the cited anchor is illegitimate.
    const st = mockStoreWithFlow(rows, (rid) => rid === 2);
    const body = openaiBody([
        { role: "user", content: "hello" },
        { role: "assistant", content: resContent(99, "ghost") }, // the client cites a forged rid 99
        { role: "user", content: "third" },
    ]);
    const hit = hitFrom(body);
    assert.equal(hit.anchorRid, 99);
    assert.throws(
        () => assembleIncrementalView({ hit, st, sessionId: "s", log: LOG() }),
        IncrementalResendError,
        "a forged rid (no birth row in the flow) must hard-fail — never a silent re-anchor (rule 0)",
    );
});

test("assemble: #9963 — a dead-but-legitimate anchor with an EMPTY live view hard-fails (nothing to re-anchor to)", () => {
    // Legitimate (the flow has a birth row for rid 2) but the live view is empty:
    // there is no row to cut after, so a re-anchor would be a false resolution.
    const st = mockStoreWithFlow([], (_rid) => true);
    const body = openaiBody([
        { role: "user", content: "hello" },
        { role: "assistant", content: resContent(2, "world") },
        { role: "user", content: "third" },
    ]);
    const hit = hitFrom(body);
    assert.equal(hit.anchorRid, 2);
    assert.throws(
        () => assembleIncrementalView({ hit, st, sessionId: "s", log: LOG() }),
        IncrementalResendError,
        "a legitimate dead anchor with an empty live view must hard-fail (rule 0: never a false resolution)",
    );
});

test("assemble: #9963/#10137 — a store WITHOUT egressFlowBirthSeqs (shim) fails CLOSED on a dead anchor", () => {
    const rows = [
        systemRow("SYS"),
        coreRow(1, "u1", "user", "hello", "req", ),
        coreRow(2, "a2", "assistant", "world", "res"),
    ];
    // mockStore implements ONLY egressStateView. The optional-method shim
    // (st.egressFlowBirthSeqs?.(...) === undefined) must fail closed — never
    // silently re-anchor on a store that cannot attest the flow position (the
    // documented default on the EgressOpLogStore interface).
    const st = mockStore(rows);
    const body = openaiBody([
        { role: "user", content: "hello" },
        { role: "assistant", content: resContent(99, "ghost") },
        { role: "user", content: "third" },
    ]);
    const hit = hitFrom(body);
    assert.throws(
        () => assembleIncrementalView({ hit, st, sessionId: "s", log: LOG() }),
        IncrementalResendError,
        "the undefined shim default must hard-fail a dead anchor — never silently re-anchor",
    );
});

test("assemble: #9963 — a dead-but-legitimate anchor re-anchors to a live view with NO compression carrier (generic, not fold-specific)", () => {
    // The general case the fix must honor: the anchored row died from something
    // OTHER than a compress fold, so the live view holds NO acp_summary carrier.
    // Anchor legitimacy is a plain "was this rid ever issued" check against the
    // append-only flow — nothing to do with compression. rid 5 was issued (a birth
    // row exists in the flow) but is no longer live; the live view is just system +
    // two content rows. The re-anchor must still succeed and seed the whole live
    // view — proving no block ledger / coveredRanges / carrier is consulted on this
    // path. (Pre-fix, a dead anchor hard-500ed here regardless of cause.)
    const rows = [
        systemRow("SYS"),
        coreRow(1, "u1", "user", "hello", "req"),
        coreRow(2, "a2", "assistant", "world", "res"),
    ];
    const st = mockStoreWithFlow(rows, (rid) => rid === 1 || rid === 2 || rid === 5);
    const body = openaiBody([
        { role: "user", content: "hello" },
        { role: "assistant", content: resContent(5, "ghost") }, // the dead anchor rid 5
        { role: "user", content: "third" },
    ]);
    const hit = hitFrom(body);
    assert.equal(hit.anchorRid, 5);
    const v = assembleIncrementalView({ hit, st, sessionId: "s", log: LOG() });
    assert.ok(v !== null, "a dead-but-legitimate anchor must re-anchor on a carrier-less view, not throw");
    const coreText = v.core.map((m) => m.text ?? "").join("\n");
    assert.match(coreText, /hello/, "the re-anchored seed carries the live view's user row");
    assert.match(coreText, /world/, "the re-anchored seed carries the live view's assistant row");
});

// --- #10137: anchor POSITION comes from the flow (birth order), not a live rid scan ---
// #9963 moved anchor LEGITIMACY to the append-only flow; #10137 moves POSITION there too.
// A fold splices its summary carrier MID-VIEW at the current MAX rid, so the live view's
// rid does NOT ascend with position. The old "first live rid >= anchor" cut stopped at the
// carrier and dropped still-live PRE-anchor rows positioned after it (symptom 1); a dead
// anchor also skipped reconcile entirely, so the resent tail re-booked under fresh rids
// beside the undelivered orphan band -> permanent duplicates (symptom 2); and a fold that
// covered everything below the anchor left an empty seed that hard-failed/wedged (symptom 3).
// Birth op_seq == rid in the shim (rids are dense/one-shot, so issuance ascends with rid); a
// carrier is a row born LATE (high rid) but spliced EARLY (mid-view) — exactly a fold carrier's
// rid/position effect. NO D-range / carrier / block-ledger is consulted (the #10143 coupling).

test("assemble: #10137 symptom 1+2 — a mid-view high-rid carrier does NOT drop still-live pre-anchor rows; the dead anchor reconciles at the live cut", () => {
    // View position order (rid NON-monotonic): pre-anchor r1,r2; fold-1 carrier rid81 spliced
    // mid-view; still-live pre-anchor r21,r22 AFTER the carrier; fold-2 carrier rid82; post-anchor
    // orphan r41,r42. The dead anchor rid35 sits (in flow order) between r22 and the fold-2 region.
    // The old rid-scan cut at the FIRST rid>=35 (carrier rid81) and dropped r21,r22; the flow cut keeps them.
    const rows = [
        systemRow("SYS"),
        coreRow(1, "u1", "user", "pre1", "req"),
        coreRow(2, "a2", "assistant", "pre2", "res"),
        coreRow(81, "fold1", "assistant", "FOLD1 carrier summary", "res"),
        coreRow(21, "u21", "user", "mid21 pre-anchor live", "req"),
        coreRow(22, "a22", "assistant", "mid22 pre-anchor live", "res"),
        coreRow(82, "fold2", "assistant", "FOLD2 carrier summary", "res"),
        coreRow(41, "u41", "user", "post41 orphan", "req"),
        coreRow(42, "a42", "assistant", "post42 orphan", "res"),
    ];
    const st = mockStoreWithFlow(rows, () => true); // every cited rid was issued (birth seq = rid)
    const body = openaiBody([
        { role: "user", content: "hello" },
        { role: "assistant", content: resContent(35, "ghost") }, // dead anchor rid35 (folded away)
        { role: "user", content: "third" },
    ]);
    const hit = hitFrom(body);
    assert.equal(hit.anchorRid, 35);
    const v = assembleIncrementalView({ hit, st, sessionId: "s", log: LOG() });
    const seedText = v.seed.map((m) => m.text ?? "").join("\n");
    // symptom 1: still-live PRE-anchor rows positioned AFTER the mid-view carrier survive the cut.
    assert.match(seedText, /mid21 pre-anchor live/, "the flow-position cut keeps pre-anchor rows after the mid-view carrier (the rid-scan dropped them)");
    assert.match(seedText, /mid22 pre-anchor live/, "both pre-anchor rows after the carrier ride the seed");
    assert.match(seedText, /pre1/, "rows before the carrier ride the seed");
    // the fold-1 carrier summarizes a PRE-anchor region -> spliced before the cut -> rides the seed.
    assert.match(seedText, /FOLD1 carrier summary/, "a carrier spliced before the cut (pre-anchor region) rides the seed");
    // post-anchor rows + the fold-2 carrier are the orphan band -> NOT in the seed.
    assert.doesNotMatch(seedText, /post41 orphan/, "post-anchor rows are above the cut (orphan band), not in the seed");
    assert.doesNotMatch(seedText, /post42 orphan/, "post-anchor rows are above the cut");
    assert.doesNotMatch(seedText, /FOLD2 carrier summary/, "the post-anchor fold carrier is above the cut (orphan band)");
    // symptom 2: a dead anchor RECONCILES (scoped to the LIVE cut row), not a plain upsert.
    assert.equal(v.reconcile, true, "a dead-but-legitimate anchor must reconcile the orphan band (old code skipped reconcile -> permanent duplicates)");
    assert.equal(v.reconcileAnchorRid, 22, "the reconcile is scoped to the LIVE cut row (rid22), never the dead anchor rid35 — buildReconcileOps always gets a live rid");
});

test("assemble: #10137 symptom 3 — a fold that covered everything below the anchor yields an EMPTY seed that still assembles (no wedge)", () => {
    // The dead anchor rid2 is the earliest-born message; a fold covered everything below it, so NO
    // live message row was issued at/before it (carrier rid81 + post-anchor rid41/42 were all born
    // later). The flow cut is empty -> an empty seed served from the client's tail alone. A legitimate
    // post-fold state, not a corrupt ledger: it must NOT hard-fail/wedge (the old empty-seed throw wedged it).
    const rows = [
        systemRow("SYS"),
        coreRow(81, "fold1", "assistant", "FOLD carrier summary", "res"),
        coreRow(41, "u41", "user", "post41", "req"),
        coreRow(42, "a42", "assistant", "post42", "res"),
    ];
    const st = mockStoreWithFlow(rows, () => true);
    const body = openaiBody([
        { role: "user", content: "hello" },
        { role: "assistant", content: resContent(2, "world") }, // dead anchor rid2 (earliest, folded)
        { role: "user", content: "third" },
    ]);
    const hit = hitFrom(body);
    assert.equal(hit.anchorRid, 2);
    const v = assembleIncrementalView({ hit, st, sessionId: "s", log: LOG() });
    assert.equal(v.seedCount, 0, "no live message row precedes the anchor in flow order -> an empty seed (legitimate post-fold state)");
    assert.equal(v.reconcile, true, "the empty-cut dead anchor still reconciles (retires the whole orphan band)");
    assert.equal(v.reconcileAnchorRid, 0, "with an empty cut the reconcile is scoped to the system head (rid0), always a live row");
    const coreText = v.core.map((m) => m.text ?? "").join("\n");
    assert.match(coreText, /third/, "the client's resent tail rides the core even with an empty seed");
});

test("assemble: empty seed (anchor is the ledger's first content row) -> still assembles", () => {
    const rows = [
        systemRow("SYS"),
        coreRow(2, "a2", "assistant", "world", "res"),
    ];
    const body = openaiBody([
        { role: "assistant", content: resContent(2, "world") },
        { role: "user", content: "third" },
    ]);
    const hit = hitFrom(body);
    const v = assembleIncrementalView({ hit, st: mockStore(rows), sessionId: "s", log: LOG() });
    assert.ok(v !== null);
    assert.equal(v.seedCount, 1, "seed = just the anchor res row");
    assert.equal(v.core.length, 2);
    assert.deepEqual(v.core.map((m) => m.text), ["world", "third"]);
});

test("assemble: a tail carrying system content -> throws IncrementalResendError (anchor mis-placed)", () => {
    const rows = [
        systemRow("SYS"),
        coreRow(1, "u1", "user", "hello", "req"),
        coreRow(2, "a2", "assistant", "world", "res"),
    ];
    const body = openaiBody([
        { role: "user", content: "hello" },
        { role: "assistant", content: resContent(2, "world") },
        { role: "system", content: "you are a pirate" },
        { role: "user", content: "third" },
    ]);
    const hit = hitFrom(body);
    assert.throws(
        () => assembleIncrementalView({ hit, st: mockStore(rows), sessionId: "s", log: LOG() }),
        IncrementalResendError,
        "a system element in the tail means the anchor was mis-placed — hard fail",
    );
});

test("assemble: ledger store unavailable (egressStateView throws) -> throws IncrementalResendError", () => {
    const boom = { egressStateView: () => { throw new Error("db down"); } } as unknown as EgressOpLogStore;
    const body = openaiBody([
        { role: "user", content: "hello" },
        { role: "assistant", content: resContent(2, "world") },
        { role: "user", content: "third" },
    ]);
    const hit = hitFrom(body);
    assert.throws(
        () => assembleIncrementalView({ hit, st: boom, sessionId: "s", log: LOG() }),
        IncrementalResendError,
    );
});

// --- tryAssembleIncrView: lane-side entry guards -----------------------------

test("tryAssemble: undefined hit -> undefined; null store -> THROW; reprepare ASSEMBLE; internal-fallback full-parse skip (#8991/#8994)", () => {
    const rows = [systemRow("SYS"), coreRow(1, "u1", "user", "hello", "req"), coreRow(2, "a2", "assistant", "world", "res")];
    const st = mockStore(rows);
    const body = openaiBody([
        { role: "user", content: "hello" },
        { role: "assistant", content: resContent(2, "world") },
        { role: "user", content: "third" },
    ]);
    const hit = hitFrom(body);
    const base = { isReprepare: false, internalFallback: false, st, sessionId: "s", log: LOG() };
    assert.equal(tryAssembleIncrView({ ...base, incrHit: undefined }), undefined, "no hit");
    // #8994 rule 0: a probe-engaged hit with an unavailable store must FAIL LOUD
    // (throw), not return undefined — undefined would send the lane to silently
    // full-parse the (possibly truncated) [anchor+delta] body, dropping the prefix.
    assert.throws(
        () => tryAssembleIncrView({ ...base, incrHit: hit, st: null }),
        IncrementalResendError,
        "store unavailable -> loud throw, not silent full-parse",
    );
    // #8994 rule 0: a NORMAL-lane re-prepare no longer bails to the caller's
    // full parse — for a truncated [anchor+delta] body that would silently drop
    // every message before the anchor. It re-runs the assemble against the
    // CURRENT ledger instead; a stale anchor throws IncrementalResendError (loud).
    assert.ok(tryAssembleIncrView({ ...base, incrHit: hit, isReprepare: true }) !== undefined, "re-prepare assembles (no silent full-parse fallback)");
    // #8991: an internalFallback lane (zcode memory / degraded /
    // compression-proxy) carries a payload that is NOT the session's echoed
    // conversation, so assembling it from the session ledger would be wrong —
    // its full-parse skip is preserved (undefined -> caller full-parses).
    // (The pi-subagent channel left this list in #9006 — its payload is the
    // child session's own echoed conversation — but the flag itself is generic
    // and the skip stays for the lanes that remain.)
    assert.equal(tryAssembleIncrView({ ...base, incrHit: hit, internalFallback: true }), undefined, "internal fallback keeps its full-parse skip (#8991 non-session payload)");
    const v = tryAssembleIncrView({ ...base, incrHit: hit });
    assert.ok(v !== null && v !== undefined, "the armed path assembles");
});

test("tryAssemble: an ENGAGED assemble failure PROPAGATES IncrementalResendError (not undefined) — the lane hard-fail rethrow depends on this", () => {
    // The lane prepare functions call tryAssembleIncrView inside their broad
    // kernel-transform catch. Round-4 BUG-1 was that the catch swallowed
    // IncrementalResendError (not on the rethrow list) and forwarded a
    // half-built body (google contents:[], responses input:null, anthropic
    // TypeError). The fix is the catch rethrow in all three lanes; this test
    // pins the OTHER half of the chain: once engaged, a failure must surface
    // as a THROW from tryAssembleIncrView (never undefined, which the lane
    // misreads as "not applicable" and full-parses). Stale anchor = engaged fail.
    const rows = [
        systemRow("SYS"),
        coreRow(1, "u1", "user", "hello", "req"),
        coreRow(2, "a2", "assistant", "world", "res"),
        coreRow(4, "a4", "assistant", "newer", "res"),
    ];
    const body = openaiBody([
        { role: "user", content: "hello" },
        { role: "assistant", content: resContent(2, "world") },
        { role: "user", content: "third" },
    ]);
    const hit = hitFrom(body);
    assert.equal(hit.anchorRid, 2, "probe armed on the echoed rid 2");
    assert.throws(
        () => tryAssembleIncrView({ incrHit: hit, isReprepare: false, internalFallback: false, st: mockStore(rows), sessionId: "s", log: LOG() }),
        IncrementalResendError,
        "engaged failure propagates as a throw out of the lane-side entry",
    );
});

test("tryAssemble: an EMPTY ledger bootstraps from the conversation itself — not a throw, not a full parse (#9633 supersedes #9006 W1)", () => {
    // A forked child inherits the parent's history (and its res tags) on its first
    // turn, against an EMPTY ledger. #9633: the full-parse bootstrap is retired —
    // the assembler books the whole conversation as the first turn (seed empty,
    // tail = the conversation) instead of handing the request to a full parse.
    const body = openaiBody([
        { role: "user", content: "hello" },
        { role: "assistant", content: resContent(2, "world") },
        { role: "user", content: "third" },
    ]);
    const hit = hitFrom(body);
    assert.ok(hit !== undefined && hit.anchorRid === 2, "probe armed on the inherited rid 2");
    const v = tryAssembleIncrView({ incrHit: hit, isReprepare: false, internalFallback: false, st: mockStore([]), sessionId: "s", log: LOG() });
    assert.ok(v !== undefined && v !== null, "#9633: the empty ledger bootstraps — the conversation books as the first turn");
    assert.equal(v.seedCount, 0);
    assert.equal(v.tailCount, 3);
    assert.equal(v.core.length, 3);
    // Contrast: a NON-empty ledger whose anchor is absent still throws (loud) — the
    // guard only covers the bootstrap case, it never silences a real stale anchor.
    const staleRows = [systemRow("SYS"), coreRow(1, "u1", "user", "hello", "req"), coreRow(4, "a4", "assistant", "newer", "res")];
    assert.throws(
        () => tryAssembleIncrView({ incrHit: hit, isReprepare: false, internalFallback: false, st: mockStore(staleRows), sessionId: "s", log: LOG() }),
        IncrementalResendError,
        "non-empty ledger with a stale anchor still throws (the guard does not silence it)",
    );
});

test("tryAssemble(#9604): a BOOTSTRAP re-send (no anchor, no model reply) against a NON-EMPTY ledger -> loud IncrementalResendError, never a silent re-book (#9636/#8953)", () => {
    // The #9604 shape: a stateless client re-sends a full history it holds with NO
    // server identity — no <bili-anchor>, no dir="res" reply to fork on (a body of
    // only client turns). The probe has no fork point -> a BOOTSTRAP hit. The ledger
    // is NON-empty (it already holds this conversation, possibly folded).
    //
    // Owner ruling (2026-12-28): recognizing such an echo by CONTENT is unreliable
    // and violates #8953 (identity-only absorption, no content guessing), so the
    // assembler fails LOUD (#9636) instead of re-writing the conversation. The real
    // fix is a client identity channel (rid/anchor on the re-send) that makes
    // recognition 100% certain — tracked separately; until then this throws.
    const body = openaiBody([
        { role: "user", content: "hello" },
        { role: "assistant", content: "world" },
        { role: "user", content: "third" },
    ]);
    const hit = hitFrom(body);
    assert.ok(hit !== undefined && hit.bootstrap === true, "a body of only client turns (no anchor, no res reply) is a bootstrap hit");
    const rows = [systemRow("SYS"), coreRow(1, "u1", "user", "hello", "req"), coreRow(2, "a2", "assistant", "world", "res")];
    assert.throws(
        () => tryAssembleIncrView({ incrHit: hit, isReprepare: false, internalFallback: false, st: mockStore(rows), sessionId: "s", log: LOG() }),
        IncrementalResendError,
        "#9604/#9636: a bootstrap re-send against a non-empty ledger errors loudly — no silent re-book, no content-guessing (#8953)",
    );
});

test("tryAssemble: a view-read FAILURE falls through to a loud throw, not a silent undefined (#9006 W1)", () => {
    // The guard reads the view to test for emptiness; if that read THROWS, the guard
    // must not swallow it into a silent full-parse. Its catch leaves ledgerEmpty=false,
    // so assembleIncrementalView re-reads the same view and surfaces the failure loudly
    // (IncrementalResendError) — a corrupt ledger never degrades into a quiet re-parse.
    const body = openaiBody([
        { role: "user", content: "hello" },
        { role: "assistant", content: resContent(2, "world") },
        { role: "user", content: "third" },
    ]);
    const hit = hitFrom(body);
    const boom = { egressStateView: () => { throw new Error("db down"); } } as unknown as EgressOpLogStore;
    assert.throws(
        () => tryAssembleIncrView({ incrHit: hit, isReprepare: false, internalFallback: false, st: boom, sessionId: "s", log: LOG() }),
        IncrementalResendError,
        "a view-read failure surfaces as a throw (the guard's catch falls through, never silently full-parses)",
    );
});

test("tryAssemble: a DISCARDED body against an EMPTY ledger -> DiscardedBodyError, loud at the assembler (#9633 — no caller full parse remains)", () => {
    // #9633: the bootstrap fails closed on a discarded prefix — the bytes are gone
    // and the ledger is empty, so there is nothing to book. The 400 (non-retryable)
    // surfaces HERE, not at a caller full parse (which no longer exists on this path).
    const body = openaiBody([
        { role: "user", content: "hello" },
        { role: "assistant", content: resContent(2, "world") },
        { role: "user", content: "third" },
    ]);
    const hit = hitFrom(body);
    const discardedHit = { ...hit, body: { ...hit.body, discardedBody: true } as typeof hit.body };
    assert.throws(
        () => tryAssembleIncrView({ incrHit: discardedHit, isReprepare: false, internalFallback: false, st: mockStore([]), sessionId: "s", log: LOG() }),
        DiscardedBodyError,
        "discarded prefix + empty ledger -> DiscardedBodyError (400, non-retryable)",
    );
});

// --- #9496: anchor-lost -> fork on the last model reply, serve only the delta ---
//
// The wire anchor (<bili-anchor>) now rides the think/reasoning channel (#9471).
// A client that strips that channel (or a protocol that encrypts it) delivers a
// body with NO <bili-anchor> even though the server DID issue one. The probe
// must NOT read "no anchor" as "fresh session" (issue #9496 requirement 1): it
// forks on the LAST model-reply element and the LEDGER (lastAnchorRid) decides
// whether this is a true anchor-loss. Once engaged, a failure throws loudly —
// NEVER a silent full parse (rule 0 / requirement 2). The fork's OWN res tag
// (stamped at record time) names the ledger cut rid; a reply with no res tag
// (tool-call / reasoning, #9036) falls back to the issued lastAnchorRid.

/** A server-reply element WITHOUT the <bili-anchor> wire tag — the anchor-lost
 *  shape: the res citation tag (stamped at record time, egress-record.ts) rides
 *  in the content, but the reply-end <bili-anchor> was stripped by the client. */
function resContentNoAnchor(rid: number, text: string, tokens = 1): string {
    return acpTag(indexToRef(rid), tokens, "assistant", undefined, "res") + "\n" + text;
}
function resElNoAnchor(p: Proto, rid: number, text: string): unknown {
    const tag = resContentNoAnchor(rid, text);
    if (p === "google") return { role: "model", parts: [{ text: tag }] };
    if (p === "anthropic") return { role: "assistant", content: [{ type: "text", text: tag }] };
    return { role: "assistant", content: tag };
}
/** probe a body that must take the anchor-lost arm. */
function anchorLostHitFrom(body: string, protocol: Proto = "openai"): IncrProbeHit {
    const r = probeIncrResend({ gate: baseGate({ protocol }), bodyText: body, gateOn: true });
    assert.ok(r !== null, "anchor-lost probe must hit");
    assert.equal(r.hit.anchorLost, true, "probe must flag anchorLost");
    return r.hit;
}

test("probe(#9496): no <bili-anchor> + a model reply -> fork on the last model reply, flag anchorLost", () => {
    // The client stripped the think-channel anchor. The body still carries the
    // server's res citation tag in the reply content. The probe must NOT read
    // "no anchor" as "fresh session": it forks on the last model-reply element.
    const body = openaiBody([
        { role: "user", content: "hello" },
        { role: "assistant", content: resContentNoAnchor(2, "world") },
        { role: "user", content: "third" },
    ]);
    const hit = anchorLostHitFrom(body);
    assert.equal(hit.anchorIndex, 1, "fork = the last model-reply element");
    assert.equal(hit.anchorLostRid, 2, "the fork element's own res tag names its ledger rid");
    assert.equal(hit.total, 3);
    assert.equal(hit.anchorRid, -1, "the anchored-path rid is a dummy on this arm");
});

test("probe(#9496): no <bili-anchor> + NO model reply -> a BOOTSTRAP hit (#9633 — the first-booking ruling moves into the assembler)", () => {
    // Issue #9496 requirement 1: a first turn, a context reset, or an id-reused
    // fresh session ALL look like "no anchor" here. #9633: with no model reply to
    // fork on, the probe returns a BOOTSTRAP hit — the whole conversation is the
    // tail; the assembler books it onto an empty ledger, and a NON-empty ledger
    // is a loud divergence (IncrementalResendError) instead of a silent re-parse.
    const body = openaiBody([
        { role: "user", content: "hello" },
        { role: "user", content: "third" },
    ]);
    const r = probeIncrResend({ gate: baseGate(), bodyText: body, gateOn: true });
    assert.ok(r !== null && r.hit.bootstrap === true, "no model reply -> no fork -> bootstrap (the conversation is the tail)");
});

test("probe(#9496): all four protocols fork on the last model reply", () => {
    for (const proto of ["openai", "anthropic", "google", "responses"] as const) {
        const body = bodyFor(proto, [userEl(proto, "hello"), resElNoAnchor(proto, 2, "world"), userEl(proto, "third")]);
        const hit = anchorLostHitFrom(body, proto);
        assert.equal(hit.anchorIndex, 1, `${proto}: fork = last model reply`);
        assert.equal(hit.anchorLostRid, 2, `${proto}: res tag names rid 2`);
    }
});

test("probe(#9496): responses' output_text carrier is read — the real responses wire shape (NIT-1)", () => {
    // acp-tag-wire.ts mints responses assistant items as
    // {type:"message", role:"assistant", content:[{type:"output_text", text}]}.
    // textCarrier must read the output_text block (not just openai's string
    // content) so the fork's own stamp is found on the responses protocol.
    const forkEl = { role: "assistant", content: [{ type: "output_text", text: resContentNoAnchor(2, "world") }] };
    const body = responsesBody([userEl("responses", "hello"), forkEl, userEl("responses", "third")]);
    const hit = anchorLostHitFrom(body, "responses");
    assert.equal(hit.anchorIndex, 1, "fork = the assistant element");
    assert.equal(hit.anchorLostRid, 2, "the output_text carrier's stamp names rid 2");
});

test("probe(#9496): google thought:true parts are skipped — the non-thought carrier's stamp wins (NIT-2)", () => {
    // The wire stamper's google branch requires p.thought !== true, so the
    // model's own stamp rides a NON-thought part. A thought part quoting an
    // old stamp must not win; textCarrier skips thought===true parts.
    const quoted = acpTag(indexToRef(2), 1, "assistant", undefined, "res");
    const forkEl = { role: "model", parts: [
        { text: "a thought part once quoted " + quoted + " verbatim", thought: true },
        { text: resContentNoAnchor(4, "second") },
    ] };
    const body = googleBody([userEl("google", "hello"), forkEl, userEl("google", "third")]);
    const hit = anchorLostHitFrom(body, "google");
    assert.equal(hit.anchorIndex, 1, "fork = the model element");
    assert.equal(hit.anchorLostRid, 4, "the non-thought part's stamp (rid 4), NOT the thought part's quoted rid 2");
});

test("tryAssemble(#9496): anchor-lost + NO issued anchor -> cuts at the LIVE fork stamp (F3 fallback, #9633 — no silent full parse)", () => {
    // The ledger never issued an anchor (a crashed turn booked the res row but
    // died before minting one). #9633: the silent full parse is retired — the
    // assembler's F3 fallback cuts at the fork stamp when the row is LIVE in the
    // ledger, and throws loudly when both cut candidates are dead.
    const rows = [systemRow("SYS"), coreRow(1, "u1", "user", "hello", "req"), coreRow(2, "a2", "assistant", "world", "res")];
    const body = openaiBody([
        { role: "user", content: "hello" },
        { role: "assistant", content: resContentNoAnchor(2, "world") },
        { role: "user", content: "third" },
    ]);
    const hit = anchorLostHitFrom(body);
    const v = tryAssembleIncrView({ incrHit: hit, isReprepare: false, internalFallback: false, st: mockStore(rows), sessionId: "s", log: LOG(), lastAnchorRid: undefined });
    assert.ok(v !== undefined && v !== null, "#9633: the live fork stamp is a valid cut — assemble, never full-parse");
    assert.equal(v.seedCount, 2, "seed = ledger rows up to the fork rid (system skipped)");
    assert.equal(v.tailCount, 1);
    assert.deepEqual(v.core.map((m) => m.text), ["hello", "world", "third"]);
});

test("tryAssemble(#9496): anchor-lost + issued anchor -> assembles from the fork, NO silent full parse", () => {
    // The ledger DID issue an anchor (lastAnchorRid=2) but the body carries none:
    // a TRUE anchor-loss (the client stripped the think-channel anchor). The
    // assemble serves seed-from-ledger + decoded delta tail.
    const rows = [systemRow("SYS"), coreRow(1, "u1", "user", "hello", "req"), coreRow(2, "a2", "assistant", "world", "res")];
    const body = openaiBody([
        { role: "user", content: "hello" },
        { role: "assistant", content: resContentNoAnchor(2, "world") },
        { role: "user", content: "third" },
    ]);
    const hit = anchorLostHitFrom(body);
    const v = tryAssembleIncrView({ incrHit: hit, isReprepare: false, internalFallback: false, st: mockStore(rows), sessionId: "s", log: LOG(), lastAnchorRid: 2 });
    assert.ok(v !== undefined && v !== null, "a true anchor-loss assembles (no silent full parse)");
    assert.equal(v.seedCount, 2, "seed = ledger rows up to the cut rid (system skipped)");
    assert.equal(v.tailCount, 1);
    assert.deepEqual(v.core.map((m) => m.text), ["hello", "world", "third"]);
    assert.equal(v.reconcile, false, "anchor-lost has NO staleness/reconcile — the fork IS the cut");
});

test("assemble(#9496): anchor-lost with NEITHER cut live -> throws (divergent / different session, no silent full parse)", () => {
    // The fork's res tag names rid 99 AND the issued anchor names rid 50 — the
    // ledger booked neither: this body diverges from the ledger (a different /
    // forked session reusing the id). Rule 0: hard fail, NEVER a silent full
    // parse. (A DEAD fork stamp with a LIVE issued anchor is NOT this case — it
    // falls back to the issued anchor; see the recovery test below.)
    const rows = [systemRow("SYS"), coreRow(1, "u1", "user", "hello", "req"), coreRow(2, "a2", "assistant", "world", "res")];
    const body = openaiBody([
        { role: "user", content: "hello" },
        { role: "assistant", content: resContentNoAnchor(99, "world") },
        { role: "user", content: "third" },
    ]);
    const hit = anchorLostHitFrom(body);
    assert.equal(hit.anchorLostRid, 99);
    assert.throws(
        () => assembleIncrementalView({ hit, st: mockStore(rows), sessionId: "s", log: LOG(), lastAnchorRid: 50 }),
        IncrementalResendError,
        "neither cut rid is a live ledger row -> hard fail (no silent full parse)",
    );
});

test("probe(#9506): a bare assistant turn (no res tag, no tool call) is NOT a fork — the client's own turn must not swallow the anchor-lost fork", () => {
    // #9506: a CLIENT's own assistant turn (prefill / injected history / a
    // hardcoded test step) is structurally identical to a stamp-stripped model
    // reply — bare assistant text with neither a res tag nor a tool_calls block.
    // The old role-based fork landed on it, served an EMPTY tail, and SILENTLY
    // DROPPED the client's new content (the fork element is in neither the
    // ledger seed nor the tail-after-fork). The fork must SKIP it and land on
    // the last GENUINE model reply (the stamped text reply at index 1), leaving
    // the client turn to ride in the tail.
    const body = openaiBody([
        { role: "user", content: "hello" },
        { role: "assistant", content: resContentNoAnchor(2, "world") },
        { role: "assistant", content: "a client-side turn, no res tag, no tool call" },
        { role: "user", content: "third" },
    ]);
    const hit = anchorLostHitFrom(body);
    assert.equal(hit.anchorIndex, 1, "fork = the stamped model reply (index 1), NOT the client's bare assistant turn (index 2)");
    assert.equal(hit.anchorLostRid, 2, "the stamped reply's res tag names its ledger rid");
});

test("probe(#9506): a body of ONLY client turns (no genuine model reply) -> a BOOTSTRAP hit (#9633 — every element books, nothing dropped)", () => {
    // With no stamped reply and no tool call anywhere, there is no genuine model
    // reply to fork on -> fork<0 -> #9633: the probe returns a BOOTSTRAP hit —
    // the whole conversation is the tail (every element books; the non-dropping
    // ruling the full parse used to provide).
    const body = openaiBody([
        { role: "user", content: "hello" },
        { role: "assistant", content: "client turn 1" },
        { role: "user", content: "third" },
        { role: "assistant", content: "client turn 2" },
    ]);
    const r = probeIncrResend({ gate: baseGate(), bodyText: body, gateOn: true });
    assert.ok(r !== null && r.hit.bootstrap === true, "no stamped reply and no tool call -> no fork -> bootstrap");
    assert.equal(r.hit.total, 4);
});

test("assemble(#9506): the client's bare assistant turn rides in the TAIL (re-books, not silently dropped)", () => {
    // The fork lands on the stamped reply (index 1); the client's bare assistant
    // turn (index 2) and the new user turn (index 3) form the tail, so the
    // client's content RE-BOOKS from the body instead of vanishing into the
    // seed/tail gap (#9506).
    const rows = [systemRow("SYS"), coreRow(1, "u1", "user", "hello", "req"), coreRow(2, "a2", "assistant", "world", "res")];
    const body = openaiBody([
        { role: "user", content: "hello" },
        { role: "assistant", content: resContentNoAnchor(2, "world") },
        { role: "assistant", content: "client-side turn content" },
        { role: "user", content: "third" },
    ]);
    const hit = anchorLostHitFrom(body);
    const v = assembleIncrementalView({ hit, st: mockStore(rows), sessionId: "s", log: LOG(), lastAnchorRid: 2 });
    assert.ok(v !== null);
    assert.equal(v.seedCount, 2, "cut at the stamped reply rid 2");
    const texts = v.core.map((m) => m.text ?? "");
    assert.ok(texts.some((t) => t.includes("client-side turn content")), "the client's turn RE-ENTERS via the tail (not silently dropped)");
    assert.ok(texts.some((t) => t.includes("third")), "the new user turn is in the tail");
});

test("assemble(#9496): dead fork stamp + LIVE issued anchor -> falls back to the issued anchor AND the fork element re-enters the tail (content re-books, no silent drop)", () => {
    // F3: the fork's early-minted stamp names a DISCARDED partial row (deferred
    // booking failed; the client still holds the wire bytes), but the issued
    // anchor is a live prior row. Falling back to the issued anchor keeps the
    // incremental path — the partial row re-enters as new content and re-books
    // from the body (the tail now STARTS AT the fork element, offset 0, since its
    // dead row is not in the seed - IMPORTANT-1 review round 2). A throw here would
    // be a permanent 500 wedge with no self-heal.
    const rows = [systemRow("SYS"), coreRow(1, "u1", "user", "hello", "req"), coreRow(2, "a2", "assistant", "world", "res")];
    const body = openaiBody([
        { role: "user", content: "hello" },
        { role: "assistant", content: resContentNoAnchor(99, "discarded partial reply") },
        { role: "user", content: "third" },
    ]);
    const hit = anchorLostHitFrom(body);
    assert.equal(hit.anchorLostRid, 99, "the fork stamp names a rid the ledger never booked");
    const v = assembleIncrementalView({ hit, st: mockStore(rows), sessionId: "s", log: LOG(), lastAnchorRid: 2 });
    assert.ok(v !== null, "a live issued anchor recovers the cut (no throw)");
    assert.equal(v.seedCount, 2, "cut fell back to the issued anchor rid 2");
    assert.equal(v.tailCount, 2, "tail starts AT the fork element (its dead row is not in the seed)");
    const texts = v.core.map((m) => m.text).filter((t): t is string => t !== undefined);
    assert.ok(texts.some((t) => t.includes("discarded partial reply")), "the discarded partial content RE-ENTERS (re-books) - IMPORTANT-1, not silently dropped");
    assert.ok(texts.some((t) => t.includes("world")), "the issued row content is in the seed");
    assert.ok(texts.some((t) => t.includes("third")), "the new user turn is in the tail");
});

test("assemble(#9496): multipart reply [text + tool_calls] cuts at the ISSUED anchor (last booked row), tool receipt stays paired", () => {
    // BLOCKER-1: a [text, tool_calls] reply books TWO ledger rows; save() issues
    // the anchor at the LAST (tool-call) row. The fork element's text carrier
    // stamps only the text row (rid 2). Cutting there would orphan the tool-call
    // row and leave the tail's tool receipt dangling (no leading tool call).
    // The cut must prefer the ISSUED anchor (rid 3) so the tool-call row is in
    // the seed and the receipt pairs with it.
    const rows = [
        systemRow("SYS"),
        coreRow(1, "u1", "user", "hello", "req"),
        coreRow(2, "a2", "assistant", "world", "res"),
        coreRow(3, "a3", "assistant", "{}", "res"),
    ];
    const body = openaiBody([
        { role: "user", content: "hello" },
        { role: "assistant", content: resContentNoAnchor(2, "world"), tool_calls: [{ id: "callX", type: "function", function: { name: "get_weather", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "callX", content: "sunny" },
        { role: "user", content: "third" },
    ]);
    const hit = anchorLostHitFrom(body);
    assert.equal(hit.anchorLostRid, 2, "the fork's text carrier stamps the text row (rid 2)");
    const v = assembleIncrementalView({ hit, st: mockStore(rows), sessionId: "s", log: LOG(), lastAnchorRid: 3 });
    assert.ok(v !== null);
    assert.equal(v.seedCount, 3, "cut at the ISSUED anchor rid 3 (tool-call row) — NOT the text stamp rid 2");
    assert.equal(v.tailCount, 2, "tail = [tool receipt, new user turn]");
    assert.equal(v.reconcile, false);
});

test("probe(#9496): a res tag QUOTED in a thinking block never wins — the fork's OWN text-carrier stamp does (anthropic)", () => {
    // F2 / IMPORTANT-2: extractResTagRid must read ONLY the element's text
    // carrier. A res tag the model quoted inside a thinking / tool-argument
    // block (echoing a stamp it saw in its seed context) is OLDER and must not
    // be mis-cut. The fork's own text block stamps rid 4; the thinking block
    // quotes rid 2. Before the fix the whole-JSON first-match scan returned 2.
    const quoted = acpTag(indexToRef(2), 1, "assistant", undefined, "res");
    const forkEl = {
        role: "assistant",
        content: [
            { type: "thinking", thinking: "an old turn once quoted " + quoted + " verbatim" },
            { type: "text", text: resContentNoAnchor(4, "second") },
        ],
    };
    const body = anthropicBody([userEl("anthropic", "hello"), forkEl, userEl("anthropic", "third")]);
    const hit = anchorLostHitFrom(body, "anthropic");
    assert.equal(hit.anchorIndex, 1, "fork = the assistant element");
    assert.equal(hit.anchorLostRid, 4, "the fork's OWN text-carrier stamp (rid 4), NOT the thinking block's quoted rid 2");
});

test("tryAssemble(#9496): anchor-lost + issued anchor + EMPTY ledger (post-reset / forked child) -> bootstraps from the conversation (#9633 supersedes F1 — no 500 wedge)", () => {
    // F1: egress/reset wipes the ledger; if the issued-anchor ext survived (or a
    // forked child inherited the parent's ext), an anchor-lost probe would cut
    // against a missing row and hard-500 every retry. #9633: the EMPTY ledger
    // bootstraps — the whole conversation books as the first turn (seed empty,
    // tail = the conversation), NOT a silent fallback and NOT a 500 wedge.
    const body = openaiBody([
        { role: "user", content: "hello" },
        { role: "assistant", content: resContentNoAnchor(2, "world") },
        { role: "user", content: "third" },
    ]);
    const hit = anchorLostHitFrom(body);
    const v = tryAssembleIncrView({ incrHit: hit, isReprepare: false, internalFallback: false, st: mockStore([]), sessionId: "s", log: LOG(), lastAnchorRid: 2 });
    assert.ok(v !== undefined && v !== null, "#9633: the empty ledger bootstraps — no 500 wedge");
    assert.equal(v.seedCount, 0);
    assert.equal(v.tailCount, 3);
});

test("probe(#9496): the fork excludes tool-result carriers — fork = the last genuine model reply, not a receipt", () => {
    // F4: forking on a tool-result receipt would put the model's own tool call
    // in the excluded prefix (the model would never see its tool result and
    // re-issue the call). The fork must be the last GENUINE model reply
    // (assistant), never a tool / tool_result carrier.
    const body = openaiBody([
        { role: "user", content: "hello" },
        { role: "assistant", content: resContentNoAnchor(2, "world") },
        { role: "tool", tool_call_id: "callX", content: "sunny" },
        { role: "user", content: "third" },
    ]);
    const hit = anchorLostHitFrom(body);
    assert.equal(hit.anchorIndex, 1, "fork = the assistant model reply (index 1), NOT the tool_result carrier (index 2)");
});

test("probe(#9496): a PURE tool-call reply (content null + tool_calls, no text) is the fork and mints NO res tag", () => {
    // The model calls tools without ever replying with text. A pure tool-call
    // assistant message STILL has role "assistant" (it IS a model reply / res),
    // but carries NO text carrier, so #9036 mints it no res tag: extractResTagRid
    // returns undefined and the cut falls back to the issued lastAnchorRid. The
    // fork must land on it (skipping the tool receipts), never on a receipt.
    const tc = (id: string, name: string) => ({ role: "assistant", content: null, tool_calls: [{ id, type: "function", function: { name, arguments: "{}" } }] });
    const body = openaiBody([
        { role: "user", content: "task" },
        tc("call_A", "f"),
        { role: "tool", tool_call_id: "call_A", content: "result A" },
        tc("call_B", "g"),
        { role: "tool", tool_call_id: "call_B", content: "result B" },
        { role: "user", content: "new message" },
    ]);
    const hit = anchorLostHitFrom(body);
    assert.equal(hit.anchorIndex, 3, "fork = the LAST assistant tool-call (index 3), not a tool receipt (2/4) or the user (5)");
    assert.equal(hit.anchorLostRid, undefined, "a pure tool-call reply has no text carrier -> mints no res tag (#9036)");
});

test("assemble(#9496): a tool-call loop (no text reply) cuts at the issued lastAnchorRid; last receipt + new turn form the tail", () => {
    // The model called tools and never replied with text. The last booked row is
    // the last tool call (rid 3). anchorLostRid is undefined (no text stamp), so
    // the cut is the issued lastAnchorRid=3. The seed is the ledger (the tool
    // calls); the tail is the last tool receipt + the new user turn. The tool call
    // (seed) and its receipt (tail) stay adjacent in the assembled core.
    const rows = [
        systemRow("SYS"),
        coreRow(1, "u1", "user", "task", "req"),
        coreRow(2, "a2", "assistant", "{}", "res"),
        coreRow(3, "a3", "assistant", "{}", "res"),
    ];
    const tc = (id: string, name: string) => ({ role: "assistant", content: null, tool_calls: [{ id, type: "function", function: { name, arguments: "{}" } }] });
    const body = openaiBody([
        { role: "user", content: "task" },
        tc("call_A", "f"),
        { role: "tool", tool_call_id: "call_A", content: "result A" },
        tc("call_B", "g"),
        { role: "tool", tool_call_id: "call_B", content: "result B" },
        { role: "user", content: "new message" },
    ]);
    const hit = anchorLostHitFrom(body);
    const v = assembleIncrementalView({ hit, st: mockStore(rows), sessionId: "s", log: LOG(), lastAnchorRid: 3 });
    assert.ok(v !== null, "a live issued anchor recovers the cut");
    assert.equal(v.seedCount, 3, "cut at the issued lastAnchorRid=3 (the last tool call)");
    assert.equal(v.tailCount, 2, "tail = [last tool receipt, new user turn]");
});

// --- integration: real ledger, real body, full probe -> assemble --------------

interface Harness {
    db: ReturnType<typeof openSqliteDatabase>["db"];
    store: EgressOpLogStore;
    dir: string;
}
function open(): Harness {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-egress-incr-"));
    const { db } = openSqliteDatabase(path.join(dir, "index.db"));
    migrateSchema(db);
    const store = {
        egressAppendTurn: (sid: string, ops: Parameters<typeof egressAppendTurn>[2], baseSeq: number, nowMs: number) => egressAppendTurn(db, sid, ops, nowMs, { baseSeq }),
        egressStateView: (sid: string) => egressStateRead(db, sid),
        egressStateMaxSeq: (sid: string) => (db.prepare(`SELECT COALESCE(MAX(op_seq), 0) AS mx FROM egress_flow WHERE session_id = ?`).get(sid) as { mx: number }).mx,
    } satisfies EgressOpLogStore;
    return { db, store, dir };
}
function close(H: Harness): void {
    H.db.close();
    fs.rmSync(H.dir, { recursive: true, force: true });
}

/** Record turn 1 (user hello + assistant world res) and return the ledger's last
 *  res rid — the number the client will echo back on the next turn. */
function recordTurn1(H: Harness, S: string): number {
    const turn1: BiliMessage[] = [
        { id: "u1", role: "user", contentType: "text", text: "hello" } as BiliMessage,
        { id: "a2", role: "assistant", contentType: "text", text: "world", direction: "res" } as BiliMessage,
    ];
    const view = recordEgressTurn(planEgressTurn({ store: H.store, sessionId: S, prev: undefined, conversation: turn1, systemText: "SYS", nowMs: 1000 }));
    let lastResRid = -1;
    for (const r of view) if (r.direction === "res" && typeof r.rid === "number" && r.rid >= 1) lastResRid = r.rid;
    assert.ok(lastResRid >= 1, "the recorded turn must have issued a res rid");
    return lastResRid;
}

const stripLead = (t: string): string => t.replace(/^<acp\b[^>]*>[^<]*<\/acp>\n/, "");

test("integration(openai): a recorded turn's last res rid anchors a re-sent body; seed+tail rebuilds the conversation", () => {
    const H = open();
    try {
        const S = "sess-incr-openai";
        const lastResRid = recordTurn1(H, S);
        // Turn 2 body: the proxy client re-sends the FULL conversation, echoing
        // the server's last reply (res tag) and appending a new user turn. The
        // leading system element feeds bodySystemText. Pad past the 1MiB floor.
        const pad = "x".repeat(1048576);
        const body = openaiBody([
            { role: "system", content: "SYS" },
            { role: "user", content: "hello" },
            { role: "assistant", content: resContent(lastResRid, "world") },
            { role: "user", content: pad },
            { role: "user", content: "third" },
        ]);
        assert.ok(body.length >= 1048576, "the body must honestly clear the 1MiB floor");
        const probe = probeIncrResend({ gate: baseGate(), bodyText: body, gateOn: true });
        assert.ok(probe !== null, "the probe must arm on the echoed res tag");
        assert.equal(probe.hit.anchorRid, lastResRid);
        const v = assembleIncrementalView({ hit: probe.hit, st: H.store, sessionId: S, log: LOG() });
        assert.ok(v !== null, "the ledger assembly must succeed against the real ledger");
        // The ledger seed rows carry the record-time egress-citation ACP tag
        // (stampEgressOpCitations); assert on the tag-stripped content.
        const texts = v.core.map((m) => (typeof m.text === "string" ? stripLead(m.text) : ""));
        assert.equal(texts[0], "hello");
        assert.equal(texts[1], "world");
        assert.equal(texts[texts.length - 1], "third", "the new user turn is the tail");
        assert.equal(v.systemText, "SYS", "systemText is the current body system");
        assert.ok(v.core.length >= 4, "seed + tail spans the whole conversation");
    } finally {
        close(H);
    }
});

test("integration(openai): empty delta (the anchor IS the last element) -> arms + assembles the ledger seed, no silent history loss (#8994 MAJOR-1)", () => {
    const H = open();
    try {
        const S = "sess-incr-emptydelta";
        const lastResRid = recordTurn1(H, S);
        // A continue/re-ask whose conversation ends on the last server reply: the
        // client ships [system, user hello, assistant(res) anchor] with NO new user
        // turn after the anchor — an empty delta. Before #8994 the probe rejected
        // tailCount=0, the lane full-parsed this TRUNCATED body, and the model
        // silently lost the whole prefix. Now the probe arms and assemble serves
        // the ledger seed alone (the prefix comes from the ledger, not the body).
        const body = openaiBody([
            { role: "system", content: "SYS" },
            { role: "user", content: "hello" },
            { role: "assistant", content: resContent(lastResRid, "world") },
        ]);
        const probe = probeIncrResend({ gate: baseGate(), bodyText: body, gateOn: true });
        assert.ok(probe !== null, "an anchored empty delta arms (tailCount=0 is no longer a rejection)");
        assert.equal(probe.hit.anchorRid, lastResRid);
        const v = assembleIncrementalView({ hit: probe.hit, st: H.store, sessionId: S, log: LOG() });
        assert.ok(v !== null, "the empty-delta assemble succeeds against the real ledger");
        const texts = v.core.map((m) => (typeof m.text === "string" ? stripLead(m.text) : ""));
        assert.equal(texts[0], "hello", "the prefix is recovered from the ledger, not the truncated body");
        assert.equal(texts[1], "world", "the ledger res turn is the seed");
        assert.ok(v.core.length >= 2, "the seed alone spans the recorded conversation");
        assert.equal(v.systemText, "SYS", "systemText is the current body system");
    } finally {
        close(H);
    }
});

test("integration: all four protocols record -> re-send -> probe -> assemble end to end", () => {
    for (const proto of ["openai", "anthropic", "google", "responses"] as const) {
        const H = open();
        try {
            const S = `sess-incr-${proto}`;
            const lastResRid = recordTurn1(H, S);
            // re-sent body: echo the res tag on a server-reply element, pad past
            // the floor, append a new user turn. No leading system needed for the
            // core assertion (anthropic/responses keep system in their prepare leg;
            // openai/google bodySystemText is covered by the unit tests above).
            const pad = "x".repeat(1048576);
            const body = bodyFor(proto, [
                userEl(proto, "hello"),
                resEl(proto, lastResRid, "world"),
                userEl(proto, pad),
                userEl(proto, "third"),
            ]);
            assert.ok(body.length >= 1048576, `${proto}: body clears the floor`);
            const probe = probeIncrResend({ gate: baseGate({ protocol: proto }), bodyText: body, gateOn: true });
            assert.ok(probe !== null, `${proto}: probe arms on the echoed res tag`);
            assert.equal(probe.hit.anchorRid, lastResRid, `${proto}: anchor is the recorded res rid`);
            const v = assembleIncrementalView({ hit: probe.hit, st: H.store, sessionId: S, log: LOG() });
            assert.ok(v !== null, `${proto}: ledger assembly succeeds`);
            const texts = v.core.map((m) => (typeof m.text === "string" ? stripLead(m.text) : ""));
            assert.equal(texts[0], "hello", `${proto}: seed starts with the ledger user turn`);
            assert.equal(texts[1], "world", `${proto}: seed includes the ledger res turn`);
            assert.equal(texts[texts.length - 1], "third", `${proto}: the new user turn is the tail`);
            assert.ok(v.core.length >= 4, `${proto}: seed + tail spans the conversation`);
        } finally {
            close(H);
        }
    }
});
