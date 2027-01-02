import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";

// #9538: this suite exercises the legacy lane (session store disabled), but the
// egress plane is ON by default (KDD #25) — without this pin the egress gate
// refuses every harness request with 500 egress_store_missing. Pin the plane
// OFF per the KDD #25 convention (precedent: tests/provider-protocol.test.ts).
process.env.BILI_ROLLOUT_EGRESS_PLANE = "0";

import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig } from "acp-kernel";
import { startServer } from "../src/server.ts";
import type { ProxyOptions } from "../src/config.ts";
import { SessionStore, _setStoreForTest, _resetStoreForTest } from "../src/persist.ts";
import { _resetPluginStateForTest } from "../src/plugin.ts";
import { _resetSessionsForTest } from "../src/session.ts";
import { _setForTest } from "../src/registry.ts";
import { resetToolRingForTest } from "../src/tool-ring.ts";
import { closeServers } from "./server-close-guard.ts";

// #3417 lane-decisions truth table (characterization pass): pin the CURRENT
// compress-surface behavior (standing prompt + nudge) per lane across all four
// wires BEFORE extracting the lane-decisions module. Rows:
//   - omp plugin (control): surface kept
//   - dsh plugin, no tools on the wire (#3177 shape): surface dropped
//   - dsh plugin, compress declared on the wire (#3401 shape): fixed — kept
//     (the bug) — this row is pinned as-is and flips in the fix commit
//   - dsh plugin, only acp_status on the wire: dropped (named-tool precision
//     target — today trivially dropped, post-fix still dropped for the right
//     reason: the nudge names compress, which is NOT on the wire)
//   - #3617-D completion: every profile's host-scoped default exercised via
//     the real prepare chain (pi/opencode not scoped → kept; omp single
//     regular tool ignored → kept), plus the proxy-mode structural-on control,
//     plus the EMERGENCY override pair (#3461 guardrail): taught usage 45k/64k
//     = 70% sits between the host escalation line (0.7) and the kernel
//     over-limit line (0.75), so the kernel declines on cadence (fresh
//     session, growth 0 < floor) while ≥5K of executable mass stays above
//     minPressureBenefit — the override must inject where the surface is
//     reachable and must NOT punch through an unreachable dsh tool table.
//
// The nudge arms deterministically: usage reports 50k against a 64k
// operator-declared window (78%) with a compressible history outside the
// protected recent zone (same recipe as plugin-nudge-injection.test.ts).

process.env.NODE_ENV = "test";
// #9538: run the matrix on the egress plane with a REAL enabled store instead of
// pinning BILI_ROLLOUT_EGRESS_PLANE=0. The plane's identity/ref machinery needs
// the op-log backend (#9434 "no store, no plane"), so the store must be unified
// full (env tier wins over any config file). Pinning the plane off would hide
// every plane-dependent path from this matrix.
process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_TEST_FORCE_FULL_DDL = "1";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";

const root = mkdtempSync(join(tmpdir(), "bili-lane-matrix-"));
test.after(() => rmSync(root, { recursive: true, force: true }));
for (const key of ["HOME", "APPHOME", "HERMES_HOME", "XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"]) process.env[key] = root;

type Wire = "anthropic" | "openai" | "responses" | "google";
// "proxy" = no x-bili-plugin header at all (plain client; bili injects its own tools).
type Lane = "omp" | "dsh" | "pi" | "opencode" | "zcode" | "proxy";

interface RowOutcome {
    nudge: boolean;
    standingPrompt: boolean;
}

// Differential marker for the FULL standing compress prompt (9.7KB with the
// tool surface) vs the tags-only fallback (508B — carries ACP TAGS but no tool
// surface): "acp_status" appears only in the full prompt (verified against
// buildCompressSystemPrompt vs buildAcpTagsOnlyPrompt).
const STANDING_MARKER = "acp_status";

/** Parse the stamped anchor rid back out of a reply. Each wire carries it on a
 *  REASONING channel: chat → reasoning_content, anthropic → thinking block,
 *  responses → reasoning summary item, google → a thought part (#9470). */
function parseReplyAnchor(wire: Wire, text: string): string | null {
    let j: any;
    try { j = JSON.parse(text); } catch { return null; }
    const ridOf = (t: string): number | null => {
        const m = /<bili-anchor rid="(\d+)"><\/bili-anchor>/.exec(t);
        return m ? Number(m[1]) : null;
    };
    if (wire === "anthropic") {
        for (const c of j.content ?? []) if (c?.type === "thinking") { const r = ridOf(c.thinking); if (r !== null) return String(r); }
        return null;
    }
    if (wire === "responses") {
        for (const item of j.output ?? []) if (item?.type === "reasoning")
            for (const sm of item.summary ?? []) { const r = ridOf(sm.text); if (r !== null) return String(r); }
        return null;
    }
    if (wire === "google") {
        for (const part of j?.candidates?.[0]?.content?.parts ?? []) if (part?.thought === true) { const r = ridOf(part.text ?? ""); if (r !== null) return String(r); }
        return null;
    }
    const r = ridOf(j.choices?.[0]?.message?.reasoning_content ?? "");
    return r === null ? null : String(r);
}

/** Echo the server-issued anchor onto the LAST server-reply element of a request
 *  body — the warm-resend identity channel #9633 requires (a full resend without
 *  it is refused against a non-empty ledger). */
function withEchoAnchor(body: Record<string, unknown>, wire: Wire, anchor: string): void {
    const tag = `<bili-anchor rid="${anchor}"></bili-anchor>`;
    const lastReply = <T extends { role?: string }>(arr: T[] | undefined, role: string): T | undefined => {
        for (let i = (arr?.length ?? 0) - 1; i >= 0; i--) if (arr![i]!.role === role) return arr![i];
        return undefined;
    };
    if (wire === "google") {
        const el = lastReply(body["contents"] as { role?: string; parts?: { text?: string; thought?: boolean }[] }[], "model");
        assert.ok(el, "withEchoAnchor: google body has no model element");
        (el!.parts ??= []).push({ text: tag, thought: true });
        return;
    }
    if (wire === "responses") {
        const el = lastReply(body["input"] as { role?: string; content?: unknown }[], "assistant");
        assert.ok(el, "withEchoAnchor: responses body has no assistant element");
        if (Array.isArray(el!.content)) (el!.content as { text?: string }[]).push({ text: tag });
        else el!.content = String(el!.content ?? "") + " " + tag;
        return;
    }
    const el = lastReply(body["messages"] as { role?: string; content?: unknown }[], "assistant");
    assert.ok(el, "withEchoAnchor: body has no assistant element");
    el!.content = String(el!.content ?? "") + " " + tag;
}

function wireTools(wire: Wire, names: string[]): unknown {
    if (wire === "openai") return names.map((name) => ({ type: "function", function: { name, description: "d", parameters: { type: "object", properties: {} } } }));
    if (wire === "google") return [{ functionDeclarations: names.map((name) => ({ name, description: "d", parameters: { type: "object", properties: {} } })) }];
    return names.map((name) => ({ name, description: "d", input_schema: { type: "object", properties: {} } })); // anthropic + responses
}

// 29-message history (plugin-nudge-injection recipe): long compressible text
// outside the preserve zone + filler past preserveRecentMessages/Tokens.
function historyTexts(): string[] {
    const out: string[] = ["hello", "ok", "continue", "y".repeat(20_000)];
    for (let i = 1; i <= 12; i++) {
        out.push(`q${i} ` + "f".repeat(997));
        out.push(`a${i} ` + "e".repeat(997));
    }
    out.push("now summarize");
    return out;
}

// teachTokens: what the fake upstream REPORTS as input_tokens on every reply.
// The loop adopts it as the next turn's tokenCount (usage-grade baseline), so
// this is how each row dials context usage against the 64k declared window.

async function harness(wire: Wire, lane: Lane, toolNames: string[], injectTool = true, teachTokens = 50_000, location: "top" | "additional" = "top") {
    // Windows CI flake class (seen on runners, not on dev VMs): listen(0)
    // occasionally lands in an OS-reserved/excluded port range and emits
    // "error" (EACCES/EADDRINUSE) instead of "listening". events.once(
    // server, "listening") REJECTS on error, so surface that as a bounded
    // retry instead of letting a failed listen strand the test promise
    // ("Promise resolution is still pending but the event loop has already
    // resolved" — #3490 windows shards).
    const listenWithRetry = async (server: http.Server) => {
        for (let attempt = 1; ; attempt++) {
            try {
                server.listen(0, "127.0.0.1");
                await once(server, "listening");
                return;
            } catch (err) {
                const code = (err as NodeJS.ErrnoException).code;
                if (attempt >= 5 || (code !== "EACCES" && code !== "EADDRINUSE")) throw err;
                await new Promise((r) => setTimeout(r, 25 * attempt));
            }
        }
    };
    _resetSessionsForTest();
    _resetPluginStateForTest();
    resetToolRingForTest();
    _setForTest({});
    // A fresh DB per case: rows reuse the same x-acp-session header across wires,
    // so a shared directory would leak ledger state between tests.
    const storeDir = mkdtempSync(join(root, "sess-"));
    const store = new SessionStore({ dir: join(storeDir, "sessions"), enabled: true, debounceMs: 0 });
    _setStoreForTest(store);
    const forwarded: Record<string, unknown>[] = [];
    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", () => {
            forwarded.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
            res.writeHead(200, { "content-type": "application/json" });
            const bodies = {
                anthropic: { id: "msg_fixture", role: "assistant", content: [{ type: "text", text: "answer" }], usage: { input_tokens: teachTokens, output_tokens: 10 } },
                openai: { id: "chat_fixture", choices: [{ message: { role: "assistant", content: "answer" }, finish_reason: "stop" }], usage: { prompt_tokens: teachTokens, completion_tokens: 10 } },
                responses: { id: "resp_fixture", object: "response", status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "answer" }] }], usage: { input_tokens: teachTokens, output_tokens: 10 } },
                google: { candidates: [{ content: { role: "model", parts: [{ text: "answer" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: teachTokens, candidatesTokenCount: 10 } },
            };
            res.end(JSON.stringify(bodies[wire]));
        });
    });
    upstream.listen(0, "127.0.0.1");
    await listenWithRetry(upstream);
    const addr = upstream.address();
    assert(addr && typeof addr === "object");
    const upstreamUrl = `http://127.0.0.1:${addr.port}`;
    const proxy = await startServer({
        port: 0, host: "127.0.0.1", upstream: upstreamUrl,
        routes: { [upstreamUrl]: { models: { "model-test": { context: 64_000 } } } },
        modelContextLimit: 200_000, kernelConfig: defaultConfig(200_000),
        compress: { injectTool, injectNudge: true },
        promptCache: { routing: "auto" }, sessionHeader: "x-acp-session",
        log: false, debug: false, passthrough: false, autoUpdate: false,
        mitm: { enabled: false, domains: [] },
    } as ProxyOptions);
    await once(proxy, "listening");
    const paddr = proxy.address();
    assert(paddr && typeof paddr === "object");
    const origin = `http://127.0.0.1:${paddr.port}`;

    const buildBody = (texts: string[]) => {
        const roles = texts.map((_, i) => (i % 2 === 0 ? "user" : "assistant"));
        if (wire === "google") {
            return {
                contents: texts.map((text, i) => ({ role: i % 2 === 0 ? "user" : "model", parts: [{ text }] })),
                ...(toolNames.length > 0 ? { tools: wireTools("google", toolNames) } : {}),
                generationConfig: { maxOutputTokens: 1024 },
            };
        }
        if (wire === "responses") {
            const items = texts.map((text, i) => ({ role: roles[i], content: [{ type: i % 2 === 0 ? "input_text" : "output_text", text }] }));
            // #5527: Codex-shaped hosts (DSH pi-ai codex path) declare the model-visible
            // tools in an input[] preamble item and send NO top-level `tools` (issue shape).
            const preamble = toolNames.length > 0 && location === "additional"
                ? [{ type: "additional_tools", role: "developer", tools: wireTools("responses", toolNames) }]
                : [];
            return {
                model: "model-test",
                input: [...preamble, ...items],
                ...(toolNames.length > 0 && location !== "additional" ? { tools: wireTools("responses", toolNames) } : {}),
                max_output_tokens: 1024, stream: false,
            };
        }
        return {
            model: "model-test",
            messages: texts.map((text, i) => ({ role: roles[i], content: text })),
            ...(toolNames.length > 0 ? { tools: wireTools(wire, toolNames) } : {}),
            max_tokens: 64_000, stream: false,
        };
    };
    const endpoint = wire === "anthropic" ? "/v1/messages" : wire === "openai" ? "/v1/chat/completions" : wire === "responses" ? "/v1/responses" : "/v1beta/models/model-test:generateContent";
    const send = async (texts: string[], opts?: { headerless?: boolean; anchor?: string }) => {
        const body = buildBody(texts);
        if (opts?.anchor !== undefined) withEchoAnchor(body, wire, opts.anchor);
        const r = await fetch(`${origin}/bili/${upstreamUrl}${endpoint}`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-acp-session": `lane-${lane}-${toolNames.join("-") || "notools"}`, ...(lane === "proxy" || opts?.headerless ? {} : { "x-bili-plugin": lane }) },
            body: JSON.stringify(body),
        });
        const bodyText = await r.text();
        assert.equal(r.status, 200, bodyText);
        return bodyText;
    };
    const close = async () => {
        _resetStoreForTest();
        await closeServers([proxy, upstream], "lane-decisions harness");
    };
    return { send, forwarded, close };
}

function outcome(wire: Wire, sentCount: number, forwarded: Record<string, unknown>): RowOutcome {
    // The nudge is an appended trailing USER message with long guidance text;
    // the client's own last turn is a short "now summarize". The standing
    // prompt adds a leading system/instructions entry, so count-based detection
    // is unreliable across wires — detect by shape.
    if (wire === "openai" || wire === "anthropic") {
        const msgs = (forwarded["messages"] ?? []) as { role?: string; content?: unknown }[];
        const last = msgs[msgs.length - 1];
        const lastText = typeof last?.content === "string" ? last.content : JSON.stringify(last?.content ?? "");
        const nudge = last?.role === "user" && lastText.length > 200;
        let sys = "";
        if (wire === "openai") {
            const first = msgs[0] as { role?: string; content?: unknown } | undefined;
            sys = first?.role === "system" ? String(first.content ?? "") : "";
        } else {
            const s = forwarded["system"];
            sys = typeof s === "string" ? s : JSON.stringify(s ?? "");
        }
        return { nudge, standingPrompt: sys.includes(STANDING_MARKER) };
    }
    if (wire === "responses") {
        const items = (forwarded["input"] ?? []) as { role?: string; content?: unknown }[];
        const last = items[items.length - 1];
        const lastText = JSON.stringify(last?.content ?? "");
        const nudge = last?.role === "user" && lastText.length > 200;
        let instr = "";
        const raw = forwarded["instructions"];
        if (typeof raw === "string") instr = raw;
        else if (Array.isArray(raw)) instr = raw.map(String).join("\n");
        // Canonical sys/dev view (same predicate as prepare-responses's
        // systemParts collection): TYPED items (e.g. #5527's additional_tools
        // preamble, role "developer") are not standing-prompt carriers.
        const devItem = items.find((it) => {
            const t = (it as { type?: string }).type;
            return (t === undefined || t === "message") && (it.role === "developer" || it.role === "system");
        });
        const devText = devItem ? JSON.stringify(devItem.content ?? "") : "";
        return { nudge, standingPrompt: instr.includes(STANDING_MARKER) || devText.includes(STANDING_MARKER) };
    }
    // google
    const contents = (forwarded["contents"] ?? []) as { role?: string; parts?: { text?: string }[] }[];
    const last = contents[contents.length - 1];
    const nudge = last?.role === "user" && (last.parts?.map((p) => p.text ?? "").join("").length ?? 0) > 200;
    const si = forwarded["systemInstruction"];
    const sys = typeof si === "string" ? si : JSON.stringify(si ?? "");
    return { nudge, standingPrompt: sys.includes(STANDING_MARKER) };
}

const ROWS: { name: string; lane: Lane; tools: string[]; injectTool?: boolean; teach?: number; headerlessProbe?: boolean; sideRequest?: boolean; location?: "top" | "additional"; onlyWires?: readonly Wire[]; expect: (w: Wire) => RowOutcome }[] = [
    { name: "omp control keeps the surface", lane: "omp", tools: [], expect: () => ({ nudge: true, standingPrompt: true }) },
    { name: "dsh no-tools drops the surface (#3177)", lane: "dsh", tools: [], expect: () => ({ nudge: false, standingPrompt: false }) },
    // #3401 FIX ROW: dsh with compress actually declared on
    // the wire still drops the surface today. The fix commit flips this row to
    // {nudge:true, standingPrompt:true} — until then this pins the bug.
    { name: "dsh compress-on-wire keeps the surface (fix #3401 via lane-decisions observation)", lane: "dsh", tools: ["compress", "get_weather"], expect: () => ({ nudge: true, standingPrompt: true }) },
    // #3600 FIX ROW: dsh PTC presets collapse every tool into a single
    // `run_code` omnibus (SDK bindings nested inside it), so the top-level
    // absence of `compress` is NOT evidence of unreachability. 0.1.198 read
    // this shape as unreachable and suppressed the nudge all the way to the
    // 100% window (89× ARMED-SUPPRESSED, output clamped) — the omnibus reads
    // as reachable now.
    { name: "dsh run_code omnibus keeps the surface (#3600 PTC shape)", lane: "dsh", tools: ["run_code"], expect: () => ({ nudge: true, standingPrompt: true }) },
    // #3884 FIX ROW: DSH 0.2.x moved Code Mode into the dsh-codemode plugin,
    // whose transport is named `code_run` (the reserved name `run_code` belongs
    // to dsh-tools) — the #3603 single-literal gate missed this renamed shape
    // and suppressed the surface forever (issue log: 12× ARMED-SUPPRESSED at
    // 42% usage with pendingT1=504985 vs the 50000 threshold, 0 INJECT). The
    // omnibus-name set reads it reachable now; the precision rows below are
    // the negative direction of the same pair.
    { name: "dsh code_run omnibus keeps the surface (#3884 DSH 0.2.x shape)", lane: "dsh", tools: ["code_run"], expect: () => ({ nudge: true, standingPrompt: true }) },
    // Named-tool precision must survive the #3600 fix: a bare single tool
    // that is NOT the omnibus and NOT compress stays a true negative
    // (#3177 preset-standard shape keeps its suppression).
    { name: "dsh single non-omnibus tool still drops the surface (precision retained)", lane: "dsh", tools: ["get_weather"], expect: () => ({ nudge: false, standingPrompt: false }) },
    // A tools-only acp_status body is a #388 SIDE request: src/server/handle.ts
    // classifies it via pluginAgentHeader + sideAgent !== "main" +
    // hasLeakedBiliToolsOnly(parsed) (src/server/side-request.ts) + no ACP
    // artifacts on the wire — the kernel never engages and the reply is relayed
    // untouched, so there is no booking and no egress anchor to echo.
    { name: "dsh acp_status-only drops the surface (named-tool precision target)", lane: "dsh", tools: ["acp_status"], sideRequest: true, expect: () => ({ nudge: false, standingPrompt: false }) },
    // #5527 FIX ROWS (dsh, responses wire only): DSH's pi-ai codex path declares
    // the model-visible bili tools in an input[].type==="additional_tools"
    // preamble item and sends NO top-level `tools` — top-level-only observation
    // read that as "no tools at all" (issue log: nudge ARMED-SUPPRESSED T1 at
    // pendingT1=62364/50000 with surface=off(no-tools) while the model could in
    // fact call compress). The observation now reads every declaration location
    // (declaredToolEntries); the acp_status-only row pins the negative direction
    // (#3617): a preamble exposing no compress keeps the surface off.
    { name: "dsh additional_tools compress keeps the surface (#5527 DSH pi-ai codex shape)", lane: "dsh", tools: ["compress", "acp_status"], location: "additional", onlyWires: ["responses"], expect: () => ({ nudge: true, standingPrompt: true }) },
    { name: "dsh additional_tools acp_status-only still drops the surface (#5527 precision retained)", lane: "dsh", tools: ["acp_status"], location: "additional", onlyWires: ["responses"], expect: () => ({ nudge: false, standingPrompt: false }) },
    { name: "dsh additional_tools code_run omnibus keeps the surface (#5527 × #3884 family via preamble)", lane: "dsh", tools: ["code_run"], location: "additional", onlyWires: ["responses"], expect: () => ({ nudge: true, standingPrompt: true }) },
    // #3427 review: pin the disclosed anthropic-wire convergence — with
    // injectTool off the nudge must stay off on ALL wires (master allowed it
    // on anthropic: gate drift, #3293 shape); red on pre-fix master [anthropic].
    { name: "injectTool-off drops the surface everywhere (anthropic nudge convergence)", lane: "omp", tools: [], injectTool: false, expect: () => ({ nudge: false, standingPrompt: false }) },
    // #3617-D: every profile's host-scoped default through the real chain.
    // pi/opencode are NOT host-scoped (registry default false) → the tool
    // table is irrelevant and the surface stays on.
    { name: "pi no-tools keeps the surface (registry default: not host-scoped)", lane: "pi", tools: [], expect: () => ({ nudge: true, standingPrompt: true }) },
    { name: "opencode no-tools keeps the surface (registry default: not host-scoped)", lane: "opencode", tools: [], expect: () => ({ nudge: true, standingPrompt: true }) },
    // Contrast twin of the dsh precision rows: a non-host-scoped lane ignores
    // the declared tool table entirely.
    { name: "omp single regular tool keeps the surface (non-host-scoped ignores tool table)", lane: "omp", tools: ["get_weather"], expect: () => ({ nudge: true, standingPrompt: true }) },
    // Proxy mode: bili injects its own tools into the outbound body, so the
    // surface is structurally on regardless of what the client declares.
    { name: "proxy control keeps the surface (structural on: bili owns the tool table)", lane: "proxy", tools: [], expect: () => ({ nudge: true, standingPrompt: true }) },
    // #3617-D EMERGENCY pair (#3461 guardrail), taught usage 45k/64k = 70%:
    // between the host escalation line (0.7) and the kernel over-limit line
    // (0.75) — the kernel declines on cadence while executable mass clears
    // minPressureBenefit, so ONLY the host override can arm the nudge.
    { name: "EMERGENCY override injects where the kernel declined cadence (#3461 guard)", lane: "omp", tools: [], teach: 45_000, expect: () => ({ nudge: true, standingPrompt: true }) },
    { name: "EMERGENCY cannot punch through an unreachable dsh tool table (reverse guard)", lane: "dsh", tools: [], teach: 45_000, expect: () => ({ nudge: false, standingPrompt: false }) },
    { name: "EMERGENCY override fires on the PTC run_code shape too", lane: "dsh", tools: ["run_code"], teach: 45_000, expect: () => ({ nudge: true, standingPrompt: true }) },
    { name: "EMERGENCY override fires on the PTC code_run shape too (#3884)", lane: "dsh", tools: ["code_run"], teach: 45_000, expect: () => ({ nudge: true, standingPrompt: true }) },
    // #4344 FIX ROWS (zcode). zcode reaches the ACP tools ONLY through its MCP
    // bridge, and bridge delivery is environmental (agent modes gate MCP tools;
    // the degraded shim serves an EMPTY tool list). The profile now mirrors
    // that truth: host-scoped, observed per request — a lane whose bridge is
    // absent goes silent instead of advertising a tool the model cannot call
    // (the #4344 shape: 5+ T1 nudges at 21-29% usage, 0 compressions in 46
    // requests). The dialect row is the companion fix: a healthy bridge
    // declares mcp__bili__compress, which counts as reachable (#4344).
    { name: "zcode no-tools drops the surface (#4344: bridge absent → do not advertise)", lane: "zcode", tools: [], expect: () => ({ nudge: false, standingPrompt: false }) },
    { name: "zcode mcp__bili__compress keeps the surface (#4344 dialect-aware reachability)", lane: "zcode", tools: ["mcp__bili__compress", "mcp__bili__acp_status"], expect: () => ({ nudge: true, standingPrompt: true }) },
    { name: "zcode bare compress keeps the surface (#4344 observed declaration)", lane: "zcode", tools: ["compress", "get_weather"], expect: () => ({ nudge: true, standingPrompt: true }) },
    { name: "zcode single regular tool still drops the surface (precision retained)", lane: "zcode", tools: ["get_weather"], expect: () => ({ nudge: false, standingPrompt: false }) },
    // #2155 FIX ROW: the sticky zcode session serves a HEADERLESS round (the
    // zombie shape — plugin gone from the client, session still bound). The
    // nudge channel doubles as the self-heal probe: #4372's host-scoped zcode
    // profile read these rounds as unreachable and starved zombieStreak, so
    // degrade-to-proxy never fired (issue2155-self-heal red on master). A
    // headerless plugin-bound round keeps the surface ON; the #4344 silent
    // bridge (header PRESENT, tools empty — row above) keeps going silent.
    // #9538 egress: the head is sticky once established (#9376/#9275 — an omission
    // turn never re-books), so this row's first turn (no declared tool) books the
    // ACP-tags-only head and the headerless round arms the nudge against it. Under
    // the egress plane the row is RED on purpose: the nudge arms while the served
    // head carries no ACP contract. That divergence is the #9538 finding, not a
    // row to bend — see the PR body.
    { name: "zcode headerless zombie round keeps the surface (#2155 probe must stay armed)", lane: "zcode", tools: [], headerlessProbe: true, expect: () => ({ nudge: true, standingPrompt: true }) },
    // Dialect reachability is lane-independent: any host-scoped lane whose
    // wire carries the MCP-prefixed compress reads reachable, same as #3401's
    // bare-name observation on dsh.
    { name: "dsh mcp__bili__compress keeps the surface (#4344 dialect is lane-independent)", lane: "dsh", tools: ["mcp__bili__compress"], expect: () => ({ nudge: true, standingPrompt: true }) },
    // #5592: a Codex calling-convention hint does not prove an MCP binding exists.
    ...["exec", "functions", "functions.exec"].map((name) => ({
        name: `dsh ${name} alone does not prove compression reachability (#5592)`,
        lane: "dsh" as const, tools: [name], expect: () => ({ nudge: false, standingPrompt: false }),
    })),
];

for (const wire of ["anthropic", "openai", "responses", "google"] as const) {
    for (const row of ROWS) {
        if (row.onlyWires !== undefined && !row.onlyWires.includes(wire)) continue;
        test(`lane matrix [${wire}] ${row.name}`, { timeout: 60_000 }, async () => {
            const h = await harness(wire, row.lane, row.tools, row.injectTool, row.teach, row.location);
            try {
                // #9538 egress mode: the session's first turn books the whole
                // history (bootstrap against an empty ledger); the reply teaches
                // usage 50k / 64k = 78%. The warm resend then echoes the anchor
                // the server stamped onto that reply (#9633): the ledger prefix
                // is served from the op-log, the new trailing turn is the delta.
                const firstReply = await h.send(historyTexts());
                const anchor = parseReplyAnchor(wire, firstReply);
                if (row.sideRequest === true) {
                    // Side requests are relayed verbatim (no kernel turn, no booking),
                    // so nothing stamped an anchor and there is none to echo.
                    assert.equal(anchor, null, `${wire}: a #388 side request reply must not carry an anchor`);
                } else {
                    assert.ok(anchor !== null, `${wire}: first reply must carry the egress anchor (#9633)`);
                }
                await h.send([...historyTexts(), "answer", "go on"], { headerless: row.headerlessProbe === true, ...(anchor === null ? {} : { anchor }) }); // arm the nudge
                assert.equal(h.forwarded.length, 2, "both turns forwarded");
                const got = outcome(wire, historyTexts().length, h.forwarded[1]!);
                const want = row.expect(wire);
                assert.deepEqual(got, want, `wire=${wire} row=${row.name}`);
            } finally {
                await h.close();
            }
        });
    }
}

// #3417 Step 3 structural guard: the wire converters + runLane spine must not
// compare pluginAgent against lane names — gating flows through lane-decisions
// (resolveLaneDecisions). Header-evidence helpers (isCodexClient: codex sends
// no x-bili-plugin header) are exempt by design. The four per-protocol prepares
// were consolidated into lane-converters.ts (CONVERTERS) + lane-run.ts (runLane).
test("lane matrix: converters carry no raw pluginAgent name comparisons (#3417)", { timeout: 60_000 }, async () => {
    const root = new URL("../src/server/", import.meta.url);
    for (const f of ["lane-converters.ts", "lane-run.ts"]) {
        const src = await readFile(new URL(f, root), "utf8");
        // Name-literal comparisons only (the typeof-cast feeding
        // resolveLaneDecisions is input plumbing, not a gate).
        assert.ok(!/\["pluginAgent"\]\s*===\s*"(dsh|pi|omp|opencode|codex|kimi)"/.test(src), `${f}: raw pluginAgent name comparison — route it through resolveLaneDecisions (#3417)`);
        assert.ok(!/(pluginAgent|pluginAgentHeader\([^)]*\))\s*===\s*"(dsh|pi|omp|opencode|codex|kimi)"/.test(src), `${f}: raw lane-name comparison — route it through resolveLaneDecisions (#3417)`);
    }
});

// #3482 Step 2 structural guard: the four migrated B-class sites must stay
// name-gate-free — identity policy lives in the lane-decisions registries.
test("lane matrix: B-class sites carry no raw lane-name gates (#3482)", { timeout: 60_000 }, async () => {
    const srcRoot = new URL("../src/", import.meta.url);
    // Site 3 (omp body stamp): the stamp channel is a registry property.
    // Brace-balanced slice (helpers between exports make anchor-based bounds
    // under-slice/over-slice).
    const piSrc = await readFile(new URL("agent/pi.ts", srcRoot), "utf8");
    const stampStart = piSrc.indexOf("export function stampPromptCacheKey");
    let depth = 0, stampEnd = -1;
    for (let i = stampStart; i < piSrc.length; i++) {
        if (piSrc[i] === "{") depth++;
        else if (piSrc[i] === "}") { depth--; if (depth === 0) { stampEnd = i + 1; break; } }
    }
    const stampFn = piSrc.slice(stampStart, stampEnd < 0 ? undefined : stampEnd);
    assert.ok(!/agent\s*[!=]==\s*"(omp|pi|dsh)"/.test(stampFn), "agent/pi.ts stampPromptCacheKey: raw agent-name gate — use hostProfileFor(agent).stampsBodyPromptCacheKey (#3482 site 3)");
    // Site 4 (instructions fingerprint): the wire-client header literals live
    // ONLY in the registry — session-id.ts observes, never decides.
    const sidSrc = await readFile(new URL("session-id.ts", srcRoot), "utf8");
    const fpFn = sidSrc.slice(sidSrc.indexOf("export function instructionsFingerprintApplies"), sidSrc.indexOf("}", sidSrc.indexOf("instructionsFingerprintKeyed")));
    assert.ok(!/x-codex-turn-metadata|x-claude-code-session-id/.test(fpFn), "session-id.ts instructionsFingerprintApplies: raw wire-client header literal — the decision table lives in WIRE_CLIENTS (#3482 site 4)");
    // Registry hygiene: every wire-client entry's matches() must reference the
    // signals it matches on (guards against an entry rotting into a copy-paste
    // of another's condition).
    const laneSrc = await readFile(new URL("server/lane-decisions.ts", srcRoot), "utf8");
    const registryBlock = laneSrc.slice(laneSrc.indexOf("const WIRE_CLIENTS"), laneSrc.indexOf("resolveWireClientProfile"));
    const entryCount = (registryBlock.match(/profile:\s*\{/g) ?? []).length;
    const matchCount = (registryBlock.match(/matches:\s*\(/g) ?? []).length;
    assert.equal(entryCount, matchCount, "lane-decisions.ts WIRE_CLIENTS: every entry needs a matches() (#3482)");
    // #3482 review: the profile registry must stay an IMPORT-FREE leaf —
    // agent-side bundles (dist/agent/pi.js, omp.js) import it directly; any
    // import here would drag server modules (preflight → kernel) into the
    // client-process bundles (first cut of this PR doubled them).
    const hpSrc = await readFile(new URL("host-profiles.ts", srcRoot), "utf8");
    assert.ok(!/^import /m.test(hpSrc), "src/host-profiles.ts must stay import-free (#3482 review)");
});
