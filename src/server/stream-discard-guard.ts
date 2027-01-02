// #10119 N1 — recoverability gate for the egress incremental prefix discard.
//
// streamReadBody's DiscardController drops the pre-anchor prefix on the
// assumption the prefix can be rebuilt from the egress op log: the incremental
// view seeds from the ledger and parses only the anchor element + tail
// (#8991 bounded memory). That assumption fails for ONE shape the wire itself
// cannot distinguish mid-stream — an ANCHORED body whose session ledger is
// EMPTY. There #9633's bootstrap path (assembleBootstrapView) must re-book the
// WHOLE conversation, so the discarded prefix turns the request into a loud
// `egress_discarded_body` 400. Real arrivals: a forked child inheriting the
// parent's history + anchors on its FIRST turn (#9006 W1), a conversation
// replayed after an operator reset / storage loss (#9496 F1), a cold start.
//
// The only sound discriminator is the server-side ledger state of the request's
// own session key. handle.ts resolves that key AFTER the body read (body
// fields + persona/lane transforms); mid-stream we can prove it ONLY from
// request HEADERS. That is sound rather than merely convenient: a header id is
// complete before the read and wins the identity ladder outright, while a body
// field can only ever UPGRADE a content fingerprint (preferPromptCacheKey /
// preferKiro / preferZed replace `source === "content-fingerprint"` only) —
// which this gate rejects, so nothing undecoded can flip a rejected identity
// into an accepted one. Every transform that CHANGES the key is reproduced here
// from its own input; when that input is not yet decoded mid-stream the key is
// unprovable and the verdict is VETO (retain the bytes).
//
// The gate never makes a request lenient: a veto skips one slide (the bytes
// stay resident — #8991 degrades to full retention for that request only), and
// the #9633 hard fail, the fail-closed probe and the bounded-memory path for
// booked sessions are untouched. A key that holds ledger rows with an anchor the
// ledger does not know still fails exactly as before (the diverged-conversation
// refusal), because `hasLedgerRows` gates only `ledgerEmpty !== true`.

import type { WireProtocol } from "../util.js";
import {
    claudeAnthropicPersonaOrderApplies,
    claudeSubagentAgentId,
    claudeSubagentLaneTokenOf,
    clientConversationHeader,
    codexTurnIdentity,
    qoderSideTaskConversation,
    zcodeMemoryConversation,
} from "../session-id.js";
import type { DiscardSnapshot } from "./body-stream.js";

export interface DiscardGuardInput {
    protocol: WireProtocol;
    headers: Record<string, string | string[] | undefined>;
    /** opts.sessionHeader — the lower-priority conversation header name. */
    sessionHeader: string;
    /** opts.subagentSplit (false disables the claude `|sub:` split). */
    subagentSplit: boolean | undefined;
    snapshot: DiscardSnapshot;
    /** True when the session already holds egress flow rows. */
    hasLedgerRows(sessionId: string): boolean;
}

/** True only when EVERY key this request could resolve to is already booked —
 *  i.e. the incremental ledger holds the prefix the discard drops. */
export function discardAllowed(input: DiscardGuardInput): boolean {
    const keys = sessionKeys(input);
    if (keys === null || keys.length === 0) return false;
    return keys.every((key) => input.hasLedgerRows(key));
}

/** Candidate session keys, or null when mid-stream evidence cannot prove them. */
function sessionKeys(input: DiscardGuardInput): string[] | null {
    const { protocol, headers } = input;
    const raw = protocol === "responses"
        ? (codexTurnIdentity(headers)?.value ?? conversationHeader(input))
        : conversationHeader(input);
    if (raw === undefined) return null;
    const id = raw.trim();
    if (id === "") return null;
    const zcode = zcodeMemoryConversation(id, headers);
    if (zcode !== undefined) return [zcode];
    if (protocol === "responses") return responsesKeys(input, id);
    if (protocol === "anthropic") return anthropicKeys(input, id);
    return [id];
}

/** The header-provided conversation id (client headers first, then the
 *  configured session header) — a body-sourced identity is never provable here. */
function conversationHeader(input: DiscardGuardInput): string | undefined {
    const client = clientConversationHeader(input.headers);
    if (client !== undefined) return client;
    return headerText(input.headers, input.sessionHeader);
}

/** Qoder keys side tasks / subagents off `metadata.business_type` /
 *  `metadata.sub_task` (src/session-id.ts) for EVERY Responses-wire request —
 *  no header is required, so the body's metadata field itself decides the key.
 *  While that field is undecoded mid-stream the lane is unknowable => veto
 *  (retain bytes) — EXCEPT a body carrying the codex turn-metadata pair:
 *  verified Codex Responses bodies carry only `client_metadata`, never the
 *  top-level `metadata` marker the qoder lanes key on (samples:
 *  tests/codex-responses-ws.test.ts:87 and peers), so the raw turn id stands.
 *  That covers BOTH the subagent turn (codexTurnIdentity) and the root turn
 *  (thread_source === "user", which codexTurnIdentity deliberately returns
 *  undefined for, src/session-id.ts:598-607 — its session-id header still wins
 *  the legacy ladder unchanged). Decoded metadata without a side-task marker
 *  keeps the raw id. `x-request-set-id` (string-valued, as handle.ts reads it)
 *  only disambiguates the `|sub:` lane inside qoderSideTaskConversation. */
function responsesKeys(input: DiscardGuardInput, id: string): string[] | null {
    const metadata = input.snapshot.field("metadata");
    if (metadata === undefined) return codexTurnHeaders(input.headers) ? [id] : null;
    const requestSetId = input.headers["x-request-set-id"];
    const qoder = qoderSideTaskConversation(
        id,
        { metadata: metadata.value },
        typeof requestSetId === "string" ? requestSetId : undefined,
    );
    return [qoder ?? id];
}

/** A validated codex turn-metadata/thread-id header pair — subagent turns via
 *  codexTurnIdentity, root turns (thread_source === "user") by the same pair
 *  check it performs. Anything else is a generic Responses body => veto. */
function codexTurnHeaders(headers: Record<string, string | string[] | undefined>): boolean {
    if (codexTurnIdentity(headers) !== undefined) return true;
    const raw = headers["x-codex-turn-metadata"];
    const threadHeader = headers["thread-id"];
    if (typeof raw !== "string" || typeof threadHeader !== "string") return false;
    try {
        const meta = JSON.parse(raw) as { thread_source?: unknown; thread_id?: unknown } | null;
        return meta !== null && typeof meta === "object"
            && meta.thread_source === "user"
            && typeof meta.thread_id === "string"
            && meta.thread_id.trim() !== ""
            && threadHeader.trim() === meta.thread_id.trim();
    } catch {
        return false;
    }
}

/** Anthropic keys: the #970 claude `|sub:<agent-id>` split, and the #5095 lane
 *  token (#4352 header-less claude subagents). */
function anthropicKeys(input: DiscardGuardInput, id: string): string[] | null {
    if (input.subagentSplit !== false) {
        const agentHeaders = headerText(input.headers, "x-claude-code-agent-id") !== undefined
            || headerText(input.headers, "x-claude-code-parent-agent-id") !== undefined;
        if (agentHeaders) {
            const blocks = systemBlocks(input.snapshot);
            if (blocks === null) return null;
            const agent = claudeSubagentAgentId(input.headers, blocks);
            if (agent !== undefined) return [`${id}|sub:${agent}`];
        }
    }
    if (claudeAnthropicPersonaOrderApplies(input.headers)) {
        const firstUser = firstUserMessage(input.snapshot);
        if (firstUser === undefined) return null;
        // A lane token keys the dispatch onto `<id>|sub:<fp>:t:<token>` while
        // the side-request branch keeps the raw id — `sideRequestLike` is
        // decided from the body further down, so both keys are live candidates.
        if (claudeSubagentLaneTokenOf([firstUser]) !== undefined) return null;
    }
    return [id];
}

/** Normalized system blocks, mirroring handle.ts's systemTextsForSplit: null
 *  when the field is not decoded yet (unknown, not "empty"). */
function systemBlocks(snapshot: DiscardSnapshot): string[] | null {
    const field = snapshot.field("system");
    if (field === undefined) return null;
    if (typeof field.value === "string") return [field.value];
    if (!Array.isArray(field.value)) return [];
    return field.value
        .map((block) => (block !== null && typeof block === "object" && typeof (block as { text?: unknown }).text === "string"
            ? (block as { text: string }).text
            : ""))
        .filter((text) => text.length > 0);
}

/** The conversation's FIRST user message once it is decoded (the lane-token
 *  scan stops there, so a later message can never change the token). */
function firstUserMessage(snapshot: DiscardSnapshot): unknown {
    for (let index = 0; index < snapshot.elementCount; index++) {
        const element = snapshot.element(index);
        if (element === undefined || element.value === null || typeof element.value !== "object") return undefined;
        if ((element.value as { role?: unknown }).role === "user") return element.value;
    }
    return undefined;
}

/** First raw string value of a header name (Node lowercases inbound names). */
function headerText(headers: Record<string, string | string[] | undefined>, name: string): string | undefined {
    const value = headers[name.toLowerCase()];
    if (typeof value === "string") return value;
    if (Array.isArray(value)) return typeof value[0] === "string" ? value[0] : undefined;
    return undefined;
}
