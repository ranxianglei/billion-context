import assert from "node:assert/strict";
// 2026-11-23, #7525 GA: the BILI_ROLLOUT_TRUST_STAMPED_ID=0 pin is retired
// with the fork ladder — the suites below now assert the GA contract
// (stamped id rides verbatim; only lane tokens and #970 agent-header splits
// mint |sub: lanes).

import http from "node:http";
import { once } from "node:events";
import test from "node:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { defaultConfig, ABSORB_TOOL_NAME, RULE_TOOL_NAME, type CoreMessage } from "acp-kernel";
import { settleUsageReport } from "../src/cache-ledger.ts";
import { startServer, BILI_TOOL_NAMES, effectiveTokenCount } from "../src/server.ts";
import { READ_ORIGINAL_IMAGE_TOOL_NAME } from "../src/compress-tool.ts";
import type { ProxyOptions } from "../src/config.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _resetPluginStateForTest, resolveConversation } from "../src/plugin.ts";
import { _resetSessionsForTest, listSessions, SPLIT_CANARY_FRESH_MS, splitSessionWarnings, type Session } from "../src/session.ts";
import { _setForTest } from "../src/registry.ts";
import { resetToolRingForTest } from "../src/tool-ring.ts";
import { outputBudgetField as budgetFieldFromBudget, readOutputBudget as readFromBudget, writeOutputBudget as writeFromBudget } from "../src/server/budget.ts";
import { classifyPluginSource, outputBudgetField as budgetFieldFromSide, readOutputBudget as readFromSide, writeOutputBudget as writeFromSide } from "../src/server/side-request.ts";

// #2170 measure 2: behavioral invariants of the #388 side lane, on the dsh
// plugin wire (the host whose regression started this — #2156/#2157/#2164).
//   (A) transparency: side requests are OBSERVATION-transparent — upstream hit,
//       kernel state (requests / parentRevision / usage baseline / snapshot
//       contents) bit-for-bit unchanged.
//   (B) ordering-independence: interleavings of main and side traffic converge
//       to the same kernel state as the main-only baseline (#2164 class: the
//       bug only manifested when a side request arrived AFTER a fork anchor).
//   (C) split-session canary unit: the #2165 detection helper fires only on a
//       genuinely live split.
process.env.NODE_ENV = "test";
// #9444: e2e runs on the egress plane (default-on); #9434 fails loud on absent
// op-log store. Enable a real store (#9441 pattern), no eg=0 pin.
process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_TEST_FORCE_FULL_DDL = "1";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
const testRoot = mkdtempSync(join(tmpdir(), "bili-side-inv-"));
test.after(() => rmSync(testRoot, { recursive: true, force: true }));
for (const key of ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"]) process.env[key] = testRoot;

async function harness() {
    const dir = mkdtempSync(join(testRoot, "run-"));
    for (const key of ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"]) process.env[key] = dir;
    _resetSessionsForTest();
    _resetPluginStateForTest();
    resetToolRingForTest();
    const store = new SessionStore({ dir: dir + "/sessions", enabled: true, debounceMs: 60000 });
    _setStoreForTest(store);
    _setForTest({});
    const forwarded: Record<string, unknown>[] = [];
    const upstream = await new Promise<{ url: string; close: () => Promise<void> }>((resolve) => {
        const server = http.createServer((req, res) => {
            const chunks: Buffer[] = [];
            req.on("data", (c: Buffer) => chunks.push(c));
            req.on("end", () => {
                forwarded.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify(req.url?.endsWith("/chat/completions")
                    ? { id: "chat_test", object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: "answer" }, finish_reason: "stop" }], usage: { prompt_tokens: 10000, completion_tokens: 10, total_tokens: 10010 } }
                    : req.url?.endsWith("/v1/responses")
                      ? { id: "resp_test", object: "response", status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "answer" }] }], usage: { input_tokens: 10000, output_tokens: 10, total_tokens: 10010 } }
                      : { id: "msg_test", role: "assistant", content: [{ type: "text", text: "answer" }], usage: { input_tokens: 10000, output_tokens: 10 } }));
            });
        });
        server.listen(0, "127.0.0.1", () => resolve({ url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, close: async () => { server.close(); } }));
    });
    const proxy = await startServer({ port: 0, host: "127.0.0.1", upstream: upstream.url, routes: { [upstream.url]: { models: { "claude-test": { context: 400000 } } } }, modelContextLimit: 400000, kernelConfig: defaultConfig(400000), compress: { injectTool: true, injectNudge: true, preserveRecentMessages: 1, preserveRecentTokens: 0, minCompressRangeChars: 100 }, promptCache: { routing: "auto" }, sessionHeader: "x-acp-session", log: false, debug: false, passthrough: false, autoUpdate: false, mitm: { enabled: false, domains: [] } } as ProxyOptions);
    await once(proxy, "listening");
    const origin = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;
    const request = async (path: string, body?: unknown) => {
        const r = await fetch(origin + path, body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
        return { status: r.status, body: await r.json() };
    };
    // dsh-shaped request sender (anthropic wire: system TOP-LEVEL, messages replay raw)
    const dshSend = async (conversationId: string, msgs: unknown[], agent: string | undefined, system: string, maxTokens = 1024, tools?: unknown[]) => {
        const headers: Record<string, string> = { "content-type": "application/json", "x-acp-session": conversationId, "x-bili-plugin": "dsh", "x-bili-plugin-conversation": conversationId };
        if (agent !== undefined) headers["x-bili-plugin-agent"] = agent;
        const body: Record<string, unknown> = { model: "claude-test", max_tokens: maxTokens, stream: false, system, messages: msgs };
        if (tools !== undefined) body.tools = tools;
        const response = await fetch(`${origin}/bili/${upstream.url}/v1/messages`, { method: "POST", headers, body: JSON.stringify(body) });
        assert.equal(response.status, 200, await response.text());
    };
    // dsh-shaped request sender (responses wire: instructions is the system carrier)
    const dshRespSend = async (conversationId: string, input: unknown[], instructions: string, maxTokens = 1024, tools?: unknown[]) => {
        const headers: Record<string, string> = { "content-type": "application/json", "x-acp-session": conversationId, "x-bili-plugin": "dsh", "x-bili-plugin-conversation": conversationId };
        const body: Record<string, unknown> = { model: "claude-test", max_output_tokens: maxTokens, instructions, input };
        if (tools !== undefined) body.tools = tools;
        const response = await fetch(`${origin}/bili/${upstream.url}/v1/responses`, { method: "POST", headers, body: JSON.stringify(body) });
        assert.equal(response.status, 200, await response.text());
    };
    return { request, forwarded, dshSend, dshRespSend, origin, upstreamUrl: upstream.url, close: async () => { store.cancelAll(); proxy.close(); upstream.close(); await new Promise((r2) => setTimeout(r2, 50)); } };
}

const mainMsg = (n: number) => ({ role: "user", content: `main turn ${n} `.repeat(120) });

test("(A) side requests are observation-transparent: kernel state and upstream traffic", async () => {
    const h = await harness();
    try {
        const conv = "plain";
        await h.dshSend(conv, [mainMsg(0)], "main", "MAIN OPERATING SYSTEM", 256);
        const session = resolveConversation(conv).session!;
        const requests0 = session.stats.requests;
        const rev0 = ((await h.request("/__bili/plugin/snapshot?conversationId=" + conv)).body as { parentRevision: string }).parentRevision;
        const status0 = (await h.request("/__bili/plugin/status?conversationId=" + conv)).body as { contextTokens: number | null; inputTokens: number };

        // side shape 1: declared side agent, full-history replay (dsh title-gen)
        const hits0 = h.forwarded.length;
        await h.dshSend(conv, [mainMsg(0), { role: "user", content: "Generate a title." }], "title", "You generate short titles.", 1024);
        assert.equal(h.forwarded.length, hits0 + 1, "title request reaches the upstream");
        // side shape 2: budget heuristic, NO agent header (max_tokens <= 200)
        await h.dshSend(conv, [mainMsg(0), { role: "user", content: "summarize" }], undefined, "MAIN OPERATING SYSTEM", 64);
        assert.equal(h.forwarded.length, hits0 + 2, "tiny-budget side request reaches the upstream");
        // side shape 3: title again after the second main turn (post-anchor ordering)
        await h.dshSend(conv, [mainMsg(0), { role: "assistant", content: "a" }, mainMsg(1), { role: "user", content: "Generate a title." }], "title", "You generate short titles.", 1024);
        assert.equal(h.forwarded.length, hits0 + 3, "second title request reaches the upstream");

        const requests1 = session.stats.requests;
        const rev1 = ((await h.request("/__bili/plugin/snapshot?conversationId=" + conv)).body as { parentRevision: string }).parentRevision;
        const status1 = (await h.request("/__bili/plugin/status?conversationId=" + conv)).body as { contextTokens: number | null; inputTokens: number };
        assert.equal(requests1, requests0, `side requests must not count as main requests (${requests0} -> ${requests1})`);
        assert.equal(rev1, rev0, `side requests must not grow the snapshot (${rev0} -> ${rev1})`);
        assert.equal(status1.inputTokens, status0.inputTokens, "side requests must not touch the usage baseline");
        assert.equal(status1.contextTokens, status0.contextTokens, "side requests must not touch the context estimate");
        assert.ok(!JSON.stringify(session.pluginSnapshot).includes("Generate a title."), "title instruction never lands in the kernel session");
        const titleForward = h.forwarded.at(-1)! as { messages?: { content: unknown }[] };
        assert.ok(titleForward.messages?.some((m) => JSON.stringify(m.content).includes("Generate a title.")), "the forwarded title request carries the title instruction");
        // the side-effect canary (#2170 measure 4) stays silent: no leak counted
        assert.equal(session.metadata.sideEffectLeaks, undefined, "no side-effect leak may be counted on a healthy lane");
    } finally {
        await h.close();
    }
});

test("(B) main/side interleavings converge to the main-only baseline (ordering independence)", async () => {
    // deterministic LCG so a failure is reproducible from the seed in the log
    const runScenario = async (seed: number, includeSide: boolean) => {
        const h = await harness();
        try {
            let s = seed;
            const rnd = () => ((s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
            const conv = "fuzz";
            // main turn stream = fixed; side pool = 3 requests; rnd only picks
            // WHEN each side request fires (between main turns), not its shape.
            const sidePool = [
                () => h.dshSend(conv, [mainMsg(0), { role: "user", content: "Generate a title." }], "title", "You generate short titles.", 1024),
                () => h.dshSend(conv, [mainMsg(0), { role: "user", content: "summarize" }], undefined, "MAIN OPERATING SYSTEM", 64),
                () => h.dshSend(conv, [mainMsg(0), mainMsg(1), { role: "user", content: "Generate a title." }], "title", "You generate short titles.", 1024),
            ];
            let sideCursor = 0;
            const mainTurn = async (n: number) => {
                await h.dshSend(conv, [mainMsg(n)], "main", "MAIN OPERATING SYSTEM", 256);
                if (includeSide && sideCursor < sidePool.length && rnd() < 0.45) {
                    await sidePool[sideCursor++]();
                }
            };
            await mainTurn(0);
            await mainTurn(1);
            // drain any remaining side requests so every scenario forwards 4 main + 3 side
            if (includeSide) while (sideCursor < sidePool.length) await sidePool[sideCursor++]();
            await mainTurn(2);
            await mainTurn(3);
            const session = resolveConversation(conv).session!;
            const rev = ((await h.request("/__bili/plugin/snapshot?conversationId=" + conv)).body as { parentRevision: string }).parentRevision;
            const status = (await h.request("/__bili/plugin/status?conversationId=" + conv)).body as { contextTokens: number | null; inputTokens: number };
            return { requests: session.stats.requests, rev, inputTokens: status.inputTokens, contextTokens: status.contextTokens, forwards: h.forwarded.length, expectedForwards: includeSide ? 7 : 4 };
        } finally {
            await h.close();
        }
    };
    const baseline = await runScenario(1, false);
    assert.deepEqual({ requests: baseline.requests, forwards: baseline.forwards, expectedForwards: baseline.expectedForwards }, { requests: 4, forwards: 4, expectedForwards: 4 }, "baseline sanity: 4 main turns, 4 forwards");
    for (const seed of [2, 3, 5, 7, 11, 13, 17, 19, 23, 29, 31, 37]) {
        const r = await runScenario(seed, true);
        assert.equal(r.forwards, 7, `seed ${seed}: every side request still reaches the upstream`);
        assert.equal(r.requests, baseline.requests, `seed ${seed}: side traffic must not change the request count (${baseline.requests} != ${r.requests})`);
        assert.equal(r.rev, baseline.rev, `seed ${seed}: side traffic must not change the snapshot revision`);
        assert.equal(r.inputTokens, baseline.inputTokens, `seed ${seed}: side traffic must not change the usage baseline`);
        assert.equal(r.contextTokens, baseline.contextTokens, `seed ${seed}: side traffic must not change the context estimate`);
    }
});

test("(C) splitSessionWarnings: design persona forks excluded, drift shapes fire (#2165 shape)", () => {
    const now = 1_000_000;
    const mk = (id: string, requests: number, ageMs: number, persona = false): Session => ({ id, lastSeen: now - ageMs, createdAt: now - ageMs - 1000, stats: { requests }, metadata: persona ? { personaNamespace: true } : {} } as unknown as Session);
    const mkSub = (base: string, sub: string, requests: number, ageMs: number, persona = false) => mk(`${base}|sub:${sub}`, requests, ageMs, persona);
    // drift split: raw id + unmarked fork, both carried traffic, both fresh → warns
    const drift = splitSessionWarnings([mk("A", 3, 60_000), mkSub("A", "fp1", 5, 60_000)], now);
    assert.equal(drift.length, 1);
    assert.equal(drift[0].base, "A");
    assert.equal(drift[0].sessions.length, 2);
    // #2165's exact reported shape: traffic-less raw twin + LIVE fork → warns
    // (the raw twin held the anchor/compressions while the fork carried turns)
    assert.equal(splitSessionWarnings([mk("A", 0, 60_000), mkSub("A", "fp1", 5, 60_000)], now).length, 1, "empty raw + live unmarked fork is the #2165 shape");
    // single session: never warns
    assert.equal(splitSessionWarnings([mk("B", 3, 60_000)], now).length, 0);
    // design persona fork (marked): NEVER warns, whatever the traffic mix
    assert.equal(splitSessionWarnings([mk("P", 3, 60_000), mkSub("P", "fp", 5, 60_000, true)], now).length, 0, "a persona-marked child is a designed split (#970/#1916)");
    assert.equal(splitSessionWarnings([mk("P", 0, 60_000), mkSub("P", "fp", 5, 60_000, true)], now).length, 0);
    // split but stale (older than the freshness window)
    assert.equal(splitSessionWarnings([mk("D", 3, SPLIT_CANARY_FRESH_MS + 1), mkSub("D", "fp1", 5, 60_000)], now).length, 0, "stale twins are history, not a live split");
    // fully idle group (nothing ever carried traffic)
    assert.equal(splitSessionWarnings([mk("I", 0, 60_000), mkSub("I", "fp", 0, 60_000)], now).length, 0, "an idle pair never carried traffic — not a live split");
    // unrelated sessions never group together
    assert.equal(splitSessionWarnings([mk("E", 3, 1_000), mkSub("F", "x", 3, 1_000)], now).length, 0);
    // mixed: one marked + one UNMARKED child beside the raw → the unmarked pair still warns
    const mixed = splitSessionWarnings([mk("M", 3, 60_000), mkSub("M", "design", 9, 60_000, true), mkSub("M", "drift", 1, 60_000)], now);
    assert.equal(mixed.length, 1, "a marked sibling must not hide a drifting twin");
    assert.ok(!mixed[0].sessions.some((s) => s.id.includes("design")), "the marked child itself stays out of the warning");
});

test("(E) side requests never claim the persona anchor on the responses wire (#2203 parity)", async () => {
    const h = await harness();
    try {
        const conv = "persona-resp";
        // main turn anchors the raw key (instructions is the system carrier
        // here). #5656: the main turn carries a tools surface, as real dsh
        // main traffic does — a TOOL-LESS single-entry turn would now ride
        // the side lane (the single-shot sidecar shape) and defer the anchor
        // claim to the next replay.
        await h.dshRespSend(conv, [mainMsg(0)], "MAIN OPERATING SYSTEM", 256, [{ type: "function", name: "bash", description: "run a shell command", parameters: { type: "object", properties: {} } }]);
        const main = resolveConversation(conv).session!;
        assert.ok(Object.keys(main.state.messageRefs.byRaw).length >= 1, "main refs under the raw key");
        // side shape: tiny budget, no tools, own utility instructions —
        // sideRequestLike suppresses the persona split (#2203: the responses
        // wire gained the same `!sideRequestLike` gate as openai/anthropic):
        // rides the raw key verbatim, mints no |sub:<fp> session, touches no state.
        await h.dshRespSend(conv, [{ role: "user", content: "Generate a title." }], "You generate short titles.", 100);
        let all = listSessions();
        let kids = all.filter((s) => s.id.startsWith(conv + "|"));
        assert.equal(kids.length, 0, `side request must not mint a persona fork, got ${all.map((s) => s.id).join(", ")}`);
        assert.equal(main.stats.requests, 1, "side request counts nowhere");
        // full-budget review persona with round-trip history: pre-GA this
        // minted a `|sub:<fp>` design fork (the #2203 fix itself); under the
        // #7525 GA contract the stamped id rides the raw key verbatim — no
        // fork, and the turn counts on the shared session.
        await h.dshRespSend(conv, [
            { role: "user", content: "REVIEW: tool call risk assessment" },
            { role: "assistant", content: "UNSAFE" },
            { role: "user", content: "REVIEW: second tool call risk assessment" },
        ], "REVIEW_POLICY: classify the risk of the proposed tool call. Answer SAFE or UNSAFE.", 300);
        all = listSessions();
        kids = all.filter((s) => s.id.startsWith(conv + "|"));
        assert.equal(kids.length, 0, `full-budget persona rides the raw key under GA (no fork), got ${all.map((s) => s.id).join(", ")}`);
        assert.equal(main.stats.requests, 2, "the full-budget persona turn counts on the shared raw-key session");
        assert.equal(splitSessionWarnings(all).length, 0, "GA verbatim traffic must not cry wolf");
    } finally {
        await h.close();
    }
});

test("(E2) empty-persona dsh traffic rides the raw key — no persona machine, no aux mint (codex #316 guard)", async () => {
    const h = await harness();
    try {
        const conv = "persona-empty";
        // Anthropic wire, empty system text: the call-site guard skips
        // personaConversationOrder entirely (empty system = the kernel's
        // non-anchoring semantics) — the id stays verbatim and no |sub:*
        // session may appear, on any wire, for the whole conversation.
        await h.dshSend(conv, [mainMsg(0)], undefined, "", 256);
        await h.dshSend(conv, [mainMsg(0), { role: "assistant", content: "answer" }, mainMsg(1)], undefined, "", 256);
        let all = listSessions();
        assert.ok(all.some((s) => s.id === conv), "raw key claimed verbatim");
        assert.equal(all.filter((s) => s.id.startsWith(conv + "|")).length, 0,
            `empty-persona traffic must not mint lanes, got ${all.map((s) => s.id).join(", ")}`);
        // Responses wire, empty instructions: same contract.
        const conv2 = "persona-empty-resp";
        await h.dshRespSend(conv2, [mainMsg(0)], "", 256);
        all = listSessions();
        assert.ok(all.some((s) => s.id === conv2), "raw key claimed verbatim (responses)");
        assert.equal(all.filter((s) => s.id.startsWith(conv2 + "|")).length, 0,
            `empty-instructions traffic must not mint lanes, got ${all.map((s) => s.id).join(", ")}`);
        // And a NON-empty persona on the same harness rides the raw key under
        // GA (pre-GA it minted a design fork; #7525: stamped id is verbatim
        // regardless of the persona system) — reuse (E)'s shapes once.
        const conv3 = "persona-live";
        await h.dshSend(conv3, [mainMsg(0)], undefined, "MAIN OPERATING SYSTEM", 256, [{ name: "bash", description: "run a shell command", input_schema: { type: "object", properties: {} } }]);
        await h.dshSend(conv3, [
            { role: "user", content: "Aux persona task one." },
            { role: "assistant", content: "done one" },
            { role: "user", content: "Aux persona task two." },
        ], undefined, "You generate short titles.", 256);
        all = listSessions();
        assert.equal(all.filter((s) => s.id.startsWith(conv3 + "|")).length, 0,
            `non-empty persona traffic mints no lane under GA, got ${all.map((s) => s.id).join(", ")}`);
    } finally {
        await h.close();
    }
});

// (#1440 P2 cut 2): the extracted protocol-preparation / tool-injection modules
// sit on EVERY main-wire turn; they must never reach into the #388 side-lane
// engine — neither by importing side-request.js nor by its gate symbols. That
// direction of coupling is exactly how lane behavior leaks into normal turns.
test("(F) extracted protocol modules keep the side-lane boundary (#1440 P2 cut 2)", () => {
    const mod = (name: string) => readFileSync(fileURLToPath(new URL(`../src/server/${name}`, import.meta.url)), "utf8");
    const laneInternals = /\bfrom\s*["'](?:\.\.?\/)*side-request\.js["']|\bresolveSideLane\b|\bdemoteGate\b|\bSideLaneDecision\b|\bdemotedSide\b|\bsideRequestLike\b|\bSIDE_REQUEST_MAX_TOKENS\b/;
    // The four prepare-* modules were replaced by the unified lane skeleton
    // (e587da7bc); the boundary now lives on the lane modules themselves.
    for (const f of ["lane-run.ts", "lane-converters.ts", "lane-runtime.ts", "inject.ts"]) {
        assert.doesNotMatch(mod(f), laneInternals, `${f} must stay decoupled from the side-lane engine`);
    }
});

// (#6752 / #1440 P2 cut 2): the output-budget field plumbing moved out of the
// side-lane engine into budget.ts so the prepare modules can use it without
// reaching into side-request.js. side-request.ts re-exports it for the existing
// importers — pin the identity so the re-export and the definition can never
// silently diverge (a broken re-export would break every importer in one step).
test("(F2) output-budget plumbing re-export identity (#6752 / #1440 P2 cut 2)", () => {
    assert.equal(budgetFieldFromSide, budgetFieldFromBudget, "outputBudgetField re-export is identity");
    assert.equal(readFromSide, readFromBudget, "readOutputBudget re-export is identity");
    assert.equal(writeFromSide, writeFromBudget, "writeOutputBudget re-export is identity");
});

// (#1440 P2 cut 3): the extracted pipeline module OWNS the mid-pipeline lane
// gates, so it legitimately imports side-request.js — unlike (F)'s modules.
// What must not move or appear: the engine's internals (threshold constants,
// signal shapes, decision types, output-budget plumbing). restoreOutputBudget
// and sideRequestGuard are allowlisted because their call sites already lived
// in handle() before the extraction (moved, not newly coupled). #2500 adds
// isServerToolUtilityCall — a pure structural predicate (no threshold, no
// session state) that handle() consults for the restoreOutputBudget skip and
// the side-lane reason label, same category as isSideRequest itself. #2503
// adds isDshTitleRequest — same category: a pure dsh title-sidecar predicate
// (no threshold, no session state) consulted only to set sideIntent. #4438
// adds isDshAutoReviewRequest — same category again: a pure dsh auto-review
// shape predicate (no threshold, no session state) consulted to set sideIntent
// and to keep stamped reviews off the |sub: fork path. #5135 adds
// isClaudeCodeTitleRequest — same category once more: a pure claude-code
// title-sidecar shape predicate consulted to set sideIntent and to keep the
// title call out of the #4774 raw-key anchor race. #5656 adds
// isDshSingleShotSidecar — same category once more: the generic single-shot
// dsh sidecar shape predicate (no tools + one-shot body, any system text)
// consulted to set sideIntent and to keep unknown sidecars off the raw-key
// anchor before the first main turn can claim it. #6548 adds
// isResponsesServerToolSingleShot — same category once more: the Responses
// server-tool-only single-shot shape predicate (string input + search tools,
// no history) consulted by the #286 refusal branch, which forwards that shape
// verbatim instead of hard-400ing a call that cannot carry an identity.
// #4774 raw-key anchor race. #5073 adds
// isStructuredOutputCall — same category once more: a pure toolless
// structured-output shape predicate (no threshold, no session state) consulted
// to set sideIntent and to keep the call out of the restoreOutputBudget
// high-water path, exactly like the #2500 server-tool predicate. #6636 adds
// isAudioOutputCall — same category once more: a pure toolless audio-output
// shape predicate (no threshold, no session state) consulted to set sideIntent
// and to keep the call out of the restoreOutputBudget high-water path,
// exactly like the #5073 structured-output predicate. #8974 adds
// isZcodeAuxRequest — same category once more: a pure zcode attribution-header
// predicate (the x-zcode-query-source value, no body shape, no threshold, no
// session state) consulted to set sideIntent for zcode's title/compact/web-search
// sidecars, which share the parent session id and carry budgets far above the
// 200-token heuristic. #8982 adds isCodebuddyAuxPurpose — same category once
// more: a pure CodeBuddy attribution-header predicate (the x-agent-purpose
// value, no body shape, no threshold, no session state) consulted to set
// sideIntent for CodeBuddy's auxiliary purposes (title/summary/side_question/
// view_image/memory_*/classifier/reviewer/non-compaction context-summary),
// which reuse the main X-Conversation-ID.
test("(G) extracted pipeline module keeps the side-lane boundary (#1440 P2 cut 3)", () => {
    const text = readFileSync(fileURLToPath(new URL("../src/server/handle.ts", import.meta.url)), "utf8");
    const laneInternals = /\bSIDE_REQUEST_MAX_TOKENS\b|\bSIDE_REQUEST_AGENTS\b|\bDemoteGateSignals\b|\bSideLaneSignals\b|\bSideLaneDecision\b|\bBILI_TOOL_NAMES\b|\bOutputBudgetField\b|\boutputBudgetField\b|\breadOutputBudget\b|\bwriteOutputBudget\b|\b_resetNoOutputCeilingWarningsForTest\b/;
    assert.doesNotMatch(text, laneInternals, "handle.ts must stay decoupled from the side-lane engine internals");
    const allowlist = new Set(["hasLeakedBiliToolsOnly", "hasSingleShotBudget", "isAudioOutputCall", "isClaudeCodeTitleRequest", "isCodebuddyAuxPurpose", "isDshAutoReviewRequest", "isDshSingleShotSidecar", "isDshTitleRequest", "isMcodeOneShotAuxRequest", "isMcodeTitleRequest", "isOpencodeTitleRequest", "isResponsesServerToolSingleShot", "isServerToolUtilityCall", "isSideRequest", "isStructuredOutputCall", "isZcodeAuxRequest", "resolveSideLane", "demoteGate", "stripLeakedBiliTools", "restoreOutputBudget", "sideRequestGuard"]);
    let sawImport = false;
    for (const m of text.matchAll(/\{([^}]*)\}\s*from\s*["'][^"']*side-request\.js["']/g)) {
        sawImport = true;
        for (const raw of m[1].split(",")) {
            const name = raw.trim().replace(/^type\s+/, "");
            if (!name) continue;
            assert.ok(allowlist.has(name), `handle.ts imports ${name} from side-request.js (out-of-allowlist lane symbol)`);
        }
    }
    assert.ok(sawImport, "handle.ts is expected to import its lane gates from side-request.js (the boundary under test)");
});

// (#1440 P2 cut 4): the extracted relay module (forward) is the wire tail — it
// consumes already-made lane DECISIONS through the Prepared it receives and
// must not touch the side-lane engine at all: no direct import, no gate
// symbols. `prepared.sidePassthrough` field reads and "side requests" prose
// are deliberately ALLOWED (not in the regexes) — they are pre-made decision
// reads / comments that moved verbatim, not new coupling.
test("(H) extracted relay module keeps the side-lane boundary (#1440 P2 cut 4)", () => {
    const text = readFileSync(fileURLToPath(new URL("../src/server/relay.ts", import.meta.url)), "utf8");
    assert.doesNotMatch(text, /\bfrom\s*["'](?:\.\.?\/)*side-request\.js["']/, "relay.ts must not import the side-lane engine directly");
    assert.doesNotMatch(
        text,
        /\b(resolveSideLane|demoteGate|SideLaneDecision|demotedSide|sideRequestLike|SIDE_REQUEST_MAX_TOKENS|isSideRequest|stripLeakedBiliTools|hasLeakedBiliToolsOnly|restoreOutputBudget|sideRequestGuard)\b/,
        "relay.ts must stay decoupled from the side-lane engine symbols",
    );
});

// (#3293 removed absorb; #3402/#3422 revive it): the kernel's absorb tool name
// is bili-owned again — a session-sidecar request carrying it is demoted by
// #1897 like any other bili-owned tool. Lands alongside the
// src/server/side-request.ts edit per #2170 (lane logic moves ⇔ a dedicated
// side-lane suite moves with it).
test("(I) revival (#3402): the absorb tool name is bili-owned again", () => {
    assert.ok(BILI_TOOL_NAMES.has(ABSORB_TOOL_NAME), "absorb is back in the bili-owned set");
    assert.ok(BILI_TOOL_NAMES.has(RULE_TOOL_NAME), "rules tool still bili-owned");
});

// (#3400): acp_read_original_image is bili's own context-management tool. A
// session-sidecar request that leaks the armed tool set must still be demoted
// by #1897, so the name joins the bili-owned set in side-request.ts — and per
// #2170 the lane-logic move lands with its dedicated suite pinning the
// membership (same discipline as (I) above for the absorb removal).
test("(J) post-#3400: acp_read_original_image is bili-owned for #1897 demotion", () => {
    assert.ok(BILI_TOOL_NAMES.has(READ_ORIGINAL_IMAGE_TOOL_NAME), "acp_read_original_image is in the bili-owned set");
});

// (#4805/#4720): side-lane usage samples must never pollute the main
// conversation's usage anchor. Reported incident: a 2-message auxiliary
// request under the SAME session id settled a 5100-token sample over a
// 300K-token anchor — nudge growth could then never reach its floor,
// compression froze while real context grew past the window. Time-based
// staleness cannot catch a seconds-old contaminant, so the defense is
// directional SIZE plus credit exemption, at two independent decision
// points (each guard alone breaks the freeze loop; incident regression
// detail in #4805).
function anchorSession(anchor: number): Session {
    return {
        id: "s4805",
        meta: {},
        stats: { requests: 0, tokensSaved: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, cacheSamples: 0, lastInputTokens: anchor, lastInputTokensSource: "usage", contextTokens: anchor } as never,
        metadata: {},
        createdAt: Date.now(),
        lastSeen: Date.now(),
        blockContents: new Map(),
        inFlight: 0,
        persisted: false,

    } as never as Session;
}

function longHistory(count: number): CoreMessage[] {
    const msgs: CoreMessage[] = [];
    for (let i = 0; i < count; i++) {
        msgs.push({ id: `m${i}`, role: i % 2 === 0 ? "user" : "assistant", contentType: "text", text: "x".repeat(6000) });
    }
    return msgs;
}

test("(K) settle keeps usage-grade truth: a far-smaller usage sample supersedes AND snapshots its payload size (#4805/#1492 B)", () => {
    // #1492 B contract: the next real usage report ALWAYS self-heals the anchor —
    // the settle side must not magnitude-gate (a poisoned 1.2M anchor over a
    // folded 5K conversation is the SAME small-sample shape as side-lane
    // pollution). #4805's protection moved entirely to the meter (K2): settle
    // records WHICH request produced the anchor (lastUsagePayloadUpper) so the
    // meter can refuse anchors written by tiny requests.
    const session = anchorSession(300_000);
    session.stats.localInputEstimate = 2_600; // the side-lane request's own payload upper
    settleUsageReport(session, { total: 5_100, reportedCached: 128, output: 30, protocol: "openai" });
    assert.equal(session.stats.lastInputTokens, 5_100, "usage-grade samples supersede unconditionally (#1492 B self-heal)");
    assert.equal(session.stats.lastUsagePayloadUpper, 2_600, "the anchor carries its producing request's payload snapshot");
    assert.equal(session.stats.inputTokens, 5_100, "counters accrue");
    // same-lane reports keep writing and re-snapshot
    session.stats.localInputEstimate = 295_000;
    settleUsageReport(session, { total: 290_000, reportedCached: null, protocol: "openai" });
    assert.equal(session.stats.lastInputTokens, 290_000, "main-lane reports keep updating the anchor");
    assert.equal(session.stats.lastUsagePayloadUpper, 295_000, "the snapshot follows the producing request");
    // first settle on an empty anchor always writes
    const fresh = anchorSession(0);
    settleUsageReport(fresh, { total: 5_100, reportedCached: null });
    assert.equal(fresh.stats.lastInputTokens, 5_100, "first settle on an empty anchor always writes");
});

test("(K2) side-lane meter guard: an anchor written by a request far smaller than the payload at hand sizes nothing (#4805/#1820 B)", () => {
    // #4805 shape: anchor 5100 written by a ~2600-upper side request; the main
    // payload towers over BOTH the anchor and its producing request's snapshot.
    const session = anchorSession(5_100);
    session.stats.contextTokens = 5_100;
    (session.stats as { contextTokensSource?: string }).contextTokensSource = "usage";
    session.stats.localInputEstimate = 0; // not cycle-stale: the demotion below must come from the size guard alone
    session.stats.lastUsagePayloadUpper = 2_600;
    const verdict = effectiveTokenCount(session, longHistory(800), 0);
    assert.notEqual(verdict.tokens, 5_100, "a 5100-tok anchor from a 2600-upper request cannot describe a multi-million-char payload");
    assert.equal(verdict.source, "estimate", "falls through to the local measurement (#4805 size guard)");
    // #1820 B shape: an HONEST anchor whose request was this big (its upstream
    // under-reports 8x) keeps the fast path — the snapshot term is the margin.
    const honest = anchorSession(5_100);
    honest.stats.contextTokens = 5_100;
    (honest.stats as { contextTokensSource?: string }).contextTokensSource = "usage";
    honest.stats.localInputEstimate = 0;
    honest.stats.lastUsagePayloadUpper = 220_000;
    // payload at the anchor-producer's own scale (~240k upper over a 220k snapshot)
    const trusted = effectiveTokenCount(honest, longHistory(40), 0);
    assert.equal(trusted.source, "usage", "an anchor written by THIS-size request stays ground truth (#1820 B)");
    assert.equal(trusted.tokens, 5_100, "usage-grade sizing preserved");
    // early-session growth stays anchored (no false trips below the absolute floor)
    const small = anchorSession(800);
    small.stats.contextTokens = 800;
    (small.stats as { contextTokensSource?: string }).contextTokensSource = "usage";
    small.stats.localInputEstimate = 0;
    small.stats.lastUsagePayloadUpper = 900;
    const early = effectiveTokenCount(small, longHistory(3), 0);
    assert.equal(early.tokens, 800, "small payloads keep sizing off the anchor");
});

// (#4352): the header-less claude-code persona gate landed in src/server/handle.ts's
// anthropic ladder with a fresh `!sideRequestLike` conjunct — a lane-symbol edit
// in handle.ts must land with a dedicated lane-suite pin (#2170 discipline). This
// row is that pin, contrast-shaped: the SAME claude-code persona traffic, with
// sideRequestLike=true (tiny tool-less budget, no agent header) stays verbatim on
// the raw key and observation-transparent, while sideRequestLike=false (full
// budget) rides the order resolver and forks its own |sub:<fp> lane.
test("(L) #4352 anthropic persona gate is side-vetoed: BOTH shapes ride the raw key (GA)", async () => {
    const h = await harness();
    try {
        const conv = "cc4352";
        const ccSend = async (system: string, msgs: unknown[], maxTokens: number) => {
            const r = await fetch(`${h.origin}/bili/${h.upstreamUrl}/v1/messages`, {
                method: "POST",
                headers: { "content-type": "application/json", "x-claude-code-session-id": conv },
                body: JSON.stringify({ model: "claude-test", stream: false, max_tokens: maxTokens, system, messages: msgs }),
            });
            assert.equal(r.status, 200, await r.text());
        };
        // main turn anchors the raw key (claude-code main persona)
        await ccSend("You are Claude Code, Anthropic's official CLI for Claude. You are an interactive agent.", [mainMsg(0)], 256);
        const session = resolveConversation(conv).session!;
        assert.equal(session.stats.requests, 1, "main turn counted once on the parent");
        const sessions = listSessions().length;

        // side shape: same raw id, SUB persona system, tool-less tiny budget (<=
        // the #388 heuristic, no agent header) → the new anthropic gate is
        // vetoed by !sideRequestLike: verbatim raw key, counted nowhere, and
        // NO persisted |sub ghost for it.
        const hits = h.forwarded.length;
        await ccSend("You are a file search specialist for the parent session.", [{ role: "user", content: "summarize" }], 100);
        assert.equal(h.forwarded.length, hits + 1, "the side call reaches the upstream");
        assert.equal(resolveConversation(conv).session!.stats.requests, 1, "side call never counts on the parent");
        assert.equal(listSessions().length, sessions, "side call must not fork a |sub lane");

        // full-budget shape: the SAME sub persona system + disjoint history.
        // Pre-GA this minted a `|sub:<fp>` design fork (proof the verbatim
        // above was the sideRequestLike conjunct, not a dead gate); under the
        // #7525 GA contract the stamped id rides verbatim even at full budget
        // (no agent-id header → no #970 split either): NO new session.
        await ccSend("You are a file search specialist for the parent session.", [
            { role: "user", content: "sub-user-1" },
            { role: "assistant", content: "sub-assistant-1" },
            { role: "user", content: "sub-user-2" },
        ], 1024);
        assert.equal(listSessions().length, sessions, "full-budget sub persona rides the raw key under GA (no fork)");
        assert.equal(resolveConversation(conv).session!.stats.requests, 2, "the full-budget turn counts on the shared raw-key session");
    } finally {
        await h.close();
    }
});

// (#5135): the claude code session-title sidecar (terminal CLI, proxy mode,
// header-less) fires ~1ms ahead of the first main turn under the SAME
// x-claude-code-session-id. Pre-fix it claimed the raw-key anchor in the #4774
// order resolver and the main conversation forked onto |sub:<fp> for the
// session lifetime. Lane-symbol edit in handle.ts → dedicated lane-suite pin
// per #2170 discipline: positive rows (title shape rides verbatim + passthrough
// in BOTH arrival orders) and negative rows (tools present / missing wrapper /
// non-CC client evidence → full pipeline, counted).
test("(M) #5135 claude-code title sidecar: no anchor claim in either arrival order", async () => {
    const h = await harness();
    try {
        const MAIN_SYS = "You are Claude Code, Anthropic's official CLI for Claude. You are an interactive agent.";
        const TITLE_SYS = "Summarize the user's first message into a short title.";
        const CC_TOOLS = [{ name: "Bash", description: "run a shell command", input_schema: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } }];
        const TITLE_BLOB = "\u003csession\u003efix the flaky login test\u003c/session\u003e";
        const ccSend = async (conv: string, system: string, msgs: unknown[], maxTokens: number, tools?: unknown[]) => {
            const r = await fetch(`${h.origin}/bili/${h.upstreamUrl}/v1/messages`, {
                method: "POST",
                headers: { "content-type": "application/json", "x-claude-code-session-id": conv },
                body: JSON.stringify({ model: "claude-test", stream: false, max_tokens: maxTokens, system, messages: msgs, ...(tools ? { tools } : {}) }),
            });
            assert.equal(r.status, 200, await r.text());
        };

        // Positive A — the reported race: title call FIRST on the virgin id
        // (own system, single wrapped blob, no tools, budget past the <=200
        // heuristic) → verbatim keying + passthrough; counts nowhere, mints no
        // fork; the main turn then lands on the RAW key.
        const conv = "cc5136";
        const hits0 = h.forwarded.length;
        await ccSend(conv, TITLE_SYS, [{ role: "user", content: TITLE_BLOB }], 4096);
        assert.equal(h.forwarded.length, hits0 + 1, "the title call reaches the upstream");
        assert.equal(resolveConversation(conv).session?.stats.requests ?? 0, 0, "the title call counts nowhere");
        assert.equal(listSessions().filter((s) => s.id.startsWith(conv + "|")).length, 0, "the title call mints no |sub lane");
        await ccSend(conv, MAIN_SYS, [mainMsg(0)], 256, CC_TOOLS);
        assert.equal(resolveConversation(conv).session!.stats.requests, 1, "the main turn lands on the RAW key");
        assert.equal(listSessions().filter((s) => s.id.startsWith(conv + "|")).length, 0, `the main conversation never forks, got ${listSessions().map((s) => s.id).join(", ")}`);

        // Positive B — reverse arrival order: the anchor exists first; the
        // title call afterwards still rides transparently.
        const conv2 = "cc5136-rev";
        await ccSend(conv2, MAIN_SYS, [mainMsg(0)], 256, CC_TOOLS);
        assert.equal(resolveConversation(conv2).session!.stats.requests, 1, "the main turn anchors the raw key");
        const hits1 = h.forwarded.length;
        await ccSend(conv2, TITLE_SYS, [{ role: "user", content: TITLE_BLOB }], 4096);
        assert.equal(h.forwarded.length, hits1 + 1, "the later title call still reaches the upstream");
        assert.equal(resolveConversation(conv2).session!.stats.requests, 1, "the later title call counts nowhere");
        assert.equal(listSessions().filter((s) => s.id.startsWith(conv2 + "|")).length, 0, "no fork in either order");

        // Negative A — tools veto: the same wrapped blob WITH a tools surface
        // is an agent turn → full pipeline, counted on the raw key (pre-fix
        // behavior preserved; single shallow turn claims the raw key, no fork).
        const conv3 = "cc5136-tools";
        await ccSend(conv3, TITLE_SYS, [{ role: "user", content: TITLE_BLOB }], 4096, CC_TOOLS);
        assert.equal(resolveConversation(conv3).session!.stats.requests, 1, "tools-shape request rides the full pipeline");
        assert.equal(listSessions().filter((s) => s.id.startsWith(conv3 + "|")).length, 0, "single shallow turn claims the raw key, no fork");

        // Negative B — missing wrapper: a plain first-prompt blob is not the
        // title shape → full pipeline, counted.
        const conv4 = "cc5136-nowrap";
        await ccSend(conv4, TITLE_SYS, [{ role: "user", content: "fix the flaky login test" }], 4096);
        assert.equal(resolveConversation(conv4).session!.stats.requests, 1, "unwrapped blob rides the full pipeline");

        // Negative C — client-evidence gate: the SAME title shape from a
        // non-claude-code client (x-acp-session source) is NOT exempted.
        const conv5 = "cc5136-other";
        const r5 = await fetch(`${h.origin}/bili/${h.upstreamUrl}/v1/messages`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-acp-session": conv5 },
            body: JSON.stringify({ model: "claude-test", stream: false, max_tokens: 4096, system: TITLE_SYS, messages: [{ role: "user", content: TITLE_BLOB }] }),
        });
        assert.equal(r5.status, 200, await r5.text());
        assert.equal(resolveConversation(conv5).session!.stats.requests, 1, "non-CC client evidence gate: full pipeline, counted");
    } finally {
        await h.close();
    }
});

test("(N) #6104 dsh 0.2.2 review shape: banner-shifted policy + replayed user body ride the side passthrough", async () => {
    // #2170 duty: a lane-gate edit lands WITH the suite that pins it. The
    // detector's two bars were host-side FORMAT decisions (policy line offset,
    // number of user blobs), so both shapes are pinned here end-to-end, plus
    // the vetoes that must never move.
    const h = await harness();
    try {
        const conv = "rev6104";
        const POLICY = "REVIEW_POLICY\nYou are the final authorization reviewer for exactly one pending tool call in this conversation.\n\nReply with exactly one JSON verdict.";
        const BLOBS = [
            { role: "user", content: "ENVIRONMENT\nprofile: desktop; model: claude-test" },
            { role: "user", content: "PROJECT_INSTRUCTIONS\n(none)" },
            { role: "user", content: "FILTERED_HISTORY\nuser: main turn 0\nassistant: answer" },
            { role: "user", content: "PENDING_ACTION\n{\"tool\":\"bash\",\"args\":{\"command\":\"ls\"}}" },
        ];
        // The main turn anchors the raw key.
        await h.dshSend(conv, [mainMsg(0)], "main", "MAIN OPERATING SYSTEM", 256);
        assert.equal(resolveConversation(conv).session!.stats.requests, 1, "main turn anchors the raw key");
        const hits = h.forwarded.length;

        // The 0.2.2 review shape: host-sized budget (past the <=200 heuristic),
        // no tools, no agent header, banner ABOVE the pinned sentence, and the
        // whole history replayed as role:"user" blobs.
        await h.dshSend(conv, BLOBS, undefined, POLICY, 384000);
        assert.equal(h.forwarded.length, hits + 1, "the review call reaches the upstream");
        assert.equal(resolveConversation(conv).session!.stats.requests, 1, "the review call counts nowhere (side passthrough, #388)");
        assert.equal(listSessions().filter((s) => s.id.startsWith(conv + "|")).length, 0, "the review call mints no |sub lane");

        // The next main turn still resolves to the SAME session and keeps
        // compressing — the ledger-damage symptom was that it did not.
        await h.dshSend(conv, [mainMsg(0), { role: "assistant", content: "answer" }, mainMsg(1)], "main", "MAIN OPERATING SYSTEM", 256);
        assert.equal(resolveConversation(conv).session!.stats.requests, 2, "the next main turn lands on the raw key, not a drifted lane");
        assert.equal(listSessions().filter((s) => s.id.startsWith(conv + "|")).length, 0, "no drift on the main leg");

        // Veto A — any tools surface marks an agent turn: full pipeline, counted.
        // Counted ACROSS the raw key and any design persona child: a tool-carrying
        // request with a foreign system prompt forks by design (#1916), and the
        // point here is that it was NOT handed to the verbatim side lane.
        const countAll = (id: string) => listSessions()
            .filter((s) => s.id === id || s.id.startsWith(id + "|"))
            .reduce((n, s) => n + (s.stats?.requests ?? 0), 0);
        const convTools = "rev6104-tools";
        await h.dshSend(convTools, [mainMsg(0)], "main", "MAIN OPERATING SYSTEM", 256);
        const hitsT = h.forwarded.length;
        await h.dshSend(convTools, BLOBS, undefined, POLICY, 384000, [{ name: "bash", input_schema: { type: "object" } }]);
        assert.equal(h.forwarded.length, hitsT + 1);
        assert.equal(countAll(convTools), 2, "tools-shape request rides the full pipeline (unchanged veto)");

        // Veto B — an assistant turn inside the body is a real resend, not the
        // review (the load-bearing replay veto now that the user count is out).
        const convReplay = "rev6104-replay";
        await h.dshSend(convReplay, [mainMsg(0)], "main", "MAIN OPERATING SYSTEM", 256);
        await h.dshSend(convReplay, [...BLOBS.slice(0, 2), { role: "assistant", content: "earlier answer" }, ...BLOBS.slice(2)], undefined, POLICY, 384000);
        assert.equal(countAll(convReplay), 2, "an assistant turn keeps the request on the main pipeline");
    } finally {
        await h.close();
    }
});

test("(O) #7009: the preflight egress-fuse probe block is structurally unreachable from the side lane", async () => {
    // #2170 duty: a lane-gate edit lands WITH the suite that pins it. The
    // preflight egress-fuse probe block (#7009) guards on !prepared.sidePassthrough,
    // but side requests never reach preflight at all — handle.ts forwards them
    // with a minimal prepared before the preflight call. Pin the exact shape
    // that WOULD trip the block on the main lane (stuck estimate meter plus a
    // body above the fuse's 1M floor): on the side lane it is rejected by the
    // existing side payload guard (413 side_request_payload_too_large, #554) —
    // NOT forwarded, NOT folded, no summary call, no refusal record, meter
    // untouched. Teeth: if a future change routes side requests through
    // preflight, or the new block stops skipping side, this test fails.
    const h = await harness();
    try {
        const conv = "side-probe-fuse";
        await h.dshSend(conv, [mainMsg(0)], "main", "MAIN OPERATING SYSTEM", 256);
        const session = resolveConversation(conv).session!;
        session.stats.lastInputTokens = 7_300_000;
        session.stats.lastInputTokensSource = "estimate";
        session.stats.lastInputTokensOrigin = "http://127.0.0.1:1";
        const requests0 = session.stats.requests;
        const hits0 = h.forwarded.length;

        // Same shape the main-lane probe block keys on: estimate-only meter,
        // CJK body above both the side guard's window bar and the fuse's 1M
        // floor (harness window 400K).
        const msgs = Array.from({ length: 120 }, (_, i) => ({ role: i % 2 === 0 ? "user" : "assistant", content: `turn ${i}: ` + "历史".repeat(6_000) }));
        const response = await fetch(`${h.origin}/bili/${h.upstreamUrl}/v1/messages`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-acp-session": conv, "x-bili-plugin": "dsh", "x-bili-plugin-conversation": conv, "x-bili-plugin-agent": "title" },
            body: JSON.stringify({ model: "claude-test", max_tokens: 1024, stream: false, system: "You generate short titles.", messages: [...msgs, { role: "user", content: "Generate a title." }] }),
        });
        const body = (await response.json()) as { error?: { code?: string } };
        assert.equal(response.status, 413, "the side payload guard fails fast locally (#554), not the egress fuse");
        assert.equal(body.error?.code, "side_request_payload_too_large", "the existing side-lane guard owns this rejection — unchanged by #7009");
        assert.equal(h.forwarded.length, hits0, "nothing is forwarded: no probe, no fold, no retry, no summary call");
        assert.equal(session.stats.requests, requests0, "the side request counts nowhere (#388)");
        assert.equal(session.stats.lastInputTokens, 7_300_000, "the meter is untouched by the side rejection");
        assert.equal(session.metadata.localRefusals, undefined, "no refusal record may be written");
    } finally {
        await h.close();
    }
});

// #2170 duty (lane-guard): the egress identity gate (owner ruling
// 2026-12-14, handle.ts `!clientProvided` branch) refuses anonymous traffic
// while the plane is ON — but its exemption set is exactly the
// zero-conversation-state requests the egress seam itself skips, and the
// side lane is the largest member: an aux sidecar is dispatched from the
// main session's context and carries no conversation identity of its own.
// If the gate ever stops skipping side traffic, every dsh title-gen /
// review / one-shot sidecar 400s the moment the plane is ON. Pin the
// exemption from the side-lane side: anonymous (NO identity header at all)
// + declared auxiliary purpose + plane ON → forwarded verbatim, never
// refused. The control keeps it non-vacuous: the same anonymous request
// WITHOUT the purpose declaration must still be refused, proving the plane
// is ON and the gate is live.
test("(Q) egress identity gate exempts the side lane: anonymous side traffic rides while the plane is ON (#2170)", async () => {
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
    const h = await harness();
    try {
        const hits0 = h.forwarded.length;
        // Anonymous side dispatch: plugin marker + declared purpose, but NO
        // conversation identity of any kind — no x-acp-session, and no
        // x-bili-plugin-conversation either (that header IS an identity when
        // the plugin marker is present — conversationHeaderSource honors it,
        // which would take the request off the anonymous branch entirely).
        const sideHeaders: Record<string, string> = {
            "content-type": "application/json",
            "x-bili-plugin": "dsh",
            "x-bili-plugin-purpose": "session-title", // declared auxiliary -> side lane (#6880)
        };
        const r1 = await fetch(`${h.origin}/bili/${h.upstreamUrl}/v1/messages`, {
            method: "POST",
            headers: sideHeaders,
            body: JSON.stringify({
                model: "claude-test", max_tokens: 1024, stream: false,
                system: "You generate short titles.",
                messages: [mainMsg(0), { role: "user", content: "Generate a title." }],
            }),
        });
        assert.equal(r1.status, 200, `anonymous side traffic must not be refused while the plane is ON, got ${r1.status}: ${await r1.text()}`);
        assert.equal(h.forwarded.length, hits0 + 1, "the exempt side request reaches upstream exactly once");
        const rode = h.forwarded.at(-1)! as { messages?: unknown[] };
        assert.ok(rode.messages?.some((m) => JSON.stringify(m).includes("Generate a title.")), "the side body rides verbatim");

        // Control — same anonymous state (plugin marker, no identity), the
        // purpose declaration removed: the MAIN-shaped anonymous request must
        // be refused by the gate, or this test would pass vacuously with the
        // plane off. max_tokens stays above the side budget so the budget
        // heuristic cannot re-classify the control as side.
        const r2 = await fetch(`${h.origin}/bili/${h.upstreamUrl}/v1/messages`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-bili-plugin": "dsh" },
            body: JSON.stringify({
                model: "claude-test", max_tokens: 1024, stream: false,
                system: "MAIN OPERATING SYSTEM",
                messages: [mainMsg(0), { role: "user", content: "hello" }],
            }),
        });
        const refused = (await r2.json()) as { error?: { message?: string } };
        assert.equal(r2.status, 400, "the anonymous MAIN shape must still be refused while the plane is ON");
        assert.match(refused.error?.message ?? "", /Missing stable conversation identity/);
        assert.match(refused.error?.message ?? "", /egress plane/i);
        assert.equal(h.forwarded.length, hits0 + 1, "refused traffic never reaches upstream");
    } finally {
        delete process.env.BILI_ROLLOUT_EGRESS_PLANE;
        await h.close();
    }
});

test("(R) #9929: a marker-less plugin conversation is PROCESSED; a declared-agent title-gen is demoted (marker-driven, #1897 preserved)", async () => {
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
    const h = await harness();
    try {
        const biliTool = (name: string) => ({ name, description: "acp tool", input_schema: { type: "object", properties: {} } });
        // A live plugin session whose history re-sends its OWN acp tool calls
        // (compression artifacts of an earlier turn). It carries NO side marker
        // — no agent/purpose header, no omp-1024 title budget — so under the
        // #9929 owner ruling (content is never read; the request's own markers
        // decide) this is a conversation turn and must be processed, never
        // demoted by shape or content heuristics.
        const conv = "deferred-plugin-history";
        await h.dshSend(conv, [
            mainMsg(0),
            { role: "assistant", content: [
                { type: "tool_use", id: "call_1", name: "acp_status", input: {} },
                { type: "tool_use", id: "call_2", name: "search_context", input: {} },
            ] },
            { role: "user", content: [
                { type: "tool_result", tool_use_id: "call_1", content: "ok" },
                { type: "tool_result", tool_use_id: "call_2", content: "ok" },
            ] },
            { role: "user", content: "continue with the next step" },
        ], undefined, "MAIN OPERATING SYSTEM", 256, [biliTool("acp_status"), biliTool("search_context")]);
        const session = resolveConversation(conv).session!;
        assert.equal(session.stats.requests, 1, "the plugin conversation re-sending its acp history must be processed, not demoted (#9929)");
        const fwd = h.forwarded.at(-1)! as { tools?: { name?: string }[] };
        assert.ok(fwd.tools?.some((t) => t.name === "acp_status"), "the processed request keeps its tool declarations (no side strip)");

        // Contrast (#1897 preserved): a title-gen carrying the declared side
        // agent is STILL demoted — the reliable marker (agent header) drives
        // demotion, and the leaked tool declarations are stripped from the
        // side wire.
        const conv2 = "deferred-title-gen";
        const hits0 = h.forwarded.length;
        await h.dshSend(conv2, [mainMsg(0), { role: "user", content: "Generate a title." }], "title", "You generate short titles.", 1024, [biliTool("acp_status"), biliTool("search_context")]);
        assert.equal(h.forwarded.length, hits0 + 1, "the title request still reaches upstream");
        const s2 = resolveConversation(conv2).session;
        assert.ok(s2 === undefined || s2 === null || s2.stats.requests === 0,
            "the declared-agent title-gen must stay a side request (#1897), got requests=" + String(s2 ? s2.stats.requests : "no-session"));
        const fwd2 = h.forwarded.at(-1)! as { tools?: { name?: string }[] };
        assert.ok(!(fwd2.tools ?? []).some((t) => t.name === "acp_status"), "the leaked bili tool declaration is stripped from the demoted side wire");
    } finally {
        delete process.env.BILI_ROLLOUT_EGRESS_PLANE;
        await h.close();
    }
});

test("(S) #9929: session source tagging — main→conversation, title→tagged+demoted, promotion, omp-1024 marker beats history", async () => {
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
    const h = await harness();
    try {
        const biliTool = (name: string) => ({ name, description: "acp tool", input_schema: { type: "object", properties: {} } });
        const allBili = [biliTool("acp_status"), biliTool("search_context")];

        // S1: a marker-less plugin main turn records source=conversation on the
        // session (owner points 1-2: read the store, record the category).
        await h.dshSend("src-conv-main", [mainMsg(0)], undefined, "MAIN OPERATING SYSTEM", 256, allBili);
        const s1 = resolveConversation("src-conv-main").session!;
        assert.equal(s1.metadata.pluginSource, "conversation", "a marker-less plugin main turn records source=conversation");
        assert.equal(s1.stats.requests, 1, "the main turn is processed");

        // S3: a declared-agent title-gen is TAGGED "title" (owner point 3), stays
        // demoted (#1897), and its leaked tool declarations are stripped.
        await h.dshSend("src-conv-title", [mainMsg(0), { role: "user", content: "Generate a title." }], "title", "You generate short titles.", 1024, allBili);
        const s3 = resolveConversation("src-conv-title").session;
        assert.ok(s3 !== undefined && s3 !== null, "the title session row exists (created before the gate, #1897)");
        assert.equal(s3!.stats.requests, 0, "the title-gen stays a side request");
        assert.equal(s3!.metadata.pluginSource, "title", "the title session is tagged, not left untagged");
        const fwd3 = h.forwarded.at(-1)! as { tools?: { name?: string }[] };
        assert.ok(!(fwd3.tools ?? []).some((t) => t.name === "acp_status"), "the leaked bili tool declaration is stripped from the side wire");

        // S4: a title-only conversation is PROMOTED when a marker-less main turn
        // later runs on the same conversation id (titles arrive first, #546 —
        // the store must not keep a stale title tag on a live conversation).
        // The promotion turn streams so the egress probe stays out (the
        // streaming arm never books a bootstrap for x-bili-plugin requests).
        await h.dshSend("src-conv-promote", [mainMsg(0), { role: "user", content: "Generate a title." }], "title", "You generate short titles.", 1024, allBili);
        assert.equal(resolveConversation("src-conv-promote").session?.metadata.pluginSource, "title", "title-only conversation is tagged title");
        const r4 = await fetch(`${h.origin}/bili/${h.upstreamUrl}/v1/messages`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-acp-session": "src-conv-promote", "x-bili-plugin": "dsh", "x-bili-plugin-conversation": "src-conv-promote" },
            body: JSON.stringify({ model: "claude-test", max_tokens: 256, stream: true, system: "MAIN OPERATING SYSTEM", messages: [mainMsg(0), mainMsg(1)] }),
        });
        assert.equal(r4.status, 200, await r4.text());
        const s4 = resolveConversation("src-conv-promote").session!;
        assert.equal(s4.metadata.pluginSource, "conversation", "a main turn on a title-tagged conversation promotes it");
        assert.equal(s4.stats.requests, 1, "the promotion main turn is processed");

        // S5: the #1897 omp title shape — fixed 1024 under the leaked all-bili
        // tools — is demoted by its OWN marker even though the history re-sends
        // acp tool calls (owner points 5-6: the marker decides, content is
        // never read; the old #1197 content veto is retired).
        const r5 = await fetch(`${h.origin}/bili/${h.upstreamUrl}/v1/chat/completions`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-acp-session": "src-conv-omp", "x-bili-plugin": "omp", "x-bili-plugin-conversation": "src-conv-omp" },
            body: JSON.stringify({
                model: "claude-test", max_tokens: 1024, stream: false,
                tools: [
                    { type: "function", function: { name: "acp_status", description: "acp tool", parameters: { type: "object", properties: {} } } },
                    { type: "function", function: { name: "search_context", description: "acp tool", parameters: { type: "object", properties: {} } } },
                ],
                messages: [
                    { role: "system", content: "You are a test assistant." },
                    { role: "user", content: "hello" },
                    { role: "assistant", content: null, tool_calls: [
                        { id: "call_1", type: "function", function: { name: "acp_status", arguments: "{}" } },
                        { id: "call_2", type: "function", function: { name: "search_context", arguments: "{}" } },
                    ] },
                    { role: "tool", tool_call_id: "call_1", content: "ok" },
                    { role: "tool", tool_call_id: "call_2", content: "ok" },
                ],
            }),
        });
        assert.equal(r5.status, 200, await r5.text());
        const s5 = resolveConversation("src-conv-omp").session;
        assert.ok(s5 === undefined || s5 === null || s5.stats.requests === 0, "the omp-1024 title-gen stays a side request even with history artifacts");
        assert.equal(s5?.metadata.pluginSource, "title", "the omp title session is tagged title");
        const fwd5 = h.forwarded.at(-1)! as { tools?: { name?: string }[] };
        assert.ok(!(fwd5.tools ?? []).some((t) => t.name === "acp_status"), "the omp title's leaked tool declaration is stripped");
    } finally {
        delete process.env.BILI_ROLLOUT_EGRESS_PLANE;
        await h.close();
    }
});

test("(T) #9929 unit: classifyPluginSource priority — markers only, content never read", () => {
    const biliTools = [
        { type: "function", function: { name: "acp_status", description: "acp tool", parameters: { type: "object", properties: {} } } },
        { type: "function", function: { name: "search_context", description: "acp tool", parameters: { type: "object", properties: {} } } },
    ];
    assert.equal(classifyPluginSource({ requestAgent: "title", parsed: null }), "title", "declared side agent wins");
    assert.equal(classifyPluginSource({ requestAgent: "main", purpose: "whatever", parsed: null }), "conversation", "explicit main intent outranks purpose");
    assert.equal(classifyPluginSource({ purpose: "compaction", parsed: null }), "utility", "declared purpose is a utility");
    assert.equal(classifyPluginSource({ pluginAgent: "omp", parsed: { tools: biliTools, max_tokens: 1024 } }), "title", "omp fixed-1024 under all-bili tools is the title marker");
    assert.equal(classifyPluginSource({ pluginAgent: "omp", parsed: { tools: biliTools, max_tokens: 2048 } }), "conversation", "omp main turns carry the model max output, not 1024");
    assert.equal(classifyPluginSource({ pluginAgent: "omp", parsed: { tools: biliTools, max_tokens: 150 } }), "conversation", "starved budgets stay main turns (#546)");
    assert.equal(classifyPluginSource({ pluginAgent: "dsh", parsed: { tools: biliTools, max_tokens: 1024 } }), "conversation", "the 1024 marker is omp's contract, client-scoped");
    const withArtifacts = {
        tools: biliTools,
        max_tokens: 16384,
        messages: [
            { role: "assistant", content: null, tool_calls: [
                { id: "c1", type: "function", function: { name: "acp_status", arguments: "{}" } },
                { id: "c2", type: "function", function: { name: "search_context", arguments: "{}" } },
            ] },
        ],
    };
    assert.equal(classifyPluginSource({ pluginAgent: "omp", parsed: withArtifacts }), "conversation", "replayed acp history does not change the verdict");
    assert.equal(classifyPluginSource({ parsed: null }), "conversation", "unparseable body defaults to conversation");
    assert.equal(classifyPluginSource({ parsed: { max_tokens: 1024 } }), "conversation", "no tools array → no omp title marker");
});
