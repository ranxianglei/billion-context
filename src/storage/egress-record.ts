/**
 * Egress op-log recording — segment 3 of the op-log outbound view (proposal
 * discussions/7398, revised self-contained-bytes design discussions/7439
 * ruling 1, #6785 perf work). Each turn's ops are planned UPSTREAM — planEgressTurn (src/server/egress-turn-planner.ts,
 * #9609: 增删改由上游精确下发) decides which rows are added, updated or deleted;
 * this module RECORDS + DETECTS: it validates the reported batch (the I-vs-U
 * existence verdict, the citation stamp, the armed gates) and appends it to the
 * dual tables. Outbound bytes are served from the materialized state view only behind the serve key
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

import { upsertEgressRows, egressReplay, EgressStateCorruptError, EGRESS_SYSTEM_MSGID, EGRESS_TOOLS_MSGID, EGRESS_TOOLS_RID, isEgressHeadRow, egressHeadRowRid, EGRESS_R_ROOT_RE, EgressIdentityFaultError, EgressConcurrentWriteError, type EgressDirection, type EgressOp, type EgressViewRow, type InsertOp, type UpdateOp } from "./egress-state.js";
import { buildEgressBlockSnapshots, diffBlockSet, serializeKstateConstants, serializeKstateResidual, type EgressBlockLedgerInput, type EgressBlockOp, type EgressBlockSnapshot } from "./egress-block.js";
import { egressPlaneGateOn } from "../knobs.js";
import type { EgressFoldBlockWrite } from "./egress-fold.js";
import { log as loggerLog } from "../logger.js";
import { FLOW_PLACEHOLDER_RE } from "acp-kernel/wire";
import { indexToRef, refToIndex } from "../../kernel/src/refs.js";
import { defaultCountTokens, thinkingTokenValue } from "../../kernel/src/tokenize.js";
import { acpTag, classifyType } from "../../kernel/src/render-refs.js";
import type { CoreMessage } from "../../kernel/src/types.js";
import { isDeepStrictEqual } from "node:util";
import { LEADING_ACP_TAG_RE, buildEgressViewRows, egressEchoContentEq, egressStripLeadingTagText } from "./egress-view.js";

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
        // #9801: the tools head row (rid -1) is exempt for the same reason —
        // the store owns both head rows; a U on either is the armed gate's
        // allowed carrier update, never content drift.
        if (op.type === "U" && op.rid > 0 && !isServerIdMigrationU(op, prev)) {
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
                    `unauthorized update on ledger row rid ${op.rid} — accepted bytes are frozen; the only U are the system row (sentinel rid 0), kernel truncation, id remint, and reasoning reclaim`,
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



/** The storage seam (UnifiedStore today; keeps the recorder testable). */
export interface EgressOpLogStore {
    /** Record one turn: guarded, validated, appended, applied to the
     *  materialized live view — in ONE transaction (see egressAppendTurn).
     *  Throws EgressConcurrentWriteError when the log moved past `baseSeq`
     *  (nothing written) and EgressStateCorruptError when the log or the
     *  batch does not replay. Returns the stamped view the tables now hold.
     *  nudgeRow0Json (#10288): the row-0 nudge-column override — a pending
     *  injection record merged onto the batch's FIRST row; undefined = plain
     *  nudgeJson on every row. */
    egressAppendTurn(sessionId: string, ops: EgressOp[], baseSeq: number, nowMs: number, nudgeJson?: string, nudgeRow0Json?: string): EgressViewRow[];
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
    /** #10013: the rids this session's flow RETIRED — the union of every D
     *  row's payload range. Rids are never reused, so a rid covered by a past
     *  D row is landed-then-deleted: its absence from the live view is the
     *  DESIGNED post-fold shape (a fold's delta can retire rows beyond its own
     *  block claim — prune's orphan/pair stripping — and those must not be
     *  mistaken for the stamped-but-never-landed leak class). Optional: a shim
     *  without it reports no retirements (callers then treat every missing
     *  stamped row as suspect — the pre-exclusion stance, fail-closed). */
    egressRetiredRids?(sessionId: string): Set<string>;
    /** #9963: was this rid EVER issued in the append-only flow (an I birth row)?
     *  The state view forgets fold-retired rows; the flow never does. Used by the
     *  incremental assembler to tell a LEGITIMATE fold-retired anchor (continue
     *  from the current live view, retire nothing) from a forged/stale rid (hard
     *  fail). Optional: a shim without it keeps the pre-fix hard fail on a dead
     *  anchor (fail-closed — no silent recovery without flow validation). */
    egressFlowRidIssued?(sessionId: string, rid: number): boolean;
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
      *  ledger); the production UnifiedStore implements it. nudgeRow0Json
      *  (#10288): the row-0 nudge-column override — the caller passes it ONLY
      *  for a plain message turn (foldPlan === null); a real fold passes
      *  undefined (its first row is a deletion, not a message). */
    egressAppendFold?(sessionId: string, ops: EgressOp[], baseSeq: number, nowMs: number, block: EgressFoldBlockWrite | null, nudgeJson?: string, nudgeRow0Json?: string): EgressViewRow[];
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

export function isServerIdMigrationU(op: EgressOp, prev: readonly EgressViewRow[]): boolean {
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
export function isIdRemintU(op: EgressOp, prev: readonly EgressViewRow[]): boolean {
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
export function isKernelTruncationU(op: EgressOp, truncatedRids: ReadonlySet<number> | undefined): boolean {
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
export function isReasoningBlankU(op: EgressOp, reasoningBlankRids: ReadonlySet<number> | undefined): boolean {
    if (op.type !== "U") return false;
    if (reasoningBlankRids === undefined || op.rid === undefined) return false;
    return reasoningBlankRids.has(op.rid);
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
        if (op.rid <= 0) continue; // #9013/#9801: head rows (system rid 0 / tools rid -1) carry no citation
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
        if (op.rid <= 0) continue; // #9013/#9801: head rows (system rid 0 / tools rid -1) carry no citation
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
    /** #9689 phase A: the session's nudge (pressure-state NudgeState) serialized
     *  to JSON, written to the egress_flow `nudge` column + the session_ext
     *  "kstate:nudge" fast key on this turn's append. Undefined = no nudge this
     *  turn (the record-at-generation seam and paths without a kernel state). */
    nudgeJson?: string;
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
        nudgeJson: string | undefined;
    }) => void;
};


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
 * Same record leg as {@link recordEgressTurn} (citation invariant, the
 * armed U-gate with its provenance exemptions, ts/sysIn stamping, append)
 * — the separator gate, echo reconciliation and chain guard now live
 * upstream in {@link planEgressTurn} (#9609). AND the armed
 * full-duplicate-write assertion: 2026-12-27 (owner directive) removed the
 * `if (!deltaMode)` gate that #9232 used to exempt this entry from
 * assertNoFullDuplicateWrites. The assertion now runs on every armed
 * record, the delta path included — no bypass.
 */
export function recordEgressTurnDelta(args: EgressRecordArgs): EgressViewRow[] {
    return recordEgressTurnCore(args);
}

function recordEgressTurnCore(args: EgressRecordArgs): EgressViewRow[] {
    const { store, sessionId, prev, next, ops, nowMs, systemText, baseSeq } = args;

    // #9609 (owner ruling — "I U D 这三个也不应该是这里做 这里只判断一个事情
    // 上游报告的 I 是真I还是U"): the ONE judgement the record leg makes about an
    // upstream-reported I — does the row already exist? If yes, the report is
    // really a U. The leg does NOT relabel (silently rewriting an I into a U
    // would hide a caller bug behind a byte-legal op — no-fallback rule) and
    // does NOT re-derive anything: it rejects, with the same verdict the
    // ledger replay would reach ("duplicate row id"), but before any byte is
    // stamped and with the verdict named. D legs resolve first (egressReplay's
    // sequential semantics), so a same-batch delete empties the rid for THIS
    // check; whether a spent rid may ever be re-issued is the store's one-shot
    // call (egress-state.ts), not this check's. rid 0 (the system sentinel)
    // is exempt — the store owns that row.
    {
        const liveRids = new Set<number>();
        for (const row of prev) if (typeof row.rid === "number" && row.rid > 0) liveRids.add(row.rid);
        for (const op of ops) {
            if (op.type === "D") {
                for (let rid = op.start; rid <= op.end; rid += 1) liveRids.delete(rid);
            } else if (op.type === "I") {
                if (op.rid > 0 && liveRids.has(op.rid)) {
                    throw new EgressStateCorruptError(
                        sessionId,
                        `duplicate row id ${op.rid} (msgid ${op.msgid}) — reported as I but the row already exists: it is a U. The record leg records the upstream report as-is; it does not relabel or re-derive (#9609)`,
                    );
                }
                if (op.rid > 0) liveRids.add(op.rid);
            }
        }
    }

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
        args.deferTo({ ops, baseSeq, nowMs, prev, ledger: args.blockLedger, projected, nudgeJson: args.nudgeJson });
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
        return appendEgressTurnBatch({ store, sessionId, ops, baseSeq, nowMs, prev, ledger: args.blockLedger, nudgeJson: args.nudgeJson });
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
        if (isEgressHeadRow(r.msgid)) continue;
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

    // #9689 goal ⑥: the fold U channel is RETIRED. Survivors are not
    // re-compared and no U op is emitted — a fold produces only I (inserted)
    // and D (deleted). Reasoning reclamation (the former U producer) is off
    // for now and returns later as D+I. FoldDeltaResult carries no `updated`
    // declaration anymore — the fold delta is pure I+D.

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
     *  stamped) frontier. #9886: the production caller (bookEgressCompressFold)
     *  reconciles the mid-stream speculative res tag too — a turn that streamed
     *  its first text chunk before the fold fired has minted a res rid onto the
     *  wire (mintEarlyDeferred, src/server/handoff-response.ts ->
     *  EgressPendingTurn.resRid); the floor takes the max with every in-flight
     *  pending's resRid, so the carrier never re-issues a number the wire
     *  already cites. */
    inflightRidFloor?: number;
    /** #9689 phase A: post-fold nudge JSON (the reset nudge applyFoldPressureReset
     *  left in session.state). Booked alongside the fold so the compressed turn's
     *  nudge persists too (was fold-constants-only, and nudge left those). */
    nudgeJson?: string;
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
        ridHighWater,
    });
    // The gated chain (recordEgressTurn's armed shape): citation
    // stamp+invariant → armed per-op U-gate. The view-level full-duplicate
    // assertion is deliberately absent — there is no view product to inspect
    // (see the doc above).
    // #9689 goal ⑥: the tag-only-U filter (isTagOnlyU, #8856) is removed with
    // the fold U channel — buildFoldDeltaOps emits only I+D, so no U op reaches
    // this point. isTagOnlyU is gone entirely; record-only sessions (the sole
    // remaining tag-only-U producer) are being retired (#9704).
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
        return appendEgressTurnBatch({ store: args.store, sessionId: args.sessionId, ops, baseSeq, nowMs: args.nowMs, prev, ledger: args.blockLedger, nudgeJson: args.nudgeJson });
    } catch (err) {
        if (egressPlaneGateOn() && !(err instanceof EgressConcurrentWriteError)) markEgressRecordingFault(err);
        throw err;
    }
}

/** #10288 (owner ask): a nudge-INJECTION record — what the nudge recommended
 *  at the moment it was injected. The injection happens in the gap AFTER the
 *  turn's flow batch is booked (the nudge block in src/server/lane-run.ts
 *  runs after recordEgressLaneTurn), so the injection has no flow row of its
 *  own: the record is queued at the injection seam (pushNudgeInject) and
 *  stamped onto the FIRST message flow row written after the injection — the
 *  next-row rule — as `{...NudgeState, injectRecord}` in that row's nudge
 *  column. Which turn's batch that is depends on the arm (a normal deferred
 *  turn rides its own request batch; a passive compress rides the next turn's
 *  batch) — see docs/egress-plane.md. */
export interface NudgeInjectRecord {
    /** The recommended compressible ranges at injection time — the turn's
     *  NudgeDecision.compressibleRanges, verbatim (mref endpoints + tokens +
     *  message counts). Empty when the decision carried none. */
    ranges: unknown[];
    /** The span the decide arm locked (resolveDecisionRange) — present only
     *  when the decide arm resolved one (directive / passive arms). */
    target?: { startRef: string; endRef: string };
    /** The nudge tier at injection (1 = emergency-capable), null when the
     *  decision carried none. */
    tier: number | null;
    /** The injection arm: "fallback" / "directive" / "advisory" / "passive"
     *  (the passive-compress arm leaves no nudgeKind — it records "passive").
     *  A closed union so a future arm cannot silently drift into the web
     *  renderer (review round 2, issue #10288). */
    kind: "fallback" | "directive" | "advisory" | "passive";
    /** Injection timestamp (ms epoch). */
    at: number;
    /** The outbound wire protocol the nudge was injected into. */
    protocol: string;
}

/** #10288: per-session FIFO of pending injection records. Bounded — a session
 *  that injects but never appends again cannot grow it forever; the oldest
 *  record drops with a loud warn (rule 0: no silent loss, rate-limited to one
 *  warn per session per 60s so a stuck queue cannot spam the log). Lifecycle:
 *  process-local — a session that injects and is then deleted leaves ≤64
 *  records behind until restart (plus its rate-limit entry in
 *  nudgeInjectWarnState, one tiny {at, dropped} object), and a fork does NOT
 *  carry the queue (egressFork copies flow ROWS). Bounded per session by
 *  design; no eviction seam is wired (the store has no per-session hook this
 *  could ride). */
const NUDGE_INJECT_QUEUE_CAP = 64;
const nudgeInjectQueue = new Map<string, NudgeInjectRecord[]>();
const nudgeInjectWarnState = new Map<string, { at: number; dropped: number }>();

/** Queue an injection record (lane-run's injection seam). Gated by the caller
 *  on the egress plane being on — plane off means no flow rows to ride. */
export function pushNudgeInject(sessionId: string, record: NudgeInjectRecord): void {
    let q = nudgeInjectQueue.get(sessionId);
    if (q === undefined) {
        q = [];
        nudgeInjectQueue.set(sessionId, q);
    }
    q.push(record);
    if (q.length > NUDGE_INJECT_QUEUE_CAP) {
        const dropped = q.length - NUDGE_INJECT_QUEUE_CAP;
        q.splice(0, dropped);
        const prev = nudgeInjectWarnState.get(sessionId);
        const now = Date.now();
        const total = (prev?.dropped ?? 0) + dropped;
        if (prev === undefined || now - prev.at >= 60_000) {
            nudgeInjectWarnState.set(sessionId, { at: now, dropped: 0 });
            loggerLog("warn", `[acp-egress] nudge-inject queue for session ${sessionId} over cap ${NUDGE_INJECT_QUEUE_CAP} — dropped ${total} oldest record(s) since the last warn (no flow append consumed them)`);
        } else {
            prev.dropped = total;
        }
    }
}

/** The head record WITHOUT consuming — the write path peeks before the write
 *  and shifts only after it lands, so a CAS refusal or a corrupt-batch throw
 *  leaves the record for the next append. */
export function peekNudgeInject(sessionId: string): NudgeInjectRecord | undefined {
    const q = nudgeInjectQueue.get(sessionId);
    return q === undefined || q.length === 0 ? undefined : q[0];
}

/** Consume the head record — call ONLY after the stamped write committed. */
export function takeNudgeInject(sessionId: string): NudgeInjectRecord | undefined {
    const q = nudgeInjectQueue.get(sessionId);
    if (q === undefined || q.length === 0) return undefined;
    const rec = q.shift();
    if (q.length === 0) {
        nudgeInjectQueue.delete(sessionId);
        nudgeInjectWarnState.delete(sessionId);
    }
    return rec;
}

/** Merge an injection record into the batch's nudge JSON: the row-0 column
 *  becomes `{...NudgeState, injectRecord}`. A corrupt snapshot throws here —
 *  loud by rule 0, never a silent drop of either half. */
function mergeNudgeInject(nudgeJson: string | undefined, record: NudgeInjectRecord): string {
    if (nudgeJson === undefined) return JSON.stringify({ injectRecord: record });
    const base = JSON.parse(nudgeJson) as Record<string, unknown> | null;
    return JSON.stringify({ ...(typeof base === "object" && base !== null ? base : {}), injectRecord: record });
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
    /** #9689 phase A: the nudge JSON to stamp on this turn's flow rows + fast
     *  key. Undefined = no nudge. */
    nudgeJson: string | undefined;
}): EgressViewRow[] {
    const { store, sessionId, ops, nowMs, prev } = args;
    // #10288: a pending nudge-injection record rides the FIRST flow row of
    // this batch (the next-row rule — the injection has no row of its own).
    // Peek before the write; the queue shifts only after the write lands, so
    // a CAS refusal or a corrupt-batch throw leaves the record for the next
    // append. Since #8312 the appendFold call below IS the single write path
    // (a block-plane store always has the fold methods), so the record rides
    // it too — but ONLY when row 0 is a MESSAGE row: `foldPlan === null` AND
    // the first op is a MESSAGE insert (rid >= 1). A reconcile/re-anchor batch
    // is D-first (buildReconcileOps puts the orphan-band deletion ahead of the
    // upserts) and a real fold's first row is a deletion turn — neither stamps
    // nor consumes (the record rides the next message batch). Review round 2
    // (issue #10288): the op-type gate closes that D-row hole. Review round 3:
    // the rid gate (>= 1) makes "MESSAGE row" literal — the system/tools head
    // rows carry sentinel rids 0/-1, so a head-row insert leading a batch no
    // longer takes the stamp either.
    const pendingInject = ops.length > 0 ? peekNudgeInject(sessionId) : undefined;
    const firstOp = ops[0];
    const stampable = firstOp !== undefined && firstOp.type === "I" && firstOp.rid >= 1;
    const row0NudgeJson = pendingInject !== undefined && stampable ? mergeNudgeInject(args.nudgeJson, pendingInject) : undefined;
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
            stamped = store.egressAppendTurn(sessionId, ops, args.baseSeq ?? store.egressStateMaxSeq(sessionId), nowMs, args.nudgeJson, row0NudgeJson);
            if (row0NudgeJson !== undefined) takeNudgeInject(sessionId);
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
        const stamped = store.egressAppendTurn(sessionId, ops, args.baseSeq ?? store.egressStateMaxSeq(sessionId), nowMs, args.nudgeJson, row0NudgeJson);
        if (row0NudgeJson !== undefined) takeNudgeInject(sessionId);
        return stamped;
    }
    // 2026-12-22 (rule 0 — 兜底移除): NO message-plane-only degrade on a corrupt
    // block batch. appendFold is the single write path — a rejected block batch
    // (duplicate I / U·D on a missing target) is a bug; rethrow loudly instead of
    // silently retrying the message batch alone and "self-healing" next turn.
    const stamped = appendFold.call(store, sessionId, ops, args.baseSeq ?? store.egressStateMaxSeq(sessionId), nowMs, foldPlan, args.nudgeJson, foldPlan === null ? row0NudgeJson : undefined);
    if (row0NudgeJson !== undefined && foldPlan === null) takeNudgeInject(sessionId);
    return stamped;
}

/** #10280: the fold pre-flush's recovery write — land a deferred batch whose
 *  baseSeq went stale (a concurrent writer moved the op log) on the CURRENT
 *  view instead of dropping it. Direct support, not a retry: the store is
 *  synchronous, so the view read, the re-plan, and the append below run in
 *  ONE uninterrupted step — the CAS guard cannot refuse a batch that was
 *  planned against the very view the append replays on. The original ops are
 *  NEVER re-appended (#9756's double-write protection untouched): the batch
 *  is re-planned against the live view — egressReplay reproduces the
 *  projected view the ingress leg stamped onto the wire (the rids the model
 *  cites keep their numbers: #9021, a stamped rid STANDS while no live row
 *  carries it) — and upsertEgressRows re-binds it against whatever landed
 *  since. The re-planned ops ride the SAME armed U-gate as any record: a
 *  re-plan that would overwrite a concurrent writer's row (a non-exempt
 *  non-system U) throws EgressInvariantFaultError and writes NOTHING — the
 *  caller's designed refuse-and-warn path. */
export function rebaseAppendEgressBatch(args: {
    store: EgressOpLogStore;
    sessionId: string;
    /** The batch's original ops — the diff the turn's prepare computed (the
     *  wire already cites their stamped rids). */
    ops: EgressOp[];
    /** The view the batch was diffed against (the replay base). */
    prev: EgressViewRow[];
    nowMs: number;
    ledger: EgressBlockLedgerInput | undefined;
    nudgeJson: string | undefined;
}): EgressViewRow[] {
    // Cursor first, view second (recordEgressTurn's contract). The store is
    // synchronous, so nothing can move between these two reads — the append's
    // CAS guard is a belt-and-braces tripwire here rather than a live mechanism:
    // it would refuse rather than stack on a moved log should the store ever
    // grow an await point between the two.
    const baseSeq = args.store.egressStateMaxSeq(args.sessionId);
    const live = args.store.egressStateView(args.sessionId);
    const projected = args.ops.length === 0 ? args.prev : egressReplay(args.prev, args.ops, args.sessionId);
    const rebased = upsertEgressRows(live, projected, args.store.egressStateMaxRid?.(args.sessionId) ?? 0);
    // #7577 D3: an I row IS the message's birth. upsertEgressRows builds fresh
    // InsertOps without a ts, so carry the batch's prepare-time clock onto them —
    // a rebased row's birth then matches a normally-flushed row's (every other
    // append path backfills op.ts the same way: recordEgressTurnCore, recordEgressFoldDelta).
    for (const op of rebased) if (op.type === "I" && op.ts === undefined) op.ts = args.nowMs;
    // The armed U-gate on the re-planned ops — the same gate every record rides.
    // Two provenance facts are NOT carried on the pending, so a U leaning on them
    // loses its exemption here and refuses the rebase — the conservative direction
    // (the batch lands by the echo re-record instead): the kernel's
    // truncatedRids/reasoningBlankRids declarations, and the batch's armed flag (an
    // unarmed record-only lane may legitimately carry ordinary U; the rebase cannot
    // tell, so it stays gated — it can only under-land, never over-land).
    assertEgressOpsInvariants(args.sessionId, live, projected, rebased, false, args.ledger, undefined, undefined);
    return appendEgressTurnBatch({
        store: args.store,
        sessionId: args.sessionId,
        ops: rebased,
        baseSeq,
        nowMs: args.nowMs,
        prev: live,
        ledger: args.ledger,
        nudgeJson: args.nudgeJson,
    });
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
    /** #9886: book the row on THIS exact rid instead of the natural next
     *  allocation — the speculative res rid the wire tag already cites
     *  (mintEarlyDeferred, src/server/handoff-response.ts). The fold's carrier
     *  yields to in-flight res mints (bookEgressCompressFold's inflightRidFloor),
     *  so the number is free in the flow; the stamp pass's canonical-skip
     *  (declared rid === op.rid && dir="res") then keeps the row's bytes
     *  byte-identical to the tag already on the wire. A TAKEN number — a live
     *  row already sitting on the cited rid — is refused loudly HERE, before the
     *  upsert (the guard below): booking on it would silently U-bind over that
     *  row's bytes, and the downstream one-shot guard (egressAppendTurnBody)
     *  scans only I-ops, so it would not catch a U-bind. The reservation is free
     *  by construction — mint → preFlush → carrier run synchronously (no
     *  event-loop interleave) and the req side allocates from a dense frontier
     *  below the reservation — so that throw is a self-enforcing safety net
     *  (rule 0), not an expected path. */
    rid?: number;
}): { rid: number; tag: string | null } | null {
    const prev = args.store.egressStateView(args.sessionId);
    const built = buildEgressViewRows([{ ...args.message, orphan: true }], undefined);
    const orphanRow = built[0];
    if (orphanRow === undefined) return null;
    // #9886: claim the cited rid BEFORE the upsert — the fresh-row path lets a
    // stamped rid STAND when no live prev row and no pass-bound row carries it
    // (#9021).
    if (args.rid !== undefined) orphanRow.rid = args.rid;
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
    // #9886: self-enforcing taken-rid invariant — the cited rid must be FREE in
    // the live view. A live row here means a concurrent writer landed it between
    // mint and save(); booking on it would silently U-bind (overwrite) that row's
    // bytes, and the downstream one-shot guard only scans I-ops (it would not
    // catch a U-bind). Refuse loudly rather than rely on an argument (rule 0).
    // Placed AFTER the idempotency skip so a same-content retry still returns null.
    if (args.rid !== undefined && prev.some((row) => row.rid === args.rid)) {
        throw new EgressStateCorruptError(args.sessionId,
            `cited rid ${args.rid} is already a live row — the reservation was taken between mint and save(); refusing to U-bind over it`);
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

/** Retry idempotency for rows whose FRESH id class is NOT in
 *  egressEchoContentEq's server-managed id classes (acp_stub_* / acp_receipt_*):
 *  the stored row's id was rewritten to r<rid> at stamp time (a normalized
 *  class) while the fresh row keeps its acp_ id (NOT normalized) — content
 *  equality alone would miss a verbatim retry and double-book it (review of
 *  #10307, minor-3). Ignoring the id on BOTH sides closes that gap; the
 *  toolCallId sidecar (compressed stubs) and the text (everything) still
 *  distinguish content. Local to this module — the shared echo seam keeps its
 *  narrower, proven id classes. */
function egressRetryContentEq(a: string, b: string): boolean {
    const strip = (raw: string): string | undefined => {
        let p: unknown;
        try { p = JSON.parse(raw); } catch { return undefined; }
        if (typeof p !== "object" || p === null || Array.isArray(p)) return undefined;
        const rec = { ...(p as Record<string, unknown>) };
        delete rec.id;
        delete rec.wireIndex;
        delete rec.ts;
        delete rec.ledgerSeq;
        const t = rec.text;
        if (typeof t === "string") rec.text = egressStripLeadingTagText(t);
        return JSON.stringify(rec);
    };
    const na = strip(a);
    const nb = strip(b);
    return na !== undefined && nb !== undefined && na === nb;
}

/** #10307 review (M1, review B minor-2): book a TWO-row orphan unit ATOMICALLY —
 *  both rows land in ONE egressAppendTurn transaction, or neither does. Two
 *  sequential single-row calls cannot express that: the compress stub pair
 *  (src/loop/core.ts) needs call+result as a unit, and a storage fault between
 *  the two appends would leave a permanently-orphaned function_call row (rows
 *  never retire, #9298) — a served view with a dangling tool_call 400s every
 *  later request and wedges the session. Partial state is impossible THROUGH
 *  this function (single transaction); if a partial pair is ever SEEN it can
 *  only come from outside, and it is refused loudly here (rule 0) instead of
 *  silently appending onto it.
 *
 *  Retry idempotency uses egressRetryContentEq (id ignored on both sides) so a
 *  verbatim same-callId retry skips instead of double-booking — the fresh
 *  acp_stub_* id class is not normalized by the shared egressEchoContentEq.
 *  Returns the two rids when the pair is in the flow (newly booked OR already
 *  present). Returns null when no row was built (nothing booked — the caller
 *  must treat that as NOT booked). Throws only on a genuine storage fault or
 *  the partial-state corruption above; callers wrap in try/catch so a
 *  recording failure never breaks the response path. */
export function recordEgressGenerationPairEx(args: {
    store: EgressOpLogStore;
    sessionId: string;
    /** The rows to book as ONE unit, in wire order (the call before its result). */
    messages: EgressSourceMsg[];
    nowMs: number;
}): { rids: number[] } | null {
    const prev = args.store.egressStateView(args.sessionId);
    const built = buildEgressViewRows(args.messages.map((message) => ({ ...message, orphan: true })), undefined);
    if (built.length !== args.messages.length) return null;
    // Idempotency + partial-state refusal (content equality ignores the tag
    // layer and ANY id — see egressRetryContentEq).
    const hits: EgressViewRow[] = [];
    for (const row of built) {
        const hit = prev.find((r) => r.bytes === row.bytes || egressRetryContentEq(r.bytes, row.bytes));
        if (hit !== undefined) hits.push(hit);
    }
    if (hits.length === built.length) {
        // Materialized view rows always carry a rid (the optional class is
        // client-built diff inputs only); an undefined here would mean the
        // flow lost its addressing key — treat as NOT booked (null) rather
        // than hand back a hole.
        const rids = hits.flatMap((r) => (r.rid === undefined ? [] : [r.rid]));
        return rids.length === built.length ? { rids } : null;
    }
    if (hits.length > 0) {
        throw new EgressStateCorruptError(args.sessionId,
            `partial orphan pair in the flow (${hits.length}/${built.length} rows present) — pairs are booked atomically, a half-booked unit can only come from outside this function; refusing to append onto it`);
    }
    const next = [...prev, ...built];
    // The same per-row upsert (no D) the single-row seam uses — two fresh I
    // ops, call before result, so the allocated rids follow wire order.
    const ops = upsertEgressRows(prev, next, args.store.egressStateMaxRid?.(args.sessionId) ?? 0);
    if (ops.length === 0) return null;
    stampEgressOpCitations(args.sessionId, ops);
    assertEgressCitationInvariant(args.sessionId, ops);
    for (const op of ops) {
        if (op.type === "I" && op.ts === undefined) op.ts = args.nowMs;
    }
    // ONE transaction (egress-state.ts egressAppendTurn): both rows commit
    // together or not at all — the atomicity two single-row calls lacked.
    args.store.egressAppendTurn(args.sessionId, ops, args.store.egressStateMaxSeq(args.sessionId), args.nowMs);
    const rids: number[] = [];
    for (const op of ops) {
        if (op.type === "I" && op.rid > 0) rids.push(op.rid);
    }
    return rids.length === built.length ? { rids } : null;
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
