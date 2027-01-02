/**
 * Egress view primitives (#9609 extraction — owner ruling: 记录函数只负责记录,
 * I/U/D 的推导一律不在记录模块): the shared helpers BOTH the planner
 * (src/server/egress-turn-planner.ts) and the record module
 * (src/storage/egress-record.ts — its fold path and orphan recording) need:
 * the view-row builder, the declared-rid/direction readers, the leading-tag
 * regex and the content-equality comparators. Pure functions over bytes —
 * nothing here decides I/U/D; that is the planner's job.
 */

import { EGRESS_H_ROOT_RE, EGRESS_R_ROOT_RE, EGRESS_SYSTEM_MSGID, EGRESS_TOOLS_MSGID, type EgressViewRow } from "./egress-state.js";
import { FLOW_PLACEHOLDER_RE } from "acp-kernel/wire";
import { elementOfCore } from "../msgid-pin.js";
import { refToIndex } from "../../kernel/src/refs.js";
import { isCompressToolName } from "../../kernel/src/protected.js";
import type { EgressSourceMsg } from "./egress-record.js";

/** #8774: the leading acp citation tag a message's text may carry — the
 *  rid tag stampEgressOpCitations mints from the row's server-issued rid at
 *  record time (#8759, #8856), or a kernel-assigned ref (refs.ts). Written
 *  with \x3c/\x3e escapes per the repo rule (XML tags never appear literally
 *  in source). */
export const LEADING_ACP_TAG_RE = /^\x3cacp\b[^>]*>([^\x3c]*)\x3c\/acp\x3e/;

/** #8774: the rid a message's text DECLARES in its own leading acp tag —
 *  undefined when untagged or the tag carries no parseable ref. The declared
 *  rid is the row's identity claim: diffEgressView's rid-first pass binds it
 *  to the live prev row with that rid BEFORE any content comparison —
 *  identity first, change detection second. The tag is the CLIENT-VISIBLE
 *  half of the rid contract (kernel/src/refs.ts: "assigned once and never
 *  re-minted — byte churn cannot renumber citations"). */
export function egressDeclaredRid(text: string): number | undefined {
    const m = LEADING_ACP_TAG_RE.exec(text);
    if (m === null) return undefined;
    const rid = refToIndex(m[1]);
    return typeof rid === "number" && Number.isInteger(rid) && rid >= 1 ? rid : undefined;
}

/** Owner directive 2026-12-19: the leading acp tag carries the row's direction
 *  (`dir="res"` on server-captured response rows; absent / `dir="req"` on
 *  request rows). An echoed line that still carries its `dir="res"` tag is a
 *  response row coming back — the server reads the direction off the tag so
 *  the echo binds the res row instead of re-entering as a request row. */
function egressDeclaredDirection(text: string): "req" | "res" | undefined {
    const m = LEADING_ACP_TAG_RE.exec(text);
    if (m === null) return undefined;
    return /\bdir="res"/.test(m[0]) ? "res" : /\bdir="req"/.test(m[0]) ? "req" : undefined;
}

/** Protocol-specific raw-wire sidecars carried on a core message. They hold
 * the ORIGINAL wire part verbatim and the wire codec re-attaches them on
 * EVERY parse of an echoed request — a per-request transport carrier, never
 * lane-neutral content. Stripped from the recorded egress bytes in
 * buildEgressViewRows (like ledgerSeq/orphan/direction/cacheControl/wireIndex)
 * so an echoed message never rewrites its row's bytes. Single authoritative
 * list — keep in sync with the kernel CoreMessage sidecar fields. */
const EGRESS_WIRE_SIDECAR_KEYS = [
    "rawOpenaiContent",
    "rawOpenaiContentParts",
    "rawAnthropicBlock",
    "rawAnthropicMessage",
    "rawOpenaiMessage",
    "rawResponsesItem",
    "rawGoogleParts",
] as const;

/** The canonical MCP-dialect compress tool name (#2578/#2970). The record path
 *  holds no host config, so the dialect is matched by name exactly as the
 *  invariant judge does (invariant-judge.ts); the bare name is matched by the
 *  kernel's isCompressToolName. */
const MCP_COMPRESS_TOOL_NAME = "mcp__bili__compress";

/** Mark an IDLESS compress tool-CALL row's msgid with the reserved
 *  `acp_summary_` namespace so a reader of the ledger can spot at a glance
 *  which row carries a fold's summary (the call's args.content). On the plugin
 *  channel (#9740) no acp_summary carrier row is booked — the summary rides
 *  the compress call itself — so without this marker those rows are
 *  indistinguishable from any other idless tool row (msgid '').
 *
 *  Safety: only idless rows are marked (a host msgid is the client identity
 *  and is never clobbered); the marker is birth metadata only — identity stays
 *  the rid (#9013), the row keeps its natural type/role — never the carrier
 *  type "acp_summary" (so syncCarrierRidsFromLedger never binds a block
 *  carrier to it), it never equals a block carrier id
 *  `acp_summary_<blockId>` (so envelope anchor resolution cannot mis-hit it),
 *  and egressHasHostMsgid excludes the `acp_summary_*` glob (so it cannot arm
 *  the sticky host-id gate on an idless session). Returns undefined for any
 *  non-compress-call row. */
function compressCallMarker(m: EgressSourceMsg): string | undefined {
    const core = m as { contentType?: unknown; toolName?: string; toolCallId?: string };
    if (core.contentType !== "tool-call") return undefined;
    const name = core.toolName;
    if (!(isCompressToolName(name) || name === MCP_COMPRESS_TOOL_NAME)) return undefined;
    // A call with no toolCallId falls back to a shared marker; harmless because
    // row identity is the rid, never the msgid, and no live acp_summary anchor
    // resolves by this value.
    return typeof core.toolCallId === "string" && core.toolCallId.length > 0
        ? `acp_summary_call_${core.toolCallId}`
        : "acp_summary_call";
}

/** Build this turn's view rows: [system?] + one row per conversation
 * message. Deterministic over (ids, roles, texts): same inputs → same rows
 * (byte-equal), which is what makes the next diff sparse. `tokens` is a
 * chars/4 estimate (it only needs to be stable while the content is
 * unchanged); `bytes` is the FINAL core JSON of the message — the same
 * bytes the serve path rebuilds from. 2026-11-28 (discussions/7903): the
 * rows carry NO number field — the rid (= the message number, the
 * model-visible "m" + rid tag) is allocated by diffEgressView from the
 * flow's frontier; there is no refs-ledger stamping any more. */
export function buildEgressViewRows(
    conversation: readonly EgressSourceMsg[],
    systemText: string | undefined,
    toolsInput: string | undefined = undefined,
): EgressViewRow[] {
    const rows: EgressViewRow[] = [];
    if (systemText !== undefined && systemText.length > 0) {
        rows.push({
            msgid: EGRESS_SYSTEM_MSGID,
            tokens: Math.max(1, Math.ceil(systemText.length / 4)),
            type: "system",
            role: "system",
            bytes: systemText,
        });
    }
    // #9801: the client's tool declaration is the SECOND head row — verbatim
    // bytes, sentinel rid -1 (allocated by the diff/upsert like system's 0),
    // outside the message numbering. Written only when it changes (#8908
    // upsert), served from the store. Absent/empty declaration = no row.
    if (toolsInput !== undefined && toolsInput.length > 0) {
        rows.push({
            msgid: EGRESS_TOOLS_MSGID,
            tokens: Math.max(1, Math.ceil(toolsInput.length / 4)),
            type: "tools",
            bytes: toolsInput,
        });
    }
    for (const m of conversation) {
        const text = typeof m.text === "string" ? m.text : "";
        // #7439 follow-up (C6): the kernel-visible core may carry a flow
        // stamp (ledgerSeq — egress-on sequence authority). The RECORDED
        // bytes are the lane-neutral canonical core: strip the stamp so a
        // stamped round-trip never rewrites the row's bytes (a one-shot
        // whole-flow U drift). The stamp is per-process, per-turn state —
        // re-derived from the flow on every request; the identity hash
        // already ignores it (identity.ts strips ledgerSeq).
        // `orphan` (record-at-generation marker) is likewise a recording
        // hint, never part of the recorded bytes — strip it from a COPY so
        // the caller's message array is never mutated.
        const record = (m.ledgerSeq !== undefined || m.orphan || m.direction !== undefined || m.cacheControl !== undefined || (m as { wireIndex?: unknown }).wireIndex !== undefined || EGRESS_WIRE_SIDECAR_KEYS.some((k) => (m as unknown as Record<string, unknown>)[k] !== undefined)) ? Object.assign({}, m) : m;
        delete (record as { ledgerSeq?: number }).ledgerSeq;
        delete (record as { orphan?: boolean }).orphan;
        // wireIndex is a volatile wire-element POSITION stamp — the wire codecs
        // re-stamp it on every parse and rebuildAppendPrefix re-renders it
        // contiguously for the outbound wire. It is NOT message content.
        // Persisting it re-mints the row's bytes on every incremental resend (the
        // re-stamp renumbers it 0→1→…), which the exact bytes comparison correctly
        // reads as content drift and the armed no-U gate rejects (the rid-1 U
        // fault). Drop it at WRITE time — like ledgerSeq/orphan/direction/cacheControl
        // — so recorded bytes stay pure content and bytes== means bytes==.
        delete (record as { wireIndex?: unknown }).wireIndex;
        // #8774: direction is a RECORDING hint like orphan/ledgerSeq — the
        // recorded bytes must stay byte-identical to what the serve path
        // rebuilds, so it never rides into bytes.
        delete (record as { direction?: string }).direction;
        // #8949: cache_control is a volatile per-request decoration (the codec
        // rides it on the message so it survives stamping). Stripped from the
        // recorded bytes like ledgerSeq/orphan/direction — a moving breakpoint
        // must never rewrite a row's bytes (phantom U) nor pollute the content
        // identity. The outbound map is rebuilt from the live messages'
        // sidecars (clientCacheControlsFromSidecars), not from these bytes.
        delete (record as { cacheControl?: unknown }).cacheControl;
        // The raw wire sidecars (EGRESS_WIRE_SIDECAR_KEYS) carry the ORIGINAL
        // wire part verbatim — a PROTOCOL-specific carrier the wire codec
        // re-attaches on EVERY parse of an echoed request, never lane-neutral
        // content. The recorded bytes are the lane-neutral canonical core (this
        // function's contract); persisting a sidecar rewrites the row's bytes
        // the moment the client echoes the message back (the codec attaches the
        // sidecar the echoed turn did not have at record time), which the exact
        // bytes comparison reads as content drift and the armed no-U gate
        // rejects (the rid-2 phantom-U fault). Drop them at WRITE time — like
        // ledgerSeq/orphan/direction/cacheControl/wireIndex — so recorded bytes
        // stay pure content and bytes== means bytes==. No lane reads these back
        // from the log: rebuildCoreFromLog is lane-neutral and each lane re-runs
        // its own core→wire chain; the identity hash likewise treats them as
        // non-content carriers (#4069).
        for (const k of EGRESS_WIRE_SIDECAR_KEYS) delete (record as unknown as Record<string, unknown>)[k];
        // Path A (discussions/7836): the STORED msgid is the element id — the
        // client-facing identity, one per message — not the per-core #pN id.
        // The kernel core KEEPS its #pN id (compression needs per-core
        // uniqueness); this coarsens the op-log msgid so storage aligns with
        // the protocol (the client resends element ids) and shares one msgid
        // across a message's parts. The shared msgid is safe because
        // addressing is by rid and the diff is occurrence-aware (#7849/#7851).
        // 2026-11-28: no num/ref stamping — every part row gets its own rid
        // (its own message number) exactly like the head part.
        // 2026-11-29 (owner ruling — "clearly flagged p1 p2"): the wire id is
        // stored EXPLICITLY as the INT part_num ordinal when the row is a
        // #pN part of the element (no implicit parsing of the bytes). The kernel looks its
        // ref map up by the wire id; the cold-load overlay keys BOTH the
        // element and the part id, or a part-suffixed message re-mints its
        // number on every restart (every restart became a byte-changing U).
        const { element: elementId, ordinal } = elementOfCore(m.id);
        // 2026-12-10 (owner task — server-issued identity): the kernel
        // content-hash id is a FINGERPRINT, not an identity. A conversation
        // without stable client ids (pure proxy / MCP / idless lanes) records
        // with msgid "" — "no client identity": the row's identity is the
        // SERVER-ISSUED rid diffEgressView allocates (the number in the ACP
        // tag). msgid is demoted to a second, optional identity: present when
        // the client has one, never load-bearing for a server-issued row —
        // matching falls back to the structural key + occurrence order, and
        // the rid is the number that survives every restart. Host/client ids
        // pass through unchanged. #8804 retired the recordEgressTurn pre-check
        // that used to 400 a degraded turn on a host-id ledger: row identity
        // is the rid alone, so there is no second identity left to re-base.
        // #8949: on the egress plane the codec mints NO id ("" — the retired
        // #8781 acp_flow placeholder's role); an "" element demotes to "" the
        // natural way (msgid = elementId = ""). The legacy arms stay for
        // pre-retirement stored bytes: a legacy placeholder, an h_ root, and
        // the server-issued r<rid> element all demote to "" explicitly
        // (stampEgressRids rewrites placeholder/h_ to r<rid>, and that r<rid>
        // is never a client msgid either).
        const msgid =
            EGRESS_H_ROOT_RE.test(elementId) || EGRESS_R_ROOT_RE.test(elementId) || FLOW_PLACEHOLDER_RE.test(elementId)
                ? ""
                : elementId;
        // #8908: recover the SERVER-ISSUED rid from an `r<rid>` element id so a
        // row the client echoes back (or the kernel output, already stamped by
        // the ingress leg) carries its number on the row itself. This is what
        // lets BOTH the ingress leg (ingressEgressRows) and the record leg
        // (upsertEgressRows) bind a row to its live counterpart BY RID ALONE —
        // the per-row replacement for diffEgressView's full structural pass.
        // Only an exact `r<digits>` root matches (EGRESS_R_ROOT_RE), so a client
        // id, an h_ fingerprint, or an acp_flow placeholder leave rid unset and
        // enter fresh. partNum (`#pN`) is already split off by elementOfCore.
        const serverRid = EGRESS_R_ROOT_RE.test(elementId) ? Number(elementId.slice(1)) : undefined;
        const declaredRid = egressDeclaredRid(text);
        const declaredDir = egressDeclaredDirection(text);
        // Owner directive 2026-12-19 (#8908): ONLY a res row's bytes id is
        // canonicalized to `r<rid>` (a res row's identity is its rid, never a
        // content hash). A req row keeps the id the client/kernel gave it.
        // (h_ retired: a residual req-row h_ is no longer preserved for a
        // migration U — an id-only h_→r<rid> change is exempt via isIdRemintU.)
        if (declaredRid !== undefined && msgid === "" && !m.orphan && declaredDir === "res") {
            (record as { id?: unknown }).id = `r${declaredRid}`;
        }
        rows.push({
            // Record-at-generation orphans carry NO msgid (the client has not
            // echoed them yet; the `h_…` self-hash is forbidden on the log by
            // #8452). The canonical id stays in bytes.id for the reconcile
            // pass to match the echoed row back to this orphan. Non-orphans use
            // the server-issued identity mapping above (#8514): h_ ids demote to
            // "" (the server-issued rid is the identity), host ids pass through.
            msgid: m.orphan ? "" : (msgid !== "" ? msgid : (compressCallMarker(m) ?? "")),
            ...(serverRid !== undefined ? { rid: serverRid } : {}),
            // #9004: the carrier (acp_summary) carries its booked rid as
            // ledgerSeq — the kernel stamps block.carrierRid onto the
            // re-rendered carrier (prune renderSummary). A carrier's element id
            // is the kernel-space acp_summary handle (never r<rid>), so
            // serverRid is undefined and THIS is the row's rid: the record leg
            // binds the carrier BY RID ALONE, retiring its last msgid-keyed
            // lookup (#9016). Absent until the host writes the fold's booking
            // back to block.carrierRid (legacy blocks, and the fold turn itself
            // before the write-back) → the carrier enters fresh (#9010).
            ...(serverRid === undefined && m.id.startsWith("acp_summary") && typeof m.ledgerSeq === "number" && m.ledgerSeq >= 1 ? { rid: m.ledgerSeq } : {}),
            ...(ordinal > 0 ? { partNum: ordinal } : {}),
            tokens: Math.max(1, Math.ceil(text.length / 4)),
            type: m.id.startsWith("acp_summary") ? "acp_summary" : m.role === "tool" ? "tool" : "text",
            role: m.role,
            // #8774: the row's source direction, decided HERE at record time
            // by where the row came from — never inferred from a diff, never
            // from the msgid "" sentinel (that sentinel means only "no client
            // identity"): the server capture path (orphan) produces 'res',
            // everything the client sent is 'req'.
            direction: m.direction ?? (m.orphan ? "res" : declaredDir ?? "req"),
            // #8774: the rid this row's text DECLARES in its own leading acp
            // tag (the tag stampEgressOpCitations mints from the row's rid at
            // record time — #8759, #8856). Transient — never recorded: the
            // diff's rid-first pass reads it before any content comparison.
            declaredRid,
            bytes: JSON.stringify(record),
        });
    }
    return rows;
}

// #8856: a U op whose bytes differ from its ledger row ONLY in the
// citation-tag layer is server-metadata asymmetry, not client content
// drift — the ledger row was stamped at record time (#8759), the client
// echo carries the same content with a different (or absent) tag. The
// no-U drop loop discards these anyway; the chain guard must not fault on
// them (a chain-declaring resend against a tagged ledger would otherwise
// fault 400 on every echoed row). #9013: the ledger row is found by rid —
// the rid IS the address (the retired msgid-equality check guarded a U's
// msgid column that no longer exists; an id change is isIdRemintU's business
// (the general id-only-change rule, #9013) or a genuine fault, and the content
// check below decides). 

/** Strip EVERY leading citation tag (plus one optional newline after each)
 *  from a text — the content underneath. Deliberately never applied to
 *  recorded bytes (the tag layer is additive, R5): used for tag-aware
 *  comparisons only (orphan retry idempotency, the U-drop's echo silence). */
export function egressStripLeadingTagText(text: string): string {
    let rest = text;
    for (;;) {
        const m = LEADING_ACP_TAG_RE.exec(rest);
        if (m === null) return rest;
        const after = m.index + m[0].length;
        rest = rest[after] === "\n" ? rest.slice(after + 1) : rest.slice(after);
    }
}

/** Echo comparison: content-equal ignoring the tag layer AND the server-managed
 *  id (h_ / acp_flow / r<rid> / the "" birth marker) — an echoed line re-hashed
 *  by the kernel differs from the ledger row only in that transient fingerprint
 *  (a res row's id is r<rid>; the echo's is whatever the kernel minted; a row
 *  born "" (#8949) before its stamp lands carries the empty marker). */
export function egressEchoContentEq(a: string, b: string): boolean {
    const normalize = (raw: string): string | undefined => {
        let p: unknown;
        try { p = JSON.parse(raw); } catch { return undefined; }
        if (typeof p !== "object" || p === null || Array.isArray(p)) return undefined;
        const rec = { ...(p as Record<string, unknown>) };
        const id = rec.id;
        // #9271: "" is the #8949 no-id BIRTH marker — a plane row is born
        // without an id and only the record leg's res-rewrite (or the ingress
        // stamp) ever gives it a server id, so "" belongs to the same
        // server-managed id class as h_ / r<rid> / acp_flow and must not count
        // as content drift: a born "" row has to compare equal to its stamped
        // r<rid> echo, or the #8908/#8953 absorption never fires.
        if (typeof id === "string" && (id === "" || EGRESS_H_ROOT_RE.test(elementOfCore(id).element) || EGRESS_R_ROOT_RE.test(elementOfCore(id).element) || FLOW_PLACEHOLDER_RE.test(elementOfCore(id).element))) delete rec.id;
        // The kernel re-stamps these volatile sidecar fields per request (the
        // citation renderer mints `ts` at first sight and re-renders wireIndex /
        // ledgerSeq), and none of them is message content — an echoed line that
        // re-renders through the kernel must not differ from the ledger row on
        // them, or the #8908 res-echo absorption never fires and the echo is
        // booked as a fresh row. Aligns with EGRESS_SIDEKEY_DROP above.
        delete rec.wireIndex;
        delete rec.ts;
        delete rec.ledgerSeq;
        const t = rec.text;
        if (typeof t === "string") rec.text = egressStripLeadingTagText(t);
        return JSON.stringify(rec);
    };
    const na = normalize(a);
    const nb = normalize(b);
    return na !== undefined && nb !== undefined && na === nb;
}

