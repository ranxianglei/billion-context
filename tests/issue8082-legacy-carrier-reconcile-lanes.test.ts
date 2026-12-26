// #8082: folds recorded before #8072 carry a synthetic `plugin_<ts>` id. The repair
// (reconcilePluginFoldCallIds: a unique active block range + ONE resent compress call quoting it +
// that call's receipt naming the block) was wired into the Responses lane only, so chat
// completions (opencode, dsh), anthropic (Claude Code) and google sessions kept sending every
// legacy summary twice — anchor + the call's arguments — until the session ended. Real proxy, one
// fake upstream answering all three dialects; the test plays a pre-#8072 host: it executes the
// compress call through the plugin tool endpoint WITHOUT a tool-call id and resends the pair.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { defaultConfig } from "acp-kernel";
import { ACP_TOOLS_OPENAI } from "../src/compress-tool.ts";
import { startServer } from "../src/server.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import type { ProxyOptions } from "../src/config.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";

type Msg = Record<string, unknown>;
type Wire = "chat" | "anthropic" | "google";
type Turn =
    | { kind: "system"; text: string }
    | { kind: "user"; text: string }
    | { kind: "assistant"; text: string }
    | { kind: "call"; id: string; text: string }
    | { kind: "result"; id: string; text: string };

const MARKER = "SUMMARYMARKER8082";
const ANCHOR = "[Compressed conversation section]";
const CALL_ID = "call_legacy_8082";
const RANGE = "m00001–m00003 setup questions";
const SUMMARY = `${MARKER} the user asked two setup questions; both were answered, nothing was decided.`;
const ARGS = { content: `${RANGE}\n${SUMMARY}` };
const ARGS_STR = JSON.stringify(ARGS);
// executed with one byte the proxy never streamed: no outbound witness can vouch for this call (#8078)
const LEGACY_ARGS = { content: `${RANGE}\n${SUMMARY} ` };
const FILLER = Array.from({ length: 120 }, (_, i) => `Paragraph ${i}: the build pipeline ran cleanly and the integration suite reported no regressions across all four regions. `).join("");
const READ = { type: "function", function: { name: "read", description: "read a file", parameters: { type: "object", properties: { path: { type: "string" } } } } } as const;

const rmrf = (p: string): void => { fs.rmSync(p, { recursive: true, force: true }); };

function render(wire: Wire, turns: Turn[], model: string): { path: string; body: Msg } {
    const functions = [...ACP_TOOLS_OPENAI as unknown as Array<{ type: "function"; function: { name: string; description: string; parameters: unknown } }>, READ];
    const messages: Msg[] = [];
    const contents: Msg[] = [];
    let system = "";
    for (const turn of turns) {
        if (turn.kind === "system") {
            system = turn.text;
        } else if (wire === "chat") {
            if (turn.kind === "user") messages.push({ role: "user", content: turn.text });
            else if (turn.kind === "assistant") messages.push({ role: "assistant", content: turn.text });
            else if (turn.kind === "call") messages.push({ role: "assistant", content: null, tool_calls: [{ id: turn.id, type: "function", function: { name: "compress", arguments: turn.text } }] });
            else messages.push({ role: "tool", tool_call_id: turn.id, content: turn.text });
        } else if (wire === "anthropic") {
            if (turn.kind === "user") messages.push({ role: "user", content: [{ type: "text", text: turn.text }] });
            else if (turn.kind === "assistant") messages.push({ role: "assistant", content: [{ type: "text", text: turn.text }] });
            else if (turn.kind === "call") messages.push({ role: "assistant", content: [{ type: "tool_use", id: turn.id, name: "compress", input: JSON.parse(turn.text) as object }] });
            else messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: turn.id, content: turn.text }] });
        } else {
            if (turn.kind === "user") contents.push({ role: "user", parts: [{ text: turn.text }] });
            else if (turn.kind === "assistant") contents.push({ role: "model", parts: [{ text: turn.text }] });
            else if (turn.kind === "call") contents.push({ role: "model", parts: [{ functionCall: { name: "compress", args: JSON.parse(turn.text) as object } }] });
            else contents.push({ role: "user", parts: [{ functionResponse: { name: "compress", response: { output: turn.text } } }] });
        }
    }
    if (wire === "chat") return { path: "/v1/chat/completions", body: { model, stream: false, messages, tools: functions } };
    if (wire === "anthropic") {
        const tools = functions.map((f) => ({ name: f.function.name, description: f.function.description, input_schema: f.function.parameters }));
        return { path: "/v1/messages", body: { model, max_tokens: 1024, stream: false, system, messages, tools } };
    }
    const declarations = functions.map((f) => ({ name: f.function.name, description: f.function.description, parameters: f.function.parameters }));
    return { path: "/v1beta/models/gemini-test:generateContent", body: { contents, tools: [{ functionDeclarations: declarations }], systemInstruction: { parts: [{ text: system }] } } };
}

// carriers = everything but the tool results (the receipts quote a summary preview; they never carry it)
function carriers(wire: Wire, body: Msg): string[] {
    if (wire === "chat") return (body.messages as Msg[]).filter((m) => m.role !== "tool").map((m) => JSON.stringify(m));
    if (wire === "anthropic") return (body.messages as Msg[]).map((m) => JSON.stringify({ role: m.role, content: (m.content as unknown[]).filter((p) => (p as { type?: string }).type !== "tool_result") }));
    return (body.contents as Msg[]).map((c) => JSON.stringify({ role: c.role, parts: (c.parts as unknown[]).filter((p) => (p as { functionResponse?: unknown }).functionResponse === undefined) }));
}

const withMarker = (texts: string[]): string[] => texts.filter((s) => s.includes(MARKER));
const show = (texts: string[]): string => texts.join("\n---\n").slice(0, 1500);

test("#8082: a legacy fold (synthetic id) whose compress call the host resends is sent once — on every plugin lane", { timeout: 180_000 }, async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "i8082-lanes-"));
    process.env.XDG_STATE_HOME = tmp;
    process.env.XDG_CACHE_HOME = tmp;
    process.env.XDG_DATA_HOME = tmp;
    process.env.XDG_CONFIG_HOME = tmp;
    delete process.env.ACP_DUMP_BODY;
    // #9434 "no store, no plane" is fail-loud: this test exercises the #8082 legacy
    // fold-reconcile path, not the egress plane, and runs against a store-less
    // SessionStore ({ enabled: false }). With the plane gated ON that combination is
    // a detectable misconfiguration and now throws by design, so run the reconcile
    // logic with the plane explicitly OFF (refs then come from the counter path,
    // m00001..m00003, exactly as before the egress plane existed).
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "0";

    let proxy: http.Server | undefined;
    let upstream: http.Server | undefined;
    const closeServer = (s: http.Server | undefined): Promise<void> => s ? new Promise<void>((resolve, reject) => {
        s.closeAllConnections?.();
        s.close((e) => (e ? reject(e) : resolve()));
    }) : Promise.resolve();

    try {
        const captured = new Map<string, Msg[]>();
        upstream = http.createServer((req, res) => {
            const chunks: Buffer[] = [];
            req.on("data", (c: Buffer) => chunks.push(c));
            req.on("end", () => {
                const raw = Buffer.concat(chunks).toString("utf8");
                const wire: Wire = req.url?.includes("/chat/completions") ? "chat" : req.url?.includes("/v1/messages") ? "anthropic" : "google";
                const body = JSON.parse(raw) as Msg;
                captured.set(wire, [...(captured.get(wire) ?? []), body]);
                // the model compresses once the user asked for it, and only while that call is unanswered
                const compressNow = raw.includes("COMPRESS_NOW") && !raw.includes("[Compressed ");
                let payload: Msg;
                if (wire === "chat") {
                    payload = { id: "resp_1", object: "chat.completion", created: 1, model: "gpt-test", choices: [{ index: 0, finish_reason: compressNow ? "tool_calls" : "stop", message: compressNow ? { role: "assistant", content: null, tool_calls: [{ id: CALL_ID, type: "function", function: { name: "compress", arguments: ARGS_STR } }] } : { role: "assistant", content: "ok" } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } };
                } else if (wire === "anthropic") {
                    payload = { id: "msg_1", type: "message", role: "assistant", model: "claude-test", stop_sequence: null, stop_reason: compressNow ? "tool_use" : "end_turn", content: compressNow ? [{ type: "tool_use", id: CALL_ID, name: "compress", input: ARGS }] : [{ type: "text", text: "ok" }], usage: { input_tokens: 1, output_tokens: 1 } };
                } else {
                    payload = { candidates: [{ index: 0, finishReason: "STOP", content: { role: "model", parts: compressNow ? [{ functionCall: { name: "compress", args: ARGS } }] : [{ text: "ok" }] } }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 } };
                }
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify(payload));
            });
        });
        upstream.listen(0, "127.0.0.1");
        await once(upstream, "listening");
        const upstreamPort = (upstream.address() as { port: number }).port;

        _setStoreForTest(new SessionStore({ enabled: false }));
        setRegistryForTest({});
        const opts: ProxyOptions = {
            port: 0, host: "127.0.0.1", upstream: "http://127.0.0.1",
            routes: { [`http://127.0.0.1:${upstreamPort}`]: { models: { "gpt-test": { context: 200_000 }, "claude-test": { context: 200_000 }, "gemini-test": { context: 200_000 } } } },
            modelContextLimit: 200_000, kernelConfig: defaultConfig(200_000),
            compress: { injectTool: true, injectNudge: true, preserveRecentTokens: 0 },
            promptCache: { routing: "auto" }, sessionHeader: "x-acp-session",
            log: false, debug: false, passthrough: false,
            autoUpdate: false, autoRestartOnUpdate: false, updateTag: "latest", streamErrorShape: "protocol", passthroughSource: null,
            advisoryCheck: false, releaseNotesCheck: false, compat: { roles: {} }, mitm: { enabled: false, domains: [] },
        };
        proxy = await startServer(opts);
        await once(proxy, "listening");
        const proxyOrigin = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;

        const playLegacyHost = async (wire: Wire, conv: string, resendPair: boolean, cloneId?: string): Promise<Msg> => {
            const model = wire === "chat" ? "gpt-test" : wire === "anthropic" ? "claude-test" : "gemini-test";
            const headers: Record<string, string> = { "content-type": "application/json", "x-bili-plugin": "test-agent", "x-bili-plugin-conversation": conv };
            // m00001–m00003 = u1, a1, u2; the later turns keep the range outside the protected recent zone (last 3 messages)
            const turns: Turn[] = [{ kind: "system", text: "You are a helpful assistant. #8082 lane test." }];
            const post = async (): Promise<void> => {
                const { path, body } = render(wire, turns, model);
                const r = await fetch(`${proxyOrigin}/bili/http://127.0.0.1:${upstreamPort}${path}`, { method: "POST", headers, body: JSON.stringify(body) });
                const raw = await r.text();
                assert.ok(r.ok, `${wire}/${conv}: HTTP ${r.status}: ${raw.slice(0, 300)}`);
            };
            const before = captured.get(wire)?.length ?? 0;
            const ask = async (text: string): Promise<void> => { turns.push({ kind: "user", text }, { kind: "assistant", text: "ok" }); await post(); };
            await ask(`first question ${FILLER}`);
            await ask(`second question ${FILLER}`);
            await ask("third question: is the build green?");
            turns.push({ kind: "user", text: "COMPRESS_NOW: fold the two setup questions, then continue." });
            await post();
            // the pre-#8072 host: no tool-call id on the plugin tool call
            const r = await fetch(`${proxyOrigin}/__bili/plugin/tool`, {
                method: "POST", headers: { "content-type": "application/json" },
                body: JSON.stringify({ conversationId: conv, tool: "compress", args: LEGACY_ARGS, nativeCaller: true }),
            });
            const toolRaw = await r.text();
            const tool = JSON.parse(toolRaw) as { ok: boolean; result?: string };
            assert.ok(r.ok && tool.ok, `${wire}/${conv}: the fold was not applied: ${toolRaw.slice(0, 300)}`);
            assert.match(tool.result ?? "", /Compressed m00001–m00003 → 1 block/, `${wire}/${conv}: unexpected receipt`);
            if (resendPair) {
                turns.push({ kind: "call", id: CALL_ID, text: ARGS_STR }, { kind: "result", id: CALL_ID, text: tool.result ?? "" });
                if (cloneId !== undefined) turns.push({ kind: "call", id: cloneId, text: ARGS_STR }, { kind: "result", id: cloneId, text: tool.result ?? "" });
            }
            turns.push({ kind: "user", text: "continue" });
            await post();
            const all = captured.get(wire) ?? [];
            assert.equal(all.length, before + 5, `${wire}/${conv}: expected five upstream requests`);
            return all[all.length - 1]!;
        };

        for (const wire of ["chat", "anthropic", "google"] as const) {
            await t.test(`${wire} wire: legacy record + the resent pair → the resent call is the only carrier`, async () => {
                const body = await playLegacyHost(wire, `i8082-${wire}`, true);
                const found = withMarker(carriers(wire, body));
                assert.equal(found.length, 1, `${wire}: expected the summary once, saw ${found.length}:\n${show(found)}`);
                assert.ok(!found[0]!.includes(ANCHOR), `${wire}: the kernel anchor is still on the wire:\n${found[0]!.slice(0, 300)}`);
                assert.ok(found[0]!.includes("compress"), `${wire}: the resent compress call is not the carrier`);
                if (wire !== "google") assert.ok(found[0]!.includes(CALL_ID), `${wire}: the resent compress call is not the carrier`);
            });
        }

        await t.test("negative: the host no longer resends the pair → the anchor stays as the only carrier", async () => {
            const body = await playLegacyHost("chat", "i8082-no-pair", false);
            const found = withMarker(carriers("chat", body));
            assert.equal(found.length, 1, `expected the summary once, saw ${found.length}`);
            assert.ok(found[0]!.includes(ANCHOR), `without the call on the wire the kernel anchor must carry the summary:\n${found[0]!.slice(0, 300)}`);
        });

        await t.test("negative: two resent calls quote the same range → nothing is guessed, the record is left alone", async () => {
            const body = await playLegacyHost("chat", "i8082-ambiguous", true, "call_clone_8082");
            const found = withMarker(carriers("chat", body));
            assert.equal(found.length, 3, `expected the anchor and both calls, saw ${found.length}:\n${show(found)}`);
            assert.ok(found.some((c) => c.includes(ANCHOR)), "an ambiguous history must keep the kernel anchor");
            assert.ok(found.some((c) => c.includes(CALL_ID)) && found.some((c) => c.includes("call_clone_8082")), "both resent calls must stay untouched");
        });
    } finally {
        await closeServer(proxy);
        await closeServer(upstream);
        rmrf(tmp);
    }
});
