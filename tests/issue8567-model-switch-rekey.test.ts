// Regression guard for #8567 — "切换模型会导致上下文长度错误" (dsh proxy mode,
// bili 0.1.219, dsh 0.2.2-rc.5). Root cause being fixed: after a mid-session
// model switch dsh RE-PROJECTS the whole transcript, so every inbound message
// id is re-minted (content byte-identical, identity seed changed — the exact
// situation kernel's __setMessageIdSaltForTests simulates, see #3756). A fold
// block's covered ids then all read "missing", and if the resent history also
// carries dsh's compaction CHECKPOINT framing (an OLD checkpoint whose id now
// reads as fresh, defeating the #2621 novelty guard), the dsh native-compaction
// detector fires (src/server/prepare-openai.ts dsh block) → rebase →
// resetSessionCompression wipes state.blocks → every later turn forwards the
// raw history and the upstream 400s on context length.
//
// Discriminator under test (the fix): a FLAT-OR-LARGER resend is a re-key, not
// a compaction landing (#3806 measured restart re-keys at 99% and 101%
// incoming/known; #2709 real landings measured 41% and 49%). Only a resend that
// actually SHRANK may grant a native-compaction rebase
// (DSH_COMPACTION_LANDING_MAX_INCOMING_RATIO = 0.75, src/conflict-watch.ts).
//
// The fixture: real startServer on the openai lane, dsh identified persona
// (x-bili-plugin: dsh → profile.compactsClientSide), plugin-mode fold seeded
// through the /__bili/plugin/tool `compress` call with the echoed tool pair,
// then the model-switch turn: ids re-minted, `[model changed: …]` marker, model
// field switched to B, and the old checkpoint message still in the replay.
// Upstream B enforces a SMALL window (fixture-sized so CI stays cheap); the
// assertion is the real one: on the switch turn bili must still fold (no
// native-compaction rebase, block alive, compression state intact) and the
// forwarded body must fit B's window with no upstream context-400.
//
// Hermetic: local fake upstream only, no network.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";

const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), "bc-8567-rekey-"));
for (const key of ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"]) process.env[key] = testRoot;

const { startServer } = await import("../src/server.ts");
const { SessionStore, _setStoreForTest } = await import("../src/persist.ts");
const { _setForTest: setRegistryForTest } = await import("../src/registry.ts");
const { getSession } = await import("../src/session.ts");
const { defaultConfig, defaultCountTokens } = await import("acp-kernel");
const { __setMessageIdSaltForTests } = await import("acp-kernel/wire");

// dsh-compaction-basic's checkpoint framing (src/server/dsh-compaction-guard.ts
// DSH_CHECKPOINT_PREAMBLE_PREFIX / DSH_CHECKPOINT_OPEN_TAG) — the detector's
// carrier test. Angle brackets written escaped per KDD #2.
const CHECKPOINT_PREAMBLE = "This is an automatically generated checkpoint condensing an earlier span of the conversation";
const CHECKPOINT_TEXT = `${CHECKPOINT_PREAMBLE}.\n\n\x3ccompacted-summary\x3e\nChapters 1-14 of the grain-transport audit were condensed: ledger stable.\n\x3c/compacted-summary\x3e\nThe conversation continues below.`;

const MODEL_A = "deepseek-v4.1-flash";
const MODEL_B = "qwen4-35b-a3b";
const MODEL_CHANGED_MARKER = `[model changed: ${MODEL_A} -> ${MODEL_B}]`;
// Fixture-sized B window: raw replay (~37K est tokens) does NOT fit, the folded
// body (~9K) does. The incident's real numbers are 1,048,576 max vs 1,564,333
// message tokens; the shape is identical, only the scale is CI-friendly.
const WINDOW_B = 24_000;
const SUMMARY_TEXT = "Fold summary: chapters 1-14 of the grain-transport audit condensed; ledger entries stable, no anomalies recorded.";
const EARLY_FILLER_TAG = "Chapter 3-";
const TOOL_CALL_ID = "call_plug_1";
const FOLD_TOPIC = "grain-transport audit fold";
const FILLER = (seed: number, kb: number): string => {
    const para = `Chapter ${seed}: grain transport audit of the network continued without incident across all provinces. `;
    const unit = Math.ceil((kb * 1024) / para.length);
    return Array.from({ length: unit }, (_, i) => para.replace(String(seed), `${seed}-${i}`)).join("");
};

const estimateMessages = (messages: unknown): number => defaultCountTokens(JSON.stringify(messages));

const overflowBody = (limit: number, requested: number, messages: number, completion: number): string =>
    JSON.stringify({
        object: "error",
        message: `This model's maximum context length is ${limit} tokens. However, you requested ${requested} tokens (${messages} in the messages, ${completion} in the completion)`,
        type: "BadRequestError",
        param: null,
        code: 400,
    });

type FoldArgs = { content: { startId: string; endId: string; topic: string; summary: string }[] };

test("#8567 regression: model-switch id re-key must NOT be read as dsh native compaction", { timeout: 180_000 }, async () => {
    const bodies: string[] = []; // every forwarded /v1/chat/completions body
    const upstreamOverflows: string[] = []; // the issue's 400 bodies, recorded
    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            const raw = Buffer.concat(chunks).toString("utf8");
            const parsed = JSON.parse(raw) as { model?: string; messages?: unknown };
            const msgTokens = estimateMessages(parsed.messages ?? []);
            // Only B's provider enforces the small window: A's 1M lane accepts the
            // growing conversation (that is what let the incident accumulate).
            if (parsed.model === MODEL_B && msgTokens > WINDOW_B) {
                const completion = 384;
                upstreamOverflows.push(overflowBody(WINDOW_B, msgTokens + completion, msgTokens, completion));
                res.writeHead(400, { "content-type": "application/json" });
                res.end(overflowBody(WINDOW_B, msgTokens + completion, msgTokens, completion));
                return;
            }
            bodies.push(raw);
            const idx = bodies.length;
            res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
            const line = (o: unknown): void => { res.write(`data: ${JSON.stringify(o)}\n\n`); };
            // The fold tool call on the pump turn: caller supplies the args, the
            // fake model echoes them as a compress tool_use (issue2817 machinery).
            line({ id: `c_${idx}`, object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: "" } }] });
            line({ id: `c_${idx}`, object: "chat.completion.chunk", choices: [{ index: 0, delta: { reasoning_content: "" } }] });
            line({ id: `c_${idx}`, object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: `Reply ${idx}: acknowledged. ` } }] });
            line({ id: `c_${idx}`, object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 5 } });
            res.write("data: [DONE]\n\n");
            res.end();
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;

    _setStoreForTest(new SessionStore({ enabled: false }));
    setRegistryForTest({});
    const proxy = await startServer({
        port: 0, host: "127.0.0.1", upstream: "http://127.0.0.1",
        routes: { [`http://127.0.0.1:${upstreamPort}`]: { models: { [MODEL_A]: { context: 1_048_576 }, [MODEL_B]: { context: WINDOW_B } } } },
        // Turn 1 runs under A's 1M declared window (the incident's DeepSeek lane);
        // B's smaller window enters only via the upstream's enforcement — bili's
        // own preflight must not pre-fold this fixture (the incident's payload was
        // forwarded, it WAS rejected upstream).
        modelContextLimit: 1_048_576,
        kernelConfig: defaultConfig(1_048_576),
        compress: { injectTool: true, injectNudge: false },
        sessionHeader: "x-acp-session",
        log: false, debug: false, passthrough: false, autoUpdate: false,
        mitm: { enabled: false, domains: [] },
        compat: { roles: {} }, streamErrorShape: "protocol", passthroughSource: null, autoRestartOnUpdate: false, updateTag: "latest", advisoryCheck: false, releaseNotesCheck: false,
    } as unknown as import("../src/config.ts").ProxyOptions);
    await once(proxy, "listening");
    const proxyPort = (proxy.address() as { port: number }).port;
    const url = `http://127.0.0.1:${proxyPort}/bili/http://127.0.0.1:${upstreamPort}/v1/chat/completions`;
    const CONV = "session-8567-model-switch-rekey";
    const headers = { "content-type": "application/json", "x-bili-plugin": "dsh", "x-bili-plugin-conversation": CONV };

    // Logical conversation: the OLD dsh checkpoint (as a landed compaction left
    // it in the client's transcript) followed by the agent turns after it.
    // The pair keeps its historical position when the fold lands.
    type Item = { role: "user" | "assistant"; text: string } | { pair: "call" } | { pair: "result" };
    const hist: Item[] = [{ role: "user", text: CHECKPOINT_TEXT }];
    let pair: { args: FoldArgs; result: string } | null = null;
    let foldArgs: FoldArgs | null = null;
    const render = (model: string): Record<string, unknown> => {
        const messages: unknown[] = [{ role: "system", content: "You are DeepSeek Harness, the main coding agent." }];
        for (const it of hist) {
            if ("pair" in it) {
                if (it.pair === "call") messages.push({ role: "assistant", content: null, tool_calls: [{ id: TOOL_CALL_ID, type: "function", function: { name: "compress", arguments: JSON.stringify(pair!.args) } }] });
                else messages.push({ role: "tool", tool_call_id: TOOL_CALL_ID, content: pair!.result });
            } else messages.push({ role: it.role, content: it.text });
        }
        return { model, stream: true, messages };
    };
    const post = async (model: string): Promise<{ status: number; body: string }> => {
        const r = await fetch(url, { method: "POST", headers, body: JSON.stringify(render(model)) });
        return { status: r.status, body: await r.text() };
    };

    const TURNS = 18;
    const FOLD_KB = 8;
    try {
        // Phase 1 — turns under model A, with the checkpoint already in history.
        // The checkpoint id is KNOWN after turn 1; the #2621 novelty guard is what
        // keeps the detector quiet on every pre-switch turn.
        for (let t = 1; t <= TURNS; t++) {
            hist.push({ role: "user", text: `Turn ${t}: audit chapter ${t}. ` + FILLER(t, FOLD_KB) });
            const r = await post(MODEL_A);
            assert.equal(r.status, 200, `turn ${t}: ${r.body.slice(0, 300)}`);
            hist.push({ role: "assistant", text: `Reply about chapter ${t}: acknowledged. ` });
        }
        const sess = getSession(CONV)!;
        assert.ok(sess, "dsh-identified persona session exists");

        // Phase 2 — the client runs `compress` via the plugin tool API (the same
        // endpoint the dsh host calls); refs m00001.. are the rendered transcript.
        // Fold the checkpoint + turns 1-14 (the big head) — well over the #2432
        // 8-minimum if the detector ever looks at coverage.
        const endTurn = 14;
        const endRef = `m${String(2 + (endTurn - 1) * 2).padStart(5, "0")}`; // turn endTurn's user message
        foldArgs = { content: [{ startId: "m00001", endId: endRef, topic: FOLD_TOPIC, summary: SUMMARY_TEXT }] };
        const toolResp = await fetch(`http://127.0.0.1:${proxyPort}/__bili/plugin/tool`, {
            method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({ conversationId: CONV, tool: "compress", args: foldArgs }),
        });
        assert.equal(toolResp.status, 200);
        const toolJson = (await toolResp.json()) as { ok: boolean; result: string };
        assert.equal(toolJson.ok, true, `compress tool API failed: ${toolJson.result}`);
        assert.ok(!/FAILED/i.test(toolJson.result), `compress tool reported failure: ${toolJson.result}`);
        pair = { args: foldArgs, result: toolJson.result };
        hist.push({ pair: "call" }, { pair: "result" });
        // A turn AFTER the pair so the fold is committed / rendered.
        hist.push({ role: "user", text: "Post-fold: continue the audit with the remaining chapters." });
        const postFoldResp = await post(MODEL_A);
        assert.equal(postFoldResp.status, 200, postFoldResp.body.slice(0, 200));
        hist.push({ role: "assistant", text: "Post-fold reply: acknowledged." });
        const afterFold = bodies[bodies.length - 1]!;
        assert.ok(!afterFold.includes(EARLY_FILLER_TAG), "covered head content is folded away on the pre-switch turn");
        assert.ok(afterFold.includes(SUMMARY_TEXT), "fold summary rendered pre-switch");
        assert.ok(sess.state.blocks.some((b) => b.active), "fold block active");

        // Phase 3 — THE MODEL SWITCH. dsh re-projects the transcript: same
        // content, every identity re-minted (kernel #3756 salt = the codec/identity
        // upgrade analogue of dsh's re-projection), a `[model changed: …]`
        // synthetic user marker appended, model field switched to B. The OLD
        // checkpoint is still in the replay — its id now reads as FRESH.
        const blocksBeforeSwitch = sess.state.blocks.filter((b) => b.active).map((b) => b.blockId);
        const compressionBefore = sess.state.stats?.compressionCount;
        __setMessageIdSaltForTests("dsh-reproject-8567");
        hist.push({ role: "user", text: MODEL_CHANGED_MARKER });
        hist.push({ role: "user", text: "Switch turn: summarize the remaining chapters under the new model." });
        const switchResp = await post(MODEL_B);
        if (process.env.DBG8567) {
            const s3 = getSession(CONV)!;
            console.log("DBG conflicts:", JSON.stringify(s3.metadata.conflictEvents ?? []));
            console.log("DBG blocks:", s3.state.blocks.map((b) => ({ id: b.blockId, active: b.active, covers: (b.effectiveMessageIds ?? []).length })));
            console.log("DBG compressionCount:", s3.state.stats?.compressionCount, "preflightRuns:", s3.stats.preflightRuns);
            console.log("DBG forwardedTokens:", estimateMessages((JSON.parse(bodies[bodies.length - 1]!) as { messages: unknown }).messages));
            console.log("DBG lastKnown:", (s3.state.messageRefs.byRaw ? Object.keys(s3.state.messageRefs.byRaw).length : 0));
        }
        // Failure metric: the way the issue is worded, "context length 400" must be
        // what happens without the fix; with it, bili keeps folding.
        assert.equal(switchResp.status, 200, `model-switch turn must not reach the upstream as an oversized raw replay: status ${switchResp.status}`);
        assert.equal(upstreamOverflows.length, 0, `upstream recorded context-overflow 400(s): ${upstreamOverflows[0]?.slice(0, 200) ?? ""}`);

        // The forwarded body on the switch turn must fit B's window (fixture
        // window, checked exactly as the upstream would).
        const lastForwarded = bodies[bodies.length - 1]!;
        const forwardedTokens = estimateMessages((JSON.parse(lastForwarded) as { messages: unknown }).messages);
        assert.ok(forwardedTokens <= WINDOW_B, `switch-turn outbound is ${forwardedTokens} tokens, over B's window ${WINDOW_B} (raw history replayed)`);

        // THE fix assertion: the re-key is not a compaction landing — the session
        // keeps its compressed state and does NOT record a native-compaction rebase.
        const sess2 = getSession(CONV)!;
        const conflicts = ((sess2.metadata.conflictEvents ?? []) as { kind: string; detail: string }[]);
        assert.equal(conflicts.filter((c) => c.kind === "native-compaction").length, 0, `bili read the re-key as dsh native compaction: ${conflicts.find((c) => c.kind === "native-compaction")?.detail ?? ""}`);
        assert.deepEqual(sess2.state.blocks.filter((b) => b.active).map((b) => b.blockId), blocksBeforeSwitch, "fold block must survive the model-switch re-key (master: resetSessionCompression wipes it)");
        assert.equal(sess2.state.stats?.compressionCount, compressionBefore, "compression accounting must survive the switch");
        // And the folded render must still be what reaches the upstream.
        assert.ok(!lastForwarded.includes(EARLY_FILLER_TAG), "covered head content must stay folded on the switch turn");
        assert.ok(lastForwarded.includes(SUMMARY_TEXT), "fold summary must still render on the switch turn");
    } finally {
        __setMessageIdSaltForTests(null);
        proxy.close();
        proxy.closeIdleConnections?.();
        upstream.close();
        upstream.closeIdleConnections?.();
    }
});

test.after(() => fs.rmSync(testRoot, { recursive: true, force: true }));
