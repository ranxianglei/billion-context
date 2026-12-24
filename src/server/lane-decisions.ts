/**
 * #3417 lane-decisions: the single source of truth for per-lane gating
 * decisions ("are the tools reachable? is the compress surface on? may the
 * nudge ride this turn?").
 *
 * History: the same gating expressions were copied into all four wire
 * adapters and drifted (#3293 prompt/tool gate drift, #3401 lane-name
 * reachability misjudged 4x). This module is the extraction point:
 *
 *   ① HostProfile — per-agent DECLARED defaults (the registry is the only
 *      place a lane name is compared; identity lives here, properties flow out)
 *   ② WireObservation — per-request OBSERVED facts (which bili tools the
 *      request actually declares, per wire shape). Environment-varying
 *      properties are OBSERVED, not name-derived: the same dsh agent name has
 *      profiles where the agent sees bili's tools and profiles where it
 *      cannot (#3401) — so the observation layer may override the profile
 *      default.
 *   ③ LaneDecisions — the one resolver: consumers (the four prepares, the
 *      loop, plugin paths) read the frozen decision object and never
 *      re-derive a gate from `pluginAgent === "..."` themselves.
 *
 * Kernel purity: host-side only, imports nothing from kernel internals.
 */

import { biliToolsDeclaredOnWire, declaredToolEntries, nudgeSuppressed } from "../session-self-heal.js";
import { extractBillingAttributionBlock } from "../preflight.js";
import { ANONYMOUS, hostProfileFor, type HostProfile } from "../host-profiles.js";
import { CODE_MODE_OMNIBUS_TOOL_NAMES, mcpBiliToolName } from "../compress-tool.js";
// #9174 layer-2 (nudge decision): the four wire adapters each hand-copied the
// ~40-line nudge decision block (decideTier1Arm → nudgeEligible → nudgeEmergency
// → modelWantsIt → nudgeOn → return) and it is the same drift class as
// #3293/#3401 that built this module — so the block lives here, once. The only
// genuine per-lane differences (responses compaction trigger + codex health
// window) are explicit inputs on computeNudgeDecision, mirroring NudgeGateInputs.
import { type DecideConfig, ladderMode } from "../nudge-decide.js";
import { breakerRescueGrant, compressBreakerArmed } from "../stream.js";
import { autoFoldEngaged, autoFoldFloor, growthFoldingArmed } from "../external-summary-surface.js";
import { emergencyNudgeArmed, emergencyNudgeForConfig } from "./budget.js";
import type { Config, NudgeDecision } from "acp-kernel";
import type { Session } from "../session.js";

type LaneProtocol = "anthropic" | "openai" | "google" | "responses";

// ① HostProfile registry lives in ../host-profiles.ts — an import-free leaf
// so host-side agent bundles can read declared defaults without dragging
// this module's server dependencies (preflight → kernel) across the proxy
// boundary (#3482 review). Re-exported for consumers already on this path.
export { hostProfileFor } from "../host-profiles.js";
export type { HostProfile } from "../host-profiles.js";

// ② WireObservation — facts read off THIS request body.
interface WireObservation {
    /** The specific bili tools the request declares (named-tool precision —
     * the nudge advertises `compress`, so THAT name decides reachability,
     * #3403 review follow-up). */
    readonly declaredTools: ReadonlySet<string>;
    /** #3482: does this request's system carry a billing-attribution block
     * (#2189 shape — `x-anthropic-billing-header:` text block)? Observation,
     * not name-derivation: any lane's request that actually carries one
     * keeps it honored (the same evidence-over-defaults override as
     * toolsReachable, #3401). */
    readonly billingBlockObserved: boolean;
}

function observeDeclaredTools(parsed: unknown, protocol: LaneProtocol): ReadonlySet<string> {
    const out = new Set<string>();
    // #5527: every wire declaration location (top-level tools + Responses
    // input[].additional_tools), not only the top-level array.
    for (const t of declaredToolEntries(parsed, protocol)) {
        if (t === null || typeof t !== "object") continue;
        const rec = t as Record<string, unknown>;
        if (typeof rec["name"] === "string" && biliToolsDeclaredOnWire({ tools: [t] }, protocol, rec["name"])) out.add(rec["name"]);
        const fn = rec["function"];
        if (fn !== null && typeof fn === "object" && typeof (fn as Record<string, unknown>)["name"] === "string") {
            const n = (fn as Record<string, unknown>)["name"] as string;
            if (biliToolsDeclaredOnWire({ tools: [t] }, protocol, n)) out.add(n);
        }
        const decls = rec["functionDeclarations"];
        if (Array.isArray(decls)) {
            for (const d of decls) {
                if (d !== null && typeof d === "object" && typeof (d as Record<string, unknown>)["name"] === "string") {
                    const n = (d as Record<string, unknown>)["name"] as string;
                    if (biliToolsDeclaredOnWire({ tools: [t] }, protocol, n)) out.add(n);
                }
            }
        }
    }
    return out;
}

// ②b Deferred-tools observation (#6958). Claude Code defers its MCP tools:
// `mcp__bili__compress` never appears in tools[] until the client's ToolSearch
// loads it; instead the request messages carry an announcement block
// ("…deferred tools are now available via ToolSearch … mcp__bili__compress …").
// Reading ONLY tools[] made the tool invisible to the dialect/reachability
// decisions, so the nudge advertised the bare `compress` — which CC rejects
// with "No such tool available" (14 field workers hard-failed, 13 never
// folded, sessions pinned at 133–244K tokens, #6958). The extractor scans
// message text for the announcement and returns the bili tool FULL names it
// lists. Observation only — no naming is derived here.
const DEFERRED_TOOLS_MARKER = "deferred tools are now available via ToolSearch";

function messageTextOf(m: unknown): string | undefined {
    if (m === null || typeof m !== "object") return undefined;
    const rec = m as { content?: unknown; text?: unknown };
    if (typeof rec.content === "string") return rec.content;
    if (Array.isArray(rec.content)) {
        return rec.content
            .map((p) => (p !== null && typeof p === "object" ? (p as { text?: unknown }).text : p))
            .filter((t): t is string => typeof t === "string")
            .join(" ");
    }
    return typeof rec.text === "string" ? rec.text : undefined;
}

export function extractDeferredBiliToolNames(parsed: unknown): ReadonlySet<string> {
    const out = new Set<string>();
    const messages = parsed !== null && typeof parsed === "object" ? (parsed as { messages?: unknown }).messages : undefined;
    if (!Array.isArray(messages)) return out;
    for (const m of messages) {
        const t = messageTextOf(m);
        if (typeof t !== "string" || !t.includes(DEFERRED_TOOLS_MARKER)) continue;
        // The announcement block runs from the marker to the first blank line
        // (CC 2.1.x shape: one tool full name per line).
        const block = t.slice(t.indexOf(DEFERRED_TOOLS_MARKER)).split("\n\n")[0];
        for (const line of block.split("\n")) {
            const c = line.trim();
            if (/^mcp__bili__/.test(c) && c.length < 128) out.add(c);
        }
    }
    return out;
}

// ①b WireClientProfile — proxy-lane clients carry no pluginAgent header;
// their identity is OBSERVED from wire signals. Registry discipline as ①:
// the wire-client header-name literals live ONLY here (the old
// variable-mediated comparisons in session-id.ts were un-greppable by
// design — #3482 Step 2 site 4 pins them here). Shared detection
// primitives (isCodexClient, the codex UA definition) stay where they are
// — they feed many decisions and are exempt by the #3417 guard's design
// note; the DECISION table moves here.
interface WireClientSignals {
    /** Header NAMES whose value is a non-empty trimmed string. */
    readonly headerNames: ReadonlySet<string>;
    /** The conversation-header source that won precedence (name only). */
    readonly conversationSourceName: string | undefined;
    /** The shared codex UA/header detection (isCodexClient). */
    readonly codexUserAgent: boolean;
    /** #5456: host-level opt-out for the instructions-fingerprint split
     *  (config `personaSplit:false` / env BILI_PERSONA_SPLIT=0). The
     *  fingerprint exists to keep DISJOINT subagent blobs off the main
     *  lane; on a plain-proxy lane whose system prompt legitimately
     *  changes every turn it forks the MAIN conversation instead. */
    readonly personaSplitOff?: boolean;
}

interface WireClientEntry {
    readonly profile: HostProfile;
    readonly matches: (s: WireClientSignals) => boolean;
}

const WIRE_CLIENTS: readonly WireClientEntry[] = [
    {
        // codex (#150): task-level session ids are REUSED across tasks —
        // different task instructions under one id must not merge. Modern
        // codex isolates subagent threads via the turn-metadata header
        // (keyed verbatim there); the fingerprint still matters for root
        // threads and older builds (same evidence as isCodexClient, #645).
        // #3686: this registry observes HEADERLESS proxy-lane clients; a request
        // carrying an explicit x-bili-plugin marker has declared its identity
        // (resolved from the plugin agent above), so a codex-shaped UA on that
        // traffic is relay compatibility, not codex.
        profile: { ...ANONYMOUS, identity: "codex", instructionsFingerprintKeyed: true },
        matches: (s) => !s.headerNames.has("x-bili-plugin") && (s.headerNames.has("x-codex-turn-metadata") || s.codexUserAgent),
    },
    {
        // claude code (#970/#4352): subagents SHARE the main agent's session
        // id on every wire. The responses wire separates them via the
        // instructions fingerprint (instructionsFingerprintKeyed); the
        // anthropic wire via the order resolver (personaOrderKeyed) when the
        // two-signal header gate (claudeSubagentAgentId) misses.
        profile: { ...ANONYMOUS, identity: "claude-responses", instructionsFingerprintKeyed: true, personaOrderKeyed: true },
        matches: (s) => s.conversationSourceName === "x-claude-code-session-id",
    },
];

/** Resolve the wire-client profile from observed signals (first match wins;
 * unknown clients resolve ANONYMOUS — instructions key VERBATIM for them,
 * #1106). */
export function resolveWireClientProfile(signals: WireClientSignals): HostProfile {
    for (const entry of WIRE_CLIENTS) {
        if (!entry.matches(signals)) continue;
        // #5456: the switch only disables the FINGERPRINT split; every other
        // profile field (identity, caching rules, tool surface) stays.
        if (signals.personaSplitOff && entry.profile.instructionsFingerprintKeyed) {
            return { ...entry.profile, instructionsFingerprintKeyed: false };
        }
        return entry.profile;
    }
    return ANONYMOUS;
}
// ③ LaneDecisions — the frozen decision object every gate reads.
export interface LaneDecisions {
    /** The resolved profile (identity + declared defaults). */
    readonly profile: HostProfile;
    /** Observed per-request facts. */
    readonly observed: WireObservation;
    /** Is the tool the nudge/standing prompt advertises (`compress`) actually
     * declared on this request's wire? Environment truth — overrides the
     * profile default when the tools ARE visible (#3401). */
    readonly toolsReachable: { readonly compress: boolean };
    /**
     * Should the model-side compress surface (standing system prompt + nudge)
     * be ON for this request? Plugin lanes whose agent cannot reach the
     * compress tool must not advertise it ("unknown tool" loops, #3177/#3401).
     * Suppression here also keeps the developer/system slot append-stable.
     *
     * Cache-sensitivity note (#3403 review): the flag is recomputed per
     * request from `parsed.tools`; it stays prefix-cache stable as long as the
     * host's tool table is per-session stable (a mid-session flip breaks the
     * cache prefix once — observed only on hosts that violate that premise).
     */
    readonly compressSurfaceOn: boolean;
    /** Legacy alias kept for the four prepares' migration: TRUE when the
     * surface must be OFF (the old `dshCompressSurfaceOff` variable). */
    readonly compressSurfaceOff: boolean;
    /** #4344: this plugin-mode request declares the compress tool ONLY in the
     * MCP dialect (`mcp__bili__compress`, no bare `compress`) — the standing
     * prompt must teach the model the name it can actually call (see
     * withMcpDialectNote). False in proxy mode (bili injects the bare tools
     * itself, so the bare name is always callable). */
    readonly mcpDialect: boolean;
    /** #3482 site 1: should this lane's summary side-calls carry the billing
     * attribution block extracted from the client system (#2189)? The dsh
     * profile declares it (subscription-OAuth lanes 429 without it); any
     * request observed carrying the block keeps it honored regardless of
     * profile — evidence over defaults, same shape as toolsReachable. */
    readonly billingBlockWanted: boolean;
}

interface LaneDecisionInput {
    readonly protocol: LaneProtocol;
    readonly pluginMode: boolean;
    readonly pluginAgent: string | undefined;
    readonly parsed: unknown;
    /** injectTool config (`shouldInject`) — the config-level master switch. */
    readonly shouldInject: boolean;
    /** TRUE when THIS request carries the plugin lane header (`x-bili-plugin`),
     * false when a sticky plugin-bound session serves a headerless round.
     * Undefined = caller could not observe (matrix tests, legacy callers) —
     * never triggers the zombie clause below. #2155/#4344 boundary: an idle
     * bridge sends the header but no ACP tools (surface may go silent); a
     * zombie round sends NO header at all because the plugin is gone (client
     * uninstalled/crashed) — those rounds must keep the nudge/self-heal
     * probe alive or degrade-to-proxy can never fire. */
    readonly pluginHeaderPresent?: boolean;
}
// ④ nudgeOn — the ONE nudge-injection gate (#3482 Step 2.5). The four
// prepares used to carry four hand-copied conjunctions that drifted (#3293:
// anthropic lost the injectTool conjunct entirely). The deliberate
// per-lane differences are EXPLICIT inputs, pinned by equivalence tests:
//   - `compactionTrigger` — responses only (#2155/#2432 family): a
//     compaction-trigger request never carries the nudge; the other three
//     wires have no trigger concept and pass `false`.
//   - `growthFoldingArmed` — callers arm it with the codex-intercept health
//     window (`modelContextLimit × CODEX_COMPACT_HEALTH_RATIO`) when that
//     mode is live on the responses lane; all other callers pass the
//     windowless variant.
//   - `compressSurfaceOn` — the lane-decisions surface (this is where the
//     old `shouldInject` conjunct lives for every lane; the standalone
//     copies in openai/google were redundant — compressSurfaceOn already
//     implies injectTool).
// Truth-table pinned across all four wires × lanes × tool shapes by
// tests/lane-decisions-matrix.test.ts: adding or dropping a conjunct must
// land WITH the matrix rows asserting BOTH directions (fires when it should,
// stays silent when it should not — #3617 negative-assertion discipline).
export interface NudgeGateInputs {
    /** opts.compress.injectNudge — the config-level master switch. */
    readonly injectNudge: boolean;
    /** !!turn.nudge — the kernel produced a nudge plan this turn. */
    readonly hasNudgePlan: boolean;
    /** laneDecisions.compressSurfaceOn. */
    readonly compressSurfaceOn: boolean;
    /** responses: hasCompactionTrigger(parsed.input); others: false. */
    readonly compactionTrigger: boolean;
    /** suppressionBypassedFor(...) — true when self-heal suppression is not
     * latched, or when decide-ladder fallback (#3004) or critical-overflow
     * emergencyOverride === 1 (>=95% context usage) punches through the latch. */
    readonly suppressionBypassed: boolean;
    /** compressBreakerArmed(session). */
    readonly breakerArmed: boolean;
    /** #8193/#8205: one-shot rescue permission — an armed breaker may still
     * inject ONE nudge when the nudge channel has something to say: a
     * kernel-driven decision (modelWantsIt via shouldInject — the
     * escalation-band / OVER-LIMIT max-pending picks) or a host emergency
     * arm, AND the one-shot permission is unspent (breakerRescueGrant).
     * Absent / false keeps the pre-#8193 behavior: never inject while armed. */
    readonly breakerRescue?: boolean;
    /** autoFoldEngaged(loopConfig, session). */
    readonly autoFoldEngaged: boolean;
    /** growthFoldingArmed(loopConfig, healthWindow?) — precomputed with the
     * lane's health window. */
    readonly growthFoldingArmed: boolean;
    /** turn.nudge.shouldInject || emergencyNudge(turn.nudge, …) — the model
     * actually wants compression (or is past the emergency bar). */
    readonly modelWantsIt: boolean;
}

/** Whether the self-heal suppression latch permits a nudge on this turn.
 *  Normal nudges and host-bar emergency arms stay suppressed once self-heal
 *  latches (#2155). Two bounded paths punch through:
 *  1. The decide-ladder fallback (#3004), self-limiting per failure window.
 *  2. The kernel's critical-overflow emergencyOverride === 1 (>=95% usage),
 *     so a suppressed session is never left silent all the way to overflow. */
export function suppressionBypassedFor(
    suppressed: boolean,
    decideFallbackOverride: boolean,
    emergencyOverride: number | undefined,
): boolean {
    return !suppressed || decideFallbackOverride || emergencyOverride === 1;
}

export function nudgeOn(i: NudgeGateInputs): boolean {
    // #8193: the armed breaker no longer blanket-suppresses EVERY nudge — it
    // seals the one-shot rescue (breakerRescue) instead. Pre-#4812 the gate
    // existed to stop an injection-driven compress loop, but that loop is now
    // hard-refused at the call level; blanket suppression was left sealing
    // the cross-tier emergency nudge (the only channel naming foldable mass)
    // — incident: 132 emergency arms suppressed at 70→100% usage while the
    // context bled to overflow. #8205: the grant covers kernel-driven
    // decisions (modelWantsIt via shouldInject) too, not only host emergency
    // arms — the incident's kernel-named T2 distill pick (escalation band /
    // OVER-LIMIT) was still sealed under the host-arm-only wiring.
    return i.injectNudge && i.hasNudgePlan && i.compressSurfaceOn && !i.compactionTrigger
        && i.suppressionBypassed && (!i.breakerArmed || i.breakerRescue === true)
        && !(i.autoFoldEngaged && i.growthFoldingArmed)
        && i.modelWantsIt;
}

/** #9174 layer-2: the ONE nudge decision computation, shared by all four wire
 * adapters. The block (decideTier1Arm → nudgeEligible → emergencyPressureHeld →
 * nudgeEmergency → modelWantsIt → willInjectNudge) was hand-copied into
 * prepare-openai/-anthropic/-google/-responses; the only genuine per-lane
 * differences are EXPLICIT inputs here, mirroring NudgeGateInputs:
 *   - `compactionTrigger` — responses only (#2155/#2432 family); others false.
 *   - `growthFoldingHealthTarget` — responses codex-intercept health window;
 *     others undefined (windowless growth folding).
 * The logging tail (recordNudgeObservation + diagNudge) runs inside the shared
 * runCorePipeline middle (it needs the session-scoped log / diagNudge plumbing);
 * this returns the decision values. `emergencyPressureHeld` is returned because adapters branch
 * on it right after the call (the #3461 self-heal-credit path).
 *
 * emergencyNudgeArmed ARMS its gate on first sight (metadata side effect), so
 * it runs exactly ONCE here — the ternary mirrors the adapters'
 * `shouldInject || emergencyNudgeArmed(...)` short-circuit (same call count,
 * same first-seen arm, #8193). */
interface NudgeDecisionArgs {
    /** turn.nudge — the kernel nudge plan for this turn (undefined = none). */
    readonly nudge: NudgeDecision | undefined;
    /** opts.compress.injectNudge — the config-level master switch. */
    readonly injectNudge: boolean;
    /** The frozen lane-decision object (resolveLaneDecisions output). */
    readonly laneDecisions: LaneDecisions;
    readonly session: Session;
    /** loopConfig — kernel Config (compress.minCompressRange, nudge.*). */
    readonly loopConfig: Config;
    /** Effective token count for the turn (emergency-bar measurement). */
    readonly tokenCount: number;
    /** nudgeHeldAfterReject — the self-heal backoff latch. */
    readonly nudgeHeldAfterReject: boolean;
    /** decide config (runNudgeDecision output) — undefined = no decide ladder. */
    readonly decide: DecideConfig | undefined;
    /** responses: hasCompactionTrigger(parsed.input); others: false (#2155). */
    readonly compactionTrigger?: boolean;
    /** responses codex-intercept: modelContextLimit × CODEX_COMPACT_HEALTH_RATIO
     * when that mode is live; others undefined (windowless growth folding). */
    readonly growthFoldingHealthTarget?: number | undefined;
}

interface NudgeDecisionResult {
    readonly decideTier1Arm: boolean;
    readonly decideFallbackOverride: boolean;
    readonly emergencyPressureHeld: boolean;
    readonly nudgeEmergency: boolean;
    readonly modelWantsIt: boolean;
    readonly willInjectNudge: boolean;
}

export function computeNudgeDecision(args: NudgeDecisionArgs): NudgeDecisionResult {
    const { nudge, injectNudge, laneDecisions, session, loopConfig, tokenCount, nudgeHeldAfterReject, decide } = args;
    const compactionTrigger = args.compactionTrigger === true;
    const growthFoldingHealthTarget = args.growthFoldingHealthTarget;
    const decideTier1Arm = decide !== undefined && !!nudge && nudge.tier === 1 && nudge.breakdown.emergencyOverride !== 1;
    // #3004: the decide ladder's fallback is the failure-recovery path — it must
    // reach the model even while self-heal suppression is latched (the ONE
    // exception that punches through, see nudgeOn's suppressionBypassed).
    const decideFallbackOverride = decideTier1Arm && ladderMode(session.metadata) === "fallback";
    const suppressionBypassed = suppressionBypassedFor(
        nudgeSuppressed(session),
        decideFallbackOverride,
        nudge?.breakdown.emergencyOverride,
    );
    const nudgeEligible = injectNudge && !!nudge && laneDecisions.compressSurfaceOn && !compactionTrigger && suppressionBypassed && !compressBreakerArmed(session) && !(autoFoldEngaged(loopConfig, session) && growthFoldingArmed(loopConfig, growthFoldingHealthTarget, autoFoldFloor(session)));
    // #3461: pressure admitted by every standing gate but held by the backoff is
    // still an active nudge round — self-heal credit (#2155/#3004) must not
    // starve because we chose not to re-inject this round.
    const emergencyPressureHeld = nudgeEligible && !!nudge && !nudge.shouldInject && emergencyNudgeForConfig(nudge, loopConfig);
    // #8193: hoist the emergency-bar check so the rescue permission and
    // modelWantsIt share ONE call — emergencyNudgeArmed arms its gate on first
    // sight, so it must not run twice in one turn. The ternary mirrors the old
    // `shouldInject || emergencyNudgeArmed(...)` short-circuit exactly.
    const nudgeEmergency = nudge === undefined || nudge.shouldInject
        ? false
        : emergencyNudgeArmed(session, nudge, loopConfig.compress.minCompressRange, tokenCount, loopConfig.nudge.growthFloor, loopConfig.nudge.maxContextLimitPct);
    // #8205: hoist so the rescue grant and the modelWantsIt conjunct share the
    // SAME value — the grant must cover kernel-driven decisions (shouldInject),
    // not only the host emergency arm (see breakerRescueGrant).
    const modelWantsIt = nudge !== undefined && (nudge.shouldInject || nudgeEmergency);
    const willInjectNudge = !nudgeHeldAfterReject && nudgeOn({
        injectNudge,
        hasNudgePlan: !!nudge,
        compressSurfaceOn: laneDecisions.compressSurfaceOn,
        compactionTrigger,
        suppressionBypassed,
        breakerArmed: compressBreakerArmed(session),
        breakerRescue: breakerRescueGrant(session, modelWantsIt),
        autoFoldEngaged: autoFoldEngaged(loopConfig, session),
        growthFoldingArmed: growthFoldingArmed(loopConfig, growthFoldingHealthTarget, autoFoldFloor(session)),
        modelWantsIt,
    });
    return { decideTier1Arm, decideFallbackOverride, emergencyPressureHeld, nudgeEmergency, modelWantsIt, willInjectNudge };
}

/** Lane-decision resolver — truth-table pinned across all four wires × lanes
 * × tool shapes by tests/lane-decisions-matrix.test.ts; a new tool shape or
 * profile default lands there as a positive+negative row pair (#3617). */
export function resolveLaneDecisions(input: LaneDecisionInput): LaneDecisions {
    const profile = hostProfileFor(input.pluginAgent);
    const declaredTools = observeDeclaredTools(input.parsed, input.protocol);
    // #6958: hosts may ANNOUNCE a bili tool as deferred (Claude Code's
    // ToolSearch block in the messages) instead of declaring it in tools[] —
    // "the host has this tool" means declared OR announced. Observed from
    // this request's parsed body (single site; no caller changes).
    const deferredBiliTools = extractDeferredBiliToolNames(input.parsed);
    // Reachability truth: in PROXY mode bili itself injects the tool
    // definitions into the outbound body, so the surface is structurally on.
    // In PLUGIN mode the host owns the tool table: reach when this request
    // declares `compress` (observed — some dsh profiles DO surface it, #3401)
    // or the host exposes bili tools to the model by design (profile default,
    // #3177). #4344: the declaration counts in EITHER dialect — MCP-bridged
    // hosts (zcode/claude-code) carry `mcp__bili__compress`, and a lane whose
    // bridge is healthy must not read as unreachable just because the name is
    // prefixed (session-self-heal's biliToolsDeclaredOnWire docs the same
    // dual dialect). PTC presets collapse EVERY tool into a single omnibus
    // (SDK bindings nested inside it), so top-level absence of `compress` is
    // not evidence of unreachability there — ANY known omnibus name reads as
    // reachable. Known shapes live in CODE_MODE_OMNIBUS_TOOL_NAMES (run_code
    // = dsh-tools built-in, DSH 0.1.x; code_run = dsh-codemode transport,
    // DSH 0.2.x): #3600's miss was released 0.1.198 suppressing the surface
    // on every dsh PTC session until the window hit 100%, and #3884's miss
    // was that same single-literal gate going stale when DSH 0.2.x renamed
    // the transport (12× ARMED-SUPPRESSED at 42% usage, pendingT1 10× over
    // threshold, fully silent).
    const compressReachable = !input.pluginMode
        || declaredTools.has("compress")
        || declaredTools.has(mcpBiliToolName("compress"))
        || deferredBiliTools.has(mcpBiliToolName("compress"))
        || [...CODE_MODE_OMNIBUS_TOOL_NAMES].some((n) => declaredTools.has(n))
        || !profile.toolsHostScopedByDefault
        // #2155: a sticky plugin-bound round with NO lane header is the zombie
        // shape (plugin gone from the client). The nudge channel doubles as
        // the self-heal probe — suppressing it here starves zombieStreak and
        // degrade-to-proxy never fires (#4372's zcode profile did exactly
        // that). Headerless rounds keep the surface ON so the probe runs;
        // once degraded, proxy tool injection replaces the lane anyway.
        // (#4344's silent-bridge case always sends the header — unaffected.)
        || (input.pluginMode && input.pluginHeaderPresent === false);
    const compressSurfaceOn = input.shouldInject && compressReachable;
    // #4344 dialect, extended by #6958 to the deferred announcement: the
    // standing prompt must teach `mcp__bili__compress` whenever the host's
    // callable name is the MCP one — declared in tools[] (zcode, #4344) OR
    // announced deferred (Claude Code, #6958), and never when the bare
    // `compress` is also declared (the bare name wins).
    const mcpDialect = input.pluginMode
        && (declaredTools.has(mcpBiliToolName("compress")) || deferredBiliTools.has(mcpBiliToolName("compress")))
        && !declaredTools.has("compress");
    const billingBlockObserved = extractBillingAttributionBlock(systemOf(input.parsed)) !== undefined;
    const billingBlockWanted = profile.wantsBillingBlock || billingBlockObserved;
    return Object.freeze({
        profile,
        observed: Object.freeze({ declaredTools, billingBlockObserved }),
        toolsReachable: Object.freeze({ compress: compressReachable }),
        compressSurfaceOn,
        compressSurfaceOff: !compressSurfaceOn,
        mcpDialect,
        billingBlockWanted,
    });
}

/** #3884 owner follow-up: make a reachability miss LOUD instead of silent.
 * When an armed nudge stays suppressed because the lane surface is OFF for
 * reachability (not the user's own injectTool=false choice), name what was
 * actually observed on the request's declared tool table (every wire
 * declaration location, #5527): the next host omnibus rename
 * then shows up in bili.log next to the ARMED-SUPPRESSED label as
 * `surface=off(top-level=[new_name])` instead of requiring user archaeology
 * (#3600 and #3884 were both diagnosed from user-reported log dumps). Returns
 * undefined when there is nothing to explain: surface on, or off by user
 * config. */
export function surfaceOffDetail(d: LaneDecisions, shouldInject: boolean): string | undefined {
    if (d.compressSurfaceOn || !shouldInject) return undefined;
    const declared = [...d.observed.declaredTools];
    return declared.length === 0 ? "surface=off(no-tools)" : `surface=off(top-level=[${declared.join(",")}])`;
}

function systemOf(parsed: unknown): string | Array<Record<string, unknown>> | undefined {
    if (parsed === null || typeof parsed !== "object") return undefined;
    const system = (parsed as Record<string, unknown>)["system"];
    if (typeof system === "string" || Array.isArray(system)) return system;
    return undefined;
}

/** #5418 gate — is the full-resend-watermark fastpath allowed to engage for
 * this request? The fastpath (src/server/fastpath.ts) lets plugin-lane turns
 * assert the re-sent prefix is unchanged via a server-measured count
 * watermark; any miss degrades byte-identically to the legacy full-parse
 * path. Title-gen sidecars are never stamped (fresh conversations),
 * incremental-turn requests already send deltas, and the breaker holds the
 * lane after repeated verified misses. Row-driven truth table:
 * tests/lane-decisions-matrix.test.ts (watermarkGateAllowed rows). */
export function watermarkGateAllowed(input: {
    featureOn: boolean;
    pluginMode: boolean;
    titleGen: boolean;
    incrementalTurn: boolean;
    breakerArmed: boolean;
}): boolean {
    return input.featureOn && input.pluginMode && !input.titleGen && !input.incrementalTurn && !input.breakerArmed;
}
