// The plugin-envelope client SDK (discussions/7978; issue #8187 coverage):
// ONE shared implementation of the client half of the `x_bili_env` protocol,
// plugged into every host adapter instead of each lane re-implementing the
// gate / minimal body / system extraction / ack state machine (owner ruling
// 2026-12-03: "ev 作为 sdk 一样接入每个客户端, 而不是各自实现").
//
// 4-LANE (owner ruling 2026-12-04): the envelope is the ONLY id protocol —
// it rides all four host wires (openai, anthropic, google, responses). The
// v1 "OpenAI lane only" gate is gone: the server speaks the envelope on
// every lane, and a 400 on a present field on any lane is now the
// loud-retry path, never a "never send it here" reason.
//
// What this file owns (single source of truth, per-attach-instance state):
//   - the rollout gate mirror — the EXACT server-side envelopeGateOn
//     (src/server/envelope.ts: egress plane on AND the pluginEnvelope
//     rollout feature, same config file + same machine-derived install id
//     on both sides). The 2026-11-30 field incident (#7884 follow-up): a
//     client that stamps while the server gate is off ships the
//     message-less minimal body into the legacy path and dies upstream
//     (502 "acp-proxy failure") — so the client must not stamp unless the
//     server would ACT on the field;
//   - the MINIMAL BODY (owner ruling 2026-11-30 — an envelope session ships
//     ONLY the scalars + the model's capability surface + x_bili_system +
//     x_bili_env, never the vendor conversation array);
//   - the system extraction (pure text only — an exotic system keeps the
//     full body), per wire (openai/responses: the leading system/developer
//     run; anthropic: `system`; google: `systemInstruction`);
//   - the ack state machine (envelope-client.ts EnvelopeClientState —
//     create/append shaping, loud-fault retry, reanchor-recover).
//
// What stays host-specific (the ONE input each adapter supplies): the
// entries — the outbound body's wire ELEMENTS as {id, msg}, proven 1:1 by
// the host's own id seam (pi/omp: the proof walker over the live branch;
// dsh: the same walker over the dispatch scope's messages). A mispair, a
// role the wire cannot carry, or an unknown shape bails to undefined → the
// original body goes out unchanged. The SDK never guesses a pairing.
//
// Bail observability is host-owned: the SDK records every
// should-have-stamped bail in `lastBail` (steady-state bails — no sid /
// gate off — are silent by design, the same rule the pi lane has enforced
// since #8098 T1 finding 5: a silent bail cost a live pi a whole workday
// on the legacy lane with zero signal).

import { detectWireFormat, type WireFormat } from "acp-kernel/wire";
import { egressPlaneGateOn } from "../knobs.js";
import { EnvelopeClientState, findLastResTagIndex, type EnvEntry } from "./envelope-client.js";

export type EnvelopeEntry = EnvEntry;

/** The vendor CONVERSATION key per wire — the minimal body drops it (the
 *  envelope + the server ledger own the conversation). */
const VENDOR_CONVERSATION_KEY: Record<WireFormat, string> = {
    openai: "messages",
    anthropic: "messages",
    google: "contents",
    responses: "input",
};

/** The length of the leading system/developer run in `conv` — the elements
 *  openai/responses keep INSIDE the conversation array as the system carrier
 *  (0 for anthropic/google, whose system is a top-level field the truncated
 *  body leaves untouched). Mirrors the run zipWireEntries skips, so the
 *  incremental body preserves the system exactly where the full body had it. */
function leadingSystemRunLen(conv: readonly unknown[], wire: WireFormat): number {
    if (wire !== "openai" && wire !== "responses") return 0;
    let lead = 0;
    while (lead < conv.length) {
        const m = conv[lead];
        const role = m !== null && typeof m === "object" && !Array.isArray(m)
            ? (m as Record<string, unknown>)["role"]
            : undefined;
        if (role !== "system" && role !== "developer") break;
        lead += 1;
    }
    return lead;
}

/** Vendor keys a minimal envelope body KEEPS per wire (upstream-call
 *  scalars + the model's capability surface). Everything else — the
 *  vendor conversation array, the vendor system carrier — is dropped.
 *  tools / tool_choice / parallel_tool_calls ARE host state, not
 *  conversation (v5 ruling 2026-11-30 — an agentic turn is dead without
 *  the tool schemas, same justification as x_bili_system). */
const MINIMAL_BODY_KEYS_BY_WIRE: Record<WireFormat, readonly string[]> = {
    openai: [
        "model",
        "stream",
        "stream_options",
        "temperature",
        "top_p",
        "max_tokens",
        "max_completion_tokens",
        "stop",
        "presence_penalty",
        "frequency_penalty",
        "seed",
        "n",
        "user",
        "logit_bias",
        "response_format",
        "tools",
        "tool_choice",
        "parallel_tool_calls",
    ],
    anthropic: [
        "model",
        "max_tokens",
        "top_k",
        "top_p",
        "stop_sequences",
        "temperature",
        "stream",
        "metadata",
        "tools",
        "tool_choice",
        "thinking",
        "service_tier",
    ],
    google: [
        "tools",
        "toolConfig",
        "generationConfig",
        "safetySettings",
        "cachedContent",
    ],
    responses: [
        "model",
        "stream",
        "temperature",
        "top_p",
        "top_logprobs",
        "max_output_tokens",
        "text",
        "tools",
        "tool_choice",
        "parallel_tool_calls",
        "reasoning",
        "metadata",
        "previous_response_id",
        "prompt_cache_key",
        "session_id",
        "user",
        "truncation",
        "store",
        "include",
        "safety_identifier",
    ],
};

/** Back-compat export (the openai key list — the v1 shape). */
export const MINIMAL_BODY_KEYS = MINIMAL_BODY_KEYS_BY_WIRE.openai;

/** The leading system/developer block as plain text (string content, or a
 *  pure-text parts array). undefined = no system block. "" = an exotic
 *  system (tool-bearing etc.) the minimal body can't carry — the caller
 *  then keeps the full body. OPENAI/WIRESHAPED (openai + responses — the
 *  same item shape with a `type` field on the items). */
function extractLeadingSystemRun(items: unknown): string | undefined {
    if (!Array.isArray(items)) return undefined;
    for (const m of items as Record<string, unknown>[]) {
        if (m === null || typeof m !== "object" || Array.isArray(m)) continue;
        if ((m as Record<string, unknown>)["type"] === "system") continue; // responses item form
        const role = m["role"];
        if (role !== "system" && role !== "developer") break; // leading block only
        const c = m["content"];
        if (typeof c === "string") return c;
        if (Array.isArray(c) && c.length > 0 && c.every((p) => p !== null && typeof p === "object" && !Array.isArray(p) && (p as Record<string, unknown>)["type"] === "text" && typeof (p as Record<string, unknown>)["text"] === "string")) {
            return (c as Record<string, unknown>[]).map((p) => p["text"] as string).join("");
        }
        return "";
    }
    return undefined;
}

/** Back-compat: the openai-shape leading run. */
export function extractSystemContent(payload: Record<string, unknown>): string | undefined {
    return extractLeadingSystemRun(payload["messages"]);
}

/** The wire's system text as plain text — undefined = no system; "" = an
 *  exotic system the minimal body can't carry (the caller keeps the full
 *  body). Per wire: openai/responses = the leading system/developer run
 *  (responses: the `instructions` string when the input carries no
 *  leading run — the wire's native system carrier); anthropic = `system`
 *  (string or pure-text blocks); google = `systemInstruction.parts` text. */
function extractSystemContentForWire(payload: Record<string, unknown>, wire: WireFormat): string | undefined {
    if (wire === "openai") return extractLeadingSystemRun(payload["messages"]);
    if (wire === "responses") {
        // `instructions` is the wire's NATIVE system carrier — it wins (the
        // host id seam never covers it). A leading system/developer run in
        // the input rides the ENTRIES (positioned cores), not x_bili_system
        // — using it here would double-carry (entries AND the system field)
        // or drop the real instructions. The run fallback below only serves
        // an exotic role-based run with no instructions at all; a canonical
        // `{type:"system"}` item is NOT picked up (extractLeadingSystemRun
        // skips the typed item form) — the host normalizes that shape into
        // `instructions`, and a system item left in the entries is refused
        // by the role table (the server would 400 it).
        const ins = payload["instructions"];
        if (typeof ins === "string") return ins.length > 0 ? ins : undefined;
        return extractLeadingSystemRun(payload["input"]);
    }
    if (wire === "anthropic") {
        const sys = payload["system"];
        if (typeof sys === "string") return sys.length > 0 ? sys : undefined;
        if (Array.isArray(sys) && sys.length > 0 && sys.every((b) => b !== null && typeof b === "object" && (b as Record<string, unknown>)["type"] === "text" && typeof (b as Record<string, unknown>)["text"] === "string")) {
            return (sys as Record<string, unknown>[]).map((b) => b["text"] as string).join("\n\n");
        }
        return sys === undefined ? undefined : "";
    }
    // google
    const parts = (payload["systemInstruction"] as Record<string, unknown> | undefined)?.["parts"];
    if (!Array.isArray(parts) || parts.length === 0) return undefined;
    if (parts.every((p) => p !== null && typeof p === "object" && typeof (p as Record<string, unknown>)["text"] === "string")) {
        return parts.map((p) => (p as Record<string, unknown>)["text"] as string).join("");
    }
    return ""; // exotic part (code execution etc.) — keep the full body
}

/** The OUTBOUND body's wire elements as {id, msg}, 1:1 with the vendor
 *  conversation array (minus the leading system/developer run where the
 *  wire keeps system INSIDE the array — openai AND responses both do:
 *  opencode2 puts its system prompt at `input[0]` as a developer message,
 *  and the server rejects system/developer in entries — envelope.ts
 *  assertLaneWireEntry — so the leading run is skipped here for both; it
 *  rides x_bili_system / the server's own systemParts hoist, never the
 *  entries). The ids are CORE-aligned — the kernel hoists the leading
 *  system run out of the id space, so it never appears in a host id list.
 *  Length mismatch = undefined: degrade over mis-pair, never zip a shifted
 *  array. */
export function zipWireEntries(
    messages: unknown,
    ids: readonly string[] | undefined,
    wire: WireFormat = "openai",
): EnvelopeEntry[] | undefined {
    if (ids === undefined || !Array.isArray(messages)) return undefined;
    let lead = 0;
    if (wire === "openai" || wire === "responses") {
        while (lead < (messages as unknown[]).length) {
            const m = (messages as unknown[])[lead];
            const role = m !== null && typeof m === "object" && !Array.isArray(m)
                ? (m as Record<string, unknown>)["role"]
                : undefined;
            if (role !== "system" && role !== "developer") break;
            lead += 1;
        }
    }
    const wire_ = (messages as Record<string, unknown>[]).slice(lead);
    if (wire_.length === 0 || ids.length !== wire_.length) return undefined;
    // JUST SEND: no role proof — the entries pair positionally with the wire
    // and go out verbatim; whether the wire can carry a role is the SERVER's
    // call (owner principle 2026-12-11: the client never guesses, never
    // proves, never falls back).
    // §14 (docs/egress-plane.md:232): an EMPTY id rides the envelope as "" — the
    // server records it under its dispatched rid (row.msgid === ""), so a message
    // the host never gave an id to (opencode V2 tool-result) no longer bails the
    // whole turn. JUST SEND: the client never mints, rehashes, or falls back.
    return wire_.map((msg, i) => ({ id: ids[i] as string, msg }));
}

/** The wire-agnostic zip every host's `entriesOf` closure boils down to:
 *  detect the wire, pick the conversation key (openai/anthropic `messages`,
 *  google `contents`, responses `input`), zip the wire ELEMENTS against the
 *  host's proven id list. Any step failing (undetectable wire, no ids,
 *  length/role mismatch) = undefined = whole-turn bail (the original body
 *  goes out unchanged). Hosts that need a custom proof walker keep their own
 *  ids source and call this with the result; hosts with a count-aligned id
 *  seam (e.g. opencode V2's `opencodeV2MsgIdList`) pass it straight in. */
export function envelopeWireEntries(
    payload: Record<string, unknown>,
    ids: readonly string[] | undefined,
): EnvelopeEntry[] | undefined {
    if (ids === undefined) return undefined;
    const wire = detectWireFormat(payload);
    if (wire === undefined) return undefined;
    const convKey = wire === "google" ? "contents" : wire === "responses" ? "input" : "messages";
    return zipWireEntries(payload[convKey], ids, wire);
}

export interface EnvelopeAttach {
    /** The OUTBOUND body for one turn, or undefined = legacy path (the
     *  original body goes out unchanged). The gate checks run first and
     *  are SILENT (steady-state — a gate-off install must not log per
     *  turn); `entriesOf` is only evaluated once both pass, so a host's
     *  proof walker never runs for a turn that cannot stamp. */
    attach(
        payload: Record<string, unknown>,
        sid: string | undefined,
        entriesOf: () => EnvelopeEntry[] | undefined,
    ): Record<string, unknown> | undefined;
    /** Record (or reset) the ack from the response of `sid` — only call it
     *  for a response that actually carried an envelope turn. Since #8821 the
     *  server ALSO stamps x-bili-ack on proxy (non-plugin) turns (their full
     *  resend is split server-side into the same create+append record shape),
     *  but those carry no envelope this client attached, so noteResponse stays
     *  envelope-turn-only and a stray proxy ack is inert here. A Headers
     *  instance or a plain header record both work. */
    noteResponse(
        sid: string,
        status: number,
        headers: Record<string, unknown> | Headers | null | undefined,
    ): void;
    /** The last should-have-stamped bail ("" until one happens) — host
     *  observability, e.g. once-per-reason console.error. */
    readonly lastBail: string;
    /** The underlying ack state machine (tests / introspection). */
    readonly client: EnvelopeClientState;
}

/** NO client-side persistence (#8753 ⑤). The base lives on the SERVER
 *  (sessions.egress_base_rid) and a client with no in-memory ack sends its whole
 *  branch as cmd "base" — the server resolves the continuation in that same
 *  request (create on an empty ledger, append of the remainder past the recorded
 *  prefix otherwise). Every host uses this one handshake; a per-turn-restarting
 *  process needs no on-disk boundary (the 2026-12-15 create fence that once made
 *  persistence mandatory is lifted by the handshake). `createEnvelopeAttach()`
 *  takes nothing and the SDK keeps no boundary state of its own. */
export function createEnvelopeAttach(): EnvelopeAttach {
    const client = new EnvelopeClientState();
    let lastBail = "";
    return {
        get lastBail() { return lastBail; },
        client,
        attach(payload, sid, _entriesOf) {
            // Per-call truth: a non-empty lastBail means THIS call bailed.
            // The gate-off / no-sid returns below leave it empty, so a caller
            // can use `lastBail !== ""` to tell "should have shaped" bails
            // (log once per (session, reason)) from steady-state ones (silent).
            lastBail = "";
            // Egress-plane gate — the ONLY gate (#8994). The envelope
            // (x_bili_env) and the pluginEnvelope rollout flag are retired:
            // the plugin now sends an ORDINARY body whose conversation is
            // truncated client-side to [anchor + delta] — the same
            // full→incremental shape the proxy channel sends — so both
            // channels ride ONE server path (rid de-dup + tailKey + deferred
            // booking). Egress off = the legacy full body goes out unchanged
            // (silent: steady-state for gate-off installs).
            if (!egressPlaneGateOn()) return undefined;
            // No session identity: silent full body (the server full-parses
            // it; there is no session to anchor-track). Steady-state, not a
            // fault.
            if (sid === undefined || sid.length === 0) return undefined;
            const wire = detectWireFormat(payload);
            if (wire === undefined) {
                lastBail = "wire format undetectable — cannot shape the incremental body";
                return undefined;
            }
            // Past the gates — from here on a miss is a SHOULD-HAVE-SHAPED
            // bail and is recorded.
            const convKey = VENDOR_CONVERSATION_KEY[wire];
            const conv = payload[convKey];
            if (!Array.isArray(conv) || conv.length === 0) {
                lastBail = `no usable conversation array on wire ${wire} (key "${convKey}")`;
                return undefined;
            }
            // Anchor = the last element carrying the server's reply tag
            // (dir="res"). It lives IN the conversation (its acp tag), so a
            // restarted client re-derives it from the conversation it already
            // holds — no ack, no on-disk boundary state (idless, #8994).
            const cut = findLastResTagIndex(conv);
            let newConv: unknown[];
            if (cut === -1) {
                // No anchor (first turn, or compaction rewrote history): ship
                // the FULL conversation — the server full-parses it (a create).
                // Never guess a truncation point (rule 0: no fallback, no
                // partial send, no compat shim).
                newConv = conv;
            } else {
                // [anchor + delta]. openai/responses keep the system INSIDE the
                // conversation array as a leading system/developer run — that
                // run is preserved. anthropic/google carry the system in a
                // top-level field (system / instructions / systemInstruction),
                // which `{ ...payload }` keeps untouched. Everything BEFORE the
                // anchor stays in the server's ledger (the seed); only
                // [anchor + delta] crosses the wire.
                const lead = leadingSystemRunLen(conv, wire);
                newConv = [...conv.slice(0, lead), ...conv.slice(cut)];
            }
            client.markSent(sid);
            // #8994 idless flow: drop the client msgid channels. The
            // truncated [anchor+delta] body is NOT a full resend, so the
            // biliMsgIds / biliLedgerSeqs envelope that stampMsgIdEnvelope
            // stamped on the FULL conversation upstream would be stale —
            // N ids against a truncated M-element conversation — and the
            // server's stage0 pin degrades on the mismatch. The new flow
            // anchors on res-tags (rid de-dup), never on client msgids, so
            // both id channels are dropped here (owner ruling: id channels
            // are OFF in egress mode).
            const { biliMsgIds: _dropMsgIds, biliLedgerSeqs: _dropSeqs, ...rest } = payload;
            return { ...rest, [convKey]: newConv };
        },
        noteResponse(sid, status, headers) {
            if (sid === undefined || sid.length === 0) return;
            let rec: Record<string, unknown> | undefined;
            if (headers !== null && headers !== undefined) {
                if (headers instanceof Headers) {
                    rec = {};
                    headers.forEach((v, k) => { rec![k] = v; });
                } else if (typeof headers === "object") {
                    rec = headers;
                }
            }
            client.noteResponse(sid, status, rec);
        },
    };
}
