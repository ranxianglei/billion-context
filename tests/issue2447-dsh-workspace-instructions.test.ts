// #2447: dsh's workspace instructions (AGENTS.md) are DURABLE STATE carried
// as an ordinary user message — @deepseek-ai/dsh-agent-instructions merges the
// global (~/.dsh/AGENTS.md) and project instructions into ONE user-role
// \x3csystem-reminder\x3e baseline whose sections are labelled
// "Instructions from: <path>", and re-emits it only when baselineIdentity
// (projectRoot + discovery/budget config, NOT file contents) changes. The
// generic ACP fold treats every history message as consumable, so one
// compression killed hard constraints like "read X before any web access"
// permanently — same mechanism family as the #2419 skill catalog, second
// carrier missed by the #2428 whitelist. Fix: project the baseline label to
// its durable identity via the dsh-lane classifier in
// src/durable-message-guards.ts (dshWorkspaceInstructionsPath, #2736).
// This test pins BOTH ends: the dsh lane keeps the baseline across a real fold
// executed through /__bili/plugin/tool, and an unregistered lane still folds
// it away (allowlist discipline — KDD #9: never enable wholesale).
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { defaultConfig } from "acp-kernel";
import { startServer } from "../src/server.ts";
import type { ProxyOptions } from "../src/config.ts";
import { dshWorkspaceInstructionsPath, durableMessageToolPaths } from "../src/durable-message-guards.ts";
// #2989: rig hygiene resets the LIVE session-order registry (the persona-
// anchor ladder is off the production path on every lane since #3134 —
// v2 order resolution everywhere, google included).
import { _resetPluginStateForTest } from "../src/plugin.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { getSession, peekSession, effectiveConfig, _resetSessionsForTest } from "../src/session.ts";

process.env.NODE_ENV = "test";
process.env.BILI_PERSIST = "0";

const MODEL = "gpt-test";
const MAIN_SYSTEM = "You are DeepSeek Harness, the main coding agent.";
const RULE_MARKER = "$HOME/.agents/rules/web-access-rules/web-access-rules.md";
const INSTR_MSG = `\x3csystem-reminder\x3e\nThe following workspace instructions may be relevant to your work. Use them as guidance when applicable. More specific instructions take precedence over broader ones. They do not override system, developer, or direct user instructions.\n\nInstructions from: ~/.dsh/AGENTS.md\n\n## \u89c4\u5219\n$HOME/.agents/rules/\n\u251c\u2500\u2500 web-access-rules/\n\u2502   \u251c\u2500\u2500 ${RULE_MARKER}   # \u4efb\u4f55 web search/fetch \u524d\u5fc5\u8bfb\n\u251c\u2500\u2500 coding-rules.md           # \u901a\u7528\u7f16\u7801\u89c4\u8303\n\nInstructions from: AGENTS.md\n\n# project rules\nalways run lint before committing\n\x3c/system-reminder\x3e`;
const CHANGE_MSG = `\x3csystem-reminder\x3e\nUpdated instructions from: AGENTS.md\n\n# project rules v2\nalways run lint AND typecheck before committing\n\x3c/system-reminder\x3e`;

function filler(tag: string): string {
    return `${tag}-` + "z".repeat(900);
}

type Rig = { proxyPort: number; upstreamPort: number; proxy: http.Server; upstream: http.Server; bodies: string[] };

async function startRig(): Promise<Rig> {
    const bodies: string[] = [];
    const upstream = http.createServer((req, res) => {
        let b = "";
        req.on("data", (c: Buffer) => (b += c.toString("utf8")));
        req.on("end", () => {
            bodies.push(b);
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({
                id: "chatcmpl-1",
                object: "chat.completion",
                choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
                usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 },
            }));
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;

    _setStoreForTest(new SessionStore({ enabled: false }));
    setRegistryForTest({});
    _resetSessionsForTest();
    _resetPluginStateForTest();
    const proxy = await startServer({
        port: 0,
        host: "127.0.0.1",
        upstream: "http://127.0.0.1",
        routes: { [`http://127.0.0.1:${upstreamPort}`]: {} },
        modelContextLimit: 200_000,
        kernelConfig: defaultConfig(200_000, {
            preserveRecentMessages: 3,
            preserveRecentTokens: 0,
            compress: { minCompressRange: 500, maxSummaryLength: 20_000, minSummaryLength: 50 },
        }),
        compress: { injectTool: true, injectNudge: false },
        promptCache: { routing: "auto" },
        sessionHeader: "x-acp-session",
        log: false,
        debug: false,
        passthrough: false,
        autoUpdate: false,
        compat: { roles: {} },
        streamErrorShape: "protocol",
        passthroughSource: null,
        autoRestartOnUpdate: false,
        updateTag: "latest",
        advisoryCheck: false,
        releaseNotesCheck: false,
        mitm: { enabled: false, domains: [] },
    } as ProxyOptions);
    await once(proxy, "listening");
    return { proxyPort: (proxy.address() as { port: number }).port, upstreamPort, proxy, upstream, bodies };
}

async function closeRig(rig: Rig): Promise<void> {
    rig.proxy.close();
    rig.proxy.closeIdleConnections?.();
    await once(rig.proxy, "close");
    rig.upstream.close();
    rig.upstream.closeIdleConnections?.();
    await once(rig.upstream, "close");
}

/** Refs from NON-SYSTEM message content only: the injected system prompt
 *  carries literal ACP-tag EXAMPLES (e.g. \x3cacp …\x3em00001\x3c/acp\x3e)
 *  that a whole-body scan would mistake for live refs. */
function parseRefIds(body: string): string[] {
    let messages: Array<{ role?: string; content?: unknown }> = [];
    try {
        messages = (JSON.parse(body) as { messages?: Array<{ role?: string; content?: unknown }> }).messages ?? [];
    } catch {
        return [];
    }
    const text = messages
        .filter((m) => m.role !== "system")
        .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? "")))
        .join("\n");
    const ids: string[] = [];
    const re = /<(?:acp|dcp-message-id)[^>]*>\s*(m\d+)\s*<\/(?:acp|dcp-message-id)>/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) ids.push(m[1]!);
    return ids;
}

test("dshWorkspaceInstructionsPath: projects the baseline label to durable/agents-md on text messages only", () => {
    const msg = (contentType: string, text: unknown) => ({ id: "id-1", createdAt: 0, contentType, text }) as never;
    assert.equal(dshWorkspaceInstructionsPath(msg("text", INSTR_MSG)), "durable/agents-md", "the merged global+project baseline projects");
    assert.equal(dshWorkspaceInstructionsPath(msg("text", "plain prose about workspace setup")), undefined);
    assert.equal(dshWorkspaceInstructionsPath(msg("tool-call", "\x3csystem-reminder\x3e\nInstructions from: AGENTS.md\n\x3c/system-reminder\x3e")), undefined, "non-text content types never match");
    // Revisions are the SAME durable carrier, not consumable history: the
    // baseline is re-emitted only when baselineIdentity changes (projectRoot +
    // discovery/budget config, NOT file contents), so a mid-session edit rides
    // this message ALONE. Identity is per path so a revision cannot demote the
    // (multi-file) baseline under the default latest-per-identity policy.
    assert.equal(dshWorkspaceInstructionsPath(msg("text", CHANGE_MSG)), "durable/agents-md-update/AGENTS.md", "an Updated revision projects to its own per-path identity");
    assert.equal(
        dshWorkspaceInstructionsPath(msg("text", `\x3csystem-reminder\x3e\nAdditional instructions from: neighbor-help-frontend/AGENTS.md\n\nThese instructions apply to work under \x60neighbor-help-frontend\x60.\n\nmost-specific rules first\n\x3c/system-reminder\x3e`)),
        "durable/agents-md-update/neighbor-help-frontend/AGENTS.md",
        "an Additional revision (a file the baseline never carried) projects too",
    );
    assert.equal(
        dshWorkspaceInstructionsPath(msg("text", `\x3csystem-reminder\x3e\nInstructions removed: AGENTS.md\n\nThe previously loaded instructions from this file no longer apply.\n\x3c/system-reminder\x3e`)),
        "durable/agents-md-update/AGENTS.md",
        "a removal notice projects (folding it would keep applying deleted rules)",
    );
    // The baseline's BODY may quote the uppercase label (documenting this very
    // matcher is a realistic AGENTS.md line). Guards against a silent no-op:
    // if the injection ever stops landing, the assertion below would pass
    // vacuously on an unmodified fixture.
    const baselineQuotingLabel = INSTR_MSG.replace("## \u89c4\u5219", "## \u89c4\u5219\n(see bili's `Instructions from:` matcher)");
    assert.notEqual(baselineQuotingLabel, INSTR_MSG, "fixture injection must actually land");
    assert.equal(
        dshWorkspaceInstructionsPath(msg("text", baselineQuotingLabel)),
        "durable/agents-md",
        "a baseline whose BODY quotes the uppercase label is still a baseline",
    );
    assert.equal(
        dshWorkspaceInstructionsPath(msg("text", `\x3csystem-reminder\x3e\nUpdated instructions from: AGENTS.md\n\nThe old copy said \x60Instructions from: AGENTS.md\x60.\n\x3c/system-reminder\x3e`)),
        "durable/agents-md-update/AGENTS.md",
        "the revision shape wins even when its body quotes the uppercase baseline label",
    );
    assert.equal(dshWorkspaceInstructionsPath(msg("tool-call", "Instructions from: AGENTS.md")), undefined, "non-text content types never match");
    assert.equal(dshWorkspaceInstructionsPath(msg("text", undefined)), undefined, "missing text is safe");
    const dshClassifier = durableMessageToolPaths["dsh"];
    assert.ok(dshClassifier, "dsh lane is registered");
    assert.equal(dshClassifier!(msg("text", "\x3csystem-reminder\x3e\n\x3cavailable_skills\x3e\n- name: x\n\x3c/available_skills\x3e\n\x3c/system-reminder\x3e")), "durable/skill-catalog", "lane entry still covers the #2419 catalog shape");
    assert.deepEqual(Object.keys(durableMessageToolPaths), ["dsh"], "allowlist stays dsh-only (KDD #9 evidence-permitlist discipline)");
});

/** Grow a dsh-lane conversation whose fold range POSITIONALLY covers the
 *  instructions baseline (it sits mid-history between two tagged fillers),
 *  execute a real compress through /__bili/plugin/tool, and return the next
 *  turn's upstream body. */
async function runFoldScenario(agent: string, conv: string, revision?: string): Promise<{ postFoldBody: string; toolJson: Record<string, unknown> }> {
    const rig = await startRig();
    try {
        const url = `http://127.0.0.1:${rig.proxyPort}/bili/http://127.0.0.1:${rig.upstreamPort}/v1/chat/completions`;
        const headers: Record<string, string> = { "content-type": "application/json", "x-bili-plugin": agent, "x-bili-plugin-conversation": conv };
        const post = (messages: Array<{ role: string; content: string }>) =>
            fetch(url, { method: "POST", headers, body: JSON.stringify({ model: MODEL, max_tokens: 64_000, messages: [{ role: "system", content: MAIN_SYSTEM }, ...messages] }) });

        // Turn 1: two tagged fillers BEFORE the baseline…
        const msgs: Array<{ role: string; content: string }> = [];
        msgs.push({ role: "user", content: filler("F1") });
        await (await post(msgs)).text();
        msgs.push({ role: "assistant", content: filler("A1") });
        // …turn 2 drops the baseline mid-history…
        msgs.push({ role: "user", content: INSTR_MSG });
        await (await post(msgs)).text();
        msgs.push({ role: "assistant", content: filler("A2") });
        // …optionally a mid-session REVISION of the same carrier (same shape as
        // dsh's changedSectionText when the file is edited after load)…
        if (revision !== undefined) {
            msgs.push({ role: "user", content: revision });
            await (await post(msgs)).text();
            msgs.push({ role: "assistant", content: filler("A2b") });
        }
        // …and turns 3–8 grow past it.
        for (let i = 3; i <= 8; i++) {
            msgs.push({ role: "user", content: filler(`F${i}`) });
            await (await post(msgs)).text();
            msgs.push({ role: "assistant", content: filler(`A${i}`) });
        }

        const refIds = parseRefIds(rig.bodies.at(-1)!);
        assert.ok(refIds.length >= 10, `expected >= 10 tagged messages, got ${refIds.length}`);
        // Fold from the FIRST tagged message (before the baseline) up to four
        // back from the tail (clears preserveRecentMessages: 3): the range
        // covers the baseline positionally — the old code folds it away.
        const startId = refIds[0]!;
        const endId = refIds[refIds.length - 4]!;
        const toolRes = await fetch(`http://127.0.0.1:${rig.proxyPort}/__bili/plugin/tool`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
                conversationId: conv,
                tool: "compress",
                args: {
                    topic: "issue2447 fold",
                    content: [{ startId, endId, topic: "issue2447 fold", summary: "issue2447 fold summary: filler turns F1..F8 were discussed and consumed; nothing else survived this range." }],
                },
            }),
        });
        const toolJson = (await toolRes.json()) as Record<string, unknown>;
        assert.ok(toolRes.status === 200 && toolJson.ok === true, `compress must succeed: HTTP ${toolRes.status} ${JSON.stringify(toolJson)}`);

        // Next turn: the rebuilt wire is the assertion surface.
        msgs.push({ role: "user", content: filler("F9") });
        await (await post(msgs)).text();
        return { postFoldBody: rig.bodies.at(-1)!, toolJson };
    } finally {
        await closeRig(rig);
    }
}

test("dsh lane (#2447): the workspace-instructions baseline survives a fold that positionally covers it", async () => {
    const { postFoldBody } = await runFoldScenario("dsh", "i2447-dsh");
    assert.ok(postFoldBody.includes("[Compressed conversation section]"), "the fold must have happened (protection may not veto the whole range)");
    assert.ok(postFoldBody.includes(RULE_MARKER), "the hard-constraint rule path must survive the fold (hard-protected, stays fully visible)");
    assert.ok(postFoldBody.includes("Instructions from: AGENTS.md"), "the project-level section must survive too (one message carries both)");
    // A1 (not F1): the kernel pins the session's FIRST user message on the
    // wire even when a block covers it (kernel/src/prune.ts rebuildMessages,
    // DESIGN.md §8.1 — strict providers reject user-less conversations), so
    // F1 would survive any fold and cannot witness consumption.
    assert.ok(!postFoldBody.includes("A1-"), "folded filler before the baseline must be gone (the fold really consumed its range)");
    assert.ok(!postFoldBody.includes("F5-"), "folded filler after the baseline must be gone");
});

test("dsh lane: a mid-session REVISION of the instructions survives a fold that covers it", async () => {
    // The baseline above proves the FIRST copy of the rules is pinned. This one
    // pins the SECOND half of the contract: dsh never re-emits a baseline when
    // file CONTENTS change (baselineIdentity excludes content), so this
    // `Updated instructions from:` message is the only carrier of the new
    // rules. Before the revision identity landed, the fold dropped it and left
    // the model with the superseded baseline alone.
    const { postFoldBody } = await runFoldScenario("dsh", "i2447-dsh-revision", CHANGE_MSG);
    assert.ok(postFoldBody.includes("[Compressed conversation section]"), "the fold must have happened (protection may not veto the whole range)");
    assert.ok(postFoldBody.includes("always run lint AND typecheck before committing"), "the revised rule text must survive the fold (it exists nowhere else)");
    assert.ok(postFoldBody.includes(RULE_MARKER), "the baseline survives alongside it (separate per-path identity)");
    assert.ok(!postFoldBody.includes("A1-"), "folded filler before the carrier must be gone (the fold really consumed its range)");
    assert.ok(!postFoldBody.includes("F5-"), "folded filler after the carrier must be gone");
});

test("unregistered lane: without the guard the baseline folds away (pins lane scoping)", async () => {
    const { postFoldBody } = await runFoldScenario("test-agent", "i2447-plain");
    assert.ok(postFoldBody.includes("[Compressed conversation section]"), "the fold must have happened");
    assert.ok(!postFoldBody.includes(RULE_MARKER), "an unregistered lane has no durable-state guard — the baseline is ordinary history and folds away");
});

test("session-level: the dsh lane stamps the guard onto the effective config", async () => {
    const rig = await startRig();
    try {
        const url = `http://127.0.0.1:${rig.proxyPort}/bili/http://127.0.0.1:${rig.upstreamPort}/v1/chat/completions`;
        const headers = { "content-type": "application/json", "x-bili-plugin": "dsh", "x-bili-plugin-conversation": "i2447-stamp" };
        // Turn 1 is a tool-less single-shot shape: the #5656 generic dsh
        // single-shot sidecar gate diverts it onto the verbatim side lane
        // (kernel no-touch — the declared residual), so no refs are assigned
        // yet. No fold can happen before turn 2 (nothing compressible, no
        // action surface), so protection landing on the first full-pipeline
        // turn keeps the baseline safe against every possible fold.
        const r1 = await fetch(url, { method: "POST", headers, body: JSON.stringify({ model: MODEL, max_tokens: 64_000, messages: [{ role: "system", content: MAIN_SYSTEM }, { role: "user", content: INSTR_MSG }] }) });
        assert.equal(r1.status, 200);
        await r1.text();
        assert.ok(peekSession("i2447-stamp"), "dsh session exists");
        const r2 = await fetch(url, { method: "POST", headers, body: JSON.stringify({ model: MODEL, max_tokens: 64_000, messages: [{ role: "system", content: MAIN_SYSTEM }, { role: "user", content: INSTR_MSG }, { role: "assistant", content: "ok" }, { role: "user", content: "Second turn after the baseline." }] }) });
        assert.equal(r2.status, 200);
        await r2.text();
        // #9575: the BLOCKED sentinel is retired — every message is assigned a
        // numeric ref, so protection is no longer observable at assignment time;
        // it is enforced at fold/recommend time (the fold scenario above proves
        // the baseline survives a range that positionally covers it). What this
        // test pins is the stamping mechanism: the dsh lane's durable classifier
        // rides the effective config the plugin tool path reads, so the baseline
        // is recognized as protected whenever protection is evaluated.
        const sFull = getSession("i2447-stamp");
        const effCfg = effectiveConfig(sFull, defaultConfig(200_000));
        assert.ok(
            effCfg.protectedLatestTools?.includes("durable/*"),
            "the dsh lane must stamp the durable/* guard onto the effective config by the first full-pipeline turn (turn 2 — turn 1 rides the #5656 side lane)",
        );
        const refs = Object.values(sFull.state.messageRefs.byRaw);
        assert.ok(
            refs.length >= 1 && refs.every((r) => /^m\d+$/.test(r)),
            "every message — baseline included — must carry a numeric ref by the first full-pipeline turn (#9575)",
        );
    } finally {
        await closeRig(rig);
    }
});
