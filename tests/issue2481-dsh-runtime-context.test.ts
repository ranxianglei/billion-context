// #2481: dsh's runtime-context snapshot (sandbox/approval policy state) is
// DURABLE STATE carried as an ordinary user message — the dsh agent loop
// emits it once per session and re-emits only when the runtime context
// CHANGES ("This snapshot supersedes earlier runtime-context snapshots"),
// unlike the per-turn time-context carrier. The generic ACP fold treats every
// history message as consumable, so one compression dropped the session's
// sandbox/approval semantics permanently (the host will not resend what it
// believes is already present) — same mechanism family as the #2419 skill
// catalog and the #2447 workspace-instructions baseline, third carrier missed
// by the #2428 text-marker whitelist (its body carries neither
// "Instructions from:" nor \x3cavailable_skills\x3e). Fix: project the snapshot
// to its durable identity via the dsh-lane classifier in
// src/durable-message-guards.ts (dshRuntimeContextPath, #2736).
// This test pins BOTH ends: the dsh lane keeps the snapshot across a real fold
// executed through /__bili/plugin/tool, and an unregistered lane still folds
// it away (allowlist discipline — KDD #9: never enable wholesale).
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { defaultConfig } from "acp-kernel";
import { startServer } from "../src/server.ts";
import type { ProxyOptions } from "../src/config.ts";
import { dshRuntimeContextPath, durableMessageToolPaths } from "../src/durable-message-guards.ts";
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
// Verbatim from the #2481 report (session session-58f7d789, m00003):
const RT_MSG = `Current runtime context. This snapshot supersedes earlier runtime-context snapshots.

Current DSH file policy: danger-full-access. The DSH file sandbox does not restrict file modifications by available operations.

Approval prompts are disabled in this session: actions that require approval are rejected automatically — do not request sandbox escalation (do not set \`sandbox_permissions\`).`;
// Cleared variant from the same emitter (deepseek-harness
// packages/core/agent-loop/src/runtime-context.ts):
const RT_CLEARED_MSG = `Current runtime context: none. Earlier runtime-context snapshots no longer apply.`;
// #7085: dsh 0.2.2-rc.3 reworded the populated snapshot — it no longer
// contains "Current runtime context" but opens with the lead-in "The
// following information describes your current session:" wrapped in a
// \x3csystem-reminder\x3e envelope (the cleared form still uses the old
// literal, so both shapes coexist in transition sessions).
const RT_MSG_NEW = `\x3csystem-reminder\x3e
The following information describes your current session:

Current working directory: "/path/to/repo".

Current DSH file policy: danger-full-access. The DSH file sandbox does not restrict file modifications by available operations.

Approval prompts are disabled in this session: actions that require approval are rejected automatically — do not request sandbox escalation (do not set \`sandbox_permissions\`).
\x3c/system-reminder\x3e`;
// #7085: the RE-SEND variant — after the first snapshot is committed and a
// context section changes, the emitter continues the lead-in with a period
// ("…session. It replaces earlier versions of this context, including any
// retained in conversation summaries.") instead of a colon. The classifier
// marker must be the shared prefix without the trailing colon or every
// state-change re-send (approval policy flip, cwd change) goes blind again.
const RT_MSG_NEW_RESEND = `\x3csystem-reminder\x3e
The following information describes your current session. It replaces earlier versions of this context, including any retained in conversation summaries.

Current working directory: "/path/to/repo".

Current DSH file policy: danger-full-access. The DSH file sandbox does not restrict file modifications by available operations.

Approval prompts are disabled in this session: actions that require approval are rejected automatically — do not request sandbox escalation (do not set \`sandbox_permissions\`).
\x3c/system-reminder\x3e`;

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

test("dshRuntimeContextPath: projects both snapshot variants to durable/runtime-context on text messages only", () => {
    const msg = (contentType: string, text: unknown) => ({ id: "id-1", createdAt: 0, contentType, text }) as never;
    assert.equal(dshRuntimeContextPath(msg("text", RT_MSG)), "durable/runtime-context", "the populated sandbox/approval snapshot projects");
    assert.equal(dshRuntimeContextPath(msg("text", RT_CLEARED_MSG)), "durable/runtime-context", "the cleared form projects too (it invalidates the older pinned snapshots)");
    assert.equal(dshRuntimeContextPath(msg("text", RT_MSG_NEW)), "durable/runtime-context", "the 0.2.2-rc.3 reworded snapshot projects too (#7085 — the old literal alone went blind)");
    assert.equal(dshRuntimeContextPath(msg("text", RT_MSG_NEW_RESEND)), "durable/runtime-context", "the re-send intro (period, no colon) projects too (#7085 — the colon-terminated marker missed it)");
    // Deliberately foldable neighbors stay consumable:
    assert.equal(dshRuntimeContextPath(msg("text", "Time sampled while preparing turn: Fri Oct 09 2026 15:20:00 CST")), undefined, "the per-turn time-context carrier stays foldable");
    assert.equal(dshRuntimeContextPath(msg("text", "The approval policy changed from 'ask' to 'never' (changed by the user).")), undefined, "the approval-change DELTA is transient history (current state rides in the snapshot's approval:policy section)");
    assert.equal(dshRuntimeContextPath(msg("text", "plain prose about the runtime environment")), undefined);
    assert.equal(dshRuntimeContextPath(msg("tool-call", RT_MSG)), undefined, "non-text content types never match");
    assert.equal(dshRuntimeContextPath(msg("text", undefined)), undefined, "missing text is safe");
    const dshClassifier = durableMessageToolPaths["dsh"];
    assert.ok(dshClassifier, "dsh lane is registered");
    assert.equal(dshClassifier!(msg("text", "\x3csystem-reminder\x3e\n\x3cavailable_skills\x3e\n- name: x\n\x3c/available_skills\x3e\n\x3c/system-reminder\x3e")), "durable/skill-catalog", "lane entry still covers the #2419 catalog shape");
    assert.equal(dshClassifier!(msg("text", "\x3csystem-reminder\x3e\nInstructions from: AGENTS.md\n\x3c/system-reminder\x3e")), "durable/agents-md", "lane entry still covers the #2447 baseline shape");
    assert.equal(dshClassifier!(msg("text", RT_MSG)), "durable/runtime-context", "lane entry covers the #2481 snapshot shape");
    assert.equal(dshClassifier!(msg("text", RT_MSG_NEW)), "durable/runtime-context", "lane entry covers the #7085 reworded snapshot shape");
    assert.equal(dshClassifier!(msg("text", RT_MSG_NEW_RESEND)), "durable/runtime-context", "lane entry covers the #7085 re-send intro shape");
    assert.deepEqual(Object.keys(durableMessageToolPaths), ["dsh"], "allowlist stays dsh-only (KDD #9 evidence-permitlist discipline)");
});

/** Grow a dsh-lane conversation whose fold range POSITIONALLY covers the
 *  runtime-context snapshot (it sits mid-history between two tagged fillers),
 *  execute a real compress through /__bili/plugin/tool, and return the next
 *  turn's upstream body. */
async function runFoldScenario(agent: string, conv: string, snapshot: string = RT_MSG): Promise<{ postFoldBody: string; toolJson: Record<string, unknown> }> {
    const rig = await startRig();
    try {
        const url = `http://127.0.0.1:${rig.proxyPort}/bili/http://127.0.0.1:${rig.upstreamPort}/v1/chat/completions`;
        const headers: Record<string, string> = { "content-type": "application/json", "x-bili-plugin": agent, "x-bili-plugin-conversation": conv };
        const post = (messages: Array<{ role: string; content: string }>) =>
            fetch(url, { method: "POST", headers, body: JSON.stringify({ model: MODEL, max_tokens: 64_000, messages: [{ role: "system", content: MAIN_SYSTEM }, ...messages] }) });

        // Turn 1: two tagged fillers BEFORE the snapshot…
        const msgs: Array<{ role: string; content: string }> = [];
        msgs.push({ role: "user", content: filler("F1") });
        await (await post(msgs)).text();
        msgs.push({ role: "assistant", content: filler("A1") });
        // …turn 2 drops the snapshot mid-history…
        msgs.push({ role: "user", content: snapshot });
        await (await post(msgs)).text();
        msgs.push({ role: "assistant", content: filler("A2") });
        // …and turns 3–8 grow past it.
        for (let i = 3; i <= 8; i++) {
            msgs.push({ role: "user", content: filler(`F${i}`) });
            await (await post(msgs)).text();
            msgs.push({ role: "assistant", content: filler(`A${i}`) });
        }

        const refIds = parseRefIds(rig.bodies.at(-1)!);
        assert.ok(refIds.length >= 10, `expected >= 10 tagged messages, got ${refIds.length}`);
        // Fold from the FIRST tagged message (before the snapshot) up to four
        // back from the tail (clears preserveRecentMessages: 3): the range
        // covers the snapshot positionally — the old code folds it away.
        const startId = refIds[0]!;
        const endId = refIds[refIds.length - 4]!;
        const toolRes = await fetch(`http://127.0.0.1:${rig.proxyPort}/__bili/plugin/tool`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
                conversationId: conv,
                tool: "compress",
                args: {
                    topic: "issue2481 fold",
                    content: [{ startId, endId, topic: "issue2481 fold", summary: "issue2481 fold summary: filler turns F1..F8 were discussed and consumed; nothing else survived this range." }],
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

test("dsh lane (#2481): the runtime-context snapshot survives a fold that positionally covers it", async () => {
    const { postFoldBody } = await runFoldScenario("dsh", "i2481-dsh");
    assert.ok(postFoldBody.includes("[Compressed conversation section]"), "the fold must have happened (protection may not veto the whole range)");
    assert.ok(postFoldBody.includes("danger-full-access"), "the sandbox policy must survive the fold (hard-protected, stays fully visible)");
    assert.ok(postFoldBody.includes("Approval prompts are disabled"), "the approval policy must survive too (one message carries both sections)");
    // A1 (not F1): the kernel pins the session's FIRST user message on the
    // wire even when a block covers it (kernel/src/prune.ts rebuildMessages,
    // DESIGN.md §8.1 — strict providers reject user-less conversations), so
    // F1 would survive any fold and cannot witness consumption.
    assert.ok(!postFoldBody.includes("A1-"), "folded filler before the snapshot must be gone (the fold really consumed its range)");
    assert.ok(!postFoldBody.includes("F5-"), "folded filler after the snapshot must be gone");
});

test("dsh lane (#7085): the 0.2.2-rc.3 reworded snapshot survives a fold that positionally covers it", async () => {
    const { postFoldBody } = await runFoldScenario("dsh", "i7085-dsh", RT_MSG_NEW);
    assert.ok(postFoldBody.includes("[Compressed conversation section]"), "the fold must have happened (protection may not veto the whole range)");
    assert.ok(postFoldBody.includes("danger-full-access"), "the sandbox policy must survive the fold (hard-protected, stays fully visible)");
    assert.ok(postFoldBody.includes("Approval prompts are disabled"), "the approval policy must survive too (one message carries both sections)");
    assert.ok(!postFoldBody.includes("A1-"), "folded filler before the snapshot must be gone (the fold really consumed its range)");
    assert.ok(!postFoldBody.includes("F5-"), "folded filler after the snapshot must be gone");
});

test("dsh lane (#7085): the 0.2.2-rc.3 re-send snapshot survives a fold that positionally covers it", async () => {
    const { postFoldBody } = await runFoldScenario("dsh", "i7085-dsh-resend", RT_MSG_NEW_RESEND);
    assert.ok(postFoldBody.includes("[Compressed conversation section]"), "the fold must have happened (protection may not veto the whole range)");
    assert.ok(postFoldBody.includes("danger-full-access"), "the sandbox policy must survive the fold (hard-protected, stays fully visible)");
    assert.ok(postFoldBody.includes("Approval prompts are disabled"), "the approval policy must survive too (one message carries both sections)");
    assert.ok(!postFoldBody.includes("A1-"), "folded filler before the snapshot must be gone (the fold really consumed its range)");
    assert.ok(!postFoldBody.includes("F5-"), "folded filler after the snapshot must be gone");
});

test("unregistered lane: without the guard the snapshot folds away (pins lane scoping)", async () => {
    const { postFoldBody } = await runFoldScenario("test-agent", "i2481-plain");
    assert.ok(postFoldBody.includes("[Compressed conversation section]"), "the fold must have happened");
    assert.ok(!postFoldBody.includes("danger-full-access"), "an unregistered lane has no durable-state guard — the snapshot is ordinary history and folds away");
});

test("session-level: the dsh lane stamps the guard onto the effective config", async () => {
    const rig = await startRig();
    try {
        const url = `http://127.0.0.1:${rig.proxyPort}/bili/http://127.0.0.1:${rig.upstreamPort}/v1/chat/completions`;
        const headers = { "content-type": "application/json", "x-bili-plugin": "dsh", "x-bili-plugin-conversation": "i2481-stamp" };
        // Turn 1 is a tool-less single-shot shape: the #5656 generic dsh
        // single-shot sidecar gate diverts it onto the verbatim side lane
        // (kernel no-touch — the declared residual), so no refs are assigned
        // yet. No fold can happen before turn 2 (nothing compressible, no
        // action surface), so protection landing on the first full-pipeline
        // turn keeps the snapshot safe against every possible fold.
        const r1 = await fetch(url, { method: "POST", headers, body: JSON.stringify({ model: MODEL, max_tokens: 64_000, messages: [{ role: "system", content: MAIN_SYSTEM }, { role: "user", content: RT_MSG }] }) });
        assert.equal(r1.status, 200);
        await r1.text();
        assert.ok(peekSession("i2481-stamp"), "dsh session exists");
        const r2 = await fetch(url, { method: "POST", headers, body: JSON.stringify({ model: MODEL, max_tokens: 64_000, messages: [{ role: "system", content: MAIN_SYSTEM }, { role: "user", content: RT_MSG }, { role: "assistant", content: "ok" }, { role: "user", content: "Second turn after the snapshot." }] }) });
        assert.equal(r2.status, 200);
        await r2.text();
        // #9575: the BLOCKED sentinel is retired — every message is assigned a
        // numeric ref, so protection is no longer observable at assignment time;
        // it is enforced at fold/recommend time (the fold scenario above proves
        // the snapshot survives a range that positionally covers it). What this
        // test pins is the stamping mechanism: the dsh lane's durable classifier
        // rides the effective config the plugin tool path reads, so the snapshot
        // is recognized as protected whenever protection is evaluated.
        const sFull = getSession("i2481-stamp");
        const effCfg = effectiveConfig(sFull, defaultConfig(200_000));
        assert.ok(
            effCfg.protectedLatestTools?.includes("durable/*"),
            "the dsh lane must stamp the durable/* guard onto the effective config by the first full-pipeline turn (turn 2 — turn 1 rides the #5656 side lane)",
        );
        const refs = Object.values(sFull.state.messageRefs.byRaw);
        assert.ok(
            refs.length >= 1 && refs.every((r) => /^m\d+$/.test(r)),
            "every message — snapshot included — must carry a numeric ref by the first full-pipeline turn (#9575)",
        );
    } finally {
        await closeRig(rig);
    }
});
