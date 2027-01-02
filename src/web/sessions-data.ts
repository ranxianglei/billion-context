import { coveredRangesOf, defaultCountTokens, orderedRefPair, type CompressionBlock } from "acp-kernel";
import { blockContentSnapshot, listSessions, displayContextBest, type ContextBest, type Session, type BlockContent } from "../session.js";
import { conflictClientOf, conflictEventsOf } from "../conflict-watch.js";
import { isDisplayOnlyConflictDetail, isSiblingConflictDetail } from "../thirdparty-scan.js";
import { fileNameMatchesId, getStore, isValidRecord, _resetStoreForTest, relPathFor } from "../persist.js";
import { flatFileNameFor } from "acp-kernel/persist";
import type { WebSummaryRow } from "../storage/store.js";
import { type EgressFlowRow, type EgressViewRow } from "../storage/egress-state.js";
import { log as loggerLog } from "../logger.js";
import { egressStripLeadingTagText } from "../storage/egress-view.js";
import { renderHandoff } from "../export.js";
import { buildSessionCacheReport } from "../cache-ledger.js";
import { resolveBillingPrice, savedUsdFromFolds, validCostUsd } from "../billing.js";

/** Shape of a resolved price row — taken via ReturnType so this module never
 *  couples to billing.ts's internal export surface (see #4916 unused-export
 *  gate: ResolvedBillingPrice itself stays module-private there). */
type LivePrice = NonNullable<ReturnType<typeof resolveBillingPrice>>;
import { keepaliveStatusFor, type KeepaliveStatus } from "../cache-keepalive.js";
import { METADATA_FOLD_COVERAGE } from "../fold-reconcile.js";
import { markdownToHtml } from "./markdown.js";
import { displaySessionTitle, firstBlockTopicLead } from "../session-title.js";
import { contextAnalysisView, type ContextAnalysisView } from "../context-analysis.js";
import { log } from "../logger.js";
import { dataDir, sessionsDirRelocated } from "../paths.js";
import { isExternalSummaryBlock } from "../external-summary-marker.js";
import { readdirSync, statSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import * as path from "node:path";

/** #1420/#1937: read-only session browsing for the web UI. Merges the LIVE
 *  in-memory pool (bounded — evicted sessions are gone) with the on-disk
 *  corpus. #1937: the disk side is a BOUNDED SUMMARY INDEX — a directory walk
 *  over metadata only, per-file summaries cached by (mtime,size,price), and
 *  sequential decode of changed/new files whose parsed records are discarded
 *  right after extraction. List/overview paths never construct or retain full
 *  Session objects, so resident memory stays O(#sessions × ~1KB) regardless of
 *  total corpus bytes; a single admin request's peak is one decoded file. */

// #5796: the host-side conversation surface (dsh session file, agent
// transcripts) grows without bound — bili compression shrinks what is SENT to
// the model, not the host's own history — so per-step cost climbs with it. On
// plugin lanes (~2 host messages per request, dsh-measured) that becomes
// visible around 10k messages ≈ 5k requests. The server log warns much earlier
// (SLOW_SESSION_MS_WARN = 1000ms local-processing budget, src/server/request-cost.ts); this display gate is
// deliberately higher — the badge should mean "worth starting a new session",
// not "notable".
const SLOW_SESSION_REQUESTS_WARN = 5000;

interface WebSessionSummary {
    id: string;
    title?: string;
    label?: string;
    protocol?: string;
    upstreamOrigin?: string;
    /** true = present in the live in-memory pool (active or recently restored);
     *  false = disk-only (evicted or from before this process started). */
    live: boolean;
    requests: number;
    /** #5796: set once requests reach SLOW_SESSION_REQUESTS_WARN — the host-side
     *  history only grows and per-step cost is climbing; the panel badges the row
     *  so starting a fresh session reads as the actionable exit. */
    slowSession?: { requests: number };
    contextTokens: number;
    /** #1839: provenance of contextTokens — "usage" = last real usage report,
     *  "estimate" = bounded local estimate (display should mark it as such). */
    contextTokensSource?: "usage" | "estimate";
    /** #3756 follow-up: snapshot-render shadow counters (view computed, never
     *  emitted). Present only for sessions with at least one armed turn. */
    snapshotShadow?: { turns: number; errors: number; lastClass: "watch" | "degraded" | "error"; lastReason?: string };
    /** #2117: the honest best reading of "how full is this context right now",
     *  picked by provenance (usage > calibrated estimate > char-count upper
     *  bound). Display surfaces drive their main bar from this so one value
     *  never mixes calibers; raw contextTokens stays for API compat + legacy
     *  clients. Absent when nothing has been observed yet. */
    contextBest?: ContextBest;
    tokensSaved: number;
    inputTokens: number;
    cachedTokens: number;
    outputTokens: number;
    cacheHitPct: number | null;
    blocks: number;
    contextWindow?: number;
    lastSeen: string;
    restored?: boolean;
    /** true when the per-request cache ledger holds samples — the token
     *  fields above then include ledger-measured usage (max with stats). */
    hasLedger?: boolean;
    hasEgress?: boolean; // #B4 (KDD#25): egress op-log records present — a single-turn egress session is not an empty stub
    /** Display-name fallback: collapsed lead of the first compression block's topic/summary. */
    firstBlockHint?: string;
    /** Parent session for a subagent/derived session, when the host stamped
     *  metadata.derivedFromSessionId (or the legacy derivedFrom key). */
    parentSessionId?: string;
    /** Which client produced this session: plugin agents stamp metadata.pluginAgent,
     *  non-plugin clients get a sniffed/UA-derived metadata.clientHint (server.ts #1426). */
    clientHint?: string;
    /** #4571: which engine served this session — "inline" (pi in-process) or
     *  "server" (standalone proxy process). Absent on pre-stamp sessions. */
    engineLane?: "inline" | "server";
    /** Number of compression events recorded in the per-request cache ledger (folds). */
    foldCount?: number;
    /** Non-cached token attribution from ledger samples (acp-kernel decomposeSample):
     *  genuinely new content, re-read caused by compression folds, and stable-prefix
     *  misses attributed to upstream TTL expiry/eviction or client wire rewrites
     *  (those two cannot be told apart by the kernel). */
    newContent?: number;
    compRepay?: number;
    ttlRepay?: number;
    /** Hit-rate cost of each missed-token class, in percentage points of input
     *  (e.g. ttlRepay/input × 100 — how much the TTL class alone drags the hit rate). */
    missDropNew?: number;
    missDropComp?: number;
    missDropTtl?: number;
    /** Mid-session model switches seen between consecutive ledger usage samples (#1535). */
    modelSwitches?: number;
    /** Σ stable-prefix tokens re-billed right after a model switch (#1535). */
    switchMissedTokens?: number;
    /** #2131: relay account rotations — outbound credential fingerprint changes
     *  between consecutive samples (key pool behind a stable URL). */
    keySwitches?: number;
    /** #2131: Σ stable-prefix tokens re-billed after a key switch (cold cache
     *  on the rotated account). */
    keySwitchMissedTokens?: number;
    /** Σ (S−σ)×requestsAfter across ledger folds — input tokens not billed thanks to
     *  compression (acp-kernel EconomicsSummary.grossSaved semantics). */
    grossSaved?: number;
    /** Per-session net: Σ ((S−σ)×requestsAfter − T − σ); may be negative. */
    netSaved?: number;
    /** #4899: model id the session last ran on (metadata.lastModel) — the key
     *  the pricing editor resolves against. */
    model?: string;
    /** #4899: cumulative USD spend billed at the per-request stamped price
     *  (session.stats.costUsd). When that ledger is absent/zero, falls back to
     *  a LIVE-derived estimate (`estimated: true`) — displayed tokens × the
     *  currently resolved tier rates — so pre-upgrade sessions show dollars
     *  too. Absent only when no price resolves at all. */
    costUsd?: { input: number; cacheRead: number; cacheWrite: number; output: number; total: number; estimated?: boolean };
    /** #4899 v2: money mirror of netSaved — the folds priced with the CURRENTLY
     *  resolved tier rates (live price table); stamped profiles are only a
     *  fallback when the model resolves nowhere today; fold-less sessions
     *  estimate flat at the input rate. Can be negative while a fold has not
     *  paid back (honest, like the token display). */
    savedUsd?: number;
    /** #4899 v2: money mirror of grossSaved — avoided turns priced at the read rate. */
    savedUsdGross?: number;
    /** #4899 v2: hit-rate miss buckets in dollars — genuinely-new content at the
     *  input rate, compression/TTL repays at the read rate. Only ledgered
     *  sessions with a resolvable price. */
    missSplitUsd?: { n: number; c: number; x: number };
    /** #4899 v3: compression PAYBACK at current prices — where is this session's
     *  fold money now? `spentUsd` is the effective one-time cost of folding
     *  (full-price replay of re-sent tokens + summary output − credit for the
     *  previously-cached content the fold replaced; it is exactly
     *  savedUsdGross − savedUsd, so on-screen numbers reconcile); the split
     *  fields show which part each term contributed. `breakevenTurns` is the
     *  turn count at which avoided turns outrun the cost (absent when not
     *  computable — zero gross savings, or already broken even from turn 0);
     *  compare against `actualTurns` to read paid-back / not-yet. */
    payback?: {
        spentUsd: number;
        replayUsd: number;
        sigmaUsd: number;
        creditUsd: number;
        /** Σ σ output priced at the output rate — the compression side of the output bill. */
        normalOutputUsd: number;
        breakevenTurns?: number;
        actualTurns: number;
    };
    /** #4899 v4: the exact tier rates (USD/Mtok) this session's dollar figures
     *  were computed with — live price tiers when resolvable, else the stamped
     *  profile. Exposed so panel formula lines can print the prices themselves.
     *  Absent when no price resolves (tokens-only session). */
    rates?: { w: number; r: number; q: number };
    /** Σ T — measured compression re-pay tokens. */
    repayCost?: number;
    /** Σ σ — summary generation cost (output tokens). */
    summaryCost?: number;
    /** #2202: folds whose covered ids were verified on the wire and have since
     *  vanished (host shadowing / native compaction outside bili's knowledge) —
     *  their avoided-token accrual is frozen; count + frozen share below. */
    coverageLostFolds?: number;
    /** #2202: Σ (S−σ)×requestsAfter over coverage-lost folds — the part of
     *  grossSaved that is frozen rather than accruing. */
    coverageLostFrozenTokens?: number;
    /** #3376: idle prompt-cache keepalive snapshot state — live sessions only
     *  (the snapshot lives in memory and dies with the process). */
    keepalive?: KeepaliveStatus;
}

interface WebOverview {
    sessions: number;
    live: number;
    requests: number;
    inputTokens: number;
    cachedTokens: number;
    outputTokens: number;
    tokensSaved: number;
    /** Part of tokensSaved coming from sessions WITHOUT usage samples
     *  (pre-tagging era) — always local estimates, flagged for the UI. */
    savedEstimated: number;
    /** Gross "not billed" total: ledger sessions' grossSaved + legacy local estimates. */
    grossSavedTotal: number;
    /** Net savings across ledger sessions (gross − re-pay − summary cost); 0 if no folds. */
    netSavedTotal: number;
    /** true when at least one session had ledger folds (else net/repay are meaningless). */
    hasFoldData: boolean;
    /** Σ measured compression re-pay tokens across ledger sessions. */
    repayTotal: number;
    /** Σ summary generation cost (output tokens) across ledger sessions. */
    summaryCostTotal: number;
    /** #2202: Σ coverage-lost fold count across sessions (0 when none). */
    coverageLostFoldTotal: number;
    /** #2202: Σ frozen avoided tokens over coverage-lost folds — a subset of
     *  grossSavedTotal whose accrual has stopped (host shadowed the covered
     *  bytes outside bili's knowledge, #2193/#2202). 0 when none. */
    coverageLostFrozenTotal: number;
    /** Σ genuinely-new missed tokens across ledger sessions (decomposeSample). */
    missNewTotal: number;
    /** #4899: Σ per-session USD spend (only priced sessions contribute). */
    costUsdTotal: number;
    /** #4899 v3: per-tier split of costUsdTotal so each overview token card can
     *  carry its own ≈$ line. i = fresh (uncached) input, r = cache reads,
     *  w = cache writes, o = output — i+r+w+o == costUsdTotal. */
    costUsdSplitTotal?: { i: number; r: number; w: number; o: number };
    /** #4899 v4: fold count across all sessions — makes "how many × how many"
     *  concrete next to grossSavedTotal. */
    foldsTotal: number;
    /** #4899 v4: single rate triple (USD/Mtok) when every priced session
     *  resolves identical rates — lets formula lines name THE price. Absent
     *  when several models bill differently (totals stay per-session then). */
    moneyRates?: { w: number; r: number; q: number };
    /** #4899: Σ money-mirrored net savings (only priced sessions contribute). */
    savedUsdTotal: number;
    /** #4899 v2: Σ money-mirrored GROSS savings (avoided turns @ read rate).
     *  Only priced sessions contribute. */
    savedUsdGrossTotal: number;
    /** #4899 v3: fleet payback aggregation over sessions that HAVE fold USD
     *  data — spent/saved in dollars plus Σ actual post-fold turns so the
     *  client can render one break-even line. Absent when no session has it. */
    paybackUsdTotal?: { spent: number; saved: number; turns: number };
    /** #4899 v2: Σ hit-rate miss buckets in dollars across priced ledgered sessions. */
    missSplitUsdTotal?: { n: number; c: number; x: number };
    /** #4899: true when at least one session had a USD ledger or priced folds
     *  (else the money totals are meaningless — hide them, don't fake $0). */
    hasMoneyData: boolean;
    /** Σ compression re-read missed tokens across ledger sessions. */
    missCompTotal: number;
    /** Σ upstream-TTL-expiry / other-prefix-invalidation missed tokens across ledger sessions. */
    missTtlTotal: number;
    /** Σ input tokens across ledger sessions (denominator for the per-class hit-rate cost). */
    missInputTotal: number;
    /** Startup/test stub sessions (no requests/context/ledger) filtered out of every list. */
    hiddenEmpty: number;
    hitPct: number | null;
    blocks: number;
    byProtocol: Array<{ protocol: string; sessions: number; requests: number; inputTokens: number; cachedTokens: number; savedNet: number; folds: number; hitPct: number | null; missDropNew?: number; missDropComp?: number; missDropTtl?: number; savedUsd?: number }>;
    recent: WebSessionSummary[];
}

interface WebSessionDetail extends WebSessionSummary {
    lastInputTokens: number;
    compressCreditTokens: number;
    /** #3671 direction 4: decompress usage — whole-block restores. Lets a human
     *  judge what the retained originals are worth. */
    wholeBlockRestores: number;
    activePack?: string;
    /** Which client produced this session (plugin agent name or header/UA hint). */
    clientHint?: string;
    /** #4571: which engine served this session (see WebSessionSummary). */
    engineLane?: "inline" | "server";
    /** bili build that last persisted this session file (absent on pre-stamp files). */
    biliVersion?: string;
    /** #2671: effective storage mode at the session file's last write —
     *  "full"/"shadow" means an index.db copy exists, "legacy" means none
     *  (including full-blocked-by-encryption). Absent on pre-stamp files
     *  (client renders those as legacy). */
    storageMode?: string;
    /** Measured system-prompt size in tokens — the not-compressible baseline drawn
     *  under the trajectory chart. */
    systemPromptTokens?: number;
    /** #2117: char-count upper bound of the LAST outbound send (the fail-closed
     *  caliber) — rendered beside the main bar as an explicit BOUND, never as a
     *  reading; over-window here does not mean actually over-window. */
    contextUpperTokens?: number;
    /** #2117: route that measured the last usage-grade input (#1933 F2 provenance). */
    lastInputTokensOrigin?: string;
    /** #2117: wall-clock when the last usage-grade context value settled. */
    contextMeasuredAt?: number;
    /** #2117: the learned estimator calibration behind the displayed estimate —
     *  k̂ plus its evidence (samples admitted on this route+model, spread). */
    estimateCalibration?: { factor: number; origin?: string; model?: string; samples: number; spread: number };
    ledger: ReturnType<typeof buildSessionCacheReport> | null;
    /** Raw markdown of the handoff doc (handoffHtml rendered) — for the
     *  copy-markdown / download buttons. */
    handoffMd: string;
    handoffHtml: string;
    handoffTruncated: boolean;
    /** #9841: egress-plane handoff — the conversation as the egress_state
     *  table lists it: m-numbered rows in pos order, previews only, the
     *  original message loads one click at a time through the same /message
     *  endpoint the tree's leaves use. Absent for non-egress sessions (the
     *  pane falls back to handoffMd/handoffHtml). */
    handoffMsgs?: HandoffMsgRow[];
    /** #2102: this session's compression-conflict ledger (#1206) — the detail
     *  surface the global banner points users to; absent when empty. */
    conflicts?: Array<{ at: number; kind: string; detail: string }>;
    /** #2219: resolved client name for the per-client remediation hint (same
     *  resolution as the banner's clients[]); absent when unresolvable or when
     *  there are no conflicts. */
    conflictClient?: string;
    /** Context analysis: init size, nudge cadence, compression acceptance
     *  (harvest) rate, and the plain-language verdict — this process's live
     *  view (in-memory only; absent for sessions this bili process has not
     *  observed at least twice yet). */
    contextAnalysis?: ContextAnalysisView;
    /** #2904: no-ceiling output-budget degraded state for this session's last
     *  starved model ({model,value,ts}); absent when none holds. */
    outputBudgetDegraded?: { model: string; value: number; ts: number };
    blockDetails: Array<{
        blockId: string;
        tier: number;
        topic?: string;
        summary: string;
        compressedTokens: number;
        createdAt: number;
        startRef?: string;
        endRef?: string;
        /** #9774: the block's PROVEN message coverage — disjoint inclusive
         *  ledger-seq ranges (1-based ref display space) via the kernel's
         *  coveredRangesOf shim (legacy startSeq/endSeq lifted, -1/-1
         *  sentinel dropped). Absent when the fold proved no coverage;
         *  startRef/endRef are the actual covered frontier (#9883); the request
         *  span is kept in requestedStartRef/requestedEndRef for carrier identity. */
        coveredRanges?: Array<{ start: number; end: number }>;
        active: boolean;
        /** Present when the block's summary was written by the external
         *  summary chain — the web block badge mirrors /acp's "⚡ext". */
        external?: true;
        /** #3917: blockId of the tier-above block that folded THIS one in
         *  (`CompressionBlock.directBlockIds` inverted). Absent = tree root.
         *  The 压缩结构 tab rebuilds the tier tree from these edges. */
        parentBlockId?: string;
        /** #3917: blocks this one absorbed when it was created (T2 covers T1s,
         *  T3 covers T2s …); kept verbatim so the tree never has to infer. */
        directBlockIds: string[];
        /** #3917: Σ messages covered by this block AND its children — the
         *  "N 条消息" the tree line shows. */
        effectiveMessageCount: number;
        /** #3917: messages this block folded directly (not through children). */
        directMessageCount: number;
        /** #3917: direct messages resolved to their mNNNNN refs (unresolvable
         *  raw ids are omitted; `directMessageCount` still counts them). */
        directMessageRefs: string[];
        /** #3917: the block's direct messages as tree leaves — ref, role and a
         *  short preview only; the full text stays behind the lazy endpoint.
         *  `missing` marks a ref whose bytes are no longer stored (host prune). */
        directMessages: Array<{ ref: string; role?: string; toolName?: string; preview?: string; missing?: boolean }>;
        /** #3917: summary size on the wire — tokens (same estimator the kernel
         *  status uses) and UTF-8 bytes, so the tree can show size + ratio. */
        summaryTokens: number;
        summaryBytes: number;
    }>;
}

// ---------------------------------------------------------------------------
// #1937 bounded disk summary index
// ---------------------------------------------------------------------------

type DiskEntry = {
    abs: string;
    mtimeMs: number;
    size: number;
    savedAt: number;
    /** null = undecodable/corrupt or renamed file — skipped (logged), never fatal. */
    summary: WebSessionSummary | null;
    /** Resolved rates used to derive this summary's dollar fields. */
    priceKey?: string;
};

// #4990: read surface rides the persist process singleton (getStore) — a
// locally-constructed SessionStore re-ran the open-time path (integrity
// check, lockfile, migration, checkpoint) on the live main thread.

let byFile: Map<string, DiskEntry> | null = null;
let byId: Map<string, string> | null = null;
// #2180 review: latches the first pristine resolution — once sessions existed, a vanished
// root is breakage (#1937 stale snapshot), not "fresh install". Cleared on any successful walk.
let resolvedPristine = false;
let scanInFlight: Promise<void> | null = null;
let decodeCount = 0;
let detailDecodes = 0;

function yieldToGc(): Promise<void> {
    return new Promise((resolve) => setImmediate(resolve));
}

/** Recursive *.json walk under the sessions dir, stat-based (metadata only,
 *  no decoding). Excludes dotfiles (.bili-migration-* markers), temp files
 *  (.tmp-* kernel temps, *.tmp-enc-* codec temps) and legacy content-store
 *  sidecars (*.content-store.json — pre-#9228 payload bytes, not session
 *  records; they would fail validation anyway and can be huge). A TOP-LEVEL failure (missing
 *  dir / EACCES) throws so callers can distinguish "no data" from "unreadable";
 *  subdirectory failures skip that subtree. */
async function walkSessionFiles(dir: string): Promise<Array<{ abs: string; mtimeMs: number; size: number }>> {
    await readdir(dir);
    const out: Array<{ abs: string; mtimeMs: number; size: number }> = [];
    async function rec(d: string): Promise<void> {
        let entries;
        try {
            entries = await readdir(d, { withFileTypes: true });
        } catch {
            return;
        }
        for (const e of entries) {
            if (e.name.startsWith(".")) continue;
            const abs = path.join(d, e.name);
            if (e.isDirectory()) {
                await rec(abs);
                continue;
            }
            if (!e.name.endsWith(".json")) continue;
            // startsWith, not includes: parity with kernel walkJsonFiles — canonical names may
            // legitimately contain ".tmp-" mid-string (host labels keep dots); enc temps lack
            // the .json suffix so the gate above drops them anyway (#1939 review).
            if (e.name.startsWith(".tmp-") || e.name.endsWith(".content-store.json")) continue;
            if (!e.isFile()) continue;
            try {
                const st = await stat(abs);
                out.push({ abs, mtimeMs: st.mtimeMs, size: st.size });
            } catch {
                // vanished mid-walk
            }
        }
    }
    await rec(dir);
    return out;
}

/** Absolute paths of files already covered by LIVE pool entries. Their disk
 *  twins are overridden per-id by the live summaries anyway, so decoding them
 *  during a scan is pure waste; skipping leaves NO cache entry, which means a
 *  later evict (which rewrites the file) is picked up on the next refresh. */
function liveCoveredPaths(dir: string): Set<string> {
    const out = new Set<string>();
    for (const s of listSessions()) {
        for (const rel of [
            relPathFor(s.id, s.meta.protocol, s.meta.upstreamOrigin),
            relPathFor(s.id),
            flatFileNameFor(s.id),
        ]) {
            out.add(path.join(dir, rel));
        }
    }
    return out;
}

/** #3199: how much newer a session file's mtime may be than its unified row's
 *  updated_at before the row counts as stale and the file must be decoded.
 *  Normal writes always land AFTER their row (guardedBuild ingests before the
 *  JSON flush; updated_at is stamped at build time), so a bare mtime >=
 *  updatedAt test would decode everything — the window absorbs that lag while
 *  still catching bypass writes (#408 clamp, #286 rekey) and manual edits once
 *  they age out. Exposure is display-only and self-healing: shadow detail
 *  views always read the file, and any activity re-ingests the row. */
const SHADOW_ROW_STALE_WINDOW_MS = 5 * 60 * 1000;

/** #3199: basename → freshest unified row claiming that filename. Session
 *  filenames derive from the session id (sha256 prefix), so row→file needs no
 *  stat and no decode — the walk's own basenames are the join key (the same
 *  three candidates liveCoveredPaths builds per live id). */
function rowClaimsByBasename(rows: WebSummaryRow[]): Map<string, WebSummaryRow> {
    const claims = new Map<string, WebSummaryRow>();
    for (const r of rows) {
        const candidates = [
            relPathFor(r.sessionId, r.protocol, r.origin),
            relPathFor(r.sessionId),
            flatFileNameFor(r.sessionId),
        ];
        for (const rel of candidates) {
            const base = path.basename(rel);
            const cur = claims.get(base);
            if (!cur || r.updatedAt > cur.updatedAt) claims.set(base, r);
        }
    }
    return claims;
}

// #2260(F)/#2180 follow-up: bili's own infra dirs created under the data root
// BEFORE any session exists (ensureRootCA() makes <data>/ca at proxy start) —
// their presence alone must not read as "misconfigured". The set is closed by
// construction: paths.ts writes only `sessions` and `ca` directly under it.
const DATA_DIR_INFRA_ENTRIES = new Set(["ca"]);

/** #2180: a top-level ENOENT means "pristine" — no session file can exist
 *  anywhere — only when the DEFAULT layout is in effect: BILI_SESSIONS_DIR
 *  unset AND no `sessions.dir` config key AND the XDG data root either absent or holding ONLY bili's own infra
 *  dirs (a fresh install where ensureRootCA() already ran). An explicit
 *  override pointing nowhere, or a data root containing anything else, stays
 *  loud (#1937): silence there would hide a moved/misconfigured path while
 *  real sessions sit elsewhere. */
function isPristineSessionsRoot(error: unknown): boolean {
    if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") return false;
    if (sessionsDirRelocated()) return false;
    let entries: string[];
    try {
        statSync(dataDir());
        entries = readdirSync(dataDir());
    } catch (e) {
        return (e as NodeJS.ErrnoException).code === "ENOENT";
    }
    return entries.every((entry) => DATA_DIR_INFRA_ENTRIES.has(entry));
}

/** Single-flight index refresh. Steady-state cost is one stat per file and
 *  one price lookup per distinct model/origin; new/changed files or summaries
 *  whose resolved prices changed are decoded, one at a time with a
 *  GC checkpoint between files, and the parsed record is dropped immediately
 *  after summary extraction. Top-level walk failure: serve the previous
 *  snapshot when one exists, else propagate (→ HTTP 500, visible in UI) —
 *  except a pristine default layout BEFORE any successful walk (#2180), which
 *  resolves to an EMPTY index instead of failing. */
async function refreshIndex(): Promise<void> {
    if (scanInFlight) return scanInFlight;
    const run = (async () => {
        const store = getStore();
        const dir = store.dir;
        let files: Array<{ abs: string; mtimeMs: number; size: number }>;
        try {
            files = await walkSessionFiles(dir);
        } catch (error) {
            if (!(byFile === null || resolvedPristine) || !isPristineSessionsRoot(error)) throw error;
            byFile = new Map<string, DiskEntry>();
            byId = new Map<string, string>();
            if (!resolvedPristine) {
                resolvedPristine = true;
                log("info", `[acp-web] sessions dir ${dir} not created yet (fresh install) — serving empty index (#2180)`);
            }
            return;
        }
        const prev = byFile ?? new Map<string, DiskEntry>();
        const next = new Map<string, DiskEntry>();
        const prices = new Map<string, string>();
        const priceKey = (summary: WebSessionSummary, fresh = false): string => {
            const modelKey = JSON.stringify([summary.model, summary.upstreamOrigin]);
            let key = prices.get(modelKey);
            if (fresh || key === undefined) {
                const price = livePriceForModel(summary.model, summary.upstreamOrigin);
                key = JSON.stringify(price ? [price.input, price.output, price.cacheRead, price.cacheWrite] : null);
                prices.set(modelKey, key);
            }
            return key;
        };
        const covered = liveCoveredPaths(dir);
        // #3199: shadow mode adopts fresh unified rows instead of decoding the
        // files they describe — cold-start cost drops from "decode the whole
        // corpus" to one SQL + one stat per file. Full mode never walks here
        // (its rows are authoritative); legacy has no rows; both keep the
        // plain decode path below.
        let claims: Map<string, WebSummaryRow> | null = null;
        if (store.webSummaryBaseline() === "reconcile") {
            const rows = store.unifiedWebSummaries();
            if (rows !== null) claims = rowClaimsByBasename(rows);
        }
        for (const f of files) {
            if (covered.has(f.abs)) continue;
            const p = prev.get(f.abs);
            if (p && p.mtimeMs === f.mtimeMs && p.size === f.size && (!p.summary || p.priceKey === priceKey(p.summary))) {
                next.set(f.abs, p);
                continue;
            }
            const claim = claims?.get(path.basename(f.abs));
            if (claim && f.mtimeMs - claim.updatedAt <= SHADOW_ROW_STALE_WINDOW_MS) {
                const summary = summaryFromRow(claim);
                next.set(f.abs, { abs: f.abs, mtimeMs: f.mtimeMs, size: f.size, savedAt: claim.updatedAt, summary, priceKey: priceKey(summary, true) });
                continue;
            }
            decodeCount++;
            const entry: DiskEntry = { abs: f.abs, mtimeMs: f.mtimeMs, size: f.size, savedAt: 0, summary: null };
            const relName = path.relative(dir, f.abs);
            const raw = await store.readRawFile(f.abs);
            if (raw && typeof raw === "object") {
                const r = raw as Record<string, unknown>;
                const rec = r.payload && typeof r.payload === "object" ? r.payload : raw;
                if (isValidRecord(rec)) {
                    const meta = (rec.meta && typeof rec.meta === "object" ? rec.meta : {}) as Record<string, unknown>;
                    const proto = typeof meta.protocol === "string" ? meta.protocol : typeof rec.protocol === "string" ? rec.protocol : undefined;
                    const origin = typeof meta.upstreamOrigin === "string" ? meta.upstreamOrigin : typeof rec.upstreamOrigin === "string" ? rec.upstreamOrigin : undefined;
                    if (fileNameMatchesId(path.basename(f.abs), rec.id, proto, origin)) {
                        entry.savedAt = typeof rec.savedAt === "number" ? rec.savedAt : Date.now();
                        entry.summary = summaryFromRecord(rec);
                        // A config reload can run during the file read. Stamp the
                        // rates used now, not a memo from before that await.
                        entry.priceKey = priceKey(entry.summary, true);
                    } else {
                        log("warn", `[acp-web] skipping ${relName}: filename does not match record id`);
                    }
                } else {
                    log("warn", `[acp-web] skipping invalid session file ${relName}`);
                }
            } else {
                log("warn", `[acp-web] skipping undecodable session file ${relName}`);
            }
            next.set(f.abs, entry);
            await yieldToGc();
        }
        const nextById = new Map<string, string>();
        for (const e of next.values()) {
            if (!e.summary) continue;
            const cur = nextById.get(e.summary.id);
            if (cur === undefined) {
                nextById.set(e.summary.id, e.abs);
                continue;
            }
            const curE = next.get(cur)!;
            if (e.savedAt > curE.savedAt || (e.savedAt === curE.savedAt && e.mtimeMs > curE.mtimeMs)) {
                nextById.set(e.summary.id, e.abs);
            }
        }
        byFile = next;
        byId = nextById;
        resolvedPristine = false;
    })();
    scanInFlight = run.finally(() => { scanInFlight = null; });
    try {
        await scanInFlight;
    } catch (error) {
        if (!byFile) throw error;
        log("warn", `[acp-web] sessions index refresh failed, serving last known index: ${String(error)}`);
    }
}

function ensureIndex(): Promise<Map<string, DiskEntry>> {
    return refreshIndex().then(() => byFile!);
}

/** Test hooks: reset the index (memo + the persist store singleton it rides —
 *  its dir was resolved at construction, so a changed BILI_SESSIONS_DIR needs a
 *  fresh one, #4990) and read decode accounting (decodedTotal = index-scan
 *  decodes, detailDecodes = lazy single-file detail loads — together the
 *  structural proof that steady-state scans cost zero decodes and a detail
 *  never re-scans, #1937). */
export function _resetDiskCacheForTest(): void {
    // Closes the store before nulling it — in unified modes the singleton holds
    // an index.db handle that would leak past rmSync on Windows (#2690 review-4).
    _resetStoreForTest();
    byFile = null;
    byId = null;
    resolvedPristine = false;
    scanInFlight = null;
    decodeCount = 0;
    detailDecodes = 0;
    detailInFlight.clear();
}

export function _diskScanStatsForTest(): { files: number; decodedTotal: number; detailDecodes: number } {
    let files = 0;
    if (byFile) for (const e of byFile.values()) if (e.summary) files += 1;
    return { files, decodedTotal: decodeCount, detailDecodes };
}

// ---------------------------------------------------------------------------
// Summary extraction
// ---------------------------------------------------------------------------

/** The minimal shape summaryOf actually reads — satisfied by a live Session
 *  AND by a persisted record normalizer, so list rows never need a full
 *  Session construction (#1937). */
interface SummarySource {
    id: string;
    meta: { protocol?: string; upstreamOrigin?: string; label?: string; title?: string; hostTitle?: string };
    stats: { requests: number; tokensSaved: number; inputTokens: number; cachedTokens: number; outputTokens: number; contextTokens: number; contextTokensSource?: "usage" | "estimate"; lastUsageGradeTokens?: number; lastInputTokensSource?: "usage" | "estimate" | "overflow-arm"; contextEstimateTokens?: number; contextEstimateCalibrated?: boolean; costUsd?: { input: number; cacheRead: number; cacheWrite: number; output: number } };
    metadata: Record<string, unknown>;
    state: { blocks: Array<{ topic?: string; summary: string; active?: boolean; compressedTokens?: number }> };
    lastSeen: number;
    restored?: boolean;
}

function num(v: unknown, fallback = 0): number {
    return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

function str(v: unknown): string | undefined {
    return typeof v === "string" && v.length > 0 ? v : undefined;
}

/** #4899 v2 (owner design): the dollar faces of the panel are a DERIVED VIEW.
 *  They recompute on every fetch from the CURRENTLY resolved price table
 *  (`billing.prices` overrides > models.dev snapshot) — never gated on
 *  request-time stamps. A session created yesterday shows dollars as soon as
 *  its model resolves a price; editing a price re-prices every token number
 *  instantly. Purpose: see whether compression saves MONEY given the model's
 *  differing input/output/cache rates — an estimate by design, not an invoice.
 *  Host-aware like the pricing editor (`handlePricingGet`). */
function livePriceForSummary(s: SummarySource): LivePrice | undefined {
    const model = typeof s.metadata.lastModel === "string" && s.metadata.lastModel.length > 0 ? s.metadata.lastModel : undefined;
    return livePriceForModel(model, s.meta.upstreamOrigin);
}

function livePriceForModel(model: string | undefined, upstreamOrigin: string | undefined): LivePrice | undefined {
    if (!model) return undefined;
    let host: string | undefined;
    if (upstreamOrigin) {
        try { host = new URL(upstreamOrigin).host; } catch { host = undefined; }
    }
    return resolveBillingPrice(model, host);
}

/** Absolute $/Mtok profile {w,r,q} for the fold economics mirror, newest
 *  source first: (1) the live-resolved tier prices (input / cacheRead /
 *  output) — always fresh, so price edits propagate; (2) a stamped ABSOLUTE
 *  profile (model no longer in any price table); (3) legacy dimensionless
 *  ratio profiles anchored against the stamped billing price (kernel defaults
 *  1/0.1/4 fill partial profiles, as before). Nothing usable → undefined:
 *  tokens only, never fabricated dollars. */
function savedUsdProfileForSummary(s: SummarySource, live?: LivePrice): { w: number; r: number; q: number } | undefined {
    if (live !== undefined) return { w: live.cacheWrite, r: live.cacheRead, q: live.output };
    const o = s.metadata["cachePriceProfile"];
    if (!o || typeof o !== "object" || Array.isArray(o)) return undefined;
    const rec = o as Record<string, unknown>;
    const f = (x: unknown): number | undefined => (typeof x === "number" && Number.isFinite(x) && x >= 0 ? x : undefined);
    const w = f(rec.w), r = f(rec.r), q = f(rec.q);
    if (w === undefined && r === undefined && q === undefined) return undefined;
    const filled = { w: w ?? 1, r: r ?? 0.1, q: q ?? 4 };
    if (s.metadata["cachePriceProfileAbs"] === true) return filled;
    // Legacy dimensionless ratios: anchor against the stamped billing price's
    // input rate when present — kept as a last resort for models that resolve
    // nowhere today but were priced at request time.
    const bp = s.metadata["billingPrice"];
    const input = bp && typeof bp === "object" ? f((bp as Record<string, unknown>).input) : undefined;
    return input === undefined ? undefined : { w: filled.w * input, r: filled.r * input, q: filled.q * input };
}

/** Normalizer mirroring buildSession's v1-flat → grouped fallback for exactly
 *  the fields summaryOf consumes (no blockContents/messages/state merge —
 *  those are the heavy parts this index deliberately avoids). */
function summaryFromRecord(rec: unknown): WebSessionSummary {
    const r = rec as Record<string, unknown>;
    const meta = (r.meta && typeof r.meta === "object" ? r.meta : {}) as Record<string, unknown>;
    const stats = (r.stats && typeof r.stats === "object" ? r.stats : {}) as Record<string, unknown>;
    const state = (r.state && typeof r.state === "object" ? r.state : {}) as Record<string, unknown>;
    const blocksRaw = Array.isArray(state.blocks) ? state.blocks : [];
    const source: SummarySource = {
        id: String(r.id),
        meta: {
            protocol: str(meta.protocol) ?? str(r.protocol),
            upstreamOrigin: str(meta.upstreamOrigin) ?? str(r.upstreamOrigin),
            label: str(meta.label) ?? str(r.label),
            title: str(meta.title),
            hostTitle: str(meta.hostTitle),
        },
        stats: {
            requests: num(stats.requests, num(r.requests)),
            tokensSaved: num(stats.tokensSaved, num(r.tokensSaved)),
            inputTokens: num(stats.inputTokens, num(r.inputTokens)),
            cachedTokens: num(stats.cachedTokens, num(r.cachedTokens)),
            outputTokens: num(stats.outputTokens, num(r.outputTokens)),
            contextTokens: Math.max(0, num(stats.contextTokens, num(r.contextTokens))),
            // #1839: mirror buildSession's narrowing (persist.ts) — grouped stats
            // only, so list rows always agree with detail rows; legacy files lack it.
            contextTokensSource: stats.contextTokensSource === "usage" || stats.contextTokensSource === "estimate" ? stats.contextTokensSource : undefined,
            // #2117 x #1937: display-caliber fields — without these the bounded
            // index rows fall back to the char-count bound for evicted sessions.
            lastUsageGradeTokens: num(stats.lastUsageGradeTokens) > 0 ? num(stats.lastUsageGradeTokens) : undefined,
            lastInputTokensSource: stats.lastInputTokensSource === "usage" || stats.lastInputTokensSource === "estimate" || stats.lastInputTokensSource === "overflow-arm" ? stats.lastInputTokensSource : undefined,
            contextEstimateTokens: num(stats.contextEstimateTokens) > 0 ? num(stats.contextEstimateTokens) : undefined,
            contextEstimateCalibrated: typeof stats.contextEstimateCalibrated === "boolean" ? stats.contextEstimateCalibrated : undefined,
            costUsd: validCostUsd(stats.costUsd),
        },
        metadata: (r.metadata && typeof r.metadata === "object" ? r.metadata : {}) as Record<string, unknown>,
        state: { blocks: blocksRaw.filter((b) => !!b && typeof b === "object") as Array<{ topic?: string; summary: string }> },
        lastSeen: typeof r.savedAt === "number" ? r.savedAt : Date.now(),
        restored: true,
    };
    return summaryOf(source, false);
}

/** #2960 R2.2: build the same SummarySource the disk index builds, but from
 *  a unified-index row — no envelope file decode. The synthetic blocks array
 *  carries: length = ALL blocks count (summaryOf's `blocks` field), entry [0]
 *  = the first block's topic/summary lead plus the ACTIVE-block compressed
 *  token sum (blocksSaved floor), remaining entries inactive fillers that
 *  summaryOf skips for both derivation and the firstBlockHint `.find`. */
function summaryFromRow(row: import("../storage/store.js").WebSummaryRow): WebSessionSummary {
    let stats: Record<string, unknown> = {};
    let metadata: Record<string, unknown> = {};
    try { stats = JSON.parse(row.statsJson) as Record<string, unknown>; } catch { /* malformed: empty like a missing field */ }
    try { metadata = JSON.parse(row.metadataJson) as Record<string, unknown>; } catch { /* same */ }
    const blocks = Array.from(
        { length: row.blocks },
        (_, i) =>
            i === 0 && (row.firstTopic !== null || row.firstSummary !== null)
                ? { topic: row.firstTopic ?? undefined, summary: row.firstSummary ?? "", active: true, compressedTokens: row.activeCompressedTokens }
                : { summary: "", active: false },
    );
    const source: SummarySource = {
        id: row.sessionId,
        meta: {
            protocol: str(row.protocol),
            upstreamOrigin: str(row.origin),
            label: str(row.label),
            title: row.title,
            hostTitle: row.hostTitle,
        },
        stats: {
            requests: num(stats.requests),
            tokensSaved: num(stats.tokensSaved),
            inputTokens: num(stats.inputTokens),
            cachedTokens: num(stats.cachedTokens),
            outputTokens: num(stats.outputTokens),
            contextTokens: Math.max(0, num(stats.contextTokens)),
            contextTokensSource: stats.contextTokensSource === "usage" || stats.contextTokensSource === "estimate" ? stats.contextTokensSource : undefined,
            lastUsageGradeTokens: num(stats.lastUsageGradeTokens) > 0 ? num(stats.lastUsageGradeTokens) : undefined,
            lastInputTokensSource: stats.lastInputTokensSource === "usage" || stats.lastInputTokensSource === "estimate" || stats.lastInputTokensSource === "overflow-arm" ? stats.lastInputTokensSource : undefined,
            contextEstimateTokens: num(stats.contextEstimateTokens) > 0 ? num(stats.contextEstimateTokens) : undefined,
            contextEstimateCalibrated: typeof stats.contextEstimateCalibrated === "boolean" ? stats.contextEstimateCalibrated : undefined,
            costUsd: validCostUsd(stats.costUsd),
        },
        metadata,
        state: { blocks },
        lastSeen: row.updatedAt,
        restored: true,
    };
    const s = summaryOf(source, false);
    if ((row.egressRecords ?? 0) > 0) s.hasEgress = true;
    return s;
}

function hitPct(input: number, cached: number): number | null {
    return input > 0 ? Math.round((cached / input) * 100) : null;
}

function summaryOf(s: SummarySource, live: boolean): WebSessionSummary {
    // Dual-source token counters: session.stats accumulates upstream-reported
    // usage; metadata.cacheLedger.agg accumulates the ACP/web ledger samples.
    // Per-field MAX (the sources overlap, never sum). Read-only on purpose:
    // getCacheLedger() would bootstrap/mutate session.metadata instead.
    const led = s.metadata["cacheLedger"] as {
        agg?: { requests?: number; input?: number; cached?: number; output?: number; nc?: number; cr?: number; tr?: number; switches?: number; switchMissed?: number; keySwitches?: number; keySwitchMissed?: number };
        folds?: Array<{ S?: number; sigma?: number; T?: number; requestsAfter?: number; bid?: string }>;
    } | undefined;
    // #2202: per-block coverage evidence (reconcileFoldCoverage's record) — a
    // fold is coverage-lost iff it was VERIFIED present at least once and its
    // covered ids are now entirely off the wire. Live state: self-heals when
    // the host resends the originals again.
    const covAll = s.metadata[METADATA_FOLD_COVERAGE] as Record<string, { p?: number; r?: number; t?: number; e?: 1 }> | undefined;
    // #3756 follow-up: snapshot-render shadow counters (view computed, never
    // emitted) — surfaced on the list row so the panel can watch the render
    // engine's health across the fleet before the rollout flip.
    const shadowBlob = s.metadata["snapshotShadow"] as { turns?: number; errors?: number; lastClass?: string; lastReason?: string } | undefined;
    const agg = led;
    // #4899 v2: resolve THIS session's price live, once per fetch (see the
    // helpers' docs). Drives every dollar face below — old or new session alike.
    const livePrice = livePriceForSummary(s);
    const usdProf = savedUsdProfileForSummary(s, livePrice);
    const requests = Math.max(s.stats.requests ?? 0, agg?.agg?.requests ?? 0);
    const inputTokens = Math.max(s.stats.inputTokens ?? 0, agg?.agg?.input ?? 0);
    const cachedTokens = Math.max(s.stats.cachedTokens ?? 0, agg?.agg?.cached ?? 0);
    const outputTokens = Math.max(s.stats.outputTokens ?? 0, agg?.agg?.output ?? 0);
    const hasLedger = Boolean(agg?.agg && (agg.agg.requests ?? 0) > 0);
    // Fold economics straight off the stored ledger (read-only — no report build):
    // mirrors acp-kernel summarizeFoldEconomics() so the dashboard can split
    // "compressed away" (gross) from "net saving after re-pay & summary cost".
    let hasFolds = false, grossSaved = 0, netSaved = 0, repayCost = 0, summaryCost = 0, foldCount = 0;
    let coverageLostFolds = 0, coverageLostFrozenTokens = 0;
    for (const f of led?.folds ?? []) {
        hasFolds = true;
        foldCount += 1;
        const S = f.S ?? 0, sig = f.sigma ?? 0, rep = f.T ?? 0, ra = f.requestsAfter ?? 0;
        const avoided = (S - sig) * ra;
        grossSaved += avoided;
        netSaved += avoided - rep - sig;
        repayCost += rep;
        summaryCost += sig;
        const cov = f.bid !== undefined ? covAll?.[f.bid] : undefined;
        if (cov !== undefined && cov.e === 1 && (cov.p ?? 0) + (cov.r ?? 0) === 0) {
            coverageLostFolds += 1;
            coverageLostFrozenTokens += Math.max(0, avoided);
        }
    }
    // #2734: stats.tokensSaved is a dead counter upstream (no incrementer since
    // the kernel import — restored sessions carry a stale stamp, newer ones 0).
    // Derive the display value from active blocks (gross original tokens under
    // fold) and keep the stored stat as a floor, so pre-tagging sessions that
    // still have a real accumulated value never regress.
    let blocksSaved = 0;
    for (const b of s.state.blocks) if (b.active !== false) blocksSaved += b.compressedTokens ?? 0;
    const tokensSaved = Math.max(s.stats.tokensSaved ?? 0, blocksSaved);
    // #4899 v2: spend — the persisted per-request ledger wins when present
    // (exact beats estimated); otherwise derive from the displayed tokens ×
    // the live tier rates (fresh input @ input rate, cached @ read rate,
    // output @ output rate). Unpriced model → undefined: tokens only, never
    // fabricated dollars.
    const costLedger = validCostUsd(s.stats.costUsd);
    const persistedSum = costLedger === undefined ? 0 : costLedger.input + costLedger.cacheRead + costLedger.cacheWrite + costLedger.output;
    const costUsd: { input: number; cacheRead: number; cacheWrite: number; output: number; total: number; estimated?: boolean } | undefined =
        costLedger !== undefined && persistedSum > 0
            ? { input: costLedger.input, cacheRead: costLedger.cacheRead, cacheWrite: costLedger.cacheWrite, output: costLedger.output, total: persistedSum }
            : (() => {
                  if (livePrice === undefined) return undefined;
                  const cachedPart = Math.min(Math.max(0, cachedTokens), Math.max(0, inputTokens));
                  const freshPart = Math.max(0, inputTokens) - cachedPart;
                  const inputSide = (freshPart * livePrice.input) / 1e6;
                  const cacheSide = (cachedPart * livePrice.cacheRead) / 1e6;
                  const outputSide = (outputTokens * livePrice.output) / 1e6;
                  const total = inputSide + cacheSide + outputSide;
                  return total > 0
                      ? { input: inputSide, cacheRead: cacheSide, cacheWrite: 0, output: outputSide, total, estimated: true }
                      : undefined;
              })();
    // Savings — net-$ mirror through the canonical fold formula (validated in
    // billing.ts + tests/billing-prices.test.ts), gross-$ = avoided turns at
    // the read rate; fold-less sessions estimate flat at the live INPUT rate
    // (uncompressed, those tokens would have been re-sent as input; nothing
    // repayable is known, so gross == net here).
    const foldsArr = led?.folds ?? [];
    let savedUsd: number | undefined;
    let savedUsdGross: number | undefined;
    let payback: WebSessionSummary["payback"];
    if (hasFolds && usdProf !== undefined) {
        const net = savedUsdFromFolds(foldsArr, usdProf);
        if (net !== undefined) {
            savedUsd = net;
            // #4899 v3: payback decomposition — same canonical formula as
            // savedUsdFromFolds (net = gross − oneTime), with the one-time
            // terms separated on screen: full-price replay (w−r)·T, summary
            // output q·σ, and the r·S credit for content that was cached
            // before the fold (hence net == gross − spent holds by
            // construction — no second arithmetic the user can't reconcile).
            let gross = 0, replayUsd = 0, sigmaUsd = 0, creditUsd = 0, actualTurns = 0;
            for (const f of foldsArr) {
                const S = f.S ?? 0, sig = f.sigma ?? 0, T = f.T ?? 0, ra = f.requestsAfter ?? 0;
                gross += ((S - sig) * ra * usdProf.r) / 1e6;
                replayUsd += ((usdProf.w - usdProf.r) * T) / 1e6;
                sigmaUsd += (usdProf.q * sig) / 1e6;
                creditUsd += (usdProf.r * S) / 1e6;
                actualTurns += ra;
            }
            savedUsdGross = gross;
            const spentUsd = replayUsd + sigmaUsd - creditUsd;
            const avgPerTurn = actualTurns > 0 ? gross / actualTurns : 0;
            payback = {
                spentUsd: Math.round(spentUsd * 1e4) / 1e4,
                replayUsd: Math.round(replayUsd * 1e4) / 1e4,
                sigmaUsd: Math.round(sigmaUsd * 1e4) / 1e4,
                creditUsd: Math.round(creditUsd * 1e4) / 1e4,
                normalOutputUsd: Math.round((Math.max(0, outputTokens - summaryCost) * usdProf.q) / 1e6 * 1e4) / 1e4,
                ...(spentUsd > 0 && avgPerTurn > 0 ? { breakevenTurns: Math.round((spentUsd / avgPerTurn) * 100) / 100 } : {}),
                actualTurns,
            };
        }
    } else if (!hasFolds && livePrice !== undefined && tokensSaved > 0) {
        savedUsd = savedUsdGross = (tokensSaved * livePrice.input) / 1e6;
    }
    // Dollar face of the hit-rate miss buckets: genuinely-new content bills at
    // the input rate; compression/TTL repays are cache reads.
    const missUsd = hasLedger && livePrice !== undefined && ((agg?.agg?.nc ?? 0) + (agg?.agg?.cr ?? 0) + (agg?.agg?.tr ?? 0)) > 0
        ? { n: ((agg?.agg?.nc ?? 0) * livePrice.input) / 1e6, c: ((agg?.agg?.cr ?? 0) * livePrice.cacheRead) / 1e6, x: ((agg?.agg?.tr ?? 0) * livePrice.cacheRead) / 1e6 }
        : undefined;
    // #4899 v4: publish the unit rates this session's dollars were computed
    // with so the panel can print them INSIDE the formulas (fold math uses
    // usdProf; spend/miss mirrors use livePrice — same tiers whenever both).
    const rates = usdProf !== undefined
        ? { w: usdProf.w, r: usdProf.r, q: usdProf.q }
        : livePrice !== undefined
            ? { w: livePrice.cacheWrite, r: livePrice.cacheRead, q: livePrice.output }
            : undefined;
    // Untitled sessions: fall back to the first compression block's topic/summary lead.
    const firstBlockHint = firstBlockTopicLead(s.state.blocks) ?? "";
    // #1426: which client this session came from (plugin stamp wins, then sniff/UA hint).
    const metaRec = s.metadata as Record<string, unknown>;
    // Host-stamped parent for a subagent/derived session. New sessions
    // stamp derivedFromSessionId; keep derivedFrom as the legacy fallback.
    const parentSessionId = str(metaRec["derivedFromSessionId"]) ?? str(metaRec["derivedFrom"]);
    // #2155: active self-heal state (zombie plugin degrade / nudge
    // suppression) — surface it so the web list can badge the session.
    const shRaw = metaRec["selfHeal"];
    const selfHeal = shRaw !== null && typeof shRaw === "object"
        && typeof (shRaw as Record<string, unknown>)["detected"] === "string"
        && typeof (shRaw as Record<string, unknown>)["action"] === "string"
        && typeof (shRaw as Record<string, unknown>)["since"] === "number"
        ? { detected: (shRaw as Record<string, unknown>)["detected"] as string, action: (shRaw as Record<string, unknown>)["action"] as string, since: (shRaw as Record<string, unknown>)["since"] as number }
        : undefined;
    // #2740: this session's Claude Code auto-mode verdicts were answered locally
    // by bili (forged allow, zero egress) — surface it so the list can badge the session.
    const amfRaw = metaRec["autoModeForge"];
    const autoModeForge = amfRaw !== null && typeof amfRaw === "object"
        && typeof (amfRaw as Record<string, unknown>)["count"] === "number"
        && typeof (amfRaw as Record<string, unknown>)["lastAt"] === "number"
        ? { count: (amfRaw as Record<string, unknown>)["count"] as number, lastAt: (amfRaw as Record<string, unknown>)["lastAt"] as number, ...(typeof (amfRaw as Record<string, unknown>)["lastVariant"] === "string" ? { lastVariant: (amfRaw as Record<string, unknown>)["lastVariant"] as string } : {}) }
        : undefined;
    const clientHint = typeof metaRec["pluginAgent"] === "string" && metaRec["pluginAgent"]
        ? metaRec["pluginAgent"] as string
        : typeof metaRec["clientHint"] === "string" && metaRec["clientHint"] ? metaRec["clientHint"] as string : "";
    // #4571: engine-lane stamp (handle.ts); only the two known values pass —
    // anything else in a hand-edited file renders as "not stamped".
    const engineLane = metaRec["engineLane"] === "inline" || metaRec["engineLane"] === "server" ? metaRec["engineLane"] : undefined;
    // #3376: idle cache-keepalive state — memory-only, so live rows only.
    const keepalive = live ? keepaliveStatusFor(s.id) : undefined;
    const best = displayContextBest(s);
    // Subagent dispatch prompts are identical across children, so an old
    // set-once title may be pure boilerplate. displaySessionTitle falls back
    // to the first block topic for display; a real host-provided title wins.
    const displayTitle = displaySessionTitle(s.meta.hostTitle, s.meta.title, firstBlockHint);
    return {
        id: s.id,
        ...(best ? { contextBest: best } : {}),
        // #2322: a host-provided name (pi /name) outranks the derived
        // first-message title everywhere the row feeds (list, search, export).
        ...(displayTitle ? { title: displayTitle } : {}),
        // #1426: meta.label is auto-stamped with the session id on many clients —
        // treat label === id as "no title" so lists/details show 无标题 + block hint.
        ...(s.meta.label && s.meta.label !== s.id ? { label: s.meta.label } : {}),
        ...(s.meta.protocol ? { protocol: s.meta.protocol } : {}),
        ...(s.meta.upstreamOrigin ? { upstreamOrigin: s.meta.upstreamOrigin } : {}),
        ...(shadowBlob && (shadowBlob.turns ?? 0) > 0
            ? { snapshotShadow: { turns: shadowBlob.turns as number, errors: shadowBlob.errors ?? 0, lastClass: (shadowBlob.lastClass as "watch" | "degraded" | "error") ?? "watch", ...(shadowBlob.lastReason ? { lastReason: shadowBlob.lastReason } : {}) } }
            : {}),
        live,
        requests,
        ...(requests >= SLOW_SESSION_REQUESTS_WARN ? { slowSession: { requests } } : {}),
        contextTokens: s.stats.contextTokens,
        ...(s.stats.contextTokensSource ? { contextTokensSource: s.stats.contextTokensSource } : {}),
        tokensSaved,
        inputTokens,
        cachedTokens,
        outputTokens,
        cacheHitPct: hitPct(inputTokens, cachedTokens),
        blocks: s.state.blocks.length,
        ...(typeof s.metadata.effectiveContextLimit === "number" ? { contextWindow: s.metadata.effectiveContextLimit } : {}),
        ...(selfHeal ? { selfHeal } : {}),
        ...(autoModeForge ? { autoModeForge } : {}),
        ...(keepalive ? { keepalive } : {}),
        lastSeen: new Date(s.lastSeen).toISOString(),
        ...(s.restored ? { restored: true } : {}),
        ...(hasLedger ? { hasLedger: true } : {}),
        ...(firstBlockHint ? { firstBlockHint } : {}),
        ...(parentSessionId ? { parentSessionId } : {}),
        ...(hasFolds ? { grossSaved, netSaved, repayCost, summaryCost, foldCount } : {}),
        ...(typeof s.metadata.lastModel === "string" && s.metadata.lastModel.length > 0 ? { model: s.metadata.lastModel } : {}),
        ...(costUsd !== undefined ? { costUsd } : {}),
        ...(savedUsd !== undefined ? { savedUsd: Math.round(savedUsd * 1e4) / 1e4 } : {}),
        ...(savedUsdGross !== undefined ? { savedUsdGross: Math.round(savedUsdGross * 1e4) / 1e4 } : {}),
        ...(payback !== undefined ? { payback } : {}),
        ...(rates !== undefined ? { rates } : {}),
        ...(missUsd !== undefined
            ? { missSplitUsd: { n: Math.round(missUsd.n * 1e4) / 1e4, c: Math.round(missUsd.c * 1e4) / 1e4, x: Math.round(missUsd.x * 1e4) / 1e4 } }
            : {}),
        ...(hasFolds && coverageLostFolds > 0 ? { coverageLostFolds, coverageLostFrozenTokens } : {}),
        ...(hasLedger ? { newContent: agg?.agg?.nc ?? 0, compRepay: agg?.agg?.cr ?? 0, ttlRepay: agg?.agg?.tr ?? 0 } : {}),
        ...(typeof agg?.agg?.input === "number" && agg.agg.input > 0
            ? {
                  missDropNew: Math.round(((agg.agg.nc ?? 0) / agg.agg.input) * 1000) / 10,
                  missDropComp: Math.round(((agg.agg.cr ?? 0) / agg.agg.input) * 1000) / 10,
                  missDropTtl: Math.round(((agg.agg.tr ?? 0) / agg.agg.input) * 1000) / 10,
              }
            : {}),
        ...(typeof agg?.agg?.switches === "number" && agg.agg.switches > 0
            ? { modelSwitches: agg?.agg.switches, switchMissedTokens: agg?.agg?.switchMissed ?? 0 }
            : {}),
        ...(typeof agg?.agg?.keySwitches === "number" && agg.agg.keySwitches > 0
            ? { keySwitches: agg.agg.keySwitches, keySwitchMissedTokens: agg?.agg?.keySwitchMissed ?? 0 }
            : {}),
        ...(clientHint ? { clientHint } : {}),
        ...(engineLane ? { engineLane } : {}),
    };
}

/** Every known session, newest activity first. Live entries take precedence
 *  over their disk twin (disk files lag by up to the store's write debounce). */
/** Sessions without any trace of activity — reqs<=1, zero context tokens, no
 *  compression blocks, no cache ledger (startup & test stubs). Hidden from every
 *  list (#1426 user ask); still reachable through a direct detail link. */
interface StubFields {
    requests?: number;
    contextTokens?: number;
    blocks?: number;
    hasLedger?: boolean;
    hasEgress?: boolean;
}

function isEmptyStub(s: StubFields): boolean {
    return (s.requests ?? 0) <= 1 && (s.contextTokens ?? 0) === 0 && (s.blocks ?? 0) === 0 && !s.hasLedger && !(s.hasEgress ?? false);
}

let lastHiddenEmpty = 0;
export function hiddenEmptyCount(): number { return lastHiddenEmpty; }

async function mergedSummaries(): Promise<WebSessionSummary[]> {
    const out = new Map<string, WebSessionSummary>();
    // #2960 R2.2 / #3199: full mode serves the disk side from the unified index
    // alone (one SQL — no walk, no decode; sessions whose JSON file vanished
    // stay listed). Shadow RECONCILES the rows against the tree inside
    // refreshIndex (fresh rows adopted without decode; stale/unrecorded files
    // decoded; ghost rows dropped because only files produce entries). Legacy
    // keeps the plain bounded file walk.
    let fromRows = false;
    if (getStore().webSummaryBaseline() === "authoritative") {
        const rows = getStore().unifiedWebSummaries();
        if (rows !== null) {
            for (const r of rows) out.set(r.sessionId, summaryFromRow(r));
            fromRows = true;
        }
    }
    if (!fromRows) {
        const files = await ensureIndex();
        // The index already chooses each id's freshest savedAt, then mtime.
        // Replaying every file here would let directory order pick a stale twin.
        for (const abs of byId?.values() ?? []) {
            const summary = files.get(abs)?.summary;
            if (summary) out.set(summary.id, summary);
        }
    }
    for (const s of listSessions()) out.set(s.id, summaryOf(s, true));
    return [...out.values()].sort((a, b) => b.lastSeen.localeCompare(a.lastSeen));
}

export async function buildSessionList(): Promise<WebSessionSummary[]> {
    const all = await mergedSummaries();
    const vis = all.filter((s) => !isEmptyStub(s));
    lastHiddenEmpty = all.length - vis.length;
    return vis;
}

type SessionPageState = "live" | "history";

interface SessionPageQuery {
    q?: string;
    protocol?: string;
    client?: string;
    state?: SessionPageState;
    /** "top" excludes derived sessions; "child" keeps only sessions with a
     *  parentSessionId. Unknown values are ignored, like the other facets. */
    kind?: "top" | "child";
    page?: number;
    pageSize: number;
}

interface SessionPageResult {
    sessions: WebSessionSummary[];
    total: number;
    unfilteredTotal: number;
    protocols: string[];
    clients: string[];
    page: number;
    pageSize: number;
}

/** #sessions-list-perf: the field subset the list's filter/facets/stub/sort faces read.
 *  Satisfied by BOTH a real WebSessionSummary (live rows) and the probe
 *  projection rows built below — the view never goes on the wire; page rows
 *  come from summaryFromRow / summaryOf exactly as the old path produced. */
interface ListRowView {
    id: string;
    title?: string;
    label?: string;
    protocol?: string;
    clientHint?: string;
    parentSessionId?: string;
    requests?: number;
    contextTokens?: number;
    blocks?: number;
    hasLedger?: boolean;
    hasEgress?: boolean;
    live?: boolean;
    restored?: boolean;
    lastSeen: string;
}

/** #sessions-list-perf: the egress-instance fast path for the paged session list.
 *  Filter/sort over a probe projection of the sessions table (one scan,
 *  json_extract scalars, zero JSON blobs, zero per-row decode), fetch full
 *  rows for ONLY the visible page, and overlay live in-memory sessions
 *  exactly as mergedSummaries did. Returns null whenever the projection is
 *  unavailable (legacy tables, reconcile baseline, sidecar degraded) or the
 *  page fetch came back short — the caller then keeps the old path. */
function tryBuildSessionPageEgress(query: SessionPageQuery): SessionPageResult | null {
    const probes = getStore().webListProbes();
    if (probes === null) return null;
    const live = new Map<string, Session>();
    for (const s of listSessions()) live.set(s.id, s);
    const view = new Map<string, ListRowView>();
    // Live sessions' full rows, kept so the page assembly reuses them instead
    // of recomputing summaryOf for every live id that lands on the page.
    const liveRows = new Map<string, WebSessionSummary>();
    for (const p of probes) {
        const ls = live.get(p.sessionId);
        if (ls) {
            // Live sessions keep their exact old-path row (memory wins over
            // the table — mergedSummaries' live override, incl. its stale twin).
            const liveRow = summaryOf(ls, true);
            view.set(p.sessionId, liveRow);
            liveRows.set(p.sessionId, liveRow);
            continue;
        }
        const label = str(p.label);
        view.set(p.sessionId, {
            id: p.sessionId,
            title: displaySessionTitle(p.hostTitle ?? undefined, p.title ?? undefined, undefined),
            // Mirror summaryOf's #1426 suppression (label === id ⇒ "no title")
            // so the view never exposes what the row hides.
            label: label && label !== p.sessionId ? label : undefined,
            protocol: str(p.protocol),
            clientHint: str(p.pluginAgent) || str(p.metaClientHint) || "",
            parentSessionId: str(p.derivedFromSessionId) ?? str(p.derivedFromLegacy),
            // The ledger side deliberately mirrors summaryOf's RAW JS coercion:
            // the old path never num()'s cacheLedger.agg.requests, so a JSON
            // string "3" counts as 3 there ("3" > 0, Math.max coercion) and
            // flips stub hiding. Number() reproduces ToNumber for every JSON
            // scalar. Documented gap: JSON arrays of any shape — the old path
            // coerces the parsed JS array ([3] → 3, [] → 0 via Array.toString),
            // while json_extract yields text ('[3]', '[]') → NaN here.
            // Corrupted-data class only (the kernel writes numbers —
            // src/cache-ledger.ts). It cannot hide a row the old path shows
            // (NaN fails the requests <= 1 stub check, so the row stays
            // visible); the reverse — old hiding an array-ledger stub with
            // stats.requests <= 1 that the new path shows — needs a corrupted
            // ledger on top. Not worth mirroring array coercion in SQL.
            requests: Math.max(num(p.statsRequests), Number(p.ledgerRequests ?? 0)),
            contextTokens: Math.max(0, num(p.statsContextTokens)),
            blocks: 0,
            hasLedger: Number(p.ledgerRequests ?? 0) > 0,
            hasEgress: p.egressRecords > 0,
            live: false,
            restored: true,
            lastSeen: new Date(p.updatedAt).toISOString(),
        });
    }
    // Live sessions the table hasn't recorded yet (created this process).
    for (const [id, ls] of live) {
        if (!view.has(id)) {
            const liveRow = summaryOf(ls, true);
            view.set(id, liveRow);
            liveRows.set(id, liveRow);
        }
    }
    const allViews = [...view.values()];
    const vis = allViews.filter((s) => !isEmptyStub(s));
    lastHiddenEmpty = allViews.length - vis.length;
    const unfilteredTotal = vis.length;
    const q = (query.q ?? "").trim().toLowerCase();
    const protocol = (query.protocol ?? "").trim().toLowerCase();
    const client = (query.client ?? "").trim().toLowerCase();
    const filtered = vis.filter((s) => {
        if (q) {
            const hit =
                (s.title ?? "").toLowerCase().includes(q) ||
                (s.label ?? "").toLowerCase().includes(q) ||
                s.id.toLowerCase().includes(q);
            if (!hit) return false;
        }
        if (protocol && (s.protocol ?? "unknown").toLowerCase() !== protocol) return false;
        if (client && (s.clientHint ?? "").toLowerCase() !== client) return false;
        if (query.kind === "top" && s.parentSessionId) return false;
        if (query.kind === "child" && !s.parentSessionId) return false;
        if (query.state === "live" && (!s.live || s.restored)) return false;
        if (query.state === "history" && s.live && !s.restored) return false;
        return true;
    });
    const total = filtered.length;
    const pageSize = Math.min(Math.max(1, Math.floor(query.pageSize)), 200);
    const page = Math.max(1, Math.floor(query.page ?? 1));
    const sorted = [...filtered].sort((a, b) => b.lastSeen.localeCompare(a.lastSeen));
    const pageIds = sorted.slice((page - 1) * pageSize, page * pageSize).map((v) => v.id);
    const rowsById = new Map<string, WebSessionSummary>();
    const dbIds = pageIds.filter((id) => !live.has(id));
    for (const r of getStore().webSummaryRowsByIds(dbIds)) rowsById.set(r.sessionId, summaryFromRow(r));
    // A row the probe saw but the page fetch didn't return = the table moved
    // under us (concurrent delete) or the read degraded — hand the whole
    // request back to the old path rather than serve a half page.
    if (dbIds.some((id) => !rowsById.has(id))) return null;
    const sessions: WebSessionSummary[] = [];
    for (const id of pageIds) {
        const row = liveRows.get(id) ?? rowsById.get(id);
        if (row) sessions.push(row);
    }
    return {
        sessions,
        total,
        unfilteredTotal,
        protocols: [...new Set(vis.map((s) => s.protocol ?? "unknown"))].sort((a, b) => a.localeCompare(b)),
        clients: [...new Set(vis.flatMap((s) => s.clientHint ? [s.clientHint] : []))].sort((a, b) => a.localeCompare(b)),
        page,
        pageSize,
    };
}

/** #1937: server-side filtered + paged view over the SAME sorted summary set
 *  as buildSessionList (stub filter first so hiddenEmpty keeps its meaning,
 *  then the case-insensitive q match on title/label/id — mirroring what the
 *  old client-side filter did). Read cost is O(index), independent of how
 *  much history lies behind the requested page. */
export async function buildSessionPage(query: SessionPageQuery): Promise<SessionPageResult> {
    // #sessions-list-perf: egress instances page over the sessions-table projection;
    // null (legacy tables / reconcile baseline / degraded read) → old path.
    const egressPage = tryBuildSessionPageEgress(query);
    if (egressPage !== null) return egressPage;
    const all = await mergedSummaries();
    const vis = all.filter((s) => !isEmptyStub(s));
    lastHiddenEmpty = all.length - vis.length;
    const unfilteredTotal = vis.length;
    const q = (query.q ?? "").trim().toLowerCase();
    const protocol = (query.protocol ?? "").trim().toLowerCase();
    const client = (query.client ?? "").trim().toLowerCase();
    const filtered = vis.filter((s) => {
        if (q) {
            const hit =
                (s.title ?? "").toLowerCase().includes(q) ||
                (s.label ?? "").toLowerCase().includes(q) ||
                s.id.toLowerCase().includes(q);
            if (!hit) return false;
        }
        if (protocol && (s.protocol ?? "unknown").toLowerCase() !== protocol) return false;
        if (client && (s.clientHint ?? "").toLowerCase() !== client) return false;
        if (query.kind === "top" && s.parentSessionId) return false;
        if (query.kind === "child" && !s.parentSessionId) return false;
        if (query.state === "live" && (!s.live || s.restored)) return false;
        if (query.state === "history" && s.live && !s.restored) return false;
        return true;
    });
    const total = filtered.length;
    const pageSize = Math.min(Math.max(1, Math.floor(query.pageSize)), 200);
    const page = Math.max(1, Math.floor(query.page ?? 1));
    return {
        sessions: filtered.slice((page - 1) * pageSize, page * pageSize),
        total,
        unfilteredTotal,
        protocols: [...new Set(vis.map((s) => s.protocol ?? "unknown"))].sort((a, b) => a.localeCompare(b)),
        clients: [...new Set(vis.flatMap((s) => s.clientHint ? [s.clientHint] : []))].sort((a, b) => a.localeCompare(b)),
        page,
        pageSize,
    };
}

/** Aggregate stats across ALL known sessions (live + disk) — the "how many
 *  tokens total / saved" numbers for the overview dashboard. */
export async function buildOverview(): Promise<WebOverview> {
    const allAll = await mergedSummaries();
    const all = allAll.filter((s) => !isEmptyStub(s));
    let requests = 0, input = 0, cached = 0, output = 0, saved = 0, savedEstimated = 0, blocks = 0, live = 0;
    let grossSavedTotal = 0, netSavedTotal = 0, repayTotal = 0, summaryCostTotal = 0, hasFoldData = false;
    // #4899 v2: fleet USD totals — now live-derived per session (see
    // summaryOf), so OLD sessions contribute too; unresolvable models still
    // contribute nothing (never $0 fake).
    let costUsdTotal = 0, savedUsdTotal = 0, savedUsdGrossTotal = 0, hasMoneyData = false;
    let cuI = 0, cuR = 0, cuW = 0, cuO = 0;
    // #4899 v4: fold count + fleet-wide rate uniformity (see WebOverview.rates).
    let foldsTotal = 0, mrSeen = false, mrMulti = false, mW = 0, mR = 0, mQ = 0;
    let missUsdN = 0, missUsdC = 0, missUsdX = 0, hasMissUsd = false;
    let coverageLostFoldTotal = 0, coverageLostFrozenTotal = 0;
    let pbSpent = 0, pbSaved = 0, pbTurns = 0, hasPayback = false;
    let missNewTotal = 0, missCompTotal = 0, missTtlTotal = 0, missInputTotal = 0;
    const protoMap = new Map<string, { protocol: string; sessions: number; requests: number; inputTokens: number; cachedTokens: number; savedNet: number; folds: number; missNew: number; missComp: number; missTtl: number; missInput: number; savedUsd: number; hasSavedUsd: boolean }>();
    for (const s of all) {
        requests += s.requests;
        input += s.inputTokens;
        cached += s.cachedTokens;
        output += s.outputTokens;
        saved += s.tokensSaved;
        blocks += s.blocks;
        // Disk-restored sessions count as history: the pool still holds them,
        // but their process died — only never-restored entries are "live".
        if (s.live && !s.restored) live += 1;
        // tokensSaved is a local estimate (upstream never reports it); flag
        // the share coming from sessions without usage samples (ledger).
        const key = s.protocol ?? "unknown";
        const row = protoMap.get(key) ?? { protocol: key, sessions: 0, requests: 0, inputTokens: 0, cachedTokens: 0, savedNet: 0, folds: 0, missNew: 0, missComp: 0, missTtl: 0, missInput: 0, savedUsd: 0, hasSavedUsd: false };
        row.sessions += 1;
        row.requests += s.requests;
        row.inputTokens += s.inputTokens;
        row.cachedTokens += s.cachedTokens;
        row.savedNet += s.hasLedger ? (s.netSaved ?? 0) : s.tokensSaved;
        row.folds += s.foldCount ?? 0;
        protoMap.set(key, row);
        if (s.tokensSaved > 0 && !s.hasLedger) savedEstimated += s.tokensSaved;
        if (s.hasLedger) {
            missNewTotal += s.newContent ?? 0;
            missCompTotal += s.compRepay ?? 0;
            missTtlTotal += s.ttlRepay ?? 0;
            missInputTotal += s.inputTokens;
            row.missNew += s.newContent ?? 0;
            row.missComp += s.compRepay ?? 0;
            row.missTtl += s.ttlRepay ?? 0;
            row.missInput += s.inputTokens;
        }
        if (s.costUsd !== undefined) {
            hasMoneyData = true;
            costUsdTotal += s.costUsd.total;
            cuI += s.costUsd.input;
            cuR += s.costUsd.cacheRead;
            cuW += s.costUsd.cacheWrite;
            cuO += s.costUsd.output;
        }
        foldsTotal += s.foldCount ?? 0;
        if (s.rates !== undefined) {
            if (!mrSeen) {
                mrSeen = true;
                mW = s.rates.w;
                mR = s.rates.r;
                mQ = s.rates.q;
            } else if (s.rates.w !== mW || s.rates.r !== mR || s.rates.q !== mQ) mrMulti = true;
        }
        if (s.savedUsd !== undefined) {
            hasMoneyData = true;
            savedUsdTotal += s.savedUsd;
            row.hasSavedUsd = true;
            row.savedUsd += s.savedUsd;
        }
        if (s.savedUsdGross !== undefined) savedUsdGrossTotal += s.savedUsdGross;
        if (s.payback !== undefined) {
            hasPayback = true;
            pbSpent += s.payback.spentUsd;
            pbSaved += s.savedUsdGross ?? 0;
            pbTurns += s.payback.actualTurns;
        }
        if (s.missSplitUsd !== undefined) {
            hasMissUsd = true;
            missUsdN += s.missSplitUsd.n;
            missUsdC += s.missSplitUsd.c;
            missUsdX += s.missSplitUsd.x;
        }
        if (s.hasLedger && s.grossSaved != null) {
            hasFoldData = true;
            grossSavedTotal += s.grossSaved;
            netSavedTotal += s.netSaved ?? 0;
            repayTotal += s.repayCost ?? 0;
            summaryCostTotal += s.summaryCost ?? 0;
            coverageLostFoldTotal += s.coverageLostFolds ?? 0;
            coverageLostFrozenTotal += s.coverageLostFrozenTokens ?? 0;
        } else if (s.tokensSaved > 0) {
            // Pre-tagging sessions: their local estimate counts toward the compressed side only.
            grossSavedTotal += s.tokensSaved;
        }
    }
    return {
        sessions: all.length,
        live,
        requests,
        inputTokens: input,
        cachedTokens: cached,
        outputTokens: output,
        tokensSaved: saved,
        savedEstimated,
        grossSavedTotal,
        netSavedTotal,
        hasFoldData,
        repayTotal,
        summaryCostTotal,
        coverageLostFoldTotal,
        coverageLostFrozenTotal,
        costUsdTotal,
        ...(hasMoneyData && costUsdTotal > 0
            ? { costUsdSplitTotal: { i: Math.round(cuI * 1e4) / 1e4, r: Math.round(cuR * 1e4) / 1e4, w: Math.round(cuW * 1e4) / 1e4, o: Math.round(cuO * 1e4) / 1e4 } }
            : {}),
        savedUsdTotal,
        savedUsdGrossTotal,
        foldsTotal,
        ...(mrSeen && !mrMulti ? { moneyRates: { w: mW, r: mR, q: mQ } } : {}),
        ...(hasPayback
            ? { paybackUsdTotal: { spent: Math.round(pbSpent * 1e4) / 1e4, saved: Math.round(pbSaved * 1e4) / 1e4, turns: pbTurns } }
            : {}),
        ...(hasMissUsd
            ? { missSplitUsdTotal: { n: Math.round(missUsdN * 1e4) / 1e4, c: Math.round(missUsdC * 1e4) / 1e4, x: Math.round(missUsdX * 1e4) / 1e4 } }
            : {}),
        hasMoneyData,
        missNewTotal,
        missCompTotal,
        missTtlTotal,
        missInputTotal,
        hitPct: hitPct(input, cached),
        blocks,
        byProtocol: [...protoMap.values()].map((r) => {
            const base = r.missInput || 0;
            const drop = (v: number) => Math.round((v / base) * 1000) / 10;
            return {
                protocol: r.protocol,
                sessions: r.sessions,
                requests: r.requests,
                inputTokens: r.inputTokens,
                cachedTokens: r.cachedTokens,
                savedNet: r.savedNet,
                folds: r.folds,
                hitPct: hitPct(r.inputTokens, r.cachedTokens),
                ...(base > 0 ? { missDropNew: drop(r.missNew), missDropComp: drop(r.missComp), missDropTtl: drop(r.missTtl) } : {}),
                ...(r.hasSavedUsd ? { savedUsd: Math.round(r.savedUsd * 1e4) / 1e4 } : {}),
            };
        }),
        recent: all.slice(0, 8),
        hiddenEmpty: allAll.length - all.length,
    };
}

// ---------------------------------------------------------------------------
// Detail (lazy single-file load)
// ---------------------------------------------------------------------------

const detailInFlight = new Map<string, Promise<WebSessionDetail | null>>();

/** #2960 R2.2: unified-first — loadSync resolves the index row even when the
 *  legacy file is gone; otherwise fall through to the decoded disk-index file.
 *  Returns null when the id is unknown. Never creates sessions — lookups go
 *  through listSessions() + ONE decoded disk file (#1937: the old path scanned
 *  the entire directory for a single id). */
async function loadSessionById(id: string): Promise<{ session: Session; live: boolean } | null> {
    const live = listSessions().find((s) => s.id === id);
    if (live) return { session: live, live: true };
    // #4942: async seam — DB-only sessions are invisible to the sync facade.
    const synced = await getStore().loadAsync(id);
    if (synced) return { session: synced, live: false };
    const files = await ensureIndex();
    const abs = byId?.get(id);
    if (abs && files.has(abs)) {
        detailDecodes++;
        const decoded = await getStore().loadSessionFromFile(abs, id);
        if (decoded) return { session: decoded, live: false };
    }
    return null;
}

/** Full detail for one session: stats + compression blocks + the per-request
 *  cache ledger (trajectory-chart source) + rendered handoff document.
 *  Returns null when the id is unknown (→ 404). Concurrent requests for the
 *  same id share one decode. */
export function buildSessionDetail(id: string): Promise<WebSessionDetail | null> {
    const existing = detailInFlight.get(id);
    if (existing) return existing;
    const run = (async (): Promise<WebSessionDetail | null> => {
        const found = await loadSessionById(id);
        if (!found) return null;
        return renderDetail(found.session, found.live);
    })();
    const done = run.finally(() => detailInFlight.delete(id));
    detailInFlight.set(id, done);
    return done;
}

// #4173 (live tree thumbnail): the compact edge feed behind GET /sessions/<id>/tree.
// Block id, tier, activity, fold edges and proven coverage only (#9774 added
// coveredRanges) — no summaries, tokens or message text. Measured: a 180-block
// session with holey coverage ships ~36KB (spans-only was ~22KB); the 5s poll
// only runs while a detail view is visible.
export interface WebSessionTreeNode {
    blockId: string;
    tier: number;
    active: boolean;
    // #4173 review: the covered message span (canonicalized ascending) so the
    // live tree-map nodes can label "mXXXX–mYYYY" without shipping summaries.
    startRef?: string;
    endRef?: string;
    // #9774: the block's proven disjoint coverage (inclusive ledger-seq
    // ranges) — the same coveredRangesOf the detail feed ships, so live
    // tree nodes label the REAL covered refs, not the request span that
    // may overlap neighbours. Absent = fold proved no coverage.
    coveredRanges?: Array<{ start: number; end: number }>;
    parentBlockId?: string;
    directBlockIds: string[];
}

const TREE_MAX_BLOCKS = 5000;

export async function buildSessionTree(id: string): Promise<{ blocks: WebSessionTreeNode[] } | null> {
    const found = await loadSessionById(id);
    if (!found) return null;
    // Same first-parent-wins inversion as renderDetail's parentBlockIdOf.
    const parentOf = new Map<string, string>();
    for (const b of found.session.state.blocks) {
        for (const childId of b.directBlockIds || []) {
            if (!parentOf.has(childId)) parentOf.set(childId, b.blockId);
        }
    }
    const blocks: WebSessionTreeNode[] = found.session.state.blocks.slice(0, TREE_MAX_BLOCKS).map((b) => {
        const span =
            b.startRef !== undefined && b.endRef !== undefined
                ? orderedRefPair(b.startRef, b.endRef)
                : null;
        // #9774: proven disjoint coverage when the kernel stamped it; the
        // client prefers it over the (possibly overlapping) request span.
        const covered = coveredRangesOf(b);
        return {
            blockId: b.blockId,
            tier: b.tier,
            active: b.active !== false,
            ...(span ? { startRef: span[0], endRef: span[1] } : {}),
            ...(covered.length > 0 ? { coveredRanges: covered } : {}),
            ...(parentOf.get(b.blockId) !== undefined ? { parentBlockId: parentOf.get(b.blockId)! } : {}),
            directBlockIds: (b.directBlockIds || []).slice(),
        };
    });
    return { blocks };
}

// ---------------------------------------------------------------------------
// #9841: the egress-plane handoff — the handoff tab reads the egress_state
// table (the same view the egress plane serves from) and lists the
// conversation as m-numbered rows, exactly like the tree's message leaves:
// collapsed by default, the original message loads one click at a time.
// ---------------------------------------------------------------------------

/** One handoff row — an egress_state message addressed by its rid. */
interface HandoffMsgRow {
    /** The citation ref — "m" + the row's rid, zero-padded (m00001…): the
     *  rid IS the message number (2026-11-28 owner ruling), the same ref
     *  space the tree's leaves and the kernel's ledger stamp. */
    ref: string;
    /** The egress_state rid — the message number. */
    rid: number;
    role: string;
    /** The core's contentType (text / tool-call / tool-result / reasoning) —
     *  the pane badges a REASONING part 思考 instead of letting it read as a
     *  bare assistant turn (owner ask, 2027-01-01). */
    contentType?: string;
    toolName?: string;
    /** Collapsed-whitespace preview (the tree leaf's 110-char rule). */
    preview?: string;
}

/** What the UI shows for one stored egress row (state OR flow): the parsed
 *  message's identity. ONE place decides role / contentType / toolName /
 *  preview for both the handoff list and the flow log (owner ask, 2027-01-01:
 *  the flow log reuses the handoff format). Rules:
 *  - the parsed core JSON wins: role, toolName, contentType, text;
 *  - a tools-declaration row (array bytes under type "tools") previews its
 *    tool NAMES — an array under ANY OTHER type is an unexpected shape;
 *  - role falls back to the COLUMN role, then to the content type for the
 *    head rows (system / tools) that carry no role of their own;
 *  - the preview is tag-stripped for parsed messages; ONLY unparseable bytes
 *    (the system row's raw prompt, or damage) fall back to the raw stored
 *    text — a parsed message with empty text (a pure tool call) gets NO
 *    preview, never its raw JSON. */
interface EgressRowContent {
    role: string;
    contentType?: string;
    toolName?: string;
    previewSource: string;
}

function egressRowContent(bytes: string, type: string | null, columnRole: string): EgressRowContent {
    let role = columnRole;
    let contentType: string | undefined;
    let toolName: string | undefined;
    let text = "";
    let toolsPreview: string | null = null;
    // parsedOk separates "bytes parsed, this IS the message" from
    // "unparseable / unexpected shape" — ONLY the latter falls back to
    // the raw-bytes preview.
    let parsedOk = false;
    try {
        const core: unknown = JSON.parse(bytes);
        if (Array.isArray(core)) {
            // The tools declaration row (#9801): bytes = the tool-def array —
            // preview the NAMES; the click opens the full defs.
            if (type === "tools") {
                const names: string[] = [];
                for (const t of core) {
                    const fn = (t as { function?: { name?: unknown } } | null)?.function;
                    const direct = (t as { name?: unknown } | null)?.name;
                    const n = typeof fn?.name === "string" ? fn.name : typeof direct === "string" ? direct : "";
                    if (n.length > 0) names.push(n);
                }
                toolsPreview = names.join(", ");
                parsedOk = true;
            }
        } else if (core && typeof core === "object") {
            const c = core as { role?: unknown; toolName?: unknown; contentType?: unknown; text?: unknown };
            if (typeof c.role === "string" && c.role.length > 0) role = c.role;
            if (typeof c.toolName === "string" && c.toolName.length > 0) toolName = c.toolName;
            if (typeof c.contentType === "string" && c.contentType.length > 0) contentType = c.contentType;
            if (typeof c.text === "string") text = c.text;
            parsedOk = true;
        }
    } catch {
        // unparseable bytes (the system row's raw prompt, or damage):
        // keep the row — column role, raw-bytes preview below.
    }
    // No role (the head rows): the CONTENT TYPE is the honest badge.
    if (role.length === 0 && (type === "tools" || type === "system")) role = type;
    // The PREVIEW shows the message the way the tree's leaves show it —
    // tag-stripped; for unparseable bytes the raw stored text. The click
    // keeps the bytes verbatim (what the model saw).
    const previewSource =
        toolsPreview !== null
            ? toolsPreview
            : parsedOk
              ? text.length > 0
                ? egressStripLeadingTagText(text)
                : ""
              : egressStripLeadingTagText(bytes);
    return {
        role,
        ...(contentType !== undefined ? { contentType } : {}),
        ...(toolName !== undefined ? { toolName } : {}),
        previewSource,
    };
}

/** The handoff list's ref for a state row: rid >= 0 → m00000-style; the two
 *  head rows below zero keep their reserved numbers visible — m-00001 is the
 *  tools declaration (rid -1), m00000 the system prompt (rid 0). */
function egressHandoffRef(rid: number): string {
    return rid < 0 ? "m-" + String(-rid).padStart(5, "0") : "m" + String(rid).padStart(5, "0");
}

/** Build the handoff message list from the session's egress_state view, in
 *  pos order — HEAD ROWS INCLUDED (owner ask, 2027-01-01): the system prompt
 *  (rid 0) and the tools declaration (rid -1) are the handoff's base
 *  messages too, listed as m00000 / m-00001. null = NOT an egress session
 *  (no rows) or the view cannot be read — the caller keeps the markdown
 *  handoff document. A row whose bytes do not parse stays in the list with
 *  its column role and a RAW-bytes preview: it IS a message; hiding it would
 *  silently drop a number from the handoff. */
function buildEgressHandoffRows(sessionId: string): HandoffMsgRow[] | null {
    const store = getStore();
    if (!store) return null;
    // The egress_state view lives on the sqlite lane's UnifiedStore (the
    // persist store's shadow) — null on legacy/network layouts, which are
    // simply not egress sessions for this list.
    const shadow = store.egressOpLogStore();
    if (!shadow) return null;
    let view: readonly EgressViewRow[];
    try {
        view = shadow.egressStateView(sessionId);
    } catch (error) {
        // Corrupt/unreadable view (EgressStateCorruptError, missing table on
        // a legacy layout): degrade to the markdown handoff, never 500.
        log("warn", `[acp-web] egress_state handoff read failed for ${sessionId}: ${String(error)}`);
        return null;
    }
    if (view.length === 0) return null;
    const rows: HandoffMsgRow[] = [];
    for (const r of view) {
        if (typeof r.rid !== "number" || !Number.isInteger(r.rid)) continue;
        const content = egressRowContent(r.bytes, r.type, typeof r.role === "string" ? r.role : "");
        rows.push({
            ref: egressHandoffRef(r.rid),
            rid: r.rid,
            role: content.role,
            ...(content.contentType !== undefined ? { contentType: content.contentType } : {}),
            ...(content.toolName !== undefined ? { toolName: content.toolName } : {}),
            ...(content.previewSource.length > 0 ? { preview: messagePreview(content.previewSource) } : {}),
        });
    }
    if (rows.length === 0) return null;
    return rows;
}

/** #9841: resolve an mNNNNN ref against the session's egress_state view and
 *  serve that row's stored bytes — the click-to-open path of the handoff
 *  list, the very endpoint the tree's leaves use. null = the ref is not an
 *  egress row (not an m-ref, no egress view, rid absent — folded away or
 *  never issued): the caller falls through to the legacy paths. */
function egressStateMessageForRef(id: string, ref: string): MessageContentLookup | null {
    // #9841: head-row refs carry a negative number (m-00001 = the tools
    // declaration, rid -1); legacy refs are always positive.
    const m = /^m(-?)(\d+)$/.exec(ref);
    if (!m) return null;
    const rid = m[1] === "-" ? -Number(m[2]) : Number(m[2]);
    // m-0 is not a ref: negative zero would slip rid 0 past the guard and
    // double-enter the system row (whose canonical form is m00000).
    if (!Number.isSafeInteger(rid) || rid < -1 || (m[1] === "-" && rid === 0)) return null;
    let row: EgressViewRow | null;
    try {
        const store = getStore();
        if (!store) return null;
        const shadow = store.egressOpLogStore();
        if (!shadow) return null;
        // #9841: the POINT read — one indexed lookup, not the whole table:
        // this branch answers EVERY /message click of EVERY sqlite-lane
        // session (the tree's leaves included), so it must not pay a full
        // view scan + twin check per click. The serving lane keeps the full
        // validation; this display read degrades to the legacy paths.
        row = shadow.egressStateRowByRid(id, rid);
    } catch {
        return null; // unreadable state: the legacy paths stay the answer
    }
    if (!row) return null;
    let role = typeof row.role === "string" ? row.role : "";
    let toolName: string | undefined;
    let text: string | null = null;
    try {
        const core = JSON.parse(row.bytes) as { role?: unknown; toolName?: unknown; text?: unknown };
        if (typeof core.role === "string" && core.role.length > 0) role = core.role;
        if (typeof core.toolName === "string" && core.toolName.length > 0) toolName = core.toolName;
        if (typeof core.text === "string") text = core.text;
    } catch {
        // bytes that do not parse as a core message: the stored representation
        // itself is the honest answer.
    }
    // The tools row's content type is the honest badge (no role of its own).
    if (role.length === 0 && row.type === "tools") role = "tools";
    const body = text ?? row.bytes;
    const totalBytes = utf8Bytes(body);
    const truncated = totalBytes > BLOCK_CONTENT_MAX_BYTES;
    return {
        ok: true,
        ref,
        role,
        ...(toolName !== undefined ? { toolName } : {}),
        bytes: truncated ? BLOCK_CONTENT_MAX_BYTES : totalBytes,
        totalBytes,
        truncated,
        text: truncated ? sliceUtf8(body, BLOCK_CONTENT_MAX_BYTES) : body,
    };
}

// #9841: the egress_flow record's log view (the 流水日志 tab) — keyset pages
// by op_seq (metadata only), one op's payload/bytes on click. The list NEVER
// carries payload/bytes: a session's flow log can run to hundreds of
// thousands of rows, and the viewer's first paint must not parse them.
// #10288: the nudge column IS parsed server-side per row — but only for one
// bit (the inject flag): the column is a tiny flat ledger, and the snapshot
// and the ranges themselves stay off the list wire (the point read shows
// them).

interface EgressFlowRowView {
    opSeq: number;
    rowType: "I" | "D" | "U";
    rid: number | null;
    msgid: string | null;
    partNum: number | null;
    type: string | null;
    direction: string | null;
    createdAt: number;
    /** #9841 (owner ask): the message identity, extracted from the stored
     *  bytes — the flow row reads like a handoff row. Absent on rows with no
     *  bytes (a DELETE). The bytes themselves never ride the list wire. */
    ref?: string;
    role?: string;
    contentType?: string;
    toolName?: string;
    preview?: string;
    /** #9841 (owner ask): true when the row's message is gone from the live
     *  view — the row renders greyed with a deleted badge. */
    deleted: boolean;
    /** #10288 (owner ask): true when the row's nudge column carries a
     *  nudge-injection record (injectRecord) — the row renders with a nudge
     *  badge; the expansion (point read) shows the recommended ranges. The
     *  flag is the ONLY nudge data the list wire carries. */
    nudgeInject?: boolean;
}

interface EgressFlowPageLookup {
    ok: boolean;
    reason?: string;
    rows: EgressFlowRowView[];
    total: number;
    nextAfter: number;
    hasMore: boolean;
}

interface EgressFlowOpView {
    opSeq: number;
    rowType: "I" | "D" | "U";
    rid: number | null;
    msgid: string | null;
    partNum: number | null;
    type: string | null;
    direction: string | null;
    createdAt: number;
    payload: string;
    bytes: string | null;
    /** #10288: the row's nudge-column JSON (raw string, null when empty) —
     *  the expansion parses it and renders the injectRecord ranges. */
    nudge: string | null;
    truncated: boolean;
}

interface EgressFlowOpLookup {
    ok: boolean;
    reason?: string;
    op?: EgressFlowOpView;
}

function egressFlowPageFailure(reason: string): EgressFlowPageLookup {
    return { ok: false, reason, rows: [], total: 0, nextAfter: 0, hasMore: false };
}

/** #9841: one keyset page of the session's egress_flow record — "toEnd"
 *  jumps to the newest page instead of paging forward from afterSeq. */
export function buildEgressFlowPage(sessionId: string, afterSeq: number, limit: number, toEnd = false): EgressFlowPageLookup {
    const store = getStore();
    if (!store) return egressFlowPageFailure("no-store");
    const shadow = store.egressOpLogStore();
    if (!shadow) return egressFlowPageFailure("no-store");
    let page;
    try {
        page = toEnd ? shadow.egressFlowLastPage(sessionId, limit) : shadow.egressFlowPage(sessionId, afterSeq, limit);
    } catch (error) {
        log("warn", "[acp-web] egress_flow page read failed for " + sessionId + ": " + String(error));
        return egressFlowPageFailure("unreadable");
    }
    return {
        ok: true,
        rows: page.rows.map(egressFlowRowView),
        total: page.total,
        nextAfter: page.nextAfter,
        hasMore: page.hasMore,
    };
}

/** #9841: ONE flow row → the wire view. The row's message identity (ref /
 *  role / contentType / toolName / preview) is extracted here from the stored
 *  bytes — the flow row reads like a handoff row; the bytes themselves never
 *  ride the list wire. */
function egressFlowRowView(r: EgressFlowRow): EgressFlowRowView {
    const content = r.bytes !== null ? egressRowContent(r.bytes, r.type, "") : null;
    // #10288: the nudge column is parsed HERE (server-side) for ONE bit —
    // whether the row carries a nudge-injection record. The column is a tiny
    // flat ledger (~100 bytes), so the per-row parse stays far below the
    // payload/bytes cost the list wire deliberately avoids; the snapshot and
    // the ranges never ride the list (the point read shows them). An
    // unparseable column leaves the flag off — the point read shows the raw.
    let nudgeInject: boolean | undefined;
    if (r.nudge !== null) {
        try {
            const parsed = JSON.parse(r.nudge) as { injectRecord?: unknown } | null;
            if (parsed !== null && typeof parsed === "object" && parsed.injectRecord !== null && typeof parsed.injectRecord === "object") nudgeInject = true;
        } catch (err) {
            loggerLog("warn", `[egress-flow] unparseable nudge column on flow row op_seq ${r.opSeq} — nudgeInject flag left off (the point read shows the raw column): ${err instanceof Error ? err.message : String(err)}`);
        }
    }
    // #9841 (owner ask): a D row's preview IS its delete range — the payload
    // carries the inclusive rid endpoints; render them in the page's m-ref
    // language (m00003–m0196, one ref when start = end). An unparseable
    // payload leaves the preview empty — honest, same discipline as corrupt
    // bytes rows.
    let dPreview: string | undefined;
    if (r.rowType === "D" && r.dPayload !== null) {
        try {
            const range = JSON.parse(r.dPayload) as { start?: unknown; end?: unknown };
            const s = typeof range.start === "number" && Number.isSafeInteger(range.start) ? range.start : null;
            const e = typeof range.end === "number" && Number.isSafeInteger(range.end) ? range.end : null;
            if (s !== null && e !== null && s <= e) {
                dPreview = s === e ? egressHandoffRef(s) : egressHandoffRef(s) + "–" + egressHandoffRef(e);
            }
        } catch {}
    }
    return {
        opSeq: r.opSeq,
        rowType: r.rowType,
        rid: r.rid,
        msgid: r.msgid,
        partNum: r.partNum,
        type: r.type,
        direction: r.direction,
        createdAt: r.createdAt,
        deleted: r.deleted,
        ...(nudgeInject !== undefined ? { nudgeInject } : {}),
        ...(r.rid !== null ? { ref: egressHandoffRef(r.rid) } : {}),
        ...(content !== null
            ? {
                  ...(content.role.length > 0 ? { role: content.role } : {}),
                  ...(content.contentType !== undefined ? { contentType: content.contentType } : {}),
                  ...(content.toolName !== undefined ? { toolName: content.toolName } : {}),
                  ...(content.previewSource.length > 0 ? { preview: messagePreview(content.previewSource) } : {}),
              }
            : dPreview !== undefined
              ? { preview: dPreview }
              : {}),
    };
}

/** #9841 (owner ask): the page BEFORE a cursor — 上一页 walks backwards.
 *  Same row views as the forward page; failure shapes identical. */
export function buildEgressFlowPageBefore(sessionId: string, beforeSeq: number, limit: number): EgressFlowPageLookup {
    const store = getStore();
    if (!store) return egressFlowPageFailure("no-store");
    const shadow = store.egressOpLogStore();
    if (!shadow) return egressFlowPageFailure("no-store");
    let page;
    try {
        page = shadow.egressFlowPageBefore(sessionId, beforeSeq, limit);
    } catch (error) {
        log("warn", "[acp-web] egress_flow page-before read failed for " + sessionId + ": " + String(error));
        return egressFlowPageFailure("unreadable");
    }
    return {
        ok: true,
        rows: page.rows.map(egressFlowRowView),
        total: page.total,
        nextAfter: page.nextAfter,
        hasMore: page.hasMore,
    };
}

/** #9841: ONE flow op's payload + bytes (the row's click-to-open), each
 *  capped at the block-content ceiling. Missing → "unknown-op". */
export function buildEgressFlowOp(sessionId: string, opSeq: number): EgressFlowOpLookup {
    const store = getStore();
    if (!store) return { ok: false, reason: "no-store" };
    const shadow = store.egressOpLogStore();
    if (!shadow) return { ok: false, reason: "no-store" };
    let op;
    try {
        op = shadow.egressFlowOp(sessionId, opSeq);
    } catch (error) {
        log("warn", "[acp-web] egress_flow op read failed for " + sessionId + " op " + opSeq + ": " + String(error));
        return { ok: false, reason: "unreadable" };
    }
    if (!op) return { ok: false, reason: "unknown-op" };
    const payloadTruncated = utf8Bytes(op.payload) > BLOCK_CONTENT_MAX_BYTES;
    const bytesTruncated = op.bytes !== null && utf8Bytes(op.bytes) > BLOCK_CONTENT_MAX_BYTES;
    // #10288: nudge rides the point read too — capped like the rest (a
    // decision with many ranges can grow the column; the ceiling keeps the
    // wire honest either way).
    const nudgeTruncated = op.nudge !== null && utf8Bytes(op.nudge) > BLOCK_CONTENT_MAX_BYTES;
    return {
        ok: true,
        op: {
            opSeq: op.opSeq,
            rowType: op.rowType,
            rid: op.rid,
            msgid: op.msgid,
            partNum: op.partNum,
            type: op.type,
            direction: op.direction,
            createdAt: op.createdAt,
            payload: payloadTruncated ? sliceUtf8(op.payload, BLOCK_CONTENT_MAX_BYTES) : op.payload,
            bytes: op.bytes === null ? null : bytesTruncated ? sliceUtf8(op.bytes, BLOCK_CONTENT_MAX_BYTES) : op.bytes,
            nudge: op.nudge === null ? null : nudgeTruncated ? sliceUtf8(op.nudge, BLOCK_CONTENT_MAX_BYTES) : op.nudge,
            truncated: payloadTruncated || bytesTruncated || nudgeTruncated,
        },
    };
}

function renderDetail(session: Session, live: boolean): WebSessionDetail {
    // renderHandoff reads lastMessages (a bounded snapshot) — safe for disk
    // sessions; the v2 fallback path renders header + block summaries.
    let handoffMd = "";
    try {
        handoffMd = renderHandoff(session, false);
    } catch (error) {
        log("warn", `[acp-web] handoff render failed for ${session.id}: ${String(error)}`);
    }
    let handoffTruncated = false;
    if (handoffMd.length > 1_500_000) {
        handoffMd = handoffMd.slice(0, 1_500_000) + "\n\n…（内容过长已截断，使用 `bili export` 查看完整会话）\n";
        handoffTruncated = true;
    }
    // #9841: egress-plane sessions hand off through the egress_state table —
    // the ordered m-numbered message list replaces the markdown doc in the
    // pane; null (non-egress / unreadable view) keeps the markdown fallback.
    const handoffMsgs = buildEgressHandoffRows(session.id);

    // #1426 web UI: which client produced this session + its measured system-prompt size.
    // Plugin agents are stamped as metadata.pluginAgent at request time; non-plugin
    // clients carry a header-sniffed or User-Agent hint (metadata.clientHint).
    const pluginAgent = typeof session.metadata["pluginAgent"] === "string" ? session.metadata["pluginAgent"] : undefined;
    const clientHint = pluginAgent ?? (typeof session.metadata["clientHint"] === "string" ? session.metadata["clientHint"] : undefined);
    // #4571 engine-lane badge (handle.ts stamp) — same shape as summaryOf's.
    const engineLane = session.metadata["engineLane"] === "inline" || session.metadata["engineLane"] === "server" ? session.metadata["engineLane"] : undefined;
    const sysPrompt = typeof session.metadata["systemPromptTokens"] === "number" ? session.metadata["systemPromptTokens"] : 0;
    // #2430/#2545/#2969: bili's own siblings (billion-context-pi / opencode-acp) are
    // compatible family and verified non-compressing plugins (KNOWN_NON_COMPRESSORS)
    // are not compressors — keep both out of the session evidence card so such
    // sessions render no conflict block at all.
    // Recording (acp_status #2261 calm footer) is unchanged.
    const conflicts = conflictEventsOf(session).filter((e) => !(e.kind === "third-party-plugin" && (isSiblingConflictDetail(e.detail) || isDisplayOnlyConflictDetail(e.detail))));
    const conflictClient = conflicts.length > 0 ? conflictClientOf(session) : undefined;

    // #3917: tier-tree edges. `directBlockIds` is the child list; the tree needs
    // the inverse to know which blocks are roots. First parent wins (the kernel
    // never lets two blocks fold the same child).
    const parentBlockIdOf = new Map<string, string>();
    for (const b of session.state.blocks) {
        for (const childId of b.directBlockIds || []) {
            if (!parentBlockIdOf.has(childId)) parentBlockIdOf.set(childId, b.blockId);
        }
    }
    const byRaw = session.state.messageRefs.byRaw;
    const refsOf = (rawIds: string[]): string[] => {
        const out: string[] = [];
        for (const raw of rawIds) {
            const ref = byRaw[raw];
            if (typeof ref === "string" && ref.length > 0) out.push(ref);
            else {
                // #9841: a folded raw id whose live ref is gone still carries
                // its flow-log ref — the same derivation messageLeaves uses,
                // so directMessageRefs and directMessages can never disagree.
                const m = /^r(\d+)$/.exec(raw);
                if (m && egressLeafBytes.has(Number(m[1]))) out.push("m" + String(Number(m[1])).padStart(5, "0"));
            }
        }
        return out;
    };
    // #3917: message leaves. `lastMessages` is the newest full request the
    // client sent (folded messages included — a client never drops them because
    // of OUR folding), so the tree can name every message a block folded — ref,
    // role, preview — without shipping a byte of full text. A raw id with no
    // resident message (host-pruned / archived-only session) used to simply
    // become a missing leaf — but #4738 found the window itself moves under us:
    // host-side native compaction prunes `lastMessages` client-side, so EVERY
    // older leaf read as missing even though the unified store still holds the
    // bytes. Leaves absent from the window are hydrated from storage below; refs
    // absent from BOTH keep the honest missing marker.
    // `directMessageCount` still tells the UI how many were folded either way.
    const messageById = new Map((session.lastMessages || []).map((m) => [m.id, m]));
    // #6029: hydrate pruned leaves by their STABLE msg_id (the content-derived
    // identity), never by the live ref number. restampRefsToLedger renumbers the
    // live refs at cold load — the #5196 parked band lands on fresh high numbers
    // while messages.ref_num stays frozen at index time — so a ref-number join
    // silently misses every renumbered row (~37% of a long session's block-detail
    // leaves read as "gone"). msg_id never moves under a restamp, so it is the
    // correct join key; the ref below stays display-only.
    const hydratedByMsgId = new Map<string, { role: string; content: string }>();
    try {
        const pending: string[] = [];
        for (const b of session.state.blocks) {
            for (const raw of b.directMessageIds || []) {
                if (!messageById.has(raw)) {
                    const r = byRaw[raw];
                    const num = typeof r === "string" ? /^m(\d+)$/.exec(r) : undefined;
                    if (num) pending.push(raw);
                }
            }
        }
        if (pending.length > 0) {
            const rows = getStore().unifiedMessageContentByIds(session.id, pending);
            for (const row of rows ?? []) {
                const text = storedMessageText(row.content);
                if (text !== null) hydratedByMsgId.set(row.msgId, { role: row.role, content: text });
            }
        }
    } catch {
        // sidecar unavailable/degraded: fall through to legacy missing leaves
    }

    // #9841: egress-plane leaf fallback. A fold PHYSICALLY deletes the
    // folded messages from the live view (the D op), and the cold-load
    // ref ledger (rebuildEgressKstateOverlay) derives messageRefs from
    // the LIVE rows only — so a cold-loaded egress session has no ref
    // (and no resident bytes) for any folded message, and every leaf of
    // a folded block dropped out of the tree. The bytes still exist:
    // the flow log keeps every I row. Resolve refs and previews from
    // there (web-only; the kernel ledger is untouched — live numbering
    // never moves).
    const egressLeafBytes = new Map<number, { role: string; text: string; toolName?: string }>();
    if (session.metadata["egressAuthority"] === true) {
        try {
            const st = getStore()?.egressOpLogStore() ?? null;
            if (st) {
                const rids: number[] = [];
                const seen = new Set();
                const pushRid = (n: number): void => {
                    if (Number.isSafeInteger(n) && n >= 1 && !seen.has(n)) { seen.add(n); rids.push(n); }
                };
                for (const b of session.state.blocks) {
                    for (const raw of b.directMessageIds || []) {
                        if (messageById.has(raw) || hydratedByMsgId.has(raw)) continue;
                        const m = /^r(\d+)$/.exec(raw);
                        if (m) { pushRid(Number(m[1])); continue; }
                        const ref = byRaw[raw];
                        if (typeof ref === "string") { const num = /^m(\d+)$/.exec(ref); if (num) pushRid(Number(num[1])); }
                    }
                }
                if (rids.length > 0) {
                    for (const [rid, bytes] of st.egressFlowBytesByRids(session.id, rids)) {
                        try {
                            const core = JSON.parse(bytes);
                            if (core && typeof core === "object" && typeof core.role === "string" && core.role.length > 0) {
                                egressLeafBytes.set(rid, { role: core.role, text: typeof core.text === "string" ? core.text : "", ...(typeof core.toolName === "string" ? { toolName: core.toolName } : {}) });
                            }
                        } catch { /* unparseable row — leave the leaf unresolved */ }
                    }
                }
            }
        } catch { /* store degraded — legacy behaviour (skip / missing leaf) */ }
    }
    // Frozen-snapshot hydration for THIS detail build, memoized per block —
    // a block's rows all come from one call, so at most one snapshot parse
    // per block, and only when a row actually misses window + store.
    const snapIndexMemo = new Map<string, Map<string, BlockSnapItem> | null>();
    const snapshotRefIndex = (block: CompressionBlock): Map<string, BlockSnapItem> | null => {
        let idx = snapIndexMemo.get(block.blockId);
        if (idx === undefined) {
            idx = snapshotRefIndexFor(session, block);
            snapIndexMemo.set(block.blockId, idx);
        }
        return idx;
    };
    const messageLeaves = (rawIds: string[], block?: CompressionBlock): Array<{ ref: string; role?: string; toolName?: string; preview?: string; missing?: boolean }> => {
        const out: Array<{ ref: string; role?: string; toolName?: string; preview?: string; missing?: boolean }> = [];
        for (const raw of rawIds) {
            let ref = byRaw[raw];
            let leafRid;
            if (typeof ref !== "string" || ref.length === 0) {
                // #9841: egress fallback ref — a folded message has no
                // live ledger entry; the server-issued id r<N> IS rid N.
                const m = /^r(\d+)$/.exec(raw);
                if (m && egressLeafBytes.has(Number(m[1]))) {
                    ref = "m" + String(Number(m[1])).padStart(5, "0");
                    leafRid = Number(m[1]);
                } else continue;
            } else {
                const num = /^m(\d+)$/.exec(ref);
                if (num) leafRid = Number(num[1]);
            }
            const msg = messageById.get(raw);
            // #3917: a folded message whose bytes are gone from the resident
            // window still gets a row — the ref is the identity the user asked
            // for. #4738: bytes gone from the window but stored are hydrated,
            // never missed; nothing invented either way. #6029: the lookup keys
            // off the stable msg_id (raw), not the possibly-restamped ref number.
            if (!msg) {
                const num = /^m(\d+)$/.exec(ref);
                const stored = num ? hydratedByMsgId.get(raw) : undefined;
                if (stored) {
                    out.push({ ref, role: stored.role, preview: messagePreview(stored.content) });
                    continue;
                }
                // #9841: flow-log bytes — the message was folded out of
                // the live view; its I row still holds the content.
                const fl = leafRid !== undefined ? egressLeafBytes.get(leafRid) : undefined;
                if (fl) {
                    out.push({ ref, role: fl.role, ...(fl.toolName !== undefined ? { toolName: fl.toolName } : {}), preview: messagePreview(egressStripLeadingTagText(fl.text)) });
                    continue;
                }
                // Window and store are both empty, but the bytes may live on in
                // the block's frozen content snapshot — leaf blocks re-align by
                // position (marker-validated); every other case stays an
                // honest miss.
                const item = block ? (snapshotRefIndex(block)?.get(ref) ?? undefined) : undefined;
                out.push(item
                    ? {
                          ref,
                          role: item.role,
                          ...(item.toolName !== undefined ? { toolName: item.toolName } : {}),
                          preview: messagePreview(item.text),
                      }
                    : { ref, missing: true });
                continue;
            }
            out.push({
                ref,
                role: msg.role,
                ...(msg.toolName !== undefined ? { toolName: msg.toolName } : {}),
                preview: messagePreview(msg.text ?? ""),
            });
        }
        return out;
    };

    return {
        ...summaryOf(session, live),
        lastInputTokens: session.stats.lastInputTokens,
        compressCreditTokens: session.stats.compressCreditTokens,
        wholeBlockRestores: session.stats.wholeBlockRestores ?? 0,
        ...(session.meta.activePack ? { activePack: session.meta.activePack } : {}),
        ...(clientHint ? { clientHint } : {}),
        ...(engineLane ? { engineLane } : {}),
        ...(typeof session.metadata["biliVersion"] === "string" ? { biliVersion: session.metadata["biliVersion"] as string } : {}),
        // Egress-on sessions have no file/DB copy at all — the per-turn unified
        // ingest is frozen (KDD #23) and the identity row's metadata whitelist
        // (KDD #25) drops the storageMode stamp, so the stamp is structurally
        // absent. Surface the REAL carrier instead of letting the client's
        // "legacy" fallback lie (#155 honest-output class).
        ...(() => {
            if (session.metadata["egressAuthority"] === true) return { storageMode: "egress" as const };
            return typeof session.metadata["storageMode"] === "string" ? { storageMode: session.metadata["storageMode"] as string } : {};
        })(),
        // #3756 follow-up: snapshot-render shadow observability (compute the
        // view, never emit it) — surfaced so the panel can prove the render
        // engine healthy across the fleet before the rollout flip.
        ...(() => {
            const b = session.metadata["snapshotShadow"] as { turns?: number; errors?: number; lastClass?: string; lastReason?: string } | undefined;
            return b && typeof b.turns === "number" && b.turns > 0
                ? { snapshotShadow: { turns: b.turns, errors: b.errors ?? 0, lastClass: (b.lastClass as "watch" | "degraded" | "error") ?? "watch", ...(b.lastReason ? { lastReason: b.lastReason } : {}) } }
                : {};
        })(),
        // #2904: no-ceiling output-budget degraded state (written by restoreOutputBudget).
        ...(typeof (session.metadata["outputBudgetDegraded"] as { model?: unknown } | undefined)?.model === "string"
            ? { outputBudgetDegraded: session.metadata["outputBudgetDegraded"] as { model: string; value: number; ts: number } }
            : {}),
        ...(sysPrompt > 0 ? { systemPromptTokens: sysPrompt } : {}),
        ...(typeof session.stats.localInputEstimate === "number" && session.stats.localInputEstimate > 0
            ? { contextUpperTokens: session.stats.localInputEstimate } : {}),
        ...(session.stats.lastInputTokensOrigin ? { lastInputTokensOrigin: session.stats.lastInputTokensOrigin } : {}),
        ...(typeof session.metadata["contextTokensAt"] === "number" ? { contextMeasuredAt: session.metadata["contextTokensAt"] as number } : {}),
        ...(typeof session.stats.calibratedEstimate === "number" && session.stats.calibratedEstimate > 0 && (session.stats.calibrationRing?.values.length ?? 0) > 0
            ? (() => {
                  const vals = session.stats.calibrationRing!.values;
                  return { estimateCalibration: {
                      factor: session.stats.calibratedEstimate,
                      ...(session.stats.calibratedEstimateOrigin !== undefined ? { origin: session.stats.calibratedEstimateOrigin } : {}),
                      ...(session.stats.calibratedEstimateModel !== undefined ? { model: session.stats.calibratedEstimateModel } : {}),
                      samples: vals.length,
                      spread: Math.max(...vals) / Math.min(...vals),
                  } };
              })()
            : {}),
        ledger: buildSessionCacheReport(session),
        handoffMd,
        handoffHtml: markdownToHtml(handoffMd),
        handoffTruncated,
        ...(handoffMsgs ? { handoffMsgs } : {}),
        ...(conflicts.length > 0 ? { conflicts } : {}),
        ...(conflictClient ? { conflictClient } : {}),
        ...(() => {
            const ca = contextAnalysisView(session.id);
            return ca ? { contextAnalysis: ca } : {};
        })(),
        blockDetails: session.state.blocks.map((b) => {
            // Display data: canonicalize to ascending labels so non-monotonic-
            // ref spans don't render reversed in the UI (#2168).
            const span =
                b.startRef !== undefined && b.endRef !== undefined
                    ? orderedRefPair(b.startRef, b.endRef)
                    : null;
            // #9774: ship the kernel's proven coverage (disjoint inclusive
            // ledger-seq ranges) so the tree draws what the block ACTUALLY
            // covers instead of the request span, which may overlap neighbours.
            const covered = coveredRangesOf(b);
            return {
                blockId: b.blockId,
                tier: b.tier,
                ...(b.topic !== undefined ? { topic: b.topic } : {}),
                summary: b.summary,
                compressedTokens: b.compressedTokens,
                createdAt: b.createdAt,
                ...(span ? { startRef: span[0], endRef: span[1] } : {}),
                ...(covered.length > 0 ? { coveredRanges: covered } : {}),
                ...(span === null && b.startRef !== undefined ? { startRef: b.startRef } : {}),
                ...(span === null && b.endRef !== undefined ? { endRef: b.endRef } : {}),
                active: b.active,
                ...(isExternalSummaryBlock(b) ? { external: true } : {}),
                ...(parentBlockIdOf.get(b.blockId) !== undefined ? { parentBlockId: parentBlockIdOf.get(b.blockId) } : {}),
                directBlockIds: (b.directBlockIds || []).slice(),
                effectiveMessageCount: (b.effectiveMessageIds || []).length,
                directMessageCount: (b.directMessageIds || []).length,
                directMessageRefs: refsOf(b.directMessageIds || []),
                directMessages: messageLeaves(b.directMessageIds || [], b),
                summaryTokens: defaultCountTokens(b.summary),
                summaryBytes: utf8Bytes(b.summary),
            };
        }),
    };
}

// ---------------------------------------------------------------------------
// #3917 lazy block content — the 压缩结构 tree fetches ONE block at a time
// ---------------------------------------------------------------------------

export type BlockContentView = "one" | "full";

export type BlockContentLookup =
    | { ok: true; blockId: string; view: BlockContentView; count: number; bytes: number; totalBytes: number; truncated: boolean; text: string }
    | { ok: false; reason: "unknown-session" | "unknown-block" | "no-content-snapshot" };

/** Cap on a single block's returned text: the tree renders original messages in
 *  a <pre>, and a huge block would freeze the browser + bloat the response. The
 *  full size is always reported via `totalBytes` so the UI can say "truncated". */
const BLOCK_CONTENT_MAX_BYTES = 2 * 1024 * 1024;

/** #3917: one-line preview for a message leaf — whitespace collapsed so a
 *  multi-line tool output still fits the tree row. */
const MESSAGE_PREVIEW_CHARS = 110;

function messagePreview(text: string): string {
    const flat = text.replace(/\s+/g, " ").trim();
    // A tool result can be megabytes long; only walk the displayed code points
    // instead of allocating an array containing every character of the result.
    let end = 0;
    let count = 0;
    for (const char of flat) {
        if (count === MESSAGE_PREVIEW_CHARS) return flat.slice(0, end) + "…";
        end += char.length;
        count++;
    }
    return flat;
}

/** A frozen full-view snapshot (collectBlockContent) renders each original
 *  message as a `[role]` (or `[role • toolName]`) header line followed by its
 *  text; a pi-host user message additionally opens its body with an ACP ref
 *  marker, which pins one exact ref→position alignment. */
const BLOCK_ROLE_LINE_RE = /^\[([a-zA-Z]+)(?: • ([^\]]+))?\]$/;
const ACP_REF_MARK_RE = /^<acp [^>]*>(m\d+)<\/acp>$/;

type BlockSnapItem = { role: string; toolName?: string; text: string; ref?: string };

/** Re-parse a frozen full-view snapshot into its ordered message fragments.
 *  A body line that merely LOOKS like a role header splits the message — the
 *  count/marker validation in snapshotRefIndexFor is what keeps a bad parse from
 *  ever being served. Only the empty line before another header belongs to
 *  the \n\n separator; leading and trailing body lines remain verbatim. */
function parseBlockContentMessages(text: string): BlockSnapItem[] {
    const items: BlockSnapItem[] = [];
    let cur: BlockSnapItem | null = null;
    let bodyLines = 0;
    let hasText = false;
    const close = (nextHeader: boolean) => {
        if (!cur) return;
        if (nextHeader && cur.text.endsWith("\n")) cur.text = cur.text.slice(0, -1);
        items.push(cur);
        cur = null;
    };
    for (const line of text.split("\n")) {
        const roleM = BLOCK_ROLE_LINE_RE.exec(line);
        if (roleM) {
            close(true);
            bodyLines = 0;
            hasText = false;
            cur = {
                role: roleM[1],
                ...(roleM[2] !== undefined ? { toolName: roleM[2] } : {}),
                text: "",
            };
            continue;
        }
        if (!cur) continue; // one-view summary preamble — never hydrated
        const markM = ACP_REF_MARK_RE.exec(line);
        if (markM && cur.ref === undefined && !hasText) {
            cur.ref = markM[1];
            continue;
        }
        cur.text += (bodyLines++ === 0 ? "" : "\n") + line;
        if (line.length > 0) hasText = true;
    }
    close(false);
    return items;
}

/** ref → snapshot fragment for ONE block, or null when no alignment can be
 *  proven. The frozen full view is an ordered subsequence of the block's
 *  direct messages (host native compaction may have pruned some of them
 *  before the snapshot was taken), so alignment is anchored on the ACP ref
 *  markers the pi host stamps into user-message bodies. Each marker must be
 *  anchored by at least one of two independent proofs — otherwise the whole
 *  block is rejected:
 *
 *  · IDENTITY: the marker names the CURRENT ref sitting at the marker's own
 *    snapshot position (marker number never restamped since creation);
 *  · ARITHMETIC: the marker's FROZEN number falls inside the block's frozen
 *    span and `frozenNumber − frozenSpanStart === snapshot position` (the
 *    span and the markers were written together, so this is immune to the
 *    cold-load ref RESTAMP — #5196 parked bands take fresh numbers, which
 *    invalidates the identity proof for exactly the blocks that were
 *    renumbered). A marker proving neither (foreign content, or a span that
 *    does not start where the block's messages do) aborts the block.
 *
 *  With no markers at all the block degrades to the strict whole-block zip
 *  (leaf span, exact counts), which is the only unanchored case that can be
 *  proven; a pinless NON-leaf block can never be aligned (its frozen view
 *  spans the effective messages, a superset of the direct list).
 *
 *  A marker proving neither anchor is rejected for the whole block; between
 *  anchors, a segment zips positionally ONLY when its fragment count equals
 *  its ref count — unbalanced segments stay missing. Never serve shifted
 *  bytes under a ref. */
function snapshotRefIndexFor(session: Session, block: CompressionBlock): Map<string, BlockSnapItem> | null {
    const direct = block.directMessageIds || [];
    const effective = block.effectiveMessageIds || [];
    if (direct.length === 0) return null;
    let content: BlockContent | undefined;
    try {
        content = blockContentSnapshot(session.blockContents, block);
    } catch {
        return null;
    }
    const full = content ? content.full : undefined;
    if (!full || full.text.length === 0) return null;
    const byRaw = session.state.messageRefs.byRaw;
    const refs: string[] = [];
    for (const raw of direct) {
        const r = byRaw[raw];
        if (typeof r !== "string" || r.length === 0) return null; // unaligned ledger — abort
        refs.push(r);
    }
    const refPos = new Map<string, number>();
    refs.forEach((r, i) => refPos.set(r, i));
    const items = parseBlockContentMessages(full.text);
    if (items.length === 0) return null;
    const startN = refNumber(block.startRef);
    const endN = refNumber(block.endRef);
    const pins: Array<[number, number]> = []; // [snapshot position, ledger position]
    for (let i = 0; i < items.length; i++) {
        const mark = items[i].ref;
        if (mark === undefined) continue;
        if (refs[i] === mark) {
            pins.push([i, i]); // identity — marker number never restamped
            continue;
        }
        // arithmetic — frozen numbering vs the frozen span. Restamp-immune:
        // the span and the markers were written together, so the offset still
        // holds even after cold-load restamping renumbers the block's refs.
        // Takes precedence over a coincidental current-ref match (a restamped
        // number may equal some OTHER message's new ref).
        const n = refNumber(mark);
        if (n !== null && startN !== null && endN !== null && n >= startN && n <= endN && n - startN === i) {
            pins.push([i, i]);
            continue;
        }
        const p = refPos.get(mark);
        if (p === undefined) return null; // foreign message in the frozen context — abort
        pins.push([i, p]); // marker still names a current ref inside the block
    }
    if (pins.length === 0 && direct.length !== effective.length) return null; // pinless non-leaf — unprovable
    for (let k = 1; k < pins.length; k++) {
        if (pins[k][0] <= pins[k - 1][0] || pins[k][1] <= pins[k - 1][1]) return null; // order disagreement — abort
    }
    const map = new Map<string, BlockSnapItem>();
    const bounds: Array<[number, number]> = [[-1, -1], ...pins, [items.length, refs.length]];
    for (let s = 0; s < bounds.length - 1; s++) {
        const [i0, p0] = bounds[s];
        const [i1, p1] = bounds[s + 1];
        if (i1 - i0 !== p1 - p0) continue; // segment not balanced — unprovable, stays missing
        for (let i = i0 + 1; i < i1; i++) {
            const p = p0 + (i - i0);
            if (p >= 0 && p < refs.length) map.set(refs[p], items[i]);
        }
    }
    for (const [i, p] of pins) map.set(refs[p], items[i]);
    return map;
}

/** mNNNNN → N, or null when not a well-formed message ref. */
function refNumber(ref: string | undefined): number | null {
    if (typeof ref !== "string" || ref.length < 2 || ref[0] !== "m") return null;
    let n = 0;
    for (let i = 1; i < ref.length; i++) {
        const c = ref.charCodeAt(i);
        if (c < 48 || c > 57) return null;
        n = n * 10 + (c - 48);
    }
    return n;
}

function utf8Bytes(s: string): number {
    return Buffer.byteLength(s, "utf8");
}

/** #4738: a stored row carries the VERBATIM serialized message (ingest interns
 *  `JSON.stringify(msg)`), not the bare text the resident path serves — extract
 *  the text field so previews and click-to-open read identically either way.
 *  Non-message payloads report null → the leaf stays an honest miss. */
function storedMessageText(content: string): string | null {
    try {
        const parsed = JSON.parse(content) as { id?: unknown; text?: unknown };
        if (typeof parsed?.id !== "string") return null;
        return typeof parsed.text === "string" ? parsed.text : "";
    } catch {
        return null;
    }
}

/** Largest prefix of `s` whose UTF-8 encoding fits in `maxBytes`, never cutting
 *  a surrogate pair in half (a lone surrogate would surface as U+FFFD). */
function sliceUtf8(s: string, maxBytes: number): string {
    let lo = 0;
    let hi = s.length;
    while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if (utf8Bytes(s.slice(0, mid)) > maxBytes) hi = mid - 1;
        else lo = mid;
    }
    let end = lo;
    if (end > 0 && end < s.length) {
        const code = s.charCodeAt(end - 1);
        if (code >= 0xd800 && code <= 0xdbff) end -= 1;
    }
    return s.slice(0, end);
}

/** #3917: short-lived decode cache — the tree issues one request per block the
 *  user opens, and every request would otherwise re-decode the whole session
 *  file AND re-materialize its block contents (the expensive part). Keyed by
 *  session id with a small TTL: the panel is read-only diagnostics, so a
 *  sub-minute stale snapshot is acceptable, and the entry disappears on its
 *  own. Bounded at 2 entries so resident memory stays flat. */
const contentCache = new Map<string, { at: number; session: Session }>();
const CONTENT_CACHE_MS = 60_000;
const CONTENT_CACHE_MAX = 2;

async function sessionForContent(id: string): Promise<Session | null> {
    const hit = contentCache.get(id);
    if (hit && Date.now() - hit.at <= CONTENT_CACHE_MS) return hit.session;
    const loaded = await loadSessionById(id);
    if (!loaded) return null;
    cachedSession(id, loaded.session);
    return loaded.session;
}

function cachedSession(id: string, session: Session): void {
    const now = Date.now();
    for (const [key, entry] of contentCache) {
        if (now - entry.at > CONTENT_CACHE_MS) contentCache.delete(key);
    }
    while (contentCache.size >= CONTENT_CACHE_MAX) {
        const oldest = contentCache.keys().next();
        if (oldest.done) break;
        contentCache.delete(oldest.value);
    }
    contentCache.set(id, { at: now, session });
}

/** #3917: one block's frozen original text, exactly as the compressor saw it.
 *  `one` = the block's direct messages in full plus its children's summaries
 *  (the one-tier-up view `collectBlockContent` builds); `full` = EVERY message
 *  the block covers, children included. Both come from the snapshot cached on
 *  the session at compression time (#401), so they survive later pruning of the
 *  live message list. Missing snapshot → `no-content-snapshot` (the UI says so;
 *  it never fabricates a view from whatever messages happen to remain). */
export async function buildBlockContent(id: string, blockId: string, view: BlockContentView): Promise<BlockContentLookup> {
    const session = await sessionForContent(id);
    if (!session) return { ok: false, reason: "unknown-session" };
    const block = session.state.blocks.find((b) => b.blockId === blockId);
    if (!block) return { ok: false, reason: "unknown-block" };
    let content: BlockContent | undefined;
    try {
        content = blockContentSnapshot(session.blockContents, block);
    } catch (error) {
        // #3917: a corrupt/unreadable content store must not 500 the panel —
        // report it as "no snapshot" and let the UI explain.
        log("warn", `[acp-web] block content read failed for ${id}/${blockId}: ${String(error)}`);
        content = undefined;
    }
    const picked = content ? (view === "one" ? (content.one ?? content.full) : content.full) : null;
    if (!picked) return { ok: false, reason: "no-content-snapshot" };
    const totalBytes = utf8Bytes(picked.text);
    const truncated = totalBytes > BLOCK_CONTENT_MAX_BYTES;
    return {
        ok: true,
        blockId,
        view,
        count: picked.count,
        bytes: truncated ? BLOCK_CONTENT_MAX_BYTES : totalBytes,
        totalBytes,
        truncated,
        text: truncated ? sliceUtf8(picked.text, BLOCK_CONTENT_MAX_BYTES) : picked.text,
    };
}

// ---------------------------------------------------------------------------
// #3917 single-message leaves — the tier tree lists the mNNNNN messages a block
// folded; their bytes load one click at a time, so a 3000-message session never
// ships its transcript to the browser just to draw the tree.
// ---------------------------------------------------------------------------

export type MessageContentLookup =
    | { ok: true; ref: string; role: string; toolName?: string; bytes: number; totalBytes: number; truncated: boolean; text: string }
    | { ok: false; reason: "unknown-session" | "unknown-message" };

/** #3917: ONE message's text, addressed by its ref. Resolves the ref to its raw
 *  id and reads the message out of the newest request snapshot (`lastMessages`),
 *  which still carries the messages this proxy folded — folding only changes the
 *  OUTBOUND projection, never what the client keeps sending. #4738: a ref whose
 *  message left that window (host-side native compaction prunes it client-side)
 *  falls back to the unified store, which outlives the window — only refs absent
 *  from BOTH report `unknown-message` instead of guessing. */
export async function buildMessageContent(id: string, ref: string): Promise<MessageContentLookup> {
    const session = await sessionForContent(id);
    if (!session) return { ok: false, reason: "unknown-session" };
    // #9841: the egress_state row IS the message — its rid IS the ref's
    // number (the rid is the message number, 2026-11-28 owner ruling), so an
    // egress row answers straight from the table the egress plane serves
    // from. A rid the view does not carry (folded away, never issued) falls
    // through to the legacy window/store/snapshot paths below.
    const egressRow = egressStateMessageForRef(id, ref);
    if (egressRow) return egressRow;
    // #9841: folded leaves — the D op deleted the message from the live
    // view, so no state row and no ledger ref exist; the flow log's I row
    // is the only remaining carrier of the bytes. (Egress sessions only;
    // the legacy paths below own identity for everyone else.)
    if (session.metadata["egressAuthority"] === true) {
        const num = /^m(\d+)$/.exec(ref);
        if (num) {
            try {
                const rid = Number(num[1]);
                const bytes = getStore()?.egressOpLogStore()?.egressFlowBytesByRids(id, [rid]).get(rid);
                if (typeof bytes === "string" && bytes.length > 0) {
                    let role = "";
                    let text = bytes;
                    try {
                        const core = JSON.parse(bytes);
                        if (core && typeof core === "object") {
                            if (typeof core.role === "string") role = core.role;
                            if (typeof core.text === "string") text = core.text;
                        }
                    } catch { /* raw bytes stand */ }
                    const totalBytes = utf8Bytes(text);
                    const truncated = totalBytes > BLOCK_CONTENT_MAX_BYTES;
                    return {
                        ok: true,
                        ref,
                        role,
                        bytes: truncated ? BLOCK_CONTENT_MAX_BYTES : totalBytes,
                        totalBytes,
                        truncated,
                        text: truncated ? sliceUtf8(text, BLOCK_CONTENT_MAX_BYTES) : text,
                    };
                }
            } catch { /* store degraded — report the miss below, never 500 */ }
        }
    }
    const raw = session.state.messageRefs.byRef[ref];
    const msg = typeof raw === "string" ? (session.lastMessages || []).find((m) => m.id === raw) : undefined;
    if (!msg) {
        // #4738: pruned from the resident window ≠ gone — the stored bytes
        // survive host-side native compaction. The ledger (byRef) stays the
        // authority on identity: refs it never stamped skip the probe entirely.
        const num = /^m(\d+)$/.exec(ref);
        if (typeof raw === "string" && num) {
            try {
                // #6029: query by the stable msg_id — the live ref may have been
                // restamped onto a fresh high number while messages.ref_num stays
                // frozen at index time, so a ref-number join misses the row.
                const rows = getStore().unifiedMessageContentByIds(id, [raw]);
                const row = rows && rows.length > 0 ? rows[0] : undefined;
                const stored = row ? storedMessageText(row.content) : null;
                if (row && stored !== null) {
                    const totalBytes = utf8Bytes(stored);
                    const truncated = totalBytes > BLOCK_CONTENT_MAX_BYTES;
                    return {
                        ok: true,
                        ref,
                        role: row.role,
                        bytes: truncated ? BLOCK_CONTENT_MAX_BYTES : totalBytes,
                        totalBytes,
                        truncated,
                        text: truncated ? sliceUtf8(stored, BLOCK_CONTENT_MAX_BYTES) : stored,
                    };
                }
            } catch {
                // sidecar degraded mid-request: report the miss, never 500
            }
        }
        // Last resort: the bytes only survive in the frozen block-content
        // snapshot (marker-anchored alignment). The ledger still owns
        // identity — the ref we were asked for must be the one the block's
        // alignment produced for this raw id; a shifted parse yields null,
        // never wrong bytes.
        if (typeof raw === "string") {
            for (const b of session.state.blocks) {
                const direct = b.directMessageIds || [];
                if (direct.indexOf(raw) === -1) continue;
                const item = snapshotRefIndexFor(session, b)?.get(ref);
                if (!item) continue;
                const totalBytes = utf8Bytes(item.text);
                const truncated = totalBytes > BLOCK_CONTENT_MAX_BYTES;
                return {
                    ok: true,
                    ref,
                    role: item.role,
                    ...(item.toolName !== undefined ? { toolName: item.toolName } : {}),
                    bytes: truncated ? BLOCK_CONTENT_MAX_BYTES : totalBytes,
                    totalBytes,
                    truncated,
                    text: truncated ? sliceUtf8(item.text, BLOCK_CONTENT_MAX_BYTES) : item.text,
                };
            }
        }
        return { ok: false, reason: "unknown-message" };
    }
    const text = msg.text ?? "";
    const totalBytes = utf8Bytes(text);
    const truncated = totalBytes > BLOCK_CONTENT_MAX_BYTES;
    return {
        ok: true,
        ref,
        role: msg.role,
        ...(msg.toolName !== undefined ? { toolName: msg.toolName } : {}),
        bytes: truncated ? BLOCK_CONTENT_MAX_BYTES : totalBytes,
        totalBytes,
        truncated,
        text: truncated ? sliceUtf8(text, BLOCK_CONTENT_MAX_BYTES) : text,
    };
}
