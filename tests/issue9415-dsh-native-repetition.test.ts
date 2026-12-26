// #9415: identical-call loop breaker on the DSH-native lane. The pi/omp lane
// wires guardrails.repetition through wireToolGuardrails' tool_call/tool_result
// events; the DSH-native lane registers tools directly and never fires those
// events — pre-fix the knob was dead there (one turn burned 655 identical
// refused compress calls over 3h). This file pins:
//   1. the shared createIdenticalCallGuard factory (same tracker/thresholds
//      as the pi lane: warn@3, final-refuse@5, block from 6 on, 5s slow-call
//      evidence, per-session isolation, config gates);
//   2. the wiring at dsh-native's tool-execution path: blocked calls never
//      reach the proxy, warn notices ride the result, ANY argument change
//      restarts the run.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createIdenticalCallGuard } from "../src/agent/tool-guardrails.ts";
import { apply, _resetIdenticalCallGuardForTest, _resetRegisterForTest } from "../src/agent/dsh-native.ts";

// --- part 1: the shared factory --------------------------------------------

test("#9415 guard: default ladder — warn@3, final-refuse@5, block from 6", () => {
    const g = createIdenticalCallGuard();
    assert.deepEqual(g.note("s", "compress", { summary: "a" }), { block: false, action: "none", count: 1 });
    assert.deepEqual(g.note("s", "compress", { summary: "a" }), { block: false, action: "none", count: 2 });
    assert.deepEqual(g.note("s", "compress", { summary: "a" }), { block: false, action: "warn", count: 3 });
    assert.deepEqual(g.note("s", "compress", { summary: "a" }), { block: false, action: "warn", count: 4 });
    assert.deepEqual(g.note("s", "compress", { summary: "a" }), { block: true, action: "final-refuse", count: 5 });
    assert.deepEqual(g.note("s", "compress", { summary: "a" }), { block: true, action: "abort", count: 6 });
    assert.deepEqual(g.note("s", "compress", { summary: "a" }), { block: true, action: "abort", count: 7 });
});

test("#9415 guard: per-session isolation + key-order-insensitive identity", () => {
    const g = createIdenticalCallGuard();
    g.note("s1", "compress", { a: 1, b: 2 });
    g.note("s1", "compress", { b: 2, a: 1 }); // same fingerprint despite key order
    assert.deepEqual(g.note("s1", "compress", { a: 1, b: 2 }), { block: false, action: "warn", count: 3 });
    // s2 untouched by s1's run
    assert.deepEqual(g.note("s2", "compress", { a: 1, b: 2 }), { block: false, action: "none", count: 1 });
    // a different tool name is a different run
    assert.deepEqual(g.note("s1", "decompress", { a: 1, b: 2 }), { block: false, action: "none", count: 1 });
});

test("#9415 guard: >=5s identical call restarts the run (long-poll evidence)", () => {
    const g = createIdenticalCallGuard();
    assert.deepEqual(g.note("s", "wait", { secs: 30 }, "c1", 0), { block: false, action: "none", count: 1 });
    g.complete("s", "c1", 6000); // the call genuinely took 6s
    assert.deepEqual(g.note("s", "wait", { secs: 30 }, "c2", 7000), { block: false, action: "none", count: 1 }); // run restarted
    g.complete("s", "c2", 7500); // this one was fast (500ms)
    assert.deepEqual(g.note("s", "wait", { secs: 30 }, "c3", 8000), { block: false, action: "none", count: 2 }); // accumulation resumes
});

test("#9415 guard: disabled config passes everything", () => {
    const g = createIdenticalCallGuard({ repetition: false });
    for (let i = 0; i < 10; i++) {
        assert.deepEqual(g.note("s", "compress", {}), { block: false, action: "none", count: 0 });
    }
});

test("#9415 guard: custom thresholds (warn:2, abort:3)", () => {
    const g = createIdenticalCallGuard({ repetition: { warn: 2, abort: 3 } });
    assert.equal(g.note("s", "t", {}).action, "none");
    assert.equal(g.note("s", "t", {}).action, "warn");
    assert.equal(g.note("s", "t", {}).action, "final-refuse");
    assert.equal(g.note("s", "t", {}).action, "abort");
});

test("#9415 guard: recovery mode — soft-stop above abort, hard-abort at backstop", () => {
    const g = createIdenticalCallGuard({ repetition: { recovery: true } });
    const actions: string[] = [];
    for (let i = 0; i < 10; i++) actions.push(g.note("s", "t", {}).action);
    // warn=3, abort=5 defaults; backstop = abort+5 = 10
    assert.deepEqual(actions, ["none", "none", "warn", "warn", "final-refuse", "soft-stop", "soft-stop", "soft-stop", "soft-stop", "hard-abort"]);
});

test("#9415 guard: reset and dispose", () => {
    const g = createIdenticalCallGuard();
    g.note("s", "t", {});
    g.note("s", "t", {});
    g.note("s", "t", {}); // warn run built up
    g.reset("s");
    assert.deepEqual(g.note("s", "t", {}), { block: false, action: "none", count: 1 });
    g.note("s", "t", {});
    g.note("s", "t", {});
    g.note("s", "t", {});
    g.dispose("s");
    assert.deepEqual(g.note("s", "t", {}), { block: false, action: "none", count: 1 });
});

// --- part 2: the DSH-native tool-execution wiring ---------------------------

type ToolCallRecord = { conversationId: string; tool: string; args: unknown; toolCallId?: string };

/** Minimal stand-in for the plugin proxy: manifest + tool endpoint only. */
async function startMockProxy(toolCalls: ToolCallRecord[]): Promise<{ origin: string; close: () => Promise<void> }> {
    const manifestTools = [{ name: "compress", description: "Compress a range of messages", input_schema: { type: "object", properties: { summary: { type: "string" } }, required: ["summary"] } }];
    const server = http.createServer((req, res) => {
        const url = req.url ?? "";
        if (url === "/__bili/plugin/manifest") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ version: "0.1.119", tools: { anthropic: manifestTools } }));
            return;
        }
        if (url.startsWith("/__bili/plugin/tool")) {
            let body = "";
            req.on("data", (c) => (body += c));
            req.on("end", () => {
                const parsed = JSON.parse(body) as { conversationId?: string; tool?: string; args?: unknown; toolCallId?: unknown };
                toolCalls.push({ conversationId: parsed.conversationId ?? "", tool: parsed.tool ?? "", args: parsed.args, ...(typeof parsed.toolCallId === "string" ? { toolCallId: parsed.toolCallId } : {}) });
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify({ ok: true, result: "compressed 42 tokens" }));
            });
            return;
        }
        res.writeHead(404);
        res.end("{}");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address() as { port: number };
    return { origin: `http://127.0.0.1:${addr.port}`, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

type RegisteredTool = {
    name: string;
    description?: string;
    parameters: unknown;
    output: { schema: unknown; render: (args: unknown, value: unknown) => Array<{ type: string; text: string }> };
    execute: (args: Record<string, unknown>, exec: { agent?: { session?: { id?: string } }; signal?: AbortSignal; callId?: string }) => Promise<unknown>;
};

/** Minimal PluginContext stand-in (tools/commands/agents are the required
 *  surface; everything else PluginContext marks optional). */
function mockCtx() {
    const tools: RegisteredTool[] = [];
    return {
        tools: { register: (t: RegisteredTool) => { tools.push(t); } },
        commands: { register: () => {} },
        agents: { currentInitiator: () => undefined },
        on: () => {},
        registeredTools: tools,
    };
}

async function waitFor(cond: () => boolean, what: string): Promise<void> {
    const deadline = Date.now() + 15000;
    while (!cond()) {
        if (Date.now() > deadline) throw new Error(`timeout waiting for ${what}`);
        await new Promise((r) => setTimeout(r, 10));
    }
}

test("#9415 wiring: identical-call ladder at the DSH-native tool path — blocked calls never reach the proxy", async () => {
    process.env.BILI_GUARDRAIL_REPETITION = "1"; // force default thresholds regardless of any local config file
    _resetIdenticalCallGuardForTest();
    const calls: ToolCallRecord[] = [];
    const proxy = await startMockProxy(calls);
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "bili-dsh-9415-"));
    const stateHome = fs.mkdtempSync(path.join(os.tmpdir(), "bili-dsh-9415-state-"));
    const prev = { proxy: process.env.BILLION_CONTEXT_PROXY, dsh: process.env.DSH_HOME, state: process.env.XDG_STATE_HOME };
    try {
        process.env.BILLION_CONTEXT_PROXY = proxy.origin;
        process.env.DSH_HOME = home;
        process.env.XDG_STATE_HOME = stateHome;
        _resetRegisterForTest(proxy.origin);
        const ctx = mockCtx();
        apply(ctx);
        await waitFor(() => ctx.registeredTools.length === 1, "manifest tool registration");
        const tool = ctx.registeredTools[0];
        assert.ok(tool, "tool registered");
        const exec = (callId: string, args: Record<string, unknown>) =>
            tool.execute(args, { agent: { session: { id: "s9415" } }, callId });
        // 1-2: under the warn threshold — execute, clean result
        assert.equal(await exec("call_1", { summary: "a" }), "compressed 42 tokens");
        assert.equal(await exec("call_2", { summary: "a" }), "compressed 42 tokens");
        // 3-4: warn — execute WITH the trailing notice
        const r3 = await exec("call_3", { summary: "a" });
        assert.equal(typeof r3, "string");
        assert.match(r3 as string, /CONSECUTIVE identical/);
        const r4 = await exec("call_4", { summary: "a" });
        assert.match(r4 as string, /CONSECUTIVE identical/);
        assert.equal(calls.length, 4, "warn-level calls still reach the proxy");
        // 5: final refusal — blocked, never reaches the proxy
        await assert.rejects(() => exec("call_5", { summary: "a" }), /REFUSED/);
        // 6+: every further identical call refused (this lane's converged terminal)
        await assert.rejects(() => exec("call_6", { summary: "a" }), /BLOCKED/);
        await assert.rejects(() => exec("call_7", { summary: "a" }), /BLOCKED/);
        assert.equal(calls.length, 4, "blocked calls never reach the proxy");
        // ANY argument change restarts the run
        assert.equal(await exec("call_8", { summary: "b" }), "compressed 42 tokens");
        assert.equal(calls.length, 5);
    } finally {
        _resetRegisterForTest(undefined);
        if (prev.proxy === undefined) delete process.env.BILLION_CONTEXT_PROXY; else process.env.BILLION_CONTEXT_PROXY = prev.proxy;
        if (prev.dsh === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prev.dsh;
        if (prev.state === undefined) delete process.env.XDG_STATE_HOME; else process.env.XDG_STATE_HOME = prev.state;
        delete process.env.BILI_GUARDRAIL_REPETITION;
        _resetIdenticalCallGuardForTest();
        fs.rmSync(home, { recursive: true, force: true });
        fs.rmSync(stateHome, { recursive: true, force: true });
        await proxy.close();
    }
});
