import { createHash, randomUUID } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { readdir, readFile, rm } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
const { join } = path;
import { StateStore, flatFileNameFor, type PersistedEnvelope, type StateStoreCodec } from "acp-kernel/persist";
import type { BiliMessage } from "acp-kernel/wire";
import { sessionsDir, sessionsDirRelocated } from "./paths.js";
import {
    persistEnabled as knobPersistEnabled,
    persistZstdEnabled as knobPersistZstdEnabled,
    persistDebounceMs as knobPersistDebounceMs,
    persistTailTokens as knobPersistTailTokens,
    persistEpermAlertThreshold as knobPersistEpermAlertThreshold,
    persistEpermAlertRepeatMs as knobPersistEpermAlertRepeatMs,
    effectiveJsonWriterOff as knobEffectiveJsonWriterOff,
    jsonWriterOffRequested as knobJsonWriterOffRequested,
    resolveJsonWriterChoice,
    contentStorePinned,
    sessionResidentHardMaxBytes,
    resolveArchiveAfterDays,
    fileStorageUnified,
    fileStorageJsonWriter,
    fileStorageArchiveAfterDays,
    fileStorageWalJournalSizeLimit,
    fileStorageBackend,
    fileStorageMysqlDsn,
    egressPlaneGateOn,
} from "./knobs.js";
import { log as loggerLog } from "./logger.js";
import { recordRequestedMode } from "./storage/runtime-status.js";
import { VERSION } from "./version.js";
import { createStorageCodec, parseEncryptionKey } from "./encrypt.js";
import { PersistEpermAlert } from "./persist-eperm.js";
import { createInitialState, defaultCountTokens, prune, type CompressionState, type CoreMessage, type MessageContentStore } from "acp-kernel";
import { markDirty } from "./session.js";
import { validCostUsd } from "./billing.js";
import { mergeState } from "./state-hydration.js";
import { restampRefsToLedger, restampContentStore } from "acp-kernel";
import { LazyBlockContents, isDroppedContentStore, isDroppedMetadata, lazyContentStore, lazyMetadata, peekSession, sessionWeight } from "./session.js";
import type { Session, BlockContent, BlockView } from "./session.js";
import { orphanContents, resolveStorageMode, UnifiedShadow, hadIntegrityQuickCheckFailure, type StorageMode } from "./storage/shadow.js";
import { noteColdLoad } from "./attach-heartbeat.js";
import { resolveBackendName } from "./storage/backend.js";
import { toLegacyLike, type LegacySessionLike } from "./storage/ingest.js";
import { sha256Hex, type CheckpointRow, type MessageRefContentRow, type MessageIdContentRow } from "./storage/store.js";
import { contentStoreOf } from "./store.js";
import { CALIBRATION_PROVENANCE_TEXT_ONLY, type WireProtocol } from "./util.js";
import { currentContextObservation, canonicalJson, cacheLedgerIsEmpty, CALIBRATION_CLAMP_MAX, CALIBRATION_CLAMP_MIN, CALIBRATION_SAMPLE_MAX, CALIBRATION_SAMPLE_MIN, CALIBRATION_SAMPLE_WINDOW, rebuildCacheLedgerFromUsageEvents } from "./cache-ledger.js";

/**
 * On-disk persistence for proxy sessions.
 *
 * WHY: proxy sessions previously lived only in process memory. A restart
 * dropped all compression state. For sessions whose raw history has grown
 * past the model's context limit, the client re-sends full history on the
 * next request — without the saved block summaries there is nothing to fold
 * it under, so the model rejects the oversized request and the session hangs
 * permanently. Persisting the CompressionState (and the blockContents
 * originals cache) lets the proxy rebuild the folded view after a restart so
 * the model only ever sees the small compressed context.
 *
 * DESIGN:
 *  - Memory is a bounded cache (MAX_SESSIONS in session.ts). The disk is the
 *    source of truth. Evicting a session from memory flushes it to disk first;
 *    a later miss reloads it. So memory is bounded while ALL sessions persist.
 *  - One JSON file per session, atomic write (temp + rename) — survives a
 *    *process* crash mid-write (rename is atomic on posix; a partial temp is
 *    left behind and discarded on next load by the corrupt-file fallback).
 *    Does NOT survive power loss (no fsync of the directory entry); the
 *    debounced writes keep the on-disk state within ~debounce of in-memory.
 *  - Forward-compat: `mergeState` fills any fields missing on a file written
 *    by an older version, so a schema change never breaks old files.
 *  - Disable with BILI_PERSIST=0 for ephemeral/test runs.
 *  - Storage encoding at rest: via the kernel store's codec hook, every file
 *    is optionally zstd-compressed when BILI_PERSIST_ZSTD=1/true (default
 *    off — plain JSON; #1080, BILIZSTD1 envelope) and, independently,
 *    AES-256-GCM-encrypted when
 *    BILI_ENCRYPTION_KEY (hex/base64, exactly 32 bytes) is set (#708,
 *    BILIENC1 envelope) — the body-mode byte records compression even inside
 *    BILIENC1, so the two stay separately configurable. Legacy plaintext
 *    files are NEVER rewritten at boot (downgrade safety — see
 *    sweepStaleTemps); they convert organically on their next save. Key
 *    material never touches disk or logs.
 *
 * MECHANISM lives in `acp-kernel/persist` (StateStore: atomic write, rename
 * retries, debounce, per-id serialization, corrupt-tolerant load, recursive
 * discovery). This module is POLICY: the record schema (PersistedSession),
 * the namespaced layout (relPathFor), validity (isValidRecord), and legacy
 * adoption for files written by the pre-envelope store.
 *
 * ON-DISK FORMAT (v3+): an envelope `{version, savedAt, id, payload}` where
 * payload is the flat PersistedSession record. Files written by earlier
 * proxy versions (flat record, no envelope) are adopted on load via the
 * kernel's `legacy` hook and re-persisted in envelope form on the next dirty
 * write — old files keep loading, files migrate organically.
 *
 * KNOWN LIMITATIONS:
 *  - No fsync of temp file or directory entry — a power loss can lose the
 *    most recent debounce window. Process crashes (SIGKILL) are safe up to
 *    the last successful write.
 *  - No cross-process lock — two proxy processes sharing BILI_SESSIONS_DIR
 *    race on every write. The #405 monotonic-counter guard refuses to roll
 *    the disk record back, and since #2401 the stale resident additionally
 *    converges its in-memory state to the newer disk record at save time, so
 *    serving tracks the newest lineage within one debounce window instead of
 *    staying stale until restart. Residual: a lagging instance whose counters
 *    later CATCH UP numerically is judged fresh again and may re-clobber —
 *    true multi-writer coherence would need an election/lock, which this
 *    design deliberately does not attempt. Recommendation: one state dir =
 *    one live serving instance; restart the proxy on upgrade before resuming
 *    sessions.
 *  - All writes within a process are serialized per-session by the kernel
 *    store's write chains; there is no per-session *request* serialization
 *    (two concurrent HTTP requests for the same session can interleave
 *    processTurn and corrupt in-memory state). This is a known limitation; a
 *    per-session lock should be added before promoting multi-agent
 *    concurrency as safe.
 */

const PERSIST_VERSION = 3;
// #5188: wall-clock cooldown between sidecar reopen attempts driven by the
// SAVE path (see tryRecoverSidecar). A fixed constant — no config surface
// (#5140): 30 s of spacing bounds the retry cost while still healing an
// fd-spike-class outage within one agent turn. The READ path
// (replicasAvailable) paces itself much faster below, because a read asking
// "are replicas available?" must get a fresh answer instead of waiting for
// the next write (#5140's cold-restore snapshot 409 arrived milliseconds
// after construction, before any save could trigger a retry).
const SHADOW_REOPEN_COOLDOWN_MS = 30_000;
const SHADOW_REOPEN_READ_CHECK_MS = 100;
// #5188 round 3: patient-wait budget for the user-visible 409 paths
// (snapshot/fork) when the sidecar is missing after a transient first-open
// failure. The read-check slot above drives the recovery ATTEMPTS; this only
// bounds how long a request waits for that recovery before failing closed
// exactly as before. Latched-disabled never waits (nothing brings it back
// without a restart), so the wait can never mask structural breakage.
const RECON_REPLICAS_WAIT_MS = 750;
const RECON_REPLICAS_POLL_MS = 50;
let shadowReopenCooldownMsOverride: number | null = null;
let shadowReopenReadCheckMsOverride: number | null = null;

/** Test seam: shrink/restore the #5188 sidecar-reopen save-path cooldown (null = default).
 *  Mirrors setSqliteEnginesUnavailableForTests — always reset by the tests. */
export function setShadowReopenCooldownMsForTests(ms: number | null): void {
    shadowReopenCooldownMsOverride = ms;
}
/** Test seam: shrink/restore the #5188 read-path availability-check interval (null = default). */
export function setShadowReopenReadCheckMsForTests(ms: number | null): void {
    shadowReopenReadCheckMsOverride = ms;
}
/** Dotfile (invisible to the kernel's .json walk): written after the first
 *  successful #286 migration pass so later boots skip the scan entirely. */
const MIGRATION_MARKER = ".bili-migration-286.done";

const STALE_WARN_THROTTLE_MS = 60_000;

/** #3406: mtime slack for the ownership stamp check — the same physical write
 *  can surface slightly different mtimeMs across statSync calls on some
 *  filesystems (FUSE, coarse-grained timestamps); the landed-write stamp is
 *  taken from the file we just wrote, so a sub-ms drift must not void our own
 *  ownership. Anything at or below this epsilon is OUR write; anything newer
 *  with a size change is foreign and forces the full read. */
const OWN_WRITE_STAMP_EPSILON_MS = 1;

/** #5219: decoded-file-count guards for the #3199 bounded-boot parse window.
 *  The window's stop condition (candidates ≥ maxSessions AND bytes ≥ maxBytes)
 *  degenerates when neither term binds: at maxSessions=0 (the sessionWarmMax()
 *  default) the count term is vacuous and the loop decoded the WHOLE corpus
 *  pre-listen before the savedAt-desc trim popped every candidate anyway;
 *  with many small files the byte budget fills one file at a time and does
 *  the same. Decoded attempts are capped — 0 when nothing survives the trim,
 *  otherwise a multiple of the warm-set size, clamped so normal corpora never
 *  hit it (the byte budget stops first there). Files past the cap stay
 *  lazy-loadable through loadSync; their alias bookkeeping lands in
 *  scanRemainderInBackground. */
const BOOT_WINDOW_DECODES_PER_SESSION = 16;
const BOOT_WINDOW_MIN_DECODES = 64;
const BOOT_WINDOW_MAX_DECODES = 2048;

interface PersistedSession {
    version: number;
    savedAt: number;
    id: string;
    /** Identity / descriptive metadata (v2+). Absent on v1 files; read via the
     *  flat fallbacks below. */
    meta?: {
        protocol?: WireProtocol;
        upstreamOrigin?: string;
        label?: string;
        title?: string;
        activePack?: string;
        hostTitle?: string;
    };
    /** Cumulative usage stats (v2+). Absent on v1 files; read via the flat
     *  fallbacks below. */
    stats?: {
        requests?: number;
        tokensSaved?: number;
        inputTokens?: number;
        cachedTokens?: number;
        outputTokens?: number;
        cacheSamples?: number;
        lastInputTokens?: number;
        lastInputTokensSource?: string;
        emergencyShrinkAt?: number;
        emergencyShrinkEstimate?: number;
        lastInputTokensOrigin?: string;
        overflowArmTokens?: number;
        preflightRuns?: number;
        overflowArmCompletionReserve?: number;
        overflowArmMismatchWarned?: boolean;
        // #3450 follow-up: provider-lifetime completion proof + its scope.
        provenCompletionWall?: number;
        provenCompletionWallOrigin?: string;
        provenCompletionWallModel?: string;
        contextTokens?: number;
        contextTokensSource?: string;
        // #2129: measurement-state fields buildRecord persists via spread —
        // declared here so the on-disk schema documents what the loader must
        // restore (the five decision-grade ones below plus the in-memory-only
        // pendingFoldUsage / lastLocalTextEstimate(+Origin), which ride along
        // but are deliberately not restored — see buildSession).
        localInputEstimate?: number;
        lastUsagePayloadUpper?: number;
        lastUsageGradeTokens?: number;
        calibratedEstimate?: number;
        calibratedEstimateOrigin?: string;
        calibratedEstimateModel?: string;
        calibratedEstimateProvenance?: string;
        calibrationRing?: { origin: string; model?: string; values: number[]; provenances?: (string | undefined)[] };
        pendingFoldUsage?: boolean;
        lastLocalTextEstimate?: number;
        lastLocalTextEstimateOrigin?: string;
        retrieveCalls?: number;
        retrieveHits?: number;
        retrieveMisses?: number;
        retrieveDropped?: number;
        retrieveDelivered?: number;
        storedBytes?: number;
        storeBytesSaved?: number;
        rangeRestores?: number;
        wholeBlockRestores?: number;
        wholeBlockRestoresPreciseAvailable?: number;
        // #5303: USD spend ledger (#4899) rides along via buildRecord's spread;
        // buildSession restores it (dropping it zeroed historical spend on
        // every cold load).
        costUsd?: { input: number; cacheRead: number; cacheWrite: number; output: number };
    };
    /** Free-form escape hatch (v2+). */
    metadata?: Record<string, unknown>;
    createdAt: number;
    // Legacy flat fields (v1). Kept optional only so buildSession can read
    // older files; v2 records emit grouped meta/stats instead.
    protocol?: WireProtocol;
    upstreamOrigin?: string;
    label?: string;
    requests?: number;
    tokensSaved?: number;
    inputTokens?: number;
    cachedTokens?: number;
    outputTokens?: number;
    cacheSamples?: number;
    lastInputTokens?: number;
    contextTokens?: number;
    state: CompressionState;
    /** blockContents serialized as a plain record (Maps do not survive JSON). */
    blockContents: Record<string, BlockContent>;
    /** Latest folded-view conversation snapshot (v3+): prune() rendered
     *  summaries in place of folded ranges, then truncated to the newest
     *  BILI_PERSIST_TAIL_TOKENS tokens (#401) — the raw full history is NOT
     *  persisted (it duplicated 63% of the corpus; originals of folded
     *  ranges remain available offline via blockContents). Absent on v2
     *  files and when the tail budget is 0 — export falls back to
     *  block-only rendering. */
    messages?: CoreMessage[];
    /** True when `messages` is an already-pruned folded snapshot (see above);
     *  absent on records written before #401, whose `messages` held the raw
     *  history and must still be pruned at export time. */
    messagesFolded?: boolean;
    pluginSnapshot?: CoreMessage[];
    /** #3301: external-converter import payload (see Session.decompositionLog) —
     *  accepted on read; buildRecord deliberately does not emit it. */
    decompositionLog?: CoreMessage[];
    forkContentStore?: MessageContentStore;
}

type Logger = (level: "info" | "warn" | "error", msg: string) => void;

/** Extract a short host label from an upstream origin URL, safe for a
 *  filename. Uses the full hostname (sanitized) rather than guessing the
 *  registrable domain — a public-suffix-list lookup is overkill, and the full
 *  host is unambiguous and grep-able. e.g.
 *    "https://coding.dashscope.aliyuncs.com" -> "coding.dashscope.aliyuncs.com"
 *  Falls back to a hash of the origin if parsing fails, so two distinct
 *  origins never collide. */
function hostLabel(upstreamOrigin?: string): string {
    if (!upstreamOrigin) return "unknown";
    try {
        const host = new URL(upstreamOrigin).hostname || "unknown";
        return host.replace(/[^a-zA-Z0-9.-]/g, "-").slice(0, 48) || "unknown";
    } catch {
        return "unknown-" + createHash("sha256").update(upstreamOrigin, "utf8").digest("hex").slice(0, 6);
    }
}

/** Relative path (under the sessions dir) for a session, namespaced by
 *  protocol and upstream host so a human can tell sessions apart at a glance:
 *    anthropic/bailian_<hash>.json
 *    openai/zhipu_<hash>.json
 *    responses/comfly_<hash>.json
 *  When protocol meta is absent (e.g. a session loaded from an old file
 *  written before meta was captured), fall back to _unknown/ so it still
 *  loads — it will be rewritten with the right namespace on next persist.
 *  Deterministic from (id, protocol, upstreamOrigin), so loadAll can verify
 *  the filename matches the body and loadSync can reverse-lookup. */
export function relPathFor(id: string, protocol?: string, upstreamOrigin?: string): string {
    const proto = protocol ?? "_unknown";
    const host = protocol ? hostLabel(upstreamOrigin) + "_" : "";
    return path.join(proto, `${host}${createHash("sha256").update(id, "utf8").digest("hex").slice(0, 24)}.json`);
}

/** Durable synchronous write: open → write → fsync → close. tmp+rename alone
 *  only makes the RENAME atomic — the bytes stay in the page cache until the OS
 *  flushes them, so a power loss / kernel panic between write and rename leaves
 *  a size-correct, VDL=0 all-zero file on disk (#3157). The fsync makes the DATA
 *  durable before the caller's rename publishes the name. Mirrors the repo's
 *  existing atomicWriteConfig / credential-store idiom and the kernel
 *  StateStore.atomicWriteDurable. `mode` applies on create (as writeFileSync's
 *  mode option does). */
function durableWriteFile(file: string, data: Buffer | string, mode?: number): void {
    const fd = openSync(file, "w", mode);
    try {
        writeFileSync(fd, data);
        fsyncSync(fd);
    } finally {
        closeSync(fd);
    }
}

/** #1097: the kernel CCR content-store envelope lives in ONE dedicated file
 *  per session, next to the session JSON (same namespace, same codec): the
 *  originals are payload bytes, not state — keeping them out of the session
 *  record preserves whole-file encryption, .json discovery, and the bounded
 *  in-memory session cache (the envelope is lazily loaded per session). */
export function contentStoreRelPathFor(id: string, protocol?: string, upstreamOrigin?: string): string {
    const base = relPathFor(id, protocol, upstreamOrigin);
    return base.slice(0, -".json".length) + ".content-store.json";
}

/** #1937: true when a walked FILENAME is the canonical (or legacy flat /
 *  .fb fallback) name for record `id` — mirrors the kernel StateStore.loadAll
 *  owner check so independent directory walkers agree with loadSync about
 *  which files are addressable. Renamed files fail this check and stay
 *  invisible, exactly as they do for boot/reload. */
export function fileNameMatchesId(base: string, id: string, protocol?: string, upstreamOrigin?: string): boolean {
    const relBase = path.basename(relPathFor(id, protocol, upstreamOrigin));
    const flatBase = flatFileNameFor(id);
    if (base === relBase || base === flatBase) return true;
    if (base.endsWith(".fb.json")) {
        const canonicalBase = `${base.slice(0, -".fb.json".length)}.json`;
        return canonicalBase === relBase || canonicalBase === flatBase;
    }
    return false;
}

/** #5779: forensic retention cap for `.corrupt-<ts>` quarantine copies per base
 *  file, counting the just-created copy. The newest copy carries the forensics;
 *  older copies of the same base are redundant history of an already-fresh-
 *  started session. */
export const CORRUPT_SIBLING_CAP = 1;

/** #5779: bound `.corrupt-<ts>` quarantine copies so a hot session can no
 *  longer accumulate unbounded forensic weight on disk (issue #5779: 273 ×
 *  ~0.6 GiB in one tree). Keeps at most CORRUPT_SIBLING_CAP siblings of
 *  `baseFile` in total — `keepPath` (the just-created copy) always survives
 *  even under clock skew; older ones are deleted. Best-effort: an unreadable
 *  dir or a locked file (Windows AV) skips the entry and the next quarantine
 *  retries the sweep. Returns removal counts for log lines; never throws. */
export function pruneCorruptSiblings(baseFile: string, keepPath?: string): { removed: number; locked: number } {
    const dir = path.dirname(baseFile);
    const prefix = `${path.basename(baseFile)}.corrupt-`;
    const keepName = keepPath ? path.basename(keepPath) : undefined;
    let names: string[];
    try {
        names = readdirSync(dir);
    } catch {
        return { removed: 0, locked: 0 };
    }
    const stampOf = (name: string): number => {
        const n = Number(name.slice(prefix.length));
        return Number.isFinite(n) ? n : 0;
    };
    const others = names.filter((n) => n.startsWith(prefix) && n !== keepName).sort((a, b) => stampOf(b) - stampOf(a));
    let removed = 0;
    let locked = 0;
    for (const name of others.slice(Math.max(0, CORRUPT_SIBLING_CAP - 1))) {
        try {
            unlinkSync(path.join(dir, name));
            removed++;
        } catch {
            locked++;
        }
    }
    return { removed, locked };
}

/** #5779: true when a decode failure is resource exhaustion — V8 reports both
 *  allocation families ("Array buffer allocation failed", "JavaScript heap out
 *  of memory") as RangeError. Such a file must NOT be quarantined: the bytes
 *  are fine, the process just could not afford them this round. The
 *  "Maximum call stack size exceeded" RangeError is structural pathology
 *  (genuinely pathological payload depth) and stays on the corruption side. */
export function isAllocationFailureError(error: unknown): boolean {
    return error instanceof RangeError && /allocation failed|heap out of memory/i.test(error.message);
}

function errText(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/** Session persistence policy over the kernel StateStore mechanism. The
 *  public API predates the extraction and is kept stable for session.ts /
 *  server.ts / export.ts. */
// #5408: a cold-loaded view older than this on a session that has compressed
// is treated as stale (its fold state predates unseen turns). Observability
// only — the warn never changes what is served.
const STALE_COLD_LOAD_WARN_MIN = 30;
// #5408: how often the frozen-skip ERROR may repeat per session.
const FROZEN_SKIP_NOTICE_COOLDOWN_MS = 10 * 60_000;

/** #5599 `bili storage migrate`: per-session outcome of the bulk legacy→unified import. */
interface LegacyMigrateSessionResult {
    id: string;
    /** Representative state file (relative to the sessions dir) for this id. */
    file: string;
    status: "imported" | "indexed" | "drifted" | "failed" | "planned";
    reason?: string;
    /** Same-id route files that were NOT used as representative (left untouched). */
    alternates?: number;
    decodedBytes?: number;
}

export interface LegacyMigrateReport {
    scannedFiles: number;
    results: LegacyMigrateSessionResult[];
    counts: { imported: number; indexed: number; drifted: number; failed: number; planned: number };
}

export class SessionStore {
    /** #5188: args of the SYNCHRONOUS first-open path only. When that path ran
     *  and failed, the save path retries maybeOpen on a cooldown; intentional
     *  opt-outs (persistence off, encryption active) and the mysql async attach
     *  never record args, so they keep their documented one-shot posture. */
    private readonly syncSidecarOpen: { legacyLoad: (rec: unknown) => LegacySessionLike | null } | null = null;
    private sidecarReopenNextAttemptAt = 0;
    private sidecarReadCheckNextAttemptAt = 0;

    readonly enabled: boolean;
    private readonly sessionsDir: string;
    private readonly store: StateStore<PersistedSession>;
    private readonly log: Logger;
    private readonly staleWarnAt = new Map<string, number>();

    /** #3049/#3406: ownership token for the stale-guard fast path. Set INSIDE
     *  the guardedBuild closure after the sidecar ingest of the record we are
     *  about to write (or the disk record we adopted): {counters of that
     *  commit, build time, and — once the write has LANDED — the envelope's
     *  post-write stat ("written")}. The next guard compares this token
     *  against the unified row + the envelope file's size/mtime to prove
     *  nobody else committed since — skipping the full-file read+parse that
     *  costs ~320ms/turn on >40MiB sessions. An unstamped token (no "written")
     *  is unproven and never takes the fast path. Cleared on the direct-write
     *  paths (restore/rekey) that bypass guardedBuild.
     *
     *  #5805: under index-only persistence this process never writes the
     *  envelope at all, so "written" can never be stamped — the file proof is
     *  replaced by "writerOffFile", the envelope's stat AT OUR LAST BUILD: an
     *  unchanged file proves no foreign writer landed since, and the unified
     *  rows already prove no sibling committed. */
    private readonly ownCommit = new Map<string, {
        requests: number;
        nextBlockId: number;
        builtAtMs: number;
        written?: { size: number; mtimeMs: number };
        writerOffFile?: string;
        meta?: { protocol?: string; upstreamOrigin?: string };
    }>();

    /** #3923: cross-instance contention observability hook — fired on EVERY
     *  state commit (fresh build AND adopted disk record, both storage modes,
     *  see noteOwnCommit). The standalone server wires it to the served-marker
     *  writer via setGlobalSessionCommitListener; other hosts leave it unset
     *  (undefined = no-op). A throwing listener must not break the save chain. */
    private sessionCommitListener?: (sessionId: string) => void;

    setSessionCommitListener(fn?: (sessionId: string) => void): void {
        this.sessionCommitListener = fn;
    }

    /** #3049 test seam: how many times the stale guard took the FULL
     *  envelope read (the expensive path). The fast path collapses this to
     *  one read per external writer, not one read per save. */
    private staleGuardFullReads = 0;

    __staleGuardFullReadsForTests(): number {
        return this.staleGuardFullReads;
    }

    /** #3652 test seam: whether the ownership token for id carries a LANDED
     *  write stamp yet. The stamp is applied asynchronously in .then() after
     *  the awaited write resolves — i.e. AFTER the envelope has already landed
     *  on disk — so "file present" does not imply "stamp applied". A test that
     *  writes a foreign envelope must wait for THIS (not just file presence) or
     *  it lands inside the documented residual gap (#3406, src/persist.ts
     *  ownershipFastPath) and the stamp adopts the foreign bytes as ours. */
    __ownWriteStampedForTests(id: string): boolean {
        return this.ownCommit.get(id)?.written !== undefined;
    }
    private readonly codec?: StateStoreCodec;
    private readonly readCodec: StateStoreCodec;
    private boundedReads = false;
    private diskFiles: string[] = [];
    /** #3931 step 3: loadEnvelope lazily seeds the disk index on first use
     *  (network backends make the envelope the sync read path — bare-id
     *  loads must find namespaced files without a bootBounded walk). */
    private diskFilesSeeded = false;
    private readonly legacyAliases = new Map<string, { file: string; id: string; savedAt: number }>();
    private readonly sourceFiles = new Map<string, string>();
    /** #3199: post-boot background alias scan (unified modes only) — null in
     *  legacy mode and until bootBounded defers work. */
    private remainderScan: Promise<void> | null = null;
    /** #2674: monotonic per-process counter for unique content-store temp
     *  names (pid + seq makes collisions across processes/rapid saves
     *  unreachable). */
    private tmpSeq = 0;
    /** #5865-P2: envelope files that OOM'd on decode (healthy bytes, unreadable
     *  this round) — the next save for that id snapshots them first instead of
     *  silently overwriting (see withPreoomSnapshot). */
    private readonly preoomPending = new Set<string>();
    // #3931 step 3: assigned asynchronously for network backends (mysql) —
    // see the constructor and ready().
    private shadow?: UnifiedShadow;
    private readonly originalsBasis = new WeakMap<Session, { refs: Map<string, string>; hashes: Set<string> }>();
    /** Only alive while one synchronous record build hydrates both lazy fields. */
    private residentFieldsForBuild?: {
        id: string;
        fields: { metadata?: Record<string, unknown>; blockContents?: Record<string, BlockContent> } | null;
    };
    /** #2960 ②: sessions whose fork_base checkpoint has been cut (or was
     *  found already present) — memoized so steady-state writes of receipt
     *  sessions do not re-query the checkpoints table every flush. */
    private readonly forkBaseCut = new Set<string>();
    private readonly storageMode: StorageMode;
    /** Phase 3 (#2960): true only when the JSON envelope is actually skipped —
     *  requires an explicit off request AND effective-full mode.
     *  writerOffActive() additionally needs a LIVE sidecar, so if the sidecar
     *  never comes up at all (e.g. a proven-corrupt index alarms and boots
     *  without it, or an engine-less environment refuses) envelope writes
     *  stay ON for the whole life of this process (fail-safe: never a window
     *  with no persistent copy at all). */
    private readonly jsonWriterOff: boolean;
    /** #3931 step 3: resolves when the async backend (mysql) opened (or
     *  failed to — the sidecar just stays undefined). Resolved immediately
     *  for sqlite/legacy boots. */
    private readonly mysqlReady: Promise<void> = Promise.resolve();
    /** #4942: true when a network backend (mysql) was selected for
     *  unified-full mode — the sidecar attaches asynchronously, so before
     *  ready() resolves this.shadow is still undefined while the DB already
     *  carries rows. */
    private readonly networkFullExpected: boolean = false;
    /** Await the storage backend before first use (mysql pool + DDL). #5046
     *  owner policy 2026-10-30 (no degradation in any case): a backend that
     *  cannot come up REJECTS — boot awaits this before listen(); async
     *  request paths see it on first use. */
    ready(): Promise<void> {
        return this.mysqlReady;
    }
    /** #3133: writerOff pending builds, keyed by session id. markDirty fires
     *  several times per request and the writerOff branch used to build
     *  synchronously on EVERY call; a microtask-batched run per turn keeps
     *  the immediate-ish semantics while coalescing same-tick calls. */
    private readonly writerOffPending = new Map<string, () => void>();
    /** #6780 P0: armed proof that a pre-forward durability ingest (#6326,
     *  ingestRowsNow) already made THIS session's current state durable in
     *  this tick. The writer-off coalesced build (armed by prepare's
     *  markDirty microseconds later) checks it at run time and, when the
     *  state is still byte-identical, skips its duplicate full rebuild +
     *  full delta-ingest — a no-op that still pays the three-table full
     *  reads, the whole-record serialization and a second commit round-trip
     *  (~1.3s of #6780's pre-forward cost on a 23k-message session). Any
     *  mismatch falls through to the full build; the arm is a hint, never a
     *  commitment. */
    private readonly durabilityArms = new Map<string, { epoch: number; messagesRef: CoreMessage[] | undefined; metadata: Record<string, unknown>; metadataFp: string }>();
    /** #5408: per-session cooldown for the frozen-skip ERROR log (epoch ms of
     *  the last notice) — a live session saves every turn, so without it the
     *  line would spam; one notice per cooldown still makes the freeze loud. */
    private readonly frozenNoticeAt = new Map<string, number>();
    /** #3406: host-owned debounced envelope saves (id → armed timer / latest builder).
     *  The debounce lives HERE instead of inside the kernel store so each landed
     *  write goes through the stamped path (store.writeNow + stampOwnWrite): a
     *  kernel-internal debounce cannot observe its own landing, which left every
     *  per-turn debounced save unstamped and killed the ownership fast path. */
    private readonly saveTimers = new Map<string, ReturnType<typeof setTimeout>>();
    /** #5506: the armed builder plus a slot capturing the record it BUILT —
     *  settle handlers need the built bytes to prove what landed (the builder
     *  runs inside the kernel write chain; only this slot observes its output). */
    private readonly saveBuilders = new Map<string, { build: () => PersistedSession; rec: PersistedSession | null }>();
    /** #5155/#4788 D2: afterNextFlush waiters — drained with a success verdict
     *  (true = a landing proof exists, false = no proof / failed settle) when
     *  the armed save settles. Callers may decline unsafe follow-up work (the
     *  #4788 between-turns spill) on false. */
    private readonly flushWaiters = new Map<string, Array<(ok: boolean) => void>>();
    /** #4788 D2: verdict of the LAST settled write per id — read at drain time
     *  to hand waiters the landing-proof flag. Absent entry = no proof yet, so
     *  consumers fail closed (treat the session as unsaved). */
    private readonly lastSaveLanded = new Map<string, boolean>();
    /** #4788 D2: ids with a save still running on the kernel write chain
     *  (armed from enqueue until settle). afterNextFlush must treat these as
     *  pending — otherwise a waiter armed AFTER the debounce arm was consumed
     *  would see "nothing queued" even though its proof is mid-write. */
    private readonly saveWritesInFlight = new Set<string>();
    /** #4788 D2/D1-A: revisionEpoch covered by a durable DISK copy per id —
     *  stamped only by (a) successful save settles and (b) cold loads (a load
     *  IS a disk proof; a fresh stamp also retires any stamp belonging to a
     *  previous object generation of the same id). The between-turns spill
     *  gate demands EQUALITY with the live revisionEpoch: then every markDirty
     *  since the last disk proof has itself landed, so dropping resident fields
     *  behind disk-narrow-read loaders loses nothing; any newer mutation keeps
     *  the gate closed until its own save lands. Absent entry = this process
     *  has no disk proof for the id yet → treated as unsaved (conservative). */
     private readonly durableRevision = new Map<string, number>();
    /** #5506: fingerprint of the METADATA BYTES last proven on disk per id (the
     *  persisted shape — live metadata plus biliVersion/storageMode stamps).
     *  dropResidentMetadata folds only when the live view matches: the lazy
     *  proxy re-materializes from disk alone, so an unsaved direct mutation
     *  (no markDirty → no revision bump → the durableRevision equality gate
     *  cannot see it) would be orphaned by an ungated fold. Recorded only on
     *  confirmed commits — a fenced/aborted async write must not prove bytes
     *  that never landed. Absent entry = nothing locally proven yet → the fold
     *  stays closed (conservative, same failure direction as durableRevision). */
    private readonly committedMetaFp = new Map<string, string>();
    /** #4788 D1-A: hard-cap warn timestamp per id (60 s throttle). */
    private readonly capWarnAt = new Map<string, number>();
    private readonly debounceMs: number;

    constructor(opts?: { dir?: string; debounceMs?: number; enabled?: boolean; log?: Logger; shadow?: UnifiedShadow }) {
        const debounceMs = opts?.debounceMs ?? defaultDebounce();
        this.enabled = (opts?.enabled ?? true) && debounceMs >= 0;
        this.debounceMs = Math.max(0, debounceMs);
        this.sessionsDir = opts?.dir ?? defaultDir();
        const baseLog = opts?.log ?? defaultLogger;
        this.log = baseLog;
        // #708/#1080: env-only storage policy (a key file next to the data
        // sits on the same untrusted filesystem). Compression is OPT-IN
        // (owner decision, #1080): BILI_PERSIST_ZSTD=1/true enables it, the
        // default stays plain JSON. Invalid key values throw here — fail
        // fast at startup instead of running silently unencrypted.
        const keyEnv = process.env.BILI_ENCRYPTION_KEY;
        let key: Buffer | null = null;
        if (keyEnv) key = parseEncryptionKey(keyEnv);
        this.codec = createStorageCodec({ key, compress: persistZstdEnabled() });
        // Read historical compression without changing the opt-in write policy.
        this.readCodec = this.codec ?? createStorageCodec({ compress: true })!;
        if (key) {
            baseLog("info", "[persist] session-file encryption enabled (AES-256-GCM)");
        } else if (this.codec) {
            baseLog("info", "[persist] session-file compression enabled (zstd, BILIZSTD1)");
        }
        const epermAlert = new PersistEpermAlert({
            dir: this.sessionsDir,
            threshold: epermAlertThreshold(),
            repeatMs: epermAlertRepeatMs(),
        });
        // #2671 Phase 1 dry-run / Phase 1.5 full: with the unified-storage knob
        // set (env BILI_STORAGE_UNIFIED or file storage.unified), every
        // committed record is double-ingested into <dir>/index.db and
        // digest-reconciled against the legacy load view; with full, reads
        // additionally go unified-first with organic import and legacy
        // fallback (drop-in replacement; rollback = unset the knob).
        // Encryption is a hard opt-out: index.db holds the ingest payload in
        // cleartext, so the sidecar refuses to open while BILI_ENCRYPTION_KEY
        // is active and the store stays legacy-only.
        const storageMode = resolveStorageModeSafe();
        const unifiedBlockedByEncryption = storageMode !== "legacy" && key !== null;
        if (unifiedBlockedByEncryption) {
            baseLog("warn", "[storage] unified sidecar DISABLED: BILI_ENCRYPTION_KEY is active and index.db would hold cleartext ingest payloads — staying legacy-only");
        }
        this.storageMode = storageMode;
        // #3135 ②/#3818: persistence turned off (BILI_PERSIST=0 / enabled:false)
        // is an intentional opt-out — the runtime banner must say so instead of
        // fabricating a "no SQLite engine" degrade for a sidecar that was never
        // supposed to open.
        recordRequestedMode(storageMode, unifiedBlockedByEncryption, !this.enabled);
        // Phase 3 (#2960) + pure-sqlite default: the JSON envelope writer is
        // OFF by default for pure-sqlite selections (storage.unified absent or
        // "sqlite") — the SQLite index is the only persistent copy. Explicit
        // "full" keeps the historical dual-write default. Ignored (warned
        // once, and only when explicitly REQUESTED) under shadow/legacy/
        // encryption — there the JSON file is the sole source of truth.
        const jsonWriterOffChoice = resolveJsonWriterChoice(process.env, fileStorageJsonWriter());
        // The backend check honors a seam-injected sidecar (#4942 test seam):
        // an async (network) shadow keeps the envelope as its sync read path
        // even when the env spells sqlite — writerOff stays sqlite-only.
        const writerBackendIsSqlite = opts?.shadow !== undefined ? !opts.shadow.isAsyncBackend : resolveBackendName(process.env, fileStorageBackend()) === "sqlite";
        this.jsonWriterOff = knobEffectiveJsonWriterOff(process.env, fileStorageJsonWriter(), fileStorageUnified()) && storageMode === "full" && !unifiedBlockedByEncryption && writerBackendIsSqlite;
        if (this.jsonWriterOff && jsonWriterOffChoice === "unset") {
            baseLog("info", "[storage] json envelope writer off (pure-sqlite default — index.db is the only persistent copy; restore dual-write with storage.jsonWriter=on)");
        }
        if (knobJsonWriterOffRequested(process.env, fileStorageJsonWriter()) && !this.jsonWriterOff) {
            baseLog("warn", "[storage] storage.jsonWriter=off ignored — requires the unified full/sqlite posture on the sqlite backend (shadow/legacy keep the JSON envelope as sole source of truth; network backends keep it as the sync read path)");
        }
        const legacyLoad = recordToLegacyView;
        // #3931 step 3: network backends (mysql) can only open asynchronously
        // (pool + DDL), so the sidecar attaches when it resolves — until then
        // this.shadow stays undefined and every surface keeps its documented
        // no-sidecar posture (envelope reads/writes, banner, replicas off).
        // `ready()` gates the async consumers (saves, boot, admin).
        const backendName = resolveBackendName(process.env, fileStorageBackend());
        if (opts?.shadow !== undefined) {
            // #4942 test seam: a pre-built sidecar skips the env-driven open.
            this.shadow = opts.shadow;
            this.networkFullExpected = !!(opts.shadow.readsUnified && opts.shadow.isAsyncBackend);
        } else if (this.enabled && !unifiedBlockedByEncryption && backendName === "mysql") {
            this.mysqlReady = UnifiedShadow.openAsync(
                this.sessionsDir,
                process.env,
                legacyLoad,
                fileStorageUnified(),
                fileStorageWalJournalSizeLimit(),
                fileStorageBackend(),
                fileStorageMysqlDsn(),
                fileStorageJsonWriter(),
            ).then((sh) => {
                this.shadow = sh ?? undefined;
            });
            // #5046 chain (2026-10-30): openAsync now REJECTS on backend failure
            // (no degradation in any case). Boot awaits ready() and exits
            // deterministically; the .catch here keeps every OTHER construct-
            // then-later-await path from dying via unhandled rejection instead
            // of the caller seeing the rejection on await.
            this.mysqlReady.catch(() => {});
            this.shadow = undefined;
            this.networkFullExpected = storageMode === "full";
        } else {
            if (this.enabled && !unifiedBlockedByEncryption) {
                // #5188: remember the open args when this sync attempt actually
                // runs, so a failure here can be retried. Deliberately NO
                // cooldown stamp at construction: the first RETRY must be
                // immediately eligible on first need. A transient load spike
                // (EMFILE/BUSY under CI-shard load) clears in milliseconds, and
                // #5140's cold-restore read arrives before any save would have
                // triggered a paced retry — stamping here kept that read failing
                // closed for a full cooldown window.
                this.syncSidecarOpen = { legacyLoad };
                this.shadow = UnifiedShadow.maybeOpen(this.sessionsDir, process.env, legacyLoad, fileStorageUnified(), fileStorageWalJournalSizeLimit(), fileStorageBackend(), fileStorageJsonWriter()) ?? undefined;
            } else {
                this.shadow = undefined;
            }
        }
        this.store = new StateStore<PersistedSession>({
            dir: this.sessionsDir,
            version: PERSIST_VERSION,
            debounceMs: this.debounceMs,
            enabled: this.enabled,
            codec: this.codec,
            log: (level, msg) => {
                epermAlert.observe(level, msg);
                baseLog(level, msg);
            },
            relPath: (id, payload) =>
                relPathFor(id, payload.meta?.protocol ?? payload.protocol, payload.meta?.upstreamOrigin ?? payload.upstreamOrigin),
            // Adopt the pre-envelope flat format this store itself wrote
            // before the kernel extraction (and every v1/v2 file before it).
            legacy: (parsed) => (isValidRecord(parsed) ? { id: parsed.id, payload: parsed, version: parsed.version, savedAt: parsed.savedAt } : null),
            validate: (envelope) => isValidRecord(envelope.payload),
            // #2298: CCR content-store envelopes (#1097) co-reside in the SAME
            // namespace by design (<proto>/<host>_<hash>.content-store.json) but
            // are not session records — declaring them foreign keeps the boot
            // scan from parsing each one and warning "skipping invalid record"
            // per file (hundreds of warns per start at multi-relay scale). Same
            // suffix predicate the GC (#1180) and web walkers already use.
            foreignFile: (file) => path.basename(file).endsWith(".content-store.json"),
        });
    }

    /** #1097: load the session's kernel content-store envelope (namespaced
     *  path first, then the _unknown/ fallback — same probe order as
     *  loadEnvelope). Bounded server startup refuses corrupt originals;
     *  legacy direct callers retain their warned fresh-store fallback. */
    loadContentStore(session: Session): MessageContentStore | null {
        if (this.writerOffActive() || this.envelopeFrozen(session.id)) {
            const originals = this.shadow?.getCcr(session.id, true);
            if (originals != null) return originals;
        }
        return this.readContentStoreRels(session.id, [
            contentStoreRelPathFor(session.id, session.meta.protocol, session.meta.upstreamOrigin),
            contentStoreRelPathFor(session.id),
        ]);
    }

    /** Id+meta variant for replica freeze/restore (#2671 review 6): the
     *  checkpoint path has no live Session object, only the frozen record's
     *  meta — same rel-path candidates, same parse-and-degrade semantics. */
    private contentStoreById(id: string, meta?: { protocol?: string; upstreamOrigin?: string } | null): MessageContentStore | null {
        if (this.writerOffActive() || this.envelopeFrozen(id)) {
            const originals = this.shadow?.getCcr(id, true);
            if (originals != null) return originals;
        }
        return this.readContentStoreRels(id, [
            contentStoreRelPathFor(id, meta?.protocol, meta?.upstreamOrigin),
            contentStoreRelPathFor(id),
        ]);
    }

    /** #4788 phase 2: candidate on-disk locations of id's content-store
     *  envelope, in probe order — the winning source's canonical sidecar
     *  (#3399/#3765: first, because adoption rewrites meta.upstreamOrigin to
     *  the requesting route during loadSync, so rels[0] targets that route's
     *  sidecar and a degraded current-route twin with a valid-but-incomplete
     *  CCR would otherwise shadow the winning ledger's originals → DIGEST
     *  DRIFT; a .fb.json fallback source keeps its <base>.content-store.json
     *  name), then the rel-path candidates, then every .json file on disk
     *  whose name matches the id. BOTH consumers must go through this —
     *  readContentStoreRels (parse) and contentStoreLanded (existence proof)
     *  — so the drop gate can never go positive on a path the reader would
     *  not consult. */
    private candidateContentStorePaths(id: string, rels: string[]): string[] {
        const source = this.sourceFiles.get(id);
        const sourceCcr = source
            ? (source.endsWith(".fb.json")
                ? `${source.slice(0, -".fb.json".length)}.content-store.json`
                : `${source.slice(0, -".json".length)}.content-store.json`)
            : null;
        return [...new Set([
            ...(sourceCcr ? [sourceCcr] : []),
            ...rels.map(rel => path.join(this.sessionsDir, rel)),
            ...this.diskFiles.filter(file => fileNameMatchesId(path.basename(file), id))
                .map(file => file.replace(/\.json$/, ".content-store.json"))])];
    }

    private readContentStoreRels(id: string, rels: string[]): MessageContentStore | null {
        if (!this.enabled) return null;
        for (const file of this.candidateContentStorePaths(id, rels)) {
            let buf: Buffer;
            try {
                buf = readFileSync(file);
            } catch (err) {
                if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
                if (!this.boundedReads) {
                    this.log("warn", `[persist] content store for ${id} unreadable, starting fresh: ${String(err)}`);
                    return null;
                }
                throw new Error(`Content store for ${id} cannot be read; refusing to replace its originals`, { cause: err });
            }
            try {
                const text = this.readCodec.decode(buf);
                const parsed = JSON.parse(text) as MessageContentStore;
                if (parsed && typeof parsed === "object" && parsed.version === 1
                    && parsed.byHash && typeof parsed.byHash === "object"
                    && parsed.byRef && typeof parsed.byRef === "object") {
                    return parsed;
                }
                throw new Error(`Content store for ${id} is malformed; refusing to replace its originals`);
            } catch (err) {
                if (!this.boundedReads) {
                    this.log("warn", `[persist] content store for ${id} unreadable, starting fresh: ${String(err)}`);
                    return null;
                }
                throw new Error(`Content store for ${id} unreadable; refusing to replace its originals`, { cause: err });
            }
        }
        return null;
    }

    /** Writes a content-store envelope by id+meta with the same atomic
     *  tmp+rename discipline as saveContentStore — used by restoreReplica,
     *  which has no live Session to mark dirty (#2671 review 6). */
    private writeContentStoreSidecar(id: string, meta: { protocol?: string; upstreamOrigin?: string } | undefined, store: MessageContentStore): void {
        const rel = contentStoreRelPathFor(id, meta?.protocol, meta?.upstreamOrigin);
        const abs = path.join(this.sessionsDir, rel);
        const tmp = path.join(path.dirname(abs), `.tmp-${path.basename(abs, ".json")}-${process.pid}-${this.tmpSeq++}`);
        try {
            mkdirSync(path.dirname(abs), { recursive: true });
            const text = JSON.stringify(store);
            durableWriteFile(tmp, this.codec ? this.codec.encode(text) : text);
            renameSync(tmp, abs);
        } catch (err) {
            try { rmSync(tmp, { force: true }); } catch { /* best-effort */ }
            this.log("warn", `[persist] content-store restore write failed for ${id}: ${err instanceof Error ? err.message : String(err)}`);
        }
    }

    /** #1097: persist the content-store envelope when dirty; an emptied store
     *  (rebase reset) deletes the file. Payload-first: runs BEFORE the session
     *  state write so a crash mid-save leaves at worst a retrieve miss, never
     *  a placeholder whose original is gone.
     *
     *  Atomic (#2674): the envelope goes to a unique .tmp-* sibling in the SAME
     *  directory (same volume ⇒ rename is atomic) and is renamed onto the
     *  destination — mirroring the kernel StateStore.writeInner discipline. A
     *  crash mid-write orphans the temp (swept at next boot, #2674) instead of
     *  truncating the live envelope, which loadContentStore would treat as
     *  "malformed, starting fresh" and silently drop every stored original. On
     *  any failure the temp is unlinked and contentStoreDirty re-set so the next
     *  save retries; the previous envelope stays byte-identical. */
    private saveContentStore(session: Session): boolean {
        if (!this.enabled || !session.contentStoreDirty) return true;
        if (this.writerOffActive() || this.envelopeFrozen(session.id)) {
            session.contentStore ??= { version: 1, byHash: {}, byRef: {} };
            return true;
        }
        const rel = contentStoreRelPathFor(session.id, session.meta.protocol, session.meta.upstreamOrigin);
        const abs = path.join(this.sessionsDir, rel);
        const tmp = path.join(path.dirname(abs), `.tmp-${path.basename(abs, ".json")}-${process.pid}-${this.tmpSeq++}`);
        try {
            if (!session.contentStore || Object.keys(session.contentStore.byRef).length === 0) {
                rmSync(abs, { force: true });
                session.contentStoreDirty = false;
                return true;
            }
            if (this.writerOffActive()) {
                // #2960 Phase 3 extension: the off switch covers the CCR
                // content-store sidecar as well — in effective-full mode
                // the unified ccr mirror (ingested by this same save's
                // builder, which runs right after this gate returns) is the
                // durable copy, and contentStoreOf() reads it first, so the
                // file is never consulted. contentStoreDirty is cleared for
                // the same reason: this save drops the resident store right
                // after the ingest (dropResidentContentStore), and a stale
                // dirty=true with contentStore=null would make a later
                // writer-resume save hit the emptied-store branch and
                // DELETE the sidecar file while the table may be dead.
                // Convergence after a writer-resume comes from the kernel
                // re-adopting its in-memory store on the next turn.
                session.contentStoreDirty = false;
                return true;
            }
            mkdirSync(path.dirname(abs), { recursive: true });
            const text = JSON.stringify(session.contentStore);
            durableWriteFile(tmp, this.codec ? this.codec.encode(text) : text, 0o600);
            renameSync(tmp, abs);
            session.contentStoreDirty = false;
            return true;
        } catch (err) {
            try { rmSync(tmp, { force: true }); } catch { /* best-effort: a stuck temp is swept at next boot */ }
            session.contentStoreDirty = true;
            this.log("warn", `[persist] content-store write failed for ${session.id}: ${err instanceof Error ? err.message : String(err)}`);
            return false;
        }
    }

    /** Bulk-load every persisted session from disk into a map keyed by the
     *  REAL session id (read from the file body, not the filename). Called once
     *  at startup before the server accepts traffic. Corrupt individual files
     *  are skipped (logged) — one bad file never blocks boot. */
    async loadAll(): Promise<Map<string, Session>> {
        const out = new Map<string, Session>();
        if (!this.enabled) return out;
        let clamped = 0;
        for (const [id, envelope] of await this.store.loadAll()) {
            // #2671 full mode: prefer the unified view (importing from the
            // envelope we already parsed); the file stays the enumeration
            // base and the fallback when the index has nothing better.
            const session = this.buildForLoadAll(id, envelope.payload);
            if (hasNegativePersistedTokens(envelope.payload)) {
                // #408 one-time migration: the in-memory value is already
                // clamped by buildSession — rewrite the stale file so the
                // negative value is gone from disk.
                const warmProof = session.revisionEpoch; // #4788 D2
                const warmRec: { v: PersistedSession | null } = { v: null };
                await this.withPreoomSnapshot(id, session.meta, () => this.store.writeNow(id, () => { const r = this.buildRecordForSave(session); warmRec.v = r; return r; }));
                if (warmRec.v) this.noteMetaFp(id, warmRec.v.metadata ?? {}); // #5506: clamp rewrite landed
                this.noteDurable(id, warmProof); // clamp rewrite landed
                clamped++;
                // #3049: the clamp rewrite writes a DIFFERENT payload than any
                // ingested record (clamped stats) without a sidecar ingest —
                // drop any stale token; boot-time loads have none, but keep
                // this correct for future callers.
                this.ownCommit.delete(id);
            }
            out.set(id, session);
        }
        // #2960 R2.1 boot union (full mode): rows whose legacy file is gone
        // (deleted, or written by a Phase 3 future that stops writing JSON)
        // remain enumerable — the index is self-sufficient. Shadow stays
        // file-walk: there JSON is the truth base. #4942: on network backends
        // the sidecar attaches asynchronously and the sync facade misses by
        // design — enumerate through the async twins instead.
        if (this.shadow?.readsUnified || this.networkFullExpected) {
            if (this.networkFullExpected) await this.ready();
            for (const id of await this.unionIds()) {
                if (out.has(id)) continue;
                const session = await this.loadAsync(id);
                if (session) out.set(id, session);
            }
        }
        if (clamped > 0) {
            loggerLog("info", `[persist] one-time migration (#408): clamped negative lastInputTokens/contextTokens in ${clamped} session(s) to 0`);
        }
        return out;
    }

    /** Single-pass boot (#401): ONE loadAll walk+parse, then the #286
     *  identity migration over the SAME parsed map (no extra directory
     *  walk), then hydration into Sessions. initSessions calls this instead
     *  of migrateLegacyIds()+loadAll(), which walked and parsed the whole
     *  tree twice per start. */
    async boot(limits?: { maxSessions: number; maxBytes: number }): Promise<Map<string, Session>> {
        if (!this.enabled) return new Map();
        await this.sweepStaleTemps();
        if (limits) return this.bootBounded(limits);
        const loaded = await this.store.loadAll();
        await this.applyLegacyMigration(loaded);
        const out = new Map<string, Session>();
        for (const [id, envelope] of loaded) {
            out.set(id, this.buildForLoadAll(id, envelope.payload));
        }
        // #2960 R2.1 boot union (full mode) — mirrors loadAll: index rows
        // without a legacy file stay enumerable (the index is
        // self-sufficient). bootBounded (limits path) intentionally stays
        // file-based: bounded boot is the cold-start triage path for huge
        // legacy trees. #4942: network backends enumerate through the async
        // twins (the sync facade misses by design there).
        if (this.shadow?.readsUnified || this.networkFullExpected) {
            if (this.networkFullExpected) await this.ready();
            for (const id of await this.unionIds()) {
                if (out.has(id)) continue;
                const session = await this.loadAsync(id);
                if (session) out.set(id, session);
            }
        }
        return out;
    }

    /** Keep only file metadata while indexing. Legacy aliases are adopted on
     *  resume without deleting their historical state or original companions. */
    /** True when a state file for `id` exists on disk (hot or cold root,
     *  canonical or flat name) — the same path shapes loadEnvelope probes. */
    private stateFileOnDisk(id: string): boolean {
        for (const root of [this.sessionsDir, `${this.sessionsDir}-cold`]) {
            if (existsSync(path.join(root, relPathFor(id)))) return true;
            if (existsSync(path.join(root, flatFileNameFor(id)))) return true;
        }
        return false;
    }

    /** #4942: enumeration for the boot/loadAll unions. sqlite keeps the sync
     *  listSessionIds(); network backends enumerate through sessionSummaries —
     *  one query carries both the ids and updatedAt, so a budget-bounded
     *  pre-warm can order newest-first (matching the savedAt-desc arbitration
     *  of the file path) instead of alphabetical row order. Both sources
     *  return the SAME row set (neither filters archived tombstones). */
    private async unionIds(): Promise<string[]> {
        const shadow = this.shadow;
        if (!shadow) return [];
        if (!shadow.isAsyncBackend) return shadow.listSessionIds();
        const rows = await shadow.sessionSummariesAsync();
        rows.sort((a, b) => b.updatedAt - a.updatedAt);
        return rows.map((r) => r.sessionId);
    }

    private async bootBounded(limits: { maxSessions: number; maxBytes: number }): Promise<Map<string, Session>> {
        if (!Number.isFinite(limits.maxSessions) || limits.maxSessions < 0 || !Number.isFinite(limits.maxBytes) || limits.maxBytes < 0) {
            throw new Error("Invalid session boot limits");
        }
        this.boundedReads = true;
        mkdirSync(this.sessionsDir, { recursive: true });
        this.diskFiles = [];
        this.diskFilesSeeded = true;
        this.legacyAliases.clear();
        const warm: Array<{ file: string; id: string; meta: PersistedSession["meta"]; savedAt: number; bytes: number }> = [];
        const canonical = new Set<string>();
        const filesByRoot = new Map<string, string[]>();
        for (const root of [this.sessionsDir, `${this.sessionsDir}-cold`]) {
            const files = existsSync(root) ? await walkJsonFiles(root) : [];
            const rootFiles: string[] = [];
            filesByRoot.set(root, rootFiles);
            for (const file of files) {
                if (path.basename(file).endsWith(".content-store.json")) continue;
                this.diskFiles.push(file);
                rootFiles.push(file);
            }
        }
        // #3199: unified mode (shadow or full) — the listener must not wait
        // for the whole corpus to parse. Two stages: (1) parse a bounded
        // WINDOW of the newest files (mtime desc, stopped once the window
        // holds a full budget's worth of candidates), (2) arbitrate the final
        // warm set by savedAt desc with the original while-pop trim (#404 —
        // mtime only orders the parse window, never the survivor choice).
        // Seed label aliases from the index rows first (no decode); the rest
        // of the bookkeeping finishes in the background. Gate is
        // replicasAvailable() — a live non-degraded sidecar EXISTS (shadow OR
        // full) — NOT readsUnified, which is the full-mode-only "rows are
        // authoritative" predicate.
        if (this.replicasAvailable()) {
            this.seedIndexedAliases(canonical);
            const hot = (filesByRoot.get(this.sessionsDir) ?? [])
                .map((file) => {
                    try {
                        const st = statSync(file);
                        return { file, mtimeMs: st.mtimeMs, size: st.size };
                    } catch {
                        return null; // raced deletion between walk and stat
                    }
                })
                .filter((c): c is { file: string; mtimeMs: number; size: number } => c !== null)
                .sort((a, b) => b.mtimeMs - a.mtimeMs);
            const parsedFiles = new Set<string>();
            const parsedCands: Array<{ file: string; id: string; meta: PersistedSession["meta"]; savedAt: number; bytes: number }> = [];
            let windowBytes = 0;
            const decodeCap = limits.maxSessions === 0
                ? 0
                : Math.min(BOOT_WINDOW_MAX_DECODES, Math.max(BOOT_WINDOW_MIN_DECODES, limits.maxSessions * BOOT_WINDOW_DECODES_PER_SESSION));
            let decoded = 0;
            for (const cand of hot) {
                if (decoded >= decodeCap) break;
                if (parsedCands.length >= limits.maxSessions && windowBytes >= limits.maxBytes) break;
                // on-disk size lower-bounds decoded size (#2803) — cheap pre-filter
                if (cand.size > limits.maxBytes) continue;
                const parsed = await this.readRawFileWithBytes(cand.file);
                decoded++;
                parsedFiles.add(cand.file);
                if (!parsed) continue;
                const rec = this.parseBootPayload(parsed.value);
                if (!rec || !fileNameMatchesId(path.basename(cand.file), rec.payload.id, rec.meta.protocol, rec.meta.upstreamOrigin)) continue;
                const savedAt = rec.payload.savedAt ?? 0;
                if (rec.payload.id === rec.meta.label || rec.payload.id.startsWith("pfa-")) this.noteCanonical(rec.payload.id, canonical);
                else if (rec.meta.label) this.upsertLegacyAlias(rec.meta.label, { file: cand.file, id: rec.payload.id, savedAt }, canonical);
                const bytes = parsed.bytes;
                if (bytes > limits.maxBytes) continue;
                windowBytes += bytes;
                parsedCands.push({ file: cand.file, id: rec.payload.id, meta: rec.meta, savedAt, bytes });
            }
            parsedCands.sort((a, b) => b.savedAt - a.savedAt);
            while (parsedCands.length > limits.maxSessions || parsedCands.reduce((sum, item) => sum + item.bytes, 0) > limits.maxBytes) parsedCands.pop();
            warm.push(...parsedCands);
            this.remainderScan = this.scanRemainderInBackground(parsedFiles, canonical);
            void this.remainderScan;
        } else {
            // legacy mode: keep the synchronous full parse exactly as before —
            // there is no index to lean on, so nothing can be deferred.
            for (const root of [this.sessionsDir, `${this.sessionsDir}-cold`]) {
                for (const file of filesByRoot.get(root) ?? []) {
                    const parsed = await this.readRawFileWithBytes(file);
                    if (!parsed) continue;
                    const rec = this.parseBootPayload(parsed.value);
                    if (!rec || !fileNameMatchesId(path.basename(file), rec.payload.id, rec.meta.protocol, rec.meta.upstreamOrigin)) continue;
                    const savedAt = rec.payload.savedAt ?? 0;
                    if (rec.payload.id === rec.meta.label || rec.payload.id.startsWith("pfa-")) canonical.add(rec.payload.id);
                    else if (rec.meta.label) {
                        const previous = this.legacyAliases.get(rec.meta.label);
                        if (!previous || savedAt >= previous.savedAt) this.legacyAliases.set(rec.meta.label, { file, id: rec.payload.id, savedAt });
                    }
                    if (root !== this.sessionsDir) continue;
                    const bytes = parsed.bytes;
                    if (bytes > limits.maxBytes) continue;
                    warm.push({ file, id: rec.payload.id, meta: rec.meta, savedAt, bytes });
                    warm.sort((a, b) => b.savedAt - a.savedAt);
                    while (warm.length > limits.maxSessions || warm.reduce((sum, item) => sum + item.bytes, 0) > limits.maxBytes) warm.pop();
                }
            }
        }
        for (const id of canonical) this.legacyAliases.delete(id);
        const out = new Map<string, Session>();
        for (const item of warm) {
            const alias = item.meta?.label && this.legacyAliases.get(item.meta.label);
            if (alias && alias.file !== item.file) continue;
            const id = alias ? item.meta!.label! : item.id;
            const session = this.loadSync(id, item.meta);
            if (session) out.set(id, session);
        }
        // #3135 ⑥/#3818: full mode's bounded boot warms only what the FILE
        // scan saw — but with the JSON writer off (full's Phase 3 posture)
        // pure-index sessions have no file at all. Union in PURE-INDEX ids
        // so a jsonWriter=off user's fresh sessions stay enumerable after a
        // restart; loadSync routes them to the index view directly.
        // An id with a state file on disk was ALREADY offered to the file
        // scan under the decoded-byte budget (#2803) — loading it again here
        // would bypass maxBytes and over-warm the heap (bounded-boot scale
        // test). File-backed ids stay lazy-loadable through loadSync either
        // way, so skipping them loses nothing.
        // The pure-index ids that do enter are measured by their SERIALIZED
        // record — the same proxy readRawFileWithBytes gives the file path
        // (#2803: the budget is a RAM proxy, not a disk one).
        // #4942: network backends pre-warm through the async twins under the
        // SAME budget (the sync facade misses by design there); newest-first
        // ordering comes from unionIds.
        if (this.shadow?.readsUnified || this.networkFullExpected) {
            if (this.networkFullExpected) await this.ready();
            let warmBytes = 0;
            for (const item of warm) warmBytes += item.bytes;
            for (const id of await this.unionIds()) {
                if (out.size >= limits.maxSessions) break;
                if (warmBytes >= limits.maxBytes) break;
                if (out.has(id)) continue;
                if (this.stateFileOnDisk(id)) continue;
                const session = await this.loadAsync(id);
                if (!session) continue;
                const bytes = this.estimateDecodedBytes(session);
                if (warmBytes + bytes > limits.maxBytes) continue;
                warmBytes += bytes;
                out.set(id, session);
            }
        }
        this.log("info", `[persist] indexed ${this.diskFiles.length} state files; warmed ${out.size} sessions within ${limits.maxBytes} decoded bytes; older states load on demand`);
        return out;
    }

    /** Shared envelope→(record, meta) extraction for the boot passes; null on
     *  any parse/validation failure (same gates as before the split). Meta is
     *  resolved to the flat fallbacks so callers never see undefined. */
    private parseBootPayload(raw: unknown): { payload: PersistedSession; meta: NonNullable<PersistedSession["meta"]> } | null {
        const payload = raw && typeof raw === "object" && "payload" in raw ? raw.payload : raw;
        if (!isValidRecord(payload)) return null;
        const meta = payload.meta ?? { protocol: payload.protocol, upstreamOrigin: payload.upstreamOrigin, label: payload.label };
        return { payload, meta };
    }

    /** Incremental canonical registration: adding an id to the canonical set
     *  voids any alias under the same name NOW instead of at end-of-scan —
     *  the incremental result equals the old final "delete all canonical
     *  labels from the alias map" pass. */
    private noteCanonical(id: string, canonical: Set<string>): void {
        canonical.add(id);
        this.legacyAliases.delete(id);
    }

    /** Alias upsert with the newest-savedAt-wins rule; refuses names that are
     *  (or became) canonical ids. Returns whether the map changed. */
    private upsertLegacyAlias(label: string, entry: { file: string; id: string; savedAt: number }, canonical: Set<string>): boolean {
        if (canonical.has(label)) return false;
        const previous = this.legacyAliases.get(label);
        if (previous && entry.savedAt < previous.savedAt) return false;
        this.legacyAliases.set(label, entry);
        return true;
    }

    /** #3199: pre-seed label aliases from the unified index rows so label-based
     *  resume of recorded sessions works WITHOUT parsing their files during
     *  boot. Unrecorded files get their aliases from the background scan. */
    private seedIndexedAliases(canonical: Set<string>): void {
        const shadow = this.shadow;
        if (!shadow) return;
        let rows;
        try {
            rows = shadow.sessionSummaries();
        } catch {
            return; // sidecar degraded mid-boot: background scan still covers it
        }
        for (const r of rows) {
            if (!r.label || r.label === r.sessionId || r.sessionId.startsWith("pfa-")) continue;
            const file = this.resolveIndexedFile(r.sessionId, r.protocol, r.origin);
            if (!file) continue;
            this.upsertLegacyAlias(r.label, { file, id: r.sessionId, savedAt: r.updatedAt }, canonical);
        }
    }

    /** #3199: locate a recorded session's JSON file by its id alone — the same
     *  three rel-path candidates the live probes use, across both roots; first
     *  existing regular file wins (stat-only, no decode). */
    private resolveIndexedFile(id: string, protocol?: string, origin?: string): string | null {
        const candidates = [relPathFor(id, protocol, origin), relPathFor(id), flatFileNameFor(id)];
        for (const root of [this.sessionsDir, `${this.sessionsDir}-cold`]) {
            for (const rel of candidates) {
                const file = path.join(root, rel);
                try {
                    if (statSync(file).isFile()) return file;
                } catch {
                    // missing candidate: next
                }
            }
        }
        return null;
    }

    /** #3199: finish alias/canonical bookkeeping over the corpus AFTER boot
     *  returned, so the listener is not held by files outside the warm window.
     *  Idempotent with the synchronous part (same upsert rules); yields the
     *  event loop between files like the web disk index does. */
    private async scanRemainderInBackground(parsedFiles: Set<string>, canonical: Set<string>): Promise<void> {
        let scanned = 0;
        let aliased = 0;
        for (const file of this.diskFiles) {
            if (parsedFiles.has(file)) continue;
            scanned++;
            const parsed = await this.readRawFileWithBytes(file);
            if (parsed) {
                const rec = this.parseBootPayload(parsed.value);
                if (rec && fileNameMatchesId(path.basename(file), rec.payload.id, rec.meta.protocol, rec.meta.upstreamOrigin)) {
                    const savedAt = rec.payload.savedAt ?? 0;
                    if (rec.payload.id === rec.meta.label || rec.payload.id.startsWith("pfa-")) this.noteCanonical(rec.payload.id, canonical);
                    else if (rec.meta.label) aliased += this.upsertLegacyAlias(rec.meta.label, { file, id: rec.payload.id, savedAt }, canonical) ? 1 : 0;
                }
            }
            await new Promise<void>((resolve) => setImmediate(resolve));
        }
        if (scanned > 0) {
            this.log("info", `[persist] background index scan finished after boot: ${scanned} file(s) scanned, ${aliased} alias(es) recorded`);
        }
    }

    /** #3199: resolves when the post-boot background alias scan has finished
     *  (immediate in legacy mode or when nothing was deferred). */
    backgroundScanComplete(): Promise<void> {
        return this.remainderScan ?? Promise.resolve();
    }

    private readEnvelopeFile(file: string, id: string): PersistedEnvelope<PersistedSession> | null {
        let bytes: Buffer;
        try {
            bytes = readFileSync(file);
        } catch (err) {
            // Probes gate on existsSync first; the GC sweep (#1082) or an
            // operator archiving files can delete between gate and read.
            // Absence is absence — any other error stays fail-closed.
            if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
            throw err;
        }
        let raw: unknown;
        try { raw = JSON.parse(bytes.toString("utf8")); }
        catch (plainTextError) {
            try { raw = JSON.parse(this.readCodec.decode(bytes)); }
            catch (decodeError) {
                // #3157 self-heal: a size-correct but undecodable file (a VDL=0
                // torn write — now prevented by #3157's fsync; pre-fix files can
                // still surface) used to throw here on every load, 502-ing the
                // whole lane until a human deleted the file. Isolate it beside
                // the original and start this session fresh instead.
                // #5779: allocation failure = resource exhaustion, not corruption —
                // quarantining destroyed a healthy envelope and its fold state, and
                // the eviction/cold-load loop rebuilt + re-quarantined it (~0.6 GiB
                // of forensic copies per failure). Classify BOTH errors: an OOM in
                // the first attempt leaves this catch holding only the codec's own
                // format error. Leave the file in place; the next load retries.
                if (isAllocationFailureError(plainTextError) || isAllocationFailureError(decodeError)) {
                    this.log("error", `[persist] session state ${path.basename(file)} unreadable this round — decode ran out of memory, NOT corruption; file left in place for retry (${errText(plainTextError)} / ${errText(decodeError)})`);
                    this.preoomPending.add(file);
                    return null;
                }
                this.quarantineCorruptState(file, id, decodeError);
                return null;
            }
        }
        const payload = raw && typeof raw === "object" && "payload" in raw ? raw.payload : raw;
        if (!isValidRecord(payload)) {
            this.quarantineCorruptState(file, id, new Error(`record for ${id} failed validation`));
            return null;
        }
        if (raw && typeof raw === "object" && "payload" in raw && "id" in raw && raw.id !== id) return null;
        if (payload.id !== id) return null;
        this.preoomPending.delete(file);
        return { id, payload, version: payload.version, savedAt: payload.savedAt };
    }

    /** #3157 self-heal: rename an undecodable/malformed session state file out
     *  of the way so it stops poisoning the lane, preserving it beside the
     *  original for forensics. Mirrors loadConversations' corrupt-file handling
     *  (plugin.ts). Best-effort: if the rename fails (Windows AV/indexer lock),
     *  the caller still treats the file as a miss — the session starts fresh and
     *  the next boot retries the isolation. The `.corrupt-<ts>` suffix does not
     *  end in `.json`, so the directory walkers skip it next boot. Retention is
     *  bounded (#5779): pruneCorruptSiblings keeps only the newest
     *  CORRUPT_SIBLING_CAP copy per base file — the forensic value lives in the
     *  latest failure, and unbounded copies once filled user disks (~0.6 GiB
     *  each, hundreds per tree). */
    private quarantineCorruptState(file: string, id: string, cause: unknown): void {
        const causeText = errText(cause);
        const quarantinePath = `${file}.corrupt-${Date.now()}`;
        try {
            renameSync(file, quarantinePath);
            const pruned = pruneCorruptSiblings(file, quarantinePath);
            const capNote = pruned.removed > 0 ? `; removed ${pruned.removed} older forensic cop${pruned.removed === 1 ? "y" : "ies"} (cap ${CORRUPT_SIBLING_CAP})` : "";
            this.log("warn", `[persist] quarantined undecodable session state ${path.basename(file)} → ${path.basename(quarantinePath)}; starting ${id} fresh (${causeText})${capNote}`);
        } catch (renameErr) {
            this.log("error", `[persist] failed to quarantine corrupt session state ${path.basename(file)}; resuming ${id} empty this load (${causeText}; rename: ${errText(renameErr)})`);
        }
    }

    /** #5865-P2 (PR #5865 review): a session whose envelope OOM'd on decode was
     *  resumed FRESH — its first save would then atomically replace the healthy
     *  (but this round unreadable) bytes with the small fresh state: silent
     *  permanent loss with no forensic copy. When `id` is in `preoomPending`,
     *  snapshot the pre-existing file to `<file>.corrupt-preoom-<ts>` (same
     *  `.corrupt-` family ⇒ same cap-1 pruning by pruneCorruptSiblings)
     *  immediately before the overwriting write. If the write fails, the
     *  snapshot is renamed back (best effort) so a failed save never strands
     *  the healthy bytes behind a forensic name. No-op for every id that has
     *  not OOM'd (one Set lookup). */
    private withPreoomSnapshot<T>(id: string, meta: { protocol?: string; upstreamOrigin?: string } | undefined, write: () => T): T {
        const file = path.join(this.sessionsDir, relPathFor(id, meta?.protocol, meta?.upstreamOrigin));
        if (!this.preoomPending.has(file)) return write();
        this.preoomPending.delete(file);
        let snapshotPath: string | null = null;
        try {
            if (existsSync(file)) {
                snapshotPath = `${file}.corrupt-preoom-${Date.now()}`;
                renameSync(file, snapshotPath);
                const pruned = pruneCorruptSiblings(file, snapshotPath);
                const capNote = pruned.removed > 0 ? `; removed ${pruned.removed} older forensic cop${pruned.removed === 1 ? "y" : "ies"} (cap ${CORRUPT_SIBLING_CAP})` : "";
                this.log("warn", `[persist] preserved pre-OOM session state ${path.basename(file)} → ${path.basename(snapshotPath)} before overwriting it with fresh state (the old envelope was healthy but unreadable under memory pressure)${capNote}`);
            }
        } catch (err) {
            this.log("error", `[persist] failed to preserve pre-OOM session state ${path.basename(file)} before overwrite; proceeding as pre-fix (${errText(err)})`);
            snapshotPath = null;
        }
        if (!snapshotPath) return write();
        const restore = (): void => {
            try {
                if (existsSync(snapshotPath) && !existsSync(file)) renameSync(snapshotPath, file);
            } catch { /* best effort: the forensic copy stays put */ }
        };
        try {
            const result = write();
            const asPromise = result as unknown as Promise<unknown> | undefined;
            if (result && typeof asPromise?.then === "function") {
                return asPromise.then(
                    (value) => value,
                    (error) => { restore(); throw error; },
                ) as unknown as T;
            }
            if (typeof result === "boolean" && !result) restore();
            return result;
        } catch (err) {
            restore();
            throw err;
        }
    }

    /** #2671: per-id session build for the directory walks (loadAll/boot).
     *  In full mode this imports the just-parsed envelope into the unified
     *  index and serves the view from there when possible (organic import at
     *  boot); otherwise it is the plain legacy build. Never throws — an
     *  import/view failure falls back to the legacy build. */
    private buildForLoadAll(id: string, payload: PersistedSession): Session {
        if (this.shadow?.readsUnified) {
            // Staleness guard: the unified row is refreshed by EVERY runtime
            // build (guardedBuild ingests before the write chain flushes the
            // JSON), so an on-disk payload can only be equal (idempotent) or
            // STALE (this load raced a newer in-flight write — e.g. the #286
            // rekey re-serializes an older envelope on first boot). Re-ingesting
            // the stale payload would revert newer fold state — the load-side
            // face of #2401. Import only when the index has never seen the id
            // (organic first open) or the payload is strictly newer than the
            // row (a JSON write that bypassed the ingest: #408 clamp rewrite,
            // #286 rekey, restoreReplica's direct writeNow — all stamp a fresh
            // savedAt at build time).
            const dbAt = this.shadow.sessionUpdatedAt(id);
            let importedNewer = false;
            if (dbAt === null) this.shadow.importRecord(payload); // organic first open
            else if (payload.savedAt > dbAt) importedNewer = this.shadow.importRecord(payload) !== null;
            const view = this.shadow.viewFor(id);
            if (view) {
                // #5755: a strictly-newer envelope whose import could not run
                // (ingest failure) must not lose to the older unified row the
                // index still holds — serve the envelope we are holding
                // instead of a rollback through viewFor.
                if (!importedNewer && dbAt !== null && payload.savedAt > dbAt) {
                    this.log("warn", `[persist] newer envelope for ${id} (savedAt ${payload.savedAt}) could not be imported — serving the envelope view, unified row kept at ${dbAt}`);
                    return this.withEgressUsageReplay(buildSession(payload));
                }
                return this.withEgressUsageReplay(buildSession(viewToRecord(view)));
            }
            return this.withEgressUsageReplay(buildSession(payload));
        }
        return buildSession(payload);
    }

    /** #708/#1080 review: boot NEVER rewrites session file CONTENT. The first
     *  draft re-encoded every legacy plaintext file in place at boot — a mass
     *  format flip that a downgrade (rollback during incident triage) would
     *  meet with "skipping corrupt file" + empty-session resume + overwrite,
     *  silently destroying history. Legacy plaintext files keep loading via
     *  the codec's magic dispatch and convert organically on their next save;
     *  the only thing boot touches is orphaned `.tmp-*` temps from crashed
     *  writes of previous runs (pure deletion of garbage, never content).
     *  #2674 widened the sweep from `.tmp-enc-*` to EVERY `.tmp-*` name so the
     *  atomic content-store companion temps (and the kernel session-write
     *  temps they now sit beside) leave no accumulating orphans. */
    private async sweepStaleTemps(): Promise<void> {
        let files: string[];
        try {
            files = await walkJsonFiles(this.sessionsDir);
        } catch {
            return;
        }
        for (const file of files) {
            if (isStaleTempName(path.basename(file))) {
                await rm(file, { force: true }).catch(() => {});
            }
        }
    }

    /** One-time migration for the #286 identity change: sessions persisted
     *  under the old derived hash id are re-keyed to the client-provided
     *  conversation value stored in meta.label (which is now the session id
     *  itself). Collisions on the same label keep the most recently saved
     *  record; the losers, and any label already claimed by a new-format
     *  session, are deleted. Records without a label cannot be mapped and are
     *  left in place (they load under their old id but are never requested
     *  again — the new proxy 400s anonymous requests). Self-terminating:
     *  after one pass no loaded id differs from its label. A completion
     *  marker makes it run ONCE EVER (#401): the old code re-scanned the tree
     *  on every boot because unlabeled files are intentionally kept, so the
     *  "one-time" log line repeated forever. */
    async migrateLegacyIds(): Promise<void> {
        if (!this.enabled) return;
        if (existsSync(this.markerPath())) return;
        const loaded = await this.store.loadAll();
        await this.applyLegacyMigration(loaded);
    }

    private markerPath(): string {
        return path.join(this.sessionsDir, MIGRATION_MARKER);
    }

    private async applyLegacyMigration(loaded: Map<string, PersistedEnvelope<PersistedSession>>): Promise<void> {
        // Marker gate lives HERE (not just in migrateLegacyIds) because boot()
        // invokes this directly — unlabeled files are intentionally kept
        // forever, so without the gate the "one-time" pass would re-run and
        // re-log on every single start (#401 root cause 3).
        if (existsSync(this.markerPath())) return;
        const claimed = new Set<string>();
        const byLabel = new Map<string, { id: string; savedAt: number; session: Session }>();
        let unlabeled = 0;
        for (const [id, envelope] of loaded) {
            // #499: anonymous prefix-affinity sessions (#309) carry the shared
            // display label "prefix-affinity" ≠ their pfa- id — they are
            // CURRENT-format, not legacy derived-hash sessions. Migrating them
            // would rekey every pfa session to the single id "prefix-affinity"
            // and DELETE all but the newest sibling on every boot (silent data
            // loss of saved compression state).
            if (id.startsWith("pfa-")) continue;
            const session = buildSession(envelope.payload);
            const label = session.meta.label;
            if (!label) {
                unlabeled++;
                continue;
            }
            if (label === id) {
                claimed.add(id);
                continue;
            }
            const prev = byLabel.get(label);
            if (!prev || envelope.savedAt >= prev.savedAt) {
                if (prev) {
                    await this.removeLegacyFile(prev.id, prev.session);
                    loaded.delete(prev.id);
                }
                byLabel.set(label, { id, savedAt: envelope.savedAt, session });
            } else {
                await this.removeLegacyFile(id, session);
                loaded.delete(id);
            }
        }
        let rekeyed = 0;
        for (const [label, { id, session }] of byLabel) {
            if (claimed.has(label)) {
                await this.removeLegacyFile(id, session);
                loaded.delete(id);
                continue;
            }
            session.id = label;
            const rekeyProof = session.revisionEpoch; // #4788 D2
            const rekeyRec: { v: PersistedSession | null } = { v: null };
            await this.withPreoomSnapshot(label, session.meta, () => this.store.writeNow(label, () => { const r = this.buildRecordForSave(session); rekeyRec.v = r; return r; }));
            if (rekeyRec.v) this.noteMetaFp(label, rekeyRec.v.metadata ?? {}); // #5506: rekey rewrite landed
            this.noteDurable(label, rekeyProof); // rekey rewrite landed
            // #3049: direct write bypassing guardedBuild — the boot rekey
            // rewrites envelopes without the sidecar ingest, so any prior
            // ownership token for this id is stale.
            this.ownCommit.delete(label);
            await this.removeLegacyFile(id, session);
            const envelope = loaded.get(id);
            if (envelope) {
                loaded.set(label, { ...envelope, id: label, payload: { ...envelope.payload, id: label } });
            }
            loaded.delete(id);
            claimed.add(label);
            rekeyed++;
        }
        try {
            mkdirSync(this.sessionsDir, { recursive: true });
            writeFileSync(this.markerPath(), String(Date.now()), "utf8");
        } catch {
            // Read-only dir — migration re-runs next boot (it is idempotent).
        }
        if (rekeyed || unlabeled) {
            loggerLog("info", `[persist] one-time migration (#286): rekeyed ${rekeyed} legacy session(s), left ${unlabeled} unlabeled legacy file(s) in place`);
        }
    }

    /** Remove a legacy session file. The kernel store never deletes (cleanup
     *  is downstream policy), so the path is recomputed here: the namespaced
     *  layout for v2+/v3 files, the _unknown/ fallback, and the flat default
     *  name for pre-envelope v1 files. */
    private async removeLegacyFile(id: string, session: Session): Promise<void> {
        // #2671 GC parity: when the legacy file goes, the unified sidecar's
        // rows go with it (deleteSession releases CAS refcounts too).
        this.shadow?.remove(id);
        await this.removeSessionFiles(id, session.meta);
    }

    /** Every on-disk file belonging to this session id, whatever namespace it
     *  sits in. Explicit candidates first (when meta is known), then a shallow
     *  tree walk with loadEnvelope's lazy hash-suffix predicate: a standalone
     *  opener never ran a directory scan, and legacy lanes carry no index row
     *  revealing the protocol, so the walk is the only complete answer there. */
    /** Public for the CLI maintenance surface (`bili sessions ls` sizes walk
     *  the same candidate set rm deletes). */
    async findSessionFiles(id: string, meta?: { protocol?: string; upstreamOrigin?: string }): Promise<string[]> {
        const rels = new Set<string>();
        for (const rel of [
            relPathFor(id, meta?.protocol, meta?.upstreamOrigin),
            relPathFor(id),
            flatFileNameFor(id),
        ]) {
            if (existsSync(path.join(this.sessionsDir, rel))) rels.add(rel);
        }
        const expected = path.basename(relPathFor(id));
        const matches = (base: string): boolean =>
            fileNameMatchesId(base, id, meta?.protocol, meta?.upstreamOrigin) || base.endsWith(`_${expected}`);
        try {
            for (const entry of await readdir(this.sessionsDir, { withFileTypes: true })) {
                if (entry.isFile()) {
                    if (matches(entry.name)) rels.add(entry.name);
                    continue;
                }
                if (!entry.isDirectory()) continue;
                try {
                    for (const f of await readdir(path.join(this.sessionsDir, entry.name), { withFileTypes: true })) {
                        if (f.isFile() && matches(f.name)) rels.add(path.join(entry.name, f.name));
                    }
                } catch { /* unreadable subdir: the explicit candidates still cover it */ }
            }
        } catch { /* missing dir: nothing on disk */ }
        return [...rels];
    }

    private async removeSessionFiles(id: string, meta?: { protocol?: string; upstreamOrigin?: string }): Promise<void> {
        for (const rel of await this.findSessionFiles(id, meta)) {
            await rm(path.join(this.sessionsDir, rel), { force: true }).catch(() => {});
            if (rel.endsWith(".json") && !rel.endsWith(".fb.json")) {
                await rm(path.join(this.sessionsDir, `${rel.slice(0, -".json".length)}.content-store.json`), { force: true }).catch(() => {});
            }
        }
    }

    /** #3928: user-facing single-session deletion (`bili sessions rm`). The
     *  same supported path the boot rekey/dedup uses, exposed standalone:
     *  unified sidecar rows FIRST (deleteSession cascades every table and
     *  releases CAS refcounts incl. media; pinned checkpoints survive by
     *  design), then the legacy files. Safe to call from a process where no
     *  proxy runs and nothing is resident in memory — that is exactly the
     *  point. */
    async removeSession(id: string): Promise<{ envelopeFound: boolean; unifiedHadRows: boolean }> {
        this.durabilityArms.delete(id); // #6780 P0 (review F5): no arm for a dead session
        // Resolve identity from whichever side knows it: the unified row
        // carries protocol+origin even when the JSON tree is already gone,
        // and the envelope carries them when only the tree survives.
        let meta: { protocol?: string; upstreamOrigin?: string } | undefined;
        const unifiedAvailable = this.replicasAvailable();
        if (unifiedAvailable) {
            try {
                const row = this.liveShadow().sessionIdentity(id);
                if (row && (row.protocol || row.origin)) meta = { protocol: row.protocol, upstreamOrigin: row.origin };
            } catch { /* sidecar degraded mid-call: fall back to tree-only probing */ }
        }
        const envelope = this.loadEnvelope(id, meta);
        if (envelope) meta = { ...meta, ...envelope.payload.meta };
        const unifiedHadRows = unifiedAvailable && this.liveShadow().sessionUpdatedAt(id) !== null;
        const files = await this.findSessionFiles(id, meta);
        if (unifiedAvailable) this.liveShadow().remove(id);
        await this.removeSessionFiles(id, meta);
        return { envelopeFound: files.length > 0 || envelope !== null, unifiedHadRows };
    }

    /** Shared envelope probe for the sync read paths. When the request names
     *  a protocol, the namespaced files for this id form ONE candidate pool
     *  (#3399 — see loadNamespacedPool); on pool miss (or without protocol
     *  meta) the probes fall back to the _unknown/ location, letting the
     *  kernel store layer also check its discovered map and the flat legacy
     *  name. */
    private loadEnvelope(id: string, meta?: { protocol?: string; upstreamOrigin?: string }): PersistedEnvelope<PersistedSession> | null {
        if (meta?.protocol) {
            const pooled = this.loadNamespacedPool(id, { protocol: meta.protocol, upstreamOrigin: meta.upstreamOrigin });
            if (pooled) return pooled;
        }
        const livePaths = new Set([
            path.join(this.sessionsDir, relPathFor(id, meta?.protocol, meta?.upstreamOrigin)),
            path.join(this.sessionsDir, relPathFor(id)),
            path.join(this.sessionsDir, flatFileNameFor(id)),
        ]);
        for (const file of livePaths) {
            if (!existsSync(file)) continue;
            const envelope = this.readEnvelopeFile(file, id);
            if (envelope) {
                this.sourceFiles.set(id, file);
                return envelope;
            }
        }
        // #3931 step 3: network backends make the envelope the sync read
        // path — their viewFor/importRecord sync facades always miss, so
        // bare-id loads must find namespaced files without a bootBounded
        // walk. Seeded once, sync. ANY unified mode (#3769 flake): on the
        // sqlite path viewFor usually hits, but a bare-id load whose index
        // row is not there yet (fresh store over an existing dir, row still
        // in an in-flight chain) must still hydrate the pooled envelope off
        // disk — without this the legacy fallback silently returns null and
        // the session looks nonexistent until a full boot walk.
        if (!this.diskFilesSeeded && this.shadow) {
            this.diskFiles = [
                ...walkJsonFilesSync(this.sessionsDir),
                ...(existsSync(`${this.sessionsDir}-cold`) ? walkJsonFilesSync(`${this.sessionsDir}-cold`) : []),
            ].filter((f) => !path.basename(f).endsWith(".content-store.json"));
            this.diskFilesSeeded = true;
        }
        // A bounded boot does not seed the kernel's discovered-path map.
        // Probe indexed paths lazily, live before cold, and reject corrupt
        // matching files instead of silently resuming with empty fold state.
        const expected = path.basename(relPathFor(id, meta?.protocol, meta?.upstreamOrigin));
        const candidates = this.diskFiles.filter(file => fileNameMatchesId(path.basename(file), id, meta?.protocol, meta?.upstreamOrigin)
            || (!meta?.protocol && path.basename(file).endsWith(`_${expected}`)));
        for (const file of candidates) {
            if (!existsSync(file)) continue;
            const envelope = this.readEnvelopeFile(file, id);
            if (envelope) {
                this.sourceFiles.set(id, file);
                return envelope;
            }
        }
        const alias = this.legacyAliases.get(id);
        if (alias) {
            const envelope = this.readEnvelopeFile(alias.file, alias.id);
            if (envelope && (!meta?.protocol || envelope.payload.meta?.protocol === meta.protocol)) {
                this.sourceFiles.set(id, alias.file);
                return { ...envelope, id, payload: { ...envelope.payload, id } };
            }
        }
        // Writes and the legacy bulk boot also maintain the kernel's compact
        // discovered-path index. Preserve those lookups without bulk loading.
        return this.store.loadSync(id, relPathFor(id, meta?.protocol, meta?.upstreamOrigin));
    }

    /** #3399: cross-route ledger recovery. The conversation id is the identity;
     *  the host prefix in the filename is display metadata derived from the
     *  request's upstream origin (#280/#286 — those mutate mid-conversation).
     *  A provider switch therefore leaves the fold ledger under its OLD route
     *  name while the probes below target only the NEW one — the cold load
     *  returns empty state and the client re-sends the full unfolded history
     *  (refold from scratch, or a local 413 once the core text exceeds the
     *  doomed-probe gate). Collect every same-protocol file whose name carries
     *  this id's sha suffix — the computed exact-route name always (covers
     *  files created after boot, which the walked index lacks), plus the
     *  walked siblings — and pick the winner by fold progress: requests, then
     *  nextBlockId, mirroring staleDiskPayload's clobber guard. Counters
     *  measure how much folded history a copy carries; savedAt only records
     *  who last touched disk and would crown a fresh-but-empty twin, so it is
     *  tie-break material at best. Canonical/spill (.fb.json) pairs reconcile
     *  to their freshest copy first (kernel loadAll convention); corrupt
     *  members still quarantine per #3157; a pool with no surviving member is
     *  a miss and falls through to the legacy probes below. */
    private loadNamespacedPool(id: string, meta: { protocol: string; upstreamOrigin?: string }): PersistedEnvelope<PersistedSession> | null {
        const proto = meta.protocol;
        const dir = path.join(this.sessionsDir, proto);
        const logicalFor = (file: string): string => file.endsWith(".fb.json") ? `${file.slice(0, -".fb.json".length)}.json` : file;
        const candidates = new Set<string>([path.join(dir, path.basename(relPathFor(id, proto, meta.upstreamOrigin)))]);
        const suffix = `_${path.basename(relPathFor(id))}`;
        for (const file of this.diskFiles) {
            const base = path.basename(file);
            if (base.endsWith(".content-store.json")) continue;
            if (path.dirname(file) !== dir || !logicalFor(base).endsWith(suffix)) continue;
            candidates.add(file);
        }
        const valid = new Map<string, { file: string; env: PersistedEnvelope<PersistedSession> }>();
        for (const file of candidates) {
            if (!existsSync(file)) continue;
            const env = this.readEnvelopeFile(file, id);
            if (!env) continue;
            const savedProtocol = env.payload.meta?.protocol ?? env.payload.protocol;
            if (savedProtocol && savedProtocol !== proto) continue;
            const prior = valid.get(logicalFor(file));
            if (!prior || (env.savedAt ?? 0) > (prior.env.savedAt ?? 0)) valid.set(logicalFor(file), { file, env });
        }
        if (valid.size === 0) return null;
        const exact = path.join(this.sessionsDir, relPathFor(id, proto, meta.upstreamOrigin));
        const winner = [...valid.values()].sort((a, b) => {
            const ra = a.env.payload.stats?.requests ?? a.env.payload.requests ?? 0;
            const rb = b.env.payload.stats?.requests ?? b.env.payload.requests ?? 0;
            if (ra !== rb) return rb - ra;
            const na = a.env.payload.state?.nextBlockId ?? 0;
            const nb = b.env.payload.state?.nextBlockId ?? 0;
            if (na !== nb) return nb - na;
            if (a.file === exact) return -1;
            if (b.file === exact) return 1;
            return (b.env.savedAt ?? 0) - (a.env.savedAt ?? 0);
        })[0];
        this.sourceFiles.set(id, winner.file);
        if (winner.file !== exact) {
            this.log("info", `[persist] restored ${id} from another upstream route (${path.basename(winner.file)}; ${winner.env.payload.stats?.requests ?? winner.env.payload.requests ?? 0} requests) under protocol ${proto} (#3399)`);
        }
        return winner.env;
    }

    /** #3399: a cold load that recovered a session from a file NOT on the
     *  requested route must adopt the requesting route's upstream origin —
     *  getSession's fill-if-absent merge cannot override a stale-but-present
     *  origin, and without adoption every subsequent save re-forks under the
     *  old host name (the degraded twin survives, the restored ledger never
     *  converges onto the live route). Adopting makes the next save rewrite
     *  the current-route file with the full content. Only the origin is
     *  adopted: the protocol of a surviving candidate already equals the
     *  request's (pool isolation / alias re-check), and label/title stay put
     *  — they are identity, not route. */
    private adoptRequestedRoute(id: string, session: Session, meta?: { protocol?: string; upstreamOrigin?: string }): void {
        if (!meta?.protocol || !meta.upstreamOrigin) return;
        const src = this.sourceFiles.get(id);
        if (!src || src === path.join(this.sessionsDir, relPathFor(id, meta.protocol, meta.upstreamOrigin))) return;
        if (session.meta.upstreamOrigin === meta.upstreamOrigin) return;
        session.meta.upstreamOrigin = meta.upstreamOrigin;
        this.log("info", `[persist] adopted route ${hostLabel(meta.upstreamOrigin)} for ${id} restored from ${path.basename(src)} (#3399)`);
        this.scheduleSave(session);
    }

    /** Synchronous reload of a single session. Used on a memory miss (after
     *  LRU eviction). Sync fs is acceptable here because a miss is rare and
     *  reads a single small file (~1ms). Returns null if missing/corrupt or the
     *  body id does not match what we asked for. */
    /** #3573: make the lazy-load moment observable. This is where persisted
     *  state re-enters memory after a restart or eviction; logging what it
     *  actually carried turns "the session came back raw" from a post-mortem
     *  guess into a one-line diagnosis. refs>0 with zero blocks is the
     *  incident signature (#3573): identity loaded but every fold missing, so
     *  the full history replays and preflight must rebuild from scratch.
     *  compressions (state.stats.compressionCount) disambiguates that
     *  signature in one grep: >0 proves compression ran in this session's
     *  lifetime, so zero blocks means folds existed and are now missing
     *  (investigate); 0 means the session was likely never folded (raw replay
     *  is its normal shape). (#2734 removed the last writer of the legacy
     *  stats.tokensSaved counter — reading it here logged a dead 0 and broke
     *  exactly this disambiguation, so the diagnostic now reads the kernel's
     *  live counter instead.) The warn stays broad on purpose — a loss mode
     *  that erases stats must not be able to go silent again. */
    private logColdLoad(id: string, source: string, session: Session, savedAt?: number): void {
        const refs = Object.keys(session.state.messageRefs.byRef ?? {}).length;
        const blocks = session.state.blocks.length;
        const active = session.state.blocks.filter((b) => b.active).length;
        const compressions = session.state.stats?.compressionCount ?? 0;
        const ageMin = savedAt ? Math.round(Math.max(0, Date.now() - savedAt) / 60000) : undefined;
        this.log("info", `[persist] cold-loaded ${id} from ${source}: ${refs} ref(s), ${blocks} block(s) (${active} active), baseline ${session.stats.lastInputTokens} tok, compressions ${compressions}${ageMin !== undefined ? `, savedAt ~${ageMin} min ago` : ""}`);
        if (refs > 0 && blocks === 0) {
            this.log("warn", `[persist] ${id} loaded with ${refs} mapped ref(s) but NO persisted blocks (compressions=${compressions}) — the folded history will replay raw and preflight must rebuild from scratch (#3573)`);
        }
        // #5408: a STALE view on a session that DID compress is the incident
        // signature — its fold state predates turns that happened while the
        // session was invisible to the proxy, so preflight judges against a
        // baseline far behind the live surface (123K persisted vs 542K
        // measured in the incident). Warn once per cold load.
        if (savedAt !== undefined && ageMin !== undefined && ageMin > STALE_COLD_LOAD_WARN_MIN && compressions > 0) {
            this.log("warn", `[persist] ${id} cold-loaded view is ~${ageMin} min old (savedAt ${new Date(savedAt).toISOString()}) with ${compressions} prior compression(s) — the served fold state predates unseen turns; expect preflight pressure to catch up sharply when traffic resumes (#5408)`);
        }
        // #5408: a hot-at-attach session must show model traffic shortly after
        // this load or the request path detached somewhere upstream of us —
        // arm the observation heartbeat (no-op when the view is not hot).
        noteColdLoad(id, source, savedAt);
    }

    loadSync(id: string, meta?: { protocol?: string; upstreamOrigin?: string }): Session | null {
        if (!this.enabled) return null;
        // #4788 D2: retire any durable-revision stamp belonging to a PREVIOUS
        // object generation of this id — a fresh cold load re-proves its own
        // copy below (stamps must never vouch across generations).
        this.durableRevision.delete(id);
        if (this.shadow?.readsUnified) {
            // #3135 ④/#3818: the last sampled verify drifted for this
            // session — the envelope is the fresher/authoritative copy while
            // it exists (writerOff sessions have none and keep serving the
            // index: their envelope IS the index). Serve the file directly
            // and skip organic import (importing a record the digest just
            // proved divergent would re-stamp the watermark as if verified).
            if (this.shadow.driftedSessions.has(id)) {
                const driftedEnvelope = this.loadEnvelope(id, meta);
                if (driftedEnvelope) {
                    // #4323: the latch historically served the envelope
                    // unconditionally on the assumption it was the fresher copy
                    // — true for one-off external churn, FALSE under a
                    // multi-writer ping-pong (#394): the last file write may be
                    // an OLDER generation than the index (measured incident:
                    // envelope 12 active blocks vs index 16 — serving the file
                    // put ~240K folded tokens back into context). Fold progress
                    // is the freshness proxy owner-ruled for this class:
                    // strictly more active blocks wins; a tie or an unreadable
                    // other side keeps the historical envelope preference.
                    const envActive = countActiveBlocks(driftedEnvelope.payload);
                    const idxActive = this.shadow.activeBlockCount(id);
                    if (idxActive !== null && idxActive > envActive) {
                        const unified = this.loadUnified(id);
                        if (unified) {
                            this.log("warn", `[persist] serving ${id} from the UNIFIED store despite the drift latch: legacy envelope holds ${envActive} active block(s), the index holds ${idxActive} — taking the fuller fold coverage instead of the older generation (#4323/#394)`);
                            return this.afterLoad(id, unified);
                        }
                    }
                    const drifted = buildSession(driftedEnvelope.payload);
                    // #4323: "drifted" only proves the two copies DIVERGED —
                    // not which side is ahead. With multiple writers sharing a
                    // sessions directory (the 2026-10-22 incident) the INDEX
                    // can hold the newer generation: serving the stale
                    // envelope resurrected an older fold state whose coverage
                    // no longer matched the canonical rows, the raw history
                    // replayed unfolded (0 compressible ranges) and preflight
                    // dead-ended at a phantom 8.29M tokens. Compare both
                    // sides' mapped-ref counts and serve the richer one; the
                    // envelope keeps winning ties (its bytes are whole-file
                    // atomic, the index's superiority must be visible).
                    const unifiedView = this.loadUnified(id);
                    if (unifiedView) {
                        const envRefs = Object.keys((drifted.state as { messageRefs?: { byRef?: Record<string, unknown> } }).messageRefs?.byRef ?? {}).length;
                        const idxState = unifiedView.state as { messageRefs?: { byRef?: Record<string, unknown> } };
                        const idxRefs = Object.keys(idxState.messageRefs?.byRef ?? {}).length;
                        if (idxRefs > envRefs) {
                            this.log("warn", `[persist] drift on ${id}: unified index carries ${idxRefs} mapped ref(s) vs envelope ${envRefs} — serving the richer index side (multi-writer generation, #4323)`);
                            return this.afterLoad(id, unifiedView);
                        }
                    }
                    if (hasNegativePersistedTokens(driftedEnvelope.payload)) {
                        this.scheduleSave(drifted);
                        this.log("info", `[persist] clamped negative token stats on reload for ${id} (#408)`);
                    }
                    this.log("info", `[persist] serving ${id} from the legacy envelope: last sampled digest drifted (#3135 ④)`);
                    this.logColdLoad(id, "legacy file (drift fallback)", drifted, driftedEnvelope.payload.savedAt);
                    this.noteDurable(id, drifted.revisionEpoch); // #4788 D2
                    return drifted;
                }
            }
            const unified = this.loadUnified(id);
            if (unified) {
                // #4216/#4370 defensive cold-load sync: the freeze shapes are
                // wider than the orphan fingerprint — a journal-write failure
                // or an async-backend importRecord miss freezes the index with
                // NO retained orphan contents in the view. Probe the envelope
                // once per cold load and let PROGRESS, not shape, decide
                // (requests strictly greater, or equal with a greater fold
                // cursor — the freshness proxy owner-ruled for cross-writer
                // generations, #4323): a strictly-ahead envelope can only be
                // the newer generation, never a rollback; equal/behind keeps
                // the index authoritative. Cold loads are rare (process
                // restart) — the one read+parse buys complete recovery
                // (#3128 availability over performance).
                const envelope = this.loadEnvelope(id, meta);
                if (envelope) {
                    const indexedRequests = Number(unified.stats.requests ?? 0);
                    const envRequests = Number(envelope.payload.stats?.requests ?? 0);
                    const ahead = envRequests > indexedRequests ||
                        (envRequests === indexedRequests && Number(envelope.payload.state?.nextBlockId ?? 0) > unified.state.nextBlockId);
                    if (ahead) {
                        const recovered = buildSession(envelope.payload);
                        this.log("info", `[persist] recovering ${id} from a strictly-ahead envelope on cold load (index requests ${indexedRequests}, envelope ${envRequests}${orphanContents(unified) ? ", orphan-frozen index" : ""})`);
                        return this.afterLoad(id, this.shadow.importRecord(envelope.payload) ?? toLegacyLike(recovered));
                    }
                }
                return this.afterLoad(id, unified);
            }
            // Miss (or sidecar failure): organic import from the legacy file,
            // then serve from the index; fall back to the plain legacy load
            // when even the import cannot run.
            const envelope = this.loadEnvelope(id, meta);
            if (!envelope) return null;
            const imported = this.shadow.importRecord(envelope.payload);
            if (imported) {
                // #3818: serve the freshly PARSED view, not the index rebuild.
                // The full file was already read to import it, so this is both
                // cheaper and LOSSLESS: the index represents blockContents for
                // blocks in state.blocks only — records carrying contents
                // with no block entry (hand-built archives, web seeds) would
                // silently lose them through a viewFor rebuild on first load.
                // Later loads take viewFor and keep whatever the index can
                // represent; the envelope stays the superset on disk.
                return this.afterLoad(id, imported);
            }
            // Legacy fallback — same single-build semantics as plain legacy
            // mode (see the note below on why no adapter round-trip here).
            const session = buildSession(envelope.payload);
            if (hasNegativePersistedTokens(envelope.payload)) {
                this.scheduleSave(session);
                this.log("info", `[persist] clamped negative token stats on reload for ${id} (#408)`);
            }
            this.logColdLoad(id, "legacy file", session, envelope.payload.savedAt);
            this.adoptRequestedRoute(id, session, meta);
            this.noteDurable(id, session.revisionEpoch); // #4788 D2
            return session;
        }
        const envelope = this.loadEnvelope(id, meta);
        if (!envelope) return null;
        // Legacy path — intentionally the ORIGINAL single buildSession(payload):
        // wrapping this in the toLegacyLike/viewToRecord adapter (like the
        // unified branch above) would run the record through a second
        // normalization round-trip and reshape persisted-state bytes (the
        // storage-render goldens catch exactly that).
        const session = buildSession(envelope.payload);
        if (hasNegativePersistedTokens(envelope.payload)) {
            // #408: sync context — debounce the stale-file rewrite
            // (buildSession already clamped the in-memory value).
            this.scheduleSave(session);
            this.log("info", `[persist] clamped negative token stats on reload for ${id} (#408)`);
        }
        this.logColdLoad(id, "legacy file", session, envelope.payload.savedAt);
        this.adoptRequestedRoute(id, session, meta);
        this.noteDurable(id, session.revisionEpoch); // #4788 D2
        return session;
    }

    /** #4942: async reload seam for network backends — on mysql the sync
     *  facade has NO read path (viewFor/listSessionIds miss by design, #3931
     *  step 3), so a cold load with no local envelope used to return null and
     *  the request path silently started a fresh session, losing every folded
     *  block at each restart. Serves exactly what loadSync serves whenever
     *  loadSync finds something (zero behavior change); only when the sync
     *  path has no copy does it fall to the DB row via viewForAsync.
     *  Envelope-first precedence is deliberate: envelope writes are
     *  synchronous per save while DB writes ride the coalesced record queue,
     *  so an existing envelope is never older than the DB in single-writer
     *  deployments. Null when neither copy exists. */
    async loadAsync(id: string, meta?: { protocol?: string; upstreamOrigin?: string }): Promise<Session | null> {
        const sync = this.loadSync(id, meta);
        if (sync) return sync;
        const shadow = this.shadow;
        if (!shadow || !shadow.readsUnified || !shadow.isAsyncBackend) return null;
        await this.ready();
        const view = await shadow.viewForAsync(id);
        if (!view) return null;
        return this.afterLoad(id, view);
    }

    /** #5599 `bili storage migrate`: bulk-import every legacy JSON session into
     *  the unified index, then digest-reconcile each against its source file —
     *  the same verifier the steady-state sample uses, run once per session.
     *  Read-only over the JSON files (never deletes/renames/quarantines); the
     *  re-import decision mirrors loadSync's ahead-probe, so the outcome equals
     *  what a live open would converge to. Re-runs are safe: consistent
     *  sessions report "indexed" without re-writing. */
    async migrateLegacyToUnified(opts: { dryRun?: boolean } = {}): Promise<LegacyMigrateReport> {
        const dryRun = opts.dryRun === true;
        const counts = { imported: 0, indexed: 0, drifted: 0, failed: 0, planned: 0 };
        const results: LegacyMigrateSessionResult[] = [];
        const byId = new Map<string, Array<{ file: string; savedAt: number }>>();
        const badFiles: Array<{ file: string; reason: string }> = [];
        let scannedFiles = 0;
        for (const root of [this.sessionsDir, `${this.sessionsDir}-cold`] as string[]) {
            if (!existsSync(root)) continue;
            for (const file of walkJsonFilesSync(root)) {
                if (path.basename(file).endsWith(".content-store.json")) continue;
                scannedFiles++;
                const parsed = await this.readRawFileWithBytes(file);
                if (!parsed) {
                    badFiles.push({ file, reason: "unreadable or undecodable" });
                    continue;
                }
                const rec = this.parseBootPayload(parsed.value);
                if (!rec) {
                    badFiles.push({ file, reason: "invalid session record" });
                    continue;
                }
                if (!fileNameMatchesId(path.basename(file), rec.payload.id, rec.meta.protocol, rec.meta.upstreamOrigin)) {
                    badFiles.push({ file, reason: `filename does not match the record id (${rec.payload.id})` });
                    continue;
                }
                const list = byId.get(rec.payload.id) ?? [];
                list.push({ file, savedAt: rec.payload.savedAt ?? 0 });
                byId.set(rec.payload.id, list);
            }
        }
        const relOf = (file: string): string =>
            file.startsWith(`${this.sessionsDir}-cold${path.sep}`)
                ? `cold:${path.relative(`${this.sessionsDir}-cold`, file)}`
                : path.relative(this.sessionsDir, file);
        const indexedBefore = new Set(this.unifiedListSessionIds() ?? []);
        for (const id of [...byId.keys()].sort()) {
            const files = byId.get(id)!;
            // Boot's survivor rule: newest savedAt wins, lexicographic path breaks ties.
            const rep = [...files].sort((a, b) => b.savedAt - a.savedAt || a.file.localeCompare(b.file))[0];
            let status: LegacyMigrateSessionResult["status"] = "failed";
            let reason: string | undefined;
            let decodedBytes: number | undefined;
            if (dryRun) {
                try {
                    const parsed = await this.readRawFileWithBytes(rep.file);
                    const rec = parsed ? this.parseBootPayload(parsed.value) : null;
                    if (!parsed || !rec || rec.payload.id !== id) throw new Error("representative file changed between scan and import attempt");
                    decodedBytes = parsed.bytes;
                    this.migrationOriginals(rep.file, rec.payload.forkContentStore, rec.payload.state.messageRefs);
                    status = indexedBefore.has(id) ? "indexed" : "planned";
                } catch (err) {
                    status = "failed";
                    reason = String(err instanceof Error ? err.message : err);
                }
            } else {
                try {
                    const parsed = await this.readRawFileWithBytes(rep.file);
                    const rec = parsed ? this.parseBootPayload(parsed.value) : null;
                    if (!parsed || !rec || rec.payload.id !== id) throw new Error("representative file changed between scan and import attempt");
                    decodedBytes = parsed.bytes;
                    const shadow = this.shadow;
                    if (!shadow) throw new Error("unified sidecar unavailable");
                    const hadRows = indexedBefore.has(id);
                    const indexed = hadRows ? this.loadUnified(id) : null;
                    const envReq = Number(rec.payload.stats?.requests ?? 0);
                    const idxReq = indexed ? Number(indexed.stats?.requests ?? 0) : 0;
                    const ahead = indexed !== null &&
                        (envReq > idxReq || (envReq === idxReq && Number(rec.payload.state?.nextBlockId ?? 0) > Number(indexed.state?.nextBlockId ?? 0)));
                    const originals = this.migrationOriginals(rep.file, rec.payload.forkContentStore, rec.payload.state.messageRefs);
                    const completeOriginals = this.mergeOriginalStores([hadRows ? shadow.getCcr(id, true) : null, originals]);
                    const complete = completeOriginals ? { ...rec.payload, forkContentStore: completeOriginals } : rec.payload;
                    let wrote = false;
                    if (!hadRows || indexed === null || ahead) {
                        if (!shadow.importRecord(complete)) throw new Error("import failed (see log)");
                        wrote = true;
                    }
                    const legacy = recordToLegacyView(complete);
                    if (!legacy) throw new Error("legacy view build failed");
                    const verdict = shadow.verifyImported(legacy);
                    if (verdict === null) {
                        status = wrote ? "imported" : "indexed";
                        reason = "verification unavailable (network backend)";
                    } else if (verdict.matches) {
                        status = wrote ? "imported" : "indexed";
                    } else {
                        status = "drifted";
                        const parts = [`diverged: ${verdict.diagnostics.keys.join(", ")}`];
                        if (verdict.diagnostics.stateKeys) parts.push(`state: ${verdict.diagnostics.stateKeys.join(", ")}`);
                        reason = `digest mismatch (${parts.join("; ")})`;
                    }
                    if (canonicalJson(shadow.getCcr(id, true)) !== canonicalJson(completeOriginals ?? null)) {
                        status = "drifted";
                        reason = "CCR originals differ from the migration source";
                    }
                } catch (err) {
                    status = "failed";
                    reason = String(err instanceof Error ? err.message : err);
                }
            }
            const entry: LegacyMigrateSessionResult = { id, file: relOf(rep.file), status };
            if (reason) entry.reason = reason;
            if (decodedBytes !== undefined) entry.decodedBytes = decodedBytes;
            if (files.length > 1) entry.alternates = files.length - 1;
            results.push(entry);
            counts[status]++;
        }
        for (const bad of badFiles) {
            const entry: LegacyMigrateSessionResult = { id: path.basename(bad.file), file: relOf(bad.file), status: "failed", reason: bad.reason };
            results.push(entry);
            counts.failed++;
        }
        this.log("info", `[persist] storage migrate${dryRun ? " (dry run)" : ""}: ${scannedFiles} files scanned, ${counts.imported} imported, ${counts.indexed} indexed, ${counts.drifted} drifted, ${counts.failed} failed`);
        return { scannedFiles, results, counts };
    }

    /** Shared post-load fixups for the unified read path: rebuilds the
     *  Session from a store view (viewToRecord → buildSession, the same
     *  forward-compat pass as a legacy load) and applies the #408 clamp
     *  rewrite. */
    private afterLoad(id: string, view: LegacySessionLike): Session {
        const record = viewToRecord(view);
        const session = buildSession(record);
        // #4788 D2: a cold load IS a disk proof of this live revision.
        this.noteDurable(id, session.revisionEpoch);
        if (hasNegativePersistedTokens(record)) {
            this.scheduleSave(session);
            this.log("info", `[persist] clamped negative token stats on reload for ${id} (#408)`);
        }
        // #4316 layer 3 PR3/3 + #5608-D (owner ruling 2026-11-06): the
        // citation-space alignment NO LONGER runs here. Aligning at cold
        // load renumbered every ref at every restart and made the FIRST
        // post-restart round re-bill the whole cached prefix (the A-shape of
        // #5608, e.g. "restamped=1156"). Alignment now DEFERS to the next
        // successful fold of this session — its history rewrite already
        // breaks the prefix once, so the renumbering rides that boundary
        // free, and sessions that never fold pay nothing ever. The commit
        // site (stream.ts fold path) sets session.pendingLedgerAlign;
        // scheduleSave consumes it and calls maybeRestampToLedger BEFORE any
        // build/write serializes state. Until then the outbound bytes stay
        // byte-identical to what the provider already cached. Post-fold
        // arrivals keep minting counter refs until alignment (fresh numbers,
        // no collision), exactly like pre-alignment master. Envelope-only
        // loads (no rows) skip honestly via the guard inside.
        this.logColdLoad(id, "unified store", session, record.savedAt);
        return this.withEgressUsageReplay(session);
    }

    /** Egress usage plane (8th egress table): a cold-loaded egress-on
     *  session whose in-memory cache ledger is EMPTY (fresh process; a
     *  7+1-table instance has no envelope ledger) is rebuilt from the
     *  egress_usage event stream — the ledger's own recordCacheSample /
     *  pushFold re-run, so the output is byte-identical to the live run
     *  (modulo the documented seam-observation boundary). A restored
     *  non-empty envelope ledger (legacy 19-table mode) wins over the
     *  stream. Best-effort: a damaged stream starts an empty ledger with a
     *  warn — the load never fails on analytics. */
    private withEgressUsageReplay(session: Session): Session {
        if (session.metadata?.["egressAuthority"] !== true) return session;
        if (!cacheLedgerIsEmpty(session)) return session;
        const st = this.egressOpLogStore();
        if (!st) return session;
        try {
            const rows = st.egressUsageRows(session.id);
            if (rows.length === 0) return session;
            const events: Array<{ type: "M" | "S" | "F"; at: number; payload?: unknown }> = [];
            for (const r of rows) {
                let payload: unknown;
                try {
                    payload = r.rowType === "M" ? undefined : JSON.parse(r.payloadText);
                } catch {
                    continue;
                }
                events.push({ type: r.rowType, at: r.at, payload });
            }
            const n = rebuildCacheLedgerFromUsageEvents(session, events);
            this.log("info", `[persist] rebuilt the cache ledger for ${session.id} from the egress_usage stream (${n.lines} line(s), ${n.folds} fold(s))`);
        } catch (err) {
            this.log("warn", `[persist] egress usage replay failed for ${session.id} (${err instanceof Error ? err.message : String(err)}) — serving an empty ledger; new samples book fresh from this load`);
        }
        return session;
    }

    /** #4316 PR3/3 (timing changed by #5608-D): one-time ref/ledger
     *  alignment, now invoked NOT at cold load but from scheduleSave after
     *  the session's next successful fold (session.pendingLedgerAlign
     *  marker). The body is unchanged in intent: aligns refs onto store-row
     *  seq+1 in one atomic pass, re-keys the CCR store and token snapshot in
     *  the SAME pass (#4733/#4599), publishes the superseded map so stale
     *  citations are refused rather than misattributed. Guards:
     *  state already aligned, no ref map, unified store unavailable, or no
     *  rows for this session → no-op. Multi-generation ids (edits) are
     *  excluded by seqByRaw itself — their legacy refs stay put. */
    private maybeRestampToLedger(session: Session): void {
        const state = session.state as (CompressionState & { refLedgerAligned?: boolean });
        if (state.refLedgerAligned === true) return;
        if (!state.messageRefs || Object.keys(state.messageRefs.byRaw).length === 0) return;
        try {
            const seqByRawId = this.unifiedSeqByRaw(session.id);
            if (seqByRawId === null || seqByRawId.size === 0) return;
            // #5599: stamp only a COMPLETE ledger — every mapped id must own a
            // row (live or retired). An imported collapsed ledger (folded
            // ghosts have no rows; the tail re-based at seq 0) would let the
            // stamp evict the ghost bindings onto fresh numbers and re-target
            // saved citations at newer bodies. Incomplete → keep legacy refs
            // (JSON-load parity); the next fold retries once rows exist.
            // Query failure fails safe to skip: never restamp on uncertain input.
            const mapped = Object.keys(state.messageRefs.byRaw).filter((id) => state.messageRefs.byRaw[id] !== "BLOCKED");
            const backed = this.unifiedBackedMsgIds(session.id, mapped);
            if (backed === null || mapped.some((id) => !backed.has(id))) {
                this.log("info", `[persist] ${session.id}: unified ledger incomplete (${mapped.length} mapped ids checked) — keeping legacy refs (#5599)`);
                return;
            }
            const outcome = restampRefsToLedger(state, seqByRawId);
            // #4733: the ref restamp alone leaves the CCR content store keyed by
            // store-time refs — a stored original would sit under a number the
            // ref map now vends to a DIFFERENT message (misattribution on
            // retrieve) and consistency gates (plugin fork snapshot) reject the
            // session. Re-key the store onto the same map, same pass.
            // #4599: guarded — contentStoreOf MATERIALIZES an empty envelope
            // for storeless sessions; touching it speculatively here changed
            // the persisted shape of every full-mode cold load (legacy keeps
            // undefined) and broke the storage-unified parity pin. Storeless
            // sessions have nothing to re-key.
            if (session.contentStore) {
                const store = contentStoreOf(session);
                const restampedStore = restampContentStore(store, state.messageRefs.byRaw);
                if (restampedStore !== store) session.contentStore = restampedStore;
            }
            if (outcome.superseded.size > 0) {
                session.restampSuperseded = outcome.superseded;
            } else {
                // #4797: a converged pass (everything already aligned) must
                // CLEAR any stale map — the guard keeps consulting the
                // process-lifetime map, and an empty outcome that leaves an
                // old map in place keeps refusing live refs forever.
                delete session.restampSuperseded;
            }
            // The token snapshot is keyed by ref (#3488 render-refs): renumbered
            // refs would otherwise inherit the stale count of whichever message
            // held the new number pre-alignment — the wire tag then disagrees
            // with the legacy-restart leg beyond citation renumbering (storage
            // engine-proofs wire-parity, #4599). Two-pass moves: stage all
            // (oldRef → newRef → count) first, then delete, then write — a
            // single-pass swap would lose entries whose newRef is another
            // move's oldRef.
            const snap = (state as { tokenSnapshot?: Record<string, number> }).tokenSnapshot;
            if (snap && outcome.superseded.size > 0) {
                const byRawNow = state.messageRefs.byRaw;
                const moves: Array<[oldRef: string, newRef: string, count: number]> = [];
                for (const [oldRef, rawId] of outcome.superseded) {
                    const count = snap[oldRef];
                    const newRef = byRawNow[rawId];
                    if (count === undefined || newRef === undefined || newRef === oldRef) continue;
                    moves.push([oldRef, newRef, count]);
                }
                if (moves.length > 0) {
                    for (const [oldRef] of moves) delete snap[oldRef];
                    for (const [, newRef, count] of moves) snap[newRef] = count;
                    this.log("info", `[persist] remapped ${moves.length} token-snapshot entries onto ledger-aligned refs for ${session.id} (#4599)`);
                }
            }
            state.refLedgerAligned = true;
            this.log("info", `[persist] ledger-aligned refs for ${session.id}: kept=${outcome.kept} restamped=${outcome.restamped} rehomed=${outcome.rehomed} blocked=${outcome.blocked} superseded=${outcome.superseded.size} (#4316 PR3/3)`);
            this.scheduleSave(session);
        } catch (err) {
            // Alignment is an optimization of the citation space, never a
            // load blocker — a failed stamp leaves the legacy refs intact.
            this.log("warn", `[persist] ref/ledger alignment skipped for ${session.id}: ${err instanceof Error ? err.message : String(err)}`);
        }
    }

    /** #5608-D: consume the deferred #4316 alignment exactly once at the
     *  first SAVE boundary after a fold commit. Every write entry point
     *  (scheduleSave / flushSync / writeNow) calls this BEFORE
     *  saveContentStore / guardedBuild, so the aligned state and the
     *  re-keyed CCR store land in the SAME serialized record (the invariant
     *  #4733 exists for). No fold ⇒ marker never set ⇒ pure legacy no-op. */
    private consumePendingLedgerAlign(session: Session): void {
        if (!session.pendingLedgerAlign) return;
        delete session.pendingLedgerAlign;
        // #6780 P0 (review F1): the restamp below mutates state that this tick's
        // pre-forward durability ingest (ingestRowsNow) already made durable —
        // it renumbers refs and re-keys the CCR store AFTER that ingest. Consuming
        // the arm here forces the restamp turn's coalesced build to run in full
        // (once per session lifetime — maybeRestampToLedger no-ops once aligned),
        // keeping the #4733 invariant: aligned state and re-keyed CCR land in the
        // SAME serialized record. Without this, pendingLedgerAlign is already
        // deleted by the time the writer-off gate reads it, so the gate's own
        // align check would be a dead signal and the restamped bytes would ride
        // one ingestRowsNow late.
        this.durabilityArms.delete(session.id);
        this.maybeRestampToLedger(session);
    }

    /** Unified-first view load (full mode). Null on miss. */
    private loadUnified(id: string): LegacySessionLike | null {
        return this.shadow ? this.shadow.viewFor(id) : null;
    }

    /** Restore only the dropped fields, with the same source preference as loadSync.
     * A field read must not restamp refs, import rows, or schedule another save. */
    private loadResidentFields(
        id: string,
        meta: { protocol?: string; upstreamOrigin?: string },
        fields: { metadata?: boolean; blockContents?: boolean },
    ): { metadata?: Record<string, unknown>; blockContents?: Record<string, BlockContent> } | null {
        if (this.residentFieldsForBuild?.id === id) return this.residentFieldsForBuild.fields;
        if (!this.enabled) return null;
        const indexed = this.shadow?.readsUnified ? this.shadow.readResidentFieldsFor(id, fields) : null;
        const envelope = this.loadEnvelope(id, meta);
        let useEnvelope = indexed === null;
        if (indexed && envelope) {
            if (this.shadow?.driftedSessions.has(id)) {
                const envActive = countActiveBlocks(envelope.payload);
                const envRefs = Object.keys(envelope.payload.state?.messageRefs?.byRef ?? {}).length;
                useEnvelope = indexed.header.activeBlockCount <= envActive && indexed.header.mappedRefCount <= envRefs;
            } else {
                const requests = Number(envelope.payload.stats?.requests ?? 0);
                useEnvelope = requests > indexed.header.requests ||
                    (requests === indexed.header.requests && Number(envelope.payload.state?.nextBlockId ?? 0) > indexed.header.nextBlockId);
            }
        }
        if (useEnvelope) {
            if (!envelope) return null;
            return {
                ...(fields.metadata ? { metadata: envelope.payload.metadata ?? {} } : {}),
                ...(fields.blockContents ? { blockContents: Object.fromEntries(restoreBlockContents(Object.entries(envelope.payload.blockContents ?? {}))) } : {}),
            };
        }
        if (!indexed) return null;
        return {
            ...(fields.metadata ? { metadata: indexed.metadata } : {}),
            ...(fields.blockContents ? { blockContents: Object.fromEntries(restoreBlockContents(indexed.blockContents ?? [])) } : {}),
        };
    }

    private buildRecordForSave(session: Session, storageMode: "legacy" | "shadow" | "full" = effectiveFileStorageMode()): PersistedSession {
        const bothDropped = isDroppedMetadata(session.metadata) &&
            session.blockContents instanceof LazyBlockContents && session.blockContents.isDropped;
        if (!bothDropped) return buildRecord(session, storageMode);
        // Metadata and contents used to each rebuild a whole Session here. Share
        // one projection and envelope arbitration for this build, never a cache
        // that keeps another session alive after the synchronous build returns.
        const previous = this.residentFieldsForBuild;
        const fields = this.loadResidentFields(session.id, session.meta ?? {}, { metadata: true, blockContents: true });
        this.residentFieldsForBuild = { id: session.id, fields };
        try {
            return buildRecord(session, storageMode);
        } finally {
            this.residentFieldsForBuild = previous;
        }
    }

    /** Read-only state load for cross-session search (#841): unlike loadSync,
     *  never schedules a save (no #408 clamp-rewrite side effect). */
    loadStateForSearch(id: string): CompressionState | null {
        if (!this.enabled) return null;
        if (this.shadow?.readsUnified) {
            const view = this.loadUnified(id);
            if (view) return mergeState(view.state as unknown as Parameters<typeof mergeState>[0]);
        }
        const envelope = this.loadEnvelope(id);
        if (!envelope) return null;
        return mergeState(envelope.payload.state);
    }

    /** Phase 2 (#2671): replica/checkpoint operations. All throw on error —
     *  unlike the shadow mirrors, these are explicit operator actions, and a
     *  half-completed replica must surface, not log-and-degrade. Requires the
     *  unified sidecar (shadow or full mode); legacy mode fails fast with a
     *  clear message so the HTTP layer can 501. */
    /** #2960 ③: unified-first CCR read. Full mode only — under shadow the
     *  index may lag files it has not re-recorded, so the sidecar stays the
     *  read of record there. Never throws: a missing/unreadable row simply
     *  falls back to the file path. */
    unifiedCcrFor(id: string): MessageContentStore | null {
        if (!this.shadow?.readsUnified) return null;
        try {
            return this.shadow.getCcr(id);
        } catch {
            return null;
        }
    }

    /** #3301: stored message decompositions (+ seq±1 neighbors) for
     *  fold-anchor backfill after a wire-shape flip (consumed by
     *  fold-decomposition-lookup → reconcileFoldCoverage.storedMessages).
     *  Full mode only (same gate as the other unified reads); null when
     *  unavailable — callers fall back to wire-side backfill. Never throws. */
    unifiedMessageRows(sessionId: string, msgIds: readonly string[]): { seq: number; msgId: string; content: string }[] | null {
        if (!this.shadow?.readsUnified || msgIds.length === 0) return null;
        try {
            return this.shadow.messagesForIds(sessionId, msgIds, true);
        } catch {
            return null;
        }
    }

    /** Which half of replicasAvailable() is down — diagnostic for the fork
     *  raw-tail gate (#5188): missing sidecar (transient open failure,
     *  recoverable without restart) vs latched-disabled sidecar (structural
     *  breakage, stays down by design). */
    sidecarDownReason(): "sidecar-missing" | "sidecar-disabled" {
        return this.shadow === undefined ? "sidecar-missing" : "sidecar-disabled";
    }

    replicasAvailable(): boolean {
        // #5188: a false answer must mean "unavailable right now". When the
        // first sync open died on a transient OS error, save-path hooks alone
        // leave READ-only consumers failing closed until the next write —
        // #5140's cold-restore snapshot 409 fired milliseconds after
        // construction, before any save. Demand-driven recheck on the read
        // path: paced by its own short interval (one maybeOpen per slot),
        // steady state costs two field reads.
        if (this.syncSidecarOpen !== null && this.shadow === undefined) {
            const now = Date.now();
            if (now >= this.sidecarReadCheckNextAttemptAt) {
                this.sidecarReadCheckNextAttemptAt = now + (shadowReopenReadCheckMsOverride ?? SHADOW_REOPEN_READ_CHECK_MS);
                this.tryRecoverSidecar(true);
            }
        }
        return this.shadow !== undefined && !this.shadow.stats.disabled;
    }

    /** #5188 round 3: bounded patient wait for user-visible 409 paths. A first
     *  open that died on a transient spike recovers on its own (the read-check
     *  slot inside replicasAvailable() drives the attempts); #5140's flake was
     *  a request racing that recovery — arriving before the first post-spike
     *  slot could fire. Healthy returns immediately, latched-disabled returns
     *  false immediately (waiting cannot help there), and a still-gone resource
     *  costs at most `timeoutMs` of latency before failing closed as before. */
    async waitForReplicas(timeoutMs = RECON_REPLICAS_WAIT_MS, pollMs = RECON_REPLICAS_POLL_MS): Promise<boolean> {
        const deadline = Date.now() + timeoutMs;
        for (;;) {
            if (this.replicasAvailable()) return true;
            if (this.sidecarDownReason() !== "sidecar-missing") return false;
            if (Date.now() >= deadline) return false;
            await new Promise((r) => setTimeout(r, pollMs));
        }
    }

    /** #4804: true only in FULL mode — the one mode whose unified reads
     *  (unifiedMessageIdRows/unifiedMessageRows/…) actually serve data. In
     *  shadow mode every read returns null, so read-dependent lanes gate on
     *  THIS predicate instead of replicasAvailable(). */
    unifiedReads(): boolean {
        return this.enabled && this.shadow?.readsUnified === true;
    }

    /** #4316 PR3/3: raw id → canonical seq map for the one-time ledger
     *  re-stamp (single-row ids only — multi-generation ids are excluded by
     *  the store). Null when the unified store is unavailable; the re-stamp
     *  then degrades to legacy refs (honest skip, never a guess). */
    unifiedSeqByRaw(id: string): Map<string, number> | null {
        if (!this.shadow || this.shadow.stats.disabled) return null;
        try {
            return this.shadow.seqByRaw(id);
        } catch {
            return null;
        }
    }

    /** #5599: msg ids owning ≥1 unified row (live or retired) — the re-stamp
     *  completeness check's data source. Null when the unified store cannot
     *  answer; the caller then keeps legacy refs (fail-safe direction). */
    private unifiedBackedMsgIds(id: string, msgIds: string[]): Set<string> | null {
        if (!this.shadow || this.shadow.stats.disabled) return null;
        try {
            return this.shadow.backedMsgIds(id, msgIds);
        } catch {
            return null;
        }
    }

    /** #4730/#4911: highest live (non-retired) seq — the fork endpoint's
     *  inclusive throughSeq, awaited from the (async) fork lane. NOT count - 1
     *  from unifiedLiveRowCount: tombstones keep their seq, so a retired
     *  middle row makes the count shortchange the clone and the child
     *  silently loses the newest live rows. Network backends cannot serve the
     *  sync facade — this twin routes through the backend (#4911). Null when
     *  the unified store is unavailable (kernel-only fork) or no live rows. */
    unifiedLastLiveSeqAsync(id: string): Promise<number | null> {
        if (!this.shadow) return Promise.resolve(null);
        try {
            return this.shadow.lastLiveSeqAsync(id);
        } catch {
            return Promise.resolve(null);
        }
    }

    /** #4316 PR3/3, #4911: fork adoption row clone, awaited from the (async)
     *  fork lane (child keeps the parent's seq values so cloned kernel refs
     *  keep pointing at the same ledger positions; on network backends this
     *  twin routes through the backend — see shadow.cloneSessionRowsAsync).
     *  False when the unified store is unavailable or the clone failed — the
     *  fork endpoint then proceeds exactly as before (kernel-only clone).
     *  Never throws. */
    unifiedCloneSessionRowsAsync(parentId: string, childId: string, throughSeq: number): Promise<boolean> {
        if (!this.shadow) return Promise.resolve(false);
        try {
            return this.shadow.cloneSessionRowsAsync(parentId, childId, throughSeq);
        } catch {
            return Promise.resolve(false);
        }
    }

    /** #3248: raw canonical history rows (core-form message JSON, seq
     *  order) from the unified messages table. Shadow AND full both qualify —
     *  the shadow sidecar ingests the raw tail on every save (#3007 rawTail +
     *  #3166 watermark), so the table is a faithful canonical log even while
     *  the JSON envelope stays the truth base. Null when the unified store is
     *  unavailable (legacy-only lanes) — callers must not guess. */
    /** #3901/#3463: run the unified-store GC (age-sweep archive + zero-ref
     *  collection + optional vacuum) through the live sidecar. Returns null
     *  when the unified store is unavailable (legacy-only lanes). The
     *  archive dir defaults to <sessions>/archive next to the envelopes. */
    unifiedGc(opts: { archiveAfterDays?: number; vacuum?: "full" | "incremental"; archiveDir?: string } = {}): { archived: number; contentRowsDeleted: number } | null {
        if (!this.shadow || this.shadow.stats.disabled) return null;
        try {
            const days = opts.archiveAfterDays ?? resolveArchiveAfterDays(undefined, fileStorageArchiveAfterDays());
            return this.shadow.gc({ archiveAfterDays: days, archiveDir: opts.archiveDir ?? join(this.sessionsDir, "archive"), vacuum: opts.vacuum });
        } catch (err) {
            this.log("warn", `[persist] unified gc failed: ${String(err)}`);
            return null;
        }
    }

    /** #4175: online consistent snapshot of the unified store (VACUUM INTO,
     *  sqlite only). Default destination lives beside the archive dir so a
     *  backups/ tree grows in one place: sessionsDir/backups/index-<ts>.db. */
    unifiedBackup(dst?: string): { ok: boolean; path?: string; bytes?: number; error?: string } {
        if (!this.shadow || this.shadow.stats.disabled) return { ok: false, error: "unavailable" };
        try {
            const target = dst ?? join(this.sessionsDir, "backups", `index-${new Date().toISOString().replace(/[:.]/g, "-")}.db`);
            const bytes = this.shadow.backupInto(target);
            this.log("info", `[persist] unified backup written: ${target} (${bytes} bytes)`);
            return { ok: true, path: target, bytes };
        } catch (err) {
            const error = String(err);
            this.log("warn", `[persist] unified backup failed: ${error}`);
            return { ok: false, error };
        }
    }

    /** #3928: read-only prediction of unifiedGc for `bili storage gc --dry-run`.
     *  Same mode gate as unifiedGc (null on legacy-only); DB-driven by design —
     *  the plan must predict what the real run does, and the real run sees only
     *  index.db. */
    unifiedGcPlan(archiveAfterDays?: number, now?: number): import("./storage/store.js").GcPlan | null {
        if (!this.shadow || this.shadow.stats.disabled) return null;
        try {
            const days = archiveAfterDays ?? resolveArchiveAfterDays(undefined, fileStorageArchiveAfterDays());
            return this.shadow.gcPlan(days, now);
        } catch {
            return null;
        }
    }

    /** #4612: live foreign writer on the unified db (#4175 lock discipline) —
     *  the gc full-vacuum preflight signal for the CLI/HTTP surfaces. Null when
     *  the unified store is unavailable or nobody else is provably writing. */
    unifiedActiveWriter(): number | null {
        if (!this.shadow || this.shadow.stats.disabled) return null;
        try {
            return this.shadow.activeForeignWriter();
        } catch {
            return null; // sidecar degraded mid-call: no evidence of a writer
        }
    }

    /** #3901/#3463: restore an archived session from its export file. */
    unifiedRestoreArchived(sessionId: string, archiveDir?: string): { ok: boolean; reason?: string } | null {
        if (!this.shadow || this.shadow.stats.disabled) return null;
        try {
            return this.shadow.restoreArchived(sessionId, { archiveDir: archiveDir ?? join(this.sessionsDir, "archive") });
        } catch (err) {
            this.log("warn", `[persist] unified restore failed: ${String(err)}`);
            return null;
        }
    }

    /** #3928: archive one session through the live sidecar (`bili sessions
     *  archive`) — same single append-only archive log as the gc age-sweep. */
    unifiedArchiveSession(sessionId: string, archiveDir?: string): { ok: boolean; exportPath?: string; reason?: string; contentRowsDeleted?: number } | null {
        if (!this.shadow || this.shadow.stats.disabled) return null;
        try {
            return this.shadow.archiveSession(sessionId, { archiveDir: archiveDir ?? join(this.sessionsDir, "archive") });
        } catch (err) {
            this.log("warn", `[persist] unified archive failed: ${String(err)}`);
            return null;
        }
    }

    /** #5312: foreign-block sweep data access. Null when the unified store is
     *  unavailable (legacy-only lanes) — the sweep then reports "unavailable"
     *  rather than guessing over an empty set. */
    unifiedAllMessageIds(sessionId: string): string[] | null {
        if (!this.shadow || this.shadow.stats.disabled) return null;
        try {
            return this.shadow.allMessageIds(sessionId);
        } catch {
            return null; // sidecar degraded mid-call: treat as unavailable
        }
    }

    unifiedGetBlocks(sessionId: string): ReturnType<import("./storage/store.js").UnifiedStore["getBlocks"]> | null {
        if (!this.shadow || this.shadow.stats.disabled) return null;
        try {
            return this.shadow.getBlocks(sessionId);
        } catch {
            return null; // sidecar degraded mid-call: treat as unavailable
        }
    }

    unifiedListSessionIds(): string[] | null {
        if (!this.shadow || this.shadow.stats.disabled) return null;
        try {
            return this.shadow.listSessionIds();
        } catch {
            return null; // sidecar degraded mid-call: treat as unavailable
        }
    }

    async listSubLanesAfterAsync(rawId: string, afterUpdatedAt: number): Promise<{ sessionId: string; updatedAt: number; blocks: number }[]> {
        if (!this.enabled || !this.shadow || this.shadow.stats.disabled) return [];
        try {
            if (this.shadow.isAsyncBackend) await this.ready();
            return await this.shadow.listSubLanesAfterAsync(rawId, afterUpdatedAt);
        } catch {
            return [];
        }
    }

    async tailMessageIdentitiesAsync(sessionId: string, limit: number): Promise<{ msgId: string; identity: string }[]> {
        if (!this.enabled || !this.shadow || this.shadow.stats.disabled) return [];
        try {
            if (this.shadow.isAsyncBackend) await this.ready();
            return await this.shadow.tailMessageIdentitiesAsync(sessionId, limit);
        } catch {
            return [];
        }
    }

    async sessionUpdatedAtAsync(sessionId: string): Promise<number | null> {
        if (!this.enabled || !this.shadow || this.shadow.stats.disabled) return null;
        try {
            if (this.shadow.isAsyncBackend) await this.ready();
            return await this.shadow.sessionUpdatedAtAsync(sessionId);
        } catch {
            return null;
        }
    }

    /** #8212 lane-ownership probe for the legacy-fork-adopt gate: true when
     *  the session has an "inc:"-prefixed session_ext key (the incremental
     *  lane consumes its messages table positionally). */
    async isIncrementalLaneOwnedAsync(sessionId: string): Promise<boolean> {
        if (!this.enabled || !this.shadow || this.shadow.stats.disabled) return false;
        try {
            if (this.shadow.isAsyncBackend) await this.ready();
            return await this.shadow.isIncrementalLaneOwnedAsync(sessionId);
        } catch {
            return false;
        }
    }

    /** #8206: read-only full Session load for orphaned legacy-lane adoption.
     *  Never schedules a save, never mutates the legacy lane's files/rows,
     *  and never triggers cold-load heartbeat bookkeeping on the source id. */
    async loadReadOnlyAsync(id: string, meta?: { protocol?: string; upstreamOrigin?: string }): Promise<Session | null> {
        if (!this.enabled) return null;
        if (this.shadow?.readsUnified) {
            if (this.shadow.isAsyncBackend) await this.ready();
            const view = this.shadow.isAsyncBackend
                ? await this.shadow.viewForAsync(id)
                : this.loadUnified(id);
            if (view) {
                const session = buildSession(viewToRecord(view));
                if (!session.contentStore) {
                    const ccr = this.contentStoreById(id, session.meta);
                    if (ccr) session.contentStore = ccr;
                }
                return session;
            }
        }
        const prevSource = this.sourceFiles.get(id);
        const envelope = this.loadEnvelope(id, meta);
        if (prevSource === undefined) this.sourceFiles.delete(id);
        else this.sourceFiles.set(id, prevSource);
        if (!envelope) return null;
        const session = buildSession(envelope.payload);
        if (!session.contentStore) {
            const ccr = this.contentStoreById(id, session.meta);
            if (ccr) session.contentStore = ccr;
        }
        return session;
    }

    /** #8206: reset per-id persistence caches before saving an adopted legacy
     *  lane under its raw key so the next save performs a clean full ingest. */
    prepareForLegacyLaneAdoption(rawId: string): void {
        this.ownCommit.delete(rawId);
        this.durabilityArms.delete(rawId);
        this.durableRevision.delete(rawId);
        if (this.shadow && !this.shadow.stats.disabled) {
            try {
                this.shadow.clearIngestWatermark(rawId);
            } catch {
                // best-effort: full ingest fallback still handles watermark misses
            }
        }
    }

    /** #5312: reversible single-block archive / restore (see UnifiedStore). */
    unifiedArchiveBlock(sessionId: string, blockId: string, archiveDir?: string): { ok: boolean; exportPath?: string; reason?: string; contentRowsDeleted?: number } | null {
        if (!this.shadow || this.shadow.stats.disabled) return null;
        try {
            return this.shadow.archiveBlock(sessionId, blockId, { archiveDir: archiveDir ?? join(this.sessionsDir, "archive") });
        } catch (err) {
            this.log("warn", `[persist] unified block archive failed: ${String(err)}`);
            return null;
        }
    }

    unifiedRestoreBlock(sessionId: string, blockId: string, archiveDir?: string): { ok: boolean; reason?: string } | null {
        if (!this.shadow || this.shadow.stats.disabled) return null;
        try {
            return this.shadow.restoreBlock(sessionId, blockId, { archiveDir: archiveDir ?? join(this.sessionsDir, "archive") });
        } catch (err) {
            this.log("warn", `[persist] unified block restore failed: ${String(err)}`);
            return null;
        }
    }

    /** #3928: per-session index.db footprint for `bili sessions ls`. Null when
     *  the unified store is unavailable (legacy-only lanes) — sizes then
     *  degrade to the JSON-tree view. */
    unifiedSessionStorageStats(sessionId: string): import("./storage/store.js").SessionStorageStats | null {
        if (!this.replicasAvailable()) return null;
        try {
            return this.liveShadow().sessionStorageStats(sessionId);
        } catch {
            return null; // sidecar degraded mid-call: sizes degrade to JSON-only
        }
    }

    // #5874 2×2 stage 0 (brief 19544722): errors PROPAGATE (the lane maps the
    // R3 reject to a hard 400 and any other fault to the legacy full path).

    /** Stage 0 (element world match) for one turn. null when the unified
     *  store is unavailable — the lane keeps the legacy path. */
    snapStage0(sessionId: string, incoming: string[], opts?: { resync?: boolean, seqs?: number[] | null }): import("./snapshot/plane.js").Stage0Result | null {
        if (!this.replicasAvailable()) return null;
        return this.liveShadow().snapStage0(sessionId, incoming, opts);
    }

    /** The stage-0 resync (diverge / re-baseline): clear the l1 envelope so
     *  the next turn re-issues from the client's current array. */
    snapStage0Reset(sessionId: string): void {
        if (!this.replicasAvailable()) return;
        this.liveShadow().snapStage0Reset(sessionId);
    }

    /** #7064 D2: whether this sid is CONVERSATION-BOUND — the host already
     *  declared a conversation identity (a conversations row for this sid),
     *  so the per-turn R3 identity-fault policy never fires for it: the
     *  session IS the identity, the stage-0 cursor is bookkeeping. */
    snapConvBound(sessionId: string): boolean {
        if (!this.replicasAvailable()) return false;
        return this.liveShadow().snapConvBound(sessionId);
    }

    /** #7064 §8: live stamped msg_ids in seq order (see UnifiedStore.snapMsgIdLiveIds).
     *  [] when the unified store is unavailable — the caller treats that as an
     *  empty ledger (C=0) and degrades to the full-list signal. */
    snapMsgIdLiveIds(sessionId: string): string[] {
        if (!this.replicasAvailable()) return [];
        return this.liveShadow().snapMsgIdLiveIds(sessionId);
    }

    /** #7474 P2 (ruling 7439): pin ledger entry for both storage authorities —
     *  the egress op log when the session has one, the messages rows otherwise.
     *  [] when the unified store is unavailable (same degradation as
     *  snapMsgIdLiveIds — the caller degrades to the full-list signal). */
    snapPinLiveIds(sessionId: string): string[] {
        if (!this.replicasAvailable()) return [];
        return this.liveShadow().snapPinLiveIds(sessionId);
    }

    /** #7398 seg 3: egress op-log surface (dual tables egress_state/
     *  egress_flow). Null when the sqlite lane is unavailable (legacy mode,
     *  network backends) — callers skip recording for the turn (shadow lane,
     *  zero impact). */
    egressOpLogStore(): import("./storage/store.js").UnifiedStore | null {
        return this.replicasAvailable() ? this.liveShadow().egressOpLogSync() : null;
    }

    /** #6181 M3: whether this sid's R3 breaker latch persisted from a
     *  previous process (a restart must not re-arm a misbehaving host). */
    snapR3Latched(sessionId: string): boolean {
        if (!this.replicasAvailable()) return false;
        return this.liveShadow().snapR3Latched(sessionId);
    }

    /** #6181 M3: persist the R3 breaker latch (best-effort). */
    snapR3Latch(sessionId: string): void {
        if (!this.replicasAvailable()) return;
        this.liveShadow().snapR3Latch(sessionId);
    }

    /** #6785 review: operator escape hatch — clear the persisted R3 latch
     *  (see UnifiedStore.snapR3LatchClear; /__bili/snapshot/r3-unlatch). */
    snapR3LatchClear(sessRaw: string): string | null {
        if (!this.replicasAvailable()) return null;
        return this.liveShadow().snapR3LatchClear(sessRaw);
    }

    /** #6785 review: the persisted-latch roster (see UnifiedStore.snapR3LatchedList). */
    snapR3LatchedList(): Array<{ sessRaw: string; ledgerId: string; latchedAt: number }> {
        if (!this.replicasAvailable()) return [];
        return this.liveShadow().snapR3LatchedList();
    }

    /** #6785 review: conversation-binding sid of a raw id (see UnifiedStore.snapSidOfRaw). */
    snapSidOfRaw(sessRaw: string): string | null {
        if (!this.replicasAvailable()) return null;
        return this.liveShadow().snapSidOfRaw(sessRaw);
    }


    /** #3928: physical index.db shrink after deletions (`bili sessions rm`).
     *  Throws on failure — the deletion itself is already committed, callers
     *  report the shrink as partial. Throws in legacy-only lanes — check
     *  replicasAvailable() first. */
    unifiedVacuum(mode: "full" | "incremental" = "full"): void {
        this.liveShadow().vacuum(mode);
    }

    unifiedRawMessages(sessionId: string, fromSeqExclusive?: number): { seq: number; content: string; ts: number | null }[] | null {
        if (!this.shadow || this.shadow.stats.disabled) return null;
        try {
            return this.shadow.rawMessages(sessionId, fromSeqExclusive);
        } catch {
            return null; // sidecar degraded mid-call: treat as unavailable
        }
    }

    /** #3756 snapshot render: the logical transcript view's seq pointers
     *  (tail_json.tailSeqs). Null when the unified store is unavailable. */
    unifiedTailSeqs(sessionId: string): number[] | null {
        if (!this.shadow || this.shadow.stats.disabled) return null;
        try {
            return this.shadow.tailSeqs(sessionId);
        } catch {
            return null;
        }
    }

    /** #3756 snapshot render: full-identity row view of the unified
     *  transcript (msgId/ref/refNum/contentHash included) in seq order.
     *  Null when the unified store is unavailable — the render lane must
     *  degrade to the legacy path, never guess. */
    unifiedTailViewRows(sessionId: string): import("./storage/store.js").MessageRow[] | null {
        if (!this.shadow || this.shadow.stats.disabled) return null;
        try {
            return this.shadow.tailViewRows(sessionId);
        } catch {
            return null; // sidecar degraded mid-call: treat as unavailable
        }
    }

    /** #4738: per-ref message bodies from the unified store — the web fallback
     *  for hosts whose native compaction pruned the resident window. Null when
     *  the unified store is unavailable — callers keep their legacy "missing"
     *  posture and never guess. */
    unifiedMessageContentByRefs(sessionId: string, refNums: readonly number[]): MessageRefContentRow[] | null {
        if (!this.shadow || this.shadow.stats.disabled) return null;
        try {
            return this.shadow.messageContentByRefNums(sessionId, refNums);
        } catch {
            return null; // sidecar degraded mid-call: treat as unavailable
        }
    }

    /** #6029: per-msg_id message bodies from the unified store — the restamp-proof
     *  web fallback. restampRefsToLedger renumbers the live refs at cold load, so
     *  a ref-number join (unifiedMessageContentByRefs) misses every row whose live
     *  ref drifted off its index-time number; msg_id is invariant across restamps.
     *  Null when the unified store is unavailable — callers keep their legacy
     *  "missing" posture and never guess. */
    unifiedMessageContentByIds(sessionId: string, msgIds: readonly string[]): MessageIdContentRow[] | null {
        if (!this.shadow || this.shadow.stats.disabled) return null;
        try {
            return this.shadow.messageContentByMsgIds(sessionId, msgIds);
        } catch {
            return null; // sidecar degraded mid-call: treat as unavailable
        }
    }

    /** #D5-5 render windowing: identity-only rows (seq + msg_id). Null when
     *  the unified store is unavailable — the render lane degrades, never
     *  guesses. */
    unifiedMessageIdRows(sessionId: string): { seq: number; msgId: string }[] | null {
        if (!this.shadow || this.shadow.stats.disabled) return null;
        try {
            return this.shadow.messageIdRows(sessionId);
        } catch {
            return null;
        }
    }

    /** #D5-5 render windowing: content rows outside the covered intervals.
     *  Null when the unified store is unavailable. */
    unifiedUncoveredRows(sessionId: string, intervals: readonly [number, number][]): import("./storage/store.js").MessageRow[] | null {
        if (!this.shadow || this.shadow.stats.disabled) return null;
        try {
            return this.shadow.uncoveredRows(sessionId, intervals);
        } catch {
            return null;
        }
    }

    /** #2960 R2.1: summary rows for list surfaces (CLI export, web exposure
     *  tick). Full mode only — in shadow the JSON tree is the truth base and
     *  rows may lag files never yet recorded, so list surfaces must walk.
     *  Null when unavailable (legacy/shadow/degraded) — callers fall back to
     *  the legacy file walk. */
    unifiedSessionSummaries(): import("./storage/store.js").SessionSummaryRow[] | null {
        if (!this.shadow?.readsUnified) return null;
        try {
            return this.shadow.sessionSummaries();
        } catch {
            return null; // sidecar degraded mid-call: fall back to the walk
        }
    }

    /** #3199: which authority backs the web list surfaces for THIS store.
     *  "authoritative" (full mode): the rows alone are complete — organic
     *  import on every load/write keeps them whole, so a session whose JSON
     *  file vanished stays listed (R2.1 self-sufficient index). "reconcile"
     *  (shadow mode): the rows are a BASELINE only — the JSON tree is still
     *  the truth base, so callers must reconcile against it (adopt fresh
     *  rows, decode files newer than their row or never recorded, drop ghost
     *  rows whose file vanished). null = legacy/degraded — plain file walk. */
    webSummaryBaseline(): "authoritative" | "reconcile" | null {
        if (!this.shadow || this.shadow.stats.disabled) return null;
        // #3931 step 3 (v1): the web summary surface reads the sync facade —
        // on a network backend those rows are unavailable, and an EMPTY
        // authoritative row set would blank the session list. Ride the disk
        // walk (envelopes are always written there) until the async twin is
        // wired into this surface.
        if (this.shadow.isAsyncBackend) return null;
        return this.shadow.mode === "full" ? "authoritative" : "reconcile";
    }

    /** #2960 R2.2 / #3199: web list rows — stats/metadata JSON + block
     *  aggregates from one SQL. Full mode serves them as the authoritative
     *  answer; shadow mode (#3199) serves them as a BASELINE the caller must
     *  reconcile against the JSON tree (see webSummaryBaseline) — shadow rows
     *  may lag files never yet recorded, and ghost rows must be dropped there.
     *  Null → the web falls back to the bounded disk index walk. */
    unifiedWebSummaries(): import("./storage/store.js").WebSummaryRow[] | null {
        if (this.webSummaryBaseline() === null) return null;
        const shadow = this.shadow;
        if (!shadow) return null;
        try {
            return shadow.webSummaryRows();
        } catch (e) {
            // #7156: this catch used to swallow the error silently — a corrupt
            // payload_json made the panel show "0 historical sessions" with NO
            // trace in the server log. Log it so the fallback is diagnosable.
            loggerLog("warn", `[persist] unifiedWebSummaries: ${String(e)} — falling back to the disk-index walk`);
            return null; // sidecar degraded mid-call: fall back to the walk
        }
    }

    /** #2960 R2.1: durable identity lookup — (namespace, conversation id) →
     *  sessions row key. Null when unavailable or unclaimed. */
    lookupConversation(namespace: string, conversationId: string): string | null {
        if (!this.replicasAvailable()) return null;
        try {
            return (this.shadow as UnifiedShadow).lookupConversation(namespace, conversationId);
        } catch {
            return null;
        }
    }

    // ------------------------------------------------------------------
    // Extension namespaces (#3069 v4). Available in shadow AND full (like
    // checkpoints); legacy-only instances fail fast with the same 501-able
    // message the replica routes use. These are HOST/PLUGIN/UI state — the
    // kernel session state stays in kstate_json and never flows here.
    // ------------------------------------------------------------------

    setSessionExt(sessionId: string, key: string, value: unknown): void {
        this.liveShadow().setSessionExt(sessionId, key, value);
    }

    getSessionExt(sessionId: string, key: string): unknown {
        return this.liveShadow().getSessionExt(sessionId, key);
    }

    listSessionExt(sessionId: string): { key: string; value: unknown; updatedAt: number }[] {
        return this.liveShadow().listSessionExt(sessionId);
    }

    deleteSessionExt(sessionId: string, key?: string): number {
        return this.liveShadow().deleteSessionExt(sessionId, key);
    }

    setKv(namespace: string, key: string, value: unknown): void {
        this.liveShadow().setKv(namespace, key, value);
    }

    getKv(namespace: string, key: string): unknown {
        return this.liveShadow().getKv(namespace, key);
    }

    listKv(namespace?: string, keyPrefix?: string): { namespace: string; key: string; value: unknown; updatedAt: number }[] {
        return this.liveShadow().listKv(namespace, keyPrefix);
    }

    deleteKv(namespace: string, key?: string): number {
        return this.liveShadow().deleteKv(namespace, key);
    }

    /** #3388/#3931 async twins: network backends (mysql) resolve ONLY through
     *  these — the sync facades above miss-noop there (sync handle absent).
     *  On sqlite they wrap the very same synchronous calls in one microtask. */
    setKvAsync(namespace: string, key: string, value: unknown): Promise<void> {
        return this.liveShadow().setKvAsync(namespace, key, value);
    }

    getKvAsync(namespace: string, key: string): Promise<unknown> {
        return this.liveShadow().getKvAsync(namespace, key);
    }

    listKvAsync(namespace?: string, keyPrefix?: string): Promise<{ namespace: string; key: string; value: unknown; updatedAt: number }[]> {
        return this.liveShadow().listKvAsync(namespace, keyPrefix);
    }

    deleteKvAsync(namespace: string, key?: string): Promise<number> {
        return this.liveShadow().deleteKvAsync(namespace, key);
    }

    private liveShadow(): UnifiedShadow {
        if (!this.replicasAvailable()) throw new Error("[storage] replicas require the unified store (storage.unified=shadow|full or BILI_STORAGE_UNIFIED); this instance runs legacy-only");
        return this.shadow as UnifiedShadow;
    }

    /** Freezes the session's CURRENT persisted state as a checkpoint. Callers
     *  holding a resident (in-memory) session must saveNow() it first — this
     *  snapshots exactly what the unified index last ingested. */
    /** #2960 ②: fork↔replica convergence (write half). The moment a
     *  session's raw snapshot becomes an external contract — a fork receipt
     *  on this session (child) or a retained-parent flag — the unified store
     *  cuts a PINNED fork_base checkpoint holding the exact record the
     *  envelope persists (pluginSnapshot + forkContentStore included). The
     *  pinned row survives session deletion (deleteSession sweeps only
     *  unpinned checkpoints), so the fork substrate can be resurrected via
     *  restoreReplica even after the session row and envelope are gone —
     *  the substrate Phase 3 needs to stop writing the envelope blobs. */
    private maybeCutForkBase(session: Session): void {
        void this.maybeCutForkBaseAsync(session);
    }

    /** #3931 step 3: the async twin body — sqlite resolves through the same
     *  sync calls (identical behavior, one promise hop); mysql rides the
     *  backend queue. Fire-and-forget from the save paths. */
    private async maybeCutForkBaseAsync(session: Session): Promise<void> {
        if (!this.shadow || this.shadow.stats.disabled) return;
        // #7577 D5: egress-on sessions fork via point copy (egressPointFork),
        // not a fork_base checkpoint — skip the checkpoint cut entirely.
        if (session.metadata["egressAuthority"] === true) return;
        const retained = session.metadata.publicForkReceipt !== undefined
            || session.metadata.publicSnapshotRetained === true;
        if (!retained || !Array.isArray(session.pluginSnapshot) || session.pluginSnapshot.length === 0) return;
        if (this.forkBaseCut.has(session.id)) return;
        try {
            if ((await this.shadow.listCheckpointsAsync(session.id)).some((cp) => cp.kind === "fork_base")) {
                this.forkBaseCut.add(session.id);
                return;
            }
            const record = this.buildRecordForSave(session);
            const activeBlockIds = session.state.blocks
                .filter((b) => (b as { active?: boolean }).active !== false)
                .map((b) => b.blockId)
                .sort();
            await this.shadow.insertCheckpointAsync({
                cpId: `cp-${randomUUID()}`,
                sessionId: session.id,
                seqAt: session.pluginSnapshot!.length,
                blockSetHash: sha256Hex(JSON.stringify(activeBlockIds)),
                kind: "fork_base",
                label: `fork-base ${session.id}`,
                pinned: true,
                createdAt: Date.now(),
                stateJson: JSON.stringify(record),
            });
            this.forkBaseCut.add(session.id);
        } catch (err) {
            this.log("warn", `[storage] fork_base checkpoint cut failed for ${session.id}: ${err instanceof Error ? err.message : String(err)}`);
        }
    }

    async createReplica(sessionId: string, opts: { label?: string; pinned?: boolean; kind?: "auto" | "manual" | "replica" | "fork_base"; resident?: Session } = {}): Promise<CheckpointRow> {
        const shadow = this.liveShadow();
        // #7439 P2: egress-on sessions have a frozen messages projection —
        // viewForAsync returns the arm-time snapshot, not the live content.
        // When the caller passes the resident session, use it directly
        // (same pattern as maybeCutForkBaseAsync).
        let record: PersistedSession;
        if (opts.resident) {
            record = this.buildRecordForSave(opts.resident);
        } else {
            const view = await shadow.viewForAsync(sessionId);
            if (!view) throw new Error(`[storage] session ${sessionId} is not in the unified index (unknown, or never persisted under this mode)`);
            record = viewToRecord(view);
        }
        // #7577 D5: egress-on sessions do not use checkpoints — the admin
        // API does a point copy (egressPointFork) instead. Guard on the
        // PERSISTED record's metadata (resident build or unified view, both
        // carry it) so a stray call cannot create a checkpoint for an
        // egress-on session whether or not it is currently loaded.
        if (record.metadata?.["egressAuthority"] === true) {
            throw new Error(`[storage] createReplica: session ${sessionId} is egress-on — use the point-fork path instead`);
        }
        // CCR originals must survive the rollback the replica exists for:
        // the live content-store sidecar (not just what the unified index
        // captured) is the authoritative envelope — stamp it into the frozen
        // record (#2690 review blocking 6: "restore without the content-store
        // envelope → CCR cannot fetch originals").
        const ccr = this.contentStoreById(sessionId, record.meta as { protocol?: string; upstreamOrigin?: string } | undefined);
        if (ccr) record.forkContentStore = ccr;
        const cpId = `cp-${randomUUID()}`;
        const activeBlockIds = record.state.blocks
            .filter((b) => (b as { active?: boolean }).active !== false)
            .map((b) => b.blockId)
            .sort();
        await shadow.insertCheckpointAsync({
            cpId,
            sessionId,
            seqAt: await this.shadow!.sessionTipSeqAsync(sessionId),
            blockSetHash: sha256Hex(JSON.stringify(activeBlockIds)),
            kind: opts.kind ?? "replica",
            label: opts.label ?? null,
            pinned: opts.pinned === true,
            createdAt: Date.now(),
            stateJson: JSON.stringify(record),
        });
        const row = await shadow.getCheckpointAsync(cpId);
        if (!row) throw new Error(`[storage] checkpoint ${cpId} missing right after insert (index inconsistency)`);
        return row;
    }

    /** #7577 D5 / review (c): egress-on sessions have no checkpoint substrate
     *  (checkpoints are retired for them), so the admin "create replica" path
     *  FORKS THE SESSION TO NOW instead — a full copy as of the current
     *  flow high water (the FLOW clock is the reference clock — dual clocks,
     *  owner ruling 2026-11-24): the four egress op-log tables (the content
     *  authority; block rows align via their flow_op_seq pointer) plus the
     *  unified kernel-state rows. The child is a new, loadable session; the
     *  parent is never mutated. Forking at an EARLIER op_seq is deliberately
     *  NOT supported: the unified kernel-state rows only exist at *now*, so a
     *  point below the high water would pair content-at-X with
     *  kernel-state-at-now (inconsistent). That needs the point-reconstruction
     *  materializer — a follow-up, not this PR. */
    async forkEgressSnapshot(sessionId: string, childId?: string): Promise<{ childId: string; opSeq: number }> {
        await this.ready();
        // Resident if it is actively loaded; otherwise load the persisted
        // (idle) session — a point-fork of an egress-on session does not need
        // the parent to be in-flight, only present.
        const parent = peekSession(sessionId) ?? (await this.loadAsync(sessionId));
        if (!parent) throw new Error(`[storage] forkEgressSnapshot: session ${sessionId} does not exist`);
        if (parent.metadata["egressAuthority"] !== true) throw new Error(`[storage] forkEgressSnapshot: session ${sessionId} is not an egress-on session`);
        const cid = childId ?? `fork-${randomUUID()}`;
        if (peekSession(cid) !== undefined || (await this.loadAsync(cid))) throw new Error(`[storage] forkEgressSnapshot: child ${cid} already exists`);
        // Deep-copy the mutable fields: persistForkSession mutates the child
        // (fork-base receipt, tail fold, resident drops), so the child must
        // not alias the parent's state/metadata/lock chain. `transient` is
        // in-flight request state — never carried into a fork child. The
        // contentStore is shared by design: saveContentStore snapshots it to
        // disk under the child's id, and dropResidentContentStore reassigns
        // the CHILD's field only (the parent keeps its own handle).
        const child: Session = {
            ...parent,
            id: cid,
            meta: structuredClone(parent.meta),
            stats: structuredClone(parent.stats),
            metadata: (() => {
                // The unreadable latch is a per-session failure state (ruling
                // 7439-5): the parent's damaged log must not mark the fork as
                // unreadable — the child got its own verbatim copy, and whether
                // THAT is healthy is decided by the child's own first recovery
                // walk.
                const { egressFlowUnreadable: _dropped, ...rest } = parent.metadata;
                void _dropped;
                return { ...rest, derivedFromSessionId: sessionId };
            })(),
            state: structuredClone(parent.state),
            blockContents: new Map([...(parent.blockContents ?? new Map()).entries()].map(([k, v]) => [k, structuredClone(v)])),
            lastMessages: parent.lastMessages ? structuredClone(parent.lastMessages) : undefined,
            pluginSnapshot: parent.pluginSnapshot ? structuredClone(parent.pluginSnapshot) : undefined,
            decompositionLog: parent.decompositionLog ? structuredClone(parent.decompositionLog) : undefined,
            transient: undefined,
            lockChain: undefined,
            persisted: false,
            inFlight: 0,
            pendingRetrievals: [],
        };
        await this.persistForkSession(sessionId, child);
        // #7577 (dual clocks, owner ruling 2026-11-24): report the FLOW high
        // water (egress_flow's MAX) — the reference clock for point forks.
        // Block rows align to it via their flow_op_seq pointer; the block
        // table's own op_seq space is self-contained and not part of the
        // watermark.
        const opSeq = this.egressOpLogStore()?.egressStateMaxSeq(cid) ?? 0;
        return { childId: cid, opSeq };
    }

    async listReplicas(sessionId?: string): Promise<CheckpointRow[]> {
        await this.ready();
        return this.liveShadow().listCheckpointsAsync(sessionId);
    }

    /** Blob size of one checkpoint's frozen record (for detail views). */
    async replicaByteLen(cpId: string): Promise<number> {
        return (await this.liveShadow().checkpointStateAsync(cpId)).byteLen;
    }

    /** Materializes a checkpoint as a NEW session (the original is never
     *  touched). The frozen record is written through the normal dual path —
     *  legacy JSON file + unified ingest — so the restored session is a
     *  first-class citizen from the first read. */
    async restoreReplica(cpId: string, opts: { sessionId?: string } = {}): Promise<{ sessionId: string; restoredFrom: string; seqAt: number }> {
        const shadow = this.liveShadow();
        const cp = await shadow.getCheckpointAsync(cpId);
        if (!cp) throw new Error(`[storage] checkpoint not found: ${cpId}`);
        const { stateJson } = await shadow.checkpointStateAsync(cpId);
        const record = JSON.parse(stateJson) as PersistedSession;
        const newId = opts.sessionId ?? `restore-${randomUUID().slice(0, 8)}`;
        // A caller-chosen id must never silently overwrite a live session —
        // refuse loudly so the HTTP layer can 409 (#2690 review blocking 6).
        if (opts.sessionId !== undefined && this.loadEnvelope(newId) !== null) {
            throw new Error(`[storage] session ${newId} already exists — restore to a fresh id or delete the existing session first`);
        }
        record.id = newId;
        record.savedAt = Date.now();
        record.meta = { ...record.meta, restoredFrom: cp.session_id, restoredCheckpoint: cp.cp_id } as PersistedSession["meta"];
        await this.withPreoomSnapshot(newId, record.meta, () => this.store.writeNow(newId, () => record));
        this.noteMetaFp(newId, record.metadata ?? {}); // #5506: replica restore landed
        shadow.record(record);
        // #3049: the replica record was ingested from the checkpoint payload
        // — the ownership token must mirror exactly those counters.
        this.ownCommit.set(newId, {
            requests: record.stats?.requests ?? record.requests ?? 0,
            nextBlockId: record.state?.nextBlockId ?? 0,
            builtAtMs: Date.now(),
        });
        // Materialize the content-store sidecar for the restored id too:
        // buildRecord drops forkContentStore on the next live save (no fork
        // receipt), so the record alone is not durable — the sidecar is what
        // survives every later save/restart cycle.
        if (record.forkContentStore) {
            this.writeContentStoreSidecar(newId, record.meta as { protocol?: string; upstreamOrigin?: string } | undefined, record.forkContentStore);
        }
        return { sessionId: newId, restoredFrom: cp.session_id, seqAt: cp.seq_at };
    }

    /** Drops a checkpoint. Explicit operator action overrides `pinned` —
     *  pinning protects against GC, not against deletion. */
    async deleteReplica(cpId: string): Promise<boolean> {
        return this.liveShadow().deleteCheckpointAsync(cpId);
    }

    /** #1937: sessions directory this store resolves against (the web summary
     *  index walks it; tests swap BILI_SESSIONS_DIR between runs, so the value
     *  must come from THIS instance, not a fresh env read). */
    get dir(): string {
        return this.sessionsDir;
    }

    /** #1937: decode ONE session file by PATH into a full Session for the web
     *  detail view (lazy single-file load — no full-directory scan). Returns
     *  null when absent/undecodable/invalid, or when the body id does not
     *  match `expectId` (renamed-file race; mirrors kernel loadSync's
     *  envelope.id === id guard). Read-only: no #408 clamp-rewrite side
     *  effect, like loadStateForSearch. */
    async loadSessionFromFile(file: string, expectId?: string): Promise<Session | null> {
        const parsed = await this.readRawFile(file);
        if (!parsed || typeof parsed !== "object") return null;
        const p = parsed as Record<string, unknown>;
        const rec = p.payload && typeof p.payload === "object" ? p.payload : parsed;
        if (!isValidRecord(rec)) return null;
        if (expectId !== undefined && rec.id !== expectId) return null;
        return buildSession(rec);
    }

    /** #1082 GC: read+decode a single session file by PATH (not session id),
     *  returning the parsed record (envelope or legacy flat) or null when the
     *  file is missing, undecodable, or not JSON. The codec-aware twin of the
     *  kernel store's id-keyed loaders: the GC walks the directory itself
     *  (mtime pre-filter) and only decodes age-eligible candidates. */
    /** #2803: readRawFile plus the DECODED text length — the boot warm-set
     *  budget counts decoded bytes (a RAM proxy), not compressed on-disk size. */
    private async readRawFileWithBytes(file: string): Promise<{ value: unknown; bytes: number } | null> {
        try {
            const raw = await readFile(file);
            // Format-agnostic (GC #1082 review): try plain JSON first, then any
            // codec framing (BILIENC1 encryption, plus opt-in zstd body per
            // #1083). Enumerating magic bytes here would re-create the cross-PR
            // drift this method exists to avoid — every new on-disk frame would
            // silently no-op the sweep. Framed files fail the utf8 parse on
            // the magic prefix, so the fallback order is exact.
            try {
                return { value: JSON.parse(raw.toString("utf8")), bytes: raw.byteLength };
            } catch {
                const text = this.readCodec.decode(raw);
                return { value: JSON.parse(text), bytes: Buffer.byteLength(text, "utf8") };
            }
        } catch {
            return null;
        }
    }

    async readRawFile(file: string): Promise<unknown | null> {
        const parsed = await this.readRawFileWithBytes(file);
        return parsed?.value ?? null;
    }

    /** #3928: decoded byte size of one session file for `bili sessions ls` —
     *  the #2803 idiom (post-decode length, not compressed on-disk size).
     *  Null when the file is missing or undecodable. */
    async decodedBytesOf(file: string): Promise<number | null> {
        const parsed = await this.readRawFileWithBytes(file);
        return parsed === null ? null : parsed.bytes;
    }

    /** #405 fix #4: dual-instance rollback guard. When two proxy processes
     *  share BILI_SESSIONS_DIR, whoever saves last used to win — an instance
     *  holding a STALE in-memory copy would roll counters back (requests:3 →
     *  2). Both signals below are monotonic per session id, so either being
     *  strictly smaller proves staleness. Returns the fresher-on-disk payload
     *  when the incoming record is stale, else null.
     *
     *  #3049: the guard used to re-read and re-parse the ENTIRE envelope on
     *  every save just to compare these two numbers (~320ms and a full file
     *  read per turn on >40MiB sessions). ownershipFastPath proves — without
     *  reading the file — that no other writer has committed since OUR last
     *  build, in which case the disk record is exactly the one this builder
     *  chain last wrote (or converged to), and the in-process comparison
     *  below (monotonic counters, same session object) is sufficient. */
    private staleDiskPayload(incoming: PersistedSession): PersistedSession | null {
        if (this.ownershipFastPath(incoming)) return null;
        this.staleGuardFullReads++;
        const envelope = this.loadEnvelope(incoming.id, incoming.meta);
        if (!envelope) return null;
        const disk = envelope.payload;
        const diskRequests = disk.stats?.requests ?? disk.requests ?? 0;
        const incRequests = incoming.stats?.requests ?? incoming.requests ?? 0;
        if (incRequests < diskRequests) return disk;
        if (incRequests === diskRequests) {
            const diskBlocks = disk.state?.nextBlockId ?? 0;
            const incBlocks = incoming.state?.nextBlockId ?? 0;
            if (incBlocks < diskBlocks) return disk;
        }
        return null;
    }

    /** #3049/#3406 ownership fast path — proves "the disk envelope is still
     *  the record this process last committed" with three cheap signals, no
     *  payload read:
     *
     *  1. Unified row counters equal OUR last commit's counters. Every
     *     shadow/full instance sharing the directory shares index.db (#394
     *     multi-process topology), and each commit ingests before it writes
     *     the file — so a sibling's newer commit bumps the row first and this
     *     comparison fails, falling back to the exact full read.
     *  2. #3406: the token carries the stat of a write that actually LANDED
     *     ("written", stamped after the awaited write resolves — see
     *     stampOwnWrite — including host-debounced saves, whose debounce is
     *     host-owned precisely so their landing goes through the stamped
     *     writeNow path), and the envelope file still matches it BYTE-FOR-
     *     BYTE: same size, mtime not newer beyond sub-ms clock skew. Any
     *     difference means a writer that does NOT share the index (legacy-
     *     mode sibling, manual edit) touched the file after our last write,
     *     so the full read decides. An unstamped token (restore-replica seed,
     *     crash before stamping) is unproven and never takes this path — the
     *     old #3286 grace window (builtAtMs + 1.5s) mis-classified exactly
     *     those foreign writes as ours when they landed inside the window
     *     (#3406 item 2).
     *  3. The incoming counters are not behind our own commit — they cannot
     *     be, in-process (same session object, monotonic counters), but the
     *     check keeps this path self-contained; any surprise defers to the
     *     full read.
     *
     *  Residual: a foreign write landing in the microsecond gap between our
     *  awaited write resolving and the stamp's statSync can be adopted as
     *  "ours" for one cycle — vs the 1.5s window it replaces. A foreign
     *  write byte-identical to ours changes nothing observable. Crash safety
     *  is clean: a process that dies between its DB ingest and its file write
     *  leaves no stamped token here (fresh map), so the next boot always
     *  takes the full read. */
    private ownershipFastPath(incoming: PersistedSession): boolean {
        const own = this.ownCommit.get(incoming.id);
        if (!own) return false;
        const shadow = this.shadow;
        if (!shadow || shadow.stats.disabled) return false; // shadow/full only — legacy stays exact
        const incRequests = incoming.stats?.requests ?? incoming.requests ?? 0;
        const incBlocks = incoming.state?.nextBlockId ?? 0;
        if (incRequests < own.requests || incBlocks < own.nextBlockId) return false;
        let row: { requests: number; nextBlockId: number } | null = null;
        try {
            row = shadow.sessionCounters(incoming.id);
        } catch {
            return false; // sidecar hiccup — full read decides
        }
        if (!row || row.requests !== own.requests || row.nextBlockId !== own.nextBlockId) return false;
        // #5805: index-only saves (writerOff, or a per-session envelope freeze)
        // never touch the file, so "written" never exists and the proof below
        // would fall back to the expensive full read on EVERY save — on a
        // 100+ MiB session that was a 138 MB read + parse per turn. Replace it
        // with the "no foreign writer since our last build" shape: the unified
        // rows above already prove no sibling committed, and an unchanged
        // envelope stat proves nothing wrote the file behind our back.
        if (this.writerOffActive() || this.envelopeFrozen(incoming.id)) {
            return this.envelopeFileKey(incoming.id, incoming.meta) === own.writerOffFile;
        }
        const stat = this.statEnvelope(incoming.id, incoming.meta);
        if (!stat) return false;
        if (!own.written) return false; // unproven token (see stampOwnWrite) — full read decides
        if (stat.size !== own.written.size) return false; // any byte-count change is a foreign write (bigger OR smaller)
        if (stat.mtimeMs > own.written.mtimeMs + OWN_WRITE_STAMP_EPSILON_MS) return false;
        return true;
    }

    /** #5805: cheap identity of the envelope file's current state — the
     *  index-only lane's stand-in for the "written" post-write stamp. The
     *  mtime stays at full float precision (NO rounding): an untouched file
     *  re-stats to the identical value on every supported filesystem, so the
     *  comparison degrades conservatively (worst case: an extra exact read)
     *  while rounding would blind the guard to a same-size foreign rewrite
     *  landing within half a millisecond of the recorded stat (#5805). */
    private envelopeFileKey(id: string, meta?: { protocol?: string; upstreamOrigin?: string }): string {
        const stat = this.statEnvelope(id, meta);
        return stat ? `${stat.size}:${stat.mtimeMs}` : "absent";
    }

    /** #3049: stat the envelope the way loadEnvelope would resolve it — the
     *  kernel-discovered source file first, then the canonical live paths.
     * Null when no file exists yet (first save: the full read correctly
     * returns null-fast via loadEnvelope's miss). */
    private statEnvelope(id: string, meta?: { protocol?: string; upstreamOrigin?: string }): { size: number; mtimeMs: number } | null {
        const candidates: string[] = [];
        const known = this.sourceFiles.get(id);
        if (known) candidates.push(known);
        candidates.push(
            path.join(this.sessionsDir, relPathFor(id, meta?.protocol, meta?.upstreamOrigin)),
            path.join(this.sessionsDir, relPathFor(id)),
            path.join(this.sessionsDir, flatFileNameFor(id)),
        );
        for (const file of candidates) {
            try {
                const st = statSync(file);
                return { size: st.size, mtimeMs: st.mtimeMs };
            } catch {
                // try next
            }
        }
        return null;
    }

    /** #3818: decoded-size proxy for budget arbitration of index-only
     *  sessions — the serialized record the JSON writer would emit, which
     *  is what readRawFileWithBytes measures for file-backed candidates
     *  (#2803: the budget is a RAM proxy, not a disk one).
     *  #6773 review: measure from the pure record projection, not the
     *  committing guardedBuild — the CCR generation guard throws for a
     *  cold session whose contentStore is not yet materialized (the
     *  request path materializes it via contentStoreOf, but the warm loop
     *  invokes the builder directly), so the catch returned
     *  MAX_SAFE_INTEGER and silently skipped every CCR-bearing session
     *  from pre-warming. buildRecordForSave is the same record guardedBuild
     *  returns on the normal path, without the commit side effect. */
    private estimateDecodedBytes(session: Session): number {
        try {
            return JSON.stringify(this.buildRecordForSave(session, this.liveStorageStamp)).length;
        } catch {
            return Number.MAX_SAFE_INTEGER;
        }
    }

    private mergeOriginalStores(stores: Array<MessageContentStore | null | undefined>): MessageContentStore | undefined {
        let merged: MessageContentStore | undefined;
        for (const store of stores) {
            if (store == null) continue;
            if (typeof store !== "object" || store.version !== 1 || !store.byHash || !store.byRef
                || typeof store.byHash !== "object" || typeof store.byRef !== "object"
                || Array.isArray(store.byHash) || Array.isArray(store.byRef)) throw new Error("malformed CCR originals store");
            merged ??= { version: 1, byHash: {}, byRef: {} };
            for (const [hash, text] of Object.entries(store.byHash)) {
                if (typeof text !== "string" || createHash("sha256").update(text, "utf8").digest("hex") !== hash) {
                    throw new Error("CCR original body has an invalid content hash");
                }
                if (Object.hasOwn(merged.byHash, hash) && merged.byHash[hash] !== text) throw new Error("conflicting CCR original body");
                merged.byHash[hash] = text;
            }
            for (const [ref, entry] of Object.entries(store.byRef)) {
                if (!entry || typeof entry !== "object" || typeof entry.hash !== "string"
                    || typeof entry.rawId !== "string" || !Object.hasOwn(store.byHash, entry.hash)) throw new Error("CCR reference has no valid original body");
                if (Object.hasOwn(merged.byRef, ref) && canonicalJson(merged.byRef[ref]) !== canonicalJson(entry)) throw new Error(`conflicting CCR original reference: ${ref}`);
                Object.defineProperty(merged.byRef, ref, { value: entry, enumerable: true, writable: true, configurable: true });
            }
        }
        return merged;
    }

    private migrationOriginals(file: string, embedded?: MessageContentStore, refs?: Session["state"]["messageRefs"]): MessageContentStore | undefined {
        const validateOwners = (originals: MessageContentStore | undefined): MessageContentStore | undefined => {
            for (const [ref, entry] of Object.entries(originals?.byRef ?? {})) {
                // Match the existing fork alias contract: pruned IDs retain
                // frozen original keys; still-mapped IDs must agree both ways.
                if (refs?.byRaw && Object.hasOwn(refs.byRaw, entry.rawId)
                    && (refs.byRaw[entry.rawId] !== ref || refs.byRef?.[ref] !== entry.rawId)) {
                    throw new Error(`CCR original reference owner conflicts with session: ${ref}`);
                }
            }
            return originals;
        };
        // #5485: legacy-mode sessions never reach the fold-time re-key, so their
        // originals can still sit under refs from before a renumbering. Apply the
        // same re-key here; the source files stay untouched.
        const rekeyed = (originals: MessageContentStore | undefined): MessageContentStore | undefined =>
            originals && refs?.byRaw ? restampContentStore(originals, refs.byRaw) : originals;
        const sidecar = file.endsWith(".fb.json")
            ? `${file.slice(0, -".fb.json".length)}.content-store.json`
            : file.replace(/\.json$/, ".content-store.json");
        let bytes: Buffer;
        try { bytes = readFileSync(sidecar); }
        catch (err) {
            if ((err as NodeJS.ErrnoException).code === "ENOENT") return validateOwners(rekeyed(this.mergeOriginalStores([embedded])));
            throw new Error("CCR originals sidecar cannot be read", { cause: err });
        }
        let parsed: MessageContentStore;
        try { parsed = JSON.parse(this.readCodec.decode(bytes)) as MessageContentStore; }
        catch (err) { throw new Error("CCR originals sidecar cannot be decoded", { cause: err }); }
        if (parsed == null) throw new Error("malformed CCR originals sidecar");
        return validateOwners(rekeyed(this.mergeOriginalStores([embedded, parsed])));
    }

    private mergeDurableOriginals(session: Session, disk: MessageContentStore | null): MessageContentStore | undefined {
        const resident = session.contentStore;
        if (session.contentStoreDirty === true && resident
            && Object.keys(resident.byRef).length === 0 && Object.keys(resident.byHash).length === 0) return resident;
        const basis = this.originalsBasis.get(session);
        if (basis) {
            for (const [ref, entry] of basis.refs) {
                if (!disk?.byRef[ref] || canonicalJson(disk.byRef[ref]) !== entry) {
                    throw new Error(`Index commit refused: CCR generation conflict at ${ref}`);
                }
            }
            for (const hash of basis.hashes) {
                if (!disk || !Object.hasOwn(disk.byHash, hash)) throw new Error("Index commit refused: CCR generation lost an original body");
            }
        } else if (disk) {
            for (const [ref, entry] of Object.entries(disk.byRef)) {
                if (!resident?.byRef[ref] || canonicalJson(resident.byRef[ref]) !== canonicalJson(entry)) {
                    throw new Error(`Index commit refused: unproven CCR generation at ${ref}`);
                }
            }
            for (const hash of Object.keys(disk.byHash)) {
                if (!resident || !Object.hasOwn(resident.byHash, hash)) throw new Error("Index commit refused: unproven CCR original body generation");
            }
        }
        const merged = this.mergeOriginalStores([disk, resident]);
        if (merged) {
            session.contentStore = merged;
            session.contentStoreDirty = true;
        }
        return merged;
    }

    private rememberOriginalsBasis(session: Session): void {
        const store = session.contentStore;
        this.originalsBasis.set(session, {
            refs: new Map(Object.entries(store?.byRef ?? {}).map(([ref, entry]) => [ref, canonicalJson(entry)])),
            hashes: new Set(Object.keys(store?.byHash ?? {})),
        });
    }

    private guardedBuild(session: Session): () => PersistedSession {
        // #2671: capture the storage-mode stamp EAGERLY, at enqueue time —
        // the kernel write chain may invoke the builder on a later tick than
        // the caller (serialized chains, #2674), and the stamp must describe
        // the mode under which the caller asked to persist, not whatever the
        // env says when a background chain happens to reach the build.
        // #3135 ③/#3818: "the mode under which the caller asked to persist"
        // is the INSTANCE's live stamp, not the raw knob — once full is the
        // default, a dead/absent sidecar (engine missing, 3-strike disable,
        // mkdir'd index.db path) means the record will only ever exist on
        // the JSON envelope, and the stamp must say legacy for that copy.
        const stamp = this.liveStorageStamp;
        return () => {
            const requireCommit = this.writerOffActive() || this.envelopeFrozen(session.id);
            if (requireCommit && !this.shadow) throw new Error("Index commit refused: unified storage unavailable");
            const settleCcr: Parameters<UnifiedShadow["record"]>[4] = requireCommit && this.shadow && !this.shadow.isAsyncBackend
                ? (current, counters) => {
                    if (counters && (session.stats.requests < counters.requests
                        || (session.stats.requests === counters.requests && session.state.nextBlockId < counters.nextBlockId))) {
                        throw new Error("Index commit refused: session generation advanced while preparing originals");
                    }
                    return this.mergeDurableOriginals(session, current);
                } : undefined;
            const record = this.buildRecordForSave(session, stamp);
            const disk = this.staleDiskPayload(record);
            if (disk === null) {
                // #3301: external-converter import payload rides exactly ONE
                // save into the unified index (first-open imports take the
                // importRecord path), then is consumed so steady saves keep
                // the delta fast path (#3133) instead of paying full
                // re-ingests forever. buildRecord omits it, so the disk file
                // never carries it.
                const payload = session.decompositionLog;
                // #2960 ⑤: the table holds the RAW tail (full fidelity); the
                // envelope keeps its bounded folded view for legacy readers.
                // ②a caveat: once foldResidentTail has folded the resident
                // tail (lastMessagesFolded), the in-memory copy is a bounded
                // RE-RENDER, not the live raw log — claiming rawness here
                // would let the equal-length watermark delta skip the
                // tail-pointer rebuild while the re-render reorders the
                // summary (first-render yields to the leading user message,
                // #2755), and the sampled digest would rightly flag drift.
                // The raw rows stay interned from the saves that saw them;
                // folded saves present the envelope render (no override),
                // which the delta path already routes to the full ingest.
                const tail = session.lastMessagesFolded !== true ? session.lastMessages : undefined;
                if (!this.egressProjectionFrozen(session)) {
                    this.shadow?.record(payload !== undefined ? { ...record, decompositionLog: payload } : record,
                        tail && tail.length > 0
                            ? { lastMessages: tail, lastMessagesFolded: session.lastMessagesFolded }
                            : undefined, session.contentStore ?? undefined, requireCommit, settleCcr);
                    if (settleCcr) {
                        this.rememberOriginalsBasis(session);
                        session.contentStoreDirty = false;
                    }
                }
                if (payload !== undefined) session.decompositionLog = undefined;
                this.noteOwnCommit(session.id, record);
                return record;
            }
            const now = Date.now();
            const last = this.staleWarnAt.get(record.id) ?? 0;
            if (now - last >= STALE_WARN_THROTTLE_MS) {
                this.staleWarnAt.set(record.id, now);
                this.log(
                    "warn",
                    `[persist] rejected stale snapshot for session ${record.id}: in-memory copy is older than the on-disk one (another bili instance holds newer state) — keeping disk state and converging in-memory state to it, so subsequent requests serve the fuller fold coverage instead of the stale view (#405/#2401)`,
                );
            }
            // #2401: the guard proved the disk record is strictly newer — but
            // only protecting DISK left this resident serving forever-stale
            // fold state (missing blocks' covered content re-entered the wire
            // unfolded and got re-billed until restart). Apply the disk record
            // to the live session so serving converges on the same newest-wins
            // arbitration the write side just used.
            this.convergeToDisk(session, disk);
            if (!this.egressProjectionFrozen(session)) {
                if (settleCcr && this.shadow) {
                    // #6773 review: convergence discards the in-memory state, so
                    // the stale in-memory originals are discarded with it — rebind
                    // from the index mirror (the newer generation we just converged
                    // to) and seed the basis so the guarded commit merges against
                    // it instead of refusing the unproven generation (a stale
                    // resident with no basis wedges every subsequent save until
                    // restart).
                    session.contentStore = this.shadow.getCcr(session.id, true) ?? undefined;
                    session.contentStoreDirty = false;
                    this.rememberOriginalsBasis(session);
                }
                this.shadow?.record(disk, undefined, undefined, requireCommit, settleCcr);
                if (settleCcr) {
                    this.rememberOriginalsBasis(session);
                    session.contentStoreDirty = false;
                }
            }
            // Rewrite the disk's own payload: content-identical no-op that
            // preserves the newer state while satisfying the write chain.
            this.noteOwnCommit(session.id, disk);
            return disk;
        };
    }

    /** #3049: record what THIS builder chain just committed (the record it
     *  returned — our fresh build, or the disk payload the guard made us
     *  adopt). The unified row was ingested from the same payload in the same
     *  closure, so token counters === row counters until any other writer
     *  commits. Called from inside the guardedBuild closure only.
     *  #3406: the LANDED-write stamp ("written") and the record's identity
     *  meta are carried across rebuilds — envelope-writing lanes re-stamp
     *  after their write lands (stampOwnWrite), and writerOff/index-only
     *  saves never touch the file, so the previous stamp stays valid. */
    private noteOwnCommit(id: string, committed: PersistedSession): void {
        const prev = this.ownCommit.get(id);
        this.ownCommit.set(id, {
            requests: committed.stats?.requests ?? committed.requests ?? 0,
            nextBlockId: committed.state?.nextBlockId ?? 0,
            builtAtMs: Date.now(),
            written: prev?.written,
            // #5805: index-only lanes produce no write stamp — record the
            // envelope's stat as of this build instead (see ownershipFastPath).
            writerOffFile: this.writerOffActive() || this.envelopeFrozen(id)
                ? this.envelopeFileKey(id, committed.meta ?? prev?.meta)
                : undefined,
            meta: committed.meta
                ? { protocol: committed.meta.protocol, upstreamOrigin: committed.meta.upstreamOrigin }
                : prev?.meta,
        });
        try {
            this.sessionCommitListener?.(id);
        } catch {
            // observability hook — a failure must never break the save chain
        }
    }

    /** #3406: stamp the envelope's post-write stat into the ownership token —
     *  the proof that OUR bytes are the ones on disk right now, replacing the
     *  #3286 build-time grace window. Called ONLY after a write has LANDED —
     *  the explicit writeNow resolved, the host-debounced save fired through
     *  writeNow, or flushSync reported ok. A missing file (null stat) or a
     *  write failure leaves the token unstamped, which ownershipFastPath
     *  treats as unproven → full read. */
    private stampOwnWrite(id: string): void {
        const token = this.ownCommit.get(id);
        if (!token) return;
        const stat = this.statEnvelope(id, token.meta);
        if (!stat) return;
        token.written = stat;
    }

    /** #2401: read-side convergence. Replace the live session's persisted
     *  surfaces with the newer disk record, in place (the object identity is
     *  load-bearing — request handlers and the pool map hold references to
     *  THIS object). The client/agent re-sends full history on the next
     *  request in BOTH compression modes, so any in-turn progress made on the
     *  losing lineage is re-derived from the resend; worst case costs one
     *  extra compression round-trip. Deliberately NOT copied: contentStore
     *  (separate-file lifecycle — degrades to retrieve misses, never crashes),
     *  runtime-only fields (inFlight, pendingRetrievals handled below,
     *  restored, lockChain), and metadata (kept local; re-stamped per request
     *  where it matters). */
    private convergeToDisk(session: Session, disk: PersistedSession): void {
        const fresh = buildSession(disk);
        const droppedRetrievals = session.pendingRetrievals.length;
        session.state = fresh.state;
        session.blockContents = fresh.blockContents;
        session.stats = fresh.stats;
        // #2960 ⑤: a tailless disk record never clears the in-memory tail —
        // the envelope tail is a bounded snapshot of THIS session's live tail
        // (or was skipped by a full-mode writer), so the in-memory copy is
        // never older than what the disk copy carries.
        session.lastMessages = fresh.lastMessages ?? session.lastMessages;
        session.lastMessagesFolded = fresh.lastMessages !== undefined ? fresh.lastMessagesFolded : session.lastMessagesFolded;
        session.pluginSnapshot = fresh.pluginSnapshot;
        session.decompositionLog = fresh.decompositionLog ?? session.decompositionLog;
        session.lastSeen = fresh.lastSeen;
        if (!session.meta.protocol && fresh.meta.protocol) session.meta.protocol = fresh.meta.protocol;
        if (!session.meta.upstreamOrigin && fresh.meta.upstreamOrigin) session.meta.upstreamOrigin = fresh.meta.upstreamOrigin;
        if (!session.meta.label && fresh.meta.label) session.meta.label = fresh.meta.label;
        // Queued injections reference refs of the replaced lineage — drop them
        // the way a full rebase does (#1343 rationale) instead of misattributing
        // the expected loss as a proxy-restart drop later.
        session.pendingRetrievals.length = 0;
        delete session.metadata.ccrUndelivered;
        delete session.metadata.ccrDropNotes;
        if (droppedRetrievals > 0) {
            this.log("warn", `[persist] ${session.id}: dropped ${droppedRetrievals} queued retrieval(s) during state convergence to the newer disk record (#2401)`);
        }
        markDirty(session);
    }

    /** Schedule a debounced write for a session. Multiple calls within the
     *  window coalesce; the record is built at WRITE time, so the freshest
     *  session state is persisted. Safe to call on the hot path. No-op if
     *  disabled.
     *  #3406: the debounce is host-owned (saveTimers/saveBuilders) — timer
     *  semantics mirror the kernel store's (first call arms, later calls swap
     *  the builder only, unref'd) — but the firing write lands through
     *  store.writeNow AND gets stamped (stampOwnWrite), which the kernel's
     *  internal debounce could not do: every per-turn save then proved its
     *  bytes on disk and the ownership fast path stayed live. */
    /** #5408: rate-limited ERROR for a save routed index-only because THIS
     *  process froze the session's envelope writes after digest-drift
     *  escalation. Before this, a frozen session saved silently for hours —
     *  the freeze was only discoverable by grepping old drift lines. */
    private noteFrozenSkip(sessionId: string, route: string): void {
        const now = Date.now();
        const last = this.frozenNoticeAt.get(sessionId) ?? 0;
        if (now - last < FROZEN_SKIP_NOTICE_COOLDOWN_MS) return;
        this.frozenNoticeAt.set(sessionId, now);
        const info = this.shadow?.envelopeFrozenInfo(sessionId);
        const since = info ? new Date(info.sinceMs).toISOString() : "?";
        loggerLog("error", `[persist] ${sessionId}: skipping ${route} envelope save — JSON envelope writes FROZEN since ${since} (digest-drift escalation #4323); the unified store keeps receiving the save and compression continues from the in-memory view, but the two copies are NOT converging — see the [storage] DIGEST DRIFT lines for the divergence diagnosis (#5408)`);
    }

    /** #7474 P2 (ruling 7439, proposal comment-19805485): the egress-on
     *  session's transcript authority lives in the op log
     *  (egress_state/egress_flow), so the per-turn unified-index ingest — the
     *  O(ledger) double bookkeeping behind the 2s→5.7s @10w-row steady RT
     *  (#7474) — stops: the messages projection is FROZEN and rebuilt lazily
     *  by the first legacy FULL ingest after the plane rolls back (the rollback
     *  turn resends full client history, the delta probe misses, the full path
     *  re-interns everything). Gated on the LIVE plane flag so a mid-process
     *  rollback resumes normal ingest at once. The JSON envelope (where
     *  active) keeps flowing — only the unified legs are skipped. */
    private egressProjectionFrozen(session: Session): boolean {
        return session.metadata?.["egressAuthority"] === true && egressPlaneGateOn();
    }

    /** #3397 (PR #6326): durability-before-render — make a session's unified-index
     *  rows durable SYNCHRONOUSLY (the small SQLite ingest) WITHOUT writing the
     *  JSON envelope. The incremental lane calls this the instant a turn's
     *  response has fully left, so the refs the model just saw are on disk before
     *  the debounced envelope save (#5155) settles. A crash in that window no
     *  longer leaves rendered refs unbacked (the #3397 orphaned-generation gap
     *  that made long sessions cite refs the gate rejects as "above the highest
     *  allocated ref"). The large JSON envelope stays debounced — only the small
     *  row ingest moves ahead of it. Mirrors the debounced path's ingest legs
     *  (stale-disk guard + rawTail + live CCR + noteOwnCommit), minus the
     *  envelope write and its landing stamp. */
    ingestRowsNow(session: Session): void {
        if (!this.shadow) return; // legacy-only (no unified index) — nothing to back
        if (this.egressProjectionFrozen(session)) return; // #7474 P2: op log is the authority
        try {
            const stamp = this.liveStorageStamp;
            const record = this.buildRecordForSave(session, stamp);
            const disk = this.staleDiskPayload(record);
            if (disk !== null) {
                // #2401/#405: disk is strictly newer — converge + ingest the disk view
                // (same as the debounced path, minus the envelope rewrite). Log the same
                // "rejected stale snapshot" line (throttled identically) so the
                // multi-instance guard stays observable when this durability pass
                // converges before the debounced save gets to it.
                const now = Date.now();
                const last = this.staleWarnAt.get(record.id) ?? 0;
                if (now - last >= STALE_WARN_THROTTLE_MS) {
                    this.staleWarnAt.set(record.id, now);
                    this.log(
                        "warn",
                        `[persist] rejected stale snapshot for session ${record.id} (durability-before-render): in-memory copy is older than the on-disk one (another bili instance holds newer state) — keeping disk state and converging in-memory state to it, so subsequent requests serve the fuller fold coverage instead of the stale view (#405/#2401)`,
                    );
                }
                this.convergeToDisk(session, disk);
                this.shadow.record(disk);
                this.noteOwnCommit(session.id, disk);
                this.armDurabilitySkip(session, disk); // #6780 P0: the disk view is what is durable now
                return;
            }
            const payload = session.decompositionLog;
            if (payload !== undefined) session.decompositionLog = undefined;
            const tail = session.lastMessagesFolded !== true ? session.lastMessages : undefined;
            this.shadow.record(payload !== undefined ? { ...record, decompositionLog: payload } : record,
                tail && tail.length > 0
                    ? { lastMessages: tail, lastMessagesFolded: session.lastMessagesFolded }
                    : undefined, session.contentStore ?? undefined);
            this.noteOwnCommit(session.id, record);
            this.armDurabilitySkip(session, record); // #6780 P0: arm the same-tick dedup for prepare's markDirty
        } catch (err) {
            this.log("warn", `[persist] ingestRowsNow failed for ${session.id}: ${String(err)} — the debounced save retries the full path`);
        }
    }

    /** #6780 P0: record that `record` (just ingested by ingestRowsNow) is
     *  exactly the session's current state, so the writer-off coalesced
     *  build armed by this tick's prepare markDirty can skip its duplicate
     *  heavy legs. Validated against LIVE state at run time — see
     *  scheduleSave's writerOff branch for the gate. */
    private armDurabilitySkip(session: Session, record: PersistedSession): void {
        this.durabilityArms.set(session.id, {
            epoch: session.revisionEpoch ?? 0,
            messagesRef: session.lastMessages,
            metadata: record.metadata ?? {},
            // buildRecordForSave already ran above (its
            // publicSnapshotStoredRefs mutation is idempotent), so this
            // fingerprint is stable as long as nothing else touches the
            // metadata before the coalesced build runs.
            metadataFp: JSON.stringify(session.metadata),
        });
    }

    scheduleSave(session: Session): void {
        // #5608-D: a committed fold IS the session's next legitimate
        // cache-breaking boundary — run the deferred #4316 citation-space
        // alignment HERE, before saveContentStore/guardedBuild serialize
        // anything (the content-store re-key happens inside and must land in
        // the same write). Cold-load alignment retired: see loadSync note.
        this.consumePendingLedgerAlign(session);
        if (!this.saveContentStore(session)) {
            // #6793-review: this save will not run — drop the #6780 arm so it
            // cannot pin this session's lastMessages + metadata fingerprint
            // in memory forever (leak on eviction).
            this.durabilityArms.delete(session.id);
            return;
        }
        const frozen = this.envelopeFrozen(session.id);
        if (this.writerOffActive() || frozen || this.egressProjectionFrozen(session)) {
            if (frozen) this.noteFrozenSkip(session.id, "scheduled");
            // Phase 3 (#2960): index-only persistence — the builder closure
            // runs the sidecar ingest (raw tail + live CCR) and the stale-disk
            // guard; no envelope write is armed, so no debounce is needed.
            // #3133: coalesce same-tick markDirty storms into ONE build — the
            // builder reads session state at run time, so the batched run
            // persists the freshest view (nothing between now and the
            // microtask can be lost: it re-arms through this same path).
            if (this.writerOffPending.has(session.id)) return;
            const run = (): void => {
                this.writerOffPending.delete(session.id);
                // #4788 D2: prove what THIS build covers BEFORE it starts —
                // the closure reads live state at run time; newer mutations
                // can only ride along, never be missing, so the spill gate's
                // equality check against the CURRENT epoch stays conservative.
                const proofRevision = session.revisionEpoch;
                // #6780 P0: the pre-forward durability ingest (#6326) already ran
                // earlier this tick from the same prepare and ingested this exact
                // state. If nothing changed since — the epoch moved by exactly
                // prepare's own markDirty (markDirty is the mutation chokepoint),
                // the same lastMessages array is live (a re-snapshot does not
                // bump the epoch), no new decomposition payload, no CCR re-key,
                // no pending ledger align, and the metadata bytes are untouched —
                // the full rebuild + full delta-ingest below is a pure no-op
                // that still pays the three-table full reads, the whole-record
                // serialization and a second commit round-trip. Skip the heavy
                // legs; the settle protocol below runs unchanged on the armed
                // fingerprint. Any mismatch takes the full build (the arm is a
                // hint, never a commitment).
                const armed = this.durabilityArms.get(session.id);
                const durabilitySkip = armed !== undefined &&
                    (session.revisionEpoch ?? 0) === armed.epoch + 1 &&
                    session.lastMessages === armed.messagesRef &&
                    session.decompositionLog === undefined &&
                    !session.contentStoreDirty &&
                    session.pendingLedgerAlign === undefined &&
                    JSON.stringify(session.metadata) === armed.metadataFp;
                // #6780 P0 (review F2): single-shot arm — this run made the
                // decision; the arm must not survive to justify a skip for a
                // LATER save (a stale arm could match any later epoch exactly
                // one beyond the one it was armed at). The next ingestRowsNow
                // re-arms if its state is durable.
                this.durabilityArms.delete(session.id);
                let settledOk = false;
                try {
                    const recMeta = durabilitySkip && armed
                        ? armed.metadata
                        : this.guardedBuild(session)().metadata ?? {};
                    this.maybeCutForkBase(session);
                    this.noteMetaFp(session.id, recMeta); // #5506: index-only build landed
                    // #4788 D2: the index-only build landed synchronously —
                    // run the same settle protocol as a kernel-write land
                    // (invariant #5: this routing path gets equivalent
                    // drop behavior, gated identically). The JSON-envelope
                    // safety valve for a mid-build disable (#3135 ①) was
                    // removed together with the 3-strike breaker itself
                    // (2026-10-30 owner policy: index writes are never
                    // abandoned, jsonWriter=off accepts index-only persistence).
                    if (this.egressProjectionFrozen(session)) {
                        // #7474 P2 (ruling 7439): the build above did NOT land
                        // in the unified store (op-log authority) — do not
                        // stamp it as durable: the durableRevision gate is what
                        // authorizes the droppable-field discharge to
                        // reconstruct thinned fields FROM that store, and for
                        // this session that store holds nothing to read back.
                        this.lastSaveLanded.set(session.id, true);
                    } else {
                        this.noteDurable(session.id, proofRevision);
                        this.lastSaveLanded.set(session.id, true);
                        this.runIdleSpillIfIdle(session.id);
                    }
                    settledOk = true;
                    // #3818 writerOff safety valve REMOVED (#4216/#4242):
                    // the orphan/reap shape is now representable — its
                    // contents ride sessions.orphans_json in the same
                    // transaction as everything else, so writerOff's contract
                    // ("the index can represent everything I write") holds
                    // without a JSON-envelope escape hatch.
                } catch (err) {
                    // Kernel-store never-throw save discipline: an uncaughtException
                    // escaping this microtask is fatal in embedded/plugin hosts
                    // without process-level handlers; the next markDirty retries.
                    this.log("error", `[persist] writerOff coalesced build failed for ${session.id}: ${String(err)}`);
                } finally {
                    this.drainFlushWaiters(session.id, settledOk);
                }
            };
            this.writerOffPending.set(session.id, run);
            queueMicrotask(() => {
                if (this.writerOffPending.get(session.id) === run) run();
            });
            return;
        }
        // #6793-review: the durability arm is only consulted by the writer-off
        // coalesced run above. The debounced path always builds the full record
        // and never reads the arm — clear it here, otherwise an armed-but-
        // debounced save (JSON-writer process) leaks one arm (pinning
        // lastMessages + a metadata snapshot) per evicted session.
        this.durabilityArms.delete(session.id);
        if (!this.enabled) return;
        this.tryRecoverSidecar(); // #5188: dirty activity is the "still wanted" signal for a lost sidecar
        const id = session.id;
        // #5506: wrap so the settle handler can fingerprint what THIS armed
        // save built (the builder runs inside the kernel chain, out of reach
        // of the .then — only this slot observes its output).
        const guarded = this.guardedBuild(session);
        const armed: { build: () => PersistedSession; rec: PersistedSession | null } = {
            build: () => { const r = guarded(); armed.rec = r; return r; },
            rec: null,
        };
        this.saveBuilders.set(id, armed);
        const existing = this.saveTimers.get(id);
        if (existing) return;
        const timer = setTimeout(() => {
            this.saveTimers.delete(id);
            const armed = this.saveBuilders.get(id);
            this.saveBuilders.delete(id);
            if (!armed) return;
            // #4788 D2: prove what THIS write covers BEFORE the chain starts
            // building (the closure reads live state at chain-run time; newer
            // mutations can only ride along — the spill gate's equality check
            // against the CURRENT epoch stays conservative). peekSession: the
            // debounced path does not keep the Session object itself.
            const proofRevision = peekSession(id)?.revisionEpoch;
            // Errors are logged inside the kernel write chain; swallowing here
            // keeps a failed timer write from becoming an unhandledRejection.
            this.saveWritesInFlight.add(id);
            void this.withPreoomSnapshot(id, peekSession(id)?.meta, () => this.store.writeNow(id, armed.build)).then(() => {
                this.stampOwnWrite(id); // #3406: the write LANDED — prove our bytes are on disk
                if (armed.rec) this.noteMetaFp(id, armed.rec.metadata ?? {}); // #5506: debounced save landed
                this.noteDurable(id, proofRevision);
                this.lastSaveLanded.set(id, true);
                // #4788 D2: discharge the droppable fields once the debounced
                // save has actually settled — before this PR the trio sat on
                // landed writes that fired MID-request (#4788), where it saw
                // inFlight>0 and skipped everything. Each drop re-checks
                // inFlight itself; the request-end boundary (spillBetweenTurns)
                // gives the same discharge at every turn edge.
                this.runIdleSpillIfIdle(id);
            }).catch(() => {
                this.lastSaveLanded.set(id, false);
            }).finally(() => {
                this.saveWritesInFlight.delete(id);
                // #5155/#4788 D2: settle waiters even on failure — waiting on a
                // flush must never wedge a caller past a failed write (the next
                // turn re-arms the whole path anyway). The verdict tells spill
                // callers whether a landing proof actually exists.
                this.drainFlushWaiters(id, this.lastSaveLanded.get(id) === true);
            });
        }, this.debounceMs);
        // #4788: the debounce timer is host-owned periodic upkeep and must not
        // pin a process open on its own -- so it is unref'd. But `afterNextFlush`
        // makes it a HOST: a caller that awaits a verdict has no other handle
        // guaranteed to fire, and an unref'd timer is not a reason for Node to
        // stay alive. Awaiting then exits the loop with the promise unresolved
        // (`Promise resolution is still pending but the event loop has already
        // resolved`). Keep the timer referenced exactly while someone waits.
        if (!this.flushWaiters.has(id)) timer.unref?.();
        this.saveTimers.set(id, timer);
    }

    /** #5155/#4788 D2: resolves once everything currently queued or in flight
     *  for this session has settled on the kernel write chain — true only when
     *  every settle carried a landing proof. Resolves immediately when nothing
     *  is armed and nothing is mid-write. Used by callers that need a "the
     *  row has landed" signal without paying for a synchronous writeNow, and by
     *  the #4788 between-turns spill gate which must never thin resident state
     *  behind a missing/failed write. */
    async afterNextFlush(sessionId: string): Promise<boolean> {
        if (!this.saveTimers.has(sessionId)
            && !this.writerOffPending.has(sessionId)
            && !this.saveWritesInFlight.has(sessionId)) {
            return true;
        }
        return await new Promise<boolean>((resolve) => {
            const ws = this.flushWaiters.get(sessionId) ?? [];
            ws.push((ok: boolean): void => { resolve(ok); });
            this.flushWaiters.set(sessionId, ws);
            // #4788: the timer was armed unref'd (no waiter existed then). The
            // waiter now holds the promise open, so the timer must hold the loop
            // open too -- otherwise the process drains and the verdict is lost.
            this.saveTimers.get(sessionId)?.ref?.();
        });
    }

    private drainFlushWaiters(sessionId: string, ok: boolean): void {
        const ws = this.flushWaiters.get(sessionId);
        if (!ws) return;
        this.flushWaiters.delete(sessionId);
        for (const w of ws) {
            try {
                w(ok);
            } catch {
                // verdict callbacks cannot usefully fail; never let one
                // breaker take down the flush chain
            }
        }
    }

    /** #4788 D2/D1-A: the request-end-boundary spill — handle.ts's request
     *  finally block calls this FIRE-AND-FORGET after releaseInFlight, i.e. in
     *  the gap between requests: the same "only drop between requests"
     *  invariant the post-save drops observe (handoff replies keep object
     *  identity sentinels — see handoff-response.ts — so dropping while some
     *  request still references session state would corrupt them). Safety
     *  chain; every link fails closed and skips the drop silently:
     *   1. afterNextFlush → true: everything armed or mid-write settled WITH a
     *      landing proof (any failed settle or missing proof vetoes),
     *   2. inFlight == 0 re-checked after the await,
     *   3. durableRevision === live revisionEpoch: the disk copy provably
     *      covers the EXACT current state, so each dropped field is
     *      transparently rebuildable from disk by its narrow-read loader
     *      (invariants #4/#7: media stays on the disk-only path, metadata
     *      stays a small proxy).
     *  D1-A hard cap: exceeding BILI_SESSION_RESIDENT_HARD_MAX_BYTES forces
     *  this same discharge even for sessions exempt from pool eviction and
     *  warns once per 60 s. The non-droppable remainder (state/transient) is
     *  out of scope here — state is hot every turn; transient is a separate
     *  TODO(owner). The content store became droppable in phase 2
     *  (dropResidentContentStore). Errors are swallowed by design: this is idle
     *  upkeep at a request boundary, never caller-critical. */
    async spillBetweenTurns(session: Session): Promise<void> {
        if (session.inFlight > 0) return;
        let landed: boolean;
        try {
            landed = await this.afterNextFlush(session.id);
        } catch {
            return;
        }
        if (!landed) return;
        if (session.inFlight > 0) return; // re-check across the await
        const cap = sessionResidentHardMaxBytes();
        if (cap > 0 && sessionWeight(session) > cap) {
            const now = Date.now();
            if (now - (this.capWarnAt.get(session.id) ?? 0) >= 60_000) {
                this.capWarnAt.set(session.id, now);
                this.log("warn", `[persist] ${session.id}: resident estimate ${sessionWeight(session)} B exceeds the per-session hard cap ${cap} B (#4788 D1-A) — discharging droppable fields back to disk now, including pool-exempt sessions; remainder (state/transient) is non-droppable`);
            }
        }
        this.runIdleSpill(session);
    }

    /** #4788 D2: post-settle discharge shared by every save-settle path
     *  (debounce timer fire, writerOff microtask, public writeNow, flushSync,
     *  spillBetweenTurns) — the single implementation of the droppable-field
     *  gate, so invariant #5 (index-only paths get equivalent drops) holds by
     *  construction. No-op while another request is in flight or while the
     *  disk proof lags the live revision. */
    private runIdleSpillIfIdle(id: string): void {
        const s = peekSession(id);
        if (!s || s.inFlight > 0) return;
        this.runIdleSpill(s);
    }

    private runIdleSpill(session: Session): void {
        if (session.inFlight > 0) return;
        // Disk-proof gate: durableRevision EQUAL to the live epoch means every
        // markDirty since the last disk proof has itself landed, so all four
        // fields are reconstructable from disk via their narrow-read loaders;
        // anything newer keeps them resident until its own save settles.
        // (convergeToDisk and the drop internals are untouched — invariant #3:
        // stampOwnWrite always precedes any drop, as here.)
        if (this.durableRevision.get(session.id) !== (session.revisionEpoch ?? 0)) return;
        this.foldResidentTail(session);
        this.dropResidentBlockContents(session);
        this.dropResidentMetadata(session);
        this.dropResidentContentStore(session);
    }

    /** #4788 D2/D1-A: stamp that the disk copy of id now covers the given
     *  revisionEpoch. Callers capture the epoch BEFORE the write/load that
     *  proves it — build closures read live state at run time, so anything
     *  newer may only ride along, never be missing; the gate's equality check
     *  against the CURRENT epoch makes the whole scheme conservative. */
    private noteDurable(id: string, revisionEpoch: number | undefined): void {
        this.durableRevision.set(id, revisionEpoch ?? 0);
    }

    /** Asynchronously persist a session right now (skips the debounce). Throws
     *  on write failure so callers can react (e.g. avoid evicting).
     *
     *  #3406 item 5 — concurrent writeNow on ONE session cannot lose updates,
     *  by construction (verified by tests/issue3406-writenow-concurrent.test.ts):
     *  the kernel store serializes per-id writeNow through its writeChains
     *  (kernel/src/persist/store.ts), and the guardedBuild closure defers
     *  buildRecord(session) to CHAIN-RUN time against the LIVE session — so
     *  each queued write persists the state as of its own turn, never a
     *  snapshot captured at enqueue time. The later writer therefore always
     *  commits a snapshot at least as fresh as anything before it; a mutation
     *  landing between two concurrent calls shows up in BOTH commits. The
     *  writerOff branch below is fully synchronous (no await between the
     *  check and the build), so concurrent callers there cannot interleave
     *  either. Do NOT regress this by eager-snapshotting the record here. */
    async writeNow(session: Session): Promise<void> {
        this.consumePendingLedgerAlign(session); // #5608-D: before any serialization
        if (!this.saveContentStore(session)) {
            // #6793-review: see scheduleSave — the arm is useless without a
            // writer-off coalesced run; clear it before propagating.
            this.durabilityArms.delete(session.id);
            throw new Error(`Originals were not saved for ${session.id}`);
        }
        const frozen = this.envelopeFrozen(session.id);
        if (this.writerOffActive() || frozen || this.egressProjectionFrozen(session)) {
            if (frozen) this.noteFrozenSkip(session.id, "writeNow");
            // #3133: drop the armed microtask (token mismatch below) — this
            // sync build subsumes it; later mutations re-arm on their own.
            this.writerOffPending.delete(session.id);
            const proofRevision = session.revisionEpoch; // #4788 D2: capture BEFORE the sync build
            const rec = this.guardedBuild(session)();
            this.maybeCutForkBase(session);
            this.noteMetaFp(session.id, rec.metadata ?? {}); // #5506: index-only build landed
            if (!this.egressProjectionFrozen(session)) {
                this.noteDurable(session.id, proofRevision); // #4788 D2: index-only build landed
                this.lastSaveLanded.set(session.id, true);
                this.foldResidentTail(session);
                this.dropResidentBlockContents(session);
                this.dropResidentMetadata(session);
                this.dropResidentContentStore(session);
            } else {
                // #7474 P2 (ruling 7439): the build above deliberately did NOT
                // land in the unified store (the op log is the transcript
                // authority), so the droppable-field discharge — which
                // reconstructs thinned fields FROM that store — must not run:
                // a thinned resident metadata/block-content would 502 on the
                // next turn's re-materialization (#4788 D2). The session keeps
                // its full residency for its lifetime; the flow table already
                // holds the same bytes on disk.
                this.lastSaveLanded.set(session.id, true);
            }
            return;
        }
        // #6793-review: full-build path (store.writeNow) never consults the
        // durability arm — clear it so it cannot pin state after eviction.
        this.durabilityArms.delete(session.id);
        const proofRevision = session.revisionEpoch; // #4788 D2: capture BEFORE the chain builds
        this.saveWritesInFlight.add(session.id);
        const rec: { v: PersistedSession | null } = { v: null };
        try {
            await this.withPreoomSnapshot(session.id, session.meta, () => this.store.writeNow(session.id, () => { const r = this.guardedBuild(session)(); rec.v = r; return r; }));
        } catch (err) {
            this.saveWritesInFlight.delete(session.id);
            throw err;
        }
        this.stampOwnWrite(session.id); // #3406: the write LANDED — prove our bytes are on disk
        if (rec.v) this.noteMetaFp(session.id, rec.v.metadata ?? {}); // #5506: immediate save landed
        this.maybeCutForkBase(session);
        this.noteDurable(session.id, proofRevision);
        this.lastSaveLanded.set(session.id, true);
        this.foldResidentTail(session);
        this.dropResidentBlockContents(session);
        this.dropResidentMetadata(session);
        this.dropResidentContentStore(session);
        this.drainFlushWaiters(session.id, true);
    }

    /** #5874 P2-final: the IN-REQUEST snapshot application — persist the
     *  session's current canonical state right now (single store transaction
     *  through writeNow: legacy tables AND the snapshot plane via
     *  snapShadowSync), so the egress stage of the SAME request reads a plane
     *  that already contains this turn (chain: raw → wire→core → kernel
     *  rewrite → snapshot write → egress rewrite → egress). Before this the
     *  plane write waited for the post-response debounce, so egress always
     *  saw the plane one tick behind and re-stitched the live tail from the
     *  client resend at the seam.
     *
     *  Never throws — a failed flush leaves the round on the legacy egress
     *  path (the seam walk carries it) and the debounced retry is untouched.
     *  On success the armed debounce is settled: our live build already
     *  covers every mutation up to the epoch it captured, so the pending
     *  timer is dropped (its build would be a byte-identical no-op); a
     *  mutation that landed DURING the write's chain-run window re-arms via
     *  the caller's end-of-prepare markDirty (the returned epoch lets it
     *  distinguish "already saved" from "new state since").
     *  @returns { ok: write landed, epoch: revisionEpoch captured BEFORE the
     *  write (compare against session.revisionEpoch afterwards). */
    async flushSessionNow(session: Session): Promise<{ ok: boolean; epoch: number | undefined }> {
        const epoch = session.revisionEpoch;
        try {
            await this.writeNow(session);
        } catch (err) {
            this.log("warn", `[persist] ${session.id}: in-request snapshot flush failed (round stays on the legacy egress path): ${String(err).slice(0, 200)}`);
            return { ok: false, epoch };
        }
        if ((session.revisionEpoch ?? 0) !== (epoch ?? 0)) {
            // Newer mutation landed during the chain-run window — keep the
            // debounce alive for it (re-arm; the pending timer already covers
            // it when the timer still exists).
            this.scheduleSave(session);
        } else {
            const t = this.saveTimers.get(session.id);
            if (t) {
                clearTimeout(t);
                this.saveTimers.delete(session.id);
            }
            this.saveBuilders.delete(session.id);
            this.writerOffPending.delete(session.id);
            this.runIdleSpillIfIdle(session.id);
        }
        return { ok: true, epoch };
    }

    /** #5874 P2-final: lane-facing wrapper — a missing or PARTIAL store (test
     *  stubs that answer only the accessors under test) degrades to "not
     *  flushed" instead of throwing into the lane's kernel-fail catch. */
    static async flushOrSkip(session: Session): Promise<{ ok: boolean; epoch: number | undefined }> {
        const st = getStore();
        if (!st || typeof st.flushSessionNow !== "function") return { ok: false, epoch: session.revisionEpoch };
        return st.flushSessionNow(session);
    }

    /** #3050 R3 ②a: once a save has captured the raw tail (envelope + the
     *  unified messages table via the ⑤ rawTail override), an idle session
     *  keeps only the bounded folded view resident — the exact shape a
     *  restart restores (buildSession stamps lastMessagesFolded). Mid-turn
     *  saves (inFlight > 0) keep the raw tail: the live turn may still read
     *  it, and snapshotMessages re-arms the raw copy on the next request. */
    private foldResidentTail(session: Session): void {
        if (session.inFlight > 0) return;
        const raw = session.lastMessages;
        if (!raw || raw.length === 0) return;
        session.lastMessages = boundedFoldedSnapshot(session);
        session.lastMessagesFolded = true;
    }

    /** #5506: the EXACT metadata shape buildRecord persists ({...live,
     *  biliVersion, storageMode}) — the fold gate must compare like-for-like:
     *  the proven disk bytes carry the version/mode stamps the live object
     *  lacks, so fingerprinting the bare live object would never match.
     *  storageMode MUST be this instance's liveStorageStamp — the very value
     *  guardedBuild stamps into every record — not the process-wide
     *  effectiveFileStorageMode(): with several store instances alive (tests,
     *  or a lane switch mid-process) the process peek can point at ANOTHER
     *  instance's mode and the fingerprints could never agree. */
    private persistedMetadataView(session: Session): Record<string, unknown> {
        return { ...(session.metadata as Record<string, unknown>), biliVersion: VERSION, storageMode: this.liveStorageStamp };
    }

    /** #5805: the persisted-shape metadata fingerprint is consumed by exactly
     *  one gate — dropResidentMetadata's #5506 fold proof — and index-only
     *  persistence never folds that field (there is no envelope copy to
     *  re-materialize from). Hashing the whole metadata record with SHA-256 on
     *  every save is therefore dead weight in that lane; both stay in step
     *  here so a lane flip can never leave the fold gate comparing a stale
     *  proof. */
    private noteMetaFp(id: string, metadata: Record<string, unknown>): void {
        if (this.writerOffActive()) return;
        this.committedMetaFp.set(id, this.metaFingerprint(metadata));
    }

    /** #5506: stable identity of a persisted-shape metadata view — JSON-normalized
     *  (dates → strings, undefined dropped: mirrors what persistence does) then
     *  key-sorted canonicalized (field order must not matter across a disk
     *  round-trip). An unserializable view yields a unique sentinel so the gate
     *  fails CLOSED (skip the fold), never open. */
    private metaFingerprint(view: Record<string, unknown>): string {
        try {
            return createHash("sha256").update(canonicalJson(JSON.parse(JSON.stringify(view))), "utf8").digest("hex");
        } catch {
            return "\u0000unhashable-" + Math.random().toString(36).slice(2);
        }
    }

    /** #3050 R3 ②c: after a successful save, an idle session's metadata
     *  record (fold anchors, cache ledger, lineage — the reconciliation
     *  bookkeeping that dominates long sessions) folds to a transparent
     *  lazy proxy; any access re-materializes the persisted shape (the
     *  exact record a restart would restore). Same refusal semantics as
     *  ②b: an unrecoverable drop throws instead of going empty. */
    private dropResidentMetadata(session: Session): void {
        // #5805: an index-only save never writes the envelope, so the lazy
        // proxies below can only re-materialize from a copy OLDER than memory
        // (or from the unified index at full cost) — dropping here buys no
        // safety and costs a re-read on every subsequent turn. Stay resident.
        if (this.writerOffActive() || session.inFlight > 0 || !this.enabled) return;
        if (isDroppedMetadata(session.metadata)) return;
        if (Object.keys(session.metadata).length === 0) return;
        // #5506: fold ONLY when the disk copy provably carries these exact
        // bytes — the proxy below re-materializes from disk alone, so any
        // unsaved mutation (a direct write without markDirty, which bumps no
        // revision and defeats the durableRevision equality gate upstream)
        // would be silently orphaned by the fold. Divergence or no local
        // proof yet keeps the record resident until a save carries it.
        const proven = this.committedMetaFp.get(session.id);
        if (proven === undefined || proven !== this.metaFingerprint(this.persistedMetadataView(session))) return;
        // Hand-built sessions (tests, seeds) may carry no meta — the lazy
        // loader degrades to the id-only lookup, same as a protocol-less file.
        const meta = session.meta ?? undefined;
        // #4739: one narrow read per field instead of a full-session rebuild.
        session.metadata = lazyMetadata(session.id, { protocol: meta?.protocol, upstreamOrigin: meta?.upstreamOrigin }, (id, m) => {
            return this.loadResidentFields(id, m, { metadata: true })?.metadata ?? null;
        });
    }

    /** #3050 R3 ②b: after a successful save, an idle session's block
     *  contents fold away too — the envelope (or the unified index) is the
     *  authoritative copy, and the next touch re-materializes through the
     *  store-bound loader (one disk read per burst). Mid-turn saves keep the
     *  resident set; sessions that never persisted keep their plain map. */
    private dropResidentBlockContents(session: Session): void {
        // #5805: same index-only rule as dropResidentMetadata — the envelope
        // this proxy would read back from is stale by construction.
        if (this.writerOffActive() || session.inFlight > 0 || !this.enabled) return;
        const existing = session.blockContents;
        if (existing instanceof LazyBlockContents) {
            existing.drop();
            return;
        }
        if (existing.size === 0) return;
        // #4739: one narrow read per field instead of a full-session rebuild.
        const lazy = new LazyBlockContents(session.id, { protocol: session.meta.protocol, upstreamOrigin: session.meta.upstreamOrigin }, (id, meta) => {
            return this.loadResidentFields(id, meta, { blockContents: true })?.blockContents ?? null;
        });
        lazy.drop();
        session.blockContents = lazy;
    }

    /** #4788 phase 2 (owner decision 2026-10-31, discussion #3916-E): the CCR
     *  content store folds away too — by the time this runs its last growth has
     *  provably landed (durableRevision gate above + contentStoreDirty veto,
     *  because adoptContentStore marks dirty exactly when refs appear), so the
     *  non-empty originals live in the unified ccr mirror and/or the
     *  .content-store.json sidecar (payload-first write order, #2674). The proxy
     *  is never undefined while held: saveContentStore, the ingest's ccr_json /
     *  ccr_entries, fork records and publicSnapshotStoredRefs all see the full
     *  set transparently — only RAM goes quiet, one narrow read per burst.
     *  BILI_SESSION_CONTENT_STORE_PIN restores the previous always-resident
     *  behavior for operators who want it. */
    private dropResidentContentStore(session: Session): void {
        // #5805: index-only saves leave the envelope stale; the lazy CCR
        // loader would restore from the unified mirror at a full read cost
        // while the resident set is already the freshest copy.
        if (this.writerOffActive() || session.inFlight > 0 || !this.enabled) return;
        if (isDroppedContentStore(session.contentStore)) return;
        if (session.contentStoreDirty) return; // unsaved growth stays resident until its own save settles
        if (contentStorePinned()) return;     // owner escape hatch
        const store = session.contentStore;
        if (!store || Object.keys(store.byRef).length === 0) return; // nothing to fold
        const meta = session.meta ?? undefined;
        if (!this.contentStoreLanded(session.id, meta)) {
            // No provably-landed copy on disk — folding would make the next
            // touch throw where a resident set still exists. Fork children are
            // the canonical case: their store rides in the ENVELOPE's
            // forkContentStore with no sidecar of their own; staying resident
            // costs a few KB at fork time. The lazy loader below has exactly
            // these two sources, so prove one of them before dropping RAM.
            return;
        }
        session.contentStore = lazyContentStore(session.id, (id) =>
            this.unifiedCcrFor(id)
            ?? this.contentStoreById(id, { protocol: meta?.protocol, upstreamOrigin: meta?.upstreamOrigin }));
    }

    /** #4788 phase 2, landing proof for dropResidentContentStore: mirrors the
     *  lazy loader's candidate set (unified ccr mirror first, then the same
     *  sidecar paths readContentStoreRels probes) and answers "will the next
     *  touch find data?" WITHOUT parsing — the mirror read is one narrow index
     *  fetch, the rest is pure existence checks. Conservative by design: any
     *  uncertainty keeps the store resident. */
    private contentStoreLanded(id: string, meta?: { protocol?: string; upstreamOrigin?: string } | null): boolean {
        if (this.unifiedCcrFor(id) !== null) return true;
        // Same candidate set the lazy loader probes (candidateContentStorePaths);
        // existence checks only, no parsing.
        for (const p of this.candidateContentStorePaths(id, [
            contentStoreRelPathFor(id, meta?.protocol, meta?.upstreamOrigin),
            contentStoreRelPathFor(id),
        ])) {
            try { if (existsSync(p)) return true; } catch { /* probe only */ }
        }
        return false;
    }

    /** #5188: recover a sidecar whose FIRST synchronous open died on a
     *  transient OS error (fd exhaustion under test/CI load, momentary
     *  disk-full, a spike of EBUSY). Before this, one failure at
     *  construction time degraded the whole process for its lifetime and the
     *  fork raw-tail rebuild failed closed at replicasAvailable() (#5140's
     *  409s). Two triggers share this attempt: the save path (the natural
     *  "this store is still wanted" signal), gated by the long cooldown, and
     *  replicasAvailable() (read path), which bypasses the cooldown but paces
     *  itself on its own short interval — a read deserves a fresh availability
     *  answer. Under the 2026-10-30 owner chain MaybeOpen DOES throw for
     *  transient environment failures (that is how boot refuses), so this
     *  in-process hook catches: the never-throw save/evict contract survives,
     *  one log line per cooldown window, no sidecar until a later attempt
     *  succeeds. A proven-corrupt index (hadIntegrityQuickCheckFailure) is
     *  never retried in-process — alarm + operator hand-fix by design. */
    private tryRecoverSidecar(force = false): void {
        const args = this.syncSidecarOpen;
        if (!args || this.shadow !== undefined) return;
        if (hadIntegrityQuickCheckFailure()) return;
        const now = Date.now();
        if (!force && now < this.sidecarReopenNextAttemptAt) return;
        const cooldown = shadowReopenCooldownMsOverride ?? SHADOW_REOPEN_COOLDOWN_MS;
        this.sidecarReopenNextAttemptAt = now + cooldown;
        try {
            this.shadow = UnifiedShadow.maybeOpen(this.sessionsDir, process.env, args.legacyLoad, fileStorageUnified(), fileStorageWalJournalSizeLimit(), fileStorageBackend(), fileStorageJsonWriter()) ?? undefined;
        } catch (err) {
            // Transient refusal class re-occurred mid-process (unreachable via
            // boot — that path exits first — kept defensive per #5188):
            // record loudly once per window, keep serving from envelopes.
            // The 2026-11-21 proven-corruption refusal latches: no further
            // in-process retries, the operator fixes the files by hand.
            this.log("error", hadIntegrityQuickCheckFailure()
                ? `[storage] sidecar reopen attempt REFUSED — the index is proven corrupt (${String(err)}); no further in-process retries (2026-11-21 refusal policy; operator hand-fix or BILI_STORAGE_ALLOW_LEGACY_DEGRADE=1)`
                : `[storage] sidecar reopen attempt failed (${String(err)}) — still envelope-served; will retry next window (#5188)`);
            return;
        }
        if (this.shadow !== undefined) {
            this.log("info", "[storage] unified sidecar recovered after a transient open failure — unified surfaces resume without a restart (#5188)");
            return;
        }
    }

    /** Synchronous flush for a single session. Used on memory eviction so a
     *  dirty evicted session is not lost. Sync because eviction runs in the
     *  sync getSession path; a single small write is acceptable.
     *  Returns true on success, false on failure (caller must NOT evict on
     *  failure for a never-persisted session or it is lost permanently). */
    flushSync(session: Session): boolean {
        this.consumePendingLedgerAlign(session); // #5608-D: before any serialization
        if (!this.saveContentStore(session)) return false;
        this.tryRecoverSidecar(); // #5188: eviction-time flushes are also a recovery opportunity
        const frozen = this.envelopeFrozen(session.id);
        if (this.writerOffActive() || frozen || this.egressProjectionFrozen(session)) {
            if (frozen) this.noteFrozenSkip(session.id, "flushSync");
            // #3133: same subsume rule as writeNow.
            this.writerOffPending.delete(session.id);
            const proofRevision = session.revisionEpoch; // #4788 D2: capture BEFORE the sync build
            let rec: PersistedSession | null = null;
            try {
                rec = this.guardedBuild(session)();
            } catch (err) {
                // Same never-throw flush contract as the kernel-store branch
                // below: evictOldest (src/session.ts) calls this without an
                // error boundary and relies on false to keep the session
                // resident — a throw would escape the sync eviction path.
                this.log("error", `[persist] writerOff flushSync build failed for ${session.id}: ${String(err)}`);
                return false;
            }
            this.maybeCutForkBase(session);
            if (rec) this.noteMetaFp(session.id, rec.metadata ?? {}); // #5506: index-only flush landed
            if (!this.egressProjectionFrozen(session)) {
                this.noteDurable(session.id, proofRevision); // #4788 D2: index-only flush landed
                this.lastSaveLanded.set(session.id, true);
                this.foldResidentTail(session);
                this.dropResidentBlockContents(session);
                this.dropResidentMetadata(session);
                this.dropResidentContentStore(session);
            } else {
                // #7474 P2 (ruling 7439): build did not land in the unified
                // store — do not stamp it durable and do not thin resident
                // fields that can only be re-materialized from that store
                // (#4788 D2). Full residency stays; the flow table holds the
                // same bytes on disk.
                this.lastSaveLanded.set(session.id, true);
            }
            return true;
        }
        // Mirror the kernel flushSync contract: a sync commit supersedes any
        // armed debounce for this id (its builder would just re-write the
        // fresher state moments later — redundant IO racing this fence).
        const armed = this.saveTimers.get(session.id);
        if (armed) {
            clearTimeout(armed);
            this.saveTimers.delete(session.id);
            this.saveBuilders.delete(session.id);
        }
        const proofRevision = session.revisionEpoch; // #4788 D2: capture BEFORE the sync commit
        const syncRec: { v: PersistedSession | null } = { v: null };
        const ok = this.withPreoomSnapshot<boolean>(session.id, session.meta, () => this.store.flushSync(session.id, () => { const r = this.guardedBuild(session)(); syncRec.v = r; return r; }));
        if (ok) {
            this.stampOwnWrite(session.id); // #3406: the write LANDED — prove our bytes are on disk
            if (syncRec.v) this.noteMetaFp(session.id, syncRec.v.metadata ?? {}); // #5506: sync commit landed
            this.noteDurable(session.id, proofRevision);
            this.maybeCutForkBase(session);
            this.foldResidentTail(session);
            this.dropResidentBlockContents(session);
            this.dropResidentMetadata(session);
            this.dropResidentContentStore(session);
        }
        return ok;
    }

    async persistForkSession(parentId: string, session: Session): Promise<void> {
        await this.ready();
        const record = buildRecord(session, this.liveStorageStamp);
        // No child ingest may precede this transaction: its first identities
        // must inherit the parent's absolute ledger, including retired slots.
        const cloned = await this.shadow?.createForkAsync(parentId, toLegacyLike(session)) ?? false;
        if (!cloned) {
            if (!this.flushSync(session)) throw new Error("fork persistence failed");
            return;
        }
        await this.maybeCutForkBaseAsync(session);
        // A failure here leaves a COMPLETE durable fork receipt in the DB.
        // The exact retry repairs its envelope; never delete an uncertain commit.
        if (!this.saveContentStore(session)) throw new Error("fork content persistence failed; retry the same request");
        this.noteOwnCommit(session.id, record);
        if (!this.writerOffActive()) {
            if (!this.withPreoomSnapshot<boolean>(session.id, session.meta, () => this.store.flushSync(session.id, () => record))) throw new Error("fork envelope persistence failed; retry the same request");
            this.stampOwnWrite(session.id);
        }
        // #5506: the fork record is durable here (envelope or unified row) — prove its metadata
        this.noteMetaFp(session.id, record.metadata ?? {});
        this.foldResidentTail(session);
        this.dropResidentBlockContents(session);
        this.dropResidentMetadata(session);
        this.dropResidentContentStore(session);
    }

    async recoverCompletedFork(id: string): Promise<void> {
        await this.ready();
        if (this.loadEnvelope(id) !== null) return;
        const view = await this.shadow?.viewForAsync(id);
        if (!view) return;
        const record = viewToRecord(view);
        const receipt = record.metadata?.publicForkReceipt as { requestHash?: unknown; response?: { ok?: unknown; sessionId?: unknown; childConversationId?: unknown } } | undefined;
        if (typeof receipt?.requestHash !== "string" || receipt.response?.ok !== true || receipt.response.sessionId !== id || receipt.response.childConversationId !== id) return;
        const session = buildSession(record);
        if (!this.saveContentStore(session)) throw new Error("fork content recovery failed");
        this.noteOwnCommit(id, record);
        if (!this.writerOffActive()) {
            if (!this.withPreoomSnapshot<boolean>(id, session.meta, () => this.store.flushSync(id, () => record))) throw new Error("fork envelope recovery failed");
            this.stampOwnWrite(id);
        }
        // #5506: recovered record now durable (envelope written or unified row already held it)
        this.noteMetaFp(id, record.metadata ?? {});
        await this.maybeCutForkBaseAsync(session);
    }

    /** Flush all dirty content stores, then pending session writes. Called on
     *  SIGTERM/SIGINT for graceful shutdown. Content stores live outside the
     *  kernel StateStore, so retry them from the resident session list before
     *  the kernel drains its pending writes and in-flight chains. */
    async flushAll(sessions: Iterable<Session> = []): Promise<void> {
        // #3133: run armed writerOff builds BEFORE the sidecar closes below —
        // a stray microtask would build against a closed store and burn a
        // 3-strike disable for no reason.
        this.drainWriterOffPending();
        for (const session of sessions) this.saveContentStore(session);
        await this.flushScheduledSaves();
        await this.store.flushAll();
        this.shadow?.close();
    }

    /** #3406: drain the host-owned debounced saves before the kernel store's
     *  own flushAll — its timers no longer know about them. Mirrors the
     *  kernel's drain: clear timers, write each pending builder now (stamped),
     *  log failures; store.flushAll then also drains any still-in-flight chain. */
    private async flushScheduledSaves(): Promise<void> {
        const ids = [...this.saveTimers.keys()];
        for (const timer of this.saveTimers.values()) clearTimeout(timer);
        this.saveTimers.clear();
        const armed = new Map<string, { build: () => PersistedSession; rec: PersistedSession | null }>();
        for (const id of ids) {
            const slot = this.saveBuilders.get(id);
            if (slot) armed.set(id, slot);
            this.saveBuilders.delete(id);
        }
        await Promise.all([...armed.entries()].map(([id, slot]) =>
            this.withPreoomSnapshot(id, peekSession(id)?.meta, () => this.store.writeNow(id, slot.build)).then(() => {
                this.stampOwnWrite(id);
                if (slot.rec) this.noteMetaFp(id, slot.rec.metadata ?? {}); // #5506: shutdown flush landed
            }).catch((e) => {
                this.log("error", `[persist] shutdown flush failed for ${id}: ${String(e)}`);
            }),
        ));
    }

    /** #3135 ③/#3818: the honest per-instance mode stamp — the mode that is
     *  actually holding data RIGHT NOW. The knob resolution says what was
     *  REQUESTED; this says what a record built at this instant will survive
     *  on (legacy = the JSON envelope is the only durable copy: persistence
     *  disabled, sidecar never opened, or the sidecar 3-strike-disabled). */
    get liveStorageStamp(): "legacy" | "shadow" | "full" {
        if (!this.enabled) return "legacy";
        if (!this.shadow || this.shadow.stats.disabled) return "legacy";
        return this.storageMode;
    }

    /** Close the unified sidecar without flushing pending writes. Intended for
     *  short-lived stores (CLI export, one-shot loaders): cancels debounced
     *  writes first so nothing builds against a closed handle. Windows cannot
     *  delete a directory while index.db is open, so leaking the handle pins
     *  the caller's cleanup. Never throws. */
    closeQuietly(): void {
        this.cancelAll();
        this.shadow?.close();
    }

    /** #3931 step 3: async twin of closeQuietly for network backends —
     *  awaits the mysql sidecar open (no-op for sqlite/legacy), cancels
     *  pending saves, then drains the ingest queue and closes the pool.
     *  Tests and short-lived processes on mysql MUST use this or the pool
     *  keeps the event loop alive forever. */
    async closeQuietlyAsync(): Promise<void> {
        await this.ready();
        this.cancelAll();
        await this.shadow?.closeAsync();
    }

    /** Whether a write is currently pending (debounce timer armed) for a id. */
    hasPending(id: string): boolean {
        return this.saveTimers.has(id) || this.writerOffPending.has(id);
    }

    /** Phase 3 (#2960): the JSON envelope is skipped while the operator asked
     *  for index-only persistence AND the sidecar opened. Static decision:
     *  the 3-strike breaker that used to re-arm envelope writes mid-run was
     *  removed (2026-10-30 owner policy — index writes are never abandoned,
     *  so there is nothing to fall back FROM anymore). */
    private writerOffActive(): boolean {
        return this.jsonWriterOff && this.shadow !== undefined;
    }

    /** #4323: per-session envelope freeze (escalated structural drift, see
     *  UnifiedShadow.envelopeFrozen) — the save routes index-only exactly
     *  like writerOff, so a multi-writer ping-pong (#394) can no longer
     *  churn the file copy from this process. */
    private envelopeFrozen(sessionId: string): boolean {
        return this.shadow?.envelopeFrozen(sessionId) ?? false;
    }

    /** Cancel all pending writes without flushing (e.g. for tests). */
    cancelAll(): void {
        for (const timer of this.saveTimers.values()) clearTimeout(timer);
        this.saveTimers.clear();
        this.saveBuilders.clear();
        this.store.cancelAll();
        this.writerOffPending.clear();
    }

    /** #3133: run and clear armed writerOff builds now (shutdown path). */
    private drainWriterOffPending(): void {
        if (this.writerOffPending.size === 0) return;
        const runs = [...this.writerOffPending.values()];
        this.writerOffPending.clear();
        for (const run of runs) run();
    }
}

/** Effective storage mode under which a session file is being written (#2671).
 *  Mirrors the SessionStore constructor's resolution: encryption hard-blocks
 *  the unified sidecar, so from the file's perspective there is no db copy
 *  and the stamp is "legacy". Stamped into metadata on every save so the web
 *  UI can show, per session, whether an index.db copy exists — lanes with
 *  different BILI_STORAGE_UNIFIED settings share one sessions dir. Also the
 *  stamp source for live (never-persisted) sessions at creation time (#3093)
 *  so the detail panel never falls back to a bogus legacy dash while a
 *  session is still running. */
export function effectiveFileStorageMode(): "legacy" | "shadow" | "full" {
    // #3135 ③/#3818: a live store instance is the authority — the knob tier
    // below cannot see a dead sidecar (missing engine, 3-strike disable,
    // unwritable index.db path), and with full as the default that gap would
    // stamp "full" onto records that only ever exist on the JSON envelope.
    // Peek the singleton WITHOUT creating it (getStore has constructor side
    // effects; pre-store callers keep the pure knob resolution).
    const live = peekStoreForStamp();
    if (live) return live.liveStorageStamp;
    const mode = resolveStorageModeForProcess();
    if (mode === "legacy") return "legacy";
    const keyEnv = process.env.BILI_ENCRYPTION_KEY;
    return keyEnv !== undefined && keyEnv !== "" ? "legacy" : mode;
}

function buildRecord(session: Session, storageMode: "legacy" | "shadow" | "full" = effectiveFileStorageMode()): PersistedSession {
    const snapshot = boundedFoldedSnapshot(session);
    const observation = currentContextObservation(session);
    if (session.pluginSnapshot && session.contentStore) {
        const previous = session.metadata.publicSnapshotStoredRefs;
        session.metadata.publicSnapshotStoredRefs = [...new Set([
            ...(Array.isArray(previous) ? previous : []),
            ...session.pluginSnapshot.flatMap((m) => {
                const ref = session.state.messageRefs.byRaw[m.id];
                return ref && session.contentStore!.byRef[ref] ? [ref] : [];
            }),
        ])];
    }
    return {
        version: PERSIST_VERSION,
        savedAt: Date.now(),
        id: session.id,
        meta: { ...session.meta },
        // Credits are one-shot and are not restored; persist the effective view instead.
        stats: { ...session.stats, ...(observation ? { contextTokens: observation.tokens, contextTokensSource: observation.source } : {}) },
        messages: snapshot,
        messagesFolded: snapshot ? true : undefined,
        // #2077: the raw snapshot is persisted lazily — only once it becomes an
        // external contract (a fork receipt exists on this session, or a fork
        // was cut from this one and set the sticky retained flag). Non-forking
        // sessions pay no disk cost; the in-memory copy self-heals on the next
        // model request because plugin agents resend their full history.
        pluginSnapshot: session.metadata.publicForkReceipt !== undefined || session.metadata.publicSnapshotRetained === true ? session.pluginSnapshot : undefined,
        forkContentStore: session.metadata.publicForkReceipt ? session.contentStore : undefined,
        // Per-session provenance: record the bili build that wrote this file so the
        // web UI can show which version last touched the session; pre-stamp files
        // load without the key and render an honest dash.
        // #2671: effective storage mode at write time — with mixed lanes sharing
        // one sessions dir this is the only per-file record of whether a unified
        // (index.db) copy of this session exists. Digest-neutral: canonical.ts
        // drops the key entirely (unlike biliVersion's "__VER__" value-mask) —
        // its PRESENCE is new, so value-masking can't keep old corpus pins green.
        metadata: { ...session.metadata, biliVersion: VERSION, storageMode },
        state: session.state,
        blockContents: Object.fromEntries(session.blockContents),
        createdAt: session.createdAt,
    };
}

function isBlockView(v: unknown): v is BlockView {
    return !!v && typeof v === "object" && typeof (v as BlockView).text === "string" && typeof (v as BlockView).count === "number";
}

// #2129: restore-time validation for the #1933 F1 calibrated factor. The learner
// publishes factors clamped to [CLAMP_MIN, CLAMP_MAX] (two-way since #2366), but
// applyEstimateCalibration applies whatever it is given UNCLAMPED — a corrupt or
// hand-edited file outside the published band would move every calibrated reading
// off-scale (k̂>4 over-inflates, k̂<0.25 over-deflates). Reject out-of-band values
// instead of trusting them: absent falls back to the raw estimate (legacy behavior).
function restoreCalibratedEstimate(v: unknown): number | undefined {
    return typeof v === "number" && Number.isFinite(v) && v >= CALIBRATION_CLAMP_MIN && v <= CALIBRATION_CLAMP_MAX ? v : undefined;
}

// #2129: same discipline for the evidence ring — keep only samples the learner
// itself would admit (finite, within the plausibility band) and only the newest
// window-size entries; anything else drops the ring wholesale so a malformed
// file can neither teach a factor nor mask a fresh learning run on restart.
// #5952: (value, provenance) pairs stay aligned through the filter + window
// slice, so a restored ring's provenance verdict matches its values; a stored
// provenance entry counts only on an exact "text-only-v1" match, and the key
// is omitted entirely when no entry survives (legacy files keep their exact
// restored shape).
function restoreCalibrationRing(v: unknown): { origin: string; model?: string; values: number[]; provenances?: (string | undefined)[] } | undefined {
    if (!v || typeof v !== "object") return undefined;
    const ring = v as { origin?: unknown; model?: unknown; values?: unknown; provenances?: unknown };
    if (typeof ring.origin !== "string" || ring.origin.length === 0) return undefined;
    if (!Array.isArray(ring.values)) return undefined;
    const storedProvenances = Array.isArray(ring.provenances) ? ring.provenances : undefined;
    const kept = ring.values
        .map((x, i) => ({ value: x, provenance: storedProvenances?.[i] }))
        .filter((e): e is { value: number; provenance: unknown } => typeof e.value === "number" && Number.isFinite(e.value) && e.value >= CALIBRATION_SAMPLE_MIN && e.value <= CALIBRATION_SAMPLE_MAX);
    const recent = kept.slice(-CALIBRATION_SAMPLE_WINDOW);
    if (recent.length === 0) return undefined;
    const provenances = recent.map((e) => (e.provenance === CALIBRATION_PROVENANCE_TEXT_ONLY ? CALIBRATION_PROVENANCE_TEXT_ONLY : undefined));
    const model = typeof ring.model === "string" && ring.model.trim().length > 0 ? ring.model : undefined;
    return { origin: ring.origin, ...(model === undefined ? {} : { model }), values: recent.map((e) => e.value), ...(provenances.some((p) => p !== undefined) ? { provenances } : {}) };
}

function restoreBlockContents(entries: Iterable<readonly [string, unknown]>): Map<string, BlockContent> {
    const blockContents = new Map<string, BlockContent>();
    for (const [bid, content] of entries) {
        if (!content || typeof content !== "object") continue;
        const full = (content as Record<string, unknown>).full;
        if (!isBlockView(full)) continue;
        // Legacy files stored byte-identical one/full pairs (#401); normalize
        // to the single-copy form on load so the next write persists it once.
        const one = (content as Record<string, unknown>).one;
        const oneView = isBlockView(one) ? one : null;
        blockContents.set(bid, {
            one: oneView && !(oneView.text === full.text && oneView.count === full.count) ? oneView : null,
            full,
        });
    }
    return blockContents;
}

/** #4942: the record→legacy-view adapter the sidecar ingest path runs on
 *  every committed record — exported so the hermetic seam suite can build a
 *  sidecar against a stub backend with the SAME adapter the store uses. */
export function recordToLegacyView(record: unknown): LegacySessionLike | null {
    const s = buildSession(record as PersistedSession);
    return toLegacyLike(s);
}

function buildSession(parsed: PersistedSession): Session {
    const blockContents = restoreBlockContents(Object.entries(parsed.blockContents ?? {}));
    // Read grouped shape (v2+); fall back to flat fields for v1 files.
    const meta = parsed.meta ?? {};
    const stats = parsed.stats ?? {};
    return {
        id: parsed.id,
        meta: {
            protocol: meta.protocol ?? parsed.protocol,
            upstreamOrigin: meta.upstreamOrigin ?? parsed.upstreamOrigin,
            label: meta.label ?? parsed.label,
            title: meta.title,
            // #1724: buildRecord persists activePack via spread but this reader dropped it
            activePack: typeof meta.activePack === "string" ? meta.activePack : undefined,
            // #2322: same as activePack above — buildRecord persists hostTitle via the spread; restore so the name survives restart
            hostTitle: typeof meta.hostTitle === "string" ? meta.hostTitle : undefined,
        },
        stats: {
            requests: stats.requests ?? parsed.requests ?? 0,
            tokensSaved: stats.tokensSaved ?? parsed.tokensSaved ?? 0,
            inputTokens: stats.inputTokens ?? parsed.inputTokens ?? 0,
            cachedTokens: stats.cachedTokens ?? parsed.cachedTokens ?? 0,
            outputTokens: stats.outputTokens ?? parsed.outputTokens ?? 0,
            cacheSamples: stats.cacheSamples ?? parsed.cacheSamples ?? 0,
            // #408: clamp at restore — pre-clamp versions persisted negative
            // values (lastInputTokens = total − credit before the Math.max
            // guard existed) which would otherwise revive after upgrade and
            // feed the /acp panel + web stats as negative percentages.
            lastInputTokens: Math.max(0, stats.lastInputTokens ?? parsed.lastInputTokens ?? 0),
            // #857: provenance — legacy files lack it; absent stays absent and
            // evidence-grade consumers treat absent as untrusted.
            lastInputTokensSource: stats.lastInputTokensSource === "usage" || stats.lastInputTokensSource === "estimate" || stats.lastInputTokensSource === "overflow-arm" ? stats.lastInputTokensSource : undefined,
            // Preserve the explanation saved by armFailureShrink alongside its
            // raised baseline. A real usage settlement clears both markers.
            emergencyShrinkAt: typeof stats.emergencyShrinkAt === "number" && Number.isFinite(stats.emergencyShrinkAt) && stats.emergencyShrinkAt >= 0 ? stats.emergencyShrinkAt : undefined,
            emergencyShrinkEstimate: typeof stats.emergencyShrinkEstimate === "number" && Number.isFinite(stats.emergencyShrinkEstimate) && stats.emergencyShrinkEstimate > 0 ? stats.emergencyShrinkEstimate : undefined,
            // #1110: one-shot overflow arm — legacy files lack it; absent = no arm.
            overflowArmTokens: typeof stats.overflowArmTokens === "number" && Number.isFinite(stats.overflowArmTokens) && stats.overflowArmTokens > 0 ? stats.overflowArmTokens : undefined,
            // One-shot preflight fold gate — legacy files lack it; absent = fresh.
            preflightRuns: typeof stats.preflightRuns === "number" && Number.isFinite(stats.preflightRuns) && stats.preflightRuns >= 0 ? stats.preflightRuns : undefined,
            // #3450: proven completion reservation + one-time warn flag — legacy files lack both.
            overflowArmCompletionReserve: typeof stats.overflowArmCompletionReserve === "number" && Number.isFinite(stats.overflowArmCompletionReserve) && stats.overflowArmCompletionReserve > 0 ? stats.overflowArmCompletionReserve : undefined,
            overflowArmMismatchWarned: stats.overflowArmMismatchWarned === true ? true : undefined,
            // #3450 follow-up: the proof outlives the arm, so a restart must not forget it; absent = no proof.
            provenCompletionWall: typeof stats.provenCompletionWall === "number" && Number.isFinite(stats.provenCompletionWall) && stats.provenCompletionWall > 0 ? stats.provenCompletionWall : undefined,
            provenCompletionWallOrigin: typeof stats.provenCompletionWallOrigin === "string" && stats.provenCompletionWallOrigin.length > 0 ? stats.provenCompletionWallOrigin : undefined,
            provenCompletionWallModel: typeof stats.provenCompletionWallModel === "string" && stats.provenCompletionWallModel.length > 0 ? stats.provenCompletionWallModel : undefined,
            // In-memory only — a fresh process has no pending compress fold.
            compressCreditTokens: 0,
            contextTokens: Math.max(0, stats.contextTokens ?? parsed.contextTokens ?? 0),
            // #1839: display provenance — legacy files lack it; absent = no marker.
            contextTokensSource: stats.contextTokensSource === "usage" || stats.contextTokensSource === "estimate" ? stats.contextTokensSource : undefined,
            // #2129: measurement-state fields buildRecord persists via spread but this
            // reader used to drop — after a restart the preflight gate judged on the
            // UNCALIBRATED local estimate (k̂ lost → folded fitting payloads) and nudge
            // sizing fell through to the raw char-count bound (usage anchor lost →
            // EMERGENCY ghosts, #2122 incident). Restored with the same validation
            // discipline as the entries above: corrupt values are rejected outright.
            localInputEstimate: typeof stats.localInputEstimate === "number" && Number.isFinite(stats.localInputEstimate) && stats.localInputEstimate > 0 ? stats.localInputEstimate : undefined,
            lastUsageGradeTokens: typeof stats.lastUsageGradeTokens === "number" && Number.isFinite(stats.lastUsageGradeTokens) && stats.lastUsageGradeTokens >= 0 ? stats.lastUsageGradeTokens : undefined,
            lastInputTokensOrigin: typeof stats.lastInputTokensOrigin === "string" && stats.lastInputTokensOrigin.trim().length > 0 ? stats.lastInputTokensOrigin : undefined,
            calibratedEstimate: restoreCalibratedEstimate(stats.calibratedEstimate),
            calibratedEstimateOrigin: typeof stats.calibratedEstimateOrigin === "string" && stats.calibratedEstimateOrigin.trim().length > 0 ? stats.calibratedEstimateOrigin : undefined,
            calibratedEstimateModel: typeof stats.calibratedEstimateModel === "string" && stats.calibratedEstimateModel.trim().length > 0 ? stats.calibratedEstimateModel : undefined,
            // #5952: restored on an exact "text-only-v1" match only, like the
            // ring's provenance entries — a stale mixed-modal multiplier must
            // not survive a restart wearing a provenance it never earned.
            calibratedEstimateProvenance: stats.calibratedEstimateProvenance === CALIBRATION_PROVENANCE_TEXT_ONLY ? CALIBRATION_PROVENANCE_TEXT_ONLY : undefined,
            calibrationRing: restoreCalibrationRing(stats.calibrationRing),
            // Intentionally NOT restored (#2129 triage): pendingFoldUsage is set at
            // compress execution and consumed only as a log-suffix attribution by the
            // NEXT usage report (#695) — restoring a stale true would mislabel an
            // unrelated post-reload report, and losing it costs one log suffix.
            // lastLocalTextEstimate(+Origin) is the pending k̂ pairing input whose
            // session.ts doc already says "a restart simply loses one pending pair".
            retrieveCalls: stats.retrieveCalls ?? 0,
            retrieveHits: stats.retrieveHits ?? 0,
            retrieveMisses: stats.retrieveMisses ?? 0,
            retrieveDropped: stats.retrieveDropped ?? 0,
            retrieveDelivered: stats.retrieveDelivered ?? 0,
            storedBytes: stats.storedBytes ?? 0,
            storeBytesSaved: stats.storeBytesSaved ?? 0,
            rangeRestores: stats.rangeRestores ?? 0,
            // #1336: retrieval-quality counters (whole-block restores vs cheaper
            // precise path available) — round-trip so the long-run ratio in
            // acp_status survives restarts instead of silently resetting.
            wholeBlockRestores: stats.wholeBlockRestores ?? 0,
            wholeBlockRestoresPreciseAvailable: stats.wholeBlockRestoresPreciseAvailable ?? 0,
            // #5303: the USD spend ledger (billing, #4899) — buildRecord persists
            // it via spread but this whitelist dropped it, so every cold load
            // (restart / LRU eviction) zeroed historical spend and the next save
            // wrote that loss into BOTH stores (envelope + index.db). Restored
            // through the shared validator; corrupt blobs read as "no ledger".
            costUsd: validCostUsd(stats.costUsd),
        },
        metadata: parsed.metadata ?? {},
        state: mergeState(parsed.state),
        createdAt: parsed.createdAt ?? Date.now(),
        // #404: lastSeen reflects the on-disk savedAt (the last real
        // activity), NOT the restore moment — a restart must not fabricate
        // activity for every session (broke fallback=latest ties, panel
        // freshness, and eviction ordering). Consumers that need "has this
        // session been used since boot" read the restored flag.
        lastSeen: parsed.savedAt ?? Date.now(),
        persistedSavedAt: parsed.savedAt,
        restored: true,
        // #1343: arm the reload reconcile for the first request of THIS
        // process — getSession() clears `restored` before prepare runs, so
        // the reconcile needs its own one-shot marker to fire exactly once.
        ccrReconcilePending: true,
        blockContents,
        lastMessages: Array.isArray(parsed.messages) ? parsed.messages : undefined,
        lastMessagesFolded: parsed.messagesFolded === true,
        pluginSnapshot: Array.isArray(parsed.pluginSnapshot) ? parsed.pluginSnapshot : undefined,
        decompositionLog: Array.isArray(parsed.decompositionLog) ? parsed.decompositionLog : undefined,
        contentStore: parsed.forkContentStore,
        inFlight: 0,
        persisted: true,
        pendingRetrievals: [],
    };
}

export function isValidRecord(parsed: unknown): parsed is PersistedSession {
    if (!parsed || typeof parsed !== "object") return false;
    const r = parsed as Partial<PersistedSession>;
    return typeof r.id === "string" && typeof r.state === "object" && r.state !== null && Array.isArray(r.state.blocks);
}

/** #408: true when a persisted record (grouped v2+ or flat v1) carries a
 *  negative lastInputTokens/contextTokens — only possible in files written by
 *  pre-clamp versions. buildSession clamps on read; this lets the loaders
 *  rewrite the stale file once so the negative value is gone from disk. */
function hasNegativePersistedTokens(parsed: PersistedSession): boolean {
    const stats = parsed.stats ?? {};
    const last = stats.lastInputTokens ?? parsed.lastInputTokens;
    const ctx = stats.contextTokens ?? parsed.contextTokens;
    return (typeof last === "number" && last < 0) || (typeof ctx === "number" && ctx < 0);
}

/** #4323: active fold blocks a persisted record carries — the freshness
 *  proxy for drift-latched source selection (loadSync). Defensive: malformed
 *  files must count as zero, never throw into the load path. */
function countActiveBlocks(payload: PersistedSession): number {
    const blocks = payload.state?.blocks;
    if (!Array.isArray(blocks)) return 0;
    return blocks.filter((b) => !!b && b.active === true).length;
}

/** #2671 Phase 1.5: adapter that lets buildSession (with its full forward-
 *  compat pass, incl. mergeState) rebuild a Session from a unified-store
 *  view. `messagesFolded` is only ever set when `messages` is present — an
 *  absent messages field means "raw history that still needs export-time
 *  pruning" in the persisted-record contract, and that semantic must be
 *  preserved here (false is explicit: folded=false). */
function viewToRecord(view: LegacySessionLike): PersistedSession {
    const record: PersistedSession = {
        version: PERSIST_VERSION,
        savedAt: view.lastSeen,
        id: view.id,
        createdAt: view.createdAt,
        meta: view.meta as PersistedSession["meta"],
        stats: view.stats as PersistedSession["stats"],
        metadata: view.metadata,
        state: view.state as unknown as CompressionState,
        blockContents: Object.fromEntries(view.blockContents),
    };
    if (view.lastMessages !== undefined) {
        record.messages = view.lastMessages;
        record.messagesFolded = view.lastMessagesFolded === true;
    }
    if (view.pluginSnapshot !== undefined) record.pluginSnapshot = view.pluginSnapshot;
    if (view.contentStore !== undefined) record.forkContentStore = view.contentStore as unknown as NonNullable<PersistedSession["forkContentStore"]>;
    return record;
}

/** resolveStorageMode guarded for the constructor: env parsing cannot throw
 *  (resolveStorageMode is total), so this only exists to keep the call site
 *  honest about the default when the knob is absent. */
function resolveStorageModeSafe(): StorageMode {
    return resolveStorageModeForProcess();
}

/** Mode resolution as the running lane sees it: env tier first, then the
 *  config-file tier, then legacy (#2671). One seam so the constructor, the
 *  per-file stamp, and the status label can never disagree. */
function resolveStorageModeForProcess(): StorageMode {
    return resolveStorageMode(process.env, fileStorageUnified());
}

/** One-line effective-storage label for status panels (#2671). Mirrors the
 *  constructor's mode resolution so a panel can never claim a mode the store
 *  didn't take: encryption blocks the unified sidecar even when
 *  BILI_STORAGE_UNIFIED asks for it, and that must be visible. Uses the raw
 *  env presence for the encryption check — an unparseable key never gets this
 *  far (the constructor throws first). */
export function storageStatusLabel(): string {
    const mode = resolveStorageModeForProcess();
    if (mode === "legacy") return "storage: legacy (json only)";
    const encrypted = process.env.BILI_ENCRYPTION_KEY !== undefined && process.env.BILI_ENCRYPTION_KEY !== "";
    if (encrypted) {
        return `storage: ${mode} requested — blocked by BILI_ENCRYPTION_KEY, running legacy-only`;
    }
    if (mode !== "full") return "storage: shadow (dual-write dry-run → index.db)";
    return knobEffectiveJsonWriterOff(process.env, fileStorageJsonWriter(), fileStorageUnified()) && !encrypted
        ? "storage: sqlite (unified-only, json envelope off)"
        : "storage: full (unified-first reads, dual-write)";
}

/** #8167: the 2026-12-02 incident was a targeted `node --test` run (no
 *  tests/preload-test-env.mjs hermetic layer) whose in-process proxies opened
 *  the host's LIVE production index.db next to the running proxy — the
 *  inherited XDG environment made sessionsDir() point at production. This
 *  replaces only the bare ambient-XDG fallback, and only inside a node --test
 *  child process whose entry IS a test file (the runner sets NODE_TEST_CONTEXT
 *  and argv[1] is the test file itself; spawned bili children have argv[1] =
 *  dist/index.js and are untouched). An explicit channel (BILI_SESSIONS_DIR /
 *  config sessions.dir / opts.dir) still wins — same layering as
 *  tests/preload-test-env.mjs (#5107). One throwaway root per test process:
 *  node --test gives every file its own process, so files never collide; OS
 *  tmp cleanup discards the root. XDG_DATA_HOME pointing INSIDE the OS temp
 *  dir also stands the guard down: tests that point XDG at their own mkdtemp
 *  home (the standard self-isolation pattern, e.g. the #4804/#2180
 *  web-sessions families) place the store DELIBERATELY, and those placements
 *  must resolve as-is — the guard exists only for the AMBIENT inherited
 *  root (a profile data dir under $HOME / %LOCALAPPDATA%), which is the
 *  incident's vector. */
let testRunnerStoreDir: string | undefined;
function inTestRunnerTestFile(): boolean {
    if (process.env.NODE_TEST_CONTEXT === undefined) return false;
    const entry = process.argv[1];
    if (entry === undefined) return false;
    const base = path.basename(entry);
    return base.endsWith(".test.ts") || base.endsWith(".test.mjs") || base.endsWith(".test.js") || base.endsWith(".test.cjs");
}
/** #8167: true when the ambient XDG data root is itself a throwaway temp
 *  placement (see the guard note above) — the default sessions dir then
 *  resolves as-is instead of being diverted. */
function ambientXdgUnderTemp(): boolean {
    const xdg = process.env.XDG_DATA_HOME;
    if (xdg === undefined || xdg === "") return false;
    const base = os.tmpdir();
    return xdg === base || xdg.startsWith(base + path.sep);
}
function ensureTestRunnerStoreDir(): string {
    if (testRunnerStoreDir === undefined) {
        const root = mkdtempSync(path.join(os.tmpdir(), "bili-test-store-"));
        testRunnerStoreDir = path.join(root, "sessions");
        mkdirSync(testRunnerStoreDir, { recursive: true });
    }
    return testRunnerStoreDir;
}
function defaultDir(): string {
    if (inTestRunnerTestFile() && !sessionsDirRelocated() && !ambientXdgUnderTemp()) return ensureTestRunnerStoreDir();
    return sessionsDir();
}
/** #8167 test seam: the guard's decision, for the unit truth table. */
export function _defaultDirForTest(): { guard: boolean; dir: string } {
    return { guard: inTestRunnerTestFile() && !sessionsDirRelocated() && !ambientXdgUnderTemp(), dir: defaultDir() };
}

function defaultDebounce(): number {
    return knobPersistDebounceMs();
}

function persistEnabled(): boolean {
    return knobPersistEnabled();
}

/** #1080 (owner decision): session files stay plain JSON by default —
 *  recoverability (jq/grep-debuggable, no downgrade tail risk) beats silent
 *  disk savings. Only persist.enabled=false / BILI_PERSIST_ZSTD=1/true opts
 *  into zstd (BILIZSTD1); anything else keeps plain JSON. */
function persistZstdEnabled(): boolean {
    return knobPersistZstdEnabled();
}

/** True for any temp-file name bili or the kernel leaves in the sessions tree:
 *  a `.tmp-*` prefix (kernel session-write temps AND the atomic content-store
 *  companion temps, #2674) or the legacy `<file>.tmp-enc-<pid>-<ts>` codec
 *  suffix. A process death between write and rename orphans one; any such name
 *  present at boot is stale by definition (the walk runs before this boot writes
 *  anything) and gets swept. #2674 widened this from `.tmp-enc-*` to all `.tmp-*`. */
function isStaleTempName(name: string): boolean {
    return name.startsWith(".tmp-") || /\.tmp-enc-\d+-\d+$/.test(name);
}

/** #3931 step 3 sync twin — the lazy disk index for loadEnvelope. */
function walkJsonFilesSync(dir: string, out: string[] = []): string[] {
    let entries;
    try {
        entries = readdirSync(dir, { withFileTypes: true });
    } catch {
        return out;
    }
    for (const e of entries) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) walkJsonFilesSync(full, out);
        else if (e.isFile() && (isStaleTempName(e.name) || e.name.endsWith(".json"))) out.push(full);
    }
    return out;
}

async function walkJsonFiles(dir: string): Promise<string[]> {
    const entries = await readdir(dir, { withFileTypes: true });
    const out: string[] = [];
    for (const e of entries) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) {
            out.push(...(await walkJsonFiles(full)));
        } else if (e.isFile() && (isStaleTempName(e.name) || e.name.endsWith(".json"))) {
            out.push(full);
        }
    }
    return out;
}

/** Token budget for the persisted folded-view snapshot (#401). The raw full
 *  history is never persisted — prune() first replaces folded ranges with
 *  their summaries (exactly what `bili export` renders by default), then the
 *  OLDEST messages are dropped until the view fits. 0 disables message
 *  persistence entirely (block summaries + blockContents survive). */
function persistTailTokens(): number {
    return knobPersistTailTokens();
}

/** Bounded folded-view snapshot for the on-disk record (#401). See
 *  PersistedSession.messages. Truncation keeps whole messages from the NEWEST
 *  end; at least one message always survives (even if it alone exceeds the
 *  budget — a handoff doc with an empty tail is useless). */
function boundedFoldedSnapshot(session: Session): CoreMessage[] | undefined {
    const msgs = session.lastMessages;
    if (!msgs || msgs.length === 0) return undefined;
    const budget = persistTailTokens();
    if (budget === 0) return undefined;
    let view = prune(msgs, session.state);
    let total = 0;
    for (const m of view) total += defaultCountTokens(m.text ?? "");
    if (total > budget) {
        let acc = 0;
        let start = 0;
        for (let i = view.length - 1; i >= 0; i--) {
            acc += defaultCountTokens(view[i]!.text ?? "");
            if (acc > budget) {
                start = Math.min(i + 1, view.length - 1);
                break;
            }
        }
        if (start > 0) view = view.slice(start);
    }
    return view;
}

function epermAlertThreshold(): number {
    return knobPersistEpermAlertThreshold();
}

function epermAlertRepeatMs(): number {
    return knobPersistEpermAlertRepeatMs();
}

function defaultLogger(level: string, m: string): void {
    // Route through the tee logger (file + stderr) when available; fall back
    // to console.error only if the logger hasn't been configured yet (e.g.
    // during early init or tests).
    loggerLog(level, m);
}

/** Singleton store for the running proxy. */
let _store: SessionStore | null = null;

/** #3923: process-global commit listener — registered by the standalone
 *  server BEFORE the lazy singleton exists; applied at construction (and to
 *  any store injected later via _setStoreForTest). */
let globalSessionCommitListener: ((sessionId: string) => void) | undefined;

export function setGlobalSessionCommitListener(fn: ((sessionId: string) => void) | undefined): void {
    globalSessionCommitListener = fn;
    _store?.setSessionCommitListener(fn);
}

/** #3135 ③/#3818: stamp-resolution helper — observe the singleton store if it
 *  exists, never construct one (see effectiveFileStorageMode). */
function peekStoreForStamp(): SessionStore | null {
    return _store;
}

/** #3982 compress-from-store: recover the raw client view for an evicted
 *  session from the unified transcript. Read-only and peek-only — the module
 *  singleton must already exist (never construct a store on a compress path);
 *  a disabled/unavailable sidecar, zero rows, or ANY unparsable row returns
 *  null so callers keep their honest refusal instead of folding against a
 *  half-readable view. Rows are the raw client view caliber (#2627 — what a
 *  live model request would have re-sent), persisted on every save via the
 *  raw-tail ingest. */
export function peekStoredTailView(sessionId: string): BiliMessage[] | null {
    const store = peekStoreForStamp();
    if (!store) return null;
    const rows = store.unifiedTailViewRows(sessionId);
    if (!rows || rows.length === 0) return null;
    const messages: BiliMessage[] = [];
    for (const row of rows) {
        try {
            const parsed = JSON.parse(row.content) as BiliMessage;
            if (typeof parsed?.id !== "string" || typeof parsed?.role !== "string") return null;
            messages.push(parsed);
        } catch {
            return null;
        }
    }
    return messages;
}

export function getStore(): SessionStore {
    if (!_store) {
        _store = new SessionStore({ enabled: persistEnabled(), log: defaultLogger });
        if (globalSessionCommitListener !== undefined) _store.setSessionCommitListener(globalSessionCommitListener);
    }
    return _store;
}

/** Test hook: inject a store with a temp dir. */
export function _setStoreForTest(store: SessionStore): void {
    _store = store;
    if (globalSessionCommitListener !== undefined) store.setSessionCommitListener(globalSessionCommitListener);
}

/** Test hook: close and drop the singleton so the next getStore() re-resolves
 *  env/config (BILI_SESSIONS_DIR, storage mode, persist.enabled). Closes first
 *  — in unified modes the store holds an index.db handle that would leak past
 *  rmSync on Windows (the #2690 review-4 class). #4990: the web read surface
 *  now rides this singleton, so its test reset funnels through here. */
export function _resetStoreForTest(): void {
    _store?.closeQuietly();
    _store = null;
}

/** #5548: advisory probe for the notice-receipt surface — does the EXISTING
 *  singleton (if any) offer a usable unified KV (shadow/full sidecar)?
 *  Never creates the store, never throws: false ⇒ callers keep the legacy
 *  file path (a legacy-only instance has no KV rows to read or write). */
export function unifiedKvActive(): boolean {
    try {
        if (_store === null) return false;
        return _store.liveStorageStamp !== "legacy";
    } catch {
        return false;
    }
}

/** #5753/#5757: same probe as unifiedKvActive(), but returns the store ONLY
 *  when it actually exposes the KV methods the migration surfaces use.
 *  Suites (and future adapters) may install a PARTIAL stub via
 *  _setStoreForTest — e.g. snapshot-render-chain fakes only the unifiedTail*
 *  view methods — and those must fall back to the legacy file paths silently
 *  instead of crashing a hot path on a missing method. */
export function kvStore(): SessionStore | null {
    try {
        const s = _store;
        if (!s || s.liveStorageStamp === "legacy") return null;
        if (
            typeof s.getKvAsync !== "function"
            || typeof s.setKvAsync !== "function"
            || typeof s.listKvAsync !== "function"
        ) return null;
        return s;
    } catch {
        return null;
    }
}
