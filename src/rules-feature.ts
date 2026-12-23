import {
    addRule,
    clearRules,
    formatRulesList,
    listRules,
    removeRule,
    resolveRuleLimits,
    type Config,
} from "acp-kernel";
import { log as loggerLog } from "./logger.js";
import type { Session } from "./session.js";
import { toolFail, toolOk, type ProxyToolResult } from "./proxy-tool-result.js";

const EFFECTIVE_RULES_KEY = "effectiveRules";

// #1399: opt-in — the owner decision "the model has full rights over session
// rules" covers the CAPABILITY (record/list/delete/clear, and the model may
// call it unprompted) within sessions where the feature is enabled; it does
// not inject the tool for everyone. Off unless `compress.rules: true`
// (deepest-wins). An explicit `enabled: false` stays a loud off.
export function rulesEnabled(config: Config): boolean {
    return config.rules?.enabled === true;
}

// Two config sources exist (same split as absorb): wire paths carry the
// per-request resolved Config, while the plugin tool API resolves sessions
// without a request context and falls back to the base kernel Config —
// prepare* therefore stores the last resolved rules block per session for
// that path to read.
export function effectiveRulesConfig(session: Session | undefined, fallback: Config): NonNullable<Config["rules"]> | undefined {
    const meta = session?.metadata[EFFECTIVE_RULES_KEY];
    if (meta && typeof meta === "object" && typeof (meta as Record<string, unknown>).enabled === "boolean") {
        return meta as NonNullable<Config["rules"]>;
    }
    return fallback.rules;
}

export function storeEffectiveRules(session: Session, config: Config): void {
    session.metadata[EFFECTIVE_RULES_KEY] = config.rules ?? null;
}

// Session-level enablement for paths without a per-request resolved Config
// (plugin tool API): last resolved block wins, base config otherwise — same
// opt-in semantics as rulesEnabled.
export function effectiveRulesEnabled(session: Session | undefined, fallback: Config): boolean {
    // #9151: egress-on retires the rules field — force off at source so the
    // plugin tool API and streaming-loop dispatch cannot populate state.rules
    // (same cache-break rationale as effectiveAbsorbConfig).
    if (session?.metadata["egressAuthority"] === true) return false;
    return effectiveRulesConfig(session, fallback)?.enabled === true;
}

export type RuleExecCtx = {
    config: Config;
    session: Session;
    log?: (msg: string) => void;
};

// Execute one acp_rule call against the session (streaming loop and plugin
// tool API share this). One operation per call: a `rule` argument records a
// short principle-level reminder; `delete: "ruleN"` removes one rule by id;
// `clear: true` removes all; omitting everything lists the recorded rules for
// human review. Validation failures are normal outcomes returned verbatim (no
// FAILED marker) — they tell the model how to fix the input, they are not
// proxy errors.
export function executeRule(args: Record<string, unknown>, ctx: RuleExecCtx): ProxyToolResult {
    const log = ctx.log ?? ((msg: string) => loggerLog("info", msg));
    const state = ctx.session.state;
    const rawDelete = args.delete;
    const delId = typeof rawDelete === "string" ? rawDelete.trim() : "";
    const wantsClear = args.clear === true;
    const raw = args.rule;
    const rule = typeof raw === "string" ? raw.trim() : "";
    const ops = [delId.length > 0, wantsClear, rule.length > 0].filter(Boolean).length;
    if (ops > 1) {
        return toolFail("Use one operation per call: record (rule), remove one (delete), remove all (clear: true), or list (no arguments).");
    }
    if (wantsClear) {
        const result = clearRules(state);
        log(`[acp-rule] cleared ${result.count} rule(s)`);
        return toolOk(result.count === 0 ? "No rules to clear." : `Cleared ${result.count} rule(s).`);
    }
    if (delId.length > 0) {
        const result = removeRule(state, delId);
        if (!result.ok) {
            log(`[acp-rule] ${result.error}`);
            return toolFail(result.error);
        }
        log(`[acp-rule] removed ${result.rule.id}: ${result.rule.text}`);
        return toolOk(`Removed ${result.rule.id}: ${result.rule.text}`);
    }
    if (rule.length === 0) {
        const rules = listRules(state);
        return toolOk(rules.length === 0 ? "No rules recorded." : formatRulesList(rules));
    }
    const result = addRule(state, rule, resolveRuleLimits(ctx.config));
    if (!result.ok) {
        log(`[acp-rule] ${result.error}`);
        return toolFail(result.error);
    }
    log(`[acp-rule] added ${result.rule.id}: ${result.rule.text}`);
    return toolOk(`Recorded ${result.rule.id}: ${result.rule.text}`);
}
