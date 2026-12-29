import type { CoreMessage } from "acp-kernel";
import { PROXY_TOOL_NAMES } from "./compress-tool.js";
import type { Session } from "./session.js";

/**
 * #2155 session self-heal: a stuck session must not spin forever.
 *
 * Two degradation shapes, both detected on the request path (per prepared
 * round, evaluated once per HTTP request — the prepare pipeline can re-run
 * for overflow refold, see runPreparedPipeline):
 *
 *  D2 — zombie plugin session. The client was plugin-bound
 *       (session.metadata.pluginAgent, sticky by design: #1426) but the
 *       plugin lane has since died (e.g. `bili plugin remove zcode` while a
 *       client window stays open — the client's MCP subprocess is gone, so
 *       requests keep arriving with the session header but WITHOUT the
 *       live plugin markers: no x-bili-plugin header and no bili tool
 *       declarations in the request's tools array). The proxy still nudges
 *       (~89% usage every 30-60s) but the model's compression tools are
 *       gone (plugin mode suppresses wire injection), so the model spins on
 *       dead mcp__bili__* tools and nothing ever shrinks.
 *       Remedy of first resort: DEGRADE the session to proxy mode — flip
 *       pluginMode off, the proxy re-injects the ACP tools wire-side and
 *       owns compression server-side again. The session keeps working
 *       instead of being silenced. When wire injection is globally off
 *       (compress.injectTool=false) the degrade is unavailable and the
 *       fallback remedy is nudge suppression.
 *
 *  D1 — nudge idle loop (any mode). The proxy keeps injecting the
 *       compression nudge but no reduction ever lands (no new block, no
 *       lastCompress change, no bili tool use in the re-sent history).
 *       After SELF_HEAL_WINDOW consecutive idle rounds the session is
 *       telling us the nudge will not be acted on — stop injecting it
 *       (per-session, incl. the emergency path; equivalent to
 *       compress.injectNudge=false for this session only). Any later
 *       reduction lifts the suppression automatically.
 *
 * Recovery is evidence-based: the degrade lifts only when the live plugin
 * lane comes back (header or declared tools), the suppression lifts only
 * when compression actually resumes (reduction or bili tool use). State is
 * carried in session.metadata.selfHeal = { detected, action, since } so it
 * survives proxy restarts with the session snapshot (#499) and is visible
 * on /__bili/sessions.
 */

/** Consecutive idle/zombie rounds before a remedy arms. Constant by design
 * (#2155: no new config knobs); recorded in docs/technical-notes.md. */
export const SELF_HEAL_WINDOW = 5;

/** #3004: wall-clock cap on the suppress-nudge remedy. Release is
 * evidence-based (a reduction or bili tool use lifts it), but when the agent
 * never compresses on its own that evidence never arrives and the latch was
 * permanent — while the ONLY channel left to prompt compression IS the
 * suppressed nudge (circular wait; field report: 4h12m latch at zero blocks,
 * context pinned 77% under the wall). After the cap the remedy clears and
 * re-evaluates from scratch: still-idle sessions re-arm after another
 * SELF_HEAL_WINDOW injected rounds, so noise stays bounded (at most one
 * window of nudges per cap period) and sessions that start compressing
 * recover on evidence exactly as before. Constant by design (#2155
 * precedent); does not apply to degrade-to-proxy (its recovery is
 * header-driven, not circular). */
export const SELF_HEAL_SUPPRESS_CAP_MS = 10 * 60 * 1000;

type SelfHealAction = "degrade-to-proxy" | "suppress-nudge";

type SelfHealStateView = { detected: string; action: string; since: number };

type SelfHealCounters = {
    /** last observed reduction fingerprint (nextBlockId:lastCompress.at) */
    lastReductionKey: string | undefined;
    zombieStreak: number;
    idleStreak: number;
};

const counters = new WeakMap<Session, SelfHealCounters>();

// #9413: the previous response ended with ZERO visible output (the
// degenerate-turn shape: the output budget burned on thinking, no prose, no
// tool calls — the plugin pipes stamp this when the degenerate warning
// fires). A zero-output round never got the chance to act on the injected
// nudge, so the next evaluation must not book it as an "ignored nudge"
// (idle credit) — the streak HOLDS (no credit, no reset). WeakMap:
// process-local, per session object, same lifetime discipline as counters.
const zeroOutputRounds = new WeakMap<Session, boolean>();

export function noteZeroOutputTurn(session: Session): void {
    zeroOutputRounds.set(session, true);
}

export function clearZeroOutputTurn(session: Session): void {
    zeroOutputRounds.delete(session);
}

export function selfHealOf(session: Session): SelfHealStateView | undefined {
    const raw = session.metadata["selfHeal"];
    if (raw === null || typeof raw !== "object") return undefined;
    const rec = raw as Record<string, unknown>;
    if (typeof rec["detected"] !== "string" || typeof rec["action"] !== "string" || typeof rec["since"] !== "number") return undefined;
    return { detected: rec["detected"], action: rec["action"], since: rec["since"] };
}

/** True when this session's nudge injection is suppressed (D1 remedy, or the
 * D2 fallback when the degrade is unavailable). Gates every willInjectNudge
 * site so both the regular and the emergency path go quiet together. */
export function nudgeSuppressed(session: Session): boolean {
    return selfHealOf(session)?.action === "suppress-nudge";
}

/** True when a zombie plugin session has been degraded back to proxy mode
 * (tools re-injected wire-side, the proxy owns compression again). */
export function pluginLaneDegraded(session: Session): boolean {
    return selfHealOf(session)?.action === "degrade-to-proxy";
}

/** Restore a degraded session to plugin mode the moment the plugin header
 * reappears (the client re-registered). Called BEFORE the pluginMode flip so
 * the very first header-bearing request is already served in plugin mode —
 * otherwise the degrade would lag one round (pluginMode is computed before
 * the round's evaluation hook runs). */
export function pluginLaneRestore(session: Session, headerPresent: boolean, log: LogFn): boolean {
    if (!headerPresent || selfHealOf(session)?.action !== "degrade-to-proxy") return false;
    clearSelfHeal(session);
    const st = counters.get(session);
    if (st) {
        st.zombieStreak = 0;
        st.idleStreak = 0;
    }
    log("info", `[${session.id}] [self-heal] plugin lane is back (plugin header) — session restored to plugin mode`);
    return true;
}

function clearSelfHeal(session: Session): void {
    // #9413: the clear lives in memory; the derived bili:state row catches
    // up at the next settlement — rewritten without the record when the
    // snapshot is non-empty, deleted when it empties (emitProxyState). A
    // process death between the clear and the next settle leaves the record
    // in the row for one generation; that is bounded: the restored `since`
    // is the original one, so the #3004 wall-clock cap clears it on the
    // first evaluation of the next generation.
    delete session.metadata["selfHeal"];
}

function armSelfHeal(session: Session, detected: "plugin-lane-gone" | "nudge-idle", action: SelfHealAction): void {
    session.metadata["selfHeal"] = { detected, action, since: Date.now() };
}

/** Fingerprint of "a reduction landed": a committed fold advances
 * nextBlockId (or the plugin-lane compress tool stamps lastCompress). Exported
 * so other nudge machinery (#3461 emergency backoff) watches the SAME evidence
 * instead of inventing a parallel signal. */
export function reductionKeyOf(session: Session): string {
    return `${session.state.nextBlockId}:${session.lastCompress?.at ?? 0}`;
}

/** A bili-owned tool name as it can appear on the wire: the proxy-injected
 * bare ACP names (compress/…, also used by pi/omp extensions) or the
 * MCP-prefixed form (mcp__bili__compress, zcode/claude-code lanes). */
function isBiliToolName(name: string): boolean {
    return name.startsWith("mcp__bili__") || PROXY_TOOL_NAMES.has(name);
}

const TOOL_WALK_MAX_DEPTH = 8;
// Codex serializes an MCP server on the Responses wire as a namespace entry
// named exactly `mcp__<server>` whose members carry BARE names (openai/codex:
// callable_namespace = format!("mcp__{server_name}")); the flat
// `mcp__bili__<tool>` spelling is the legacy/other-host form. Both declare the
// same MCP lane (#3522). Exact match only — `mcp__bilibili` must not count.
const MCP_BILI_NAMESPACE_NAME = "mcp__bili";

function declaresMcpBiliInList(entries: unknown, depth: number): boolean {
    if (!Array.isArray(entries) || depth > TOOL_WALK_MAX_DEPTH) return false;
    for (const entry of entries) {
        if (entry === null || typeof entry !== "object") continue;
        const rec = entry as Record<string, unknown>;
        const name = rec["name"];
        if (typeof name === "string" && (name.startsWith("mcp__bili__") || name === MCP_BILI_NAMESPACE_NAME)) return true;
        const fn = rec["function"];
        if (fn !== null && typeof fn === "object") {
            const name = (fn as Record<string, unknown>)["name"];
            if (typeof name === "string" && name.startsWith("mcp__bili__")) return true;
        }
        if (declaresMcpBiliInList(rec["functionDeclarations"], depth + 1)) return true;
        if (declaresMcpBiliInList(rec["tools"], depth + 1)) return true;
    }
    return false;
}

/** Strict MCP-lane evidence: the request itself declares the fixed bili MCP
 *  server — either as flat `mcp__bili__<tool>` names (legacy/other hosts) or
 *  as a Codex-style Responses namespace entry named exactly `mcp__bili`.
 *  Bare ACP names can also be wire-injected by the proxy, so they must not
 *  authorize a pending MCP registration (#3522). */
export function declaresMcpBiliToolsOnWire(parsed: unknown): boolean {
    if (parsed === null || typeof parsed !== "object") return false;
    return declaresMcpBiliInList((parsed as Record<string, unknown>)["tools"], 0);
}

export function countBiliToolUses(messages: CoreMessage[]): number {
    let n = 0;
    for (const m of messages) if (m.toolName !== undefined && isBiliToolName(m.toolName)) n += 1;
    return n;
}

type SelfHealRoundInputs = {
    /** x-bili-plugin header present on this request */
    pluginHeaderPresent: boolean;
    /** the request's own tools array declares bili tools (live MCP lane) */
    biliToolsDeclared: boolean;
    /** a nudge was injected into this round's payload, or the round carried
     * admitted over-limit pressure held only by the #3461 backoff ("gated") */
    nudgeActive: boolean;
    /** bili tool_use entries in the re-sent history (plugin-mode evidence the agent is still compressing) */
    biliToolUses: number;
    /** wire tool injection is available for the degrade remedy */
    degradeAvailable: boolean;
};

type LogFn = (level: "info" | "warn", message: string) => void;

/** Evaluate one prepared round. Pure w.r.t. inputs; mutates only the WeakMap
 * counters and (on transitions) session.metadata.selfHeal. Called once per
 * HTTP request after prepare, on EVERY main round — the kernel emits a
 * NudgeDecision whether it injects or not (#4578); bypass lanes leave nudge
 * undefined and never reach it. */
export function evaluateSelfHealRound(session: Session, inputs: SelfHealRoundInputs, log: LogFn): void {
    const st = counters.get(session) ?? { lastReductionKey: undefined, zombieStreak: 0, idleStreak: 0 };
    counters.set(session, st);
    const key = reductionKeyOf(session);
    const reduction = st.lastReductionKey !== undefined && key !== st.lastReductionKey;
    st.lastReductionKey = key;

    const active = selfHealOf(session);
    // #3004: time cap BEFORE evidence recovery — a suppression older than the
    // cap clears unconditionally so the nudge channel gets a fresh chance even
    // when no compression evidence ever arrives (the circular-wait case).
    if (active !== undefined && active.action === "suppress-nudge" && Date.now() - active.since >= SELF_HEAL_SUPPRESS_CAP_MS) {
        clearSelfHeal(session);
        st.zombieStreak = 0;
        st.idleStreak = 0;
        log("info", `[${session.id}] [self-heal] nudge suppression expired after ${Math.round((Date.now() - active.since) / 60_000)} min without compression evidence — re-enabling the nudge channel (re-arms after ${SELF_HEAL_WINDOW} more idle rounds if still ignored) (#3004)`);
    }
    // Recovery: evidence first, detection second — a recovered session can
    // re-arm later if it goes idle again (streaks restart from this round).
    if (active !== undefined && selfHealOf(session) !== undefined) {
        if (active.action === "degrade-to-proxy" && inputs.pluginHeaderPresent) {
            // NOTE: biliToolsDeclared is deliberately NOT a recovery signal
            // here — after degrading, OUR OWN wire injection puts the ACP tools
            // on every request, so "tools on the wire" would clear the degrade
            // on the first degraded round and the session would oscillate
            // (degrade -> clear -> zombie streak -> degrade). Only the plugin
            // header (the client actually re-registered) restores plugin mode.
            clearSelfHeal(session);
            st.zombieStreak = 0;
            st.idleStreak = 0;
            log("info", `[${session.id}] [self-heal] plugin lane is back (live marker on request) — session restored to plugin mode`);
        } else if (active.action === "suppress-nudge" && (reduction || inputs.biliToolUses > 0)) {
            clearSelfHeal(session);
            st.zombieStreak = 0;
            st.idleStreak = 0;
            log("info", `[${session.id}] [self-heal] compression resumed — nudge suppression lifted`);
        }
    }

    const pluginBound = typeof session.metadata["pluginAgent"] === "string";
    // #4578: the IDLE streak counts IGNORED nudges, so its reset is NOT
    // gated on the nudge — this hook runs on every main round (the kernel
    // emits a NudgeDecision whether it injects or not), and a fold lands
    // BETWEEN injections, first observed by an ordinary round. Old code
    // consumed that reduction without resetting, so every 5th INJECTED
    // nudge armed suppression regardless of intervening compressions.
    // Evidence resets whenever seen; only nudge-carrying rounds earn idle
    // credit (an idle session must not accrue it). Zombie credit stays
    // nudge-gated: a dead lane surviving on preflight refolds must still
    // degrade.
    const zombieSignal = pluginBound && !inputs.pluginHeaderPresent && !inputs.biliToolsDeclared;
    if (reduction || inputs.biliToolUses > 0) {
        st.idleStreak = 0;
        if (inputs.nudgeActive) st.zombieStreak = 0;
    } else if (inputs.nudgeActive) {
        // #9413: a zero-output previous response means the model never got
        // the chance to act on the nudge channel — "ignored" credit
        // requires a chance to act. The streak holds (no credit, no reset):
        // one consumed mark per stamp, the next zero-output round re-stamps.
        // Zombie credit is marker-based (lane liveness), which output
        // quality cannot inform — it stays nudge-gated as before.
        // A stamp set while the nudge was gated off survives to the next
        // nudge-active round (this branch is the only consumption site):
        // the residual delays the arm by exactly one round and never
        // fabricates one (pinned by tests/issue9413-state-persist.test.ts E6).
        const zeroOutput = zeroOutputRounds.get(session) === true;
        if (zeroOutput) zeroOutputRounds.delete(session);
        if (!zeroOutput) st.idleStreak += 1;
        st.zombieStreak = zombieSignal ? st.zombieStreak + 1 : 0;
    }

    if (selfHealOf(session) !== undefined) return;
    if (pluginBound && st.zombieStreak >= SELF_HEAL_WINDOW) {
        if (inputs.degradeAvailable) {
            armSelfHeal(session, "plugin-lane-gone", "degrade-to-proxy");
            log("warn", `[${session.id}] [self-heal] plugin lane gone for ${st.zombieStreak} nudged rounds (no x-bili-plugin header, no bili tools declared) — session degraded to proxy mode: ACP tools re-injected wire-side, nudge kept`);
        } else {
            armSelfHeal(session, "plugin-lane-gone", "suppress-nudge");
            log("warn", `[${session.id}] [self-heal] plugin lane gone for ${st.zombieStreak} nudged rounds — wire injection unavailable (compress.injectTool=false), nudge suppressed for this session`);
        }
        st.zombieStreak = 0;
        st.idleStreak = 0;
        return;
    }
    if (st.idleStreak >= SELF_HEAL_WINDOW) {
        armSelfHeal(session, "nudge-idle", "suppress-nudge");
        log("warn", `[${session.id}] [self-heal] nudge idle for ${st.idleStreak} rounds (injected but nothing ever compressed) — nudge suppressed for this session until compression resumes`);
        st.idleStreak = 0;
        st.zombieStreak = 0;
    }
}

/** #5527: every location on the wire where a host may declare tools —
 *  ① the top-level `tools` array (all four protocols), AND
 *  ② on the Responses wire, the nested `tools` arrays of
 *     `input[].type === "additional_tools"` preamble items. Codex-shaped
 *     hosts (the DSH pi-ai codex path, #5527) declare the model-visible
 *     tools there and send NO top-level `tools`; top-level-only observation
 *     read that as "no tools at all" (`surface=off(no-tools)` on a lane
 *     whose model can in fact call compress). Same family as the
 *     #3600/#3884 omnibus-name misses: the declaration exists, the observer
 *     just wasn't looking where it lives. Single source of truth for both
 *     consumers (#3417 discipline: biliToolsDeclaredOnWire +
 *     observeDeclaredTools). */
export function declaredToolEntries(parsed: unknown, protocol: string): Array<Record<string, unknown>> {
    if (parsed === null || typeof parsed !== "object") return [];
    const body = parsed as Record<string, unknown>;
    const out: Array<Record<string, unknown>> = [];
    const pushList = (tools: unknown): void => {
        if (!Array.isArray(tools)) return;
        for (const t of tools) if (t !== null && typeof t === "object") out.push(t as Record<string, unknown>);
    };
    pushList(body["tools"]);
    if (protocol === "responses") {
        const input = body["input"];
        if (Array.isArray(input)) {
            for (const item of input) {
                if (item !== null && typeof item === "object" && (item as Record<string, unknown>)["type"] === "additional_tools") {
                    pushList((item as Record<string, unknown>)["tools"]);
                }
            }
        }
    }
    return out;
}

/** Live-lane evidence on the request's own tool declarations. In plugin mode
 * the CLIENT declares the bili tools (MCP-registered: mcp__bili__* for
 * zcode/claude-code lanes, bare ACP names for pi/omp extensions) — a healthy
 * bound session re-declares them on every main request, while a zombie (the
 * MCP subprocess removed mid-session) stops declaring them. Tolerant by
 * design: unknown shapes answer false and the header signal still carries
 * the healthy-plugin case. Declarations are read from EVERY wire location
 * (#5527: declaredToolEntries), not only the top-level `tools` array. */
export function biliToolsDeclaredOnWire(parsed: unknown, protocol: string, named?: string, deferredPreambleItems?: readonly unknown[]): boolean {
    // #3417: with `named`, reachability is judged for the SPECIFIC tool the
    // caller is about to advertise (e.g. the nudge names "compress") — a lane
    // that only exposes acp_status must not arm the compress surface
    // (#3403 review follow-up). Without it, any bili tool counts (legacy use).
    const wanted = (name: string): boolean => named === undefined ? isBiliToolName(name) : name === named;
    const entries = declaredToolEntries(parsed, protocol);
    // #5527 × #9633: on the egress plane `parsed` is the probe synth whose
    // conversation array is null-marked, so the Responses preamble items are
    // not in it — the probe lifts them out and the caller passes them here.
    // Same bridge as observeDeclaredTools (lane-decisions), same reason: the
    // self-heal zombie signal must not read a lane as unbound just because a
    // codex-shaped host declares its tools in the preamble.
    if (deferredPreambleItems !== undefined && deferredPreambleItems.length > 0) {
        entries.push(...declaredToolEntries({ input: deferredPreambleItems }, protocol));
    }
    for (const rec of entries) {
        // anthropic / responses: flat { name }.
        const flat = typeof rec["name"] === "string" ? (rec["name"] as string) : undefined;
        if (flat !== undefined && wanted(flat)) return true;
        // openai chat: { function: { name } }.
        const fn = rec["function"];
        if (fn !== null && typeof fn === "object") {
            const inner = (fn as Record<string, unknown>)["name"];
            if (typeof inner === "string" && wanted(inner)) return true;
        }
        // google: { functionDeclarations: [{ name }] }.
        const decls = rec["functionDeclarations"];
        if (Array.isArray(decls)) {
            for (const d of decls) {
                if (d !== null && typeof d === "object") {
                    const n = (d as Record<string, unknown>)["name"];
                    if (typeof n === "string" && wanted(n)) return true;
                }
            }
        }
    }
    return false;
}
