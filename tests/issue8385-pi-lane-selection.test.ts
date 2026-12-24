// #8385 — pi legacy id-lane selection. The lane used to be picked by the
// message-shape heuristic wireMessagesLookAnthropic: a pure-text OpenAI wire
// (system+user, no tool fields yet — the first request of every new session)
// looked anthropic, and the anthropic id walker then bailed on the system
// slot, stripping host msgids and logging "legacy id lane bail" once per
// session. The lane is now picked by detectWireFormat (wire protocol — the
// same judgment the envelope path resolveEnvelopeIdsForFullResend uses).
//
// Coverage (acceptance shapes from the #8385 Windows-repro comment): each
// wire shape is pinned BOTH ways — selection (the pf block resolves, i.e. no
// bail logged, or bails loudly for genuine drift) AND alignment (the selected
// resolver stamps the EXACT ids for that shape — not merely "no warning").
import assert from "node:assert/strict";
import test from "node:test";

import { createBiliPlugin } from "../src/agent/pi.js";
import { laneMsgIdsForOpenAiWire, laneMsgIdsForWire } from "../src/agent/pi-msgids.js";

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
const mAsst = (id: string, blocks: unknown[]) => ({ type: "message", id, message: { role: "assistant", content: blocks } });
const mTool = (id: string, callId: string) => ({ type: "message", id, message: { role: "toolResult", toolCallId: callId, content: [{ type: "text", text: "ok" }] } });
const txt = (t: string) => ({ type: "text", text: t });
const call = (id: string) => ({ type: "toolCall", id, name: "read", arguments: {} });

function makeCtx(sid: string, branch: unknown[]) {
    return {
        sessionManager: { getSessionId: () => sid, getBranch: () => branch },
        model: { id: "deepseek-flash", contextWindow: 100000, api: "openai", baseUrl: "http://127.0.0.1:9/v1" },
        cwd: process.cwd(),
    };
}

/** Fire one before_provider_request with the given payload/branch; return the captured bail lines. */
async function fireOne(sid: string, payload: unknown, branch: unknown[]): Promise<string[]> {
    const pi = makeFakePi();
    createBiliPlugin("pi")(pi as never);
    return withBailLogCapture(async () => {
        await fireBeforeProviderRequest(pi, { payload }, makeCtx(sid, branch));
    });
}

const bailLines = (lines: string[]) => lines.filter((l) => l.includes("legacy id lane bail"));

// --- selection: the pf block resolves (no bail) or bails loudly -----------

test("#8385: pure-text OpenAI first turn (leading system+user) resolves — no legacy lane bail", async () => {
    const wire = [{ role: "system", content: "S" }, { role: "user", content: "hi" }];
    const lines = await fireOne("sid-8385-openai-first-turn", { model: "deepseek-flash", messages: wire }, [mUser("a", "hi")]);
    assert.deepEqual(bailLines(lines), [], `first turn must ride WITH host msgids (the openai resolver stamps the leading system run as bili-ps slots), got: ${JSON.stringify(lines)}`);
    // alignment: the selected (openai) resolver stamps exactly these ids
    assert.deepEqual(laneMsgIdsForOpenAiWire(wire, [mUser("a", "hi")]), ["bili-ps-0", "a"]);
});

test("#8385: leading developer role (OpenAI family) resolves — no legacy lane bail", async () => {
    const wire = [{ role: "developer", content: "D" }, { role: "user", content: "hi" }];
    const lines = await fireOne("sid-8385-openai-developer", { model: "deepseek-flash", messages: wire }, [mUser("a", "hi")]);
    assert.deepEqual(bailLines(lines), [], `a leading developer run is an OpenAI-family shape — it must resolve, got: ${JSON.stringify(lines)}`);
    assert.deepEqual(laneMsgIdsForOpenAiWire(wire, [mUser("a", "hi")]), ["bili-ps-0", "a"]);
});

test("#8385: plain user/assistant wire without protocol markers resolves — no legacy lane bail", async () => {
    const wire = [{ role: "user", content: "hi" }, { role: "assistant", content: "hello" }];
    const branch = [mUser("a", "hi"), mAsst("b", [txt("hello")])];
    const lines = await fireOne("sid-8385-openai-plain", { model: "deepseek-flash", messages: wire }, branch);
    assert.deepEqual(bailLines(lines), [], `marker-less plain text resolves on either lane with identical ids — no bail expected, got: ${JSON.stringify(lines)}`);
    // alignment: identical output on both resolvers (the detectWireFormat switch must not diverge here)
    assert.deepEqual(laneMsgIdsForOpenAiWire(wire, branch), ["a", "b"]);
    assert.deepEqual(laneMsgIdsForWire(wire, branch), ["a", "b"]);
});

test("#8385: OpenAI tool history (tool_calls + role:tool) resolves — no legacy lane bail", async () => {
    const wire = [
        { role: "system", content: "S" },
        { role: "user", content: "hi" },
        { role: "assistant", content: null, tool_calls: [{ id: "t1", type: "function", function: { name: "read", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "t1", content: "ok" },
        { role: "user", content: "next" },
    ];
    const branch = [mUser("a", "hi"), mAsst("b", [txt("working"), call("t1")]), mTool("c", "t1"), mUser("d", "next")];
    const lines = await fireOne("sid-8385-openai-tool-history", { model: "deepseek-flash", messages: wire }, branch);
    assert.deepEqual(bailLines(lines), [], `tool-bearing OpenAI history must resolve on the openai lane, got: ${JSON.stringify(lines)}`);
    assert.deepEqual(laneMsgIdsForOpenAiWire(wire, branch), ["bili-ps-0", "a", "b", "c", "d"]);
});

test("#8385: genuine anthropic wire (top-level system) still rides the anthropic resolver", async () => {
    const wire = [{ role: "user", content: "hi" }];
    const lines = await fireOne("sid-8385-anthropic", { model: "claude-test", system: "top-level", messages: wire }, [mUser("a", "hi")]);
    assert.deepEqual(bailLines(lines), [], `anthropic wire must resolve through laneMsgIdsForWire, got: ${JSON.stringify(lines)}`);
    assert.deepEqual(laneMsgIdsForWire(wire, [mUser("a", "hi")]), ["a"]);
});

test("#8385: genuine drift (mid-body system on an openai wire) still bails loudly", async () => {
    const wire = [
        { role: "user", content: "hi" },
        { role: "system", content: "UPDATED INSTRUCTIONS" },
        { role: "user", content: "next" },
    ];
    const lines = await fireOne("sid-8385-drift", { model: "deepseek-flash", messages: wire }, [mUser("a", "hi"), mUser("b", "next")]);
    const bails = bailLines(lines);
    assert.equal(bails.length, 1, `a mid-body system has no journal source — the walker must bail and log (#8098 observability), got: ${JSON.stringify(lines)}`);
    assert.match(bails[0] ?? "", /openai lane walker bail/);
});

// The resolver asymmetry that made the misroute fatal (#8385 repro confirmation):
// laneMsgIdsForOpenAiWire handles a system/developer role inside messages via
// isSysdevRole (emits a bili-ps slot), but laneMsgIdsForWire has no such branch —
// anthropic /v1/messages carries system as a TOP-LEVEL field, never inside
// messages, so a system role there is classified {kind:"skip"} → null slot → the
// whole alignment returns undefined. Pin the contrast so a future change to either
// resolver's system-role handling is flagged. Resolver-level only (no bail-log spy),
// so it is independent of the #8389 log-channel change.
test("#8385: resolver asymmetry — anthropic lane bails on system-inside-messages, openai lane stamps it", () => {
    const wire = [{ role: "system", content: "S" }, { role: "user", content: "hi" }];
    const branch = [mUser("a", "hi")];
    assert.deepEqual(laneMsgIdsForOpenAiWire(wire, branch), ["bili-ps-0", "a"]);
    assert.equal(laneMsgIdsForWire(wire, branch), undefined);
});