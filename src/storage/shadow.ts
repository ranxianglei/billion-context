/**
 * Unified-storage sidecar (#2671).
 *
 * Selections via BILI_STORAGE_UNIFIED / storage.unified:
 *   - absent or `sqlite` (the DEFAULT since #6480, "pure-sqlite"): the
 *     drop-in replacement. Reads go unified-first with organic import (a
 *     session the index has not seen is imported from its legacy file on
 *     first load) and legacy fallback on any miss, and the JSON envelope
 *     WRITER defaults off — index.db is the only persistent copy (restore
 *     dual-write with storage.jsonWriter=on).
 *   - `full`: the historical #3818 posture — the same unified-first
 *     machinery, but the JSON envelope writer defaults ON (dual-write;
 *     rollback = unset the knob).
 *   - `1`/`true`/`shadow` (Phase 1): double-write dry-run. Every session
 *     record the legacy SessionStore commits is ALSO ingested into
 *     <sessionsDir>/index.db, and the reconstructed view is digest-checked
 *     against what the legacy loader (buildSession) would serve after a
 *     restart. Any drift is logged as an error — that is the entire point:
 *     the unified layer must replay legacy bytes exactly, and production
 *     traffic becomes the migration test corpus. The JSON envelope stays
 *     the sole source of truth at this level.
 *   - `legacy` is RETIRED (#9272): there is no JSON-only lane anymore — a
 *     legacy or garbage spelling refuses the lane (knobs.ts throws) instead
 *     of silently running without a sidecar.
 *
 * Failure policy: sidecar problems must NEVER break the JSON envelope write path.
 * All work is try/catch'd. The sidecar NEVER gives up on index writes
 * (2026-10-30 owner policy): an ingest failure is recorded loudly — one warn
 * per DISTINCT error message, so a stuck failure mode does not spam every
 * turn's log line — and every subsequent save retries the index write as
 * usual. No self-disable / circuit breaker exists anymore; the JSON envelope
 * remains the recovery source either way.
 */

import { log as loggerLog } from "../logger.js";
import { planIngest, planIngestDelta, planIngestReanchor, probeContentHash, loadLegacyView, LegacyViewBuilder, appendBlockContents, mergeOrphanBlockContents, completeBlockContents, type LegacySessionLike } from "./ingest.ts";
import { identityOfStoredContent, splitMediaContent } from "./identity.js";
import { rebuildEgressKstateOverlay, parseKstateConstants, KSTATE_CONSTANTS_KEY } from "./egress-block.ts";
import { EgressFullTableLoadError, KSTATE_NUDGE_KEY } from "./egress-state.ts";
import type { BlockView } from "../session.js";
import { effectiveJsonWriterOff, egressPlaneGateOn, resolveStorageMode, resolveStorageWalJournalSizeLimit, unifiedSelectionIsSqlite, type StorageMode } from "../knobs.js";
import { dataDirName } from "../paths.js";
import { UnifiedStore, StorageIntegrityError, type CheckpointRow, type SessionSummaryRow, type WebListProbeRow, type WebSummaryRow } from "./store.ts";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { resolveBackendName, backendSelectionNotice, selectedBackendRaw, openBackend, type StorageBackend } from "./backend.ts";
import { canonicalDigest, canonicalize, sha256 } from "./canonical.ts";
import { sqliteCorruptionDetail } from "./sqlite-errors.ts";
import { recordSidecarInstance, recordSidecarOpenFailure } from "./runtime-status.ts";
import type { SqliteEngineName, SqliteEngineSource } from "./driver.ts";
import type { MessageRow, BlockRow, SessionRow, RefRow, MessageRefContentRow, MessageIdContentRow } from "./store.js";
import type { CoreMessage } from "acp-kernel";

// True once quick_check proved this process's index corrupt. such a boot is
// alarm-only by design (files stay put; the operator repairs/moves them by
// hand), so the #5188 demand-driven reopen must NOT keep re-scanning the same
// broken file set forever.
let integrityQuickCheckFailed = false;
export function hadIntegrityQuickCheckFailure(): boolean {
    return integrityQuickCheckFailed;
}

/** Test seam: clear the proven-corruption latch (see integrity-check.js' own
 *  test resets for the same pattern). */
export function resetIntegrityQuickCheckLatchForTests(): void {
    integrityQuickCheckFailed = false;
}

/** The process's effective storage stance: is the SQLite index the ONLY
 *  persistent copy (the pure-sqlite stance)? True exactly when the persist
 *  constructor's jsonWriterOff switch is in force — same knobs, same
 *  precedence, so the two can never disagree: effective mode full, sqlite
 *  backend, no encryption opt-out, and the envelope writer off (the
 *  pure-sqlite default or an explicit off).
 *
 *  Why it matters (owner policy 2026-11-21, the #7156 production incident):
 *  a proven-corrupt index.db in this stance has NO durable fallback behind
 *  it — the historical "loud alarm + start WITHOUT the index" contract would
 *  serve a near-empty, non-persistent JSON view and silently lose the
 *  durable history, which is WORSE than the corruption itself. In every
 *  other stance (explicit dual-write full, shadow, legacy, network
 *  backends, encryption) the envelopes remain a real recovery source and
 *  the historical contract applies.
 *
 *  Lives HERE (not in knobs.ts) because knobs.ts importing a storage module
 *  at top level flips the config/knobs/update module-evaluation order into
 *  a TDZ crash (update.ts calls knobs at top level; observed 2026-11-21). */
export function storageStancePureSqlite(
    env: NodeJS.ProcessEnv = process.env,
    fileUnified?: string,
    fileJsonWriter?: string,
    fileBackend?: string,
): boolean {
    if (resolveStorageMode(env, fileUnified) !== "full") return false;
    if (resolveBackendName(env, fileBackend) !== "sqlite") return false; // network backends keep the envelope as the sync read path
    return effectiveJsonWriterOff(env, fileJsonWriter, fileUnified);
}

/** Escape hatch for the pure-sqlite proven-corruption refusal:
 *  BILI_STORAGE_ALLOW_LEGACY_DEGRADE=1/true/on restores the historical
 *  alarm-and-degrade contract (start WITHOUT the index, serve the JSON path)
 *  even though the corrupt index is the only persistent copy. Explicitly
 *  dangerous — every turn served that way lands only in the non-durable
 *  view — so it is never the default and never implied by any config value. */
export function legacyDegradeAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
    const raw = (env.BILI_STORAGE_ALLOW_LEGACY_DEGRADE ?? "").trim().toLowerCase();
    return raw === "1" || raw === "true" || raw === "on";
}

/** Proven-corruption policy gate (owner policy 2026-11-21, #7156 incident).
 *  Shared by both proven-corruption branches of maybeOpen: it always latches
 *  the process verdict and records the boot failure (the status surface),
 *  then decides the outcome by storage stance:
 *   - PURE-SQLITE stance (envelopes are not a durable copy) and the escape
 *     hatch is NOT set → THROW the refusal: boot exits, data stays exactly
 *     where it is, operator fixes the files by hand (or sets the escape
 *     hatch). This stance historically degraded, which served a near-empty
 *     non-persistent JSON view over the only durable copy — strictly worse
 *     than refusing.
 *   - every other stance (explicit dual-write full, shadow, network
 *     backends) → fall through; the caller keeps the
 *     historical 2026-10-30 contract (loud alarm + start WITHOUT the index). */
function applyProvenCorruptionPolicy(
    dir: string,
    env: NodeJS.ProcessEnv,
    fileUnified: string | undefined,
    fileJsonWriter: string | undefined,
    fileBackend: string | undefined,
    detail: string,
    err: unknown,
): void {
    recordSidecarOpenFailure(detail);
    integrityQuickCheckFailed = true; // proven-corrupt: operator hand-fix only — no in-process auto-retry
    if (!storageStancePureSqlite(env, fileUnified, fileJsonWriter, fileBackend) || legacyDegradeAllowed(env)) return;
    // Over-record so the status wire carries the REFUSAL, not the historical
    // degrade wording (degradeReason() branches on this prefix).
    recordSidecarOpenFailure(`REFUSING TO START (pure-sqlite stance): ${detail}`);
    loggerLog(
        "error",
        `[storage] REFUSING TO START — the SQLite index (${path.join(dir, "index.db")}) is PROVEN CORRUPT (${detail}) and this process runs in the PURE-SQLITE stance, so the JSON envelopes are NOT a durable copy of your sessions — degrading to them would serve a near-empty, non-persistent view while your only durable history sits in the corrupt index. Refusing beats losing (2026-11-21 owner policy, #7156 incident). Fix it by hand: 1) back up ${path.join(dir, "index.db")}{,-wal,-shm}; 2) MOVE those files aside; 3) start again — the fresh index re-imports the JSON envelopes written since; 4) restore/recover what the backup can give (sqlite3 .recover is your friend). Set BILI_STORAGE_ALLOW_LEGACY_DEGRADE=1 only if you consciously accept serving the near-empty JSON-only view instead.`,
    );
    throw err;
}

const VERIFY_BATCH_SIZE = 32;

/** Bound transient CAS strings during normal cold loads, not the retained history. */
const VIEW_READ_BATCH_SIZE = 32;

interface ResidentFields {
    header: { requests: number; nextBlockId: number; activeBlockCount: number; mappedRefCount: number };
    metadata?: Record<string, unknown>;
    blockContents?: Map<string, { one: BlockView | null; full: BlockView }>;
}


/** #3133: read-back verification cadence — the verify leg (full read-back +
 *  double shadowDigest) is O(log) per save, while the drift it guards is a
 *  migration-parity property, not a per-commit one. The FIRST ingest of a
 *  session always verifies (cold-path full check), then every N-th. */
export const VERIFY_EVERY_INGESTS = 20;

/** #5744: wall-clock threshold for the slow-ingest warn (ms). The old
 *  request-level warn keyed on message count, which cannot separate a fast
 *  big session from a slow small one. */
const SLOW_INGEST_WARN_MS = 500;

/** #4323: consecutive sampled drifts required before escalating. A one-off
 *  drift is transient external churn (the watermark clear below heals it);
 *  N in a row proves the views are STRUCTURALLY divergent — the multi-writer
 *  signature (#394), where nothing this process does can converge them.
 *  Escalation = loud WARN with both sides' fold counts + freeze of THIS
 *  process's JSON envelope writes for the session (persist.ts consults
 *  envelopeFrozen on every save route); the unified store keeps receiving
 *  every save, and the first clean sample re-admits the session. */
export const DRIFT_ESCALATE_STREAK = 3;

/** #8210: the consecutive-ingest-failure counts at which a single loud ERROR
 *  escalation is emitted. The per-failure log line is deduped (#5140: one
 *  warn per distinct message), so a long persistence death left the host and
 *  panel blind — the field case ran 3,460 failed ingests over ~12h with the
 *  only signal being one warn. One line per threshold crossing keeps the log
 *  honest without re-spamming every save; the status wire (ingestFailures +
 *  sidecarLastError) carries the live count for the panel. */
export const INGEST_FAILURE_ESCALATION_STEPS: readonly number[] = [100, 1000, 10000, 100000];

/** #3823 + #4614: on win32 two open-time error strings are OS-level refusals,
 * not a corrupt index.db, so the generic "delete the file" recovery advice
 * misleads for that class — name the real suspects instead:
 *  - "unable to open database file" (SQLITE_CANTOPEN): antivirus/Defender
 *    holding the dir, OneDrive placeholder files, a path past MAX_PATH, or a
 *    restricted/sandboxed process (#3823 field report: a DSH-launched child at
 *    low integrity hit exactly this class on its CA bundle);
 *  - "attempt to write a readonly database" (SQLITE_READONLY family): the
 *    EXISTING index.db opened fine but the first write was refused — the
 *    #3823 mechanism surfacing differently once the file already exists
 *    (Windows integrity control / MIC No-Write-Up: a process launched at lower
 *    integrity than the file's label cannot write it; AV lock; exclusive
 *    concurrent writer). Deleting the file here is worse than useless: in
 *    unified-full mode it may hold the only copy of recent session state.
 * Empty elsewhere: every field instance of this failure domain is win32-x64
 * (#3338/#3385/#3788/#3823/#4614), and Linux/macOS causes (permissions, disk
 * full) are too varied to hint at usefully.
 * #5103: also applied to INGEST-time failures (noteIngestFailure) — the same
 * OS-refusal class surfaces after a successful open, so those warnings carry
 * this hint too. */
export function sqliteOpenFailureHint(err: string): string {
    if (process.platform !== "win32") return "";
    if (/unable to open database file/i.test(err)) {
        return ` (win32: the OS refused to open the file — check the Node runtime's integrity label FIRST (icacls "<path-to-node.exe>"; a Low label is refused by Windows integrity control even with correct ACLs, #5154), then antivirus/Defender locking the sessions dir, OneDrive placeholder files under the profile dir, or a path over 260 chars; if the label is clean, exclude %USERPROFILE%\\.local\\share\\${dataDirName()}\\ from antivirus real-time scanning; deleting the file will not clear a lock)`;
    }
    if (/attempt to write a readonly database/i.test(err)) {
        return " (win32: 'attempt to write a readonly database' on an EXISTING index.db = the file opened read-only and the first write was refused by the OS — most often Windows integrity control (a process running at Low integrity cannot write Medium-labeled files, and a DSH-spawned node.exe can itself carry a Low label, e.g. after a stray 'icacls /setintegritylevel Low' — #5154), less often antivirus/Defender or another bili/dsh process holding the files; check the PROCESS side first — run icacls on your node.exe and if it reports a Low label restore it with 'icacls <path-to-node.exe> /setintegritylevel Medium' — do NOT relabel the sessions dir Low to match (that cements the mislabel and drags every file down with it); do NOT delete the file — in unified-full mode it may hold the only copy of recent session state)";
    }
    return "";
}

/** #5627: single-line forensic form of a record() failure — the error, the
 *  failing PHASE, the session id, and the top stack frames. String(err)
 *  alone is worthless for engine-level failures (a RangeError says "Maximum
 *  call stack size exceeded" without saying WHERE); pre-fix both the warn
 *  line and stats.lastError (the panel/status carrier) discarded everything
 *  but the bare message, leaving such failures undiagnosable (#5627). Frames
 *  are trimmed so the line stays grep-able; shortenError() on the status
 *  side truncates the rest. */
export function formatShadowFailure(err: unknown, phase: string, sessionId: string | undefined): string {
    const detail = `${String(err)} | phase=${phase} | session=${sessionId ?? "-"}`;
    const stack = err instanceof Error ? err.stack : undefined;
    if (typeof stack !== "string") return cap(detail);
    const frames = stack
        .split("\n")
        .slice(1, 7)
        .map((l) => l.trim())
        .filter((l) => l.length > 0)
        .map((f) => (f.length > 96 ? `${f.slice(0, 96)}…` : f))
        .join(" <- ");
    return frames.length > 0 ? cap(`${detail} | ${frames}`) : cap(detail);
}

function cap(s: string): string {
    return s.length > 700 ? `${s.slice(0, 697)}...` : s;
}

// Canonical home for StorageMode/resolveStorageMode is src/knobs.ts (env-var
// discipline, #2030); re-exported here for the storage-layer importers.
export { resolveStorageMode, type StorageMode } from "../knobs.ts";

interface ShadowStats {
    ingests: number;
    deltaIngests: number;
    /** #3133: sampled read-back verifications RUN (verifyOk + verifyDrift
     *  ≤ this). Sampling, not removal — drift stays observable. */
    verifySamples: number;
    verifyOk: number;
    verifyDrift: number;
    imports: number;
    /** Retained on the status wire for panel compatibility. Never set to true
     *  anymore — the self-disable breaker was removed (2026-10-30 owner policy:
     *  index writes are never abandoned). Always false. */
    disabled: boolean;
    lastError: string | null;
    /** #3818: records skipped from the mirror because they carry orphan
     * blockContents (ids with no state.blocks entry) — hand-built archives
     * and web seeds; the JSON envelope remains the serving copy. */
    orphanSkips: number;
}

/**
 * #3818: true when blockContents carries ids that no state.blocks entry
 * claims. The unified ingest only materializes block rows for
 * state.blocks entries, so such records cannot round-trip through viewFor
 * without losing the orphans — they must keep serving from their JSON
 * envelope. Real kernel sessions never trip this (state.blocks retains
 * consumed blocks); hand-built archives and web seeds can.
 */
export function orphanContents(legacy: LegacySessionLike): boolean {
    if (legacy.blockContents.size === 0) return false;
    const known = new Set<string>();
    for (const block of legacy.state.blocks) known.add(block.blockId);
    for (const id of legacy.blockContents.keys()) {
        if (!known.has(id)) return true;
    }
    return false;
}

// The boundary plus five predecessors cover late edits to the most recent turn.
const PROBED_TAIL_SLOTS = 6;

function tailIdDigest(messages: CoreMessage[], count: number): string {
    const ids = new Array<string>(count);
    for (let i = 0; i < count; i++) ids[i] = messages[i].id;
    return sha256(JSON.stringify(ids));
}

export class UnifiedShadow {
    readonly mode: StorageMode;
    readonly stats: ShadowStats = { ingests: 0, deltaIngests: 0, verifySamples: 0, verifyOk: 0, verifyDrift: 0, imports: 0, disabled: false, lastError: null, orphanSkips: 0 };
    /** #3135 ④/#3818: sessions whose last sampled verify drifted. Members are
     *  served from the JSON envelope by persist.loadSync (while it exists)
     *  until a save verifies clean again; surfaced on /__bili/status wire as
     *  driftedSessions so drift is observable, not just logged. */
    readonly driftedSessions = new Set<string>();
    /** #4323: per-session consecutive sampled-drift count (resets on a clean
     *  sample). Per-process only, same as ingestCounts. */
    readonly driftStreaks = new Map<string, number>();
    /** #4323: sessions whose drift escalated to DRIFT_ESCALATE_STREAK — this
     *  process stops writing their JSON envelopes (persist.ts routes their
     *  saves index-only) so a multi-writer ping-pong (#394) can no longer
     *  churn the file copy; the first clean sample re-admits. */
    readonly frozenEnvelopeIds = new Set<string>();
    /** #5408: when (epoch ms) this process froze each session's envelope
     *  writes — feeds the status wire and the skip-save logs so a frozen
     *  session surfaces WITH an age and a reason instead of only a count. */
    private readonly frozenEnvelopeSince = new Map<string, number>();
    /** #7857-review F3: true when the store's legacy table group is absent
     *  (the 7-table egress shape). There the sampled unified-vs-legacy view
     *  comparison is structurally unverifiable: a NON-armed session's rows
     *  are projected core-only by design (ingestCoreSessionOnly), so the
     *  unified replay is empty while the live view holds the real history.
     *  Running the sampler would false-positive every 20th save (a DIGEST
     *  DRIFT error + watermark drop, then driftStreaks → DRIFT_ESCALATE_STREAK
     *  → frozenEnvelopeIds FROZEN — restart data loss for the very shape
     *  that must work). Armed sessions already bypass via egressOn; the
     *  egress probe remains the plane's sole verification here. */
    private skipViewVerification = false;
    /** #3931 step 3: the sqlite fast lane. Null when the selected backend
     *  is a network backend (mysql) — then every sync facade method below
     *  returns its miss value (null / [] / no-op) and callers fall back to
     *  the JSON envelope exactly as they do when no sidecar opened, while
     *  the async twins route through `backend`. The sqlite path stays
     *  byte-identical to the pre-step-3 behavior. */
    private readonly sync: UnifiedStore | null;
    /** Async contract backend (mysql when sync === null; SqliteBackend
     *  wrapper is NOT constructed on the sqlite path — record()/viewFor()
     *  keep calling the raw store synchronously). */
    private readonly backend: StorageBackend | null = null;
    /** Serializes async-backend work (record queue) the way the sync store
     *  implicitly serialized inside one event-loop turn. */
    private queueTail: Promise<void> = Promise.resolve();
    private readonly legacyLoad: (record: unknown) => LegacySessionLike | null;
    /** #5103: the sqlite file behind this shadow (null on network backends).
     *  Ingest-failure warnings must name it — a warning without a path left
     *  users hunting %TEMP% logs for which file said what (#5103). */
    private readonly dbPath: string | null;
    /** Streak gauge for diagnostics/wire only — it never disables anything
     *  (the breaker was removed, 2026-10-30 owner policy); resets on the next
     *  successful ingest. */
    private consecutiveFailures = 0;
    /** #3133: per-session ingest counters (verify sampling). Per-process
     *  only — nothing persisted, no schema change. */
    private readonly ingestCounts = new Map<string, number>();
    // Ordered ids preserve duplicates and non-monotone seqs. Each prefix owns its
    // version even if a save to another session already observed a foreign commit.
    private readonly committedTails = new Map<string, { ids: string; count: number; version: number }>();

    private rememberTail(legacy: LegacySessionLike): void {
        this.committedTails.delete(legacy.id);
        const messages = legacy.lastMessages;
        const version = this.sync?.lastIngestDataVersion;
        if (!messages?.length || version === undefined) return;
        // Eviction costs one full ingest. Never retain the message payloads.
        if (this.committedTails.size >= 2048) {
            const oldest = this.committedTails.keys().next();
            if (!oldest.done) this.committedTails.delete(oldest.value);
        }
        this.committedTails.set(legacy.id, { ids: tailIdDigest(messages, messages.length), count: messages.length, version });
    }
    /** Warn-dedup key of the last logged failure — the error message itself
     *  (#5140: one warn per distinct message, no per-turn spam). #5627 makes
     *  the message victim-specific where possible, so distinct victims still
     *  each warn once. */
    private lastWarnKey: string | null = null;

    private constructor(mode: StorageMode, store: UnifiedStore | null, legacyLoad: (record: unknown) => LegacySessionLike | null, backend?: StorageBackend, dbPath?: string) {
        this.mode = mode;
        this.sync = store;
        if (store === null) this.backend = backend ?? null;
        this.legacyLoad = legacyLoad;
        this.dbPath = dbPath ?? null;
    }

    /** #5103 / 2026-10-30 owner policy (never abandon index writes): record
     *  every ingest failure with the file named — but the SAME error message
     *  warns once (a permanently broken index must not add a log line to
     *  every turn), while any NEW message warns immediately.
     *  Nothing is ever disabled; the next save retries the write
     *  unconditionally.
     *  #5627: the recorded detail names the failing PHASE + SESSION + top
     *  stack frames (formatShadowFailure) — an engine verdict like
     *  "RangeError: Maximum call stack size exceeded" names nothing on its
     *  own. The dedup key stays the MESSAGE (the #5140 pin: one warn per
     *  distinct message), and the enrichment makes that key honest: the
     *  serializer re-throw names the offending row (#5627), so distinct
     *  victims carry distinct messages and each still gets its ONE warning,
     *  while shared-root-cause failures (one SQLITE_BUSY across many
     *  sessions) stay a single line. stats.lastError always carries the
     *  LATEST failure's full detail regardless of dedup. */
    private noteIngestFailure(err: unknown, phase: string, sessionId?: string): void {
        const detail = formatShadowFailure(err, phase, sessionId);
        this.consecutiveFailures += 1;
        this.stats.lastError = detail;
        const key = String(err);
        if (key !== this.lastWarnKey) {
            this.lastWarnKey = key;
            loggerLog("warn", `[storage] unified sidecar ${this.dbPath ?? "backend"} failed to ingest (${this.consecutiveFailures} in a row; ${detail})${sqliteOpenFailureHint(String(err))} — the index write will be RETRIED on every subsequent save until it succeeds again (no self-disable; the JSON envelope keeps serving meanwhile)`);
        }
        // #7156 (2026-11-21): open no longer writes — with the per-session
        // watermark prime, the FIRST write of a process happens at its first
        // ingest. If that write hits proven corruption before the integrity
        // verdict has landed (large store: async quick_check in flight, or a
        // cached .chk verdict skipped the rescan), say so LOUDLY and trip the
        // latch so the status surface shows the proven-corrupt state; the
        // save itself falls back to the envelope as usual (the warn above).
        const corruption = sqliteCorruptionDetail(err);
        if (corruption !== null) {
            integrityQuickCheckFailed = true;
            loggerLog("error", `[storage] index.db FAILED at an ingest write (${corruption}) — the integrity check has not run/landed yet (large store / cached verdict), so the corruption surfaced here instead of at quick_check. No file moved, no copy, no automatic rebuild (2026-10-30 owner policy): back up ${this.dbPath ?? "index.db"}{,-wal,-shm}, then MOVE those files aside by hand and start again (#7156)`);
        }
        // #8210: the per-failure lines above are deduped (#5140) — a 12-hour
        // persistence death (3,460 failed ingests in the field) left the host
        // and panel blind because nothing RE-escalated. Cross a threshold and
        // emit one clear ERROR so the streak is unmistakable in the log; the
        // status wire (ingestFailures + sidecarLastError) carries the same
        // fact for the panel. One line per threshold, not per failure.
        if (INGEST_FAILURE_ESCALATION_STEPS.includes(this.consecutiveFailures)) {
            loggerLog("error", `[storage] ${this.consecutiveFailures} CONSECUTIVE ingest failures on ${this.dbPath ?? "backend"} — persistence has been failing every save since the first one; the JSON envelope keeps serving but NOTHING new is being durably written. Check the panel's storage section (ingestFailures) and the first failure above for the cause.`);
        }
    }

    /** #3931 step 3: true when this shadow rides a network backend (mysql).
     *  Sync facade methods miss; async twins carry the traffic. */
    get isAsyncBackend(): boolean {
        return this.sync === null;
    }

    /** Honest engine label for status surfaces (sqlite keeps the raw store
     *  introspection; mysql reports itself). */
    get engineInfo(): { name: string; source: string } {
        return this.sync
            ? { name: this.sync.engine, source: this.sync.engineSource }
            : { name: "mysql", source: "network" };
    }

    /** #8210: the current consecutive-ingest-failure streak, exposed for the
     *  status wire. The per-failure log line is deduped (#5140) so a 12-hour
     *  persistence death left the panel/host blind; the streak + latest error
     *  on the wire is what makes "persistence is dead" visible without
     *  re-reading the log. Resets to 0 on the next successful ingest. */
    get ingestFailures(): number {
        return this.consecutiveFailures;
    }

    /** Opens the sidecar when a knob asks for one; null (no cost) otherwise.
     *  THROWS when the environment is broken (transient open failures) or
     *  when a PROVEN-corrupt index would leave a pure-sqlite process without
     *  any durable copy (owner policy 2026-11-21, #7156 incident) and the
     *  BILI_STORAGE_ALLOW_LEGACY_DEGRADE escape hatch is not set — boot
     *  refuses on the thrown error instead of degrading. */
    static maybeOpen(
        dir: string,
        env: NodeJS.ProcessEnv = process.env,
        legacyLoad?: (record: unknown) => LegacySessionLike | null,
        fileUnified?: string,
        fileWalLimit?: number,
        fileBackend?: string,
        fileJsonWriter?: string,
    ): UnifiedShadow | null {
        const mode = resolveStorageMode(env, fileUnified);
        const walLimit = resolveStorageWalJournalSizeLimit(env, fileWalLimit);
        // #3931: the backend seam. Step 1 keeps sqlite as the only real
        // implementation; a non-sqlite selection (e.g. "mysql", step 2)
        // logs ONE notice line and stays on sqlite rather than crashing
        // boots — the hard error lives at openBackend() for the paths that
        // open a backend directly (export).
        // The notice judges the RAW selection (#3932 review): resolveBackendName's
        // output would have collapsed typo'd names to sqlite and silenced them.
        const selected = selectedBackendRaw(env, fileBackend);
        if (selected && selected !== "sqlite") {
            const notice = backendSelectionNotice(selected);
            if (notice) loggerLog("warn", notice);
        }
        let store: UnifiedStore;
        try {
            try {
                store = UnifiedStore.open(`${dir}/index.db`, undefined, {
                    walJournalSizeLimitBytes: walLimit,
                    // KDD #25 (discussions/7735): an eg-mode fresh database gets
                    // only the core trio + egress groups; the 12 legacy tables
                    // are probed back in on a later open once the flag is off.
                    // BILI_TEST_FORCE_FULL_DDL (TEST-ONLY escape hatch): suites
                    // asserting the LEGACY table shape while egressPlane=1
                    // simulate a pre-gate DB and set it — production never does.
                    legacyTables: !egressPlaneGateOn() || !!process.env.BILI_TEST_FORCE_FULL_DDL,
                });
            } catch (err) {
                // #4175: anything else throwing StorageIntegrityError means quick_check
                // proved the file set corrupt — handled below WITHOUT moving any file
                // (#4626-era owner decision, 2026-10-30).
                if (!(err instanceof StorageIntegrityError)) throw err;
                // #4626-era owner decision chain — FINAL form (2026-10-30):
                // quick_check PROVED this file set corrupt. Nothing moves,
                // nothing is copied, nothing is rebuilt automatically
                // (auto-recovery from the JSON envelopes was withdrawn too:
                // with BILI_STORAGE_JSON_WRITER=off the index is the sole
                // durable copy), and bili STARTS ANYWAY, serving from the
                // envelopes — with a loud alarm naming the manual fix.
                // writerOffActive() sees no sidecar, so even a jsonWriter=off
                // operator keeps persisting every turn to the envelopes; no
                // turn ever lands somewhere unsafe — UNLESS the process is in
                // the pure-sqlite stance, where the envelopes are NOT a
                // durable copy: that case no longer degrades, it refuses (the
                // 2026-11-21 layer below). The corrupt set stays
                // EXACTLY in place: an operator repairs it or moves it aside
                // by hand (back up first) and the next start picks up a fresh
                // index that re-imports the envelopes. Transient open
                // failures below are a different category ("environment
                // broken", not "data proven bad") and still refuse.
                // Owner policy 2026-11-21 layer (on top of the 2026-10-30
                // degrade contract): in the PURE-SQLITE stance the envelopes
                // are not a durable copy, so this branch THROWS the refusal
                // (boot exits) unless BILI_STORAGE_ALLOW_LEGACY_DEGRADE is
                // set; every other stance falls through to the historical
                // alarm + return null below.
                applyProvenCorruptionPolicy(dir, env, fileUnified, fileJsonWriter, fileBackend, `integrity quick_check failed: ${err.detail}`, err);
                loggerLog(
                    "error",
                    `[storage] index.db FAILED its integrity quick_check (${err.detail}) — starting WITHOUT the index (no file moved, no copy, no automatic rebuild; 2026-10-30 owner policy): back up ${path.join(dir, "index.db")}{,-wal,-shm}, then MOVE those files aside by hand and start again — the fresh index re-imports the JSON envelopes (#4175/#4626/#4816)`,
                );
                return null;
            }
            // #3285 (2026-11-21 per-session rework): watermark trust no longer
            // gets a global open-time reset — it would make OPEN a write and
            // touch every session (the #7156 first-write hazard). Each
            // session's foreign watermark is dropped lazily on this process's
            // first touch of it, right before the watermark is read (below).
        } catch (err) {
            // The inner gate's refusal throw (or any StorageIntegrityError the
            // inner catch let through) re-enters THIS catch — it is already
            // fully handled (latched, recorded, logged); re-throw untouched
            // instead of double-processing it as a first-post-open-write
            // failure (that path only ever sees raw driver errors).
            if (err instanceof StorageIntegrityError) throw err;
            const errStr = String(err);
            // #7156: corruption-shaped failures CAN reach here. When the
            // integrity check did not run synchronously — a store over the
            // 512 MiB sync threshold checks in the background, or a poisoned
            // .chk verdict cache skipped the rescan (see the close-time gate
            // in store.ts) — the corruption surfaces at the FIRST post-open
            // write (an open-path write: migration/DDL) instead of at quick_check.
            // Classify it exactly like the inner catch: proven-corrupt →
            // start WITHOUT the index, files left in place, loud alarm naming
            // the manual fix (2026-10-30 owner policy).
            const corruptionDetail = sqliteCorruptionDetail(err);
            if (corruptionDetail !== null) {
                // The opened handle is abandoned (GC releases it) rather than
                // close()'d: close() would run the close-time integrity-cache
                // refresh, and a runtime corruption finding must NOT write the
                // verdict cache (owner policy 2026-10-30: runtime findings are
                // alarm-only, no cache write — writing "ok" here would re-stamp
                // the poisoned verdict). The operator moves the files aside by
                // hand, so the uncheckpointed -wal state is moot.
                // Same 2026-11-21 layer as the quick_check branch: pure-sqlite
                // stance THROWS the refusal here too (the corruption surfaced
                // at the first post-open write instead of at quick_check —
                // large store / cached verdict); every other stance keeps the
                // historical alarm + return null below.
                applyProvenCorruptionPolicy(dir, env, fileUnified, fileJsonWriter, fileBackend, `first post-open write failed: ${corruptionDetail}`, err);
                loggerLog(
                    "error",
                    `[storage] index.db FAILED at an open-path write (${corruptionDetail}) — the integrity check did not run synchronously (large store / cached verdict), so the corruption surfaced here instead of at quick_check. Starting WITHOUT the index (no file moved, no copy, no automatic rebuild; 2026-10-30 owner policy): back up ${path.join(dir, "index.db")}{,-wal,-shm}, then MOVE those files aside by hand and start again — the fresh index re-imports the JSON envelopes (#7156/#4175/#4626)`,
                );
                recordSidecarOpenFailure(`open-path write failed: ${corruptionDetail}`);
                integrityQuickCheckFailed = true; // proven-corrupt: operator hand-fix only — no in-process auto-retry
                return null;
            }
            // Deleting the index cannot fix a no-engine failure (the engine is
            // missing from the process, not from the file), so the deletion
            // hint below must not be offered for those shapes.
            // #4626-era owner decision chain (2026-10-30): every OTHER
            // sidecar-open failure REFUSES TO START instead of degrading —
            // a boot that silently falls back to legacy JSON is exactly the
            // "degraded mode" that policy forbids. The hint below names the
            // two manual moves for the shapes that CAN be fixed by hand, and
            // the loud log line carries the file path + the exact reason.
            const hint = sqliteOpenFailureHint(errStr);
            const tail = /no SQLite engine available/i.test(errStr)
                ? ""
                : hint !== "" ? `; ${hint}` : "; check file/OS state (CANTOPEN/readonly) or move index.db{,-wal,-shm} aside after backing up to force a fresh rebuild";
            loggerLog(
                "error",
                `[storage] unified sidecar failed to open ${dir}/index.db (${errStr}) — REFUSING TO START (owner policy 2026-10-30: NO degradation in any case — fix the environment or set BILI_STORAGE_UNIFIED=legacy explicitly to serve JSON-only${tail})`,
            );
            recordSidecarOpenFailure(errStr);
            throw err;
        }
        const shadow = new UnifiedShadow(mode, store, legacyLoad ?? (() => null), undefined, path.join(dir, "index.db"));
        if (store.hasLegacyTables() === false) shadow.skipViewVerification = true;
        recordSidecarInstance(shadow);
        const engineTag = ` [engine: ${store.engine}/${store.engineSource}]`;
        const walTag = ` [wal-cap: ${walLimit}]`;
        // #7408: the FULL-mode line must state the ACTUAL writer state and
        // selection — the pre-#6480 wording ("legacy files keep being
        // written — unset the knob to roll back") is false under the
        // pure-sqlite default (no knob set, envelopes NOT written) and
        // contradicted the accurate jsonWriter-off line printed by persist.
        // At this point mode is full, the backend is sqlite (mysql logs its
        // own line in openAsync), and encryption-blocking never reaches here
        // (persist gates the open), so effectiveJsonWriterOff equals the
        // jsonWriterOff persist.ts computes for save decisions.
        const sqliteSelection = unifiedSelectionIsSqlite(env, fileUnified);
        const selection = sqliteSelection
            ? "pure-sqlite selection (storage.unified absent or =sqlite)"
            : "storage.unified=full or BILI_STORAGE_UNIFIED=full";
        const writerOff = effectiveJsonWriterOff(env, fileJsonWriter, fileUnified);
        loggerLog(
            "info",
            mode === "full"
                ? writerOff
                    ? `[storage] unified FULL mode ENABLED (${selection}): index.db is the load path AND the only persistent copy — JSON envelopes are not written; restore dual-write with storage.jsonWriter=on${engineTag}${walTag}`
                    : `[storage] unified FULL mode ENABLED (${selection}): index.db is the load path (unified-first, legacy fallback); legacy files keep being written — ${sqliteSelection ? "remove the explicit storage.jsonWriter=on to return to the pure-sqlite default" : "unset the knob to roll back"}${engineTag}${walTag}`
                : `[storage] unified shadow mode ENABLED (storage.unified=shadow or BILI_STORAGE_UNIFIED): every session write is double-ingested into index.db and digest-reconciled${engineTag}${walTag}`,
        );
        return shadow;
    }

    /** #3931 step 3: async open for network backends. sqlite resolves
     *  synchronously through maybeOpen (same instance, zero behavior
     *  change); mysql opens the pool + runs DDL via backend.init() and can
     *  only be awaited — SessionStore assigns this.shadow when it resolves
     *  and `ready()` gates the async consumers (saves/boot/admin). */
    static async openAsync(
        dir: string,
        env: NodeJS.ProcessEnv = process.env,
        legacyLoad?: (record: unknown) => LegacySessionLike | null,
        fileUnified?: string,
        fileWalLimit?: number,
        fileBackend?: string,
        fileMysqlDsn?: string,
        fileJsonWriter?: string,
    ): Promise<UnifiedShadow | null> {
        const backendName = resolveBackendName(env, fileBackend);
        if (backendName !== "mysql") return UnifiedShadow.maybeOpen(dir, env, legacyLoad, fileUnified, fileWalLimit, fileBackend, fileJsonWriter);
        const mode = resolveStorageMode(env, fileUnified);
        const dsn = (env.BILI_MYSQL_DSN ?? fileMysqlDsn ?? "").trim();
        if (!dsn) {
            const msg = "[storage] storage.backend=mysql selected but no DSN is configured (BILI_MYSQL_DSN or storage.mysql.dsn) — REFUSING TO START; configure the DSN or unset storage.backend (see the CONFIGURATION storage section)";
            loggerLog("error", msg);
            recordSidecarOpenFailure("mysql backend selected without a DSN");
            throw new Error(msg);
        }
        try {
            const backend = await openBackend("mysql", dsn);
            await backend.init?.();
            const shadow = new UnifiedShadow(mode, null, legacyLoad ?? (() => null), backend);
            recordSidecarInstance(shadow);
            loggerLog("info", `[storage] unified ${mode === "full" ? "FULL" : "shadow"} mode on the MYSQL backend (dsn host ${dsn.replace(/:[^:@/]*@/, ":***@")}) — async shadow facade; JSON envelopes keep being written (writerOff is sqlite-only)`);
            return shadow;
        } catch (err) {
            const errStr = String(err);
            loggerLog("error", `[storage] mysql backend failed to open (${errStr}) — REFUSING TO START (no degradation in any case, 2026-10-30 owner policy); fix the connection or unset storage.backend`);
            recordSidecarOpenFailure(errStr);
            throw err;
        }
    }

    /** #4942 test seam: build a shadow directly on an async backend without
     *  env-driven open or sidecar-instance registration (hermetic suites
     *  stub the StorageBackend contract; see tests/storage-mysql-seam.test.ts). */
    static fromBackend(mode: StorageMode, backend: StorageBackend, legacyLoad?: (record: unknown) => LegacySessionLike | null): UnifiedShadow {
        return new UnifiedShadow(mode, null, legacyLoad ?? (() => null), backend);
    }

    /** True when reads should go unified-first (full mode). A failing sidecar
     *  still serves reads through the drift/lag guards (loadSync watermark +
     *  #4323 richer-view pick), so ingest health is not part of this gate. */
    get readsUnified(): boolean {
        return this.mode === "full";
    }

    // engine/engineSource introspection lives in engineInfo (sqlite-only
    // diagnostics widened for network backends); runtime-status reads that.

    /** Ingest + verify one committed record. Never throws.
     *
     *  `rawTail` (#2960 ⑤): the live in-memory conversation tail when the
     *  caller has one. The envelope persists only a pruned+truncated view of
     *  it (boundedFoldedSnapshot) — the unified store is supposed to hold the
     *  message log authoritatively, so the ingest uses the raw tail whenever
     *  available; both digest legs go through the same override, so parity
     *  accounting stays honest. */
    record(record: unknown, rawTail?: { lastMessages: CoreMessage[]; lastMessagesFolded?: boolean }): void {
        // #3931 step 3: network backend — the ingest runs on the serial
        // queue (fire-and-forget; failures are logged once per distinct message — never disabled).
        if (this.sync === null) {
            this.enqueueAsyncRecord(record, rawTail);
            return;
        }
        // #5627: which stage is running — the failure forensics must name
        // the operation that died, not just the engine's one-line verdict.
        let phase = "legacy-load";
        let sessionId: string | undefined;
        try {
            const loaded = this.legacyLoad(record);
            if (!loaded) return;
            sessionId = loaded.id;
            // #4216/#4242: the reap shape (blockContents without their
            // state.blocks entries) is now REPRESENTABLE — planIngest
            // journals the orphan contents into sessions.orphans_json and
            // the store merges it in the same transaction, while the blocks
            // stale-sweep drops the reaped rows. The old early-return here
            // froze every subsequent save for such sessions (rows stuck at
            // hours-old state, #4216). Normal ingest for everyone.
            let legacy = loaded;
            let hasRawTail = false;
            if (rawTail && rawTail.lastMessages.length > 0) {
                hasRawTail = true;
                legacy = { ...legacy, lastMessages: rawTail.lastMessages, lastMessagesFolded: rawTail.lastMessagesFolded === true };
            }
            // #3133 watermark: pay the full O(log) ingest only when the
            // trusted-prefix probe cannot vouch for the stored prefix —
            // steady-state saves check ordered ids and a bounded payload window.
            // Any doubt (no watermark, foreign edit, tail shorter than the
            // watermark, snapshot-bearing session) falls back to the exact
            // full path below; the delta itself re-verifies the boundary
            // inside the ingest transaction. A full fallback must still own
            // that same tail before it can retire any rows.
            // #5744: wall-clock guard on the ingest itself — message count is
            // a bad proxy (one reporter session: 0.8s and 14.5s saves at the
            // SAME ~3k msgs). Names the path so a spike is attributable
            // (delta fast path vs full fallback) without a profiler.
            const tIngestStart = performance.now();
            let ingestPath = "delta";
            phase = "ingest-delta";
            // #5677: while drift-latched the sampled digest has PROVEN the
            // stored view diverges from the live one — vouching for a trusted
            // prefix is exactly the trust that sample just voided. A host that
            // re-writes history slots below the watermark on every save (the
            // #4614 producer class) makes the delta path re-diverge within ≤
            // VERIFY_EVERY_INGESTS saves of each heal, so the samples drift in
            // a row, the streak escalates and the envelope freezes — the
            // chronic ESCALATED→FROZEN loop reported in #5677. Forcing the
            // exact full path for every latched save keeps both legs
            // same-generation at sample time: the next sample passes, the
            // latch releases, the delta resumes. Bounded cost (full ingest per
            // save) paid only by sessions whose views are already proven
            // divergent; healthy sessions never see it.
            const previous = hasRawTail && !legacy.lastMessagesFolded && legacy.metadata?.egressAuthority !== true
                ? this.committedTails.get(legacy.id) : undefined;
            // Keep the exact ordered pointers for a conditional fallback after a delta miss.
            const mark = this.readIngestMark(legacy.id);
            const deltaApplied = !this.driftedSessions.has(legacy.id) && this.ingestDelta(legacy, hasRawTail, mark);
            if (!deltaApplied) {
                ingestPath = "full";
                phase = "plan-ingest";
                const plan = planIngest(legacy);
                phase = "ingest-session";
                // #3285: only a raw-tail plan is the complete log — that is
                // what lets the full path sweep foreign rows as stale.
                // #5408: while drift-latched the ENVELOPE is what loadSync
                // serves (the latch exists because the index diverged from
                // it), so the index must converge to THAT view — sweep on
                // every latched full ingest even without a raw tail. Before
                // this, a folded-resident save (no raw tail) never swept:
                // foreign rows rode every replay and the drift could never
                // clear on its own (the incident behind #5408 sat frozen for
                // 8h on exactly this shape).
                const completeLog = hasRawTail || this.driftedSessions.has(legacy.id);
                if (!this.sync.ingestSession(plan, undefined, { completeLog, fallbackTailSeqs: mark?.tailSeqs })) {
                    this.committedTails.delete(legacy.id);
                    throw new Error("session advanced during ingest planning");
                }
                this.rememberTail(legacy);
            }
            this.stats.ingests++;
            const ingestMs = Math.round(performance.now() - tIngestStart);
            if (ingestMs > SLOW_INGEST_WARN_MS) {
                // #5744: attach WAL forensics so a stall spike can be attributed
                // to a checkpoint burst (multi-second tick inside the window)
                // instead of per-row statement cost — read-only, warn path only.
                const walSuffix = this.sync.walDiagnosticsSuffix() ?? "";
                loggerLog("warn", `[storage] slow-ingest: ${legacy.id} path=${ingestPath} took=${ingestMs}ms${walSuffix} — synchronous per-save storage work is starving the event loop (#5744); path=full means the delta fast path fell back (watermark missing/cleared or tail shape changed)`);
            }
            // #3133 sampled verification: ingest integrity is already guarded
            // by the SQLite write path; the read-back digest is a migration
            // parity oracle, so it runs on the first ingest of a session and
            // then every VERIFY_EVERY_INGESTS-th (drift stays observable via
            // stats.verifyDrift on the sampled saves).
            // #7439 R-C step 1: a session latched before egress recording
            // started is re-admitted here once — the flow table is the single
            // byte generation (ruling 5: server canonical, never client
            // bytes), so the drift it was latched for can no longer recur;
            // the skipLastMessages gate in BatchedViewVerification (wired
            // from egressAuthority) prevents re-latching on subsequent
            // samples. Clearing the stale latch restores the delta fast path
            // for sessions that were already on the O(rows) full-ingest path.
            phase = "verify-sample";
            const count = (this.ingestCounts.get(legacy.id) ?? 0) + 1;
            this.ingestCounts.set(legacy.id, count);
            // #7574: only while the plane is switched ON. The marker is saved
            // with the session, so after an install turns the plane off it
            // would otherwise keep the sampled verification off and keep the
            // delta fast path latched forever for that session.
            if (legacy.metadata?.egressAuthority === true && egressPlaneGateOn() && this.driftedSessions.delete(legacy.id)) {
                this.driftStreaks.delete(legacy.id);
                if (this.frozenEnvelopeIds.delete(legacy.id)) {
                    this.frozenEnvelopeSince.delete(legacy.id);
                    loggerLog("info", `[storage] egress-active ${legacy.id}: stale drift latch cleared — flow table is the single byte generation, delta fast path restored (#7439 R-C)`);
                }
            }
            // #7439 item 1: BatchedViewVerification is disabled for egress-on
            // sessions — its two legs are messages-reconciliation, and keeping
            // it re-latches the known canonical≠client divergence (the #5677
            // chronic loop source). The egress probe (client bytes vs flow
            // sampled rows) is the sole verification for egress-on sessions.
            const egressOn = legacy.metadata?.egressAuthority === true && egressPlaneGateOn();
            if (!egressOn && !this.skipViewVerification && (count - 1) % VERIFY_EVERY_INGESTS === 0) {
                this.stats.verifySamples++;
                // Only a raw append has an authoritative, previously trusted prefix.
                // Repair once and require a fresh sample before clearing any latch.
                const prefixEnd = deltaApplied && previous ? previous.count - PROBED_TAIL_SLOTS : 0;
                const store = this.sync;
                const sample = () => store.readSnapshot(() => verifyStoredView(store, legacy, prefixEnd));
                let verified = sample();
                if (previous && verified?.repairable) {
                    try {
                        const opts = { completeLog: true, expectedDataVersion: previous.version };
                        if (this.sync.ingestSession(planIngest(legacy), undefined, opts)) {
                            this.rememberTail(legacy);
                            verified = sample();
                        }
                    } catch {
                        // Preserve the original drift diagnosis and full-ingest retry.
                        loggerLog("warn", `[storage] sampled prefix repair failed for ${legacy.id}`);
                    }
                }
                if (!verified || (!verified.matches && !store.clearSampledWatermark(verified.sessionRow))) {
                    // A peer superseded this sample. A stale observation must not
                    // latch drift, escalate the streak or vouch for a prefix.
                    this.committedTails.delete(legacy.id);
                    this.consecutiveFailures = 0;
                    return;
                }
                warnTailGaps(legacy.id, verified);
                if (!verified.matches) {
                    this.stats.verifyDrift++;
                    // #3919: membership from BEFORE this add is the repeat
                    // signal — two consecutive sampled drifts mean the views
                    // are NOT converging (the watermark clear healed nothing),
                    // which is the structural-drift signature the user needs
                    // to distinguish from one-off external churn.
                    const repeat = this.driftedSessions.has(legacy.id);
                    this.driftedSessions.add(legacy.id);
                    // #4323: count CONSECUTIVE sampled drifts — membership alone
                    // caps at "repeat yes/no" and cannot distinguish 3+ samples.
                    // N in a row marks a STRUCTURAL divergence: the watermark
                    // clear healed nothing. Note the drift can be a single-
                    // instance artifact (#4392 — digest shape), not only the
                    // multi-writer #394 case; escalate ONCE at the threshold
                    // with a loud WARN naming both sides' fold counts, then
                    // freeze THIS process's envelope writes for the session so
                    // the ping-pong stops churning the file copy (persist.ts
                    // consults envelopeFrozen on every save route; the unified
                    // store keeps receiving every save either way).
                    const streak = (this.driftStreaks.get(legacy.id) ?? 0) + 1;
                    this.driftStreaks.set(legacy.id, streak);
                    // #3919: the digest says WHICH bytes disagree but not WHERE —
                    // append the field-level diagnosis (diverged dimensions +
                    // first divergent tail slot, fingerprints only, never body
                    // text) so one log line is enough to classify the trigger.
                    // The line prefix stays byte-identical for existing greps.
                    // #5408: computed BEFORE the escalation so the ESCALATED
                    // warn carries it too — that line is the one operators see
                    // when they grep for the freeze, and "diverged: state"
                    // without the sub-key drill-down left #5408 undiagnosable.
                    let diagnosis = "";
                    try {
                        diagnosis = formatDriftDiagnostics(verified.diagnostics);
                    } catch {
                        // diagnostics must never break the heal path
                    }
                    if (streak === DRIFT_ESCALATE_STREAK) {
                        this.frozenEnvelopeIds.add(legacy.id);
                        // #5408: stamp WHEN this process froze the writes — the
                        // skip-save logs and the status wire surface the age.
                        this.frozenEnvelopeSince.set(legacy.id, Date.now());
                        let sides = "";
                        try {
                            const envBlocks = legacy.state.blocks.filter((b) => b.active).length;
                            const idxBlocks = verified.activeBlocks;
                            sides = ` [envelope ${envBlocks} active block(s) vs index ${idxBlocks}]`;
                        } catch {
                            // counts must never break the heal path
                        }
                        loggerLog("warn", `[storage] DIGEST DRIFT ESCALATED for ${legacy.id}: ${streak} consecutive sampled drifts — the views have stopped converging${sides}${diagnosis}. Both legs are built in THIS process, so a persistent gap is a digest-shape mismatch first (field only one leg builds, ordering — #4392) and only then a writer: known producers are a second bili instance sharing one sessions dir (#394 anti-pattern; second-instance detection: #4177), or ONE host re-writing history slots below the ingest watermark on every save (the delta fast path skips them by design, so the sampled backstop cannot converge against a repeating trigger — #4614). Freezing THIS process's JSON envelope writes for the session until a clean sample re-admits it — the unified store keeps receiving every save (#4323)`);
                    }
                    // Panels consume {disabled, lastError} — make the sampled
                    // degradation visible there, not just in the counter/log.
                    this.stats.lastError = `digest drift for ${legacy.id}: unified replay != legacy load view`;
                    // #3166 review: the backstop must heal, not only report —
                    // the watermark still vouches for a prefix the digest just
                    // proved stale (e.g. an envelope re-render or interior
                    // rewrite below the boundary), and every same-length save
                    // would re-take the unverified empty delta against it.
                    // Drop the watermark so the next save re-points every
                    // tail slot through the exact full path (divergence
                    // window bounded to ≤ VERIFY_EVERY_INGESTS saves).
                    this.committedTails.delete(legacy.id);
                    loggerLog("error", `[storage] unified shadow DIGEST DRIFT for ${legacy.id}: unified replay != legacy load view${repeat ? " (repeat: consecutive sampled drift — the views are not converging)" : ""}${diagnosis} — dropped the ingest watermark, the next save re-ingests the full tail`);
                } else {
                    this.stats.verifyOk++;
                    // #3135 ④/#3818: a clean sample re-admits the session to
                    // index-first reads (the watermark re-verify path above
                    // proved the views converged again).
                    this.driftedSessions.delete(legacy.id);
                    // #4323: convergence also ends the streak and unfreezes
                    // this process's envelope writes for the session.
                    this.driftStreaks.delete(legacy.id);
                    if (this.frozenEnvelopeIds.delete(legacy.id)) {
                        this.frozenEnvelopeSince.delete(legacy.id);
                        loggerLog("info", `[storage] drift resolved for ${legacy.id}: clean sample re-admits the session — envelope writes resume (#4323)`);
                    }
                }
            }
            this.consecutiveFailures = 0;
        } catch (err) {
            this.noteIngestFailure(err, phase, sessionId);
        }
    }

    private readIngestMark(sessionId: string) {
        if (!this.sync) return null;
        try {
            // #3285: disown an inherited watermark on first touch.
            this.sync.primeIngestTrust(sessionId);
            return this.sync.ingestWatermark(sessionId);
        } catch {
            // Missing or unreadable pointers require a full ingest.
            return null;
        }
    }

    /** #3133 delta ingest attempt for one record's legacy view — returns
     *  true when the incremental path committed. Every doubt
     *  routes to `false` (→ the caller's full ingest); failures here must
     *  never throw into record(), whose catch counts toward disabling the
     *  shadow — a watermark hiccup is not a storage health problem. */
    private ingestDelta(legacy: LegacySessionLike, hasRawTail: boolean, mark = this.readIngestMark(legacy.id)): boolean {
        if (this.sync === null) return false;
        try {
            const previous = this.committedTails.get(legacy.id);
            if (!mark || !previous || previous.count !== mark.tailSeqs.length) return false;
            // The pre-transaction probe is an optimization (skip building a
            // doomed plan); ingestSession re-verifies the boundary inside
            // BEGIN IMMEDIATE, which is the authoritative check.
            const boundary = this.sync.probeIngestBoundary(legacy.id, mark.seq);
            if (!boundary) return false;
            // #3919: the head slot of the trusted prefix rides the same
            // positional assumption as every slot below the boundary — probe
            // its stored identity too so prefix rewrites fail the delta NOW
            // instead of waiting for the sampled verify. trustedLen === 1:
            // the head IS the boundary slot, already probed above. A MISSING
            // row means a dangling pointer — refuse, never trust.
            let head: { msgId: string } | undefined;
            if (mark.tailSeqs.length > 1) {
                const headMsgId = this.sync.headRowMsgId(legacy.id, mark.tailSeqs[0]);
                if (headMsgId === null) return false;
                head = { msgId: headMsgId };
            }
            const plan = planIngestDelta(legacy, mark.seq, mark.tailSeqs, { msgId: boundary.msgId, contentHash: boundary.contentHash }, hasRawTail, head);
            if (plan) {
                const messages = legacy.lastMessages;
                const count = previous.count;
                if (!messages || previous.ids !== tailIdDigest(messages, count)) return false;
                const recent = [];
                for (let i = Math.max(0, count - PROBED_TAIL_SLOTS); i < count - 1; i++) {
                    recent.push({ seq: mark.tailSeqs[i], msgId: messages[i].id, hash: probeContentHash(messages[i]) });
                }
                const applied = this.sync.ingestSession(plan, {
                    trustedSeq: mark.seq,
                    boundaryMsgId: boundary.msgId,
                    boundaryHash: boundary.contentHash,
                    trustedTailSeqs: mark.tailSeqs,
                    recent,
                }, { expectedDataVersion: previous.version });
                if (applied) {
                    this.stats.deltaIngests++;
                    this.rememberTail(legacy);
                }
                return applied;
            }
            // #7474 window re-anchor: envelope (folded-render) shapes that
            // violate strict-append — the pf-window lane's sliding tail
            // window — resolve per-row by indexed identity instead of the
            // O(all rows) full remap. Raw lineage never enters (its delta
            // gates stay authoritative there); any in-txn doubt returns the
            // caller to the exact full path.
            if (!hasRawTail) {
                const rp = planIngestReanchor(legacy);
                if (rp) {
                    const applied = this.sync.ingestSession(rp, undefined, { expectedDataVersion: previous.version }, { trustedTailSeqs: mark.tailSeqs });
                    if (applied) {
                        this.stats.deltaIngests++;
                        this.rememberTail(legacy);
                    }
                    return applied;
                }
            }
            return false;
        } catch {
            return false;
        }
    }

    /** Loads the unified view of one session (full mode read path).
     *  Returns null on miss — the caller falls back to the legacy file. */
    viewFor(id: string): LegacySessionLike | null {
        const store = this.sync;
        if (store === null) return null;
        try {
            const unified = store.readSnapshot(() => {
                const sessionRow = store.getSessionRow(id);
                if (!sessionRow) return null;
                const builder = new LegacyViewBuilder(sessionRow, store.getRefs(id), store.getDeadRefs(id));
                for (let offset = 0; ; offset += VIEW_READ_BATCH_SIZE) {
                    const blocks = store.getBlocks(id, { limit: VIEW_READ_BATCH_SIZE, offset });
                    builder.addBlocks(blocks);
                    if (blocks.length < VIEW_READ_BATCH_SIZE) break;
                }
                for (let offset = 0; offset < builder.messageSeqs.length; offset += VIEW_READ_BATCH_SIZE) {
                    builder.addMessages(store.getMessages(id, { seqs: builder.messageSeqs.slice(offset, offset + VIEW_READ_BATCH_SIZE) }));
                }
                // #6785 step 7: the orphan journal now lives in orphan_blocks;
                // getOrphanViews also unions any legacy column entries.
                builder.addOrphanViews(store.getOrphanViews(id) ?? {});
                builder.addStateFields(store.getStateFields(id) ?? {});
                // The builder preserves every MERGE_STATE_FIELDS key; its
                // generic state declaration only needs widening here.
                const view = builder.finish();
                // #9332: egress-on sessions restore their runtime state
                // DIRECTLY from the frozen tables (egress_state rows,
                // egress_block_state snapshots, session_ext constants) — the
                // load IS the rebuild point, no incremental re-derivation.
                // tsStamps is deliberately NOT rebuilt from the ledger clock
                // (row.ts): the kernel's stamp node re-fills every stamp from
                // the message's own frozen bytes.ts on the first compress
                // pass (carried branch — byte-identical), so live rows keep
                // their exact bytes across restarts. The async (MySQL) leg has
                // no egress tables — the egress plane is the SQLite lane only.
                const egressOn =
                    view.metadata["egressAuthority"] === true
                    // The skeleton row a fork materializes for an egress-on
                    // parent carries no metadata_json (the unified upsert
                    // never runs for armed sessions) — but the flow rows
                    // themselves are the egress-on proof.
                    || store.egressStateMaxSeq(id) > 0;
                if (egressOn) {
                    // #7658 PR-B: the FULL egress-on kstate retirement — the
                    // unified legs are frozen for these sessions (the
                    // kstate_json column never tracks the live state), so the
                    // load IS the rebuild point. #9143: the block side reads
                    // the MATERIALIZED egress_block_state table (direct
                    // ORDER BY pos — the same bounded live view the
                    // block-content leg below reads) + ONE bounded residual
                    // point query on the flow (a D-tail session's residual
                    // exists only there); NO ledger replay. The message side
                    // is the live message-flow view. ANY rebuild corruption
                    // keeps the stored state verbatim (no fuzzy guessing —
                    // same discipline as the message-log degrade ladder) —
                    // EXCEPT the #9130 full-table-load assertion, which
                    // propagates (owner ruling: no escape hatches);
                    // lastPassIds self-heals on the first pass (deliberately
                    // not rebuilt).
                    // KDD #25 (owner ruling 2026-11-26): folded into egressPlane —
                    // ONE switch; the former egressKstateRebuild gate was removed.
                    try {
                        Object.assign(view.state, rebuildEgressKstateOverlay(store.egressBlockView(id), store.egressStateView(id)));
                        // #9151: the bounded CONSTANTS ride session_ext (the
                        // block sidecar is pure history now — the overlay above
                        // cleared the retired growth sets). Read them back and
                        // apply AFTER the overlay so a retired field can never
                        // resurrect. A missing value yields {} (the builder-
                        // loaded kstate column / defaults stand). A corrupt
                        // non-object value throws parseKstateConstants; the
                        // catch below downgrades that to a warn (only the #9130
                        // full-table-load fault propagates), so the session
                        // continues on the builder-loaded column / defaults.
                        const constants = parseKstateConstants(store.getSessionExt(id, KSTATE_CONSTANTS_KEY));
                        if (Object.keys(constants).length > 0) Object.assign(view.state, constants);
                        // #9689 phase A: nudge rides its OWN session_ext key
                        // (kstate:nudge), written EVERY turn (not fold-only) on
                        // egress_flow's append. getSessionExt already JSON.parses;
                        // a present non-object is corruption (fail loud, same
                        // ladder as the constants — the catch below warns).
                        const nudge = store.getSessionExt(id, KSTATE_NUDGE_KEY);
                        if (nudge !== undefined && nudge !== null) {
                            if (typeof nudge !== "object" || Array.isArray(nudge)) {
                                throw new Error("[storage] corrupt session_ext " + KSTATE_NUDGE_KEY + ": not a JSON object (#9689)");
                            }
                            (view.state as unknown as Record<string, unknown>).nudge = nudge;
                        }
                    } catch (err) {
                        // #9130 ruling: the full-table-load assertion is a hard fault — propagate, never degrade.
                        if (err instanceof EgressFullTableLoadError) throw err;
                        loggerLog("warn", `[storage] egress kstate rebuild failed for ${id} (${String(err)}) — stored kstate kept`);
                    }
                    // #8378: the block CONTENTS ride the block ledger
                    // (egress_block_state payload one/full — #8312 carries the
                    // kernel verbatim), but the load rebuilt only the STATE:
                    // the legacy blocks/block_contents legs are frozen (#7474
                    // P2) or absent (KDD #25), so the web detail saw an empty
                    // map — the content tabs 404 ("no-content-snapshot") and
                    // the snapshot fallback in messageLeaves stays dark,
                    // rendering every block message "gone from the session".
                    // Rebuild the contents from the same ledger. Degrade,
                    // never guess: a corrupt snapshot row is skipped, a
                    // corrupt ledger keeps whatever the builder loaded.
                    try {
                        for (const [blockId, snap] of store.egressBlockView(id)) {
                            if (typeof snap.full !== "string" || snap.full === "") continue;
                            try {
                                const full = JSON.parse(snap.full) as BlockView;
                                const one = typeof snap.one === "string" && snap.one !== "" ? (JSON.parse(snap.one) as BlockView) : null;
                                view.blockContents.set(blockId, { one, full });
                            } catch { /* corrupt snapshot row — skip it */ }
                        }
                    } catch (err) {
                        loggerLog("warn", `[storage] egress block-contents rebuild failed for ${id} (${String(err)}) — block content tabs stay unavailable`);
                    }
                }
                return view as LegacySessionLike;
            });
            if (!unified) return null;
            warnTailGaps(id, unified as unknown as { tailGaps?: number });
            return unified;
        } catch (err) {
            // #9130 ruling: the full-table-load assertion is a hard fault — propagate,
            // never degrade to the legacy file (frozen state served as the current view).
            if (err instanceof EgressFullTableLoadError) throw err;
            loggerLog("warn", `[storage] unified load failed for ${id} (${String(err)}) — falling back to the legacy file`);
            return null;
        }
    }

    /** Lazy resident fields share the same source header without rebuilding a session. */
    readResidentFieldsFor(id: string, fields: { metadata?: boolean; blockContents?: boolean }): ResidentFields | null {
        const store = this.sync;
        if (store === null) return null;
        try {
            return store.readSnapshot(() => {
                const header = store.getLoadHeader(id);
                if (!header) return null;
                const result: ResidentFields = { header };
                if (fields.metadata) {
                    const json = store.getMetadataJson(id);
                    if (json === null) return null;
                    result.metadata = JSON.parse(json) as Record<string, unknown>;
                }
                if (fields.blockContents) {
                    const contents: NonNullable<ResidentFields["blockContents"]> = new Map();
                    for (let offset = 0; ; offset += VIEW_READ_BATCH_SIZE) {
                        const page = store.getBlockContents(id, { limit: VIEW_READ_BATCH_SIZE, offset });
                        const blocks = Array.isArray(page) ? page : [];
                        appendBlockContents(contents, blocks);
                        if (blocks.length < VIEW_READ_BATCH_SIZE) break;
                    }
                    mergeOrphanBlockContents(contents, JSON.stringify(store.getOrphanViews(id) ?? {}));
                    result.blockContents = contents;
                }
                return result;
            });
        } catch (err) {
            loggerLog("warn", `[storage] resident field load failed for ${id} (${String(err)}) — falling back to the legacy file`);
            return null;
        }
    }

    /** #4323: true once this session's drift escalated and no clean sample
     *  has since re-admitted it. Sqlite lanes only — network backends keep
     *  the envelope as their sync read path, where freezing would strand
     *  the session. persist.ts consults this on every save route. */
    envelopeFrozen(id: string): boolean {
        return this.sync !== null && this.frozenEnvelopeIds.has(id);
    }

    /** #5408: freeze metadata for status surfaces — null when not frozen. */
    envelopeFrozenInfo(id: string): { sinceMs: number } | null {
        if (!this.envelopeFrozen(id)) return null;
        return { sinceMs: this.frozenEnvelopeSince.get(id) ?? Date.now() };
    }

    /** #5408: every frozen session with its freeze time, sorted by id — the
     *  /__bili/status wire detail behind the frozenEnvelopeSessions count. */
    frozenEnvelopeDetails(): { id: string; sinceMs: number }[] {
        const out: { id: string; sinceMs: number }[] = [];
        for (const id of this.frozenEnvelopeIds) out.push({ id, sinceMs: this.frozenEnvelopeSince.get(id) ?? Date.now() });
        out.sort((a, b) => a.id.localeCompare(b.id));
        return out;
    }

    /** #4323: active block rows the unified store holds for `id` — null when
     *  the sqlite fast lane is unavailable; callers must not guess from null. */
    activeBlockCount(id: string): number | null {
        if (this.sync === null) return null;
        try {
            return this.sync.activeBlockCount(id);
        } catch {
            return null;
        }
    }

    /** Organic import (full mode): ingest a legacy record the index has not
     *  seen so future loads serve from the unified store. The envelope is a
     *  PRUNED render (possibly from another writer): the index's stored block
     *  lineage and lifetime stats stay authoritative (ingestSession's
     *  envelopeImport contract, 2026-11-21 / #7156) — the envelope contributes
     *  its new messages, and its block structure only when the index has none
     *  for the session. Never throws. */
    importRecord(record: unknown): LegacySessionLike | null {
        if (this.sync === null) return null;
        try {
            const legacy = this.legacyLoad(record);
            if (!legacy) return null;
            // #3818: same orphan-contents guard as record() — a record the
            // index cannot represent faithfully must not be served from a
            // viewFor rebuild; callers fall back to the envelope itself.
            // #4216/#4242: orphan shape is representable (journal rides the
            // plan) — import normally instead of rejecting.
            const imported = this.sync.ingestSession(planIngest(legacy), undefined, { envelopeImport: true });
            // An envelope can replace a touched session's raw history. Only trust
            // an imported prefix if the next delta probes every payload in it.
            if (imported && legacy.lastMessages && legacy.lastMessages.length <= PROBED_TAIL_SLOTS) this.rememberTail(legacy);
            else this.committedTails.delete(legacy.id);
            this.stats.imports++;
            loggerLog("info", `[storage] unified import on first open: ${legacy.id}`);
            return legacy;
        } catch (err) {
            loggerLog("warn", `[storage] unified import failed for a legacy record (${String(err)}) — serving the legacy view`);
            return null;
        }
    }

    /** GC parity: remove the session's rows when the legacy files are deleted. */
    remove(id: string): void {
        if (this.sync === null) return;
        this.ingestCounts.delete(id);
        this.committedTails.delete(id);
        this.driftStreaks.delete(id);
        this.frozenEnvelopeIds.delete(id);
        this.frozenEnvelopeSince.delete(id);
        try {
            this.sync.deleteSession(id);
        } catch (err) {
            loggerLog("warn", `[storage] unified remove failed for ${id} (${String(err)})`);
        }
    }

    // ---- Phase 2 checkpoints/replicas (#2671) -------------------------------
    // Thin pass-throughs so callers never touch the raw UnifiedStore. All
    // throw (never log-and-swallow): replica management is an explicit
    // operator action, unlike the never-throw shadow mirrors above.

    createCheckpoint(cp: Parameters<UnifiedStore["insertCheckpoint"]>[0]): void {
        if (this.sync === null) throw new Error('[storage] sync checkpoint API unavailable on a network backend — use the async twin');
        this.sync.insertCheckpoint(cp);
    }

    listCheckpoints(sessionId?: string): CheckpointRow[] {
        if (this.sync === null) return [];
        return this.sync.listCheckpoints(sessionId);
    }

    getCheckpoint(cpId: string): CheckpointRow | undefined {
        if (this.sync === null) return undefined;
        return this.sync.getCheckpoint(cpId);
    }

    checkpointState(cpId: string): { stateJson: string; byteLen: number } {
        if (this.sync === null) throw new Error('[storage] sync checkpoint API unavailable on a network backend — use the async twin');
        return this.sync.checkpointState(cpId);
    }

    deleteCheckpoint(cpId: string): boolean {
        if (this.sync === null) return false;
        return this.sync.deleteCheckpoint(cpId);
    }

    /** Ingest freshness watermark for load-side import gating (null = never
     *  ingested). See SessionStore.buildForLoadAll for the race this guards. */
    sessionUpdatedAt(sessionId: string): number | null {
        if (this.sync === null) return null;
        return this.sync.sessionUpdatedAt(sessionId);
    }

    sessionIdentity(sessionId: string): { protocol?: string; origin?: string } | null {
        if (this.sync === null) return null;
        return this.sync.sessionIdentity(sessionId);
    }

    /** Absolute-seq tip of the session's message log (+1 = next free seq).
     *  Used as a checkpoint's seq_at. #4739 follow-up: one MAX(seq) aggregate
     *  over live rows (#4730's lastLiveSeq) instead of materializing the whole
     *  log (rows + CAS reads + media hydration) just to reduce it to a scalar. */
    sessionTipSeq(sessionId: string): number {
        if (this.sync === null) return 0;
        return (this.sync.lastLiveSeq(sessionId) ?? -1) + 1;
    }

    /** #3301: message rows for specific ids (+ seq±1 neighbors) — stored
     *  decompositions for fold-anchor backfill after a wire-shape flip. */
    messagesForIds(sessionId: string, msgIds: readonly string[], includeNeighbors: boolean): { seq: number; msgId: string; content: string }[] {
        if (!this.sync) return []; // network backends cannot serve the sync decomposition lookup (#3931 architecture)
        return this.sync.messagesForIds(sessionId, msgIds, includeNeighbors);
    }

    /** All sessions row ids present in the index (#2960 R2.1). Used by the
     *  full-mode boot union so rows whose legacy file disappeared remain
     *  enumerable. */
    listSessionIds(): string[] {
        if (this.sync === null) return [];
        return this.sync.listSessionIds();
    }

    /** Identity lookup passthrough (#2960 R2.1). */
    lookupConversation(namespace: string, conversationId: string): string | null {
        if (this.sync === null) return null;
        return this.sync.lookupConversation(namespace, conversationId);
    }

    /** #3049: O(1) counter probe backing the persist stale-guard fast path.
     *  Throws like every other pass-through when the store rejects it; the
     *  guard treats any failure as "no fast path" and falls back to the full
     *  envelope read. */
    sessionCounters(sessionId: string): { requests: number; nextBlockId: number } | null {
        if (this.sync === null) return null;
        return this.sync.sessionCounters(sessionId);
    }

    listConversationBindings(namespace?: string): { namespace: string; conversationId: string; sessionId: string; claimedAt: number }[] {
        if (this.sync === null) return [];
        return this.sync.listConversationBindings(namespace);
    }

    /** Summary fast-path rows (#2960 R2.1): export/web lists serve from one
     *  SQL instead of walking + parsing every legacy file. */
    /** #3248: raw canonical rows for the incremental lane (core-form
     *  message JSON in seq order — exactly what planIngest interned). */
    /** #3901/#3463: pass-through GC + restore (see UnifiedStore.gc). */
    /** #4175: online consistent snapshot (sqlite only — VACUUM INTO). */
    backupInto(dstPath: string): number {
        if (this.sync === null) throw new Error("backup is a sqlite-store operation (VACUUM INTO)");
        return this.sync.backupInto(dstPath);
    }

    gc(opts: { archiveAfterDays: number; archiveDir: string; vacuum?: "full" | "incremental" }): { archived: number; contentRowsDeleted: number } {
        if (this.sync === null) return { archived: 0, contentRowsDeleted: 0 };
        return this.sync.gc(opts);
    }

    restoreArchived(sessionId: string, opts: { archiveDir: string }): { ok: boolean; reason?: string } {
        if (this.sync === null) return { ok: false, reason: 'async backend — use restoreArchivedAsync' };
        return this.sync.restoreArchived(sessionId, opts);
    }

    /** #3928: pass-through single-session archive / footprint / shrink
     *  (see UnifiedStore equivalents) for the CLI maintenance surface.
     *  Network backends (#3931 step 3) have no sync store — degrade like
     *  the neighboring sync facades. */
    archiveSession(sessionId: string, opts: { archiveDir: string }): { ok: boolean; exportPath?: string; reason?: string; contentRowsDeleted?: number } {
        if (this.sync === null) return { ok: false, reason: "async backend — single-session archive unavailable" };
        return this.sync.archiveSession(sessionId, opts);
    }

    /** #5312: full transcript id set + block rows for the foreign-block sweep
     *  (reads degrade like the neighboring sync facades on network backends). */
    allMessageIds(sessionId: string): string[] {
        if (this.sync === null) return [];
        return this.sync.allMessageIds(sessionId);
    }

    getBlocks(sessionId: string): ReturnType<import("./store.ts").UnifiedStore["getBlocks"]> {
        if (this.sync === null) return [];
        return this.sync.getBlocks(sessionId);
    }

    /** #5312: reversible single-block archive / restore (see UnifiedStore). */
    archiveBlock(sessionId: string, blockId: string, opts: { archiveDir: string }): { ok: boolean; exportPath?: string; reason?: string; contentRowsDeleted?: number } {
        if (this.sync === null) return { ok: false, reason: "async backend — single-block archive unavailable" };
        return this.sync.archiveBlock(sessionId, blockId, opts);
    }

    restoreBlock(sessionId: string, blockId: string, opts: { archiveDir: string }): { ok: boolean; reason?: string } {
        if (this.sync === null) return { ok: false, reason: "async backend — single-block restore unavailable" };
        return this.sync.restoreBlock(sessionId, blockId, opts);
    }

    sessionStorageStats(sessionId: string): import("./store.ts").SessionStorageStats | null {
        if (this.sync === null) return null;
        return this.sync.sessionStorageStats(sessionId);
    }

    // #5874 2×2 stage 0 (brief 19544722): the element world-match accessors.
    // Errors propagate (the lane maps the R3 reject to a hard 400 and every
    // other fault to the legacy full path).

    /** Stage 0 for one turn (see UnifiedStore.snapStage0). null when there
     *  is no sync store. */
    snapStage0(sessionId: string, incoming: string[], opts?: { resync?: boolean, seqs?: number[] | null }): import("../snapshot/plane.js").Stage0Result | null {
        if (this.sync === null) return null;
        return this.sync.snapStage0(sessionId, incoming, opts);
    }

    /** The stage-0 resync (diverge / re-baseline): clear the l1 envelope so
     *  the next turn re-issues from the client's current array. */
    snapStage0Reset(sessionId: string): void {
        if (this.sync === null) return;
        this.sync.snapStage0Reset(sessionId);
    }

    /** #7064 D2: conversation-bound check (see UnifiedStore.snapConvBound). */
    snapConvBound(sessionId: string): boolean {
        if (this.sync === null) return false;
        return this.sync.snapConvBound(sessionId);
    }

    /** #7064 §8: live stamped msg_ids in seq order (see UnifiedStore.snapMsgIdLiveIds). */
    snapMsgIdLiveIds(sessionId: string): string[] {
        if (this.sync === null) return [];
        return this.sync.snapMsgIdLiveIds(sessionId);
    }

    /** #7474 P2 (ruling 7439): pin ledger entry — egress op log when the
     *  session has one, messages rows otherwise (see UnifiedStore.snapPinLiveIds). */
    snapPinLiveIds(sessionId: string): string[] {
        if (this.sync === null) return [];
        return this.sync.snapPinLiveIds(sessionId);
    }

    /** #7398 seg 3: the sqlite UnifiedStore behind this shadow — the egress
     *  op-log recorder's narrow seam. Null on network backends (mysql): the
     *  shadow tables are sqlite-lane only, and the recorder skips the turn
     *  exactly as it does when no sidecar opened. */
    egressOpLogSync(): UnifiedStore | null {
        return this.sync;
    }

    /** #6181 M3: persisted R3 breaker latch (see UnifiedStore.snapR3Latched). */
    snapR3Latched(sessionId: string): boolean {
        if (this.sync === null) return false;
        return this.sync.snapR3Latched(sessionId);
    }

    /** #6181 M3: persist the R3 breaker latch (best-effort). */
    snapR3Latch(sessionId: string): void {
        if (this.sync === null) return;
        this.sync.snapR3Latch(sessionId);
    }

    /** #6785 review: operator escape hatch (see UnifiedStore.snapR3LatchClear). */
    snapR3LatchClear(sessRaw: string): string | null {
        if (this.sync === null) return null;
        return this.sync.snapR3LatchClear(sessRaw);
    }

    /** #6785 review: the persisted-latch roster (see UnifiedStore.snapR3LatchedList). */
    snapR3LatchedList(): Array<{ sessRaw: string; ledgerId: string; latchedAt: number }> {
        if (this.sync === null) return [];
        return this.sync.snapR3LatchedList();
    }

    /** #6785 review: conversation-binding sid of a raw id (see UnifiedStore.snapSidOfRaw). */
    snapSidOfRaw(sessRaw: string): string | null {
        if (this.sync === null) return null;
        return this.sync.snapSidOfRaw(sessRaw);
    }


    vacuum(mode: "full" | "incremental"): void {
        if (this.sync === null) throw new Error("[storage] sync vacuum unavailable on a network backend");
        return this.sync.vacuum(mode);
    }

    gcPlan(archiveAfterDays: number, now?: number): import("./store.ts").GcPlan | null {
        if (this.sync === null) return null;
        return this.sync.gcPlan(archiveAfterDays, now);
    }

    /** #4612: live foreign writer on the unified db (#4175 lock discipline) —
     *  the gc full-vacuum preflight signal. Null when unavailable or nobody
     *  else is provably writing. */
    activeForeignWriter(): number | null {
        if (this.sync === null) return null;
        return this.sync.activeForeignWriter();
    }

    rawMessages(sessionId: string, fromSeqExclusive?: number): { seq: number; content: string; ts: number | null }[] {
        if (this.sync === null) return [];
        return this.sync.getMessages(sessionId, fromSeqExclusive !== undefined ? { fromSeqExclusive } : undefined).map((m) => ({ seq: m.seq, content: m.content, ts: m.ts ?? null }));
    }

    /** #3756 snapshot render: the logical view's seq pointer list
     *  (tail_json.tailSeqs). Null when absent/malformed. */
    tailSeqs(sessionId: string): number[] | null {
        if (this.sync === null) return null;
        return this.sync.tailSeqs(sessionId);
    }

    /** #3756 snapshot render: full row view (id/ref/hash included) of the
     *  unified transcript in seq order — the render source for the outbound
     *  prefix. Same rows as rawMessages, plus the identity columns the
     *  coverage matcher needs (msgId for fast path, ref for the
     *  upgrade-tolerant interval path, contentHash for the exact-content
     *  dedup path). */
    /** #D5-5: identity-only rows (no content bytes) for the render lane. */
    messageIdRows(sessionId: string): { seq: number; msgId: string }[] {
        if (this.sync === null) return [];
        return this.sync.messageIdRows(sessionId);
    }

    /** #D5-5: content rows outside the covered intervals only. */
    uncoveredRows(sessionId: string, intervals: readonly [number, number][]): (MessageRow & { contentHash: string })[] {
        if (this.sync === null) return [];
        return this.sync.uncoveredRows(sessionId, intervals);
    }

    tailViewRows(sessionId: string): MessageRow[] {
        if (this.sync === null) return [];
        return this.sync.getMessages(sessionId);
    }

    /** #4738: per-ref stored message bodies (sync store only, like
     *  tailViewRows) — the web preview fallback when host-side native
     *  compaction pruned the resident window. */
    messageContentByRefNums(sessionId: string, refNums: readonly number[]): MessageRefContentRow[] {
        if (this.sync === null || refNums.length === 0) return [];
        return this.sync.messageContentByRefNums(sessionId, refNums);
    }

    /** #6029: per-msg_id stored bodies — the restamp-proof twin of
     *  messageContentByRefNums (sync store only, like its sibling). */
    messageContentByMsgIds(sessionId: string, msgIds: readonly string[]): MessageIdContentRow[] {
        if (this.sync === null || msgIds.length === 0) return [];
        return this.sync.messageContentByMsgIds(sessionId, msgIds);
    }

    sessionSummaries(): SessionSummaryRow[] {
        if (this.sync === null) return [];
        return this.sync.sessionSummaries();
    }

    /** #4316 PR3/3: raw id → canonical seq (single-row ids only) for the
     *  one-time ledger re-stamp. Shadow mode's index may lag files it has
     *  not re-recorded, so this is full-trust only: sync store
     *  or nothing — a stale map would re-bind citations wrongly. */
    seqByRaw(sessionId: string): Map<string, number> | null {
        if (this.sync === null) return null;
        return this.sync.seqByRaw(sessionId);
    }

    /** #4316 PR3/3: live (non-retired) message row count. */
    liveRowCount(sessionId: string): number {
        if (this.sync !== null) return this.sync.liveRowCount(sessionId);
        return -1;
    }

    /** #4730: highest live seq — the fork endpoint's inclusive throughSeq
     *  (NOT count - 1: tombstones keep their seq). Null when the unified
     *  store is unavailable or the session has no live rows. */
    lastLiveSeq(sessionId: string): number | null {
        if (this.sync === null) return null;
        return this.sync.lastLiveSeq(sessionId);
    }

    /** #4316 PR3/3: fork adoption row clone (SYNC facade — sqlite only).
     *  Works in shadow AND full mode: cloning parent rows the shadow has
     *  already mirrored keeps the child view self-consistent in both modes;
     *  a parent with no rows (never mirrored) clones nothing and reports
     *  false so the fork proceeds kernel-only. Network backends
     *  (sync === null) cannot serve this sync facade — the fork lane awaits
     *  cloneSessionRowsAsync instead (#4911). */
    cloneSessionRows(parentId: string, childId: string, throughSeq: number): boolean {
        if (this.sync !== null) return this.sync.cloneSessionRows(parentId, childId, throughSeq);
        return false;
    }

    /** #2960 R2.2: web list rows (stats/metadata JSON + block aggregates).
     *  #sessions-list-perf: optional id narrowing forwarded to the store (the paged
     *  list's visible-page fetch). */
    webSummaryRows(ids?: readonly string[]): WebSummaryRow[] {
        if (this.sync === null) return [];
        return this.sync.webSummaryRows(ids);
    }

    /** #sessions-list-perf: filter/sort-only sessions-table projection (egress instances). */
    webListProbes(): WebListProbeRow[] {
        if (this.sync === null) return [];
        return this.sync.webListProbes();
    }

    /** KDD #25: whether this store's DB carries the legacy table group. No sync
     *  store → assume present (the conservative answer keeps callers on the
     *  full-rebuild path). */
    hasLegacyTables(): boolean {
        return this.sync === null ? true : this.sync.hasLegacyTables();
    }

    // ------------------------------------------------------------------
    // Extension namespaces (#3069 v4): thin passthroughs. Works in shadow
    // AND full mode — extension state is side-table substrate (like
    // checkpoints), not part of the legacy load path.
    // ------------------------------------------------------------------

    setSessionExt(sessionId: string, key: string, value: unknown): void {
        if (this.sync === null) return;
        this.sync.setSessionExt(sessionId, key, value);
    }

    getSessionExt(sessionId: string, key: string): unknown {
        if (this.sync === null) return null;
        return this.sync.getSessionExt(sessionId, key);
    }

    listSessionExt(sessionId: string): { key: string; value: unknown; updatedAt: number }[] {
        if (this.sync === null) return [];
        return this.sync.listSessionExt(sessionId);
    }

    deleteSessionExt(sessionId: string, key?: string): number {
        if (this.sync === null) return 0;
        return this.sync.deleteSessionExt(sessionId, key);
    }

    setKv(namespace: string, key: string, value: unknown): void {
        if (this.sync === null) return;
        this.sync.setKv(namespace, key, value);
    }

    getKv(namespace: string, key: string): unknown {
        if (this.sync === null) return null;
        return this.sync.getKv(namespace, key);
    }

    listKv(namespace?: string, keyPrefix?: string): { namespace: string; key: string; value: unknown; updatedAt: number }[] {
        if (this.sync === null) return [];
        return this.sync.listKv(namespace, keyPrefix);
    }

    deleteKv(namespace: string, key?: string): number {
        if (this.sync === null) return 0;
        return this.sync.deleteKv(namespace, key);
    }

    // ---- #3931 step 3: async facade (network backends) ----------------------
    // On sqlite every twin delegates to the sync method above (zero behavior
    // change). On mysql the sync facades MISS by design (callers fall back to
    // JSON envelopes exactly as they do when no sidecar opened) and these
    // twins carry the traffic through the async StorageBackend contract.

    private enqueue<T>(work: () => Promise<T>): Promise<T> {
        const backend = this.backend;
        if (!backend) return Promise.reject(new Error("[storage] async shadow work without a backend"));
        const next = this.queueTail.then(work, work);
        this.queueTail = next.then(() => undefined, () => undefined);
        return next;
    }

    /** record()'s async port — MUST stay in lockstep with the sync body
     *  above (orphan guard + #3841 reap journal, #3133 watermark delta,
     *  full ingest, #3133 sampled verify + drift latch). Serialized by the
     *  shadow queue; failures feed the same per-message warn — nothing disables (#2432-era breaker removed 2026-10-30). */
    private enqueueAsyncRecord(record: unknown, rawTail?: { lastMessages: CoreMessage[]; lastMessagesFolded?: boolean }): void {
        void this.enqueue(async () => {
            // #5627: same failing-stage forensics as the sync record() above.
            let phase = "legacy-load";
            let sessionId: string | undefined;
            try {
                const backend = this.backend!;
                const loaded0 = this.legacyLoad(record);
                if (!loaded0) return;
                sessionId = loaded0.id;
                let legacy = loaded0;
                let hasRawTail = false;
                if (rawTail && rawTail.lastMessages.length > 0) {
                    hasRawTail = true;
                    legacy = { ...legacy, lastMessages: rawTail.lastMessages, lastMessagesFolded: rawTail.lastMessagesFolded === true };
                }
                // #8239: freeze the view BEFORE the first await. The async
                // twin runs plan/write/watermark/verify across several SQL
                // awaits, but the view's fields are LIVE REFERENCES into the
                // in-memory session (toLegacyLike passes them through; the
                // rawTail override above splices in a live object
                // too). Session activity during those awaits — appended tail
                // messages, nested metadata mutation — mutates the very view
                // verify compares against the plan-time DB write, producing a
                // spurious DIGEST DRIFT that clears the watermark and
                // drift-latches every later save into a full re-ingest. The
                // sync record() above has no awaits between plan and verify,
                // so it is unaffected. structuredClone deep-copies the whole
                // view (Map intact — blockContents uses one; no toJSON hooks
                // exist in the codebase, so clone == the JSON the DB legs
                // already serialize); every LegacySessionLike field is pure
                // data (the same purity the JSON persistence legs assume).
                legacy = structuredClone(legacy);
                // #4216/#4242: orphan shape rides the plan journal — normal
                // ingest (the async twin of the sync fix); no freeze.
                // #3133 watermark delta.
                phase = "ingest-delta";
                let applied = false;
                // #5677: same latch gate as the sync path above — a drift-
                // latched session's stored prefix is proven untrustworthy by
                // definition; the exact full path keeps both legs same-
                // generation so the next sample can re-admit and release it.
                if (!this.driftedSessions.has(legacy.id)) {
                    try {
                        // #3285 (2026-11-21 per-session): prime THIS session's
                        // trust before reading the watermark (idempotent).
                        await backend.primeIngestTrust(legacy.id);
                        const mark = await backend.ingestWatermark(legacy.id);
                        if (mark) {
                            const boundary = await backend.probeIngestBoundary(legacy.id, mark.seq);
                            if (boundary) {
                                const plan = planIngestDelta(legacy, mark.seq, mark.tailSeqs, { msgId: boundary.msgId, contentHash: boundary.contentHash }, hasRawTail);
                                if (plan) {
                                    applied = await backend.ingestSession(plan, { trustedSeq: mark.seq, boundaryMsgId: boundary.msgId, boundaryHash: boundary.contentHash, trustedTailSeqs: mark.tailSeqs });
                                    if (applied) this.stats.deltaIngests++;
                                } else if (!hasRawTail) {
                                    // #7474 window re-anchor (async twin): sliding
                                    // tail windows resolve per-row by indexed
                                    // identity instead of the O(all rows) remap.
                                    const rp = planIngestReanchor(legacy);
                                    if (rp) {
                                        applied = this.sync?.ingestSession(rp, undefined, undefined, { trustedTailSeqs: mark.tailSeqs }) ?? false;
                                        if (applied) this.stats.deltaIngests++;
                                    }
                                }
                            }
                        }
                    } catch {
                        applied = false;
                    }
                }
                // #5412: mirror the sync path's latched-sweep promotion (#5408
                // B1 / #4323). While the sampler has latched this session as
                // drift-latched, the envelope is the view loadSync serves —
                // the full re-ingest must claim authoritative-set authority
                // even without a raw tail so its stale sweep retires foreign
                // residue rows; otherwise every latched save re-takes the
                // incomplete view, the next sample drifts again, and the
                // frozen session never self-heals.
                const completeLog = hasRawTail || this.driftedSessions.has(legacy.id);
                if (!applied) {
                    phase = "plan-ingest";
                    const plan = planIngest(legacy);
                    phase = "ingest-session";
                    await backend.ingestSession(plan, undefined, { completeLog });
                }
                this.stats.ingests++;
                phase = "verify-sample";
                const count = (this.ingestCounts.get(legacy.id) ?? 0) + 1;
                this.ingestCounts.set(legacy.id, count);
                // #7439 item 1: BatchedViewVerification disabled for egress-on
                // sessions (same rationale as the sync path above).
                const egressOnAsync = legacy.metadata?.egressAuthority === true && egressPlaneGateOn();
                if (!egressOnAsync && (count - 1) % VERIFY_EVERY_INGESTS === 0) {
                    this.stats.verifySamples++;
                    const sessionRow = await backend.getSessionRow(legacy.id);
                    if (!sessionRow) throw new Error(`session row missing after ingest: ${legacy.id}`);
                    const verifier = new BatchedViewVerification(legacy, sessionRow, await backend.getRefs(legacy.id), await backend.getDeadRefs(legacy.id), await backend.getStateFields(legacy.id), (await backend.getOrphanViews(legacy.id)) ?? {});
                    for (let offset = 0; ; offset += VERIFY_BATCH_SIZE) {
                        const rows = await backend.getBlocks(legacy.id, { limit: VERIFY_BATCH_SIZE, offset });
                        verifier.addBlocks(rows);
                        if (rows.length < VERIFY_BATCH_SIZE) break;
                    }
                    for (let i = 0; i < verifier.messageSeqs.length; i += VERIFY_BATCH_SIZE) {
                        verifier.addMessages(await backend.getMessages(legacy.id, { seqs: verifier.messageSeqs.slice(i, i + VERIFY_BATCH_SIZE) }));
                    }
                    const verified = verifier.finish();
                    warnTailGaps(legacy.id, verified);
                    if (!verified.matches) {
                        this.stats.verifyDrift++;
                        this.driftedSessions.add(legacy.id);
                        this.stats.lastError = `digest drift for ${legacy.id}: unified replay != legacy load view`;
                        await backend.clearIngestWatermark(legacy.id);
                        loggerLog("error", `[storage] unified shadow DIGEST DRIFT for ${legacy.id}: unified replay != legacy load view — dropped the ingest watermark, the next save re-ingests the full tail`);
                    } else {
                        this.stats.verifyOk++;
                        this.driftedSessions.delete(legacy.id);
                    }
                }
                this.consecutiveFailures = 0;
            } catch (err) {
                this.noteIngestFailure(err, phase, sessionId);
            }
        });
    }

    private viaAsync<T>(miss: T, syncValue: () => T, via: () => Promise<T>): Promise<T> {
        return this.sync === null ? via() : Promise.resolve(syncValue());
    }

    viewForAsync(id: string): Promise<LegacySessionLike | null> {
        return this.viaAsync(null, () => this.viewFor(id), async () => {
            try {
                const backend = this.backend!;
                const loaded = await backend.readSnapshot(async (reader) => {
                    const sessionRow = await reader.getSessionRow(id);
                    if (!sessionRow) return null;
                    const builder = new LegacyViewBuilder(sessionRow, await reader.getRefs(id), await reader.getDeadRefs(id));
                    for (let offset = 0; ; offset += VIEW_READ_BATCH_SIZE) {
                        const blocks = await reader.getBlocks(id, { limit: VIEW_READ_BATCH_SIZE, offset });
                        builder.addBlocks(blocks);
                        if (blocks.length < VIEW_READ_BATCH_SIZE) break;
                    }
                    for (let offset = 0; offset < builder.messageSeqs.length; offset += VIEW_READ_BATCH_SIZE) {
                        builder.addMessages(await reader.getMessages(id, { seqs: builder.messageSeqs.slice(offset, offset + VIEW_READ_BATCH_SIZE) }));
                    }
                    // #6785 step 7: same orphan-journal union on the async leg.
                    builder.addOrphanViews(await reader.getOrphanViews(id) ?? {});
                    builder.addStateFields(await reader.getStateFields(id) ?? {});
                    return builder.finish() as LegacySessionLike;
                });
                if (!loaded) return null;
                warnTailGaps(id, loaded as unknown as { tailGaps?: number });
                return loaded;
            } catch (err) {
                loggerLog("warn", `[storage] unified load failed for ${id} (${String(err)}) — falling back to the legacy file`);
                return null;
            }
        });
    }

    importRecordAsync(record: unknown): Promise<LegacySessionLike | null> {
        return this.viaAsync(null, () => this.importRecord(record), async () => {
            try {
                const legacy = this.legacyLoad(record);
                if (!legacy) return null;
                // #4216/#4242: orphan shape rides the plan journal — import normally.
                // envelopeImport: stored block lineage + stats stay authoritative
                // (see the sync twin's contract, 2026-11-21 / #7156).
                await this.enqueue(() => this.backend!.ingestSession(planIngest(legacy), undefined, { envelopeImport: true }));
                this.stats.imports++;
                loggerLog("info", `[storage] unified import on first open: ${legacy.id}`);
                return legacy;
            } catch (err) {
                loggerLog("warn", `[storage] unified import failed for a legacy record (${String(err)}) — serving the legacy view`);
                return null;
            }
        });
    }

    removeAsync(id: string): Promise<void> {
        return this.viaAsync(undefined, () => this.remove(id), () => this.enqueue(() => this.backend!.deleteSession(id)).then(() => undefined));
    }

    listSessionIdsAsync(): Promise<string[]> {
        return this.viaAsync([], () => this.listSessionIds(), () => this.backend!.listSessionIds());
    }

    listSubLanesAfterAsync(rawId: string, afterUpdatedAt: number): Promise<{ sessionId: string; updatedAt: number; blocks: number }[]> {
        const prefix = `${rawId}|sub:`;
        return this.viaAsync(
            [],
            () => (this.sync === null ? [] : this.sync.listSubLanesAfter(rawId, afterUpdatedAt)),
            async () => {
                const rows = await this.backend!.sessionSummaries();
                return rows
                    .filter((r) => r.sessionId.startsWith(prefix) && r.updatedAt > afterUpdatedAt)
                    .sort((a, b) => b.updatedAt - a.updatedAt)
                    .map((r) => ({ sessionId: r.sessionId, updatedAt: r.updatedAt, blocks: r.blocks }));
            },
        );
    }

    tailMessageIdentitiesAsync(sessionId: string, limit: number): Promise<{ msgId: string; identity: string }[]> {
        return this.viaAsync(
            [],
            () => (this.sync === null ? [] : this.sync.tailMessageIdentities(sessionId, limit)),
            async () => {
                if (limit <= 0) return [];
                const rows = (await this.backend!.getMessages(sessionId))
                    .filter((r) => r.retiredAt === null && !r.msgId.startsWith("acp_summary_"));
                return rows.slice(-limit).map((r) => ({
                    msgId: r.msgId,
                    identity: identityOfStoredContent(splitMediaContent(r.content).content),
                }));
            },
        );
    }

    clearIngestWatermark(sessionId: string): void {
        if (this.sync !== null) {
            this.sync.clearIngestWatermark(sessionId);
        } else if (this.backend !== null) {
            void this.enqueue(() => this.backend!.clearIngestWatermark(sessionId)).catch(() => {});
        }
    }

    sessionSummariesAsync(): Promise<SessionSummaryRow[]> {
        return this.viaAsync([], () => this.sessionSummaries(), () => this.backend!.sessionSummaries());
    }

    webSummaryRowsAsync(): Promise<WebSummaryRow[]> {
        return this.viaAsync([], () => this.webSummaryRows(), () => this.backend!.webSummaryRows());
    }

    lookupConversationAsync(namespace: string, conversationId: string): Promise<string | null> {
        return this.viaAsync(null, () => this.lookupConversation(namespace, conversationId), () => this.backend!.lookupConversation(namespace, conversationId));
    }

    listConversationBindingsAsync(namespace?: string): Promise<{ namespace: string; conversationId: string; sessionId: string; claimedAt: number }[]> {
        return this.viaAsync([], () => this.listConversationBindings(namespace), () => this.backend!.listConversationBindings(namespace));
    }

    sessionCountersAsync(sessionId: string): Promise<{ requests: number; nextBlockId: number } | null> {
        return this.viaAsync(null, () => this.sessionCounters(sessionId), () => this.backend!.sessionCounters(sessionId));
    }

    sessionUpdatedAtAsync(sessionId: string): Promise<number | null> {
        return this.viaAsync(null, () => this.sessionUpdatedAt(sessionId), () => this.backend!.sessionUpdatedAt(sessionId));
    }

    /** #8212 lane-ownership probe for the legacy-fork-adopt gate: true when
     *  the session has an "inc:"-prefixed session_ext key (the incremental
     *  lane consumes its messages table positionally). Async backends have
     *  no equivalent probe and report false (the gate is a safety net; the
     *  sync SQLite path is the one that matters for cold-load adoption). */
    isIncrementalLaneOwnedAsync(sessionId: string): Promise<boolean> {
        return this.viaAsync(false, () => this.sync!.hasLaneExt(sessionId), async () => false);
    }

    sessionTipSeqAsync(sessionId: string): Promise<number> {
        return this.viaAsync(0, () => this.sessionTipSeq(sessionId), async () => {
            const max = await this.backend!.lastLiveSeq(sessionId);
            return (max ?? -1) + 1;
        });
    }

    insertCheckpointAsync(cp: Parameters<UnifiedStore["insertCheckpoint"]>[0]): Promise<void> {
        return this.viaAsync(undefined, () => this.createCheckpoint(cp), () => this.enqueue(() => this.backend!.insertCheckpoint(cp)).then(() => undefined));
    }

    listCheckpointsAsync(sessionId?: string): Promise<CheckpointRow[]> {
        return this.viaAsync([], () => this.listCheckpoints(sessionId), () => this.backend!.listCheckpoints(sessionId));
    }

    getCheckpointAsync(cpId: string): Promise<CheckpointRow | undefined> {
        return this.viaAsync(undefined, () => this.getCheckpoint(cpId), () => this.backend!.getCheckpoint(cpId));
    }

    checkpointStateAsync(cpId: string): Promise<{ stateJson: string; byteLen: number }> {
        return this.viaAsync({ stateJson: "", byteLen: 0 }, () => this.checkpointState(cpId), () => this.backend!.checkpointState(cpId));
    }

    deleteCheckpointAsync(cpId: string): Promise<boolean> {
        return this.viaAsync(false, () => this.deleteCheckpoint(cpId), () => this.backend!.deleteCheckpoint(cpId));
    }

    gcAsync(opts: { archiveAfterDays: number; archiveDir: string; vacuum?: "full" | "incremental" }): Promise<{ archived: number; contentRowsDeleted: number }> {
        return this.viaAsync({ archived: 0, contentRowsDeleted: 0 }, () => this.gc(opts), () => this.enqueue(() => this.backend!.gc(opts)));
    }

    restoreArchivedAsync(sessionId: string, opts: { archiveDir: string }): Promise<{ ok: boolean; reason?: string }> {
        return this.viaAsync({ ok: false, reason: "async backend" }, () => this.restoreArchived(sessionId, opts), () => this.enqueue(() => this.backend!.restoreArchived(sessionId, opts)));
    }

    rawMessagesAsync(sessionId: string): Promise<{ seq: number; content: string; ts: number | null }[]> {
        return this.viaAsync([] as { seq: number; content: string; ts: number | null }[], () => this.rawMessages(sessionId), async () => (await this.backend!.getMessages(sessionId)).map((m) => ({ seq: m.seq, content: m.content, ts: m.ts ?? null })));
    }

    tailSeqsAsync(sessionId: string): Promise<number[] | null> {
        return this.viaAsync(null, () => this.tailSeqs(sessionId), () => this.backend!.tailSeqs(sessionId));
    }

    tailViewRowsAsync(sessionId: string): Promise<MessageRow[]> {
        return this.viaAsync([], () => this.tailViewRows(sessionId), () => this.backend!.getMessages(sessionId));
    }

    /** #4730/#4911: async twin of lastLiveSeq — the fork endpoint's inclusive
     *  throughSeq awaits this one. Network backends cannot serve the sync
     *  facade; sqlite delegates to the identical sync body via viaAsync. */
    lastLiveSeqAsync(sessionId: string): Promise<number | null> {
        return this.viaAsync(null, () => this.lastLiveSeq(sessionId), async () => {
            try {
                return await this.backend!.lastLiveSeq(sessionId);
            } catch (err) {
                loggerLog("warn", `[storage] lastLiveSeq failed for ${sessionId} (${String(err)}) — kernel-only fork bound`);
                return null;
            }
        });
    }

    /** #4316 PR3/3, #4911: async twin of cloneSessionRows — routes the fork
     *  adoption row clone through the backend on network backends; sqlite
     *  delegates to the identical sync body. Serialized on the shadow queue
     *  like every other write twin so it can never race a pending parent
     *  ingest. A failing sidecar degrades to the kernel-only
     *  fork (false) — the fork itself must never fail for a storage nicety. */
    cloneSessionRowsAsync(parentId: string, childId: string, throughSeq: number): Promise<boolean> {
        return this.viaAsync(false, () => this.cloneSessionRows(parentId, childId, throughSeq), async () => {
            try {
                return await this.enqueue(() => this.backend!.cloneSessionRows(parentId, childId, throughSeq));
            } catch (err) {
                loggerLog("warn", `[storage] fork row clone ${parentId} -> ${childId} failed (${String(err)}) — kernel-only fork`);
                return false;
            }
        });
    }

    /** Fork publication is strict: clone and initial state land together, or
     * nothing lands. Unlike shadow mirrors, an error cannot mean success. */
    createForkAsync(parentId: string, child: LegacySessionLike, forkOpSeq?: number | null): Promise<boolean> {
        const initial = planIngest(child);
        if (this.sync !== null) {
            const throughSeq = this.sync.lastLiveSeq(parentId);
            return Promise.resolve(this.sync.cloneSessionRows(parentId, child.id, throughSeq ?? -1, initial, forkOpSeq));
        }
        return this.enqueue(async () => {
            const throughSeq = await this.backend!.lastLiveSeq(parentId);
            return this.backend!.cloneSessionRows(parentId, child.id, throughSeq ?? -1, initial, forkOpSeq);
        });
    }

    /** #9658: write a session's metadata_json verbatim. Fork publication
     * writes the birth-ingest row (metadata_json) BEFORE adoption derives the
     * fork receipt, and the retry/idempotency path reads metadata_json — not
     * the kernel envelope (resolveForkConversation goes through the lazy
     * metadata proxy; recoverCompletedFork reads viewForAsync). So the receipt
     * derived in postClone must be written back here, or a retried fork 409s
     * with CHILD_CONFLICT instead of replaying. Fork publication runs on the
     * sync (UnifiedStore) shadow SessionStore opens; a backend-mode shadow
     * does not publish forks, so the write is a no-op there. */
    setSessionMetadata(sessionId: string, metadata: Record<string, unknown>): boolean {
        // #9676: false when no sync row exists (backend-mode shadow, or the
        // !cloned degenerate fork) — the receipt re-drive falls back to the
        // kernel envelope flush in that case.
        return this.sync?.setSessionMetadata(sessionId, metadata) ?? false;
    }

    setSessionExtAsync(sessionId: string, key: string, value: unknown): Promise<void> {
        return this.viaAsync(undefined, () => this.setSessionExt(sessionId, key, value), () => this.enqueue(() => this.backend!.setSessionExt(sessionId, key, value)).then(() => undefined));
    }

    getSessionExtAsync(sessionId: string, key: string): Promise<unknown> {
        return this.viaAsync(null, () => this.getSessionExt(sessionId, key), () => this.backend!.getSessionExt(sessionId, key));
    }

    listSessionExtAsync(sessionId: string): Promise<{ key: string; value: unknown; updatedAt: number }[]> {
        return this.viaAsync([], () => this.listSessionExt(sessionId), () => this.backend!.listSessionExt(sessionId));
    }

    deleteSessionExtAsync(sessionId: string, key?: string): Promise<number> {
        return this.viaAsync(0, () => this.deleteSessionExt(sessionId, key), () => this.backend!.deleteSessionExt(sessionId, key));
    }

    setKvAsync(namespace: string, key: string, value: unknown): Promise<void> {
        return this.viaAsync(undefined, () => this.setKv(namespace, key, value), () => this.enqueue(() => this.backend!.setKv(namespace, key, value)).then(() => undefined));
    }

    getKvAsync(namespace: string, key: string): Promise<unknown> {
        return this.viaAsync(null, () => this.getKv(namespace, key), () => this.backend!.getKv(namespace, key));
    }

    listKvAsync(namespace?: string, keyPrefix?: string): Promise<{ namespace: string; key: string; value: unknown; updatedAt: number }[]> {
        return this.viaAsync([], () => this.listKv(namespace, keyPrefix), () => this.backend!.listKv(namespace, keyPrefix));
    }

    deleteKvAsync(namespace: string, key?: string): Promise<number> {
        return this.viaAsync(0, () => this.deleteKv(namespace, key), () => this.backend!.deleteKv(namespace, key));
    }

    /** Drains the async record queue, then closes the backend pool. */
    async closeAsync(): Promise<void> {
        if (this.sync !== null) {
            this.close();
            return;
        }
        try {
            await this.queueTail;
        } catch {
            // queue work reports its own failures
        }
        await this.backend?.close();
    }

    close(): void {
        if (this.sync === null) return;
        try {
            this.sync.close();
        } catch (err) {
            // shutdown path — never throw, but a swallowed close failure leaves
            // the sqlite handle locked (windows EBUSY on temp-dir teardown); log
            // it so the next CI red names the real culprit.
            loggerLog("warn", `[storage] sidecar sqlite close failed — handle may stay locked: ${String(err)}`);
        }
    }
}

/** #4390: tail/pluginSnapshot pointers whose backing row is gone used to be
 *  silently dropped — the view shrank with no trace (legacy tail 缺行静默
 *  缩水). Make it loud: every load path reports the gap count. */
function warnTailGaps(id: string, view: { tailGaps?: number }): void {
    if ((view.tailGaps ?? 0) > 0) {
        loggerLog("warn", `[storage] ${view.tailGaps} tail pointer(s) for ${id} reference missing rows — view is shorter than the recorded tail (#4390)`);
    }
}

function shadowDigest(view: unknown): string {
    return canonicalDigest(view);
}

interface DriftSlotFingerprint {
    id: string;
    role: string;
    length: number;
    sha8: string;
}

interface DriftDiagnostics {
    /** Top-level view keys whose canonicalized JSON differs, sorted. */
    keys: string[];
    /** #5408: state sub-keys that disagree (when `state` itself diverged) —
     *  "diverged: state" alone cannot be acted on because every full re-ingest
     *  converges the tables it owns; the sub-key names the actual residue. */
    stateKeys?: string[];
    /** First divergent lastMessages slot (or the length-mismatch index). */
    tailSlot?: { index: number; expect: DriftSlotFingerprint; got: DriftSlotFingerprint; /** #5677: top-level field names whose values disagree (names only). */ fields?: string[] };
}

function verifyStoredView(store: UnifiedStore, legacy: LegacySessionLike, prefixEnd = 0) {
    const sessionRow = store.getSessionRow(legacy.id);
    if (!sessionRow) throw new Error(`session row missing after ingest: ${legacy.id}`);
    if (!store.matchesLastIngest(sessionRow)) return null;
    const verifier = new BatchedViewVerification(legacy, sessionRow, store.getRefs(legacy.id), store.getDeadRefs(legacy.id), store.getStateFields(legacy.id), store.getOrphanViews(legacy.id) ?? {});
    for (let offset = 0; ; offset += VERIFY_BATCH_SIZE) {
        const rows = store.getBlocks(legacy.id, { limit: VERIFY_BATCH_SIZE, offset });
        verifier.addBlocks(rows);
        if (rows.length < VERIFY_BATCH_SIZE) break;
    }
    for (let i = 0; i < verifier.messageSeqs.length; i += VERIFY_BATCH_SIZE) {
        verifier.addMessages(store.getMessages(legacy.id, { seqs: verifier.messageSeqs.slice(i, i + VERIFY_BATCH_SIZE) }));
    }
    return { ...verifier.finish(prefixEnd), sessionRow };
}

/** Compare the actual JSON fields, with #6351 media normalization on both legs.
 *  Diagnostic digests mask UUIDs and timestamps, so they can neither authorize
 *  rewriting a raw prefix nor prove the repaired text reached the reader. */
function comparePrefixMessage(expected: CoreMessage, raw: unknown): "equal" | "text" | "other" {
    type Message = CoreMessage & { rawResponsesItem?: { type?: string; content?: { type?: string; text?: string }[] } };
    const storedJson = splitMediaContent(JSON.stringify(raw)).content;
    const wantedJson = splitMediaContent(JSON.stringify(expected)).content;
    if (storedJson === wantedJson) return "equal";
    // Different key order can serialize the same object differently.
    const stored = JSON.parse(storedJson) as Message | null;
    const wanted = JSON.parse(wantedJson) as Message;
    if (isDeepStrictEqual(stored, wanted)) return "equal";
    if (!stored || typeof stored.text !== "string" || typeof wanted.text !== "string" || stored.text === wanted.text) return "other";

    const revised = { ...stored, text: wanted.text };
    const item = stored.rawResponsesItem;
    if (item === undefined) return isDeepStrictEqual(revised, wanted) ? "text" : "other";
    // With a wire mirror both text fields must describe the same edit.
    if (item?.type !== "message" || !Array.isArray(item.content) || item.content.length !== 1 ||
        item.content[0]?.type !== "output_text" || item.content[0].text !== stored.text) return "other";
    revised.rawResponsesItem = { ...item, content: [{ ...item.content[0], text: wanted.text }] };
    return isDeepStrictEqual(revised, wanted) ? "text" : "other";
}

/** Compare the replay by component. Rows referenced by multiple slots share one parsed value. */
class BatchedViewVerification {
    readonly messageSeqs: number[];
    private readonly tail: { tailSeqs: number[] | null; pluginSnapshotSeqs: number[] | null };
    private readonly remainingContents: LegacySessionLike["blockContents"];
    private readonly orphans: LegacySessionLike["blockContents"];
    // #5677: the parsed row rides along with its signature so the FIRST
    // divergent slot can be field-diffed without re-reading the store. The
    // sample retains one row per distinct tail or snapshot pointer until finish().
    private readonly messages = new Map<number, { sig: ReturnType<typeof messageSignature>; raw: unknown; ts?: number | null }>();
    private readonly keys = new Set<string>();
    private headerDiag: DriftDiagnostics | null = null;
    private drift = false;
    private blockCount = 0;
    private activeBlocks = 0;
    private tailGaps = 0;
    private tailSlot: DriftDiagnostics["tailSlot"];
    private repairable = false;

    constructor(private readonly legacy: LegacySessionLike, session: SessionRow, refs: RefRow[], deadRefs: { ord: number; ref: string }[], stateFieldsRows: Record<string, string> | null = null, orphanViews: Record<string, { one: unknown; full: unknown }> | null = null, private readonly skipLastMessages = false) {
        const header = loadLegacyView({ session, refs, deadRefs, messages: [], blocks: [] }, stateFieldsRows, orphanViews ?? undefined);
        this.orphans = header.blockContents;
        this.remainingContents = new Map(completeBlockContents(legacy.blockContents, legacy.state.blocks));
        this.tail = JSON.parse(session.tailJson);
        this.messageSeqs = [...new Set([...(this.tail.tailSeqs ?? []), ...(this.tail.pluginSnapshotSeqs ?? [])])];
        const withoutBulk = (view: LegacySessionLike | typeof header) => ({
            ...view,
            state: { ...view.state, blocks: [] },
            blockContents: new Map(),
            lastMessages: view.lastMessages === undefined ? undefined : [],
            pluginSnapshot: view.pluginSnapshot === undefined ? undefined : [],
        });
        const expect = withoutBulk(legacy);
        const got = withoutBulk(header);
        if (shadowDigest(expect) !== shadowDigest(got)) {
            this.drift = true;
            try {
                const diag = describeViewDivergence(expect, got);
                // #5408: retain the header-level drill-down (state sub-keys) —
                // the bulk phases below can only name "state" coarsely.
                this.headerDiag = diag;
                for (const key of diag.keys) this.keys.add(key);
            } catch {
                // Diagnostic detail must not suppress a proven drift.
            }
        }
    }

    addBlocks(rows: BlockRow[]): void {
        for (const row of rows) {
            const payload = JSON.parse(row.payloadJson);
            if (payload?.active === true) this.activeBlocks++;
            if (this.blockCount >= this.legacy.state.blocks.length || shadowDigest(payload) !== shadowDigest(this.legacy.state.blocks[this.blockCount])) this.changed("state");
            this.blockCount++;
            this.compareContents(row.blockId, { one: row.one === null ? null : JSON.parse(row.one), full: JSON.parse(row.summary) });
            // A current block wins over an identically named journal entry.
            this.orphans.delete(row.blockId);
        }
    }

    addMessages(rows: MessageRow[]): void {
        for (const row of rows) {
            const raw = JSON.parse(row.content);
            this.messages.set(row.seq, { sig: messageSignature(raw), raw, ts: row.ts });
        }
    }

    private changed(key: string): void {
        this.drift = true;
        this.keys.add(key);
    }

    private compareContents(id: string, view: unknown): void {
        if (!this.remainingContents.has(id) || shadowDigest(this.remainingContents.get(id)) !== shadowDigest(view)) this.changed("blockContents");
        this.remainingContents.delete(id);
    }

    private compareMessages(key: "lastMessages" | "pluginSnapshot", seqs: number[] | null, prefixEnd = 0): void {
        // The two legs intentionally hold different SLICES of the same log. The rows are
        // the raw tail interned at save time (`tailSeqs`, oldest-first, the whole resident
        // window); the envelope carries only `boundedFoldedSnapshot`, which prunes from the
        // FRONT and keeps the NEWEST messages under `persist.tailTokens` (#2960 (5), caveat
        // 2a). Measured on live sessions the envelope is an exact SUFFIX of the row tail —
        // tail=1095/envelope=10 and tail=752/envelope=22, element-wise aligned at the end,
        // zero id and zero content mismatches inside the overlap.
        //
        // Comparing positionally from index 0 therefore compared the oldest row against the
        // oldest RETAINED message, i.e. off by `tail.length - messages.length`, so `want` was
        // undefined for every slot outside the envelope window: `changed()` for every
        // tailSeq, the streak latched, and each save paid a multi-second FULL ingest
        // (measured: 44 full ingests, avg 4522 ms, max 9363 ms, 170.8 s of stalled event
        // loop in one episode). Align the envelope to its suffix position instead and
        // compare only the overlap — a genuine content divergence inside that window still
        // reports, and a leg that is not a suffix produces mismatches rather than silence.
        //
        // Absence of a leg is handled by the header digest, which distinguishes `undefined`
        // from `[]` (`withoutBulk`), so it must not be re-litigated here. Row PRESENCE is
        // still checked (tailGaps, #4390) for every seq.
        const expected = this.legacy[key];
        const tailLen = seqs?.length ?? 0;
        const offset = expected === undefined ? 0 : Math.max(0, tailLen - expected.length);
        let index = 0;
        for (const seq of seqs ?? []) {
            const rec = this.messages.get(seq);
            if (!rec) {
                // A recorded tail pointer with no row: the table leg is shorter than the tail
                // it claims, so this is a real divergence (#4390), not an alignment artifact.
                this.tailGaps++;
                this.changed(key);
                if (key === "lastMessages" && !this.tailSlot) {
                    this.tailSlot = { index, expect: missingSlot(), got: missingSlot() };
                }
                index++;
                continue;
            }
            const wantIndex = index - offset;
            let message = expected?.[wantIndex];
            // #4313: serializeForStore keeps the first stamp in messages.ts.
            // A rendered row can echo it, even when it was batch-generated.
            // Strip only an exact match before digest masking. A different
            // stamp or one supplied for a pre-v10 NULL must still veto repair.
            if (message?.ts !== undefined && message.ts === rec.ts) {
                message = { ...message };
                delete message.ts;
            }
            const want = message !== undefined ? messageSignature(message) : undefined;
            const prefix = message !== undefined && index < prefixEnd ? comparePrefixMessage(message, rec.raw) : "equal";
            if (want !== undefined && (want.digest !== rec.sig.digest || prefix !== "equal")) {
                this.changed(key);
                // Diagnostics retain just the first mismatch. Every mismatching
                // slot must qualify before we can write a complete raw log.
                if (prefix !== "text") this.repairable = false;
                if (key === "lastMessages" && expected && !this.tailSlot) {
                    const fields = diffFieldNames(message, rec.raw);
                    this.tailSlot = fields === undefined
                        ? { index, expect: want.slot, got: rec.sig.slot }
                        : { index, expect: want.slot, got: rec.sig.slot, fields };
                }
            }
            index++;
        }
        // The envelope claims MORE messages than the row tail holds: the table leg lost rows
        // the envelope still carries. That is a real divergence in either direction.
        if (seqs && expected && expected.length > tailLen) {
            this.changed(key);
            if (key === "lastMessages" && !this.tailSlot) this.tailSlot = { index: tailLen, expect: messageSignature(expected[tailLen]).slot, got: missingSlot() };
        }
    }

    finish(prefixEnd = 0): { matches: boolean; activeBlocks: number; tailGaps: number; diagnostics: DriftDiagnostics; repairable: boolean } {
        if (this.blockCount !== this.legacy.state.blocks.length) this.changed("state");
        for (const [id, view] of this.orphans) this.compareContents(id, view);
        if (this.remainingContents.size > 0) this.changed("blockContents");
        // Ruling 7439 (egress-authority sessions): the message BYTES are
        // authoritative in the egress op log, not in the messages table —
        // there the rows are the identity/cursor ledger (watermark, pin
        // tail-overlap) and the client legitimately resends its OWN bytes
        // while the server serves the canonical ones, so this comparison
        // diverges by design on those sessions and would latch the session
        // onto the O(rows) full-ingest path (observed: 'diverged:
        // lastMessages' → chronic slow full ingests). Marked sessions skip
        // ONLY this dimension; every other check still runs.
        this.repairable = prefixEnd > 0 && !this.drift && this.tail.tailSeqs?.length === this.legacy.lastMessages?.length;
        if (!this.skipLastMessages) this.compareMessages("lastMessages", this.tail.tailSeqs, prefixEnd);
        this.compareMessages("pluginSnapshot", this.tail.pluginSnapshotSeqs);
        const diagnostics: DriftDiagnostics = { keys: [...this.keys].sort() };
        if (this.headerDiag?.stateKeys) diagnostics.stateKeys = this.headerDiag.stateKeys;
        if (this.tailSlot) diagnostics.tailSlot = this.tailSlot;
        const repairable = this.repairable && this.tailGaps === 0 && this.keys.size === 1 && this.keys.has("lastMessages");
        return { matches: !this.drift, activeBlocks: this.activeBlocks, tailGaps: this.tailGaps, diagnostics, repairable };
    }
}

function missingSlot(): DriftSlotFingerprint {
    return { id: "-", role: "-", length: 0, sha8: "-" };
}

/** #6351: the two legs hold the same message in DIFFERENT media representations.
 *
 *  Rows are written media-SPLIT (`planIngest` -> `splitMediaContent`: an
 *  `imageBase64` payload and every >=2 KiB data URL become `{"$media":hash}`
 *  CAS references), but `UnifiedStore.getMessages()` returns them media-
 *  HYDRATED (`hydrateMedia` inlines the payload again) — the verifier reads the
 *  tail through exactly that accessor, so its leg is hydrated while the
 *  envelope's `lastMessages` keeps the split form.
 *
 *  Hashing the canonical JSON as-is therefore compares a ~2 KB placeholder
 *  against a ~200 KB inlined payload for the SAME message and marks drift: a
 *  measured 1,991 vs 201,293 bytes on one tool result, and ten 390-byte user
 *  rows that hydrate to 112-672 KB. That is a digest-shape mismatch (#4392
 *  family), so the latch it triggers re-ingests the whole tail forever (#5677).
 *
 *  Normalize BOTH legs to the split form before hashing: it is idempotent on
 *  already-split input, so the envelope leg passes through unchanged, and
 *  `splitMediaContent(hydrate(x)) === x` was verified byte-identical on every
 *  media-bearing row sampled, so a real content edit still changes the digest.
 */
function messageSignature(value: unknown): { digest: string; slot: DriftSlotFingerprint } {
    const json = JSON.stringify(canonicalize(value)) ?? "null";
    const normalized = splitMediaContent(json).content;
    const digest = sha256(normalized);
    const message = value as { id?: unknown; role?: unknown } | null;
    return {
        digest,
        slot: !message || typeof message !== "object" ? missingSlot() : {
            id: typeof message.id === "string" ? message.id : "-",
            role: typeof message.role === "string" ? message.role : "-",
            length: normalized.length,
            sha8: digest.slice(0, 8),
        },
    };
}

/** #5677: top-level field names whose canonicalized values disagree between
 *  two slot copies. NAMES ONLY — values never leave this function (the log
 *  line goes to disk and mirrors publicly). undefined when either side is not
 *  a plain object; for two plain objects a digest mismatch always names ≥1
 *  field, so an empty result is impossible there. */
function diffFieldNames(a: unknown, b: unknown): string[] | undefined {
    if (!a || typeof a !== "object" || Array.isArray(a) || !b || typeof b !== "object" || Array.isArray(b)) return undefined;
    const ao = a as Record<string, unknown>;
    const bo = b as Record<string, unknown>;
    const ser = (v: unknown): string | null => (v === undefined ? null : JSON.stringify(canonicalize(v)));
    const out: string[] = [];
    for (const k of [...new Set([...Object.keys(ao), ...Object.keys(bo)])].sort()) {
        if (ser(ao[k]) !== ser(bo[k])) out.push(k);
    }
    return out.length > 0 ? out : undefined;
}

// #3919: which dimensions disagree when the sampled verify detects drift —
// the digest is a single hash and leaves classification to guesswork. Pure;
// runs only on detected drift (rare). Fingerprints carry id/role/length/
// short-hash ONLY — never message body text (the log line goes to disk and
// mirrors publicly).
export function describeViewDivergence(expectView: unknown, gotView: unknown): DriftDiagnostics {
    const e = (expectView ?? {}) as Record<string, unknown>;
    const g = (gotView ?? {}) as Record<string, unknown>;
    const ser = (v: unknown): string | null => (v === undefined ? null : JSON.stringify(canonicalize(v)));
    const keys: string[] = [];
    for (const k of [...new Set([...Object.keys(e), ...Object.keys(g)])].sort()) {
        // tailGaps is read-time diagnostic metadata, not parity surface (#4390) —
        // the live legacy leg structurally lacks the key, so it must never be
        // named as a diverged dimension (a real gap diverges lastMessages itself).
        if (k === "tailGaps") continue;
        if (ser(e[k]) !== ser(g[k])) keys.push(k);
    }
    const diagnostics: DriftDiagnostics = { keys };
    if (keys.includes("state")) {
        // #5408: drill one level into the state object so the log names which
        // sub-field disagrees (messageRefs / kstate residue / coverage), not
        // just that "state" as a whole does.
        const es = e["state"];
        const gs = g["state"];
        if (es !== null && typeof es === "object" && !Array.isArray(es) && gs !== null && typeof gs === "object" && !Array.isArray(gs)) {
            const eo = es as Record<string, unknown>;
            const go = gs as Record<string, unknown>;
            const subKeys: string[] = [];
            for (const k of [...new Set([...Object.keys(eo), ...Object.keys(go)])].sort()) {
                if (ser(eo[k]) !== ser(go[k])) subKeys.push(k);
            }
            if (subKeys.length > 0) diagnostics.stateKeys = subKeys;
        }
    }
    if (keys.includes("lastMessages") && Array.isArray(e["lastMessages"]) && Array.isArray(g["lastMessages"])) {
        const et = e["lastMessages"] as unknown[];
        const gt = g["lastMessages"] as unknown[];
        let index = -1;
        for (let i = 0; i < Math.min(et.length, gt.length); i++) {
            if (ser(et[i]) !== ser(gt[i])) { index = i; break; }
        }
        if (index === -1 && et.length !== gt.length) index = Math.min(et.length, gt.length);
        if (index !== -1) {
            const fp = (m: unknown): DriftSlotFingerprint => {
                if (!m || typeof m !== "object") return { id: "-", role: "-", length: 0, sha8: "-" };
                const s = m as { id?: unknown; role?: unknown };
                const s2 = ser(m) ?? "";
                return { id: typeof s.id === "string" ? s.id : "-", role: typeof s.role === "string" ? s.role : "-", length: s2.length, sha8: sha256(s2).slice(0, 8) };
            };
            const ea = index < et.length ? et[index] : null;
            const ga = index < gt.length ? gt[index] : null;
            const fields = diffFieldNames(ea, ga);
            diagnostics.tailSlot = fields === undefined
                ? { index, expect: fp(ea), got: fp(ga) }
                : { index, expect: fp(ea), got: fp(ga), fields };
        }
    }
    return diagnostics;
}

/** Compact log-suffix form of describeViewDivergence (""-free: always starts with a space). */
export function formatDriftDiagnostics(d: DriftDiagnostics): string {
    const parts = [`diverged: ${d.keys.length > 0 ? d.keys.join(",") : "<unknown>"}`];
    if (d.stateKeys) parts.push(`state: ${d.stateKeys.join(",")}`);
    if (d.tailSlot) {
        const { index, expect: ex, got: go, fields } = d.tailSlot;
        parts.push(`tail slot ${index}: expect ${ex.id}/${ex.role} len=${ex.length} sha=${ex.sha8}, got ${go.id}/${go.role} len=${go.length} sha=${go.sha8}${fields ? `; fields: ${fields.join(",")}` : ""}`);
    }
    return " [" + parts.join("; ") + "]";
}
