// The plugin-envelope client SDK (discussions/7978; issue #8187 coverage):
// ONE shared implementation of the client half of the egress incremental
// protocol, plugged into every host adapter instead of each lane
// re-implementing the gate / conversation truncation / id-channel handling.
//
// #8994 retired the `x_bili_env` envelope wire (and the pluginEnvelope
// rollout flag). The plugin now sends an ORDINARY body whose conversation the
// client truncates to [anchor + delta] — the same full→incremental shape the
// proxy channel sends — so both channels ride ONE server path (rid de-dup +
// tailKey + deferred booking). The anchor is re-derived from the client's own
// conversation: since #9041 the primary marker is the server's wire anchor
// appended to the END of the last booked reply (findLastAnchorIndex), with
// the legacy `dir="res"` tag element as the fallback for rows that booked
// without an anchor — the LATER of the two wins (pickCutIndex), the exact
// choice the server's probe makes. Idless: no ack, no on-disk boundary. With
// no anchor (a fresh conversation's first request, or the turn right after
// compaction rewrites history) the whole conversation rides as a full body —
// the server full-parses it. The egress plane gate (egressPlaneGateOn) is the
// ONLY gate; egress off → the legacy full body goes out unchanged.
//
// What this file owns (single source of truth, per-attach-instance state):
//   - the gate mirror — egressPlaneGateOn() is the exact server-side gate;
//     the client shapes only when the server would act on the incremental
//     body (a 2026-11-30 field incident, #7884 follow-up, shaped a truncated
//     body into a gate-off legacy path and died upstream — so the client must
//     not shape unless the server would act).
//   - the conversation truncation — cut at the last anchor element (the
//     #9041 wire anchor, or the `dir="res"` tag when no anchor is present),
//     preserving the leading system/developer run for openai/responses
//     (leadingSystemRunLen); anthropic/google carry the system in a top-level
//     field the truncated body leaves untouched.
//   - dropping the legacy id channels — the truncated [anchor+delta] body is
//     not a full resend, so biliMsgIds / biliLedgerSeqs are dropped (idless;
//     owner ruling: id channels are OFF in egress mode).
//
// A missing/empty conversation or an undetectable wire bails to undefined →
// the original body goes out unchanged. The SDK never guesses a truncation
// point (rule 0: no fallback, no partial send, no compat shim).
//
// Bail observability is host-owned: the SDK records every
// should-have-shaped bail in `lastBail` (steady-state bails — no sid /
// gate off — are silent by design, the same rule the pi lane has enforced
// since #8098 T1 finding 5: a silent bail cost a live pi a whole workday
// on the legacy lane with zero signal).

import { detectWireFormat, type WireFormat } from "acp-kernel/wire";
import { egressPlaneGateOn } from "../knobs.js";
import { EnvelopeClientState, pickCutIndex, type EnvEntry } from "./envelope-client.js";

export type EnvelopeEntry = EnvEntry;

/** The vendor CONVERSATION key per wire — the field attach() truncates to
 *  [anchor + delta] (everything before the anchor stays in the server ledger). */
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
    /** Fault observability for the response of `sid` — only call it for a
     *  response that actually carried a turn this client sent (markSent). The
     *  underlying EnvelopeClientState no longer records an ack (#8994); it only
     *  surfaces the last fault (status + x-bili-env-fault) in `lastError` and
     *  clears it on a healthy 200. A Headers instance or a plain header record
     *  both work. */
    noteResponse(
        sid: string,
        status: number,
        headers: Record<string, unknown> | Headers | null | undefined,
    ): void;
    /** The last should-have-stamped bail ("" until one happens) — host
     *  observability, e.g. once-per-reason console.error. */
    readonly lastBail: string;
    /** The underlying fault-observability seam — markSent / noteResponse /
     *  lastError (tests / introspection). */
    readonly client: EnvelopeClientState;
}

/** NO client-side persistence (#8994 idless). The anchor lives IN the
 *  conversation (the #9041 wire anchor, or its `dir="res"` acp tag), so the
 *  client re-derives the cut point from the conversation it already holds —
 *  no ack, no on-disk boundary, no cmd "base" handshake. A per-turn-restarting
 *  process needs no persisted state:
 *  every turn re-cuts from the current conversation. `createEnvelopeAttach()`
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
            // Anchor (#9041): the LATER of the two in-conversation markers —
            // the wire anchor at the end of the last booked reply, or the
            // legacy dir="res" acp tag (a reply that booked without an anchor
            // — an interrupted immediate-path row — can carry its res tag
            // later than the last anchor). Ties go to the anchor; the server
            // re-picks the same way (probeFromScan), so the two selectors
            // never disagree. (When the server's probe then rejects the cut —
            // its uniqueness / role gates — there is no fork point at all: a
            // legacy full parse of whatever shipped, like res-tag rejections.)
            // It lives IN the
            // conversation, so a restarted client re-derives it from the
            // conversation it already holds — no ack, no on-disk boundary
            // state (idless, #8994).
            const cut = pickCutIndex(conv, wire);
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
