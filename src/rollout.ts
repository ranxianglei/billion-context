// Feature-rollout gating (#3062): canary percentages over a stable
// per-install identity. The mechanism this module owns:
//
//   1. IDENTITY — every install gets ONE random UUID, persisted under the
//      machine-global state dir the first time any gated feature resolves
//      ("安装后不变"). All lanes and copies on one machine (global install,
//      dsh profile copy, pi tree) share the id, so a machine is exactly one
//      cohort member — in or out consistently everywhere.
//   2. BUCKETING — bucket = sha256(salt + "\n" + id) % 10000 (basis points);
//      enabled ⇔ bucket < percent × 100. Prefix-stable: raising the percent
//      never drops an already-enabled install (monotonic rollout, 灰度只进
//      不出). To re-randomize the cohort, change the salt.
//   3. NESTING — a feature may declare `base`: its BUCKET decision is made
//      only inside the base feature's enabled cohort (灰度 A 的用户里再灰度 B;
//      C→D the same), so a nested percent is relative to the base population,
//      not everyone. Base chains of any depth; cycles fail closed (off).
//      Nesting governs the BUCKET TIER ONLY — the force tiers (§4) return
//      before the nesting check, so an explicitly env/config-forced child runs
//      even while its base is off/rolled back. CURRENT pinned behavior
//      (tests/rollout.test.ts "force tier bypasses nesting"), owner
//      design-confirm pending (#5652 review F10) — do not "fix" it by accident.
//   4. PRECEDENCE — env `BILI_ROLLOUT_<FEATURE>` ("0"/"false" = off, any
//      other value = on) > config `rollout.features.<name>.enabled` >
//      bucketing over percent (config `percent` override > registry default).
//      The two force tiers short-circuit BEFORE the §3 nesting check (a forced
//      feature resolves without consulting its `base`). A feature absent from
//      the registry AND from the config block is OFF.
//
// A release that wants to canary a feature adds one entry to ROLLOUT_FEATURES
// (percent 0–100, optional salt/base); GA = bump to 100, or move the default
// into the feature's own knob and drop the entry. The registry ships EMPTY —
// no behavior change rides along with the mechanism itself; every adopter
// declares its own entry in its own PR.

import { createHash, randomUUID } from "node:crypto";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { stateDir } from "./paths.js";
import { loadConfigFile, type RolloutFeatureOverride, type RolloutFileConfig } from "./config.js";
import { log as loggerLog } from "./logger.js";
import { kvStore } from "./persist.js";

/** One feature's baked-in rollout plan (version-owned, set at release time). */
export interface RolloutPlan {
    /** Percent of installs, 0–100 (fractional allowed, e.g. 0.5 = 50 bp). */
    percent: number;
    /** Hash salt; defaults to the feature name. Changing it re-randomizes the cohort. */
    salt?: string;
    /** Nested rollout: evaluate this feature only inside `base`'s enabled
     *  cohort — for BUCKET-tier decisions. An explicit env/config force
     *  resolves BEFORE the nesting check, so a forced child runs even while
     *  `base` is off (pinned by tests/rollout.test.ts; #5652 review F10 —
     *  owner design-confirm pending, do not "fix" without ruling). */
    base?: string;
}

/** Registry of features currently under rollout. EMPTY by default — adding an
 *  entry is a per-feature decision (issue + PR), never mechanical. */
export const ROLLOUT_FEATURES: Record<string, RolloutPlan> = {
    // #3248 incremental turns: lets a native extension send only the delta of
    // a conversation (marker `x-bili-plugin-turn` on ordinary model requests)
    // once enabled for this install. Default 0% — every client keeps the
    // byte-identical full-resend behavior. Operators force it on with
    // `rollout.features.pluginIncrementalTurns: true` (or a percent), or
    // `BILI_ROLLOUT_PLUGIN_INCREMENTAL_TURNS=1`.
    // RETIRE (#8279 §8.2, deferred): C6 incremental-lane, 0% / no consumer —
    // removal is scheduled for a follow-up PR (owner ruling 2026-12-05:
    // retirement = delete, but defer so this PR does not entangle the live
    // tail path). See docs/proposals/msgid-protocol-convergence.zh-CN.md §8.2.
    pluginIncrementalTurns: { percent: 0 },
    // #5403/#5418 full-resend watermark fastpath: plugin-lane turns re-send
    // the ENTIRE history each turn; on a verified hit (count watermark
    // stamped by the previous response) the server stops re-parsing and
    // re-materializing the identical prefix and decodes only head + new tail.
    // Every verification miss degrades to the legacy full-parse path
    // byte-identically. Default OFF again (owner ruling 2026-11-29, #7960:
    // after the 2026-11-22 GA, one-shot host injections left a stale seed the
    // 8-element head check cannot see -> orphaned tool 400s; PR #7962 fixes
    // that shape only, and the count-preserving prefix-drift trust boundary
    // stays unverified). Opt in per install with
    // `rollout.features.pluginFullResendWatermark: true` (or a percent)
    // / `BILI_ROLLOUT_PLUGIN_FULL_RESEND_WATERMARK=1`; pinned in
    // tests/wm-fastpath-intro-notice.test.ts.
    // RETIRE (#8279 §8.2, deferred): C3 watermark fastpath, 0% — removal is
    // scheduled for a follow-up PR. It SHARES pf-channel.ts with the live
    // tail form, so deleting it here would entangle the tail path; defer.
    // See docs/proposals/msgid-protocol-convergence.zh-CN.md §8.2.
    pluginFullResendWatermark: { percent: 0 },
    // #5643 fastpath v6: (sessionid,msgid) composite-identity-driven
    // incremental lane. Replaces the count-watermark guesswork with a hard
    // identity channel: every body element carries its host msgid listwise,
    // hits are set-difference lookups against the pf_* ledger plane, and
    // only NEW elements get parsed (any positions in the body). Identity
    // faults REFUSE the request loudly (400, zero side effects) instead of
    // degrading silently; five consecutive faults/misses park the lane for
    // 60 minutes and traffic rides the baseline lanes. Requires the unified
    // sidecar storage plane (pf_rows/pf_log/pf_ckpt); without it the lane
    // soft-degrades per node (baseline behavior, no error). Default 0% —
    // force on with `rollout.features.watermarkV6MsgId: true` or
    // `BILI_ROLLOUT_WATERMARK_V6_MSG_ID=1`; bucketed growth stays nested
    // inside the v5 watermark cohort.
    watermarkV6MsgId: { percent: 0, base: "pluginFullResendWatermark" },
    // #5664 station-3 fast emit: v6 identity lanes with a healthy render
    // snapshot plane serve steady hit turns by splicing the cached outbound
    // rows (frozen prefix verbatim + bounded window-pass over the last cores)
    // instead of rescanning n rows; every red gate condition (pressure,
    // caps mismatch, audit cadence, hydrate failure, byte-mismatch vs the
    // stored suffix) falls back to this branch's baseline path byte-for-byte.
    // Requires watermarkV6MsgId + the pf_render plane; nested cohort bucketing
    // inside the v6 lane. Default 0%.
    watermarkV6Render: { percent: 0, base: "watermarkV6MsgId" },
    // #4804 WS delta continuation: codex/opencode WebSocket clients that keep a
    // previous_response_id checkpoint stop reconstructing full history on every
    // turn — the session augments the delta with the server-committed previous
    // output and the outbound prefix renders from the unified transcript
    // (anchored snapshot render). Every verification miss degrades to the
    // legacy full-reconstruction path or the 400 the client answers with a
    // full replay (lossless). Requires storage.unified=full (reads); default
    // 0% — force on with `rollout.features.wsDeltaContinuation: true` or
    // `BILI_ROLLOUT_WS_DELTA_CONTINUATION=1`.
    // RETIRE (#8279 §8.2, deferred): C7 WS delta continuation, 0% — removal is
    // scheduled for a follow-up PR (entangled with the WS relay path). See
    // docs/proposals/msgid-protocol-convergence.zh-CN.md §8.2.
    wsDeltaContinuation: { percent: 0 },
    // #2926 anthropic Threads reforge: when the mirrored thread history
    // crosses the window on a `continue`, swap it for a fresh `create`
    // carrying [summary, tail ring, delta]. Default 0% — threads traffic
    // stays byte-faithful passthrough. Mirror capture itself is always on
    // wherever the unified sidecar is available. Force on with
    // `rollout.features.anthropicThreadsReforge: true` or
    // `BILI_ROLLOUT_ANTHROPIC_THREADS_REFORGE=1`.
    anthropicThreadsReforge: { percent: 0 },
    // #3756 snapshot render: assemble the outbound prefix from the server-side
    // canonical transcript (unified storage) instead of re-deriving message
    // identity from client-resent bytes, making folded sessions immune to
    // codec/identity upgrades (#3752) and to client-side head
    // deletion/checkpointing (#3723). Degrades to the legacy path whenever the
    // rollout is off or the unified transcript cannot resolve. Default 0% —
    // force on with `BILI_ROLLOUT_SNAPSHOT_RENDER=1`.
    snapshotRender: { percent: 0 },
    // #4491 plugin-lane server history: pin message identity to client-supplied
    // message ids (the `biliMsgIds` body field on plugin-wire traffic) and
    // serve the outbound prefix from the server-owned transcript
    // (POST /__bili/plugin/render). The id-set algebra classifies vanishing
    // cohorts (compressed vs deleted) and detects generation switches.
    // GA (#6525/#6539, owner ruling 2026-11-13): pinned by default. The pin is
    // the intended end-state of the msgid identity infrastructure — stamped
    // ids become the recorded `messages.msg_id` so the resolve/settlement/fork
    // consumers read real host identity, not content digests. The render
    // endpoint it co-gates is inert until a client opts in (none calls it yet).
    // Roll back with `BILI_ROLLOUT_PLUGIN_LANE_SERVER_HISTORY=0`.
    pluginLaneServerHistory: { percent: 100 },
    // #7064 §8 (owner rulings 2026-11-18): steady-state turns ride the
    // bounded tail (anchor + new cores) instead of re-sending the FULL msgid
    // list every turn (the opencode 16KiB header budget died past ~1000
    // messages); the full form survives only at bootstrap + reanchor. ALL
    // stamping clients are covered (pi / dsh openai wire via
    // x-bili-pf-tail-ids; opencode V1 anthropic + V2 responses via the
    // x-bili-msg-ids channel carrying the tail — server two-form rule). The
    // owner set it ON by default: it is a core part of the msgid storage
    // structure, and every mismatch self-heals one round trip (degrade →
    // full signal → reanchor). Roll back with
    // `BILI_ROLLOUT_PLUGIN_MSG_ID_INCREMENTAL=0`. Requires
    // pluginLaneServerHistory.
    pluginMsgIdIncremental: { percent: 100 },
    // Plugin envelope (discussions/7978): the single id protocol — the
    // client sends its canonical branch (core entries + stable ids) in the
    // body; the server aligns against the egress ledger and acks the tail.
    // Gated under the egress plane: envelopeGateOn = egressPlaneGateOn() &&
    // this feature. The egress plane STAYS opt-in (owner ruling 2026-12-05,
    // #8279): eg-on off → the field is stripped and the legacy path runs
    // byte-identically; eg-on on → the envelope is THE id protocol. GA:
    // percent 100, so the gate reduces to eg-on (no second cohort to ramp).
    pluginEnvelope: { percent: 100 },
    // #5403 family, delta arm: the client sends body.messages as the NEW
    // elements [stampT .. T-1] ONLY (the anchor stays in the ledger) plus
    // x-bili-pf-count = T and x-bili-pf-tail-ids (width L+1 = anchor + the
    // L new ids) — the server rebuilds the view from the stashed prefix
    // cores + the small re-parsed slice. Inbound bytes drop
    // from O(history) to O(delta). Every unsatisfiable claim is a 400
    // re-anchor the client answers with a full-form resend (one-round
    // convergence); flipping the key back to 0 400s every delta turn, which
    // is the rollback path (clients converge to the full form within one
    // turn). ON under eg-on (owner ruling 2026-11-28, regression-conservative): the
    // delta arm is SCOPED to the egress plane - active only when the global
    // egress gate is on; an eg-off instance 400-reanchors a delta claim so the
    // client resends this turn in full form (no new code path touches a legacy
    // deployment). The server handles the delta arm (direct-append) ALONGSIDE
    // the full / incremental / tail / non-intersecting shapes; it is inert
    // until a shim actually claims delta (x-bili-pf-delta: 1). Roll back with
    // `BILI_ROLLOUT_PLUGIN_DELTA_RESEND=0`.
    // RETIRE (#8279 §8.2, deferred): C4 delta arm, 100% but NO emitter (no
    // shim sends x-bili-pf-delta) — dead code. Removal is scheduled for a
    // follow-up PR. See docs/proposals/msgid-protocol-convergence.zh-CN.md §8.2.
    pluginDeltaResend: { percent: 100 },
    // #7398/#7439: the egress plane — ONE switch for the whole new path.
    // ON: every lane (OpenAI/Anthropic/Responses/Google) records its
    // outbound conversation view as sparse ops (I/D/U) into the
    // egress_state/egress_flow dual tables (rows SELF-CONTAINED — message
    // bytes ride the row, no content CAS, ruling 7439-1), serves the
    // outbound core portion back from the op log (byte-identical by
    // construction), and pinned plugin lanes take server authority — the
    // kernel input is replayed from the flow (rulings 7439-3/5); a bounded
    // backward ladder recovers to the newest healthy log point, and ANY
    // unrebuildable/corrupt state degrades the turn to legacy (never a
    // partial swap, never client-as-authority). OFF = legacy chain, zero
    // rows, byte-identical to pre-feature.
    // Force with `rollout.features.egressPlane: true` or
    // `BILI_ROLLOUT_EGRESS_PLANE=1`. NOTE: this entry's percent is
    // structurally inert — the plane has ONE side-effect-free gate
    // (egressPlaneGateOn in knobs.ts) that reads env > config boolean only;
    // install-id bucketing is unusable on the store-open path (KDD #25 wx
    // race), and two disagreeing gates manufacture mixed states.
    egressPlane: { percent: 0 },
    // #5825 identity-channel harvest seam (registry in identity-harvest.ts):
    // loopback clients without an explicit body channel get stable session+
    // message identity aligned from their OWN local transcript/sqlite
    // (claude-code / codebuddy / mcode / goose / qwen adapters). The per-install
    // env switch BILI_IDENTITY_HARVEST alone already enables it; this key is the
    // COHORT-WIDE ramp that never touches anyone's env. Decoupled from
    // pluginLaneServerHistory on purpose (owner ruling 2026-11-07): that flag
    // governs whether stamped ids get PINNED to rows, this one governs where
    // the seam may even read local files. GA (#8279, owner ruling 2026-12-05):
    // percent 100 — the seam is loopback-only, source-matched, and
    // whole-turn-degrade (validateMsgIds + id-continuity guard), so a miss only
    // costs that turn's pinning, never cross-session leakage. This is what
    // gives claude-code (and the other harvested agents) exact per-message ids.
    identityChannelHarvest: { percent: 100 },
    // Mode 2 — responses-lane WIRE-NATIVE identity (#8276, proposal
    // msgid-protocol-convergence §6.2). codex (and any native responses client)
    // mints a stable id on every wire element it sends (`input[].id` —
    // `msg_`/`fco_`/`rs_`/`fc_`…), byte-stable across turns AND process resumes
    // (probe-verified). The server lifts those ids straight off the wire — zero
    // client change — instead of falling back to content-derived h_ ids (content
    // change ⇒ identity change ⇒ every prefix cache invalidated). GA (#8279,
    // owner ruling 2026-12-05): percent 100. All-or-nothing + strict validation
    // (validateWireMsgIds) — any element without a usable id degrades the whole
    // turn to h_, never a partial pin, never an upstream-id rewrite (#242/#1474).
    // This is what gives codex exact per-message ids (mode 3 harvest reads local
    // files and is NOT done for codex — owner ruling 2026-12-05).
    responsesWireIds: { percent: 100 },
    // #7168/#7439 DSH client-extension intercept: DSH (deepseek-harness) rides
    // top-level `dsh_*` fields on every request — `dsh_session_log` (the 8 MiB
    // lossless session-log upload for the official DeepSeek API; the model never
    // reads it) plus the sibling `dsh_plugin_packages`. On forked/seeded sessions
    // it resends the whole log each turn until its watermark catches up. Default
    // 0% = INTERCEPT: bili strips top-level `dsh_*` from the inbound body
    // (handle.ts) so the 8 MiB is never forwarded upstream — no bandwidth waste,
    // no unknown-field risk on a non-DeepSeek upstream. DSH self-heals because its
    // upload watermark only advances on a 2xx (llm-deepseek/adapter.ts), which bili
    // still returns; the window meter is separately exempt (#7168 dsh_* skip).
    // RELEASE once the server-authoritative egress work (#6785 / discussion #7439)
    // ships the client-extension sideband — flip this to 100% (or remove the strip)
    // and DSH's official-DeepSeek session-log upload resumes. Force pass-through
    // now with `rollout.features.passDshExtensions: true` /
    // `BILI_ROLLOUT_PASS_DSH_EXTENSIONS=1`.
    passDshExtensions: { percent: 0 },
};

export const BP_MAX = 10_000;

export type RolloutSource = "env" | "config" | "bucket" | "off";

export interface RolloutDecision {
    feature: string;
    enabled: boolean;
    /** Which tier decided: env override | config enabled | bucket math | not under rollout at all. */
    source: RolloutSource;
    /** The install's bucket for this feature's salt, [0, 10000). */
    bucket: number;
    /** The percent actually applied (basis points), for diagnostics. */
    percentBp: number;
    salt: string;
    base?: string;
}

/** Env var for one feature: `BILI_ROLLOUT_` + name as UPPER_SNAKE
 *  (camelCase / kebab-case both fold: "simhashV2" and "fold-guard" →
 *  BILI_ROLLOUT_SIMHASH_V2 / BILI_ROLLOUT_FOLD_GUARD). */
export function rolloutEnvName(feature: string): string {
    return "BILI_ROLLOUT_" + feature
        .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
        .replace(/[-\s]+/g, "_")
        .replace(/[^A-Za-z0-9_]/g, "")
        .toUpperCase();
}

/** Deterministic bucket for (salt, id): sha256 → uint32 → [0, 10000). */
export function rolloutBucket(salt: string, id: string): number {
    return createHash("sha256").update(`${salt}\n${id}`).digest().readUInt32BE(0) % BP_MAX;
}

/** Clamp a user/config percent into basis points; invalid → undefined. */
function percentBp(v: unknown): number | undefined {
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 100) return undefined;
    return Math.min(BP_MAX, Math.round(v * 100));
}

export interface RolloutCtx {
    /** Bucketing identity (the install id, or an explicit test override). */
    id: string;
    env?: NodeJS.ProcessEnv;
    /** Config tier; defaults to loadConfigFile().rollout. */
    file?: RolloutFileConfig;
}

function overrideFor(feature: string, file: RolloutFileConfig | undefined): RolloutFeatureOverride {
    const features = file?.features;
    if (!features || typeof features !== "object" || Array.isArray(features)) return {};
    const o = features[feature];
    // Shorthand forms users naturally write first: `x: true/false` = force
    // on/off, `x: 20` = percent 20. Dropping these silently (the object-only
    // read) left users believing they had forced a feature while the bucket
    // math still decided — flagged in #3062 review; keep every shorthand
    // meaningful instead of erroring.
    if (o === true) return { enabled: true };
    if (o === false) return { enabled: false };
    if (typeof o === "number" && Number.isFinite(o)) return { percent: o };
    return o && typeof o === "object" && !Array.isArray(o) ? o : {};
}

/** #5403 watermark intro notice: true when the user's file carries NO
 *  explicit override for the feature (neither shorthand nor object field —
 *  a salt/base-only entry still counts as having touched the knob), so a
 *  user who already made the call is never nagged. */
export function featureOverrideAbsent(feature: string, file: RolloutFileConfig | undefined): boolean {
    return Object.keys(overrideFor(feature, file)).length === 0;
}

function resolveInternal(feature: string, ctx: RolloutCtx, visited: Set<string>): RolloutDecision {
    const env = ctx.env ?? process.env;
    const file = ctx.file ?? loadConfigFile().rollout;
    const o = overrideFor(feature, file);
    const plan = ROLLOUT_FEATURES[feature];
    const salt = typeof o.salt === "string" && o.salt.length > 0 ? o.salt : plan?.salt ?? feature;
    const base = typeof o.base === "string" && o.base.length > 0 ? o.base : plan?.base;
    const bucket = rolloutBucket(salt, ctx.id);
    const percent = percentBp(o.percent) ?? (plan ? percentBp(plan.percent) : undefined);

    const decided = (enabled: boolean, source: RolloutSource): RolloutDecision => ({
        feature, enabled, source, bucket,
        percentBp: percent ?? 0, salt, base,
    });

    // Tier 1: env force. "0"/"false" = off, anything else set = on (same
    // family as BILI_PERSIST / ACP_PASSTHROUGH).
    const envRaw = env[rolloutEnvName(feature)];
    if (envRaw !== undefined) return decided(envRaw !== "0" && envRaw !== "false", "env");

    // Tier 2: explicit config boolean — overrides any percentage.
    if (o.enabled === true) return decided(true, "config");
    if (o.enabled === false) return decided(false, "config");

    // Tier 3: bucketing. No percent from anywhere → the feature is not under
    // rollout → OFF (fail closed; unknown features never leak on).
    if (percent === undefined) return decided(false, "off");

    // Nested rollout: only installs already inside `base`'s cohort are
    // candidates. Cycles fail closed instead of looping.
    if (base !== undefined) {
        if (visited.has(base)) return decided(false, "off");
        const baseDecision = resolveInternal(base, ctx, visited.add(feature));
        if (!baseDecision.enabled) return decided(false, "off");
    }
    return decided(bucket < percent, "bucket");
}

/** Resolve one feature's rollout decision (pure over its ctx). */
export function resolveRollout(feature: string, ctx: RolloutCtx): RolloutDecision {
    return resolveInternal(feature, ctx, new Set());
}

/** Decisions for every registered feature (startup log / diagnostics). */
export function rolloutDecisions(id: string): RolloutDecision[] {
    return Object.keys(ROLLOUT_FEATURES).sort().map((f) => resolveRollout(f, { id }));
}

// --- stable per-install identity --------------------------------------------

/** Resolve+create the install id file. Cached per resolved path so test seams
 *  relocating XDG_STATE_HOME get independent ids within one process. */
const idCache = new Map<string, string>();

// #5753: the identity rides the UNIFIED storage (kv_store namespace "rollout",
// key "install-id") under the #5548 carrier rules: kv primary once hydrated,
// legacy file kept as pre-hydration fallback + sole carrier on legacy-only
// instances + fresh-install BOOTSTRAP. The bootstrap matters: two lane copies
// racing on a brand-new install must converge on ONE id (the historical wx
// create-file race is the tie-breaker), so generation still creates the file
// exactly once per install lifetime; every later read/write goes to kv.
const ID_NS = "rollout";
const ID_KEY = "install-id";
let kvInstallId: string | null = null;
let kvIdHydrated = false;
let kvIdWarned = false;

function kvIdWarnOnce(tag: string, err: unknown): void {
    if (kvIdWarned) return;
    kvIdWarned = true;
    loggerLog("warn", `[rollout] ${tag} failed — install id stays file-based for this process: ${err instanceof Error ? err.message : String(err)}`);
}

/** Once per process (wired at cli start): adopt the unified-storage id when
 *  present, otherwise import the legacy file into kv one time. Never throws.
 */
export async function hydrateRolloutIdentity(): Promise<void> {
    const store = kvStore();
    if (kvIdHydrated || !store) return;
    try {
        const doc = await store.getKvAsync(ID_NS, ID_KEY);
        const v = doc && typeof doc === "object" ? ((doc as { id?: unknown })["id"] as unknown) : undefined;
        if (typeof v === "string" && /^[0-9a-f-]{8,}$/i.test(v)) {
            kvInstallId = v;
            kvIdHydrated = true;
            return;
        }
        // no usable row: import the legacy file (one-time migration).
        const file = rolloutIdFile();
        const fileCached = idCache.get(file) ?? readIdFile(file);
        if (fileCached !== undefined) {
            await store.setKvAsync(ID_NS, ID_KEY, { id: fileCached });
            kvInstallId = fileCached;
            idCache.set(file, fileCached);
            loggerLog("info", `[rollout] imported the install id from the legacy JSON file into unified storage (kv_store namespace "${ID_NS}")`);
        }
        kvIdHydrated = true;
    } catch (err) {
        kvIdWarnOnce("hydrate", err);
    }
}

function rolloutIdFile(): string {
    return path.join(stateDir(), "rollout-id.json");
}

function readIdFile(file: string): string | undefined {
    try {
        const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as { id?: unknown };
        return typeof parsed.id === "string" && /^[0-9a-f-]{8,}$/i.test(parsed.id) ? parsed.id : undefined;
    } catch {
        return undefined;
    }
}

/** The stable rollout identity for this machine: config `rollout.installId`
 *  when pinned (support/testing), else the persisted state-dir UUID. On an
 *  unwritable state dir the fallback derives from the home+host — stable
 *  across restarts even when nothing can be persisted. */
export function rolloutInstallId(): string {
    const pinned = loadConfigFile().rollout?.installId;
    if (typeof pinned === "string" && pinned.trim().length > 0) return pinned.trim();
    const file = rolloutIdFile();
    const cached = idCache.get(file);
    if (cached !== undefined) return cached;
    if (kvInstallId !== null) {
        idCache.set(file, kvInstallId);
        return kvInstallId;
    }
    const existing = readIdFile(file);
    if (existing !== undefined) {
        idCache.set(file, existing);
        return existing;
    }
    const generated = randomUUID();
    try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        // "wx": concurrent processes race to create exactly one file; losers
        // keep the winner's id, so the identity stays single-valued. A file
        // that EXISTS but does not parse (hand-mangled) is healed in place with
        // the fresh id — next boot is stable again on whichever write won.
        try {
            fs.writeFileSync(file, JSON.stringify({ id: generated }, null, 2) + "\n", { flag: "wx" });
        } catch (e) {
            if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
            if (readIdFile(file) === undefined) {
                loggerLog("warn", `[rollout] install id file ${file} is unreadable — regenerating`);
                fs.writeFileSync(file, JSON.stringify({ id: generated }, null, 2) + "\n");
            }
        }
    } catch (e) {
        loggerLog("warn", `[rollout] cannot persist install id (${String(e)}) — falling back to a derived id`);
        // os lookups can throw on exotic hosts (uid with no passwd entry,
        // ENOSYS hostname) — the fallback itself must never take boot down.
        let hostname = "";
        let username = "";
        try { hostname = os.hostname(); } catch { /* degraded: "" */ }
        try { username = os.userInfo().username; } catch { /* degraded: "" */ }
        const derived = derivedInstallId(process.env.HOME ?? process.env.USERPROFILE ?? "", hostname, username);
        idCache.set(file, derived);
        return derived;
    }
    const settled = readIdFile(file) ?? generated;
    // #5753: once the identity is settled, it lives in the unified store; the
    // file remains only as the cross-process bootstrap artifact written above.
    // (kvStore(): suites may install partial stubs — never call methods that
    // are absent on them.)
    const kvs = kvStore();
    if (kvs && kvInstallId === null) {
        void kvs
            .setKvAsync(ID_NS, ID_KEY, { id: settled })
            .then(() => { if (kvInstallId === null) kvInstallId = settled; })
            .catch((err) => kvIdWarnOnce("persist", err));
    }
    idCache.set(file, settled);
    return settled;
}

/** Deterministic fallback id for hosts where the state dir cannot be written.
 * Cross-platform on purpose: os.hostname() (NOT process.env.HOSTNAME, which
 * is a bash-ism and is absent on Windows — every such Windows box used to
 * collide on one shared derived id and move through cohorts in lockstep),
 * the OS home (USERPROFILE on Windows), and the local user name. Same inputs
 * → same id across restarts, so the cohort stays sticky even on this path. */
export function derivedInstallId(home: string, hostname: string, username: string): string {
    return "derived-" + createHash("sha256").update(`${username}\n${hostname}\n${home}`).digest("hex").slice(0, 32);
}

/** Test seam: drop the unified-identity caches. */
export function _resetRolloutIdentityForTest(): void {
    kvInstallId = null;
    kvIdHydrated = false;
    kvIdWarned = false;
    // a simulated restart re-resolves every carrier — the file-keyed identity
    // cache must not leak a wiped volume's id into the "fresh" process.
    idCache.clear();
}

/** One feature's effective gate, against the real install id. Call sites use
 *  this exactly where the feature's default would otherwise be a plain
 *  boolean. Resolves per call: env/config hot-edits flip without a restart. */
export function featureEnabled(feature: string): boolean {
    return resolveRollout(feature, { id: rolloutInstallId() }).enabled;
}

// #2607-style warn-once for rollout config that silently does nothing:
// unknown features with no resolvable force, non-object entries the resolver
// must ignore, and wrong-typed enabled/percent that fail strict equality /
// percentBp and fall back to the bucket without a word ("enabled": "true").
// Every one of these used to no-op silently — the user believed the force
// had taken hold while the bucket still decided (#3062 review).
let warnedInertSignature: string | null = null;
export function warnRolloutConfigProblems(): void {
    const file = loadConfigFile().rollout;
    const features = file?.features;
    if (!features || typeof features !== "object" || Array.isArray(features)) return;
    const problems: string[] = [];
    for (const [name, raw] of Object.entries(features).sort(([a], [b]) => a.localeCompare(b))) {
        // Shorthands accepted by overrideFor are real config — except a
        // number outside 0–100, which percentBp rejects: the value would be
        // dropped with zero feedback (silent OFF, or silent fall-back to the
        // baked-in plan), so name it like every other ignored entry.
        if (raw === true || raw === false) continue;
        if (typeof raw === "number") {
            if (percentBp(raw) !== undefined) continue;
            problems.push(`${name} (ignored: must be a number 0–100, got ${JSON.stringify(raw)})`);
            continue;
        }
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
            problems.push(`${name} (ignored: not an override object — use {enabled: true}, {percent: 20}, true, false, or a bare number)`);
            continue;
        }
        if (ROLLOUT_FEATURES[name] === undefined && raw.enabled === undefined && percentBp(raw.percent) === undefined) {
            problems.push(`${name} (no effect: feature not under rollout in this version — typo? not yet shipped here?)`);
            continue;
        }
        if (raw.enabled !== undefined && typeof raw.enabled !== "boolean") {
            problems.push(`${name}.enabled (ignored: must be a boolean, got ${typeof raw.enabled} — quotes around true/false?)`);
        }
        if (raw.percent !== undefined && percentBp(raw.percent) === undefined) {
            problems.push(`${name}.percent (ignored: must be a number 0–100, got ${JSON.stringify(raw.percent)})`);
        }
        // egressPlane has a single side-effect-free gate (egressPlaneGateOn)
        // that ignores install-id bucketing (KDD #25: featureEnabled's
        // bootstrap races inside UnifiedStore.open) — a percent-only
        // override for it does nothing at all; name it like every other
        // inert entry instead of letting it silently no-op.
        if (name === "egressPlane" && raw.percent !== undefined && raw.enabled !== true) {
            problems.push(`${name}.percent (no effect: the egress plane's single gate ignores bucketing — use enabled: true or BILI_ROLLOUT_EGRESS_PLANE=1)`);
        }
    }
    if (problems.length === 0) return;
    const signature = problems.join("\u0000");
    if (warnedInertSignature === signature) return;
    warnedInertSignature = signature;
    loggerLog("warn", `[rollout] config problems — these entries do nothing until fixed: ${problems.join("; ")}`);
}
