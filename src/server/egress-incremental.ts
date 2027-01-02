// #8966 egress-plane incremental-resend arm — rid-anchored.
//
// The anonymous/idle PROXY channel (no x-bili-plugin, no envelope) re-sends
// the FULL conversation every turn. On a 100MB-class body the server used to
// JSON.parse the whole thing each turn (handle.ts full parse): slow, and the
// parsed object graph runs 3-10x the wire bytes. The #7398 watermark fastpath
// only ever covered the PLUGIN lane (openai + x-bili-pf-* headers + a flag),
// so the proxy channel kept paying the full parse.
//
// This arm extends the incremental idea to the proxy channel on ALL FOUR wire
// protocols. Its anchor is the server-issued message number (the ACP `rid`
// tag), NEVER a byte prefix: the prefix bytes churn freely (re-serialization,
// model-switch re-stamps, image re-encodes, host edits) and must not be part
// of the match. The probe walks the raw body, finds the LAST value-start
// `dir="res"` ACP tag (the client echoing back the server's most recent
// reply), and takes that tag's rid as the fork anchor. Everything up to and
// including the anchor element is the prefix; everything after is the delta.
//
// The prefix is then NOT parsed at all: the seed comes from the egress ledger
// (authoritative, rebuilt from the recorded row bytes), and only the delta
// tail is decoded. The assembled core (seed ++ re-keyed tail) rides the exact
// same converted.msgs / seam / record pipeline the full parse would have fed.
// #9633: the legacy full-parse fallback this arm used to degrade to is
// RETIRED on the egress plane. An engaged probe now arms for EVERY
// conversation-shaped body: a body with an anchor validates or throws; an
// anchor-less body with a model reply forks (anchor-lost); an anchor-less body
// with no model reply BOOTSTRAPS the empty ledger from its own tail. The
// caller's parse path only survives for bodies this arm never owned (envelope
// lanes, sidecars, utilities, plane-off installs) — never as a silent
// fallback. Never guess.
//
// Protocols and their conversation array key:
//   openai -> "messages"   anthropic -> "messages"
//   google -> "contents"   responses -> "input"

import { type CoreMessage, refToIndex } from "acp-kernel";
import { scanAnchorTags, type AnchorTag } from "./egress-anchor.js";
import {
    anthropicToCore,
    extractSystem,
    googleToCore,
    openaiToCore,
    type AnthropicRequestBody,
    type GoogleRequestBody,
    type OpenAIRequestBody,
} from "acp-kernel/wire";
import { responsesToCoreWithToolImages } from "../responses-tool-output.js";
import type { EgressOpLogStore } from "../storage/egress-record.js";
import { rebuildCoreFromLog } from "../storage/egress-serve.js";
import { scanMessagesSpans, type FastpathScanResult, type RawSpan } from "./fastpath-scan.js";
import { isServerToolUtilityCall } from "./side-request.js";
import { isDshCompactionCallDecisive, DSH_COMPACTION_MARKER_SNIFFS } from "./dsh-compaction-guard.js";
import { getStore } from "../persist.js";
import { log as loggerLog } from "../logger.js";
import { rekeyWindowCores } from "./fastpath.js";
import { stripRawStage } from "../marker/engine.js";
import type { WireProtocol } from "../util.js";
import { EgressFullTableLoadError, EgressStateCorruptError, type EgressViewRow } from "../storage/egress-state.js";

/** A delta tail larger than this is not a "tail" — it is a full resend whose
 *  anchor went stale. Reject the resend loudly rather than build a huge
 *  assembled view from a suspect anchor. */
export const INCR_MAX_TAIL_ELEMENTS = 2048;

/**
 * #9006: per-lane verdict — is this request's payload NOT the session's echoed
 * conversation? Such lanes keep the full-parse path (skip the incremental
 * arm): arming them would position-pair a synthetic / foreign payload against
 * the session's ledger and feed the model wrong bytes (#8854 review P0-2/
 * P1-1). Each agent / lane owns its own special implementation (`isXXX`) so
 * the per-lane criterion is reviewable and testable in isolation, instead of
 * one flat inline disjunction in the handler.
 *
 * The pi-subagent channel (#2268) is deliberately NOT a lane here — since
 * #9006 it is ARMED (its payload is the child session's own echoed history,
 * keyed to its own conversation/session/ledger). The one case where even it
 * is not a session echo — a forked child inheriting the parent's history and
 * anchors on its FIRST turn, against an empty ledger — is handled by the
 * bootstrap guard in `tryAssembleIncrView`, not here.
 */
interface InternalFallbackLane {
    /** ZCode memory-worker marker present (zcodeMemory !== undefined). */
    readonly zcodeMemory: boolean;
    /** The plugin lane degraded to a zombie mid-demotion (#2155 self-heal). */
    readonly degraded: boolean;
}

/** The single entry point: any one lane carrying a non-session payload keeps
 *  the full-parse skip.
 *
 *  #9882 re-adjudication: the proxy-compression channel (#4855 — `x-bili-plugin-
 *  compression: proxy`) is NO LONGER a fallback lane here. Its payload IS the
 *  host's echoed conversation (shape-wise identical to the plugin lane — the
 *  host merely defers the toolset server-side), so the #8854 pairing premise
 *  holds and the lane now joins the armed list. The old conservative-unarmed
 *  stance existed only because no plane-on replay-fidelity test pinned the
 *  lane; tests/plugin-compression-proxy-egress-arm.test.ts now carries that
 *  plane-on pin (plugin-protocol.test.ts pins the lane with the plane OFF). */
export function isInternalFallbackLane(lane: InternalFallbackLane): boolean {
    return isZcodeMemoryLane(lane) || isDegradedPluginLane(lane);
}

/**
 * ZCode memory worker (`x-zcode-query-source: project_memory_extract` +
 * `x-zcode-session-type: other` + `x-query-id`). The payload is a SYNTHETIC
 * single-shot extraction request — the parent conversation's content wrapped in
 * an "extract project memory" instruction — keyed to its own per-query
 * `|aux:zcode-memory:<qid>` lane session. It is never a multi-turn echo of any
 * session, so there is no second turn to incrementally assemble against.
 */
function isZcodeMemoryLane(lane: InternalFallbackLane): boolean {
    return lane.zcodeMemory;
}

/**
 * A plugin-bound session whose live plugin lane died (#2155 self-heal degrades
 * to proxy). The payload is whatever the host last sent while the plugin lane
 * was unhealthy — not a trustworthy echo of the session — so it stays unarmed
 * and is not recorded at all (#9704 retired record-only turns) rather than
 * being paired against the ledger.
 */
function isDegradedPluginLane(lane: InternalFallbackLane): boolean {
    return lane.degraded;
}

/**
 * The body a probe / assembly slices. Two implementations:
 *  - legacyIncrBodySource(text): the pre-streaming path, offsets are UTF-16
 *    code units into `text` (what scanMessagesSpans produces).
 *  - the streaming BufferBodySource (body-stream.ts): offsets are BYTE offsets
 *    into the decompressed body (what StreamSpanScanner produces); sliceText
 *    reads the range off the off-heap Buffer so the prefix is never built into a
 *    heap object graph (#8966 direction 4 — 边读边丢, off-heap not on-disk).
 * Every consumer below goes through sliceText/fullText, never a raw string, so
 * both sources are byte-identical for their own offset space.
 */
export interface IncrBodySource {
    readonly totalBytes: number;
    /** True when the streaming read DISCARDED prefix bytes (#8991): fullText/
     *  materialize then throw DiscardedBodyError instead of yielding the body. */
    readonly discardedBody?: boolean;
    /** Decode the range [start,end) (this source's offset space) to a string. */
    sliceText(start: number, end: number): string;
    /** The whole body as a string (rare fallback: F-C reparse, image reserve). */
    fullText(): Promise<string>;
    /** The whole body as a Buffer (defensive ensureBodyBuffer path). */
    materialize(): Promise<Buffer>;
    /** reserveBody for imageReserveFor: "" when the streaming image probe
     *  missed (imageTokensInRawBody would return 0), else the full text so the
     *  exact count can be parsed. */
    imageReserveText(protocol: WireProtocol): Promise<string>;
}

/** Wrap an in-memory string as an IncrBodySource (legacy full-parse path). */
function legacyIncrBodySource(text: string): IncrBodySource {
    return {
        totalBytes: Buffer.byteLength(text, "utf8"),
        sliceText: (start, end) => text.slice(start, end),
        fullText: async () => text,
        materialize: async () => Buffer.from(text, "utf8"),
        imageReserveText: async () => text,
    };
}

/** A protocol-independent top-level scan: the conversation-array element spans
 *  + every top-level field span. Produced either by scanMessagesSpans (legacy)
 *  or StreamSpanScanner+selectProbeView (streaming). */
export interface ProbeScanView {
    readonly total: number;
    readonly fieldSpans: ReadonlyMap<string, RawSpan>;
    readonly messageSpans: readonly RawSpan[];
}

/** Conversation-array key per wire protocol. */
export function incrArrayKey(protocol: WireProtocol): string {
    switch (protocol) {
        case "openai":
        case "anthropic":
            return "messages";
        case "google":
            return "contents";
        case "responses":
            return "input";
    }
}

/** A located fork anchor: the body's last server-minted `<bili-anchor>`. */
export interface IncrProbeHit {
    /** The anchor rid (the server-issued message number of the last `<bili-anchor>`). */
    readonly anchorRid: number;
    /** Index (into elementSpans) of the top-level element carrying the anchor. */
    readonly anchorIndex: number;
    /** Total top-level conversation elements in the body. */
    readonly total: number;
    readonly arrayKey: string;
    /** Raw span of every top-level element, in wire order. */
    readonly elementSpans: readonly RawSpan[];
    /** The body source the prepare leg slices the tail from. Legacy path:
     *  an in-memory string (UTF-16 offsets). Streaming path: an off-heap
     *  Buffer (byte offsets) so the prefix never enters the V8 heap. */
    readonly body: IncrBodySource;
    /** true when the streaming image probe matched an image marker — the lane
     *  then reserves the exact image count from the full body; a miss reserves
     *  nothing (imageTokensInRawBody would return 0). Legacy path: always
     *  true (the full text is already in memory). */
    readonly imageProbeHit: boolean;
    readonly protocol: WireProtocol;
    /** The CURRENT body system prompt (what the client sent this turn), decoded
     *  in the probe. The incr arm serves THIS, not the ledger's system row
     *  (the previous turn's post-injection outbound) — see extractBodySystemText.
     *  anthropic/responses keep their live system in their own prepare leg and
     *  ignore this. */
    readonly bodySystemText: string;
    /** #9496: true when the body carried NO <bili-anchor> yet a model-reply
     *  element exists to fork on AND the server ledger has already issued an
     *  anchor for this session (checked in tryAssembleIncrView via
     *  lastAnchorRid). The client stripped the think-channel anchor (#9471);
     *  the fork is the LAST model-reply element (anchorIndex) and the ledger
     *  cut is anchorLostRid (the fork's own dir="res" tag, text replies) when
     *  readable, else the issued lastAnchorRid. anchorRid is a dummy (-1) on
     *  this path — assemble cuts by anchorLostRid ?? lastAnchorRid, never by
     *  anchorRid. */
    readonly anchorLost?: boolean;
    /** #9496: the fork element's own ledger rid, read from its dir="res" ACP
     *  tag (readable for text replies; undefined for a tool-call / reasoning
     *  reply, which mints no res tag — #9036). When undefined, assemble cuts
     *  at the issued lastAnchorRid. */
    readonly anchorLostRid?: number;
    /** #9214: Claude Code threads CONTINUE marker. A threads body carries NO
     *  <bili-anchor> (the client never echoes bili's anchor), so the anchor
     *  fields above are dummies and assembleThreadsView ignores them. The tail
     *  is `deltaMessages` (the client's incremental messages, verbatim wire) and
     *  the seed is the ENTIRE ledger. Present only on a threads hit built by
     *  threadsProbeHit. */
    readonly threads?: { readonly deltaMessages: readonly unknown[]; readonly systemText: string };
    /** #9633: true when the body carried NO anchor AND no model reply to fork
     *  on — the whole conversation IS the incremental tail. Legal only against
     *  an EMPTY ledger (cold start / forked child / post-reset): the bootstrap
     *  books the whole conversation as the session's first turn. A bootstrap
     *  hit against a non-empty ledger is a divergence the retired full-parse
     *  path used to silently re-book — tryAssembleIncrView rejects it loudly.
     *  elementSpans covers EVERY element (no tail cap applies here: a first-turn
     *  conversation is legitimately unbounded; the wire-level message-count
     *  gate is the real bound, and the old full-parse bootstrap had no cap
     *  either). */
    readonly bootstrap?: boolean;
    /** #5527 × #9633: the client's `input[].type === "additional_tools"` preamble
     *  items, decoded out of the deferred body. The synth body deliberately
     *  carries a NULL conversation array, so this wire declaration channel —
     *  and with it tool reachability on codex/pi-ai-shaped hosts — would be
     *  invisible to the lane-decision surface and the nudge/standing prompt
     *  would never arm (the #5527 regression, on the egress plane). Only these
     *  small configuration items are decoded in the probe; the conversation
     *  tail is decoded later by the lane. Empty on every other wire. */
    readonly preambleToolItems?: readonly Record<string, unknown>[];
}

/** #5527 × #9633: collect the Responses `additional_tools` preamble items out
 *  of the deferred body without parsing the conversation.
 *
 *  Only the LEADING declaration run is scanned — the same run the discard
 *  controller keeps in memory (`pinLeadingRun`). That is where the wire says
 *  the preamble lives: kernel/src/wire/responses.ts:97-101 keeps
 *  `additional_tools` at input[0] verbatim ("MUST stay at input[0]") and
 *  responses.ts:650-660 treats it as head-neutral, so a system/developer
 *  message may precede it but conversation history may not. The scan stops at
 *  the first element that is neither, so the probe never decodes the
 *  conversation tail: the cost is the head items, not the body. */
function collectPreambleToolItems(body: IncrBodySource, spans: readonly RawSpan[], protocol: WireProtocol): Record<string, unknown>[] {
    if (protocol !== "responses") return [];
    const out: Record<string, unknown>[] = [];
    for (const sp of spans) {
        let text: string;
        try {
            text = body.sliceText(sp.start, sp.end);
        } catch (err) {
            // The declaration run is pinned by the discard controller, so a
            // discarded span here already sits outside the head: the run ended.
            if (err instanceof DiscardedBodyError) break;
            throw err;
        }
        let item: unknown;
        try {
            item = JSON.parse(text);
        } catch {
            // Scanner-derived element that does not decode = malformed document.
            // The full-parse path rejects the body outright; the probe refuses
            // the same way instead of reading it as "no declaration" (#5527 ×
            // #9633 — a silent skip here is the very bug class this bridge fixes).
            throw new IncrementalResendError("incremental resend: probe rejected body for protocol responses — the leading declaration run did not decode (malformed document); refusing silent full parse (#9633)");
        }
        if (item === null || typeof item !== "object") break;
        const rec = item as Record<string, unknown>;
        if (rec["type"] === "additional_tools") {
            out.push(rec);
            continue;
        }
        const role = rec["role"];
        if (role === "system" || role === "developer") continue;
        break;
    }
    return out;
}

/** The synthetic top-level body the probe hands back in place of a full
 *  parse: every scalar top-level field decoded, the conversation array set to
 *  null (the deliberately-unparsed marker). */
export interface IncrProbeResult {
    readonly hit: IncrProbeHit;
    readonly synth: Record<string, unknown>;
}

/** #9214: build the probe hit for a Claude Code threads CONTINUE. Unlike the
 *  anchor path, the threads body is already fully parsed by the caller (handle
 *  .ts) — there is no span-slicing and no synth body, so the delta is handed
 *  over verbatim and the anchor fields are dummies that assembleThreadsView
 *  ignores. `systemText` is the body's current system prompt (the continue body
 *  may omit it; the ledger system row is authoritative on the egress plane). */
function threadsProbeHit(deltaMessages: readonly unknown[], systemText: string, protocol: WireProtocol): IncrProbeHit {
    return {
        anchorRid: 0,
        anchorIndex: -1,
        total: deltaMessages.length,
        arrayKey: incrArrayKey(protocol),
        elementSpans: [],
        body: legacyIncrBodySource(""),
        imageProbeHit: false,
        protocol,
        bodySystemText: systemText,
        threads: { deltaMessages, systemText },
    };
}

/** #9667 (review B1): can the spine's fresh re-parse + authority-seam route
 *  handle a corrupt-ledger failure on this probe hit? The threads-continue
 *  shape cannot: its body is "" (legacyIncrBodySource — nothing to re-parse),
 *  and its typed EgressStateCorruptError may be the #9214 M2 policy reject on
 *  a READABLE (empty) ledger, which must stay loud (the pre-fix behavior)
 *  rather than crash the re-parse into an opaque 502. The spine consumes this
 *  as an opaque fact — the threads vocabulary stays in this module (lane
 *  spine hygiene: protocol-shaped knowledge lives where the protocol lives). */
export function incrHitIsSeamReparsable(hit: IncrProbeHit): boolean {
    return hit.threads === undefined;
}

/** Coarse gate inputs the caller (handle) resolves; the probe itself stays
 *  free of request/header plumbing. */
export interface IncrGate {
    readonly protocol: WireProtocol;
    /** true when the pf-lane already owns this request (x-bili-pf-* headers):
     *  the two deferred lanes must not double-arm. */
    readonly pfOwned: boolean;
    /** true when this is the verbatim /responses/compact passthrough. */
    readonly responsesCompact: boolean;
}

/** The anchor element must BE the server reply itself OR a tool_result element
 *  carrying the compress receipt anchor (#9076). Wire anchors are minted
 *  only on server replies (assistant on openai/anthropic/responses, model on
 *  google) and now also on compress tool receipts. A later element carrying a
 *  copy of the same anchor - a user quoting the bot's latest response - would
 *  otherwise steal the fork point and silently drop every message between the
 *  real reply and the quote (reviewer A#F2 / B#2). Require the anchored
 *  element's role to be the protocol's server-reply role OR a tool_result. */
function anchorElementIsServerReply(body: IncrBodySource, span: RawSpan, protocol: WireProtocol): boolean {
    try {
        const el = JSON.parse(body.sliceText(span.start, span.end)) as { role?: unknown; content?: unknown; parts?: unknown; type?: unknown };
        if (el === null || typeof el !== "object") return false;
        // Server reply: assistant (openai/anthropic/responses) or model (google)
        if (el.role === (protocol === "google" ? "model" : "assistant")) return true;
        // #9076: tool_result element (anthropic) or tool message (openai)
        if (el.role === "tool") return true;
        // #9076: anthropic tool_result block in content array
        if (Array.isArray(el.content)) {
            return el.content.some((block: unknown) =>
                block !== null && typeof block === "object" && (block as { type?: unknown }).type === "tool_result"
            );
        }
        // #9076: google functionResponse part - a tool-result carrier on the
        // user side (role "user", parts not content); the receipt anchor rides
        // response.output, so this element must qualify as a server reply.
        if (Array.isArray(el.parts)) {
            return el.parts.some((p: unknown) =>
                p !== null && typeof p === "object" && (p as { functionResponse?: unknown }).functionResponse !== undefined
            );
        }
        // #9076: responses function_call_output / custom_tool_call_output - a
        // typed item with no role; the receipt anchor rides `output`.
        if (el.type === "function_call_output" || el.type === "custom_tool_call_output") return true;
        // #9470: responses reasoning item - the #9036 wire anchor rides a bare
        // reasoning item (no role; the summary_text carrier). A client echoes
        // the server's own reasoning items; user quotes ride message items
        // (role user), never bare reasoning items. Mirror: body-stream.ts
        // DiscardController.elementIsServerReply.
        if (el.type === "reasoning") return true;
        return false;
    } catch {
        return false;
    }
}

/** #9072-H1 (docstring look-alike): is this element a tool-result carrier —
 *  openai role:"tool", an anthropic content[].type:"tool_result" block, a
 *  google parts[].functionResponse, or a responses function_call_output /
 *  custom_tool_call_output item? Tool output is where documentation echoes
 *  literal <bili-anchor> examples (the egress-echo.ts docstring pins two
 *  <bili-anchor rid="2"> samples in its text). A genuine compress receipt
 *  anchor (#9076) is minted exactly once, so an AMBIGUOUS anchor riding a
 *  tool-result carrier is always a quoted/documentation look-alike, never a
 *  fork point. Mirrors the #9076 branch of anchorElementIsServerReply. */
function anchorElementIsToolResultCarrier(body: IncrBodySource, span: RawSpan): boolean {
    try {
        const el = JSON.parse(body.sliceText(span.start, span.end)) as { role?: unknown; content?: unknown; parts?: unknown; type?: unknown };
        if (el === null || typeof el !== "object") return false;
        if (el.role === "tool") return true;
        if (Array.isArray(el.content)) {
            return el.content.some((block: unknown) =>
                block !== null && typeof block === "object" && (block as { type?: unknown }).type === "tool_result"
            );
        }
        if (Array.isArray(el.parts)) {
            return el.parts.some((p: unknown) =>
                p !== null && typeof p === "object" && (p as { functionResponse?: unknown }).functionResponse !== undefined
            );
        }
        if (el.type === "function_call_output" || el.type === "custom_tool_call_output") return true;
        return false;
    } catch {
        return false;
    }
}

/** #9506: does this element carry a genuine MODEL tool call — openai
 *  `tool_calls`, anthropic `content[].type:"tool_use"`, google
 *  `parts[].functionCall`, responses `type:"function_call"`? Tool-call replies
 *  mint NO res tag (#9036), so the res-stamp fork check alone would skip them;
 *  this structural test catches the "reply ends on a tool call" case so the
 *  anchor-lost fork still lands on the last genuine model reply. CLIENT-side
 *  tool RECEIPTS are NOT tool calls and must not match: openai role:"tool",
 *  anthropic `tool_result` blocks, google `functionResponse` parts, responses
 *  `function_call_output` items. The markers are wire-protocol-specific and
 *  mutually exclusive, so one structural scan covers all four protocols. */
function isToolCallElement(body: IncrBodySource, span: RawSpan): boolean {
    try {
        const el = JSON.parse(body.sliceText(span.start, span.end)) as {
            content?: unknown; parts?: unknown; tool_calls?: unknown; type?: unknown;
        };
        if (el === null || typeof el !== "object") return false;
        // openai chat: an assistant message carrying tool_calls
        if (Array.isArray(el.tool_calls) && el.tool_calls.length > 0) return true;
        // anthropic: a content[] block of type tool_use (NOT tool_result)
        if (Array.isArray(el.content)) {
            if (el.content.some((b: unknown) =>
                b !== null && typeof b === "object" && (b as { type?: unknown }).type === "tool_use"
            )) return true;
        }
        // google: a parts[] entry with functionCall (NOT functionResponse)
        if (Array.isArray(el.parts)) {
            if (el.parts.some((p: unknown) =>
                p !== null && typeof p === "object" && (p as { functionCall?: unknown }).functionCall !== undefined
            )) return true;
        }
        // responses: a bare function_call item (no role)
        if (el.type === "function_call") return true;
        return false;
    } catch {
        return false;
    }
}

/** #9506: the index of the LAST GENUINE model-reply element in the body (the
 *  anchor-lost fork point), or -1 when the body carries none. A genuine model
 *  reply is (a) a TEXT reply carrying the server's res citation tag — the stamp
 *  egress-record.ts prepends at record time — or (b) a tool-call reply (the
 *  structural tool_calls/tool_use/functionCall/function_call marker; these mint
 *  no res tag, #9036). Scanning from the END, the first element matching either
 *  wins ("whichever hit first"). This deliberately does NOT fork on a bare
 *  assistant/model element with neither marker: a CLIENT's own assistant turn
 *  (prefill, injected history, a hardcoded test step) is structurally identical
 *  to a stamp-stripped model reply, and forking on it served an empty tail that
 *  silently dropped the client's new content (#9506). With no genuine reply to
 *  fork on, fork<0 -> the caller bootstraps: the conversation itself books as
 *  the first turn (#9633 — a first turn / fresh session is the correct
 *  first-booking incremental bootstrap, not a silent full parse). */
function findLastGenuineReplyIndex(spans: readonly RawSpan[], body: IncrBodySource): number {
    for (let i = spans.length - 1; i >= 0; i--) {
        if (extractResTagRid(body, spans[i]) !== undefined) return i;
        if (isToolCallElement(body, spans[i])) return i;
    }
    return -1;
}

/** #9496: the element's TEXT CARRIER — the field the server stamps its res tag
 *  onto (egress-record.ts stampedText prepends it to the reply text). Structural,
 *  not protocol-keyed: openai/responses `content` string; anthropic `content[]`
 *  first `type:"text"` block; responses `content[]` first `type:"output_text"`
 *  block; google `parts[]` first non-`thought` part. Thinking / reasoning /
 *  tool_use / tool_result / function-call blocks are SKIPPED — a res tag quoted
 *  inside one of those (the model echoing a stamp it saw in its seed context, or
 *  a tool argument carrying one) must NEVER be read as the element's own (#9496
 *  review F2: a whole-JSON first-match scan let a quoted tag win and silently
 *  mis-cut). Returns null when the element carries no text carrier (tool-call /
 *  reasoning replies mint no res tag, #9036). */
function textCarrier(el: unknown): string | null {
    if (el === null || typeof el !== "object") return null;
    const o = el as { content?: unknown; parts?: unknown };
    const c = o.content;
    if (typeof c === "string") return c;
    if (Array.isArray(c)) {
        for (const b of c) {
            if (b === null || typeof b !== "object") continue;
            const blk = b as { type?: unknown; text?: unknown };
            if ((blk.type === "text" || blk.type === "output_text") && typeof blk.text === "string") return blk.text;
        }
        return null;
    }
    const p = o.parts;
    if (Array.isArray(p)) {
        for (const part of p) {
            if (part === null || typeof part !== "object") continue;
            const pt = part as { text?: unknown; thought?: unknown };
            if (typeof pt.text === "string" && pt.thought !== true) return pt.text;
        }
        return null;
    }
    return null;
}

/** #9496: read the fork element's OWN ledger rid from its rendered
 *  `<acp dir="res" ...>m{R}</acp>` tag — the server stamps it at the head of
 *  every TEXT reply's content (egress-record.ts stampedText), so the first res
 *  tag IN THE TEXT CARRIER is its own — NOT a whole-element-JSON scan: a tag
 *  quoted in a thinking / tool-argument block must never win (#9496 review F2).
 *  Tool-call / reasoning replies mint
 *  NO res tag (#9036), so this returns undefined for them and the caller cuts
 *  at the issued lastAnchorRid instead. Handles the JSON-string-escaped
 *  (`dir=\\"res\\"`) and bare (`dir="res"`) wire forms alike. */
function extractResTagRid(body: IncrBodySource, span: RawSpan): number | undefined {
    let el: unknown;
    let text: string;
    try {
        el = JSON.parse(body.sliceText(span.start, span.end));
        const carrier = textCarrier(el);
        if (carrier === null) return undefined;
        text = carrier;
    } catch {
        return undefined;
    }
    const re = /<acp dir=\\?"res\\?"[^>]*>(m\d{1,7})<\/acp>/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
        const rid = refToIndex(m[1]);
        if (rid !== null) return rid;
    }
    return undefined;
}

/** Extract the CURRENT body system prompt — what the client sent THIS turn — so
 *  the incr arm serves the CURRENT body's systemText, NOT the
 *  ledger's system row (the previous turn's post-injection outbound, which
 *  would freeze a stale system and double-inject; reviewer A#F1 / B#3).
 *  openai rides the system in the messages array as the leading system/
 *  developer run (openaiToCore hoists it only while msgs is empty), so decode
 *  that run; google in the top-level systemInstruction (synth-decoded).
 *  anthropic (parsed.system) and responses (full-wire instructions) keep their
 *  live system in their own prepare leg and ignore this. Returns null when the
 *  decode is UNCERTAIN (a leading element fails to parse) — the caller then
 *  rejects the resend loudly rather than serve a wrong system. */
function extractBodySystemText(
    protocol: WireProtocol,
    body: IncrBodySource,
    messageSpans: readonly RawSpan[],
    synth: Record<string, unknown>,
): string | null {
    if (protocol === "openai") {
        const leadSpans: RawSpan[] = [];
        for (const span of messageSpans) {
            let el: { role?: unknown };
            try {
                el = JSON.parse(body.sliceText(span.start, span.end)) as { role?: unknown };
            } catch (err) {
                // #8991: a DISCARDED read is not a malformed body — the leading
                // run was parsed by pinLeadingRun before any slide, so the first
                // element beyond the retained window ends the run exactly as
                // parsing it would. A genuinely malformed element stays uncertain:
                // reject the resend loudly.
                if (err instanceof DiscardedBodyError) break;
                return null;
            }
            if (el !== null && typeof el === "object" && (el.role === "system" || el.role === "developer")) {
                leadSpans.push(span);
            } else {
                break;
            }
        }
        if (leadSpans.length === 0) return "";
        const leadMsgs = parseTailElements(body, leadSpans, "messages");
        if (leadMsgs === null) return null;
        try {
            return openaiToCore({ messages: leadMsgs } as unknown as OpenAIRequestBody, { egressPlaneOn: true }).systemText;
        } catch {
            return null;
        }
    }
    if (protocol === "google") {
        // mirror googleSystemText (kernel/src/wire/google.ts:74) on the synth-
        // decoded systemInstruction (googleSystemText is not re-exported from
        // the wire index, so inline the same join — including the #9376
        // bare-string lift).
        const si = synth.systemInstruction as { parts?: Array<{ text?: unknown }> } | string | undefined;
        if (typeof si === "string") return si;
        const parts = si?.parts;
        if (!Array.isArray(parts)) return "";
        const texts: string[] = [];
        for (const part of parts) {
            if (typeof part.text === "string" && part.text.length > 0) texts.push(part.text);
        }
        return texts.join("\n\n");
    }
    if (protocol === "anthropic") {
        // anthropic carries the system as a top-level field (a string or an array
        // of text blocks). Extract it HERE so the incremental path serves the
        // CURRENT body's system — the same source the threads arm already uses
        // (extractSystem(synth.system), see the probe's threads hit above). The
        // old "" assumed a "prepare leg" would keep the live head, but lane-run
        // only consults the prepare leg (inA.toCore) when incrView is undefined;
        // on every incremental turn (bootstrap / anchored / fork) the client
        // system was dropped from the booked head. That is the #1876 regression
        // that surfaced once #9633 retired the full-parse fallback.
        return extractSystem(synth.system as AnthropicRequestBody["system"]);
    }
    // responses (#1876 twin of the anthropic fix above): the client's system is the
    // top-level `instructions` field, sent on every turn (Codex re-sends its role
    // prompt each request). The old "" assumed a "prepare leg" would keep the live
    // head, but lane-run only consults the prepare leg (inA.toCore) when incrView is
    // undefined; on every incremental turn the booked head came from
    // incrView.systemText="" so the native instructions never reached the outbound
    // developer head (codex-official.test.ts:122). Extract the CURRENT body's
    // instructions HERE, mirroring the prepare leg's hoist (responses.ts:253). We
    // deliberately do NOT hoist the leading sys/dev input items: on a resend those
    // are the echoed injected developer head (already in the ledger prefix), and
    // re-extracting them would double-inject the compression prompt.
    return typeof synth.instructions === "string" && synth.instructions.trim()
        ? synth.instructions
        : "";
}

/** Binary-search the element span whose range contains `pos`. */
function findElementIndex(spans: readonly RawSpan[], pos: number): number {
    let lo = 0;
    let hi = spans.length - 1;
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const sp = spans[mid];
        if (pos < sp.start) hi = mid - 1;
        else if (pos >= sp.end) lo = mid + 1;
        else return mid;
    }
    return -1;
}

/** Decode the top-level scalar fields from a scan, leaving the conversation
 *  array as a null marker (reusing the probe's scan so the body is walked
 *  once). */
function synthFromScan(body: IncrBodySource, view: ProbeScanView, arrayKey: string): Record<string, unknown> | null {
    const out: Record<string, unknown> = {};
    for (const [key, span] of view.fieldSpans) {
        if (key === arrayKey) continue;
        try {
            out[key] = JSON.parse(body.sliceText(span.start, span.end));
        } catch {
            return null;
        }
    }
    out[arrayKey] = null;
    return out;
}

/**
 * #9758: cheaply recognise the PASSTHROUGH shapes the resend probe must NOT
 * arm. A side server-tool utility (web-search / web-fetch, #2500) and a dsh
 * compaction call are ONE-SHOT requests, not conversation resends: they carry
 * no anchor and no server reply, so the probe would otherwise classify them as
 * a BOOTSTRAP hit and reject them loudly against a non-empty ledger (#9604) —
 * even though handle.ts's body classifiers (isSideRequest /
 * isServerToolUtilityCall / isDshCompactionCallDecisive) would have routed them
 * to the side passthrough / authored-compaction lanes. Those classifiers run
 * AFTER the probe and read the conversation array, which synthFromScan
 * null-marks — so once the probe arms, they are blind (#9758).
 *
 * This gate runs on the synth (top-level fields survive; ONLY the conversation
 * array is nulled) plus the LAST conversation span — cheap, no full parse, and
 * it recognises ONLY the two shapes the existing body classifiers ALSO read off
 * that same metadata (no content-fingerprint guessing, #8953). Anything it does
 * not recognise falls through to the untouched #9604 / anchor-lost rulings —
 * this is NOT a general full-parse fallback (#9633 stays retired). Returning
 * true makes probeFromScan DECLINE the body (a gate miss) so the caller's
 * legacy full parse + classification serve it through the normal side /
 * compaction channel.
 */
function isResendProbePassthroughShape(protocol: WireProtocol, view: ProbeScanView, synth: Record<string, unknown>, arrayKey: string, body: IncrBodySource): boolean {
    // Server-tool utility (web_search / web_fetch, #2500): the detector reads
    // ONLY the conversation LENGTH, so a length-1 placeholder stands in for the
    // synth-null array; view.total is the REAL element count (a multi-message
    // body is not a single-shot utility, and the #546 "has tools -> not side"
    // veto must not fire on a bigger body the caller would route elsewhere).
    if (view.total === 1 && isServerToolUtilityCall({ ...synth, messages: [null] })) return true;
    // dsh compaction call (#2709 raw-ASCII prefilter + #3733 decisive check):
    // sniff the LAST conversation element, then run the SAME marker-decisive
    // check handle.ts's guard uses — a conversation that merely MENTIONS the
    // instruction mid-text never matches (the decisive check requires the final
    // user message to START with a pinned prefix, and a responses-wire codex
    // shared wording is explicitly NOT decisive).
    const lastSpan = view.messageSpans[view.messageSpans.length - 1];
    if (lastSpan !== undefined) {
        try {
            const lastText = body.sliceText(lastSpan.start, lastSpan.end);
            if (DSH_COMPACTION_MARKER_SNIFFS.some((sniff) => lastText.includes(sniff))) {
                const lastElement: unknown = JSON.parse(lastText);
                if (isDshCompactionCallDecisive(protocol, { [arrayKey]: [lastElement] })) return true;
            }
        } catch {
            // An undecodable last element is simply not a recognised compaction
            // call — fall through to the untouched bootstrap ruling.
        }
    }
    return false;
}

/**
 * Probe a raw body for a rid fork anchor from an ALREADY-CAPTURED scan +
 * anchor set. This is the shared core: the legacy path (probeIncrResend) feeds
 * it a scanMessagesSpans result + scanAnchorTags over an in-memory string; the
 * streaming path (body-stream.ts) feeds it a StreamSpanScanner result + an
 * off-heap BufferBodySource (the decompressed bytes never enter the V8 heap,
 * #8966 dir 1/4).
 * Two outcomes on the egress plane (#9633 — the legacy full-parse fallback is
 * retired):
 *  - GATE MISS (plane off, pf-owned, responses-compact, or a #9758
 *    passthrough shape — a side server-tool utility / a dsh compaction call):
 *    returns null. These are the requests this arm never owned — the caller's
 *    parse path stays. Apart from those passthrough shapes, a conversation-shaped
 *    body does not miss the gate: every other outcome below arms the incremental
 *    path (anchored / anchor-lost fork / bootstrap) or throws.
 *  - HARD REJECTION (the body carries an anchor, but the fork point is
 *    ambiguous or unusable: duplicate rid, anchor not on a conversation
 *    element, anchor not on a server-reply element, oversized tail,
 *    undecodable system; or an un-synthesizable body): THROWS
 *    IncrementalResendError. A body that carries an anchor may be a
 *    client-truncated [anchor + delta] whose conversation prefix lives ONLY
 *    in the server ledger — falling back to the full parse would silently
 *    serve the delta alone and drop the prefix (AGENTS.md rule 0). The
 *    dispatch funnel maps the throw to a loud 500
 *    (x-bili-egress: incremental).
 *  - BOOTSTRAP (no anchor, no model reply to fork on — a first turn): returns
 *    a hit with `bootstrap: true`; tryAssembleIncrView books the whole
 *    conversation as the tail of an EMPTY ledger (the first-booking ruling the
 *    full parse used to provide, without the full parse).
 */
export function probeFromScan(opts: {
    readonly gate: IncrGate;
    readonly gateOn: boolean;
    readonly view: ProbeScanView;
    /**
     * #9036: the resolved anchor(s) in the body — 0 or 1 entries from the
     * streaming path (resolveLastAnchor scans candidates BACKWARD, skipping
     * the ones that are provably not anchors, and hands over the body's last
     * REAL anchor; the legacy path hands over every scanned anchor and the
     * probe still only ever looks at the last). Empty when the body carries
     * no rendered anchor at all (a first turn, or a reply that booked no
     * rows) — the only shape that bootstraps (books the conversation itself as
     * the first turn) rather than anchors.
     */
    readonly anchors: readonly AnchorTag[];
    readonly body: IncrBodySource;
    readonly imageProbeHit: boolean;
}): IncrProbeResult | null {
    const { gate, gateOn, view, anchors, body, imageProbeHit } = opts;
    if (!gateOn) return null;
    if (gate.pfOwned || gate.responsesCompact) return null;

    const arrayKey = incrArrayKey(gate.protocol);

    // #9633: the #7857/#9072-H1 identity gate is REMOVED with the full-parse
    // fallback. It existed to keep un-identified resends on the full-parse
    // path (their synth null-markers broke content-fingerprint identity);
    // with the egress plane ON, an anonymous conversation request never
    // reaches a session lane at all — the anonymous gate in handle.ts refuses
    // it with a loud 400 (#309 owner ruling 2026-12-14) before any ledger
    // write. Identified clients carry their own stable session key, so
    // deferring is safe for every request the probe can arm on.

    const synth = synthFromScan(body, view, arrayKey);
    if (synth === null) {
        // #9633: an un-synthesizable body is a HARD rejection now, not a
        // fail-soft null. The null used to hand the body to the legacy full
        // parse; that path is retired (#9633), and the body may be a
        // client-truncated conversation whose prefix lives only in the
        // ledger (rule 0: never silently re-parse). A field span that will
        // not parse means the document itself is malformed — fail loudly.
        throw new IncrementalResendError(
            `incremental resend: probe rejected body for protocol ${gate.protocol} — top-level fields did not synthesize (malformed document); refusing silent full parse (#9633)`,
        );
    }

    // #5527 × #9633: the synth null-marks the conversation array, so the
    // Responses preamble declarations are lifted out of the body here and
    // handed to the lane decision alongside it (see IncrProbeHit.preambleToolItems).
    const preambleToolItems = collectPreambleToolItems(body, view.messageSpans, gate.protocol);

    // Anchor choice (#9051 server mirror): the LAST server-minted
    // `<bili-anchor>` ONLY. The res-tag split fallback is RETIRED: the client
    // (#9051) now truncates only at an anchor and sends the whole conversation
    // when the body carries none, so "no anchor" means "no fork point — full
    // parse", never "the client truncated at a res tag". The anchor tracks the
    // ledger's real last res row (ANY content type), so a reply ending on a
    // tool-call / reasoning part no longer leaves the fork point stuck on the
    // last TEXT row (the #9036 stale-anchor 500). Same gates: unambiguous (its
    // rid appears exactly once WITHIN THE ANCHOR SET — a quoted copy is a HARD
    // rejection, #9072-H1) and on the server-reply element itself (A#F2 / B#2).
    // Every gate below this line throws when the body carries an anchor: the
    // fork point is ambiguous or unusable, and the full parse would silently
    // drop a truncated conversation's ledger prefix (rule 0).
    // #9072-H1 docstring look-alike skip: a rid that appears MORE THAN ONCE in
    // the anchor set is a quoted/echoed copy or a documentation look-alike —
    // never a cut point. Tool-result carriers are where tool output echoes
    // documentation (see anchorElementIsToolResultCarrier), and a genuine
    // compress receipt anchor (#9076) is minted exactly once — so an ambiguous
    // anchor riding a tool-result carrier is always a look-alike. Skip those
    // and fork on the last anchor that is NOT an ambiguous tool-carrier anchor.
    // Res-side / user-element anchors keep the existing gates below: a
    // duplicated res-side or user rid still hard-rejects (#9072-H1, rule 0).
    const ridCounts = new Map<number, number>();
    for (const t of anchors) ridCounts.set(t.rid, (ridCounts.get(t.rid) ?? 0) + 1);
    // #9072-H1 (collision fix): classify EVERY anchor once. An ambiguous rid
    // (>1 in the anchor set) riding a tool-result carrier is a documentation /
    // quoted look-alike — never a cut point. Share ONE verdict between the
    // selection loop below and the same-rid gate further down: a look-alike is
    // also excluded from the uniqueness count, so a real reply whose rid
    // collides with a look-alike's rid no longer reads as "appears Nx".
    const lookAlikePos = new Set<number>();
    for (const t of anchors) {
        if ((ridCounts.get(t.rid) ?? 0) <= 1) continue;
        const idx = findElementIndex(view.messageSpans, t.pos);
        if (idx >= 0 && anchorElementIsToolResultCarrier(body, view.messageSpans[idx])) {
            lookAlikePos.add(t.pos);
        }
    }
    let lastAnchor: AnchorTag | null = null;
    for (let i = anchors.length - 1; i >= 0; i--) {
        const cand = anchors[i];
        if (lookAlikePos.has(cand.pos)) {
            // Ambiguous rid on a tool-result carrier — a look-alike, never a cut
            // point. Otherwise fall through and select it — the #9072-H1 gate
            // below hard-rejects a duplicated res-side/user anchor.
            continue;
        }
        lastAnchor = cand;
        break;
    }
    if (lastAnchor === null) {
        // #9758: passthrough shapes (a side server-tool utility / a dsh
        // compaction call) are one-shot requests, not conversation resends —
        // decline them HERE (a gate miss) so the caller's full parse +
        // classification routes them to the side / compaction lanes instead of
        // the bootstrap booking path. Runs before extractBodySystemText so a
        // side/compaction body whose system is not extractable is not rejected
        // as #9496 first. Everything else keeps the #9604 / anchor-lost ruling.
        if (isResendProbePassthroughShape(gate.protocol, view, synth, arrayKey, body)) return null;
        // #9496: ANCHOR-LOST. The body carries no <bili-anchor>, but that alone
        // is NOT "the client stripped it" (issue #9496 requirement 1: a first
        // turn, a context reset, an id-reused fresh session, or a #9359 whole
        // resend all look identical here). The ruling: fork on the LAST GENUINE
        // model reply — a TEXT reply carrying its res stamp, or a tool-call
        // reply (#9506: NOT a bare assistant element, which a client's own turn
        // is structurally identical to) — and serve only the delta tail after
        // it; the ledger decides whether this is a true anchor-loss. Whether the
        // server ever ISSUED an anchor for this session (lastAnchorRid) is
        // checked in tryAssembleIncrView — the probe has no ledger access.
        const forkSystemText = extractBodySystemText(gate.protocol, body, view.messageSpans, synth);
        if (forkSystemText === null) {
            throw new IncrementalResendError(
                `incremental resend: anchor-lost probe — body system text not extractable for protocol ${gate.protocol}; refusing silent full parse (#9496)`,
            );
        }
        const forkIndex = findLastGenuineReplyIndex(view.messageSpans, body);
        if (forkIndex < 0) {
            // #9214/#9633: a Claude Code threads CONTINUE — recognised from the
            // top-level `thread` field. It rides HERE (no anchor, no model
            // reply to fork on) exactly where the old handle.ts detection fired
            // (the probe used to return null for this shape, and the detection
            // ran on that null — so an anchored threads body NEVER reached it).
            // The tail is the delta messages themselves and the seed is the
            // ENTIRE ledger (assembleThreadsView). A threads-continue body that
            // DOES carry an anchor falls through to the anchored path (old
            // precedence preserved: a stale anchor there is a loud rejection,
            // not a silent threads re-seed); a threads-CREATE is the full
            // history and bootstraps like any other no-anchor body.
            if (gate.protocol === "anthropic") {
                const threadSpan = view.fieldSpans.get("thread");
                if (threadSpan !== undefined) {
                    let threadsContinue = false;
                    try {
                        const thread = JSON.parse(body.sliceText(threadSpan.start, threadSpan.end)) as { type?: unknown } | null;
                        threadsContinue = thread !== null && typeof thread === "object" && thread.type === "continue";
                    } catch { /* an undecodable thread field is not a threads body */ }
                    if (threadsContinue) {
                        const delta = parseTailElements(body, view.messageSpans, arrayKey);
                        if (delta === null) {
                            throw new IncrementalResendError(
                                "incremental resend: threads-continue probe — the delta messages did not parse into a JSON array",
                            );
                        }
                        return { hit: threadsProbeHit(delta, extractSystem(synth.system as AnthropicRequestBody["system"]) ?? "", gate.protocol), synth };
                    }
                }
            }
            // #9633: BOOTSTRAP. No anchor AND no model reply to fork on — a
            // first turn / fresh session / a body of only client turns. The
            // whole conversation is the incremental tail: tryAssembleIncrView
            // books it onto an EMPTY ledger (the first-booking ruling the
            // retired full parse provided). Against a NON-empty ledger this is
            // a divergence (the client re-sent a history the ledger already
            // holds differently) and is rejected loudly there — the probe has
            // no ledger access, so the ruling lives in the assembler.
            return {
                hit: {
                    anchorRid: -1, // dummy — no anchor, no fork
                    anchorIndex: -1,
                    total: view.total,
                    arrayKey,
                    elementSpans: view.messageSpans,
                    body,
                    imageProbeHit,
                    protocol: gate.protocol,
                    bodySystemText: forkSystemText,
                    bootstrap: true,
                    preambleToolItems,
                },
                synth,
            };
        }
        const forkTailCount = view.total - (forkIndex + 1);
        if (forkTailCount > INCR_MAX_TAIL_ELEMENTS) {
            throw new IncrementalResendError(
                `incremental resend: anchor-lost probe — delta after the last model reply has ${forkTailCount} elements (cap ${INCR_MAX_TAIL_ELEMENTS}): booking stalled or body corrupt; refusing silent full parse (#9496)`,
            );
        }
        return {
            hit: {
                anchorRid: -1, // dummy — the anchor-lost path cuts by anchorLostRid ?? lastAnchorRid
                anchorIndex: forkIndex,
                total: view.total,
                arrayKey,
                elementSpans: view.messageSpans,
                body,
                imageProbeHit,
                protocol: gate.protocol,
                bodySystemText: forkSystemText,
                anchorLost: true,
                preambleToolItems,
                anchorLostRid: extractResTagRid(body, view.messageSpans[forkIndex]),
            },
            synth,
        };
    }
    const anchorRid = lastAnchor.rid;
    const anchorPos = lastAnchor.pos;
    let sameRid = 0;
    // #9072-H1 (collision fix): count only NON-look-alike anchors. A tool-carrier
    // look-alike sharing the real anchor's rid is documentation, not a quoted
    // copy of a real cut point — excluding it keeps a rid collision (real reply
    // rid == look-alike rid) from falsely reading as ambiguous. Duplicated
    // res-side / user anchors are NOT look-alikes, so they still count and still
    // hard-reject (A#F2 / B#2, rule 0).
    for (const t of anchors) if (t.rid === anchorRid && !lookAlikePos.has(t.pos)) sameRid++;
    // #9072-H1: an ambiguous anchor is a hard rejection, NOT a silent full
    // parse. The body carries an anchor — it may be a client-truncated
    // [anchor+delta] whose prefix lives only in the ledger; the full parse
    // would drop it (rule 0). A duplicate rid means a quoted/echoed copy of
    // the anchor rode into the body: the cut point is ambiguous, fail loudly.
    if (sameRid !== 1) {
        throw new IncrementalResendError(
            `incremental resend: probe rejected anchored body — anchor rid ${anchorRid} appears ${sameRid}x (quoted copy or forge); ambiguous cut point, refusing silent full parse (#9072-H1)`,
        );
    }

    const anchorIndex = findElementIndex(view.messageSpans, anchorPos);
    // #9072-H1: the anchor's byte position maps to no conversation element —
    // scan corruption, or an anchor that rides outside the messages array
    // (e.g. quoted into a top-level field). Not forkable: fail loudly.
    if (anchorIndex < 0) {
        throw new IncrementalResendError(
            `incremental resend: probe rejected anchored body — anchor rid ${anchorRid} maps to no conversation element; refusing silent full parse (#9072-H1)`,
        );
    }
    // #9072-H1: the anchor does not ride on a server-reply element — a copy
    // quoted into user/tool content is plain text, never a cut point. The body
    // may be truncated behind this position; fail loudly instead of dropping
    // the prefix (rule 0).
    if (!anchorElementIsServerReply(body, view.messageSpans[anchorIndex], gate.protocol)) {
        throw new IncrementalResendError(
            `incremental resend: probe rejected anchored body — anchor rid ${anchorRid} sits on a non-server-reply element (quoted into user/tool content); refusing silent full parse (#9072-H1)`,
        );
    }

    const tailCount = view.total - (anchorIndex + 1);
    // #8994: tailCount===0 (the anchor IS the last body element — an empty delta,
    // e.g. a continue/re-ask where the conversation ends on the last server reply)
    // is NOT a rejection. Rejecting it sent the truncated [anchor] body to the full
    // parse, silently dropping the whole prefix (rule 0). An empty tail is served by
    // assemble as the ledger seed alone. An oversized tail is a hard rejection
    // (#9072-H1): the delta after the anchor exceeds the cap means either the
    // booking leg stalled (every reply since failed to book) or the body is
    // corrupt/forged — in both cases the ledger seed would be stale and the
    // full parse would silently drop a truncated prefix. Fail loudly.
    if (tailCount > INCR_MAX_TAIL_ELEMENTS) {
        throw new IncrementalResendError(
            `incremental resend: probe rejected anchored body — tail after anchor rid ${anchorRid} has ${tailCount} elements (cap ${INCR_MAX_TAIL_ELEMENTS}): booking stalled or body corrupt; refusing silent full parse (#9072-H1)`,
        );
    }

    // A#F1 / B#3: serve the CURRENT body system (the client's), not the ledger's
    // system row (the previous turn's post-injection outbound, which would freeze
    // stale and double-inject). The body carries an anchor and may be truncated —
    // an undecodable system is a hard rejection, not a legacy fallthrough
    // (#9072-H1, rule 0).
    const bodySystemText = extractBodySystemText(gate.protocol, body, view.messageSpans, synth);
    if (bodySystemText === null) {
        throw new IncrementalResendError(
            `incremental resend: probe rejected anchored body — body system text not extractable for protocol ${gate.protocol} (anchor rid ${anchorRid}); refusing silent full parse (#9072-H1)`,
        );
    }

    return {
        hit: {
            anchorRid,
            anchorIndex,
            total: view.total,
            arrayKey,
            elementSpans: view.messageSpans,
            body,
            imageProbeHit,
            protocol: gate.protocol,
            bodySystemText,
            preambleToolItems,
        },
        synth,
    };
}

/**
 * Probe a raw in-memory body text for a rid fork anchor (legacy full-parse
 * path). Wraps probeFromScan with a scanMessagesSpans + scanAnchorTags pass
 * over the string. The streaming caller uses probeFromScan directly.
 */
export function probeIncrResend(opts: {
    readonly gate: IncrGate;
    readonly bodyText: string;
    readonly gateOn: boolean;
}): IncrProbeResult | null {
    const { gate, bodyText, gateOn } = opts;
    if (!gateOn) return null;
    if (gate.pfOwned || gate.responsesCompact) return null;
    const arrayKey = incrArrayKey(gate.protocol);
    const scan = scanMessagesSpans(bodyText, "all", arrayKey);
    // #9633: a non-conversation body (envelope lane, malformed document — no
    // top-level conversation array) keeps its own parse path; everything else
    // arms the probe. An EMPTY array is no longer a miss: it bootstraps.
    if (scan === null) return null;
    return probeFromScan({
        gate,
        gateOn,
        view: { total: scan.total, fieldSpans: scan.fieldSpans, messageSpans: scan.messageSpans },
        anchors: scanAnchorTags(bodyText),
        body: legacyIncrBodySource(bodyText),
        imageProbeHit: true,
    });
}

/** Decode just the delta tail elements into a bare JS array. */
function parseTailElements(body: IncrBodySource, spans: readonly RawSpan[], arrayKey: string): unknown[] | null {
    if (spans.length === 0) return [];
    try {
        let s = `{\"${arrayKey}\":[`;
        for (const sp of spans) s += body.sliceText(sp.start, sp.end) + ",";
        s = s.endsWith(",") ? s.slice(0, -1) : s;
        s += "]}";
        const p = JSON.parse(s) as Record<string, unknown>;
        return Array.isArray(p[arrayKey]) ? (p[arrayKey] as unknown[]) : null;
    } catch {
        return null;
    }
}

/** Convert a decoded tail array into core messages for the protocol. The tail
 *  must carry NO system content (the system rides the seed/ledger); a non-empty
 *  converted systemText means the anchor was mis-placed, so this returns a
 *  non-empty systemText the caller rejects. */
function convertTail(protocol: WireProtocol, tailArray: unknown[]): { msgs: CoreMessage[]; systemText: string } | null {
    const arrayKey = incrArrayKey(protocol);
    const frag = { [arrayKey]: tailArray } as Record<string, unknown>;
    try {
        switch (protocol) {
            case "openai": {
                const f = openaiToCore(frag as unknown as OpenAIRequestBody, { egressPlaneOn: true });
                return { msgs: f.msgs, systemText: f.systemText };
            }
            case "anthropic": {
                // anthropicToCore's Flat carries no systemText (the Anthropic
                // system rides a TOP-LEVEL field, not the messages array), so
                // a system core in the tail can only mean a mis-placed anchor;
                // surface it as a non-empty systemText for the caller's check.
                const f = anthropicToCore(frag as unknown as AnthropicRequestBody, { egressPlaneOn: true });
                return { msgs: f.msgs, systemText: f.msgs.some((m) => m.role === "system") ? "system" : "" };
            }
            case "google": {
                const f = googleToCore(frag as unknown as GoogleRequestBody, { egressPlaneOn: true });
                return { msgs: f.msgs, systemText: f.systemText };
            }
            case "responses": {
                const f = responsesToCoreWithToolImages(frag as never, { egressPlaneOn: true });
                return { msgs: f.msgs, systemText: f.systemParts.join("\n\n") };
            }
        }
    } catch {
        return null;
    }
    return null;
}

/** The assembled incremental view: the ledger prefix + the re-keyed decoded
 *  tail, ready to ride converted.msgs. */
export interface IncrAssembledView {
    readonly core: CoreMessage[];
    /** The ledger prefix core ONLY (rows 0..anchorRowIdx inclusive, system
     *  rows skipped) — the seed WITHOUT the rekeyed tail. Lanes whose outbound
     *  is wire-projection-driven (responses) rebuild their prefix wire from
     *  this via coreToResponses and splice the decoded tail after it, so the
     *  projection stays FULL (a tail-only projection would drop the prefix
     *  from the upstream outbound). Other lanes use `core` directly. */
    readonly seed: CoreMessage[];
    readonly systemText: string;
    /** The decoded delta tail (raw wire elements, conversation array order).
     *  Lanes whose conversion yields more than {msgs, systemText} (anthropic's
     *  cacheControls, responses' layout/systemParts) re-derive those from this.
     *  On the egress plane the tail core ids are "" (id-less since #8949), a
     *  shape rekeyWindowCores passes through, so re-derived maps stay key-aligned. */
    readonly tailArray: unknown[];
    readonly tailCount: number;
    readonly seedCount: number;
    /** #9214: set when this view was assembled from an Anthropic threads-continue
     *  delta (seed = the whole ledger, tail = the client delta). The lanes use
     *  this to render the outbound `thread` field; the ACP resend arm leaves it
     *  undefined. */
    readonly threads?: boolean;
    /** #9301: true when the client's anchor was BEHIND the last anchor the server
     *  issued (a reply's delivery was lost) and this view reconciles it — the turn
     *  is served from the client's anchor and the orphan rows booked after it are
     *  retired. The lane records this turn through buildReconcileOps so the
     *  orphans are D-retired; see assembleIncrementalView. Undefined for the threads
     *  arm and for a normal (anchor-equal) continue. */
    readonly reconcile?: boolean;
    /** #9301: the client's anchor rid this view reconciled FROM (set iff
     *  `reconcile`). The lane threads it to the record leg as the scoped-retire
     *  boundary so buildReconcileOps retires ONLY the orphan rows booked after it
     *  and keeps the prefix the client still holds. */
    readonly reconcileAnchorRid?: number;
}

/**
 * Build the incremental view from a probe hit + the live ledger. Once the
 * incremental path is ENGAGED (a probe hit), EVERY checkpoint must hold or this
 * THROWS IncrementalResendError — there is NO silent full-parse fallback (#8966
 * / rule 0); the caller never gets a null to fall back on:
 *   - the anchor rid is a live ledger row, and
 *   - it is the last anchor the server ISSUED (egress:lastAnchorRid; pre-fix
 *     sessions fall back to the ledger's last res row) — a forged (ahead) anchor
 *     is rejected, and (#9301) a BEHIND-but-live anchor with a known issued anchor
 *     is RECONCILED (served from the client's anchor, the orphan rows booked after
 *     it are retired) rather than rejected; a behind anchor on a pre-fix session
 *     (no issued anchor) is still rejected, and
 *   - the ledger prefix rebuilds to a non-empty core, and
 *   - the tail decodes, is non-empty, and carries no system content.
 *
 * The seed is the ledger's authoritative bytes, so prefix churn on the wire is
 * irrelevant — only the rid anchor and the decoded tail matter. The assembled
 * core then flows through the normal seam (which serves ledger bytes for the
 * request rows and the client bytes for fresh rows) and the record leg.
 */
/**
 * #8966: once the incremental path is ENGAGED (the probe returned a hit), a
 * failure to assemble is a hard error, NOT a silent fallback to the full parse
 * (AGENTS.md rule 0: no fallback / no retreat). Throwing surfaces the broken
 * request loudly instead of serving a degraded full parse.
 * #9072-H1: the probe itself throws this too — an anchored body whose fork
 * point is ambiguous or unusable (duplicate rid, anchor off-element, anchor
 * off-role, oversized tail, undecodable system) is rejected loudly instead of
 * degrading to the full parse, which would silently drop a truncated
 * conversation's ledger prefix.
 */
export class IncrementalResendError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "IncrementalResendError";
    }
}

/**
 * #8991: a read of bytes the streaming pipeline already dropped. Fail-closed
 * (rule 0): once the prefix is gone, the paths that would silently re-parse
 * the whole body (fullText / materialize) throw instead of serving stale or
 * partial bytes. The dispatch funnel maps it to a HARD 400 (non-retryable
 * client-body condition, x-bili-egress: discarded) — never the retryable
 * 502/503 class, because the bytes are gone and retrying can never succeed.
 * Defined HERE (not body-stream.ts) because the lane's own readers need the
 * instanceof check without a circular import — body-stream.ts imports this
 * module, never the other way round.
 */
export class DiscardedBodyError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "DiscardedBodyError";
    }
}

/** #9076: session_ext key holding the last anchor rid the server issued. */
export const EGRESS_LAST_ANCHOR_KEY = "egress:lastAnchorRid";

/** #9076: read the last anchor rid the server issued (persisted by save()).
 *  Undefined when absent (a pre-fix session, or the best-effort write failed) —
 *  the anchor check then falls back to the ledger's last res rid (old behavior). */
export function readLastAnchorRid(sessionId: string): number | undefined {
    try {
        const v = getStore()?.getSessionExt(sessionId, EGRESS_LAST_ANCHOR_KEY);
        return typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : undefined;
    } catch (err) {
        // #9076 review (rule 0): a session_ext read failure must not be silent — it
        // disables the #9076 fix (falls back to the ledger's last res rid, the old
        // behavior) and would be indistinguishable from a pre-fix session's absent
        // key. Log loudly so the degradation is observable. Returning undefined keeps
        // the reply path alive; the old check still 500s loudly downstream if the
        // anchor truly is stale.
        loggerLog("error", `[incr] readLastAnchorRid FAILED to read ${EGRESS_LAST_ANCHOR_KEY} (session=${sessionId}): ${err instanceof Error ? err.message : String(err)} — falling back to the ledger's last res rid (pre-fix behavior)`);
        return undefined;
    }
}

/** #10137: a fold summary carrier row — the summary message's own landing
 *  (msgid `acp_summary_<blockId>`, flow type "acp_summary", #9004). Carriers
 *  are live view rows like any other, but a carrier takes the CURRENT max rid
 *  while sitting MID-view at its span's old position — the rid-ordering breaker
 *  that makes a positional scan of the live view unable to locate a retired
 *  anchor (#10137 defect 1). */
function isEgressCarrierRow(r: EgressViewRow): boolean {
    return r.msgid.startsWith("acp_summary_") || r.type === "acp_summary";
}

/** #10137: where an anchor's SLOT is in the live view — the anchor's position
 *  decided by its EXISTENCE in the append-only flow, never by a positional scan
 *  of the deformable projection. One resolver, used by both the anchored and the
 *  anchor-lost paths (no duplicated wheels):
 *  - "live":         the anchor is a live view row — cut AT it (master behavior).
 *  - "folded":       the anchor was issued (birth I row in egress_flow) and a
 *                    fold D-range [coverStart, coverEnd] retired it. The cut is
 *                    decided by the anchor's position IN THE FLOW: the first
 *                    live NON-CARRIER row above the retired range. Everything at
 *                    or below the cut (INCLUDING the range's summary carrier,
 *                    which is the anchor's flow-sanctioned survivor — a carrier
 *                    is a different row from the dead anchor element, so this
 *                    never re-admits the retired element) is the seed; everything
 *                    above is tail. Non-carrier rows are append-only, so view
 *                    order == rid order among them and the scan is monotonic.
 *  - "forged":       no birth I row — never issued / another session → hard fail.
 *  - "inconsistent": issued but not live and no D-range covers it — state and
 *                    flow diverge (production rebuilds state FROM the flow in the
 *                    same transaction, so this is unreachable; loud, not a guess).
 *  Bounded: legitimacy is an indexed point lookup; ranges scan D rows only (one
 *  per fold) — the whole flow (hundreds of MB–GB) is never loaded. */
export type AnchorSlot =
    | { readonly kind: "live"; readonly idx: number }
    | { readonly kind: "folded"; readonly cutIdx: number; readonly residentRid: number | undefined; readonly coverStart: number; readonly coverEnd: number }
    | { readonly kind: "forged" }
    | { readonly kind: "inconsistent" };

export function resolveAnchorSlot(opts: {
    readonly view: readonly EgressViewRow[];
    readonly st: EgressOpLogStore;
    readonly sessionId: string;
    readonly anchorRid: number;
}): AnchorSlot {
    const { view, st, sessionId, anchorRid } = opts;
    if (anchorRid < 1) return { kind: "forged" };
    for (let i = 0; i < view.length; i++) {
        const r = view[i];
        if (typeof r.rid === "number" && r.rid >= 1 && r.rid === anchorRid) return { kind: "live", idx: i };
    }
    // Dead anchor: legitimacy = existence in the append-only flow (#9963).
    const legitimate = st.egressFlowHasRid?.(sessionId, anchorRid) ?? false;
    if (!legitimate) return { kind: "forged" };
    // Position = the anchor's relations in the FLOW: the fold D-range that
    // retired it. Ranges are disjoint by construction (retired rids leave the
    // view and later folds retire only survivors), so at most one range
    // claims any rid; the smallest-end tie-break is purely defensive — an
    // overlapping pair could only arise from divergence, and the earliest
    // retirement covering the anchor then places the cut at the smallest seed.
    let cover: { start: number; end: number } | undefined;
    for (const range of st.egressFoldRanges?.(sessionId) ?? []) {
        if (range.start <= anchorRid && anchorRid <= range.end) {
            if (cover === undefined || range.end < cover.end) cover = range;
        }
    }
    if (cover === undefined) return { kind: "inconsistent" };
    // Cut at the anchor's flow position: the first live NON-CARRIER row above
    // the retired range. Head rows (system rid 0, tools rid -1) and carriers are
    // skipped by the scan, so a head-row or carrier position before the range
    // never becomes the cut; when nothing sits above the range the seed is the
    // whole view.
    let cutIdx = -1;
    for (let i = 0; i < view.length; i++) {
        const r = view[i];
        if (typeof r.rid !== "number" || r.rid < 1 || isEgressCarrierRow(r)) continue;
        if (r.rid > cover.end) { cutIdx = i - 1; break; }
    }
    if (cutIdx < 0) cutIdx = view.length - 1;
    return { kind: "folded", cutIdx, residentRid: view[cutIdx]?.rid, coverStart: cover.start, coverEnd: cover.end };
}

export function assembleIncrementalView(opts: {
    readonly hit: IncrProbeHit;
    readonly st: EgressOpLogStore;
    readonly sessionId: string;
    readonly log: (level: string, msg: string) => void;
    // #9076: the last anchor rid the server ISSUED (persisted by save()). See
    // readLastAnchorRid. Staleness is judged against THIS, not the ledger's last
    // res row — an interrupted turn's early-minted res row advances the latter
    // WITHOUT reaching save() (no anchor), which deadlocked the next probe.
    readonly lastAnchorRid?: number;
}): IncrAssembledView {
    const { hit, st, sessionId, log, lastAnchorRid } = opts;
    let view: EgressViewRow[];
    try {
        view = st.egressStateView(sessionId);
    } catch (err) {
        // #9130 ruling: the full-table-load assertion keeps its identity — no conversion.
        if (err instanceof EgressFullTableLoadError) throw err;
        // #9667: a CORRUPT ledger is not an assembler failure — it is the
        // authority seam's signal (#7574). Propagate the typed error so the lane
        // can route the turn to the seam (latch + loud reject when armed) instead
        // of a plain assembler 500 the operator cannot see.
        if (err instanceof EgressStateCorruptError) throw err;
        log("error", "[incr] egress state view failed — hard fail");
        throw new IncrementalResendError(`incremental resend: egress state view failed — ${err instanceof Error ? err.message : String(err)}`);
    }

    // Locate the anchor row + the ledger's last res rid (view is op_seq ASC).
    // The systemText is NOT read from the ledger's system row here: that row is
    // the previous turn's post-injection outbound, and serving it would freeze a
    // stale system prompt and double-inject (A#F1 / B#3). The probe decoded the
    // CURRENT body system into hit.bodySystemText; that is what we serve.
    //
    // #9076 review: the anchor row is matched on ANY direction, not just "res".
    // The compress fold mints its receipt anchor on the LAST LIVE ledger row
    // (plugin.ts), which is the REQ (user) row that triggered compress when the
    // fold retires every res row above it — a res-only match would reject that
    // anchor ("is not a res row") and re-create the #9076 wedge. lastResRid is
    // still tracked from res rows ONLY: it is the staleness fallback for pre-fix
    // sessions and must keep naming a server reply, never a req row.
    let anchorRowIdx = -1;
    let lastResRid = -1;
    // #10137: set when a dead anchor is legitimate (issued before, since retired
    // by a fold OR any other cause) and is therefore located by its position in
    // the append-only flow below (resolveAnchorSlot). Generic — NOT
    // compression-specific: anchor legitimacy is a plain "was this rid ever
    // issued" check against the flow, and a dead-but-legitimate anchor's slot is
    // decided by the flow's D-range that retired it, never by a positional scan
    // of the deformable live view.
    let reanchored = false;
    // #9496 anchor-lost: the body carried NO <bili-anchor> (the client stripped
    // the think-channel anchor, #9471) yet a model-reply element exists to fork
    // on. The fork is the LAST model-reply element (hit.anchorIndex); the ledger
    // cut is its rid — derivedRid (the fork's own dir="res" tag, readable for
    // text replies) when present, else the last anchor the server ISSUED
    // (lastAnchorRid). Cutting there tiles seed++tail with no gap. There is NO
    // staleness / #9301 reconcile on this path (guarded below): the fork IS the
    // cut, so "behind / ahead of the issued anchor" does not apply.
    let tailStartOffset = 1; // #9496 IMPORTANT-1: the tail's wire-start adjustment - 0 when the fork element itself is unrepresented content
    if (hit.anchorLost === true) {
        // #9496 cut selection. The ISSUED anchor (lastAnchorRid) is the server's
        // own record of the reply's LAST booked row in wire order (save(),
        // handoff-response.ts) — it tracks multipart replies ([text, tool_calls]
        // book TWO rows; the issued anchor names the last) and is immune to a res
        // tag quoted inside the element. The fork's OWN stamp (anchorLostRid) is
        // only AHEAD of the issued anchor when save() failed to persist it (an
        // ext-write failure suppresses the anchor and the ext keeps the previous
        // value) — then the fork's stamp is the fresher known position. A tag
        // quoted in a thinking / tool-argument block is always OLDER than the
        // issued anchor, so preferring the issued anchor is immune to it.
        // Narrow crash-window gap (#9496 review F6): a reply booked + delivered
        // whose save() crashed before persisting the ext AND whose wire element
        // carries no stamp cuts at the issued (previous) row, so the partial
        // reply element falls out of both seed and tail — the model may re-issue.
        // Acceptable in a crash window (the anchored path has the same exposure);
        // a stamped delivery cuts at its own live row and tiles exactly.
        const fork = hit.anchorLostRid;
        const issued = lastAnchorRid;
        const findRow = (rid: number | undefined): number => {
            if (rid === undefined) return -1;
            for (let i = 0; i < view.length; i++) {
                const r = view[i];
                if (typeof r.rid === "number" && r.rid >= 1 && r.rid === rid) return i;
            }
            return -1;
        };
        // #10137: candidate cuts resolve through the SAME existence-based slot
        // resolver as the anchored path — a dead candidate (fold-retired) cuts at
        // its flow position (the D-range that retired it) instead of hard-failing.
        // The #9496 wedge on a folded fork stamp / issued anchor is the same
        // defect class as #9963: the cut rode the live view, which forgets
        // retired rows.
        const resolveCut = (rid: number | undefined): number | null => {
            if (rid === undefined) return null;
            const slot = resolveAnchorSlot({ view, st, sessionId, anchorRid: rid });
            if (slot.kind === "live") return slot.idx;
            if (slot.kind === "folded") {
                log("warn", "[incr] anchor-lost cut rid " + rid + " is not a live ledger row — located by its position in the flow (fold D-range [" + slot.coverStart + "," + slot.coverEnd + "]) and continuing (#9496, #10137)");
                return slot.cutIdx;
            }
            return null;
        };
        let cutRid = (fork !== undefined && issued !== undefined && fork > issued) ? fork : issued;
        let cutIdx = resolveCut(cutRid);
        if (cutIdx === null) {
            // #9496 review F3: the preferred cut resolves to no usable slot — e.g.
            // the fork's early-minted stamp names a DISCARDED partial row
            // (deferred booking failed, the client still holds the wire bytes).
            // Fall back to the other candidate when it resolves: the partial row
            // re-enters as new content and re-books from the body (the pre-#9496
            // recovery). Only throw when NEITHER candidate resolves (truly
            // divergent / a different session — rule 0: no silent full parse).
            const other = cutRid === fork ? issued : fork;
            const otherIdx = resolveCut(other);
            if (otherIdx !== null) {
                log("warn", "[incr] anchor-lost cut rid " + cutRid + " resolves to no slot — falling back to " + String(other) + " (the fork's stamp names a discarded/partial row; it re-books from the body) (#9496)");
                cutRid = other;
                cutIdx = otherIdx;
            }
        }
        if (cutIdx === null || cutRid === undefined) {
            log("error", "[incr] anchor-lost probe reached assemble with no usable cut rid (neither the fork's stamp nor the issued anchor resolves to a live or fold-retired flow position) — hard fail");
            throw new IncrementalResendError("incremental resend: anchor-lost probe has no live ledger cut rid — refusing silent full parse (#9496)");
        }
        anchorRowIdx = cutIdx;
        // #9496 IMPORTANT-1 (review round 2): the fork's OWN stamp can name a DEAD
        // ledger row (early-minted then discarded - the F3 fallback above cut at the
        // issued anchor instead). Then the fork element's row is NOT in the seed, and
        // a tail starting AFTER the fork element would drop its content from BOTH
        // seed and tail (silent loss). Start the tail AT the fork element (offset 0)
        // so the partial genuinely re-enters and re-books - making the F3 comment
        // true. The offset zeroes exactly when the fork's row is dead: a dead row
        // means the element is unrepresented in the seed, so it MUST re-enter -
        // regardless of whether the stamp sits ahead of or behind the issued
        // anchor (in the dead fork<=issued corner the seed may already hold rows
        // booked after the fork's wire position; re-entering is still the only
        // non-lossy choice, and the hard-fail paths above keep that corner loud).
        // fork===undefined (tool-call-only reply, no text stamp) keeps the documented
        // F6 crash-window behavior (offset 1 - including it there risks double-booking).
        if (fork !== undefined && findRow(fork) < 0) tailStartOffset = 0;
    } else {
        for (let i = 0; i < view.length; i++) {
            const r = view[i];
            if (typeof r.rid === "number" && r.rid >= 1) {
                if (r.direction === "res") lastResRid = r.rid;
                if (r.rid === hit.anchorRid) anchorRowIdx = i;
            }
        }
        if (anchorRowIdx < 0) {
            // #9963 + #10137: the anchored row is NOT a live egress_state row.
            // Legitimacy is a plain "was this rid ever issued?" check against the
            // append-only flow — it has NOTHING to do with liveness, compression,
            // folds, or carriers. A rid with a birth I row in egress_flow was issued
            // at some point; egress_state forgets it after a fold D-retires the row
            // (or any other retire), but the flow's I rows survive every retire op
            // (physical deletion happens only via deleteEgressOps, which empties
            // egress_state in the same transaction). Such a dead-but-legitimate anchor
            // must NOT hard-fail — that is the permanent #9963 deadlock (the client
            // keeps re-citing the dead rid, every retry 500s, the session can never
            // continue).
            //
            // #10137: the POSITION is now decided by the anchor's relations in the
            // FLOW, not by a positional scan of the live view. The view is a
            // deformable projection — a fold carrier takes the CURRENT max rid while
            // sitting mid-view, so view rids are NOT monotonic and "first live row
            // with rid >= anchorRid" can cut BEFORE the anchor's flow position,
            // dropping still-live messages that precede the anchor (#10137 defect
            // 1). resolveAnchorSlot locates the fold D-range that retired the
            // anchor and cuts at the first live NON-CARRIER row above that range:
            // the seed keeps every live row at or below the anchor's flow position
            // (including the range's summary carrier — the anchor's flow-sanctioned
            // survivor; a carrier is a DIFFERENT row from the dead anchor element,
            // so this never re-admits the retired element) and the tail is
            // everything above it. tailStartOffset stays 1 (the live path's default)
            // — the dead anchor's element is NOT re-admitted through the tail.
            const slot = resolveAnchorSlot({ view, st, sessionId, anchorRid: hit.anchorRid });
            if (slot.kind === "forged") {
                log("error", `[incr] anchor rid ${hit.anchorRid} not a live ledger row and never issued in the flow — hard fail`);
                throw new IncrementalResendError(`incremental resend: anchor rid ${hit.anchorRid} is not a live ledger row in the egress ledger`);
            }
            if (slot.kind === "inconsistent") {
                // Issued (birth I row exists) but not live and no D-range covers it —
                // state and flow diverge. Production rebuilds state FROM the flow in
                // the same transaction, so this is unreachable; loud, never a guess.
                log("error", `[incr] anchor rid ${hit.anchorRid} was issued (birth row in egress_flow) but no fold D-range covers it and it is not a live view row — state/flow divergence, hard fail`);
                throw new IncrementalResendError(`incremental resend: anchor rid ${hit.anchorRid} is neither a live ledger row nor retired by any fold range in the flow — refusing to guess its position (#10137)`);
            }
            if (slot.kind === "folded") {
                // The anchor's position in the flow is known (fold D-range
                // [coverStart, coverEnd] retired it).
                if (view.length === 0) {
                    // Legitimate but the live view is empty — there is no live row to cut a
                    // seed from. Hard fail (rule 0: never a false resolution). Asymmetry
                    // note (#10137 review): the anchor-lost path PROCEEDS on an empty
                    // view (its contract is "find ANY usable cut rid" and an empty
                    // seed is legitimate there — defect 3), while here a legitimate
                    // rid with an EMPTY view is a state/flow divergence — the flow's
                    // birth row implies the state row (unreachable in production:
                    // state rebuilds from flow) — so it fails loud (#9963).
                    log("error", `[incr] anchor rid ${hit.anchorRid} is dead but the live view is empty — hard fail`);
                    throw new IncrementalResendError(`incremental resend: anchor rid ${hit.anchorRid} is dead but the live egress view is empty — there is no live row to seed from (#9963)`);
                }
                anchorRowIdx = slot.cutIdx;
                reanchored = true;
                log("warn", `[incr] anchor rid ${hit.anchorRid} is not a live ledger row but was legitimately issued (birth row in egress_flow) — located by its position in the flow (fold D-range [${slot.coverStart},${slot.coverEnd}]); seed cut at view position ${anchorRowIdx} (carrier-inclusive) and continuing instead of hard-failing (#10137)`);
            } else {
                // slot.kind === "live" — unreachable: the scan above matched every
                // live row (this branch only runs when anchorRowIdx < 0). Defensive
                // cut at the live position; never a silent fallback.
                anchorRowIdx = slot.idx;
            }
        }
    }
    // #9076: staleness vs the last ISSUED anchor (lastAnchorRid), falling back to
    // the scanned last res rid for pre-fix sessions. #10137: a dead anchor that was
    // legitimately issued is located by its flow position above (anchorRowIdx = the
    // slot cut) and skips the STALE check — comparing a dead rid against the
    // last-issued anchor is meaningless — but it does NOT skip the reconcile below
    // (the reconcile scope is the slot's resident live row, decided by the flow).
    const lastAnchoredRid = lastAnchorRid ?? lastResRid;
    // #9076 review: name the comparison source + show BOTH numbers. Pre-fix the
    // message said "the ledger's last res rid", but lastAnchoredRid is now the
    // PERSISTED issued anchor — an operator inspecting the ledger would see a
    // different number and be misled (the exact confusion that made #9076 hard).
    const anchorSrc = lastAnchorRid !== undefined
        ? `egress:lastAnchorRid=${lastAnchorRid}`
        : `no persisted anchor — pre-fix session, falling back to the ledger`;
    // #9301: a BEHIND but LIVE anchor is a RECONCILIATION, not a hard fail. The
    // client's anchor is a live ledger row (anchorRowIdx>=0 above) yet sits BEHIND
    // the last anchor the server issued — a reply was generated and booked (which
    // advanced the issued anchor) but its DELIVERY was lost, so the client never
    // saw it and keeps resending the older anchor. Pre-fix every retry re-hit this
    // mismatch and hard-500'd forever (the #9301 deadlock: the session is
    // permanently stuck, no self-heal). Reconcile: serve from the client's anchor
    // (the ledger prefix up to it) and retire the orphan rows booked after it — the
    // reply the client never received is regenerated. Reconcile fires ONLY when the
    // issued anchor is known (lastAnchorRid set): a pre-fix session (no persisted
    // anchor) keeps the #9076 migration shim's hard fail, and an AHEAD anchor (the
    // client carries one the server never issued — forged / forked) still hard-fails.
    let reconcile = false;
    let reconcileAnchorRid: number | undefined;
    // #10137: the reconcile scope is the anchor's SLOT RESIDENT — the live view row
    // the anchor's flow-decided position resolves to (the anchor itself when live,
    // the covering fold's carrier when dead). A dead anchor no longer skips
    // reconciliation: buildReconcileOps requires a LIVE anchor row to scope the
    // retire, and the resident IS live (the dead rid is not), so the orphan band
    // after the resident is retired and the regenerated tail chains after the
    // resident's rid. Skipping reconcile for dead anchors (#10019) left the
    // orphan band live forever — resent tails re-booked as fresh rids (duplicates)
    // and folded-region echoes resurrected (#10137 defect 2). The record leg runs
    // the same buildReconcileOps path for live and dead anchors — one wheel.
    if (hit.anchorLost !== true && lastAnchorRid !== undefined && hit.anchorRid < lastAnchorRid) { // #9496: anchor-lost skips staleness/reconcile — the fork IS the cut
        // Orphan band = the live rows strictly AFTER the anchor's slot (the view is
        // op_seq ASC; the slot resident sits at anchorRowIdx). These are the rows
        // booked after the last reply the client received — the lost reply's rows.
        // The record leg retires them: the reconcile turn records through
        // buildReconcileOps, which D-retires exactly the orphan band after the
        // resident and chains the regenerated tail after it. The seed below already
        // stops at the resident, so the lost reply never re-enters the model input.
        const residentRid = anchorRowIdx >= 0 ? view[anchorRowIdx].rid : undefined;
        if (typeof residentRid === "number" && residentRid >= 1) {
            const orphanRids: number[] = [];
            for (let i = anchorRowIdx + 1; i < view.length; i++) {
                const r = view[i];
                if (typeof r.rid === "number" && r.rid >= 1) orphanRids.push(r.rid);
            }
            reconcile = true;
            reconcileAnchorRid = residentRid;
            log("warn", `[incr] anchor rid ${hit.anchorRid} is BEHIND the last issued anchor (${anchorSrc}; ledger last res rid=${lastResRid}) — a reply's delivery was lost; reconciling from slot resident rid ${residentRid}: regenerating from the anchor's position and retiring ${orphanRids.length} orphan row(s) [${orphanRids.join(",") || "none"}] (no hard fail — #9301, #10137)`);
        } else {
            // The slot has no resident live row to scope a reconcile (cut fell on
            // head rows or the view holds nothing at/below the cut). Rare; skip the
            // reconcile and let the record leg upsert plainly (self-heal on the next
            // save()'s fresh anchor) rather than guessing a scope.
            log("warn", `[incr] anchor rid ${hit.anchorRid} is BEHIND the last issued anchor but its slot has no resident live row to scope a reconcile — skipping reconcile, plain upsert (#10137)`);
        }
    } else if (!reanchored && hit.anchorLost !== true && hit.anchorRid !== lastAnchoredRid) { // #9496: anchor-lost has no issued-anchor comparison; #10137: a dead anchor skips ONLY the stale check (reconcile above fires for it)
        // Ahead anchor (> the last issued), or a behind anchor with no issued anchor
        // (pre-fix session — the #9076 migration shim keeps its old hard fail). Hard
        // fail (rule 0: no silent full-parse fallback).
        log("error", `[incr] anchor rid ${hit.anchorRid} ≠ last anchor issued (${anchorSrc}; ledger last res rid=${lastResRid}) — stale anchor, hard fail`);
        throw new IncrementalResendError(`incremental resend: anchor rid ${hit.anchorRid} is not the last anchor the server issued (${anchorSrc}; ledger last res rid=${lastResRid}) — stale anchor`);
    }

    const seed = rebuildCoreFromLog(view.slice(0, anchorRowIdx + 1));
    if (seed === null) {
        // Genuinely corrupt: rebuildCoreFromLog returns null ONLY for unparseable
        // row bytes / bad id-role rows (egress-serve.ts) — a real ledger fault.
        log("error", "[incr] ledger prefix did not rebuild — hard fail");
        throw new IncrementalResendError("incremental resend: the egress ledger prefix did not rebuild into a usable seed");
    }
    if (seed.length === 0) {
        // #10137 defect 3: an EMPTY seed is legitimate, not corruption — the fold
        // covered everything at/below the anchor's slot (or the cut landed on head
        // rows only). rebuildCoreFromLog returns [] for a head-rows-only prefix
        // (system/tools rows are skipped) and null ONLY for corrupt rows. Hard-
        // failing here wedged the session exactly like #9963 with a misleading
        // "ledger corrupt" error; proceeding unblocks it — the model continues from
        // the tail with an empty seed, and the next save() issues a fresh anchor.
        log("warn", "[incr] ledger prefix rebuilt to an EMPTY seed (fold covered the anchor's prefix) — proceeding with an empty seed instead of hard-failing (#10137)");
    }

    const tailStartIdx = hit.anchorIndex + tailStartOffset;
    const tailSpans = hit.elementSpans.slice(tailStartIdx);
    // #8994: tailSpans.length===0 = empty delta (the anchor is the last element) —
    // a valid continue/re-ask, served as the ledger seed with an empty tail. Only
    // an oversized tail is out of the engaged range.
    if (tailSpans.length > INCR_MAX_TAIL_ELEMENTS) {
        throw new IncrementalResendError(`incremental resend: delta tail element count ${tailSpans.length} is out of the engaged range (0..${INCR_MAX_TAIL_ELEMENTS})`);
    }
    const rawTailArray = parseTailElements(hit.body, tailSpans, hit.arrayKey);
    if (rawTailArray === null) {
        throw new IncrementalResendError("incremental resend: the delta tail spans did not parse into a JSON array");
    }

    // F-B (reviewer A2): legacy convention — strip ACP status panels / marker
    // artifacts from the delta tail BEFORE conversion (the retired pf-lane did the
    // same; its engine was removed in #9435). Without this a pasted marker report in the tail leaks to
    // the model AND is recorded into the ledger, violating the #7884
    // post-strip-ledger invariant. stripRawStage mutates the fragment array.
    const tailFrag: Record<string, unknown> = { [hit.arrayKey]: rawTailArray };
    stripRawStage(tailFrag, hit.protocol);
    const tailArray = (tailFrag[hit.arrayKey] as unknown[] | undefined) ?? rawTailArray;

    const conv = convertTail(hit.protocol, tailArray);
    if (conv === null) {
        throw new IncrementalResendError("incremental resend: the delta tail did not convert into core messages");
    }
    // The tail is everything AFTER the last server reply, so it must carry no
    // system content (the system rides the seed/ledger). A system here means
    // the anchor was mis-placed — hard fail (no silent full-parse fallback).
    // openai and google surface it via systemText; anthropic via a system core
    // in msgs.
    if (conv.systemText.trim() !== "" || conv.msgs.some((m) => m.role === "system")) {
        log("error", "[incr] delta tail carries system content — anchor mis-placed, hard fail");
        throw new IncrementalResendError("incremental resend: the delta tail carries system content — the rid anchor is mis-placed");
    }

    // F-A (reviewer A2): k MUST be the WIRE-ELEMENT offset of the first tail
    // element (tailStartIdx - normally anchorIndex + 1, but the #9496 offset-0
    // re-book starts AT the fork element), NOT seed.length (a CORE count). They diverge
    // whenever the wire carries a leading system/developer element (openai
    // hoists it to systemText but the wire ordinal still counts it) or any
    // multi-core wire element (anthropic tool_use blocks, google multi-part,
    // openai image arrays). A wrong k shifts every tail wireIndex, and since the
    // record leg persists converted.msgs (wireIndex included), the corruption is
    // written to the ledger and re-enters the next turn's seed — self-perpetuating.
    // Matches the retired pf-lane's K semantics (K = head wire-element count;
    // engine removed in #9435).
    const rekeyed = rekeyWindowCores(conv.msgs, tailStartIdx, seed);
    return {
        core: [...seed, ...rekeyed],
        seed,
        systemText: hit.bodySystemText,
        tailArray,
        tailCount: tailSpans.length,
        seedCount: seed.length,
        // #9301: true when this view was assembled from a BEHIND-but-live anchor
        // that the server is reconciling (regenerating from the client's anchor and
        // retiring the orphan rows booked after it). The lane records the turn
        // through buildReconcileOps so the orphans are D-retired.
        reconcile,
        reconcileAnchorRid,
    };
}

/** #9214: assemble a Claude Code threads CONTINUE view. A threads body carries
 *  NO <bili-anchor> (the client never echoes bili's anchor), so there is no
 *  anchor to validate and no staleness check — the seed is the ENTIRE ledger
 *  (rebuilt as-is) and the tail is the client's delta messages, verbatim. This
 *  mirrors assembleIncrementalView's rekey so the tail rides converted.msgs
 *  cleanly; the only structural difference is the seed source (whole ledger vs
 *  ledger-prefix-up-to-anchor) and the absence of anchor validation.
 *
 *  An EMPTY ledger never reaches here — the M2 guard in tryAssembleIncrView rejects
 *  it (a continue with no thread history fails loud); a CORRUPT ledger throws below.
 *  So the seed is always the full, rebuildable ledger — never a silent []. */
function assembleThreadsView(opts: {
    readonly hit: IncrProbeHit;
    readonly st: EgressOpLogStore;
    readonly sessionId: string;
    readonly log: (level: string, msg: string) => void;
}): IncrAssembledView {
    const { hit, st, sessionId, log } = opts;
    const threads = hit.threads;
    if (threads === undefined) {
        throw new IncrementalResendError("threads view: hit carries no threads payload");
    }
    let view: EgressViewRow[];
    try {
        view = st.egressStateView(sessionId);
    } catch (err) {
        // #9130: a full-table-load assertion is a hard fault — propagate, never degrade.
        if (err instanceof EgressFullTableLoadError) throw err;
        throw err;
    }
    // rule 0: a CORRUPT-but-nonempty ledger must not silently degrade to an empty
    // seed — the kernel would then run tail-only and lose the conversation context.
    // The M2 guard in tryAssembleIncrView rejects an EMPTY ledger; this catches the
    // corrupt one (rebuildCoreFromLog returns null when any row is unparseable).
    const seed = rebuildCoreFromLog(view);
    if (seed === null) {
        throw new IncrementalResendError("threads view: the egress ledger did not rebuild into a usable seed — refusing to assemble on a corrupt base");
    }
    const conv = convertTail(hit.protocol, threads.deltaMessages as unknown[]);
    if (conv === null) {
        throw new IncrementalResendError("threads view: the delta tail did not convert into usable core messages");
    }
    if (conv.systemText !== "") {
        // anthropic's Flat carries no systemText from the messages array; a
        // non-empty value means a system core rode in the delta (mis-placed).
        throw new IncrementalResendError("threads view: the delta carried system content — a threads delta must be messages only");
    }
    // k = the seed's CORE count. A threads delta is the WHOLE messages array (no
    // leading system/developer element is hoisted out of it — the system rides a
    // top-level field, handled separately), so the wire-element count and the core
    // count diverge only by anthropic multi-core elements (tool_use blocks), which
    // makes k slightly OVER-offset the tail. Over-offsetting leaves harmless gaps
    // in wireIndex; under-offsetting would collide with the seed, so this is the
    // safe direction (contrast assembleIncrementalView, where k must be exact).
    const rekeyed = rekeyWindowCores(conv.msgs, seed.length, seed);
    log("debug", `[threads] session ${sessionId} assembled ${seed.length}-row ledger seed + ${threads.deltaMessages.length}-element delta`);
    return {
        core: [...seed, ...rekeyed],
        seed,
        systemText: threads.systemText,
        tailArray: threads.deltaMessages as unknown[],
        tailCount: threads.deltaMessages.length,
        seedCount: seed.length,
        threads: true,
    };
}

/** #9633: assemble a BOOTSTRAP view — the ledger is EMPTY and the whole
 *  conversation IS the incremental tail. This is the first-booking ruling the
 *  retired full parse provided (cold start, forked child, post-reset): the
 *  tail converts exactly as the retired path's toCore did (a leading
 *  system/developer element is hoisted by the converter, NOT rejected — the
 *  tail-system check in assembleIncrementalView does not apply here, because
 *  this tail is the WHOLE conversation, not a delta after an anchor), and the
 *  served system is hit.bodySystemText (the CURRENT body system, same source
 *  as every other arm).
 *
 *  No re-key: the tail fragment IS the full wire array, so the converter's
 *  own wire ordinals are already body-relative (an empty seed means k=0 — the
 *  F-A offset in assembleIncrementalView exists only because a delta fragment
 *  starts mid-body).
 *
 *  A DISCARDED body cannot bootstrap: the streaming read dropped the prefix
 *  the ledger would need, so fail closed with DiscardedBodyError (loud 400,
 *  non-retryable — the bytes are gone; retrying can never succeed). Same
 *  ruling as the caller's fullText() threw before #9633. */
function assembleBootstrapView(opts: {
    readonly hit: IncrProbeHit;
    readonly st: EgressOpLogStore;
    readonly sessionId: string;
    readonly log: (level: string, msg: string) => void;
}): IncrAssembledView {
    const { hit, st, sessionId, log } = opts;
    if (hit.body.discardedBody === true) {
        throw new DiscardedBodyError("incremental bootstrap: the body prefix was discarded by the streaming read and the ledger is empty — nothing to bootstrap from (fail closed, #9633)");
    }
    let view: EgressViewRow[];
    try {
        view = st.egressStateView(sessionId);
    } catch (err) {
        // #9130 ruling: the full-table-load assertion keeps its identity — no conversion.
        if (err instanceof EgressFullTableLoadError) throw err;
        // #9667: a CORRUPT ledger is not an assembler failure — it is the
        // authority seam's signal (#7574). Propagate the typed error so the lane
        // can route the turn to the seam (latch + loud reject when armed) instead
        // of a plain assembler 500 the operator cannot see.
        if (err instanceof EgressStateCorruptError) throw err;
        log("error", "[incr] egress state view failed — hard fail");
        throw new IncrementalResendError(`incremental bootstrap: egress state view failed — ${err instanceof Error ? err.message : String(err)}`);
    }
    if (view.length !== 0) {
        // Race guard: tryAssembleIncrView dispatched here on an empty-ledger
        // read; a concurrent writer booked rows in between. Bootstrapping would
        // re-book the whole conversation on top of them.
        throw new IncrementalResendError(`incremental bootstrap: the egress ledger is NOT empty (${view.length} row) — bootstrapping would re-book the whole conversation on top of it (#9633)`);
    }
    const rawTailArray = parseTailElements(hit.body, hit.elementSpans, hit.arrayKey);
    if (rawTailArray === null) {
        throw new IncrementalResendError("incremental bootstrap: the conversation spans did not parse into a JSON array");
    }
    // F-B (reviewer A2): same strip as every other arm — a pasted marker report
    // in the conversation must not leak to the model or the ledger (#7884).
    const tailFrag: Record<string, unknown> = { [hit.arrayKey]: rawTailArray };
    stripRawStage(tailFrag, hit.protocol);
    const tailArray = (tailFrag[hit.arrayKey] as unknown[] | undefined) ?? rawTailArray;
    const conv = convertTail(hit.protocol, tailArray);
    if (conv === null) {
        throw new IncrementalResendError("incremental bootstrap: the conversation did not convert into core messages");
    }
    log("debug", `[incr] session ${sessionId} bootstrapped: empty ledger, ${hit.elementSpans.length}-element conversation as the tail`);
    return {
        core: conv.msgs,
        seed: [],
        systemText: hit.bodySystemText,
        tailArray,
        tailCount: hit.elementSpans.length,
        seedCount: 0,
    };
}


/**
 * Lane-side entry: assemble the incremental view for a probe hit. Returns
 * undefined ONLY for an internalFallback lane (a payload that is NOT the
 * session conversation — zcode memory / degraded / compression-proxy, #8991)
 * or when there is no probe hit at all. #9633 retired the full-parse fallback
 * for everything else: an EMPTY ledger bootstraps from the conversation itself
 * (assembleBootstrapView), a NON-empty ledger assembles against it, and every
 * failure throws loudly.
 *
 * It deliberately does NOT bail on a re-prepare or an internal-fallback turn
 * (#8994 rule 0): those used to fall through to the caller's full parse of the
 * re-decoded body, which for a truncated [anchor+delta] body silently drops
 * every message before the anchor. Instead the assemble re-runs against the
 * CURRENT ledger: the anchor is re-validated, a stale anchor throws
 * IncrementalResendError (loud). A DISCARDED body (#8991) has no full text to
 * re-parse, so it re-assembles from the current ledger + retained tail window
 * too. With no store (st === null) a discarded body throws DiscardedBodyError and
 * a normal-lane body throws IncrementalResendError — never a silent full parse.
 * Once ENGAGED, a failure to assemble throws — no silent fallback.
 */
export function tryAssembleIncrView(opts: {
    readonly incrHit: IncrProbeHit | undefined;
    readonly isReprepare: boolean;
    readonly internalFallback: boolean;
    readonly st: EgressOpLogStore | null;
    readonly sessionId: string;
    readonly log: (level: string, msg: string) => void;
    // #9076: the last anchor rid the server issued (see readLastAnchorRid).
    readonly lastAnchorRid?: number;
}): IncrAssembledView | undefined {
    const { incrHit, internalFallback, st, sessionId, log, lastAnchorRid } = opts;
    if (incrHit === undefined) return undefined;
    if (st === null) {
        // #8991: a discarded body has no full text to re-parse, and with no store
        // there is no ledger to re-assemble from either — the lanes' documented
        // "no store -> full re-decode" branch is IMPOSSIBLE here. Fail loud (hard
        // 400 via the dispatch funnel) instead of an opaque fullText error later.
        if (incrHit.body.discardedBody === true) {
            throw new DiscardedBodyError("incremental body prefix discarded, but no egress store is available to re-assemble from");
        }
        // #8991: an internalFallback lane carries a payload that is NOT the
        // session's echoed conversation (zcode memory / degraded /
        // compression-proxy), so the caller's full parse is correct for it —
        // keep its skip. A normal-lane body, by contrast, may be client-truncated
        // [anchor+delta]: #8994 rule 0 forbids silently full-parsing it (the model
        // would lose every message before the anchor). A store-down normal-lane
        // turn cannot be booked anyway, so fail loud where a silent drop is not.
        if (internalFallback) return undefined;
        throw new IncrementalResendError("incremental resend: egress op-log store unavailable — cannot rebuild the prefix (no silent full-parse fallback)");
    }
    // #8991: an internalFallback lane's payload is NOT the session conversation —
    // assembling it from the session ledger would be wrong, so its full-parse skip
    // is preserved (when the body is not discarded; a discarded body re-assembles).
    if (internalFallback && incrHit.body.discardedBody !== true) return undefined;
    // #9214: a Claude Code threads CONTINUE carries no <bili-anchor>. Its tail is
    // the client's delta and its seed is the ENTIRE ledger, so it bypasses the
    // anchor / staleness / empty-ledger guards entirely and assembles directly.
    // An empty ledger is rejected by the M2 guard below; a corrupt one throws in
    // assembleThreadsView (rule 0 — never a silent empty seed).
    if (incrHit.threads !== undefined) {
        // #9214 (M2): a continue against an empty ledger means bili lost the
        // thread history (egress/reset, plane enabled mid-session, corrupt
        // ledger). Fail loud instead of a delta-only CREATE that would truncate
        // the upstream thread. Eg-mode only — the inbound detection is
        // plane-gated, so this never runs in passthrough mode.
        if (st.egressStateView(sessionId).length === 0) {
            throw new EgressStateCorruptError(sessionId, "threads continue against an empty ledger — the thread history bili should hold is gone; refusing a delta-only create that would truncate the upstream thread (was egress/reset called, or the egress plane enabled mid-session?)");
        }
        return assembleThreadsView({ hit: incrHit, st, sessionId, log });
    }
    // #9633: an EMPTY ledger bootstraps — the whole conversation IS the
    // incremental tail, booked as the session's first turn. This replaces the
    // retired full-parse first-booking ruling for EVERY hit shape: a cold
    // start, a forked child inheriting the parent's history (and its anchors)
    // on its FIRST turn (#9006 W1), a post-reset ledger carrying an issued
    // anchor (#9496 F1), and an anchor-lost body with no issued anchor
    // (#9496). A DISCARDED body against an empty ledger has no bytes to
    // bootstrap from — assembleBootstrapView fails it loudly (400,
    // non-retryable), exactly as the caller's fullText() did before.
    // A view-read failure is NOT treated as empty: the assembler re-reads and
    // throws loudly (rule 0 — never guess the ledger state).
    let ledgerEmpty: boolean | undefined;
    try {
        ledgerEmpty = st.egressStateView(sessionId).length === 0;
    } catch (err) {
        // #9130 ruling: the full-table-load assertion is a hard fault — propagate, never degrade.
        if (err instanceof EgressFullTableLoadError) throw err;
        ledgerEmpty = undefined;
    }
    if (ledgerEmpty === true) {
        return assembleBootstrapView({ hit: incrHit, st, sessionId, log });
    }
    if (incrHit.bootstrap === true) {
        if (ledgerEmpty === false) {
            // #9633: a bootstrap hit (no anchor, no model reply to fork on)
            // against a ledger we KNOW is non-empty — the client re-sent a
            // full history the ledger already holds differently (or the body
            // is a whole-resend from a diverged peer). The retired full parse
            // would silently re-book it; rule 0: fail loud.
            //
            // #9604 owner ruling (2026-12-28): recognizing such an echo by CONTENT
            // is unreliable and violates #8953 (identity-only absorption, no content
            // guessing) — so we ERROR here rather than guess. The real fix is a
            // client identity channel (rid/anchor on the re-send) making recognition
            // 100% certain; until then a no-identity re-send against a non-empty
            // ledger throws (pinned in tests/egress-incremental.test.ts, #9604).
            throw new IncrementalResendError("incremental resend: bootstrap hit (no anchor, no model reply) against a NON-EMPTY egress ledger — the full-history path is retired (#9633); refusing to re-book a diverged conversation");
        }
        // Ledger unreadable: assembleBootstrapView re-reads and throws loudly.
        return assembleBootstrapView({ hit: incrHit, st, sessionId, log });
    }
    // #9496/#8994 rule 0: an anchored or anchor-lost body against a NON-empty
    // (or unreadable) ledger assembles against the CURRENT ledger — the anchor
    // is re-validated (an anchored hit must still name the last anchor the
    // server ISSUED — egress:lastAnchorRid; pre-fix sessions fall back to the
    // ledger's last res rid; an anchor-lost hit cuts at its fork stamp, with
    // the F3 fallback when that row is dead); every failure throws loudly
    // (IncrementalResendError), NEVER a silent full parse.
    return assembleIncrementalView({ hit: incrHit, st, sessionId, log, lastAnchorRid });
}
