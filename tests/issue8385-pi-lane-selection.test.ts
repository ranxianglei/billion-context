// #8385 — pi legacy id-lane selection. The lane used to be picked by the
// message-shape heuristic wireMessagesLookAnthropic: a pure-text OpenAI wire
// (system+user, no tool fields yet — the first request of every new session)
// looked anthropic, and the anthropic id walker then bailed on the system
// slot, stripping host msgids and logging "legacy id lane bail" once per
// session. The lane is now picked by detectWireFormat (wire protocol — the
// same judgment the envelope path resolveEnvelopeIdsForFullResend uses).
// These tests pin the wiring in BOTH directions: pure-text OpenAI wires
// resolve through the openai resolver (no bail), genuine anthropic wires
// still ride the anthropic resolver, and genuine drift still bails loudly
// (#8098 observability stays intact).
import assert from "node:assert/strict";
import test from "node:test";

import { createBiliPlugin } from "../src/agent/pi.js";

process.env.NODE_ENV = "test";

type Handler = (event: unknown, ctx: unknown) => unknown;

function makeFakePi() {
    const handlers = new Map<string, Handler[]>();
    return {
        handlers,
        on: (event: string, handler: Handler) => {
            const list = handlers.get(event) ?? [];
            list.push(handler);
            handlers.set(event, list);
        },
        registerTool: () => {},
        registerCommand: () => {},
        registerProvider: () => {},
        getSessionName: () => "test",
    };
}

async function fireBeforeProviderRequest(pi: ReturnType<typeof makeFakePi>, event: unknown, ctx: unknown): Promise<unknown> {
    const list = pi.handlers.get("before_provider_request") ?? [];
    let last: unknown;
    for (const h of list) last = await h(event, ctx);
    return last;
}

async function withBailLogCapture(fn: () => Promise<void>): Promise<string[]> {
    const orig = console.error;
    const lines: string[] = [];
    console.error = (...args: unknown[]) => { lines.push(args.map((a) => String(a)).join(" ")); };
    try {
        await fn();
    } finally {
        console.error = orig;
    }
    return lines;
}

const mUser = (id: string, text: string) => ({ type: "message", id, message: { role: "user", content: text } });

function makeCtx(sid: string, branch: unknown[]) {
    return {
        sessionManager: { getSessionId: () => sid, getBranch: () => branch },
        model: { id: "deepseek-flash", contextWindow: 100000, api: "openai", baseUrl: "http://127.0.0.1:9/v1" },
        cwd: process.cwd(),
    };
}

test("#8385: pure-text OpenAI first turn (system+user) resolves ids — no legacy lane bail", async () => {
    const pi = makeFakePi();
    createBiliPlugin("pi")(pi as never);
    const branch = [mUser("a", "hi")];
    const lines = await withBailLogCapture(async () => {
        await fireBeforeProviderRequest(pi, {
            payload: { model: "deepseek-flash", messages: [{ role: "system", content: "S" }, { role: "user", content: "hi" }] },
        }, makeCtx("sid-8385-openai-first-turn", branch));
    });
    const bails = lines.filter((l) => l.includes("legacy id lane bail"));
    assert.deepEqual(bails, [], `first turn must ride WITH host msgids (the openai resolver stamps the leading system run as bili-ps slots), got: ${JSON.stringify(bails)}`);
});

test("#8385: genuine anthropic wire (top-level system) still rides the anthropic resolver", async () => {
    const pi = makeFakePi();
    createBiliPlugin("pi")(pi as never);
    const branch = [mUser("a", "hi")];
    const lines = await withBailLogCapture(async () => {
        await fireBeforeProviderRequest(pi, {
            payload: { model: "claude-test", system: "top-level", messages: [{ role: "user", content: "hi" }] },
        }, makeCtx("sid-8385-anthropic", branch));
    });
    const bails = lines.filter((l) => l.includes("legacy id lane bail"));
    assert.deepEqual(bails, [], `anthropic wire must resolve through laneMsgIdsForWire, got: ${JSON.stringify(bails)}`);
});

test("#8385: genuine drift (mid-body system on an openai wire) still bails loudly", async () => {
    const pi = makeFakePi();
    createBiliPlugin("pi")(pi as never);
    const branch = [mUser("a", "hi"), mUser("b", "next")];
    const lines = await withBailLogCapture(async () => {
        await fireBeforeProviderRequest(pi, {
            payload: {
                model: "deepseek-flash",
                messages: [
                    { role: "user", content: "hi" },
                    { role: "system", content: "UPDATED INSTRUCTIONS" },
                    { role: "user", content: "next" },
                ],
            },
        }, makeCtx("sid-8385-drift", branch));
    });
    const bails = lines.filter((l) => l.includes("legacy id lane bail"));
    assert.equal(bails.length, 1, `a mid-body system has no journal source — the walker must bail and log (#8098 observability), got: ${JSON.stringify(lines)}`);
    assert.match(bails[0] ?? "", /openai lane walker bail/);
});