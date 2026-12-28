/**
 * Egress op-log recording — segment 3 of the op-log outbound view (proposal
 * discussions/7398, revised self-contained-bytes design discussions/7439
 * ruling 1, #6785 perf work). Each turn diffs the outbound conversation view
 * against the previous turn's and appends the sparse op batch to the dual
 * tables. Outbound bytes are served from the log only behind the serve key
 * (segment 4b). Gated by rollout key `egressPlane` (DEFAULT-ON since the
 * 2026-12-09 owner ruling — see knobs.ts egressPlaneGateOn).
 *
 * SELF-CONTAINED BYTES (ruling 7439-1): each view row carries the message's
 * FINAL core JSON string directly (the system row carries the system text).
 * No hash references, no fingerprint fields, no content table — the content
 * identity of a row is the byte string itself (the diff keys on rid and
 * compares bytes directly), so the op-log replays and serves with nothing
 * but the two egress tables.
 *
 * Identity contract (KDD#11/KDD#17, msgid retirement #9013 2026-12-21): a
 * view row's msgid is the message's kernel-space BIRTH id — host msgid in
 * pinned 2×2 lanes (the pin restamps ids position-for-position), content-hash
 * mint otherwise (kernel mints are never re-issued). Since #9013 the msgid is
 * birth metadata ONLY: the log's identity is the rid everywhere (a U carries
 * no msgid; the diff and the upsert bind by rid alone; the system row is the
 * sentinel rid 0). The msgid column still feeds the client-facing surfaces
 * (pin channel, envelope prefix fence, block coords, export). Ephemeral rows
 * (nudge, sysNotes) are EXCLUDED: they are by-design transient (KDD#7
 * prefix-cache-anchor) and would churn +I/-D every nudge cycle with no
 * serving value; the leading system block IS a row under the constant msgid
 * "egress-system" / sentinel rid 0 (its byte stability is what the cache
 * anchor relies on, and a system change shows up as a +U on that row —
 * content identity is bytes, address identity is the rid).
 *
 * NUMBERING (2026-11-28 owner ruling, proposal discussions/7903 — replaces
 * the 2026-11-25 renumber): the row's `rid` IS the message number — dense
 * per session, one-shot, issued at I from the flow's MAX(rid) frontier
 * (diffEgressView allocates it). The model sees "m" + rid, derived at
 * render time (egress-block) and never stored. The old dual number
 * (kernel refs-ledger citation num + dense fallback, re-citable by a fold)
 * is GONE — it allowed a fold to re-cite a retired number onto a row that
 * collided with a live row's number, corrupting the whole log (the
 * 2026-11-28 incident). The kernel's refs ledger is rebuilt FROM the flow
 * (rebuildEgressKstateOverlay), so every consumer lines up on the rid by
 * construction. The first record pass of a session whose log is empty is
 * the ARM-TIME BACKFILL: it sees the whole conversation and I's every
 * pre-existing message with a fresh number, so the op log becomes the
 * complete history with no separate migration (a log that lost rows
 * re-I's whatever the diff sees missing — the same mechanism self-heals a
 * corrupted/truncated log).
 */

import { buildFoldOps, buildCreateReanchorOps, buildReconcileOps, upsertEgressRows, egressReplay, EgressStateCorruptError, EGRESS_SYSTEM_MSGID, EGRESS_H_ROOT_RE, EGRESS_R_ROOT_RE, EgressIdentityFaultError, EgressChainAnchorError, EgressConcurrentWriteError, type EgressDirection, type EgressOp, type EgressViewRow, type InsertOp, type UpdateOp } from "./egress-state.js";
import { buildEgressBlockSnapshots, diffBlockSet, serializeKstateConstants, serializeKstateResidual, type EgressBlockLedgerInput, type EgressBlockOp, type EgressBlockSnapshot } from "./egress-block.js";
import { egressPlaneGateOn } from "../knobs.js";
import type { EgressFoldBlockWrite } from "./egress-fold.js";
import { log as loggerLog } from "../logger.js";
import { elementOfCore, renderCoreId } from "../msgid-pin.js";
import { FLOW_PLACEHOLDER_RE } from "acp-kernel/wire";
import { indexToRef, refToIndex } from "../../kernel/src/refs.js";
import { defaultCountTokens, thinkingTokenValue } from "../../kernel/src/tokenize.js";
import { acpTag, classifyType } from "../../kernel/src/render-refs.js";
import type { CoreMessage } from "../../kernel/src/types.js";
import { isDeepStrictEqual } from "node:util";
import { isResponsesTurnSeparatorId } from "../turn-separator.js";

/** #6785 ruling 7439-5: a pinned (server-authoritative) session whose op-log
 * has NO healthy point must FAIL the turn — never run on client bytes, never
 * degrade to legacy. Thrown by the egress-authority seam and rethrown into
 * the server funnel by the lane catch (like FoundationRejectError) so the
 * generic "kernel transform failed, forwarding unchanged" path — which
 * would forward the client's own bytes — can never swallow it. */
export class EgressAuthorityRejectError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "EgressAuthorityRejectError";
    }
}

/** #9434 (rule 0 / #8991): the egress plane gate is ON but no op-log store is
 * available (persistence disabled, sqlite sidecar missing, or a network
 * backend). With a null store the codecs mint "" message ids that the kernel's
 * assignRefs silently skips → empty session refs → compress/fold permanently
 * broken, committed without any error. Refuse the turn loudly instead of
 * degrading (rule 0). Thrown by the lane identity seam and the codex-compact
 * forge; rethrown into the server funnel by the lane catch so the generic
 * 502 "acp-proxy failure" — which would misattribute a deterministic config
 * fault to upstream/transport — can never swallow it. */
export class EgressStoreMissingError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "EgressStoreMissingError";
    }
}

/** #9434 MINOR-2: honest store-missing diagnostic. The op-log store reads null for
 *  two real reasons, which SessionStore.sidecarDownReason() distinguishes:
 *  "sidecar-disabled" = a backend IS open but exposes no sqlite op-log lane — a
 *  network backend (e.g. mysql) has no local sqlite sidecar by design;
 *  "sidecar-missing" = no backend is open at all — persistence is disabled by
 *  configuration, or the sqlite sidecar failed to open (transient, may recover on
 *  its own). Prescribing "provide an op-log store" is wrong advice for either, so
 *  the message names which case applies and points at the two real remedies —
 *  inspect storage, or turn the plane off — instead of guessing. */
export function egressStoreMissingMessage(
    sessionId: string,
    context: string,
    sidecarDown: "sidecar-missing" | "sidecar-disabled",
): string {
    const state = sidecarDown === "sidecar-disabled"
        ? "the configured storage backend exposes no sqlite op-log lane (a network backend such as mysql has no local sqlite sidecar by design)"
        : "no op-log backend is open (persistence is disabled by configuration, or the sqlite sidecar failed to open and may recover on its own)";
    return `[${sessionId}] ${context}: egress plane gated ON but ${state} — refusing to run with a broken identity model (rule 0 / #8991: no silent degradation). Inspect storage/sidecar status, or set BILI_ROLLOUT_EGRESS_PLANE=0 to disable the plane (#9434)`;
}

// #8098 (owner ruling 2026-12-02): the kernel content-hash id shape
// (EGRESS_H_ROOT_RE) and the 400-class EgressIdentityFaultError now live in
// egress-state.ts — the flow WRITE chokepoint throws them there (2026-12-09
// owner ruling: with the egress plane ON, ANY self-generated h_ id reaching
// an egress_flow write fails the whole request). Re-exported here so the
// existing importers (prepare-openai, egress-lane-io, tests) keep working.
export { EgressIdentityFaultError, EgressChainAnchorError, EgressStateCorruptError } from "./egress-state.js";

/** #8098 (owner ruling 2026-12-02): 500-class fault — a ledger invariant the
 * record path must never produce (an update op on a non-system row; a ledger
 * row vanishing from the view without a fold or a reanchor). Firing means the
 * RECORD path itself regressed, or a client is deleting history it was told
 * to keep — fail the turn loudly (500) instead of silently corrupting the
 * ledger. */
export class EgressInvariantFaultError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "EgressInvariantFaultError";
    }
}

// 2026-12-22 (rule 0 — no-fallback discipline, owner ruling "eg mode: failure is
// failure", #9061 batch-3): eg-mode egress RECORDING faults are rethrown loudly by
// the save() capture path (handoff-response.ts) and every downstream hop rethrows
// (plugin streaming pipe, relay headerless catch, server funnel). Landing sites
// must attribute such a fault correctly ("egress recording failed") instead of
// misreading it as an upstream/transport error. The throw site marks the error with
// a WeakSet tag (no property pollution, identity survives rethrows); landing sites
// check the tag. Only eg-mode faults are marked -- the applyRanges fold-booking
// site (stream.ts, #9501) also marks, but it only runs for egress-authority
// sessions -- so non-eg behavior is untouched.
const egressRecordingFaults = new WeakSet<object>();
export function markEgressRecordingFault(err: unknown): void {
    if (err !== null && (typeof err === "object" || typeof err === "function")) {
        egressRecordingFaults.add(err as object);
    }
}
export function isEgressRecordingFault(err: unknown): boolean {
    return err !== null && (typeof err === "object" || typeof err === "function")
        && egressRecordingFaults.has(err as object);
}

// One warn per (session, element) for the D-gate's part-trim exemption
// (T1 review finding 9).
const EGRESS_PARTTRIM_LOGGED = new Set<string>();
// #8098: one warn per (session, element) for the D-gate's compress-exchange
// exemption — the kernel hides consumed compress calls once their fold
// materializes (hideConsumedCompressCalls, #3769); the call/receipt rows
// then D out of the recorded view. By design, not a deletion — but the
// exemption must stay visible (T1 review finding 9).
const EGRESS_COMPRESS_LOGGED = new Set<string>();
// #8098: one warn per (session, element) for the D-gate's summary-carrier
// exemption — carriers are the kernel's RENDERED projection of the block
// ledger (reserved msgid prefix, client-unforgeable); fold reconciliation
// re-derives the carrier set (a new fold supersedes/consolidates), so a
// retired carrier D's out of the view without its content ever leaving the
// ledger (flow is append-only, the block snapshot keeps the content).
const EGRESS_CARRIER_LOGGED = new Set<string>();

/** Volatile sidecar fields dropped by the h_ twin check (the record JSON's
 *  `id` plus the fields the kernel re-stamps per request — none of them is
 *  message content). */
const EGRESS_SIDEKEY_DROP = new Set(["id", "wireIndex", "ts", "ledgerSeq"]);
function egressStableStringify(v: unknown): string {
    if (v === null || typeof v !== "object") return JSON.stringify(v) ?? "null";
    if (Array.isArray(v)) return `[${v.map(egressStableStringify).join(",")}]`;
    const rec = v as Record<string, unknown>;
    return `{${Object.keys(rec).sort().map((k) => `${JSON.stringify(k)}:${egressStableStringify(rec[k])}`).join(",")}}`;
}
/** Canonical content key for the h_ twin check: parse the record JSON, drop
 *  the volatile id/sidecar fields, stable-stringify. Non-object bytes (the
 *  system row is raw text) have no key — they can never be an incident twin.
 *  Returns undefined when the bytes are not a parseable object record. */
function egressContentKey(bytes: string): string | undefined {
    if (typeof bytes !== "string" || bytes.length === 0 || bytes.charCodeAt(0) !== 123 /* '{' */) return undefined;
    let obj: unknown;
    try {
        obj = JSON.parse(bytes);
    } catch {
        return undefined;
    }
    if (typeof obj !== "object" || obj === null || Array.isArray(obj)) return undefined;
    const rec = obj as Record<string, unknown>;
    for (const k of EGRESS_SIDEKEY_DROP) delete rec[k];
    return egressStableStringify(rec);
}
/** Pull the canonical content-hash id (`bytes.id`) out of a recorded row's
 *  bytes. Used by the identity-only reconcile pass (#8953): the bytes id is
 *  the row's identity handle — an `r<rid>` id binds an echoed row to its
 *  ledger row, an `h_` id is a hard fault (broken identity chain), and a
 *  missing id means the row carries no identity at all. Returns undefined for
 *  non-object bytes (the system row) or rows without a string id. */
function egressRowBytesId(bytes: string): string | undefined {
    if (typeof bytes !== "string" || bytes.length === 0 || bytes.charCodeAt(0) !== 123 /* '{' */) return undefined;
    let obj: unknown;
    try {
        obj = JSON.parse(bytes);
    } catch {
        return undefined;
    }
    if (typeof obj !== "object" || obj === null || Array.isArray(obj)) return undefined;
    const id = (obj as Record<string, unknown>).id;
    return typeof id === "string" && id.length > 0 ? id : undefined;
}
/** #8953 (owner ruling 2026-12-19): identity-only absorption — no content
 *  guessing, no orphan pool. A resent entry is absorbed back onto its ledger
 *  row ONLY through a server identity channel: the leading rid tag
 *  (declaredRid) or a server-issued `r<rid>` bytes.id — content is used solely
 *  as a CONFIRMATION (drift → not absorbed). The three content-guessing
 *  fallbacks are retired:
 *   - the h_ fingerprint "orphan pool" and the h_ full-table content match: an
 *     h_ id in the echo stream means the identity chain broke (ingress stamps
 *     r<rid>, never h_) → hard fault, never a guess at which row it is;
 *   - the client-id absorption branch: a client id is not a server identity —
 *     such rows flow to the diff as ordinary entries.
 *  A row with NO identity at all (no rid tag, no bytes id) is a hard fault too:
 *  the ledger never receives a "looks successful" row it cannot locate. The
 *  matched row keeps the recorded direction — the diff emits no op for it, so
 *  a row's birth direction is never rewritten. Mutates `next` in place. */
function reconcileEchoedOrphans(sessionId: string, prev: EgressViewRow[], next: EgressViewRow[]): void {
    const prevByRid = new Map<number, EgressViewRow>();
    for (const row of prev) {
        if (typeof row.rid === "number" && row.rid >= 1 && !prevByRid.has(row.rid)) prevByRid.set(row.rid, row);
    }
    // Owner directive 2026-12-19 (no echo in the ledger): a row that comes back
    // declaring its rid in the leading tag — or an untagged full-resend row
    // whose content equals a live row once the tag layer and the server-managed
    // id are ignored — IS that live row. Adopt the recorded row's identity
    // (rid, msgid, direction) AND bytes, so the rid-only upsert sees an
    // identical row and emits nothing: the echoed prefix is cut away by rid,
    // only the fresh tail enters.
    const consumedPrev = new Set<number>();
    for (const row of next) {
        if (row.msgid === EGRESS_SYSTEM_MSGID) continue;
        if (row.declaredRid !== undefined) {
            const hit = prevByRid.get(row.declaredRid);
            if (hit === undefined || consumedPrev.has(hit.rid!) || hit.msgid === EGRESS_SYSTEM_MSGID) continue;
            // #8908 migration (review Finding 1): a res row recorded BEFORE the
            // `dir` attribute carries a dir-less tag; echoed back it computes
            // direction "req" (buildEgressViewRows), so the direction guard below
            // would reject it and re-record a duplicate res row. A row that
            // DECLARES a res ledger row's rid and content-matches it IS that res
            // row coming home — absorb it (adopt 'res'). A req migration's ledger
            // row is 'req', so it is NOT absorbed here and still reaches the diff
            // as a U op (#8781 convergence guarantee preserved).
            if (hit.direction === "res" && egressEchoContentEq(hit.bytes, row.bytes)) {
                row.rid = hit.rid;
                row.msgid = hit.msgid;
                row.direction = hit.direction;
                row.bytes = hit.bytes;
                consumedPrev.add(hit.rid!);
                continue;
            }
            if (hit.direction !== undefined && row.direction !== undefined && hit.direction !== row.direction) continue;
            // #8908: ONLY a res echo is absorbed here. A req row coming back
            // (including a legacy h_→r<rid> id migration) is a real event the
            // diff must handle (a U op, exempted by isIdRemintU — any id-only
            // change, #9013) — not an echo to swallow. Absorbing req rows would
            // erase the migration U and break the #8781 convergence guarantee.
            if (row.direction !== "res") continue;
            if (!egressEchoContentEq(hit.bytes, row.bytes)) continue;
            row.rid = hit.rid;
            row.msgid = hit.msgid;
            row.direction = hit.direction ?? row.direction;
            row.bytes = hit.bytes;
            consumedPrev.add(hit.rid!);
            continue;
        }
        // #8953 (owner ruling 2026-12-19): identity is the ONLY absorption
        // channel — the three content-guessing fallbacks are gone.
        const bid = egressRowBytesId(row.bytes);
        // #8949: a row with NO identity at all (no rid tag, no bytes id, no
        // client msgid) is no longer a fault — the codec mints "" on the plane
        // (the retired acp_flow placeholder's role), and such a row is a BIRTH:
        // it flows to the diff as an ordinary new entry, numbered fresh above
        // the frontier. It is still never content-absorbed (absorption stays
        // rid-only: declaredRid above, r<rid> below) — #8953's no-guessing rule
        // is unchanged; only the "identity-less row is a hard fault" clause is
        // retired together with the placeholder it existed to catch.
        if (bid !== undefined && EGRESS_H_ROOT_RE.test(bid)) {
            // #8953 point 1: an h_ content-hash id in the echo stream means the
            // identity chain broke — ingress stamps r<rid>, never h_. Hard
            // fault; the retired "orphan pool" never guessed the row back.
            throw new EgressIdentityFaultError(
                `session ${sessionId}: echo row carries a content-hash id (${bid}) — row identity is the server-issued r<rid>; an h_ means the identity chain broke and there is no fingerprint fallback (#8953)`,
            );
        }
        // #8908 requirement 2.3 (server split-accept located BY RID, never
        // "一股脑全收"): a resend is absorbed ONLY when it carries a
        // server-issued `r<rid>` id, content used solely as confirmation. A
        // client id (u1), a flow placeholder (acp_flow), or any other id marks
        // a NEW message flowing to the diff; content-matching those would
        // swallow a fresh row that merely duplicates an existing line's text
        // (a user repeating "yes", re-reading the same file, an identical tool
        // result), corrupting it (old id + doubled tag) or silently dropping it
        // (ledger/host divergence → a later base handshake 400s the session).
        if (bid !== undefined && EGRESS_R_ROOT_RE.test(bid)) {
            // Server-issued r<rid>: bind to THAT exact ledger row by rid, confirm
            // by content (drift → not absorbed). Keeps the #8781 h_→r<rid> id
            // migration exemption (its incoming row carries r<rid>).
            const hit = prevByRid.get(Number(bid.slice(1)));
            if (hit !== undefined && hit.msgid !== EGRESS_SYSTEM_MSGID && !consumedPrev.has(hit.rid!) && egressEchoContentEq(hit.bytes, row.bytes)) {
                row.rid = hit.rid;
                row.msgid = hit.msgid;
                row.direction = hit.direction ?? row.direction;
                row.bytes = hit.bytes;
                consumedPrev.add(hit.rid!);
            }
        }
        // #8953 point 2: a client-id row (u1, a1, …) gets NO special absorption —
        // it flows to the diff as an ordinary entry (the per-row upsert binds by
        // rid; a fresh client-id row records fresh). A placeholder-id row
        // (acp_flow…) keeps its placeholder handle and also flows to the diff as
        // a new row (Finding 2: a genuinely new row duplicating existing text is
        // recorded fresh, never content-absorbed).
    }
}
function assertEgressOpsInvariants(
    sessionId: string,
    prev: EgressViewRow[],
    next: EgressViewRow[],
    ops: EgressOp[],
    reanchor: boolean,
    blockLedger: EgressBlockLedgerInput | undefined,
    /** #8921 (source-based): the set of ledger rids the KERNEL's own
     *  emergency-truncation latch declared it clipped this session. A non-system
     *  U on one of those rids is server-side rendering, not client drift. */
    truncatedRids?: ReadonlySet<number>,
    /** #9176 (source-based): the set of ledger rids the KERNEL's reasoning
     *  blank node declared it blanked in this compress (fold). A non-system U
     *  on one of those rids is the kernel's own reclaim (blanking an already-
     *  booked reasoning row), not client drift. */
    reasoningBlankRids?: ReadonlySet<number>,
): void {
    // Ruling 2026-12-18 (egress rid-only): a U row is an ERROR on armed lanes —
    // accepted rows are frozen; the only legitimate U is the system row (rid 0,
    // the designed cache-anchor refresh). recordEgressTurn now WRITES
    // diff-produced U ops (the unconditional drop is gone), so this gate rejects
    // a non-system U before anything is written. Record-only lanes skip this gate
    // and record the U. Restores the check #8767 removed.
    // Exemption: an id-only change (bytes identical apart from the
    // server-managed id field) is NOT content drift. isServerIdMigrationU
    // covers placeholder/""→r<rid>; the general isIdRemintU (#9013) below
    // covers ANY id-only change (incl. residual h_→r<rid>). Without these a
    // faithful client resend re-mints the same id change every turn → permanent
    // 500 loop.
    // Exemption #8921 (SOURCE-based): a U on a ledger row the KERNEL's own
    // emergency-truncation latch declared it clipped (truncatedRids). When the
    // context crosses the truncation threshold, kernel truncateLargeToolOutputs
    // clips an old large tool output; the latch re-clips identically every turn,
    // so a byte-shape gate would 500 in a permanent loop (issue #8921). The
    // exemption keys on the kernel's OWN declaration (the latch → rid set the
    // server passes down), NOT on a guess from the bytes — bytes can be forged
    // or reshaped, the kernel's latch cannot. Fail-closed: a rid the kernel
    // never declared stays a fault.
    // Exemption #9013 (id-only): a U whose bytes differ from the ledger row
    // ONLY in the `id` field is a re-identification, not content drift — a
    // fork re-render re-mints element ids while the rid tag (the row's real
    // address) survives; without it every armed fork turn hard-fails on the
    // row its own tag binds. Same-id content edits and id changes WITH
    // content drift still fault (isIdRemintU).
    for (const op of ops) {
        // #9013: the system row IS the sentinel rid 0 — the exemption keys
        // on the rid, not the msgid constant (a U carries no msgid at all).
        if (op.type === "U" && op.rid !== 0 && !isServerIdMigrationU(op, prev)) {
            if (isKernelTruncationU(op, truncatedRids)) {
                // #8921 audit: log every exemption so the ledger stays auditable.
                loggerLog("info", `[egress] #8921 kernel-truncation U exempted (kernel latch provenance): session=${sessionId} rid=${op.rid} bytes=${op.bytes.length}`);
            } else if (isIdRemintU(op, prev)) {
                // #9013 audit: the id field alone changed on a rid-bound row —
                // a re-identification (fork re-render), not content drift.
                loggerLog("info", `[egress] #9013 id-remint U exempted (id field only, rid-bound): session=${sessionId} rid=${op.rid} bytes=${op.bytes.length}`);
            } else if (isReasoningBlankU(op, reasoningBlankRids)) {
                // #9176 audit: the fold's reasoning reclaim — the kernel blanked
                // an already-booked reasoning row (text -> "") and declared the
                // rid; server-side rendering by provenance, never by bytes.
                loggerLog("info", `[egress] #9176 reasoning-blank U exempted (fold reclaim provenance): session=${sessionId} rid=${op.rid} bytes=${op.bytes.length}`);
            } else {
                throw new EgressInvariantFaultError(
                    `unauthorized update on ledger row rid ${op.rid} — accepted bytes are frozen; the only U are the system row (sentinel rid 0), kernel truncation, id remint, tag-only, and reasoning reclaim`,
                );
            }
        }
    }
    // #8908: the D-gate (old-state disappearance detection) is RETIRED. The
    // normal record path (upsertEgressRows) emits no D — per-row rid upsert —
    // and compress-produced D-runs are by design (#8896), so there is no
    // unexplained-drop class left to fault on. Client trimming history is no
    // longer intercepted (the issue's stated win). The armed U-check above
    // stays: accepted bytes are frozen except the system row (rid 0).
    // (Removed: fold-coverage / summary-carrier / compress-exchange / part-trim
    // / hidden-compress-residue exemptions + the EgressInvariantFaultError throw.)
}

// FROZEN-EGRESS-DUPWRITE:FN:BEGIN
// Owner directive 2026-12-27 (#9590/#9591): this region is FROZEN - 这里不能改,
// 坚决不能动. scripts/egress-dupwrite-guard.mjs hashes the exact bytes between
// the markers (sha256) and fails CI on ANY change - not even whitespace,
// comments, or re-indentation (owner: 连空格都不可以改). A legitimate change
// needs an owner ruling and must update the pinned hash AND the normalized
// pins in the guard, in the same PR. See AGENTS.md "Egress duplicate-write
// assertion freeze (CI-enforced)".
// 2026-12-22 (owner ruling): full-duplicate-write assertion. Egress is
// incremental by default, so ANY non-system row re-writing an already-accepted
// rid is a full-mode fault. The armed U-gate above only inspects ops, so an
// identical-bytes re-write (no U) slips past it; this closes that hole. Only the
// system row is exempt — no other fallbacks (owner: 先红后修).
function assertNoFullDuplicateWrites(prev: EgressViewRow[], next: EgressViewRow[], reasoningBlankRids?: ReadonlySet<number>): void {
    const rids = new Set<number>();
    for (const row of prev) if (row.msgid !== EGRESS_SYSTEM_MSGID && typeof row.rid === "number" && row.rid >= 1) rids.add(row.rid);
    for (const row of next) {
        if (row.msgid === EGRESS_SYSTEM_MSGID) continue;
        const hit = row.declaredRid !== undefined && rids.has(row.declaredRid) ? row.declaredRid
            : row.rid !== undefined && rids.has(row.rid) ? row.rid : undefined;
        if (hit !== undefined) {
            // #9176: the fold-time reasoning reclaim re-writes a reasoning row the
            // kernel DECLARED it blanked (reasoningBlankRids). That U is reclaim
            // provenance, not a full-mode rewrite — exempt exactly those rids.
            if (reasoningBlankRids !== undefined && reasoningBlankRids.has(hit)) continue;
            throw new EgressInvariantFaultError(`full-duplicate write to existing ledger row rid ${hit} — egress is incremental by default; re-writing an accepted (frozen) rid is a full-mode fault`);
        }
    }
}
// FROZEN-EGRESS-DUPWRITE:FN:END

/** Constant msgid of the system block row (no hash — identity is the
 * role, not the content; a system change is a +U carrying the new bytes).
 * Defined in egress-state.js (the replay validation names it); re-exported
 * here for the historical import path. */
export { EGRESS_SYSTEM_MSGID } from "./egress-state.js";

/** 2026-11-28 (owner ruling, discussions/7903): the refs-ledger citation
 * machinery is retired — the rid IS the message number (see the module
 * header's NUMBERING paragraph). Kept as an empty marker type only for the
 * import path; nothing reads it any more. */
interface EgressRefMap {
    byRaw?: Record<string, string>;
}

/** Minimal structural shape — accepts both BiliMessage (wire sidecar) and
 * bare kernel CoreMessage (the degraded-path originalMessages). Exported:
 * prepare-openai names the source array it hands to recordEgressTurn. */
export interface EgressSourceMsg {
    id: string;
    role: string;
    contentType?: unknown;
    text?: unknown;
    /** The wire message's tool-call array when it declared one. The
     *  tool-continuation exemption reads it to recognize a tool-form row whose
     *  contentType is not already "tool-call"/"tool-result" (role=tool). */
    tool_calls?: unknown;
    /** #7439 follow-up (C6): per-turn flow stamp (never recorded). */
    ledgerSeq?: number;
    /** Server-generated response recorded BEFORE the client echoes it back
     *  (the "record-at-generation" seam). The row is stored with an EMPTY
     *  msgid — the server-side message has no client identity yet, and the
     *  kernel's self-generated content-hash id (`h_…`) is forbidden on the op
     *  log (#8452). The canonical content-hash id lives in `bytes.id` ONLY,
     *  so the NEXT turn's reconcile pass (recordEgressTurn) can match the
     *  echoed row back to this orphan by content and blank its msgid — the
     *  structural-key match then keeps it a single row (no spurious U/I).
     *  Stripped from the recorded bytes, never serialized. */
    orphan?: boolean;
    /** #8774: the row's SOURCE DIRECTION, decided at record time by where
     *  the row came from — never inferred from a diff afterwards: 'req' =
     *  the client sent the row (its request conversation), 'res' = the
     *  server capture path generated it. Defaults: orphan rows are 'res',
     *  every other row 'req'. Like `orphan`, a recording hint — stripped
     *  from the recorded bytes, never serialized. */
    direction?: EgressDirection;
    /** #8949: this message's client cache breakpoint (the wire cache_control),
     *  carried on the message by the codec so it survives id stamping. A
     *  volatile per-request decoration — like ledgerSeq/orphan/direction, a
     *  recording hint: stripped from the recorded bytes, never serialized. If
     *  it rode into bytes, a moving breakpoint would rewrite old rows' bytes
     *  (a phantom whole-flow U) and pollute the content identity. The outbound
     *  map is rebuilt from the live messages' sidecars, not from these bytes. */
    cacheControl?: unknown;
}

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
function egressDeclaredRid(text: string): number | undefined {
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
            msgid: m.orphan ? "" : msgid,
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

/** The storage seam (UnifiedStore today; keeps the recorder testable). */
export interface EgressOpLogStore {
    /** Record one turn: guarded, validated, appended, applied to the
     *  materialized live view — in ONE transaction (see egressAppendTurn).
     *  Throws EgressConcurrentWriteError when the log moved past `baseSeq`
     *  (nothing written) and EgressStateCorruptError when the log or the
     *  batch does not replay. Returns the stamped view the tables now hold. */
    egressAppendTurn(sessionId: string, ops: EgressOp[], baseSeq: number, nowMs: number): EgressViewRow[];
    egressStateView(sessionId: string): EgressViewRow[];
    /** Highest op_seq in the flow (0 = no rows). */
    egressStateMaxSeq(sessionId: string): number;
    /** #8514 defense (sticky tier): did this session EVER hold a real,
     *  client-issued msgid (any `egress_flow` row whose msgid is neither the
     *  empty idless sentinel nor `egress-system`)? Append-only op log → once
     *  proven, always proven (only an operator reset clears it). Used by the
     *  host-id guard so a FOLD that retires the host-id rows cannot demote a
     *  host session back to idless (the view-based check forgets them). */
    egressHasHostMsgid?(sessionId: string): boolean;
    /** 2026-11-27 (row ids): highest rid issued in the flow (0 = none) —
     *  the allocator a turn's diff continues from. Optional: a shim without
     *  rid support diffs from 0 (a single-writer test store). */
    egressStateMaxRid?(sessionId: string): number;
    /** #8716: the msgid a message number (rid) was issued for. rid is one-shot
     *  and the flow is append-only (never physically deleted), so the mapping
     *  is durable even after a fold retires the row from the live view. Lets
     *  the envelope's rid anchor resolve through a fold: rid → msgid → the
     *  block's summary carrier. Returns null when the rid was never issued.
     *  Optional: a shim without it keeps the rid anchor resolving against the
     *  live view only (a retired rid then re-anchors — safe, never a false
     *  resolution); the production UnifiedStore implements it. */
    egressFlowMsgidByRid?(sessionId: string, rid: number): string | null;
    /** Renumber (2026-11-25): the client's raw system (A) from the latest
     *  system row's sysIn (null = not egress-recorded / no A). Optional:
     *  shims without it keep the legacy ext read. */
    egressSystemInput?(sessionId: string): string | null;
    /** #7664 (PR-A): the block-lifecycle ledger (dual-clock tables). Optional
     *  — a store without block tables (test shims) skips ledgering entirely;
     *  the production UnifiedStore implements both. */
    egressBlockView?(sessionId: string): Map<string, EgressBlockSnapshot>;
    egressBlockAppendOps?(sessionId: string, ops: EgressBlockOp[], kstateJson: string | null, nowMs: number): number[];
    /** discussions/8312 (the table-as-input-domain flip): the FOLD write —
      *  the message batch and the block batch in ONE transaction (either
      *  both commit or neither does). Optional: a shim without it keeps the
      *  two-transaction legacy path (flow append, then best-effort block
      *  ledger); the production UnifiedStore implements it. */
    egressAppendFold?(sessionId: string, ops: EgressOp[], baseSeq: number, nowMs: number, block: EgressFoldBlockWrite | null): EgressViewRow[];
    /** KDD #25 (discussions/7735): the minimal identity row for an
     *  egress-on session — landed from the egress seam on every armed turn
     *  (idempotent upsert; self-heals a deleted row on the next turn).
     *  Optional: test shims without it keep running; the production
     *  UnifiedStore implements it (identity row + arm-turn l1 cleanup in
     *  one transaction). */
    ensureEgressIdentity?(input: EgressIdentityInput): void;
    /** #8841: the STORED egress base rid (sessions.egress_base_rid), written on
     *  every envelope ack by buildAck; resolveEgressAuthority caps its swap base
     *  at that rid (a diverged child must not pair its fresh tail onto a parent
     *  row past the fork). #9302: the fork path NO LONGER seeds this — the child's
     *  ledger is physically cut at the fork point (view-prefix membership copy),
     *  so there is no inherited tail for the child's first turn to re-anchor away
     *  from; the child's base stays null until its own first ack. Optional: a shim
     *  without it keeps running (the cap no-ops); the production UnifiedStore
     *  implements it. */
    getEgressBaseRid?(sessionId: string): number | null;
}

/** Input to EgressOpLogStore.ensureEgressIdentity — the column mapping the
 *  lane seam derives from the live Session (mirrors the ingest session-row
 *  mapping in src/storage/ingest.ts:627-655 — the two must not drift). */
export interface EgressIdentityInput {
    sessionId: string;
    /** parent_session_id: the point-fork origin (metadata.derivedFromSessionId); null otherwise. fork_point_seq is never written here (fork path only). */
    parentSessionId: string | null;
    protocol: string | null;
    label: string | null;
    title: string | null;
    hostTitle: string | null;
    /** namespace: the plugin agent (metadata.pluginAgent), 'proxy' otherwise. */
    namespace: string;
    origin: string | null;
    createdAt: number;
    updatedAt: number;
    /** meta_json: the typed identity fields (protocol/label/title/hostTitle/origin + pack fields). */
    metaJson: string;
    /** metadata_json: the sanitized identity keys (see EGRESS_IDENTITY_METADATA_KEYS) — never the full runtime bag. */
    metadataJson: string;
}

/** The only metadata keys the identity row's metadata_json carries. The
 *  rest of the runtime bag is recomputed per request (effectiveConfig,
 *  cacheLedger, outputBudgetHighWater, publicSnapshot*) or is conversation
 *  content that lives in the op log — most notably the #6947 turn-final
 *  reply stashes handoffReply/handoffResponse, each capped at
 *  HANDOFF_REPLY_MAX_BYTES (1.5 MB): those must never land in the identity
 *  row (KDD #25; owner ruling 2026-11-26: the sessions table holds identity
 *  only). */
export const EGRESS_IDENTITY_METADATA_KEYS: readonly string[] = [
    "egressAuthority",
    "pluginAgent",
    "derivedFromSessionId",
    "egressFlowUnreadable",
    "lastModel",
];

/** Reduce a live session metadata bag to the identity-row whitelist:
 *  egressAuthority is always true; whitelisted keys pass through when
 *  defined; everything else is dropped. */
export function sanitizeEgressIdentityMetadata(metadata: Record<string, unknown>): Record<string, unknown> {
    const out: Record<string, unknown> = { egressAuthority: true };
    for (const k of EGRESS_IDENTITY_METADATA_KEYS) {
        if (k === "egressAuthority") continue;
        const v = metadata[k];
        if (v !== undefined) out[k] = v;
    }
    return out;
}

/** #8781 (owner task — server-issued row identity): a U op that is a PURE
 *  h_→r<rid> id migration is NOT a chain-anchor corruption. The chain guard
 *  (recordEgressTurn, below) faults when a declared chain turn's record would
 *  "rewrite or retire existing ledger rows" — the client's view diverged from
 *  the ledger under an anchor the server cannot verify. An id migration is the
 *  opposite case: the row's CONTENT is byte-identical and only the
 *  server-managed id field changed (stampEgressRids rewrote the kernel's
 *  content hash h_ to the flow row id r<rid> — the very identity unification
 *  #8781 mandates). Exempting it keeps an idless chain client working across
 *  the upgrade instead of faulting 400 on every legacy row. Genuine content
 *  drift (bytes differ beyond the id) and client-id changes (the old bytes.id
 *  is not an h_ root) still fault exactly as the 2026-12-10 ruling demands.
 *  #8856: the comparison IGNORES the citation-tag layer — the ledger row
 *  carries its record-time tag while the client's resend rides the clean
 *  wire, so a leading-tag asymmetry is server metadata, never drift (same
 *  rule the swap layer's egressRowsEquivalent applies). */
// #pN part suffix: a migration id may carry the `#pN` suffix of a multi-part
// split element — store.ts persists that form (EGRESS_MINTED_PIN_ID_RE
// accepts `#p\d+`). The shared EGRESS_H_ROOT_RE / EGRESS_R_ROOT_RE are
// base-shape only and are relied on with that narrower meaning at six other
// call sites, so accept the part form here instead of widening them.
const MIGRATION_R_ID_RE = /^r[1-9]\d*(?:#p\d+)?$/;
// #8781/#8949: the transient flow placeholder (`acp_flow`) migrates to the
// flow row id r<rid>; accept the `#pN` part suffix so a multi-part placeholder
// row is exempt too (the base FLOW_PLACEHOLDER_RE has no #pN arm). Legacy —
// post-retirement rows carry "" or r<rid>; the arm stays for placeholder-era
// ledger rows (see isServerIdMigrationU).
const MIGRATION_PLACEHOLDER_ID_RE = /^acp_flow(?:_\d+)?(?:#p\d+)?$/;

function isServerIdMigrationU(op: EgressOp, prev: readonly EgressViewRow[]): boolean {
    if (op.type !== "U") return false;
    const prevRow = prev.find((r) => r.rid === op.rid);
    if (prevRow === undefined) return false;
    let oldObj: unknown;
    let newObj: unknown;
    try {
        oldObj = JSON.parse(prevRow.bytes);
        newObj = JSON.parse(op.bytes);
    } catch {
        return false;
    }
    if (typeof oldObj !== "object" || oldObj === null || typeof newObj !== "object" || newObj === null) return false;
    const oldId = (oldObj as { id?: unknown }).id;
    const newId = (newObj as { id?: unknown }).id;
    // The old id may be a transient flow placeholder (`acp_flow*`) recorded
    // before the rewrite, or "" (the post-retirement birth handle) — both are
    // server-minted identities migrating to the flow row id r<rid>, an
    // identity-only change class that must not fault. (h_ is retired: a
    // residual h_→r<rid> id-only change is still exempt, but via the general
    // isIdRemintU (#9013) below, which covers ANY id-only change.)
    if (typeof oldId !== "string" || (oldId !== "" && !MIGRATION_PLACEHOLDER_ID_RE.test(oldId))) return false;
    if (typeof newId !== "string" || !MIGRATION_R_ID_RE.test(newId)) return false;
    const oldRest = { ...(oldObj as Record<string, unknown>) };
    const newRest = { ...(newObj as Record<string, unknown>) };
    delete oldRest.id;
    delete newRest.id;
    const stripTagLayer = (rec: Record<string, unknown>): Record<string, unknown> => {
        const t = rec.text;
        if (typeof t === "string") rec.text = egressStripLeadingTagText(t);
        return rec;
    };
    return isDeepStrictEqual(stripTagLayer(oldRest), stripTagLayer(newRest));
}

// #9013 (2026-12-21): rid is the SOLE identity — a U whose bytes differ from
// its ledger row ONLY in the `id` field is a RE-IDENTIFICATION, not content
// drift. A fork re-render re-mints the child context's element ids while the
// rid tag (the row's real address, minted at record time) survives — without
// this exemption every armed fork turn hard-fails on the row its own tag
// binds (the issue's exact scenario). Same-id content edits still fault
// (genuine drift); an id change WITH content drift still faults; unparseable
// bytes are NOT exempt (fail the comparison, not the row).
function isIdRemintU(op: EgressOp, prev: readonly EgressViewRow[]): boolean {
    if (op.type !== "U") return false;
    const prevRow = prev.find((r) => r.rid === op.rid);
    if (prevRow === undefined) return false;
    let oldObj: unknown;
    let newObj: unknown;
    try {
        oldObj = JSON.parse(prevRow.bytes);
        newObj = JSON.parse(op.bytes);
    } catch {
        return false;
    }
    if (typeof oldObj !== "object" || oldObj === null || typeof newObj !== "object" || newObj === null) return false;
    const oldId = (oldObj as { id?: unknown }).id;
    const newId = (newObj as { id?: unknown }).id;
    if (typeof oldId !== "string" || typeof newId !== "string" || oldId === newId) return false;
    const oldRest = { ...(oldObj as Record<string, unknown>) };
    const newRest = { ...(newObj as Record<string, unknown>) };
    delete oldRest.id;
    delete newRest.id;
    const stripTagLayer = (rec: Record<string, unknown>): Record<string, unknown> => {
        const t = rec.text;
        if (typeof t === "string") rec.text = egressStripLeadingTagText(t);
        return rec;
    };
    return isDeepStrictEqual(stripTagLayer(oldRest), stripTagLayer(newRest));
}

// #8921 (SOURCE-based): a U op on a ledger row the KERNEL's own emergency
// truncation latch declared it clipped. The kernel records every message it
// clipped into CompressionState.emergencyTruncateLatch ({ref, text}); the server
// maps those refs to rids and passes them down as `truncatedRids`. This check is
// PROVENANCE, not shape — it never inspects the U's bytes (bytes can be forged or
// reshaped; the kernel's latch cannot). A rid the kernel never declared returns
// false → the armed gate faults (fail-closed). Writing the exempt U lets the
// ledger row converge to the clipped bytes: next turn the latch re-clips
// identically and no diff is emitted, so the session self-heals instead of 500-ing.
function isKernelTruncationU(op: EgressOp, truncatedRids: ReadonlySet<number> | undefined): boolean {
    if (op.type !== "U") return false;
    if (truncatedRids === undefined || op.rid === undefined) return false;
    return truncatedRids.has(op.rid);
}

// #9176: PROVENANCE check for the fold's reasoning reclaim — mirrors
// isKernelTruncationU. The kernel's reasoning-blank node declares the refs it
// blanked; the host maps them to rids (m<rid> on the egress plane) and passes
// them down as reasoningBlankRids. A non-system U on a declared rid is the
// kernel's own blanking of an already-booked reasoning row, never client drift.
// Fail-closed: a rid the kernel never declared stays a fault.
function isReasoningBlankU(op: EgressOp, reasoningBlankRids: ReadonlySet<number> | undefined): boolean {
    if (op.type !== "U") return false;
    if (reasoningBlankRids === undefined || op.rid === undefined) return false;
    return reasoningBlankRids.has(op.rid);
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
// Unparseable bytes are NOT exempt (egressRecordBytesContentEq returns
// false) — a corrupt resend still faults loudly.
export function isTagOnlyU(op: EgressOp, prev: readonly EgressViewRow[]): boolean {
    if (op.type !== "U") return false;
    const prevRow = prev.find((r) => r.rid === op.rid);
    if (prevRow === undefined) return false;
    return egressRecordBytesContentEq(prevRow.bytes, op.bytes);
}

// #8856 (owner ruling 2026-12-18): the acp citation tag is minted into the
// RECORDED bytes at record time, from the SAME diff that issued the row's rid
// — tag rid and row rid are one number by construction. This retires the
// serve-time stamper (egress-lane-io stampEgressCitations): it tagged from a
// look-ahead ledgerSeq that a later-inserted turn separator could shift (the
// issue's rid-29/30 off-by-one), exempted every idless row (after #8804 ALL
// rows are idless — the stamping was dead), and never ran on the res paths
// (recordEgressReply / recordEgressGenerationOrphan). The record layer sees
// every lane and every direction.
//
// PREPEND semantics (the retired stamper's R5 rule, kept): the canonical tag
// goes IN FRONT; a foreign leading tag (the model's own imitation, a drift
// window's look-ahead tag) SURVIVES inside the content — content is never
// rewritten, and the FIRST leading tag is the contract (LEADING_ACP_TAG_RE /
// egressDeclaredRid read the first match; stripLeadingRefTag at the swap layer
// loops over the run for exactly this reason).
//
// The system row (sentinel rid 0, raw text bytes, not an addressable message —
// the kernel never mints a citation for it) is exempt, as are D ops (no bytes).

/** Parse an op's bytes as the recorded message object. Anything that is not a
 *  JSON object throws EgressInvariantFaultError — a record path whose bytes
 *  cannot carry the tag contract must fail loudly, never write an untagged
 *  row (owner assertion: a missing tag is a hard error). */
function egressParseOpRecord(sessionId: string, op: Extract<EgressOp, { type: "I" | "U" }>): Record<string, unknown> {
    let parsed: unknown;
    try {
        parsed = JSON.parse(op.bytes);
    } catch {
        throw new EgressInvariantFaultError(
            `egress session=${sessionId}: ${op.type} op on rid ${op.rid} carries bytes that are not JSON — the citation-tag invariant cannot be evaluated (${op.bytes.slice(0, 120)})`,
        );
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        throw new EgressInvariantFaultError(
            `egress session=${sessionId}: ${op.type} op on rid ${op.rid} carries bytes that are not a JSON object — the citation-tag invariant cannot be evaluated`,
        );
    }
    return parsed as Record<string, unknown>;
}

/** Strip EVERY leading citation tag (plus one optional newline after each)
 *  from a text — the content underneath. Deliberately never applied to
 *  recorded bytes (the tag layer is additive, R5): used for tag-aware
 *  comparisons only (orphan retry idempotency, the U-drop's echo silence). */
function egressStripLeadingTagText(text: string): string {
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

/** Two recorded rows' bytes are CONTENT-equal when their JSON objects agree
 *  after every leading citation tag is stripped from the text — the tag layer
 *  (additive, record-time, this server's own) never counts as content drift.
 *  A parse failure on either side is NOT equality (fail the comparison, not
 *  the row). */
function egressRecordBytesContentEq(a: string, b: string): boolean {
    if (a === b) return true;
    let pa: unknown;
    let pb: unknown;
    try {
        pa = JSON.parse(a);
        pb = JSON.parse(b);
    } catch {
        return false;
    }
    if (typeof pa !== "object" || pa === null || Array.isArray(pa)) return false;
    if (typeof pb !== "object" || pb === null || Array.isArray(pb)) return false;
    const normalize = (rec: Record<string, unknown>): Record<string, unknown> => {
        const out = { ...rec };
        const t = out.text;
        if (typeof t === "string") out.text = egressStripLeadingTagText(t);
        return out;
    };
    return isDeepStrictEqual(normalize(pa as Record<string, unknown>), normalize(pb as Record<string, unknown>));
}

/** #8856 (owner ruling 2026-12-18): mint the acp citation tag into every
 *  addressable op's recorded bytes BEFORE the append. Owner assertion 1 (the
 *  flow-table bytes carry a tag) and owner assertion 2 (the tag's rid IS the
 *  row's rid) both hold by construction: the ref derives from op.rid — the
 *  number THIS diff just issued, the same diffEgressView that minted it.
 *  Idempotent: an op whose first leading tag already declares its own rid is
 *  left byte-identical. Tokens are recomputed with buildEgressViewRows' own
 *  chars/4 estimate so the payload's token count matches the stamped bytes.
 *  Exemptions: the rid-0 system row (not addressable) and tool-call rows (their
 *  text IS the wire arguments — tagging would corrupt them on rebuild).
 *  Throws EgressInvariantFaultError on bytes that cannot carry a tag — the
 *  record path never writes an untagged row. */
export function stampEgressOpCitations(sessionId: string, ops: readonly EgressOp[]): void {
    for (const op of ops) {
        if (op.type === "D") continue;
        if (op.rid === 0) continue; // #9013: the system row IS the sentinel rid 0
        if (!Number.isInteger(op.rid) || op.rid < 1) {
            throw new EgressInvariantFaultError(
                `egress session=${sessionId}: ${op.type} op on a non-system row carries non-addressable rid ${op.rid} — every recorded row lands with a citation tag`,
            );
        }
        const rec = egressParseOpRecord(sessionId, op);
        // Owner directive (2026-12-19): a res row's identity is the server
        // rid (`r<rid>`), never a content hash — the h_ fingerprint the
        // reply capture used to carry in bytes.id is rewritten here, the one
        // place where the row's rid is known.
        const dir: "req" | "res" = op.type === "I" && op.direction === "res" ? "res" : "req";
        let resIdRewritten = false;
        if (dir === "res" && typeof rec.id === "string" && rec.id !== `r${op.rid}`) {
            rec.id = `r${op.rid}`;
            resIdRewritten = true;
        }
        // #8856 exemption: a tool-call core's text IS its wire arguments —
        // every wire parser sets it that way (kernel/src/wire/openai.ts emits
        // `arguments: m.text`; the responses/anthropic/google parsers do the
        // same), so tagging it would corrupt the arguments on every
        // serve-from-log rebuild. The kernel's own renderTags policy
        // ("text-plus-tool-result") never tags tool-call cores either. These
        // rows are exempt from owner assertion #1 — called out in the #8856 PR.
        if (rec.contentType === "tool-call") {
            // #9276: the exemption is about TAGGING only — the res id rewrite
            // to r<rid> (owner directive 2026-12-19: "a res row's identity is
            // the server rid, never a content hash") must still PERSIST here.
            // Dropping it left the recorded row with its h_ id, so every echo
            // of the row re-minted a fresh rid at ingress (spent, never
            // recorded → permanent rid holes, #9276). Text stays byte-identical.
            if (resIdRewritten) op.bytes = JSON.stringify(rec);
            continue;
        }
        const text = typeof rec.text === "string" ? rec.text : "";
        const leading = LEADING_ACP_TAG_RE.exec(text);
        // Already canonical: same rid and the right direction. A req tag without
        // a dir attribute (rows recorded before the dir attribute existed) is
        // still canonical — never restamp a frozen row (that would be a U).
        if (leading !== null && refToIndex(leading[1]!) === op.rid && (dir === "req" || leading[0].includes(`dir="res"`))) {
            // #8970: a deferred save pre-stamps the speculative wire tag
            // BEFORE the row exists in the flow -- the canonical-skip keeps
            // the bytes frozen, but the res row's IDENTITY is its rid (2026-
            // 12-19 owner directive): persist the id rewrite even on the skip
            // path, or the pre-stamped row keeps its content-hash id and an
            // echo of it hard-faults (#8953). Text stays byte-identical.
            if (resIdRewritten) op.bytes = JSON.stringify(rec);
            continue;
        }
        const body = leading !== null && refToIndex(leading[1]!) === op.rid ? text.slice(leading[0].length) : text;
        const ref = indexToRef(op.rid);
        const tokens = defaultCountTokens(body) + thinkingTokenValue(rec.thinkingTokens as number | undefined);
        const stampedText = `${acpTag(ref, tokens, classifyType(rec as unknown as CoreMessage), undefined, dir)}\n${body}`;
        op.bytes = JSON.stringify({ ...rec, text: stampedText });
        if (op.type === "I") op.tokens = Math.max(1, Math.ceil(stampedText.length / 4));
    }
}

/** #8856 owner assertion, both halves, checked AFTER the stamp and BEFORE any
 *  write: every addressable op's recorded bytes carry a leading acp tag AND
 *  the tag's rid equals the row's rid. Any violation is a hard error — the
 *  record path regressed or the stamp was bypassed; fail the turn loudly
 *  (500), never write the row. */
export function assertEgressCitationInvariant(sessionId: string, ops: readonly EgressOp[]): void {
    for (const op of ops) {
        if (op.type === "D") continue;
        if (op.rid === 0) continue; // #9013: the system row IS the sentinel rid 0
        const rec = egressParseOpRecord(sessionId, op);
        if (rec.contentType === "tool-call") continue; // arguments payload, not citable text (see stampEgressOpCitations)
        const text = typeof rec.text === "string" ? rec.text : "";
        const leading = LEADING_ACP_TAG_RE.exec(text);
        const declared = leading === null ? undefined : refToIndex(leading[1]!);
        if (declared !== op.rid) {
            throw new EgressInvariantFaultError(
                `egress session=${sessionId}: ${op.type} op on rid ${op.rid} violates the citation-tag invariant (owner assertion, issue #8856: the flow-table bytes must carry an acp tag whose rid equals the row's rid) — declared rid ${declared === undefined ? "NONE" : declared} ≠ row rid ${op.rid}`,
            );
        }
    }
}

/** Record this turn's outbound conversation view as sparse ops. `prev` is
 * this turn's starting point — the previous turn's view when present,
 * otherwise a one-shot hydrate from the tables (owner ruling 7439-3: the
 * tables are the only state; there is no long-lived in-memory view cache).
 * The append, the in-place apply to the materialized live view (7773 —
 * there is no compaction step: the flow keeps every row forever) and the
 * guard against a log that moved since `baseSeq` was read are ONE
 * transaction (egressAppendTurn). Any EgressStateCorruptError /
 * EgressConcurrentWriteError propagates — the caller handles it per the
 * degrade ladder (no fuzzy fallback, KDD discipline).
 *
 * Returns the STAMPED view — the replay of the log as the tables now hold
 * it, whose rows carry their rids (2026-11-28: the rids ARE the message
 * numbers — the model-visible tag is "m" + rid, derived at render time;
 * nothing numbers a message anywhere else). The client-built `next` is
 * diff input only. `baseSeq` belongs with a caller-supplied `prev` (the
 * op_seq that view was read at); without it the guard is off
 * (single-writer callers).
 *
 * #9609 (owner ruling — 记录函数只负责记录,增删改由上游精确下发): this entry
 * is now the PLANNER leg — the decision half of the old recordEgressTurnCore
 * (view build, separator gate, echo reconciliation, I/U/D dispatch, chain
 * guard, tag-only-U filter) lives here; the record leg ({@link recordEgressTurn})
 * records + detects only. planEgressTurn + recordEgressTurn together are the
 * old recordEgressTurn. The dead `refMap` field is dropped.
 */
export type EgressTurnPlanArgs = {
    store: EgressOpLogStore;
    sessionId: string;
    prev: EgressViewRow[] | undefined;
    /** op_seq `prev` was read at (enables the moved-log guard). */
    baseSeq?: number;
    conversation: readonly EgressSourceMsg[];
    systemText: string | undefined;
    /** #9275: the client's RAW system (A) for this turn — what the system
     *  row's `sys_in` carries (the sticky copy the pf-lane delta arm and the
     *  incremental lane read back as the client's system, NOT the assembled
     *  outbound). Omitted = legacy single-text stamp (`sys_in` = systemText,
     *  callers that do not hold the split). `""` is a DECLARED no-system:
     *  `sys_in` is left unwritten, never overwritten with the assembled text. */
    systemInput?: string;
    nowMs: number;
    /** #7664 (PR-A): when present (the egress-on latch is set), the
     *  in-memory kernel block set is diffed into the block ledger AFTER the
     *  flow append — the unified-leg recorder's twin, which egress-on
     *  sessions never run (their unified ingest is frozen). */
    blockLedger?: EgressBlockLedgerInput;
    /** #8098 (owner ruling 2026-12-02): the HARD gates run ONLY for armed turns.
     *  Since the #8880 single-channel flip only the plugin lane arms (plane on,
     *  not a side request). #8908: the structural diff is gone — every normal
     *  turn (armed or not) records via the per-row rid upsert (no D), so the
     *  ONLY hard gate left is the armed U-check (accepted bytes frozen except
     *  the system row). Side requests, the anonymous proxy/idless lane and the
     *  internal fallback lanes stay unarmed → they skip that U-check and record
     *  the U; the rollout gate is install-global and must not brick them.
     *  (#8908 item-4: the old "permissive diff" fallback for these lanes is
     *  retired — there is no separate idle-lane diff branch left to clear.) */
    armed?: boolean;
    /** #8098: this turn is a REANCHOR (envelope cmd=create — the client's
     *  fresh truth after a reanchor/retry). #9298: an UNTAGGED create retires the
     *  prior round's rows via an explicit D+range (buildCreateReanchorOps) and
     *  re-enters fresh; a rid-TAGGED create keeps cited rows' identity via the
     *  bind-based pass (buildFoldOps). A fork child's first turn no longer
     *  re-anchors — #9302 cuts the child's egress ledger at the fork point, so
     *  there is no inherited tail to retire. */
    reanchor?: boolean;
    /** #9301: this turn is a RECONCILE — the client's anchor was BEHIND the last
     *  anchor the server issued (a reply's delivery was lost) and is being served
     *  from the client's anchor. `reconcileAnchorRid` is that anchor; the record leg
     *  retires ONLY the orphan rows booked after it (buildReconcileOps) and keeps the
     *  prefix the client still holds, instead of a whole-round re-anchor that would
     *  drop the prefix. Set together with reanchor=true (which exempts the chain guard
     *  and arms the D-gate). */
    reconcileAnchorRid?: number;
    /** #8908 pt 3: this record is the COMPRESS FOLD booking (plugin.ts books the
     *  fold into the flow at compress time, atomically with the eg block
     *  ledger). The fold is the ONE writer that retires rows, so it keeps
     *  diffEgressView's full diff — the D-run (retired cells) + the fresh summary
     *  I — instead of the normal path's no-D per-row upsert. U is never produced
     *  by the fold (only a bytes change turns an I into a U, and compress re-renders
     *  the summary carrier, it does not rewrite live rows). */
    fold?: boolean;
    /** #9021: this record is the INCREMENTAL-RESEND arm (#8966) re-recording
     *  the session's own ledger seed rows — skip the fork cutoff like the fold
     *  (the ack watermark lags a raw-client resend that never acks). */
    incrementalResend?: boolean;
    /** 2026-12-10 (owner ruling — previous_response_id as identity anchor): the
     *  caller declares this turn a CHAIN turn — the responses lane passes it
     *  when the body carries a non-empty previous_response_id, i.e. the client
     *  states the turn continues a response this server cannot resolve (no
     *  response-id registry exists; upstream resp ids are never persisted).
     *  When such a turn's diff would rewrite or retire existing rows
     *  (non-system U / any D), the declaration is unverifiable AND the record
     *  corrupts the ledger (tail-only vs full history — the permissive diff
     *  cannot tell "append" from "my history is now only this tail"): throw
     *  EgressChainAnchorError before any write. Clean full resends (I-only
     *  diffs, system-text churn) are unaffected. */
    chainDeclared?: boolean;
    /** #8921 (source-based): the set of ledger rids the KERNEL's own
     *  emergency-truncation latch (session.state.emergencyTruncateLatch)
     *  declared it clipped this session. The server maps the latch refs
     *  (m<ledgerSeq> = m<rid> on the egress plane) to rids and passes them in.
     *  A non-system U on one of those rids is server-side rendering, not client
     *  drift, and is exempt from the armed U-gate — by PROVENANCE (the kernel
     *  said it clipped this row), never by inspecting the bytes. Fail-closed:
     *  a rid the kernel never declared stays a fault. */
    truncatedRids?: ReadonlySet<number>;
    /** #9176: the set of ledger rids the KERNEL's reasoning-blank node declared
     *  it blanked in this compress (fold). The fold booking maps the kernel's
     *  declared refs (m<rid> on the egress plane) to rids and passes them in; a
     *  non-system U on one of those rids is exempt from the armed U-gate by
     *  PROVENANCE (the kernel blanked it), never by inspecting the bytes.
     *  Fail-closed: a rid the kernel never declared stays a fault. */
    reasoningBlankRids?: ReadonlySet<number>;
    /** #8970 (deferred req booking — the issue's final rule: book the req
     *  only at res done): when present (and the turn is not a compress fold),
     *  the append does NOT run at prepare time. The fully-computed batch
     *  (ops + CAS baseSeq + diff base) is handed to the callback — the caller
     *  buffers it as the session's pending turn (src/server/egress-pending.ts)
     *  — and the PROJECTED view (the replay the append would have produced)
     *  is returned in its place, so the outbound rebuild consumes it exactly
     *  like a stamped view. The batch lands in the flow when the turn's res
     *  reaches done (the caller flushes from save()); an interrupted turn
     *  never lands, and a restart drops the in-memory buffer with the
     *  process. The compress fold (fold:true) is never deferred: the
     *  compression already happened and its booking must not be rollbackable. */
    deferTo?: (batch: {
        ops: EgressOp[];
        baseSeq: number | undefined;
        nowMs: number;
        prev: EgressViewRow[];
        ledger: EgressBlockLedgerInput | undefined;
        projected: EgressViewRow[];
    }) => void;
};

/** #9609 (owner ruling — "记录函数只负责记录,增删改由上游精确下发"): the
 * pure RECORD leg's input — {@link planEgressTurn}'s output. Nothing here is
 * derived from the conversation: the view, the diff, the dispatch all happen
 * upstream; what lands here are resolved facts the caller hands down. */
export type EgressRecordArgs = {
    store: EgressOpLogStore;
    sessionId: string;
    /** This turn's starting point — the planner resolved it (the caller's
     *  `prev`, or the one-shot hydrate from the tables). The record leg
     *  never re-reads. */
    prev: EgressViewRow[];
    /** The op_seq `prev` was read at (enables the moved-log guard). */
    baseSeq?: number;
    /** The conversation view — the planner built it; the record leg passes it
     *  to the armed invariants (the #9591 frozen block) and nothing else. */
    next: EgressViewRow[];
    /** The sparse I/U/D ops to write — the planner computed them. The record
     *  leg writes exactly these; it never re-derives them. */
    ops: EgressOp[];
    nowMs: number;
    /** The assembled outbound system text — the sys_in fallback stamp
     *  (#9275): the system row carries `systemInput ?? systemText`. */
    systemText: string | undefined;
    /** #9275: the client's RAW system (A) — the sticky `sys_in` copy. Full
     *  contract: EgressTurnPlanArgs.systemInput. */
    systemInput?: string;
    /** #8098: armed turns run the frozen hard gates (see the CALL block in
     *  recordEgressTurnCore — #9591, bytes frozen). */
    armed?: boolean;
    /** #8098: this turn is a REANCHOR (the frozen U-gate's reanchor shape). */
    reanchor?: boolean;
    /** #7664 (PR-A): the in-memory kernel block set, diffed into the block
     *  ledger after the flow append. */
    blockLedger?: EgressBlockLedgerInput;
    /** #8921: kernel-declared truncated rids — U-gate provenance exemption. */
    truncatedRids?: ReadonlySet<number>;
    /** #9176: kernel-declared reasoning-blanked rids — U-gate provenance exemption. */
    reasoningBlankRids?: ReadonlySet<number>;
    /** #8908 pt 3: compress-fold booking — exempts the defer flush (a fold's
     *  booking must not be rollbackable). */
    fold?: boolean;
    /** #8970 (deferred req booking): when present (and the turn is not a
     *  fold), the append does NOT run — the batch is handed to the callback
     *  and the PROJECTED view returned instead. Full contract:
     *  EgressTurnPlanArgs.deferTo. */
    deferTo?: (batch: {
        ops: EgressOp[];
        baseSeq: number | undefined;
        nowMs: number;
        prev: EgressViewRow[];
        ledger: EgressBlockLedgerInput | undefined;
        projected: EgressViewRow[];
    }) => void;
};

/** #9609 (owner ruling — "记录函数只负责记录,增删改由上游精确下发"): the
 * DECISION leg — the whole "which rows get added / deleted / updated"
 * computation, moved here from the old recordEgressTurnCore: hydrate
 * `prev`, build the view, run the separator gate + echo reconciliation,
 * dispatch I/U/D (reconcile / reanchor / fold / upsert), enforce the chain
 * guard, drop tag-only U. Writes NOTHING — returns the resolved record-leg
 * input for {@link recordEgressTurn}. */
export function planEgressTurn(args: EgressTurnPlanArgs): EgressRecordArgs {
    const { store, sessionId, conversation, systemText, nowMs } = args;
    let prev = args.prev;
    let baseSeq = args.baseSeq;
    if (prev === undefined) {
        // Cursor first, view second: a writer landing in between makes the
        // guard refuse this turn instead of stacking ops on a moved log.
        baseSeq = store.egressStateMaxSeq(sessionId);
        prev = store.egressStateView(sessionId);
    }
    // #8804: the #8098/#8514 re-base guard (h_ 400 on a host-id ledger) is
    // retired with the pin mechanism — it protected the dual-identity system
    // (client msgid pinned onto rows vs server rid). Row identity is the rid
    // alone now; buildEgressViewRows demotes hash ids to the "" sentinel.
    const next = buildEgressViewRows(conversation, systemText);
    // #9121 (owner directive 2026-12-22): the flow table stores REAL HISTORY
    // ONLY. The Responses ordering repair's turn separators (acp_turn_sep_*)
    // are OUTBOUND-ONLY markers (src/turn-separator.ts: "exclude them
    // everywhere coverage is stored or compared"); their ids are per-turn
    // position numbers that reset to _1 every round, so recording them booked
    // the same id under a fresh rid every turn — rid inflation, #9029
    // collisions, ts drift. This seam is the one gate every REQUEST-
    // conversation write funnels through (the generation-side direct appends
    // — orphan bytes, res-tag mints, handoff batches — carry only
    // server-produced output, which never contains separators): a separator
    // row reaching here is a caller bug — throw loudly (rule 0, no silent
    // booking), never write.
    for (const row of next) {
        if (isResponsesTurnSeparatorId(row.msgid)) {
            throw new EgressInvariantFaultError(
                `egress record refused: turn separator row ${row.msgid} reached the flow writer — ` +
                `ordering separators are OUTBOUND-ONLY (src/turn-separator.ts); the caller must ` +
                `strip them (withoutTurnSeparators) before recordEgressTurn (#9121)`,
            );
        }
    }
    // #8953 identity-only reconcile: absorb a resend onto its ledger row by rid
    // ONLY (leading rid tag or r<rid> bytes.id, content as confirmation). An h_
    // id or an identity-less row is a hard fault — no content-guessing fallback.
    reconcileEchoedOrphans(sessionId, prev, next);
    // #8767 (owner ruling 2026-12-17): the ledger freeze (applyEgressFreeze)
    // is retired — row identity is the rid alone. The diff's rid-first pass
    // (#8774) + structural matching locate the rows; the no-U contract below
    // drops any non-system U a drifted resend would produce. Nothing is
    // paired or frozen before the diff anymore.
    // ridHighWater: row ids (2026-11-28: = message numbers) continue from
    // the flow's MAX(rid) — ids never reuse, a retired row's rid stays
    // spent forever, and an I takes a FRESH number above every number ever
    // issued — the old cited-number collision class is impossible.
    // #8774: rid-first identity. A reanchor (create) turn that declares NO row
    // identities retires every existing row and enters the create's rows fresh;
    // a turn whose rows carry rid tags keeps their identity (tagged rows keep
    // their rid, rows the create does not cite retire via the D-run).
    // #8908: the record leg's per-row upsert REPLACES diffEgressView's full
    // structural diff on the NORMAL (non-reanchor) path. Each next row binds to
    // its prev counterpart BY RID ALONE (the leading acp tag's declared rid,
    // else the server-issued r<rid> the ingress leg stamped onto the row); a
    // bound row whose bytes changed emits U, an unbound row enters fresh (I)
    // above the frontier with a dense/monotonic/never-reused rid. NO D is ever
    // emitted here — a row the client trimmed simply leaves the next view and
    // is NEVER traversed, so the old D-gate's "the client deleted history it
    // was told to keep" fault (#8098) is retired with it (issue #8908 pt 5).
    // Retirement (D) is produced ONLY by the compress fold (#8896). The rid
    // allocation + the two binding guards (#8841 direction, #8841 fork cutoff —
    // #9013 retired msgid agreement: the rid IS the identity). NOTE (#9021):
    // this upsert path binds RID-FIRST (r.rid ?? r.declaredRid — the server
    // stamp is the sole numbering authority, #9030), whereas diffEgressView
    // (the reanchor/fold path) stays TAG-FIRST (r.declaredRid ?? r.rid — client
    // tag rows on reanchor genuinely carry no server rid). The two therefore no
    // longer mirror exactly for rows carrying both rids; the incremental arm
    // (#8966) records through upsert, so #9021's bind divergence is fixed there.
    // diff's tag-first bind is deliberate and out of #9021's scope.
    //
    // #9298 (owner ruling 2026-12-25): the general structural-diff engine
    // (diffEgressView) is REMOVED. Retirement is now explicit and shaped by the
    // caller's knowledge of WHY a round retires rows:
    //  - CREATE / REANCHOR (envelope cmd=create), UNTAGGED (no next row declares
    //    a rid): a fresh truth — the caller KNOWS it retires the whole prior
    //    round, so buildCreateReanchorOps emits ONE explicit D+range over the
    //    non-system prev rows and enters the create's rows fresh. No structural
    //    diff; the system carrier (rid 0) is never in the retired span (#9275).
    //  - CREATE / REANCHOR, rid-TAGGED (a next row declares a rid): cited rows
    //    keep their identity — only the bind-based pass expresses that, so it uses
    //    buildFoldOps (the former diffEgressView, now system-row-exempt).
    //  - COMPRESS FOLD booking (args.fold, the test-only view path): the ONE
    //    writer that retires covered cells uses buildFoldOps. The production
    //    compress fold is recordEgressFoldDelta → buildFoldDeltaOps (id-space),
    //    which never touched the view diff.
    //  - every other round: the no-D per-row upsert below.
    // A fork child's FIRST turn no longer re-anchors: #8908's forkReanchorPending
    // mark (and the retire-all D-run it drove) is removed with the diff engine —
    // that retire-all was the #7658 T2 prefix-loss source (it dropped the child's
    // untagged prefix). The child's first turn is now an ordinary upsert. #9302:
    // the fork itself CUTS the child's egress ledger at the fork point (view-prefix
    // copy of the parent's state up to the branch), so the child never inherits the
    // parent's post-branch tail — there is no tail to retire, and the first turn
    // binds the inherited prefix by rid and appends the branch fresh.
    const reanchor = args.reanchor === true;
    // #8908: the #8841 fork cutoff (sessions.egress_base_rid = the client ack
    // watermark) guards CLIENT binds — a fork child must never bind a fresh row onto
    // a post-fork-point occurrence. The COMPRESS FOLD BOOKING is not a client bind:
    // it is the server re-recording the session's OWN folded view, binding the
    // survivors (head/tail) by rid and retiring the covered cells. Applying the ack
    // cutoff here would reject any survivor whose rid sits above the ack (the tail,
    // after a fold) and re-mint it to a fresh rid — which the snapshot filter then
    // drops, losing the tail. So the fold binds by rid ALONE, with no cutoff.
    // #9021: the incremental-resend arm (#8966) re-records the session's OWN
    // ledger seed rows; like the compress fold it binds by rid alone with no
    // fork cutoff (the ack watermark lags a raw-client resend that never acks).
    const matchCutoffRid = (args.fold === true || args.incrementalResend === true) ? undefined : (store.getEgressBaseRid?.(sessionId) ?? undefined);
    const ridHigh = store.egressStateMaxRid?.(sessionId) ?? 0;
    // Untagged create = force-retire (no next row carries a declared rid); a tagged
    // create keeps cited rows' identity and takes the bind-based pass. Mirrors the
    // force-retire test in src/server/egress-lane-io.ts (#9298).
    const createIsUntagged = !next.some((r) => r.msgid !== EGRESS_SYSTEM_MSGID && r.declaredRid !== undefined);
    // #9301: a RECONCILE turn retires ONLY the orphan band (the rows booked after the
    // client's stale anchor) and keeps the prefix — an explicit, caller-shaped retire,
    // checked BEFORE the reanchor/fold/upsert paths. It sets reanchor=true too, which
    // exempts the chain-anchor guard below — a reconcile is a server-side repair of a
    // lost delivery, not a client-driven chain record. (The D-gate that once keyed on
    // reanchor was retired in #8908; reconcileAnchorRid must be tested first.)
    const ops: EgressOp[] = args.reconcileAnchorRid !== undefined
        ? buildReconcileOps(prev, next, ridHigh, args.reconcileAnchorRid)
        : reanchor
            ? (createIsUntagged
                ? buildCreateReanchorOps(prev, next, ridHigh)
                : buildFoldOps(prev, next, ridHigh, { matchCutoffRid }))
            : args.fold === true
                ? buildFoldOps(prev, next, ridHigh, { matchCutoffRid })
                : upsertEgressRows(prev, next, ridHigh, { matchCutoffRid });
    // 2026-12-10 (owner ruling — previous_response_id as identity anchor): the chain
    // anchor guard. A declared chain turn whose record diff would rewrite or
    // retire existing rows fails HERE — atomically, before any write, nothing
    // recorded — with the same 400-class treatment as the re-base guard above
    // (recovery: resend the full input without previous_response_id; the WS
    // lane's existing contract). The system row is exempt: its U is a
    // controlled update (the armed gate's only allowed U), never corruption.
    // Precedes the armed gate: this precise 400-class fault supersedes the
    // invariant assertion's 500 for the chain-declaration case.
    // #8774 (review B Minor-1): a REANCHOR turn is exempt. reanchor=true
    // means the diff is a server-side re-anchor, not a client-driven
    // tail-only chain record. The reanchor kind that reaches record with a
    // non-empty prev is the create bootstrap's internal re-prepare rounds
    // (the create fence serializes genuine creates under the session lock,
    // and a mid-session create faults envelope_create_not_first before
    // record). Round 1 of such a turn was never served, so retiring its
    // rows cannot break the client's chain view — and the guard's recovery
    // ("resend without previous_response_id") is unactionable on a create
    // anyway (the fence rejects the resend). Pre-fix, a create carrying
    // previous_response_id whose payload needed a preflight fold faulted 400
    // chain_anchor_unresolved on the in-pipeline re-prepare's force-retire
    // D-run — a false positive this PR introduced. The reachable re-prepare
    // is runPrepare(true) (the #5974 corrective probe / fold rebuild in
    // src/server.ts — isReprepare=true bypasses the create fence); since
    // #8784 the overflow-refold re-run carries isReprepare=true too (the
    // runPreparedPipeline thread in src/server/handle.ts), re-injecting its
    // envelope so record sees the client id channel — pre-fix the re-run ran
    // envelope-less and faulted envelope_required at record (the create fence
    // was never the blocker; with env undefined the fence block is skipped).
    // Client-driven chain
    // turns (reanchor=false) still fault exactly as the 2026-12-10 ruling
    // demands. #8921: the kernel's own emergency-truncation clip is exempt
    // from the U clause here exactly as it is at the armed gate below —
    // server-side rendering, not client drift; blocking it would reproduce
    // the permanent-500 loop on chain-declared sessions (the guard's
    // recovery advice does not stop the latch from re-clipping next turn).
    if (
        args.chainDeclared === true
        && args.reanchor !== true
        && ops.some((op) => op.type === "D" || (op.type === "U" && op.rid !== 0 && !isServerIdMigrationU(op, prev) && !isIdRemintU(op, prev) && !isTagOnlyU(op, prev) && !isKernelTruncationU(op, args.truncatedRids) && !isReasoningBlankU(op, args.reasoningBlankRids)))
    ) {
        throw new EgressChainAnchorError(
            `previous_response_id chain declaration unverifiable (no response-id registry exists server-side) and recording this turn would rewrite or retire existing ledger rows (session ${sessionId}) — the ledger is NOT re-based on a chain tail; nothing was recorded, recovery is to resend the full input without previous_response_id`,
        );
    }
    // Non-system U handling (ruling 2026-12-18, egress rid-only): the
    // unconditional drop is GONE — a diff-produced U is WRITTEN like any other
    // op. Armed lanes reject a non-system U upstream (assertEgressOpsInvariants
    // throws EgressInvariantFaultError: accepted bytes are frozen); record-only
    // lanes record it. The system row (rid 0) is the designed cache-anchor
    // refresh and is never an error.
    // #8856 echo shape: a U whose bytes are CONTENT-equal to the ledger row —
    // only the tag layer differs (the client echoes the clean wire; the ledger
    // row carries its record-time citation tag) — is the EXPECTED echo shape,
    // not drift. Writing it is a pure no-op (stampEgressOpCitations below
    // re-mints the same tag), so it is dropped here to keep the batch clean and
    // to keep it from tripping the armed U-check. Real content drift is NOT
    // dropped: it reaches the armed gate (throw) or record-only (written), per
    // ruling ①. A pure h_→r<rid> id migration is also not content-equal, so it
    // survives to the armed gate, where isIdRemintU exempts it (#9013).
    ops.splice(0, ops.length, ...ops.filter((op) => !isTagOnlyU(op, prev)));

    return {
        store,
        sessionId,
        prev,
        baseSeq,
        next,
        ops,
        nowMs,
        systemText,
        systemInput: args.systemInput,
        armed: args.armed,
        reanchor: args.reanchor,
        blockLedger: args.blockLedger,
        truncatedRids: args.truncatedRids,
        reasoningBlankRids: args.reasoningBlankRids,
        fold: args.fold,
        deferTo: args.deferTo,
    };
}

/** #9609: the pure RECORD leg — record + detect ONLY. It writes the ops the
 * upstream planner ({@link planEgressTurn}) handed down verbatim: stamp the
 * citation invariants, run the armed gates (FROZEN — #9591), stamp ts/sys_in,
 * then append (or defer the batch). No view build, no diff, no filter —
 * nothing is derived from the conversation.
 *
 * Returns the STAMPED view — the replay of the log as the tables now hold it,
 * whose rows carry their rids (2026-11-28: the rids ARE the message numbers —
 * the model-visible tag is "m" + rid, derived at render time). */
export function recordEgressTurn(args: EgressRecordArgs): EgressViewRow[] {
    return recordEgressTurnCore(args);
}

/**
 * #9232 (turn-delta half): the per-turn recording entry — the DELTA contract.
 *
 * Same pipeline as recordEgressTurn (separator gate, echo reconciliation,
 * chain guard, citation invariant, the armed U-gate with its provenance
 * exemptions) AND the armed full-duplicate-write assertion: 2026-12-27
 * (owner directive) removed the `if (!deltaMode)` gate that #9232 used to
 * exempt this entry from assertNoFullDuplicateWrites. The assertion now runs
 * on every armed record, the delta path included — no bypass.
 */
export function recordEgressTurnDelta(args: EgressRecordArgs): EgressViewRow[] {
    return recordEgressTurnCore(args);
}

function recordEgressTurnCore(args: EgressRecordArgs): EgressViewRow[] {
    const { store, sessionId, prev, next, ops, nowMs, systemText, baseSeq } = args;

    // #8856 (owner ruling 2026-12-18): mint the citation tag into the batch's
    // recorded bytes and assert the owner's two invariants BEFORE any write —
    // the tag's rid IS this diff's rid (the issue's stamped-vs-recorded
    // off-by-one is impossible by construction), and every addressable row
    // lands tagged (req, res, orphans, separators alike). Both fault paths
    // throw before egressAppendTurn runs — nothing is written.
    stampEgressOpCitations(sessionId, ops);
    assertEgressCitationInvariant(sessionId, ops);
    // #8098: armed turns hard-assert the op batch BEFORE anything is written
    // (a non-system U is rejected — the restored U check at the top of
    // assertEgressOpsInvariants; D only fold-or-reanchor / h_ never into a
    // host-id session). A fault throws here and egressAppendTurn never runs.
    // FROZEN-EGRESS-DUPWRITE:CALL:BEGIN
    // Owner directive 2026-12-27 (#9590/#9591): this block is FROZEN - 这里不能改,
    // 坚决不能动. Do not re-gate, skip, relocate, or bypass the assertion inside
    // it; scripts/egress-dupwrite-guard.mjs hash-pins the exact bytes (not even
    // whitespace). See AGENTS.md "Egress duplicate-write assertion freeze".
    if (args.armed) {
        // #9013: the #8439 compress-residue probe is RETIRED with it — the
        // D-gate it fed was retired in #8908 (the parameter was already dead
        // in the gate body), and the gate's system-U exemption now keys on
        // the sentinel rid 0 instead of the msgid constant.
        assertEgressOpsInvariants(sessionId, prev, next, ops, args.reanchor === true, args.blockLedger, args.truncatedRids, args.reasoningBlankRids);
        // 2026-12-22 (owner ruling): pure full-duplicate-write assertion.
        // 2026-12-27 (owner directive): the `if (!deltaMode)` gate (#9232) is
        // REMOVED — the assertion runs on EVERY armed record, the delta path
        // included. Do not re-gate it, do not skip it: no bypass.
        assertNoFullDuplicateWrites(prev, next, args.reasoningBlankRids);
    }
    // FROZEN-EGRESS-DUPWRITE:CALL:END
    // #7577 D3: stamp the first-observed wall clock on each I row BEFORE the
    // append — writeOps persists op.ts into the I row's payload. A msgid is
    // inserted exactly once (kernel ids are one-shot), so the I row IS the
    // message's birth: ts is fixed at first observation and spine rows inherit
    // it through the replay. (#9332: row.ts is the LEDGER clock — flow
    // ordering and spine inheritance only. tsStamps is NOT derived from it;
    // the kernel's stamp node re-fills stamps from each message's own frozen
    // bytes.ts on the first compress pass, so the two clocks never meet.)
    for (const op of ops) if (op.type === "I" && op.ts === undefined) op.ts = nowMs;
    // #9275 (restores the 2026-11-25 renumber's contract): the system row
    // carries TWO texts — `bytes` = the assembled outbound (client system +
    // server blocks; what the wire renders), `sys_in` = the client's RAW
    // system (the sticky copy the pf-lane / incremental-lane consumers read
    // back). Callers that hold the split pass systemInput; single-text callers
    // keep stamping the assembled text. A declared "" leaves sys_in unwritten.
    const sysInText = args.systemInput ?? systemText;
    if (sysInText) for (const op of ops) if ((op.type === "I" || op.type === "U") && op.rid === 0) op.sysIn = sysInText;
    // #8970 (deferred req booking): when the caller armed a defer (and this
    // is not a compress fold — the fold's booking must never be rollbackable,
    // the compression already happened), the append does NOT run: the
    // fully-computed, fully-stamped batch is handed to the callback (buffered
    // as the session's pending turn — src/server/egress-pending.ts) and the
    // PROJECTED view — the replay the append would have produced — is returned
    // in its place, so the outbound rebuild consumes it exactly like a stamped
    // view. The batch lands in the flow at res-done (the caller flushes it
    // from save()); an interrupted turn never lands, and a restart drops the
    // in-memory buffer with the process.
    if (args.deferTo !== undefined && args.fold !== true) {
        const projected = ops.length === 0 ? prev : egressReplay(prev, ops, sessionId);
        args.deferTo({ ops, baseSeq, nowMs, prev, ledger: args.blockLedger, projected });
        return projected;
    }
    // rule 0 / #9061 (re-review nit-3): the NON-deferred booking path. A recording
    // write failure here (e.g. EgressBlockCorruptError from a corrupt carry-forward
    // batch via computeFoldBlockPlan) must be marked so the dispatch funnel answers
    // it with egress attribution — never a generic, misattributed 502. The deferred
    // path (save()'s flush) marks at its own catch in handoff-response.ts. CAS
    // (EgressConcurrentWriteError) is the benign deferred-booking signal, not a
    // recording fault — exempt (matches the save() catch's exemption). The mark is
    // eg-gated like every other mark site (handoff-response.ts save()/fallback
    // catches, egress-lane-io.ts reply-record catch), preserving the funnel's
    // invariant that the marker is only ever set inside eg-mode catches; non-eg
    // keeps its best-effort legacy behavior and the mark is not set.
    try {
        return appendEgressTurnBatch({ store, sessionId, ops, baseSeq, nowMs, prev, ledger: args.blockLedger });
    } catch (err) {
        if (egressPlaneGateOn() && !(err instanceof EgressConcurrentWriteError)) markEgressRecordingFault(err);
        throw err;
    }
}

/** #9232: fold-delta declarations → ledger ops. The mapper mirrors
 *  diffEgressView's op SHAPES and ORDER exactly — D-runs in prev-view
 *  order (consecutive deleted rows merge), then U in output order, then I
 *  in output order with fresh rids dense above the frontier — so replaying
 *  the produced ops over `prev` lands the same view the old full
 *  re-render's diff would have produced. The delta IS the product; no full
 *  view is ever built (owner ruling 2026-12-24, #9232: 从根源断绝全量产出,
 *  not 全量产出后截取增量). Ground truth: tests/egress-fold-delta-9232.test.ts
 *  pins ops-equivalence against diffEgressView(prev, re-rendered view).
 *  #9570 DELIBERATE DIVERGENCE: a prev row with NO foldSrc counterpart is
 *  NOT retired — only the kernel's explicit deletedIds declarations retire a
 *  row (the old path retired excluded rows by absence from the re-rendered
 *  view; see the foldSrcIds comment below). */
export function buildFoldDeltaOps(args: {
    sessionId: string;
    prev: EgressViewRow[];
    /** The fold's input view (egressOpLogSource output) — the id space the
     *  kernel's delta declarations live in. EgressSourceMsg (the recorder's
     *  own message shape) — the kernel's CoreMessage delta output is
     *  assignable to it. */
    foldSrc: readonly EgressSourceMsg[];
    deletedIds: readonly string[];
    inserted: ReadonlyArray<{ afterId: string | null; message: EgressSourceMsg }>;
    updated: ReadonlyArray<{ id: string; message: EgressSourceMsg }>;
    ridHighWater: number;
}): EgressOp[] {
    const deletedIdSet = new Set(args.deletedIds);
    // The fold's input id space (egressOpLogSource output). A prev row maps
    // to a foldSrc row by id: flow rows were re-keyed to `r<own rid>` by
    // stampFlowNumbers, carriers keep their msgid. A prev row with NO
    // foldSrc counterpart was EXCLUDED from the fold input (client-id rows,
    // un-echoed captures) — #9570: exclusion is NOT retirement. Such rows
    // were never part of the fold's input, so the kernel declared nothing
    // about them. The old path retired them by absence from the re-rendered
    // view, which killed rows the client had not echoed back yet — a compress
    // tool-call row mid-flight died while its receipt was still in flight,
    // breaking the [tool_call, tool_result] pair and making the upstream model
    // re-send the compress call forever. Only an explicit deletedIds
    // declaration retires.
    const foldSrcIds = new Set(args.foldSrc.map((m) => m.id));

    // rid frontier — max(highWater, max prev rid). diffEgressView RENUMBERS
    // a prev row missing a rid (mutating the view); the delta mapper CANNOT —
    // a rid is the ledger's identity and a silent renumber would retire or
    // rewrite the wrong row (rule 0: loud). A store view never carries an
    // invalid rid (egressReplay validates every I rid ≥ 1), so this throws.
    let rid = Math.max(args.ridHighWater, 0);
    const prevByRid = new Map<number, EgressViewRow>();
    const prevByMsgid = new Map<string, EgressViewRow>();
    for (const r of args.prev) {
        if (r.msgid === EGRESS_SYSTEM_MSGID) continue;
        if (typeof r.rid !== "number" || r.rid < 1) {
            throw new EgressIdentityFaultError(
                `fold delta: prev row "${r.msgid}" carries no valid ledger rid — the store view is corrupt; refusing to map a delta against it`);
        }
        if (r.rid > rid) rid = r.rid;
        if (!prevByRid.has(r.rid)) prevByRid.set(r.rid, r);
        if (!prevByMsgid.has(r.msgid)) prevByMsgid.set(r.msgid, r);
    }

    // id → prev row. Flow rows were re-keyed to `r<own rid>` by
    // stampFlowNumbers, so the full id matches EGRESS_R_ROOT_RE and the rid
    // resolves directly; carriers keep their msgid as id. Lookup order:
    // msgid first (exact), then r-root parse.
    const resolvePrevRow = (id: string): EgressViewRow => {
        const byMsgid = prevByMsgid.get(id);
        if (byMsgid !== undefined) return byMsgid;
        if (EGRESS_R_ROOT_RE.test(id)) {
            const byRid = prevByRid.get(Number(id.slice(1)));
            if (byRid !== undefined) return byRid;
        }
        throw new EgressIdentityFaultError(
            `fold delta: id "${id}" resolves to no ledger row — the delta was computed against a different view than the store holds`);
    };

    const ops: EgressOp[] = [];
    // D-runs (prev-view order, consecutive deleted rows merge). The system
    // row is the carrier — never retired (diffEgressView matches it
    // positionally; it also breaks a run).
    let runStart: number | null = null;
    let runEnd: number | null = null;
    for (const r of args.prev) {
        const isSystem = r.msgid === EGRESS_SYSTEM_MSGID;
        const flowId = `r${r.rid}`;
        const rowFoldSrcId = foldSrcIds.has(flowId) ? flowId : foldSrcIds.has(r.msgid) ? r.msgid : undefined;
        // #9570: NO retire-by-absence — a row absent from foldSrc was never
        // part of the fold's input, so the kernel declared nothing about it;
        // only an explicit deletedIds declaration retires it (deletedIds ⊆
        // foldSrc ids, so rowFoldSrcId === undefined can never be declared).
        const deleted = !isSystem && rowFoldSrcId !== undefined && deletedIdSet.has(rowFoldSrcId);
        if (deleted) {
            if (runStart === null) { runStart = r.rid as number; runEnd = r.rid as number; }
            else runEnd = r.rid as number;
        } else if (runStart !== null) {
            ops.push({ type: "D", start: runStart, end: runEnd as number });
            runStart = null;
            runEnd = null;
        }
    }
    if (runStart !== null) ops.push({ type: "D", start: runStart, end: runEnd as number });

    // U (output order) — emitted ONLY on a real bytes difference
    // (diffEgressView's bytes-equal rule: identical survivors produce no
    // op at all). This path is direction-safe BY CONSTRUCTION, not by tagging:
    // updates resolve by row id (resolvePrevRow) and survivors emit no op, so
    // diffEgressView's #8841 direction guard is never consulted here. (An
    // earlier revision of this comment claimed "every write path stamps a
    // canonical dir tag" — false for tool-call res rows, which are exactly
    // the UNTAGGED res rows (#8856 arguments exemption); the conclusion held
    // anyway because the delta path never looks at direction. #9276 review B.)
    for (const upd of args.updated) {
        const prevRow = resolvePrevRow(upd.id);
        const row = buildEgressViewRows([upd.message] as EgressSourceMsg[], undefined)[0]!;
        if (prevRow.bytes !== row.bytes) {
            const u: UpdateOp = { type: "U", rid: prevRow.rid as number, bytes: row.bytes };
            if (row.role !== undefined) u.role = row.role;
            ops.push(u);
        }
    }

    // I (output order) — fresh rids dense above the frontier; the anchor is
    // the preceding OUTPUT row's rid (survivor → its ledger rid, earlier
    // insertion → its fresh rid, null → the system row's sentinel or null).
    const freshRidById = new Map<string, number>();
    const systemRow = args.prev.find((r) => r.msgid === EGRESS_SYSTEM_MSGID);
    for (const ins of args.inserted) {
        let afterRid: number | null;
        if (ins.afterId === null) {
            afterRid = systemRow !== undefined ? (systemRow.rid ?? 0) : null;
        } else if (freshRidById.has(ins.afterId)) {
            afterRid = freshRidById.get(ins.afterId)!;
        } else {
            afterRid = resolvePrevRow(ins.afterId).rid as number;
        }
        const row = buildEgressViewRows([ins.message] as EgressSourceMsg[], undefined)[0]!;
        const insRid = row.msgid === EGRESS_SYSTEM_MSGID ? 0 : ++rid;
        freshRidById.set(ins.message.id, insRid);
        const op: InsertOp = {
            type: "I",
            rid: insRid,
            msgid: row.msgid,
            after: afterRid,
            tokens: row.tokens,
            typeTag: row.type,
            direction: row.direction ?? "req",
            bytes: row.bytes,
        };
        if (row.role !== undefined) op.role = row.role;
        if (row.partNum !== undefined) op.partNum = row.partNum;
        ops.push(op);
    }
    return ops;
}

/** #9232: the fold booking's entry — lands a kernel-computed fold delta
 *  (computeFoldDelta) into the flow + block ledger in ONE gated append.
 *  The gated chain mirrors recordEgressTurn's armed chain MINUS the
 *  view-level assertion: the delta product has no full view to inspect,
 *  and the armed full-duplicate assertion stays armed for every
 *  view-producing path. The fix removes the full view, NOT the assertion
 *  (#9244's skip-the-assertion-while-keeping-the-full-production was
 *  closed for exactly this reason). The armed per-op U-gate (accepted
 *  bytes frozen except provenance-exempt U) runs UNCHANGED. No try/catch
 *  around the caller's fold: a booking failure propagates loudly (owner
 *  ruling 2026-12-19 — the fold is already committed in session.state).
 *  reconcileEchoedOrphans is deliberately NOT run: foldSrc is ledger-derived
 *  (every id is an r<rid> stamp or a carrier msgid), so no echoed client row
 *  exists in this id space. The separator-id gate (recordEgressTurnCore's
 *  #9121 throw) is likewise NOT run: foldSrc is ledger-derived and the op-log
 *  never records separator rows, so a separator cannot reach the delta path. */
export function recordEgressFoldDelta(args: {
    store: EgressOpLogStore;
    sessionId: string;
    foldSrc: readonly EgressSourceMsg[];
    deletedIds: readonly string[];
    inserted: ReadonlyArray<{ afterId: string | null; message: EgressSourceMsg }>;
    updated: ReadonlyArray<{ id: string; message: EgressSourceMsg }>;
    systemText: string | undefined;
    nowMs: number;
    blockLedger?: EgressBlockLedgerInput;
    /** #8921: kernel truncation latch rids — U provenance exemption. */
    truncatedRids?: ReadonlySet<number>;
    /** #9176: reasoning-blank rids — U provenance exemption. */
    reasoningBlankRids?: ReadonlySet<number>;
    /** #9555: rids the ingress leg minted THIS turn but the store has not
     *  recorded yet (fresh rows are stamped at prepare and recorded only at
     *  res-done; a fold turn's deferred req batch is CAS-dropped — #9501).
     *  The carrier's fresh rid must land above them, not on a number the
     *  ingress leg already issued — the store's own frontier is stale
     *  mid-turn. Caller-derived (the kernel's ref map is the mint record).
     *  Production callers MUST pass the kernel-ref high-water
     *  (highestUsedIndex(session.state.messageRefs)); omitting it lets the
     *  carrier re-issue an in-flight number and reproduces the #9555 502.
     *  Optional only so the storage seam's direct tests can pin either side.
     *  Scope: covers the STORE frontier + every kernel-issued (ingress-
     *  stamped) frontier — NOT a mid-stream speculative res tag
     *  (mintEarlyDeferred, src/server/handoff-response.ts). Every current
     *  fold trigger runs before the response exists or after res-done, so
     *  no in-flight res mint is reachable at booking; a FUTURE mid-stream
     *  fold trigger must reconcile with egressPendingFrontier first. */
    inflightRidFloor?: number;
}): EgressViewRow[] {
    // Cursor first, view second (recordEgressTurn's contract): a concurrent
    // writer landing between the reads makes the CAS guard refuse this batch
    // instead of stacking ops on a moved log.
    const baseSeq = args.store.egressStateMaxSeq(args.sessionId);
    const prev = args.store.egressStateView(args.sessionId);
    const ridHighWater = Math.max(args.store.egressStateMaxRid?.(args.sessionId) ?? 0, args.inflightRidFloor ?? 0);
    const ops = buildFoldDeltaOps({
        sessionId: args.sessionId,
        prev,
        foldSrc: args.foldSrc,
        deletedIds: args.deletedIds,
        inserted: args.inserted,
        updated: args.updated,
        ridHighWater,
    });
    // The gated chain (recordEgressTurn's armed shape): tag-only-U filter →
    // citation stamp+invariant → armed per-op U-gate. The view-level
    // full-duplicate assertion is deliberately absent — there is no view
    // product to inspect (see the doc above).
    ops.splice(0, ops.length, ...ops.filter((op) => !isTagOnlyU(op, prev)));
    stampEgressOpCitations(args.sessionId, ops);
    assertEgressCitationInvariant(args.sessionId, ops);
    assertEgressOpsInvariants(args.sessionId, prev, [], ops, false, args.blockLedger, args.truncatedRids, args.reasoningBlankRids);
    // #7577 D3: first-observed wall clock on each I row (the I row IS the
    // message's birth).
    for (const op of ops) if (op.type === "I" && op.ts === undefined) op.ts = args.nowMs;
    // Shape parity with recordEgressTurn — unreachable on this path (foldSrc
    // carries no system row, so no I can land at rid 0; the system row's
    // bytes never change, so no U either). Kept so both append paths stamp
    // identically if the invariant ever moves.
    if (args.systemText) for (const op of ops) if ((op.type === "I" || op.type === "U") && op.rid === 0) op.sysIn = args.systemText;
    // #9414: a fold that BIRTHS blocks must RETIRE ledger rows. The block plane
    // and the message plane ride the same write (appendEgressTurnBatch), but
    // D-retirements come ONLY from the delta's declared deletedIds (#9570:
    // absence no longer retires). If the ledger births blocks the materialized
    // view does not already hold while the delta emits no D, the new blocks'
    // coverage does not match the rid-keyed
    // flow — the fold's message view diverged from the ledger's normed flow and
    // the blocks would be born WITHOUT retiring the originals (#9414: folded
    // originals stay alive in egress_flow, the fold-delete convention broken).
    // Fail loud (rule 0) instead of silently writing orphaned blocks.
    if (args.blockLedger && typeof args.store.egressBlockView === "function") {
        const storedBlocks = args.store.egressBlockView(args.sessionId);
        const birthed = (args.blockLedger.state.blocks ?? []).filter((b) => !storedBlocks.has(b.blockId));
        if (birthed.length > 0 && !ops.some((op) => op.type === "D")) {
            throw new EgressInvariantFaultError(
                `#9414: fold birthed ${birthed.length} block(s) (${birthed.slice(0, 3).map((b) => b.blockId).join(", ")}${birthed.length > 3 ? ", …" : ""}) but the delta retired no ledger rows (no D op) — the blocks' coverage does not match the rid-keyed flow. Refusing to write orphaned blocks; the fold's message view diverged from the ledger's normed flow.`,
            );
        }
    }
    try {
        return appendEgressTurnBatch({ store: args.store, sessionId: args.sessionId, ops, baseSeq, nowMs: args.nowMs, prev, ledger: args.blockLedger });
    } catch (err) {
        if (egressPlaneGateOn() && !(err instanceof EgressConcurrentWriteError)) markEgressRecordingFault(err);
        throw err;
    }
}

/**
 * #8970: the append half of recordEgressTurn, extracted verbatim so the
 * deferred flush (save() at res-done) runs the IDENTICAL write path — same
 * CAS guard, same fold write, same loud-failure contract (rule 0, 2026-12-22:
 * a corrupt block batch rethrows, there is NO message-plane-only degrade). The
 * deferred path buffers the batch instead of calling this at prepare time;
 * save() calls it when the turn's res reaches done.
 */
export function appendEgressTurnBatch(args: {
    store: EgressOpLogStore;
    sessionId: string;
    ops: EgressOp[];
    /** op_seq the ops were diffed against (the CAS guard); undefined = guard off. */
    baseSeq: number | undefined;
    nowMs: number;
    /** The view the ops were diffed against (replay base). */
    prev: EgressViewRow[];
    ledger: EgressBlockLedgerInput | undefined;
}): EgressViewRow[] {
    const { store, sessionId, ops, nowMs, prev } = args;
    // discussions/8312 (the table-as-input-domain flip): with a block ledger
    // present AND a store that supports the fold write, the message batch and
    // the block batch land in ONE transaction — a fold is all-or-nothing (no
    // half-fold where the flow D'd the covered rows but the block ledger lags
    // a turn behind). A store without fold support (test shims) keeps the
    // legacy two-phase path byte-for-byte.
    const ledger = args.ledger;
    const appendFold = store.egressAppendFold;
    if (
        ledger === undefined ||
        typeof appendFold !== "function" ||
        typeof store.egressBlockView !== "function" ||
        typeof store.egressBlockAppendOps !== "function"
    ) {
        let stamped: EgressViewRow[];
        if (ops.length === 0) {
            stamped = prev;
        } else {
            stamped = store.egressAppendTurn(sessionId, ops, args.baseSeq ?? store.egressStateMaxSeq(sessionId), nowMs);
        }
        if (ledger) ledgerEgressBlocks(store, sessionId, ledger, nowMs);
        return stamped;
    }
    // The block batch is computed BEFORE the write so plan and write ride
    // the same fold transaction. #9120: the snapshots read the kernel's
    // proven coverage intervals (block.coveredRanges) — no id parsing.
    const foldPlan = computeFoldBlockPlan(store, sessionId, ledger);
    if (ops.length === 0 && foldPlan === null) return prev;
    if (foldPlan === undefined) {
        // Legacy store with no block plane (egressBlockView absent): the message
        // batch is the whole log — record it alone. (2026-12-22 rule 0: the old
        // "block ledger unreadable → message-only, self-heals next turn" degrade
        // is GONE; computeFoldBlockPlan now propagates a read/diff failure loudly.)
        if (ops.length === 0) return prev;
        return store.egressAppendTurn(sessionId, ops, args.baseSeq ?? store.egressStateMaxSeq(sessionId), nowMs);
    }
    // 2026-12-22 (rule 0 — 兜底移除): NO message-plane-only degrade on a corrupt
    // block batch. appendFold is the single write path — a rejected block batch
    // (duplicate I / U·D on a missing target) is a bug; rethrow loudly instead of
    // silently retrying the message batch alone and "self-healing" next turn.
    return appendFold.call(store, sessionId, ops, args.baseSeq ?? store.egressStateMaxSeq(sessionId), nowMs, foldPlan);
}

/** Record-at-generation seam: persist a server-generated assistant response
 *  into the egress flow the moment it is minted — before the client echoes it
 *  back. The row lands with an empty msgid (the kernel `h_…` self-hash is
 *  forbidden on the log by #8452); the stamp pass canonicalizes its bytes.id
 *  to the server-issued `r<rid>`, so the next turn's echo comes back carrying
 *  that rid and `reconcileEchoedOrphans` binds it BY RID (content as
 *  confirmation only, #8953) — the response never faults on the identity
 *  guard and never duplicates a row.
 *
 *  Appends a single row on top of the current flow view; it deliberately does
 *  NOT run the turn invariants (the row is new and an empty msgid already
 *  passes #8452). Idempotency is the stamp pass's content-equality check (a
 *  re-save of the same reply is skipped), not this function's. Throws only on
 *  a genuine storage fault; callers wrap in try/catch so a recording failure
 *  never breaks the response path. */
export function recordEgressGenerationOrphanEx(args: {
    store: EgressOpLogStore;
    sessionId: string;
    /** The generated message. `id` should already be the canonical base id
     *  (baseIdOfCore); the caller sets `orphan` so buildEgressViewRows emits
     *  an empty-msgid row with this id in bytes. */
    message: EgressSourceMsg;
    nowMs: number;
    /** A new response occurrence needs its own RID, even for identical prose. */
    distinctGeneration?: boolean;
    /** Preserve projection order when an earlier part arrives after this RID was published. */
    beforeRid?: number;
}): { rid: number; tag: string | null } | null {
    const prev = args.store.egressStateView(args.sessionId);
    const built = buildEgressViewRows([{ ...args.message, orphan: true }], undefined);
    const orphanRow = built[0];
    if (orphanRow === undefined) return null;
    // Idempotent: a retry of save() must not duplicate the row. If this exact
    // orphan (same canonical id + content bytes) is already in the flow, skip.
    // #8856: tag-aware — the ledger's copy carries its record-time citation
    // tag, the retry's freshly-built row does not; equality ignores the tag
    // layer. The id needle keeps the scan cheap (string includes over the
    // view); content equality only runs on id-matching rows.
    // The stored row's id was rewritten to `r<rid>` at stamp time (owner
    // directive 2026-12-19: a res row's identity is its rid), so the retry's
    // content compare ignores the server-managed id (egressEchoContentEq).
    // distinctGeneration (#8944): a new response occurrence needs its own RID
    // even for identical prose — skip the idempotency skip then.
    if (!args.distinctGeneration &&
        prev.some((r) => r.bytes === orphanRow.bytes || egressEchoContentEq(r.bytes, orphanRow.bytes))) {
        return null;
    }
    const before = args.beforeRid === undefined ? prev.length : prev.findIndex((row) => row.rid === args.beforeRid);
    if (before < 0) return null;
    const next = [...prev.slice(0, before), orphanRow, ...prev.slice(before)];
    // #9298: a single orphan row enters an otherwise-unchanged flow — the per-row
    // upsert (no D) is the exact op (one I, anchored after its neighbour). The
    // general diff engine is gone; nothing here ever retires a row.
    const ops = upsertEgressRows(prev, next, args.store.egressStateMaxRid?.(args.sessionId) ?? 0);
    if (ops.length === 0) return null;
    // #8856: mint the citation tag into the batch and assert the owner's two
    // invariants before any write — the res row lands tagged with its own rid
    // like every addressable row (issue 1: the res paths were the untagged
    // ones). Throws before the append; save()'s caller catches (best-effort).
    stampEgressOpCitations(args.sessionId, ops);
    assertEgressCitationInvariant(args.sessionId, ops);
    for (const op of ops) {
        if (op.type === "I" && op.ts === undefined) op.ts = args.nowMs;
    }
    args.store.egressAppendTurn(args.sessionId, ops, args.store.egressStateMaxSeq(args.sessionId), args.nowMs);
    // #8759/#8920: the rid this capture mints into the flow-table row (the row's
    // op-log identity), plus the record-time acp tag now stamped into that row's
    // bytes. #8920 surfaces the tag so the res wire can carry it back to the
    // client — the client reads each message's rid off the response instead of
    // the flow table. The tag is EXTRACTED from the stamped bytes, not recomputed,
    // so the wire tag is byte-identical to the row's tag. On the #8920
    // early-mint streaming path, folding the full reply keeps that first tag.
    // Returned so save() can tell whether the reply was captured (the
    // response-time recordEgressReply fallback fires only when this is null).
    // null when nothing was recorded (idempotent skip / empty row).
    for (const op of ops) {
        if (op.type === "I" && op.rid > 0) {
            let tag: string | null = null;
            // 2026-12-22 (rule 0 — 兜底移除): the op bytes were just appended and
            // MUST be valid JSON. A parse failure is a record-side bug, not a
            // best-effort degrade — propagate it loudly instead of silently
            // returning a null tag and hiding the corruption.
            const rec = JSON.parse(op.bytes) as { text?: unknown };
            if (typeof rec.text === "string") {
                const m = LEADING_ACP_TAG_RE.exec(rec.text);
                if (m !== null) tag = m[0];
            }
            return { rid: op.rid, tag };
        }
    }
    return null;
}

/** The established #8759/#8856 contract: record the generated reply as an
 *  empty-msgid orphan and return the rid it was minted with, or `null` when
 *  nothing was recorded (idempotent skip / empty row). #8920 callers that also
 *  need the record-time acp tag for the res wire use
 *  `recordEgressGenerationOrphanEx` (same call, richer return); this wrapper
 *  keeps the original `number | null` signature intact. */
export function recordEgressGenerationOrphan(args: {
    store: EgressOpLogStore;
    sessionId: string;
    message: EgressSourceMsg;
    nowMs: number;
}): number | null {
    const recorded = recordEgressGenerationOrphanEx(args);
    return recorded === null ? null : recorded.rid;
}

/**
 * #8970 (deferred booking): mint the res wire tag for a SPECULATIVE rid without
 * booking anything. mintEarly on a deferred turn must put a tag on the wire at
 * the FIRST text chunk (the client reads the res rid from the response —
 * #8920), but the row itself only lands at save() together with the req batch.
 * The tag is computed with the EXACT formula stampEgressOpCitations uses for a
 * res I row (same tokens, same classifyType, same acpTag arguments), so when
 * save() pre-stamps the message text with this tag, the stamp pass's
 * canonical-skip (declared rid === op.rid && dir="res") keeps it byte-identical
 * to what the row would have been minted with — the wire tag and the stored
 * row tag can never drift.
 *
 * Returns null when the message produces no view row (the caller then mints no
 * tag — the response carries no res rid, same as a failed early mint).
 */
export function mintEgressResTag(message: EgressSourceMsg, rid: number): string | null {
    const built = buildEgressViewRows([{ ...message, orphan: true }], undefined);
    const row = built[0];
    if (row === undefined) return null;
    let rec: Record<string, unknown>;
    // 2026-12-22 (rule 0 — 兜底移除, owner ruling): row.bytes was JUST built by
    // buildEgressViewRows above — it MUST be valid JSON. A parse failure is a
    // server-side bug; propagate it loudly instead of returning null (which
    // silently drops the res tag and masks the corruption).
    rec = JSON.parse(row.bytes) as Record<string, unknown>;
    const text = typeof rec.text === "string" ? rec.text : "";
    const tokens = defaultCountTokens(text) + thinkingTokenValue(typeof rec.thinkingTokens === "number" ? rec.thinkingTokens : undefined);
    return acpTag(indexToRef(rid), tokens, classifyType(rec as unknown as CoreMessage), undefined, "res");
}

/**
 * #8920 (early mint — the skeleton's "update回来" half): REWRITE an existing
 * orphan row's bytes IN PLACE, the counterpart to recordEgressGenerationOrphanEx
 * for the streaming path. When the reply's rid is minted at the FIRST text chunk
 * (mintEarly records a PARTIAL row so the wire can prepend the tag in real time
 * instead of buffering the whole turn), the end-of-turn save() must fold the
 * FULL reply into that SAME row. Appending would NOT do it: the RID-only diff
 * (egress-state.ts 2026-12-18) binds a row by the rid its leading tag declares,
 * so an appended full row (same declared rid) finds the early row already bound
 * and enters FRESH under a NEW rid — the wire tag would then point at the
 * partial early row while the full text landed on a different rid. This
 * function instead REPLACES the row identified by `rid` (keeping its rid and
 * msgid) so diffEgressView emits ONE U (rid unchanged, bytes partial→full).
 * Preserve the original citation prefix, including its mint-time token count.
 *
 * Returns true when the row was rewritten (or its bytes were already current),
 * false when no live row carries `rid` (the caller then falls back to a plain
 * append). Best-effort like the orphan recorder: a storage fault may propagate
 * EITHER as an EgressInvariantFaultError (the owner's citation assertion) OR as
 * a plain error (transient DB faults such as SQLite BUSY / disk-full). Callers
 * wrap in try/catch — EIF is logged loudly (and rethrown on the save path per
 * the #8856 policy), non-invariant faults are logged at warn — so a recording
 * failure never breaks the response path.
 */
export function updateEgressOrphanRowBytes(args: {
    store: EgressOpLogStore;
    sessionId: string;
    rid: number;
    message: EgressSourceMsg;
    nowMs: number;
}): boolean {
    const prev = args.store.egressStateView(args.sessionId);
    const built = buildEgressViewRows([{ ...args.message, id: `r${args.rid}`, orphan: true }], undefined);
    const fullRow = built[0];
    if (fullRow === undefined) return false;
    let found = false;
    const next = prev.map((r) => {
        if (r.rid === args.rid && !found) {
            found = true;
            // Keep the early row's rid + msgid (the identity the wire tag already
            // points at); replace only the recorded bytes with the full reply.
            const old = JSON.parse(r.bytes) as { text?: string };
            const tag = args.message.contentType === "tool-call" ? undefined : LEADING_ACP_TAG_RE.exec(old.text ?? "")?.[0];
            // The first SSE frame already published this exact tag. In
            // particular its token count describes the record at mint time.
            const bytes = tag === undefined ? fullRow.bytes : JSON.stringify({
                ...JSON.parse(fullRow.bytes), text: `${tag}\n${args.message.text ?? ""}`,
            });
            return { ...fullRow, bytes, rid: args.rid, msgid: r.msgid };
        }
        return r;
    });
    if (!found) return false;
    const maxRid = typeof args.store.egressStateMaxRid === "function" ? args.store.egressStateMaxRid(args.sessionId) : 0;
    // #9298: one row's bytes changed in place — the per-row upsert emits exactly
    // the U (no D). The general diff engine is gone; nothing here retires a row.
    const ops = upsertEgressRows(prev, next, maxRid);
    if (ops.length === 0) return true; // bytes already current — nothing to fold
    stampEgressOpCitations(args.sessionId, ops);
    assertEgressCitationInvariant(args.sessionId, ops);
    args.store.egressAppendTurn(args.sessionId, ops, args.store.egressStateMaxSeq(args.sessionId), args.nowMs);
    return true;
}

/** The block-plane half of a fold write (discussions/8312), computed BEFORE
 *  the write: the diff between the stored block replica and the snapshots
 *  the kernel ledger implies. `undefined` = the block plane is unreadable
 *  (warned; the caller still lands the message batch — a corrupt block
 *  table must not brick the message plane; the ledger re-diffs from the
 *  stored replica next turn). `null` = nothing to write. Otherwise the
 *  ready-to-append batch plus its kstate residual sidecar. */
function computeFoldBlockPlan(
    store: EgressOpLogStore,
    sessionId: string,
    ledger: EgressBlockLedgerInput,
): EgressFoldBlockWrite | null | undefined {
    if (typeof store.egressBlockView !== "function") return undefined;
    // 2026-12-22 (rule 0 — 兜底移除): NO "block ledger unreadable → message-only,
    // self-heals next turn" degrade. A block ledger that cannot be read/diffed is
    // a bug — propagate loudly instead of silently dropping the block plane.
    // 2026-12-04 (#8242, owner ruling: coords computed ONCE at birth) —
    // an existing block CARRIES its stored coveredRanges forward; only
    // a fresh block (I) resolves. #9120: resolution reads the kernel's
    // proven coverage intervals (block.coveredRanges) — no id parsing.
    const prev = store.egressBlockView(sessionId);
    const current = buildEgressBlockSnapshots(ledger, prev);
    const ops = diffBlockSet(prev, current);
    if (ops.length === 0) return null;
    // #9151 follow-up: the block-table kstate_json column is a WRITE-ONLY
    // historical snapshot (owner ruling) — serialize the full kernel residual
    // onto it. The 6 bounded CONSTANTS ALSO ride the fold transaction's
    // session_ext write (atomic with the fold — see egress-fold.ts); the cold
    // rebuild reads session_ext, never this sidecar.
    return { ops, kstateJson: serializeKstateResidual(ledger.state), constants: serializeKstateConstants(ledger.state) };
}

/** #7664 (PR-A): the egress-on twin of the unified-leg block recorder
 *  (store.ts ingest, gate `metadata.egressAuthority`). Runs AFTER the flow
 *  append (or on a zero-op turn — a block created out-of-band, e.g. by the
 *  /tool compress endpoint, is picked up on the next successful pass). The
 *  block tables number themselves (dual clocks) and their flow watermark is
 *  read inside their own write transaction, so a row landed after a zero-op
 *  turn points at the flow's current high water — consistent. Best-effort:
 *  a failure must NOT fail the turn (the flow already advanced); it warns
 *  and the next turn re-diffs from the stored state replica (the ledger
 *  self-heals one turn late — same discipline as the message log's
 *  corrupt-point self-heal). */
function ledgerEgressBlocks(
    store: EgressOpLogStore,
    sessionId: string,
    ledger: EgressBlockLedgerInput,
    nowMs: number,
): void {
    if (typeof store.egressBlockView !== "function" || typeof store.egressBlockAppendOps !== "function") return;
    try {
        // 2026-12-04 (#8242, owner ruling: coords computed ONCE at birth) —
        // an existing block CARRIES its stored coveredRanges forward; only
        // a fresh block (I) resolves. #9120: resolution reads the kernel's
        // proven coverage intervals (block.coveredRanges) — no id parsing.
        const prev = store.egressBlockView(sessionId);
        const current = buildEgressBlockSnapshots(ledger, prev);
        const ops = diffBlockSet(prev, current);
        if (ops.length === 0) return;
        store.egressBlockAppendOps(sessionId, ops, serializeKstateResidual(ledger.state), nowMs);
    } catch (err) {
        // #9414: a hard IDENTITY fault (buildEgressBlockSnapshots rejecting an
        // h_ content-hash coverage id) is a bug, not a transient write failure —
        // rethrow it so it stays loud (rule 0 / owner: errors must surface, not
        // be silently swallowed). The best-effort "self-heals next turn"
        // discipline below is for TRANSIENT failures only (busy/locked/IO): the
        // flow already advanced, so a transient block-ledger write must not fail
        // the turn. An identity fault will never self-heal (the orphan block is
        // deterministically in the ledger every turn), so swallowing it would
        // silently persist the #9414 corruption.
        if (err instanceof EgressIdentityFaultError) throw err;
        loggerLog(
            "warn",
            `[storage] egress session=${sessionId}: block ledger not recorded this turn (self-heals next turn): ${String(err)}`,
        );
    }
}


/** Hydrate the flow's CURRENT point (the materialized live view). A log that
 * does not replay (EgressStateCorruptError) returns null — the recovery
 * ladder (walk-back + truncate) was removed together with the full-table-read
 * machinery; the caller hard-fails (authority) or degrades (mirror) on null.
 * Any other failure (busy, locked, I/O) propagates — never swallow it.
 * The only legitimate empty flow is a ROW-LESS session, which returns
 * seq 0 / degraded=false (the turn-1 bootstrap). */
export function recoverEgressBase(
    store: EgressOpLogStore,
    sessionId: string,
): { view: EgressViewRow[]; seq: number; degraded: boolean; truncated: number } | null {
    const maxSeq = store.egressStateMaxSeq(sessionId);
    try {
        const view = store.egressStateView(sessionId);
        return { view, seq: maxSeq, degraded: false, truncated: 0 };
    } catch (err) {
        // #7574: only a log that does not replay is corruption; anything else
        // (busy, locked, I/O) propagates — the caller decides, never a guess.
        if (!(err instanceof EgressStateCorruptError)) throw err;
        return null;
    }
}
