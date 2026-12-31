import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createLiveOriginResolver, installNativeFetchIntercept, isModelApiUrl, lastConversationDispatch, liveStateSlotEffect, MAX_SILENT_DIRECT_BODY_BYTES, noteRoutedOrigin, observeRoutedOrigin, recordConversationDispatch, setDeclaredModelEndpoints, _resetConversationDispatchForTest, _resetForTest, _setRespawnCooldownForTest, type ConversationDispatchKind, type NativeInterceptState } from "../src/agent/native-intercept.ts";
import { parseModelEndpointPatterns } from "../src/model-endpoints.ts";
import { makeRecordingFetch, runHotReplace, type RecordedCall } from "./helpers/hot-replace.ts";
import * as pfChannel from "../src/agent/pf-channel.ts";

test("isModelApiUrl: matches model-API endpoint shapes", () => {
    assert.equal(isModelApiUrl("http://127.0.0.1:8199/v1/messages"), true);
    assert.equal(isModelApiUrl("http://127.0.0.1:8199/v1/chat/completions"), true);
    assert.equal(isModelApiUrl("http://127.0.0.1:8199/v1/completions"), true);
    assert.equal(isModelApiUrl("http://127.0.0.1:8199/v1/responses"), true);
    assert.equal(isModelApiUrl("https://coding.dashscope.aliyuncs.com/apps/anthropic/v1/messages"), true);
    assert.equal(isModelApiUrl("https://open.bigmodel.cn/api/coding/paas/v4/chat/completions"), true);
    assert.equal(isModelApiUrl("https://api.anthropic.com/v1/messages?beta=true"), true);
    assert.equal(isModelApiUrl("http://localhost:9123/v1/messages/"), true);
});

test("isModelApiUrl: matches Google native wire shapes (#2493)", () => {
    assert.equal(isModelApiUrl("http://127.0.0.1:8317/v1beta/models/gemini-3.8-flash-high:streamGenerateContent"), true);
    assert.equal(isModelApiUrl("http://127.0.0.1:8317/v1beta/models/gemini-3.8-flash-high:streamGenerateContent?alt=sse"), true);
    assert.equal(isModelApiUrl("https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:generateContent"), true);
    assert.equal(isModelApiUrl("http://127.0.0.1:8317/v1beta/models/gemini-2.5-flash:countTokens"), true);
    assert.equal(isModelApiUrl("https://gw.example.com/api/v1beta/models/my-model@v2:generateContent"), true);
});

test("isModelApiUrl: Google model ids may carry a namespace (#5593)", () => {
    // A provider prefix relayed verbatim in the path (omp `google-generative-ai`
    // provider pointing at a gateway: `antigravity/gemini-3.8-flash`) and a
    // gateway route (`group/hard`) are model ids, not path segments.
    assert.equal(isModelApiUrl("http://127.0.0.1:3425/v1beta/models/antigravity/gemini-3.8-flash:streamGenerateContent"), true);
    assert.equal(isModelApiUrl("http://127.0.0.1:3425/v1beta/models/antigravity/gemini-3.8-flash:streamGenerateContent?alt=sse"), true);
    assert.equal(isModelApiUrl("http://127.0.0.1:3425/v1beta/models/group/hard:generateContent"), true);
    assert.equal(isModelApiUrl("https://gw.example.com/v1beta/models/llmgateway-providers/google-vertex/gemini-3.8-flash:countTokens"), true);
    // The namespace does not widen what counts as a model call: discovery lists
    // and methods with no pipeline still go direct.
    assert.equal(isModelApiUrl("http://127.0.0.1:3425/v1beta/models"), false);
    assert.equal(isModelApiUrl("http://127.0.0.1:3425/v1beta/models/antigravity/gemini-3.8-flash:predict"), false);
    assert.equal(isModelApiUrl("http://127.0.0.1:3425/v1beta/models/antigravity/gemini-3.8-flash"), false);
});

test("isModelApiUrl: matches Google Cloud Code v1internal wire shapes (#4256)", () => {
    assert.equal(isModelApiUrl("https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent"), true);
    assert.equal(isModelApiUrl("https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse"), true);
    assert.equal(isModelApiUrl("http://127.0.0.1:8317/v1internal:generateContent"), true);
    assert.equal(isModelApiUrl("http://127.0.0.1:8317/v1internal:countTokens"), true);
});

test("isModelApiUrl: rejects v1internal control-plane endpoints (#3129)", () => {
    // Only the three model methods route; Antigravity's non-model control-plane
    // POSTs keep going direct (mirrors isV1InternalControlPlanePath's lookahead).
    assert.equal(isModelApiUrl("https://daily-cloudcode-pa.googleapis.com/v1internal:fetchUserInfo"), false);
    assert.equal(isModelApiUrl("https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels"), false);
    assert.equal(isModelApiUrl("https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist"), false);
    assert.equal(isModelApiUrl("https://daily-cloudcode-pa.googleapis.com/v1internal:"), false);
    assert.equal(isModelApiUrl("https://daily-cloudcode-pa.googleapis.com/v1internal"), false);
});

test("isModelApiUrl: rejects non-model URLs, proxy paths, non-HTTP", () => {
    assert.equal(isModelApiUrl("http://127.0.0.1:8199/v1/models"), false);
    assert.equal(isModelApiUrl("http://127.0.0.1:36485/__bili/plugin/manifest"), false);
    assert.equal(isModelApiUrl("http://127.0.0.1:36485/bili/http://127.0.0.1:8199/v1/messages"), false);
    assert.equal(isModelApiUrl("https://registry.npmjs.org/billion-context"), false);
    assert.equal(isModelApiUrl("https://example.com/v1/messages/count_tokens"), false);
    assert.equal(isModelApiUrl("file:///tmp/v1/messages"), false);
    assert.equal(isModelApiUrl("not a url"), false);
    assert.equal(isModelApiUrl("https://api.anthropic.com/v1/messages/count_tokens"), false);
    // Google wire: only the three methods the proxy core prepares count.
    // Model listing, unprepared methods (:predict) and case drift stay direct.
    assert.equal(isModelApiUrl("http://127.0.0.1:8317/v1beta/models/gemini-pro"), false);
    assert.equal(isModelApiUrl("http://127.0.0.1:8317/v1beta/models/gemini-pro:predict"), false);
    assert.equal(isModelApiUrl("http://127.0.0.1:8317/v1beta/models/gemini-pro:generatecontent"), false);
    assert.equal(isModelApiUrl("http://127.0.0.1:18787/bili/http://127.0.0.1:8317/v1beta/models/m:generateContent"), false);
});

test("isModelApiUrl: declared modelEndpointPatterns claim custom paths (#1295)", () => {
    _resetForTest();
    try {
        assert.equal(isModelApiUrl("https://api.commandcode.ai/alpha/generate"), false);
        setDeclaredModelEndpoints(parseModelEndpointPatterns([
            { match: "https://api.commandcode.ai/alpha/generate", wire: "commandcode" },
            { match: "http://127.0.0.1:8199/custom", wire: "openai" },
        ]));
        assert.equal(isModelApiUrl("https://api.commandcode.ai/alpha/generate"), true);
        assert.equal(isModelApiUrl("https://api.commandcode.ai/alpha/generate?x=1"), true);
        assert.equal(isModelApiUrl("https://api.commandcode.ai/alpha/generate2"), false);
        assert.equal(isModelApiUrl("http://127.0.0.1:8199/custom/run"), true);
        // declarations never override bili's own control-plane exclusions
        assert.equal(isModelApiUrl("http://127.0.0.1:36485/bili/http://127.0.0.1:8199/custom"), false);
        assert.equal(isModelApiUrl("http://127.0.0.1:36485/__bili/plugin/manifest"), false);
    } finally {
        _resetForTest();
    }
});

function fakeFetch(sink: string[]) {
    return (async (input: string | URL | Request, _init?: RequestInit) => {
        sink.push(typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url);
        return new Response("{}", { status: 200 });
    }) as typeof fetch;
}

async function withPatchRecording<T>(
    state: NativeInterceptState,
    fn: (fetch: typeof globalThis.fetch) => Promise<T>,
): Promise<{ sink: RecordedCall[]; result: T }> {
    const saved = globalThis.fetch;
    _resetForTest();
    const sink: RecordedCall[] = [];
    globalThis.fetch = makeRecordingFetch(sink);
    try {
        assert.equal(installNativeFetchIntercept(state), true);
        const result = await fn(globalThis.fetch);
        return { sink, result };
    } finally {
        globalThis.fetch = saved;
        _resetForTest();
    }
}

async function withPatch<T>(state: NativeInterceptState, fn: (fetch: typeof globalThis.fetch) => Promise<T>): Promise<{ sink: string[]; result: T }> {
    const saved = globalThis.fetch;
    _resetForTest();
    const sink: string[] = [];
    globalThis.fetch = fakeFetch(sink);
    try {
        assert.equal(installNativeFetchIntercept(state), true);
        const result = await fn(globalThis.fetch);
        return { sink, result };
    } finally {
        globalThis.fetch = saved;
        _resetForTest();
    }
}

test("install: rewrites model URLs once ready", async () => {
    const state: NativeInterceptState = { origin: "http://127.0.0.1:40001", ready: Promise.resolve("http://127.0.0.1:40001") };
    const { sink } = await withPatch(state, async (fetch) => {
        const res = await fetch("http://127.0.0.1:8199/v1/messages", { method: "POST" });
        assert.equal(res.status, 200);
    });
    assert.deepEqual(sink, ["http://127.0.0.1:40001/bili/http://127.0.0.1:8199/v1/messages"]);
});

test("install: rewrites Google-wire model URLs through the proxy (#2493)", async () => {
    const state: NativeInterceptState = { origin: "http://127.0.0.1:40006", ready: Promise.resolve("http://127.0.0.1:40006") };
    const { sink } = await withPatch(state, async (fetch) => {
        const res = await fetch("http://127.0.0.1:8317/v1beta/models/gemini-3.8-flash-high:streamGenerateContent?alt=sse", { method: "POST" });
        assert.equal(res.status, 200);
    });
    assert.deepEqual(sink, ["http://127.0.0.1:40006/bili/http://127.0.0.1:8317/v1beta/models/gemini-3.8-flash-high:streamGenerateContent?alt=sse"]);
});

test("install: rewrites namespaced Google-wire model URLs through the proxy (#5593)", async () => {
    const state: NativeInterceptState = { origin: "http://127.0.0.1:40008", ready: Promise.resolve("http://127.0.0.1:40008") };
    const { sink } = await withPatch(state, async (fetch) => {
        const res = await fetch("http://127.0.0.1:3425/v1beta/models/antigravity/gemini-3.8-flash:streamGenerateContent?alt=sse", { method: "POST" });
        assert.equal(res.status, 200);
    });
    assert.deepEqual(sink, ["http://127.0.0.1:40008/bili/http://127.0.0.1:3425/v1beta/models/antigravity/gemini-3.8-flash:streamGenerateContent?alt=sse"]);
});

test("install: already-routed Google-wire /bili/ request gets plugin headers re-stamped (#2493)", async () => {
    const state: NativeInterceptState = {
        origin: "http://127.0.0.1:40007",
        ready: Promise.resolve("http://127.0.0.1:40007"),
        headersFor: () => ({ "x-bili-plugin": "dsh", "x-bili-plugin-conversation": "session-g" }),
    };
    const { sink } = await withPatchRecording(state, async (fetch) => {
        const res = await fetch("http://127.0.0.1:40007/bili/http://127.0.0.1:8317/v1beta/models/gemini-3.8-flash-high:streamGenerateContent?alt=sse", { method: "POST" });
        assert.equal(res.status, 200);
    });
    assert.equal(sink.length, 1);
    assert.equal(sink[0].url, "http://127.0.0.1:40007/bili/http://127.0.0.1:8317/v1beta/models/gemini-3.8-flash-high:streamGenerateContent?alt=sse");
    assert.equal(sink[0].headers["x-bili-plugin"], "dsh");
    assert.equal(sink[0].headers["x-bili-plugin-conversation"], "session-g");
});

test("install: direct-to-proxy model requests stamp and learn the watermark channel (#5403/#5418)", async () => {
    const state: NativeInterceptState = { origin: "http://127.0.0.1:40009", ready: Promise.resolve("http://127.0.0.1:40009") };
    const saved = globalThis.fetch;
    _resetForTest();
    const counts: (string | null)[] = [];
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
        counts.push(new Headers(init?.headers ?? {}).get("x-bili-pf-count"));
        // Every success stamps the next turn's truth, like the real core.
        return new Response("{}", { status: 200, headers: { "x-bili-pf-seq": "8" } });
    }) as typeof fetch;
    try {
        assert.equal(installNativeFetchIntercept(state), true);
        // Seed one learned stamp the way a prior successful turn would have.
        pfChannel.pfLearnStamp({ "x-bili-plugin-conversation": "pf-self-sid" }, 200, new Headers({ "x-bili-pf-seq": "7" }));
        const direct = "http://127.0.0.1:40009/v1/chat/completions";
        const header = { "x-bili-plugin-conversation": "pf-self-sid" };
        // A self-addressed request (host dials the proxy root straight — dsh
        // profile bundles) must carry the learned count; before 7aa43e63 this
        // branch never stamped, so such lanes silently never seeded the channel.
        await fetch(direct, { method: "POST", headers: header });
        assert.equal(counts[0], "7");
        // ...and it learns symmetrically: the stamp this response carries
        // replaces what the next request sends.
        await fetch(direct, { method: "POST", headers: header });
        assert.equal(counts[1], "8");
    } finally {
        globalThis.fetch = saved;
        _resetForTest();
    }
});

test("install: waits for a not-yet-ready proxy before rewriting", async () => {
    let release: (v: string | undefined) => void = () => {};
    const ready = new Promise<string | undefined>((r) => {
        release = r;
    });
    const state: NativeInterceptState = { origin: undefined, ready, readyTimeoutMs: 5000 };
    const { sink } = await withPatch(state, async (fetch) => {
        const pending = fetch("http://127.0.0.1:8199/v1/messages");
        await new Promise((r) => setTimeout(r, 20));
        release("http://127.0.0.1:40002");
        const res = await pending;
        assert.equal(res.status, 200);
    });
    assert.deepEqual(sink, ["http://127.0.0.1:40002/bili/http://127.0.0.1:8199/v1/messages"]);
});

test("install: holds the first model request until toolsReady, then stamps (#1268)", async () => {
    let releaseTools: () => void = () => {};
    const toolsReady = new Promise<void>((r) => {
        releaseTools = r;
    });
    const state: NativeInterceptState = {
        origin: "http://127.0.0.1:40003",
        ready: Promise.resolve("http://127.0.0.1:40003"),
        toolsReady,
        headersFor: () => ({ "x-bili-plugin": "dsh", "x-bili-plugin-conversation": "session-1" }),
    };
    let releasedAt = 0;
    const { sink } = await withPatchRecording(state, async (fetch) => {
        const pending = fetch("http://127.0.0.1:8199/v1/messages");
        await new Promise((r) => setTimeout(r, 30));
        releaseTools();
        releasedAt = Date.now();
        const res = await pending;
        assert.equal(res.status, 200);
    });
    assert.equal(sink.length, 1);
    assert.ok(sink[0].at >= releasedAt - 5, "request held until toolsReady resolved (sent only after release)");
    assert.equal(sink[0].url, "http://127.0.0.1:40003/bili/http://127.0.0.1:8199/v1/messages");
    assert.equal(sink[0].headers["x-bili-plugin"], "dsh");
    assert.equal(sink[0].headers["x-bili-plugin-conversation"], "session-1");
});

test("install: beforeSend runs after the tools gate and before headersFor on rewrites (#2399)", async () => {
    const order: string[] = [];
    const state: NativeInterceptState = {
        origin: "http://127.0.0.1:40004",
        ready: Promise.resolve("http://127.0.0.1:40004"),
        toolsReady: Promise.resolve(),
        headersFor: () => {
            order.push("headersFor");
            return { "x-bili-plugin": "dsh" };
        },
        beforeSend: async () => {
            order.push("beforeSend");
        },
    };
    const { sink } = await withPatchRecording(state, async (fetch) => {
        const res = await fetch("http://127.0.0.1:8199/v1/messages", { method: "POST", body: "{}" });
        assert.equal(res.status, 200);
    });
    assert.deepEqual(order, ["beforeSend", "headersFor"]);
    assert.equal(sink.length, 1);
    assert.equal(sink[0].headers["x-bili-plugin"], "dsh");
});

test("install: a throwing beforeSend never breaks the request (#2399)", async () => {
    const state: NativeInterceptState = {
        origin: "http://127.0.0.1:40005",
        ready: Promise.resolve("http://127.0.0.1:40005"),
        beforeSend: async () => {
            throw new Error("adoption exploded");
        },
    };
    const { sink } = await withPatch(state, async (fetch) => {
        const res = await fetch("http://127.0.0.1:8199/v1/chat/completions", { method: "POST", body: "{}" });
        assert.equal(res.status, 200);
    });
    assert.equal(sink.length, 1);
});

test("install: routed /bili/ model URLs also await beforeSend before stamping (#2399)", async () => {
    const order: string[] = [];
    const state: NativeInterceptState = {
        origin: "http://127.0.0.1:40006",
        ready: Promise.resolve("http://127.0.0.1:40006"),
        toolsReady: Promise.resolve(),
        headersFor: () => {
            order.push("headersFor");
            return { "x-bili-plugin": "dsh" };
        },
        beforeSend: async () => {
            order.push("beforeSend");
        },
    };
    const { sink } = await withPatchRecording(state, async (fetch) => {
        const res = await fetch("http://127.0.0.1:40006/bili/http://127.0.0.1:8199/v1/messages", { method: "POST", body: "{}" });
        assert.equal(res.status, 200);
    });
    assert.deepEqual(order, ["beforeSend", "headersFor"]);
    assert.equal(sink.length, 1);
    assert.equal(sink[0].headers["x-bili-plugin"], "dsh");
});

test("install: toolsReady timeout falls back to wire mode; later requests stamp (#1268)", async () => {
    let readyFlag = false;
    const toolsReady = new Promise<void>((r) => {
        setTimeout(() => {
            readyFlag = true;
            r();
        }, 150);
    });
    const state: NativeInterceptState = {
        origin: "http://127.0.0.1:40004",
        ready: Promise.resolve("http://127.0.0.1:40004"),
        toolsReady,
        readyTimeoutMs: 40,
        headersFor: () => (readyFlag ? { "x-bili-plugin": "dsh" } : undefined),
    };
    const { sink } = await withPatchRecording(state, async (fetch) => {
        const res = await fetch("http://127.0.0.1:8199/v1/messages");
        assert.equal(res.status, 200);
        await new Promise((r) => setTimeout(r, 160));
        const res2 = await fetch("http://127.0.0.1:8199/v1/messages");
        assert.equal(res2.status, 200);
    });
    assert.equal(sink.length, 2);
    assert.equal(sink[0].headers["x-bili-plugin"], undefined, "gate timed out — first request un-stamped (wire mode)");
    assert.equal(sink[1].headers["x-bili-plugin"], "dsh", "registration landed — later request stamped");
});

test("install: routed /bili/ model URLs also hold for toolsReady before stamping (#1268)", async () => {
    let releaseTools: () => void = () => {};
    const toolsReady = new Promise<void>((r) => {
        releaseTools = r;
    });
    const state: NativeInterceptState = {
        origin: "http://127.0.0.1:40005",
        ready: Promise.resolve("http://127.0.0.1:40005"),
        toolsReady,
        headersFor: () => ({ "x-bili-plugin": "dsh", "x-bili-plugin-conversation": "session-9" }),
    };
    let releasedAt = 0;
    const { sink } = await withPatchRecording(state, async (fetch) => {
        const pending = fetch("http://127.0.0.1:40005/bili/http://127.0.0.1:8199/v1/messages");
        await new Promise((r) => setTimeout(r, 30));
        releaseTools();
        releasedAt = Date.now();
        const res = await pending;
        assert.equal(res.status, 200);
    });
    assert.equal(sink.length, 1);
    assert.ok(sink[0].at >= releasedAt - 5, "routed request held until toolsReady resolved (sent only after release)");
    assert.equal(sink[0].url, "http://127.0.0.1:40005/bili/http://127.0.0.1:8199/v1/messages");
    assert.equal(sink[0].headers["x-bili-plugin"], "dsh");
    assert.equal(sink[0].headers["x-bili-plugin-conversation"], "session-9");
});

test("install: falls back to direct when the bootstrap fails/times out", async () => {
    const state: NativeInterceptState = { origin: undefined, ready: Promise.resolve(undefined), readyTimeoutMs: 50 };
    const { sink } = await withPatch(state, async (fetch) => {
        const res = await fetch("http://127.0.0.1:8199/v1/messages");
        assert.equal(res.status, 200);
    });
    assert.deepEqual(sink, ["http://127.0.0.1:8199/v1/messages"]);
});

test("install: leaves non-model URLs untouched", async () => {
    const state: NativeInterceptState = { origin: "http://127.0.0.1:40001", ready: Promise.resolve("http://127.0.0.1:40001") };
    const { sink } = await withPatch(state, async (fetch) => {
        await fetch("https://registry.npmjs.org/billion-context");
        await fetch("http://127.0.0.1:40001/__bili/plugin/manifest");
    });
    assert.deepEqual(sink, ["https://registry.npmjs.org/billion-context", "http://127.0.0.1:40001/__bili/plugin/manifest"]);
});

test("install: non-model-API URLs fire onUnroutedModelUrl so direct sends are visible (#1290)", async () => {
    const unrouted: string[] = [];
    const state: NativeInterceptState = {
        origin: "http://127.0.0.1:40001",
        ready: Promise.resolve("http://127.0.0.1:40001"),
        onUnroutedModelUrl: (u) => { unrouted.push(u); },
    };
    const { sink } = await withPatch(state, async (fetch) => {
        // A third-party plugin's custom wire (commandcode's Go plan, POST) —
        // not a recognized model endpoint, so it goes direct AND is reported.
        await fetch("https://api.commandcode.example/alpha/generate", { method: "POST" });
        await fetch("https://api.commandcode.example/alpha/generate", { method: "POST" });
        // A real model endpoint — routed, never reported as unrouted.
        await fetch("http://127.0.0.1:8199/v1/messages");
        // Bili's own control plane — direct by design, never reported either.
        await fetch("http://127.0.0.1:40001/__bili/plugin/manifest");
        await fetch("http://127.0.0.1:40001/bili/openai/http://127.0.0.1:9/alpha/generate");
    });
    assert.ok(sink.includes("https://api.commandcode.example/alpha/generate"), "custom wire sent direct");
    assert.ok(sink.includes("http://127.0.0.1:40001/bili/http://127.0.0.1:8199/v1/messages"), "model endpoint routed");
    assert.equal(unrouted.length, 2, "hook fires per unrouted request (host dedups)");
    for (const u of unrouted) assert.ok(u.endsWith("/alpha/generate"), `unexpected unrouted: ${u}`);
});

test("install: only POST fires onUnroutedModelUrl — registry/catalog/git GETs stay silent (#1657)", async () => {
    const unrouted: string[] = [];
    const state: NativeInterceptState = {
        origin: "http://127.0.0.1:40001",
        ready: Promise.resolve("http://127.0.0.1:40001"),
        onUnroutedModelUrl: (u) => { unrouted.push(u); },
    };
    const { sink } = await withPatch(state, async (fetch) => {
        // dsh plugin-manager boot traffic (#1657 repro): npm registry / CDN
        // catalog / git refs — all pass through direct and UNREPORTED.
        await fetch("https://mirrors.cloud.tencent.com/npm/dshmarket/latest");
        await fetch("https://cdn.jsdelivr.net/gh/duhu2000/dsh-mcp-connector-registry@main/catalog.json");
        await fetch("https://github.com/142475/dsh-pocket.git/info/refs");
        await fetch("https://api.github.com/repos/duhu2000/dsh-mcp-connector/releases/latest");
        // Non-model custom wire via other methods — also unreported.
        await fetch("https://api.commandcode.example/alpha/generate");
        await fetch("https://api.commandcode.example/alpha/generate", { method: "HEAD" });
        // The same custom wire as POST — the #1290 case, still reported.
        // Lowercase init method and Request-object method both count.
        await fetch("https://api.commandcode.example/alpha/generate", { method: "post" });
        await fetch(new Request("https://api.commandcode.example/alpha/generate", { method: "POST" }));
    });
    assert.equal(sink.length, 8, "every request still passes through direct");
    assert.deepEqual(
        unrouted,
        ["https://api.commandcode.example/alpha/generate", "https://api.commandcode.example/alpha/generate"],
        "only POSTs fire the hook",
    );
});

test("install: proxy-origin URLs are never re-proxied (self guard)", async () => {
    const state: NativeInterceptState = { origin: "http://127.0.0.1:40001", ready: Promise.resolve("http://127.0.0.1:40001") };
    const { sink } = await withPatch(state, async (fetch) => {
        await fetch("http://127.0.0.1:40001/v1/messages");
    });
    assert.deepEqual(sink, ["http://127.0.0.1:40001/v1/messages"]);
});

test("install: TypeError triggers one respawn + retry", async () => {
    const calls: string[] = [];
    const responses: string[] = [];
    const saved = globalThis.fetch;
    _resetForTest();
    let failNext = true;
    globalThis.fetch = (async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url;
        calls.push(url);
        if (failNext) {
            failNext = false;
            throw new TypeError("fetch failed");
        }
        return new Response("{}", { status: 200 });
    }) as typeof fetch;
    const state: NativeInterceptState = { origin: "http://127.0.0.1:40001", ready: Promise.resolve("http://127.0.0.1:40001"), respawn: undefined, onResponse: (u) => responses.push(u) };
    try {
        assert.equal(installNativeFetchIntercept(state), true);
        state.respawn = () => {
            state.origin = "http://127.0.0.1:40009";
            state.ready = Promise.resolve("http://127.0.0.1:40009");
            return Promise.resolve("http://127.0.0.1:40009");
        };
        const res = await globalThis.fetch("http://127.0.0.1:8199/v1/messages");
        assert.equal(res.status, 200);
        assert.deepEqual(calls, [
            "http://127.0.0.1:40001/bili/http://127.0.0.1:8199/v1/messages",
            "http://127.0.0.1:40009/bili/http://127.0.0.1:8199/v1/messages",
        ]);
        // #3248: the ack channel must fire on the RECOVERED retry too, keyed
        // by the host-requested URL — without it the incremental plan's ack
        // is lost and the conversation degrades to full resend after one
        // proxy blip.
        assert.deepEqual(responses, ["http://127.0.0.1:8199/v1/messages"]);
        assert.equal(state.origin, "http://127.0.0.1:40009");
    } finally {
        globalThis.fetch = saved;
        _resetForTest();
    }
});

test("install: onResponse carries THIS dispatch's outgoing headers, per request (#3329)", async () => {
    const seen: Array<{ url: string; headers?: Record<string, string> }> = [];
    let n = 0;
    const state: NativeInterceptState = {
        origin: "http://127.0.0.1:40001",
        ready: Promise.resolve("http://127.0.0.1:40001"),
        beforeSend: async (_url, init) => {
            // Stamp a per-request correlation id, exactly like the
            // incremental adapters do.
            n += 1;
            if (init !== undefined) {
                const h = new Headers(init.headers);
                h.set("x-bili-turn-id", `t-${n}`);
                init.headers = h;
            }
        },
        onResponse: (url, _resp, headers) => { seen.push({ url, headers }); },
    };
    await withPatchRecording(state, async (fetch) => {
        // Two dispatches on the SAME provider URL (string + init shape — the
        // dsh/omp lanes): each must get back its OWN stamped headers.
        await fetch("http://127.0.0.1:8199/v1/messages", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
        await fetch("http://127.0.0.1:8199/v1/messages", { method: "POST", headers: { "content-type": "application/json", "x-extra": "second" }, body: "{}" });
        // Request-object shape (the opencode lane): the host stamps the
        // correlation id onto the Request itself before fetch.
        const req = new Request("http://127.0.0.1:8199/v1/messages", { method: "POST", headers: { "x-req": "r", "x-bili-turn-id": "t-pre" }, body: "{}" });
        await fetch(req);
    });
    assert.equal(seen.length, 3, "onResponse fired once per dispatch");
    for (const s of seen) assert.equal(s.url, "http://127.0.0.1:8199/v1/messages", "host-requested url stays the key context");
    assert.equal(seen[0].headers?.["x-bili-turn-id"], "t-1");
    assert.equal(seen[0].headers?.["content-type"], "application/json", "original outgoing headers ride along");
    assert.equal(seen[1].headers?.["x-bili-turn-id"], "t-2", "the second same-URL response carries the second dispatch's id, not the first's");
    assert.equal(seen[1].headers?.["x-extra"], "second");
    assert.equal(seen[2].headers?.["x-bili-turn-id"], "t-pre", "Request-object inputs carry their own pre-stamped id through the rewrite");
    assert.equal(seen[2].headers?.["x-req"], "r");
});

test("install: second install is a no-op while active", async () => {
    const state: NativeInterceptState = { origin: "http://127.0.0.1:40001", ready: Promise.resolve("http://127.0.0.1:40001") };
    const saved = globalThis.fetch;
    _resetForTest();
    globalThis.fetch = fakeFetch([]);
    try {
        assert.equal(installNativeFetchIntercept(state), true);
        assert.equal(installNativeFetchIntercept(state), false);
    } finally {
        globalThis.fetch = saved;
        _resetForTest();
    }
});

test("install: a hot-reimport rebinds routing to the new instance's state (#3394)", async () => {
    // Two distinct module instances: A booted first, B is the FRESH state a
    // host hot-reimport (DSH profile recomposition) re-applies in the SAME
    // process with no reset in between.
    const calls = await runHotReplace(async (api) => {
        const a = api.world("http://127.0.0.1:40901", () => ({ "x-bili-test": "A" }));
        assert.equal(a.install(), true);
        // The hot-reimport path: install again with B's state. One chain per
        // process (returns false) but the live slot must rebind to B.
        const b = api.world("http://127.0.0.1:40902", () => ({ "x-bili-test": "B" }));
        assert.equal(b.install(), false);
        await api.request("http://127.0.0.1:8199/v1/messages");
    });
    // Routing must follow B — the newest applied instance: B's origin rewrite
    // AND B's header stamp. Pre-#3394 the chain closed over A → 40901 + "A".
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "http://127.0.0.1:40902/bili/http://127.0.0.1:8199/v1/messages");
    assert.equal(calls[0].headers["x-bili-test"], "B");
});

test("install: a same-instance re-activation outranks an older activation's late dispose (#3394)", async () => {
    // Deactivate/reactivate (#2082/#2101) re-applies the SAME module-level
    // state object under a fresh context. If activation 1's effect cleanup
    // fires LATE — after activation 2's apply() already rebound the slot —
    // object identity cannot tell the activations apart; only the install
    // generation can. A wrong clear here silently drops routing to direct
    // until restart: the exact bug class #3394 fixes.
    const calls = await runHotReplace(async (api) => {
        const w = api.world("http://127.0.0.1:40903", () => ({ "x-bili-test": "same" }));
        assert.equal(w.install(), true);
        // Activation 1's effect runs post-commit: capture its disposer.
        const disposeActivation1 = w.captureDispose();
        // Re-activation: same state object, fresh context, no reset in between.
        assert.equal(w.install(), false);
        disposeActivation1();
        await api.request("http://127.0.0.1:8199/v1/messages");
    });
    // The late dispose must be a no-op: routing still rides the rebound slot.
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "http://127.0.0.1:40903/bili/http://127.0.0.1:8199/v1/messages");
    assert.equal(calls[0].headers["x-bili-test"], "same");
});

test("install: a missing live-state slot refuses an oversized direct model request (#5405)", async () => {
    const saved = globalThis.fetch;
    _resetForTest();
    const sink: string[] = [];
    globalThis.fetch = fakeFetch(sink);
    try {
        const state: NativeInterceptState = { origin: "http://127.0.0.1:40905", ready: Promise.resolve("http://127.0.0.1:40905") };
        assert.equal(installNativeFetchIntercept(state), true);
        // Simulate the exact #3394 teardown shape: the slot is empty but the
        // shared fetch chain is still installed.
        liveStateSlotEffect(state)()();
        const res = await globalThis.fetch("http://127.0.0.1:8199/v1/messages", {
            method: "POST",
            body: "x".repeat(MAX_SILENT_DIRECT_BODY_BYTES + 1),
        });
        assert.equal(res.status, 422);
        assert.equal(res.headers.get("x-bili-gate"), "oversize-refusal-no-live-state");
        assert.equal(((await res.json()) as { error: { retryable: boolean } }).error.retryable, true);
        // Negative rows: small model POSTs, GETs, and non-model URLs keep the
        // clean by-design direct path while the slot is empty.
        assert.equal((await globalThis.fetch("http://127.0.0.1:8199/v1/messages", { method: "POST", body: "{}" })).status, 200);
        assert.equal((await globalThis.fetch("http://127.0.0.1:8199/v1/messages")).status, 200);
        assert.equal((await globalThis.fetch("https://example.com/upload", { method: "POST", body: "x".repeat(MAX_SILENT_DIRECT_BODY_BYTES + 1) })).status, 200);
        assert.deepEqual(sink, ["http://127.0.0.1:8199/v1/messages", "http://127.0.0.1:8199/v1/messages", "https://example.com/upload"], "only the oversized model POST is refused");
    } finally {
        globalThis.fetch = saved;
        _resetForTest();
    }
});

test("install: an empty-slot body under the byte cap but over the model window is refused locally (#5996)", async () => {
    const saved = globalThis.fetch;
    _resetForTest();
    const sink: string[] = [];
    globalThis.fetch = fakeFetch(sink);
    try {
        // A lane that stamps the model window onto every proxied request — this
        // is the only window source the empty-slot branch can ever see (#4894).
        const state: NativeInterceptState = {
            origin: "http://127.0.0.1:40921",
            ready: Promise.resolve("http://127.0.0.1:40921"),
            headersFor: () => ({ "x-bili-plugin-context-window": "1000" }),
        };
        assert.equal(installNativeFetchIntercept(state), true);
        // Steady state: one live request rides the proxy. This single route is
        // what stamps the process-level last-known window the doom check relies on.
        assert.equal((await globalThis.fetch("http://127.0.0.1:8199/v1/messages", { method: "POST", body: "{}" })).status, 200);
        assert.equal(sink[0], "http://127.0.0.1:40921/bili/http://127.0.0.1:8199/v1/messages");
        // Now the slot empties (dsh deactivate/reactivate, #2082/#2101). A 4 MiB
        // body is under the 8 MiB byte cap yet prices at ~1.19M tokens against the
        // 1M floor window — the OLD code sent it raw upstream (provider 400); the
        // fix refuses it locally with the same retryable 422 class as the byte cap.
        liveStateSlotEffect(state)()();
        const res = await globalThis.fetch("http://127.0.0.1:8199/v1/messages", { method: "POST", body: "x".repeat(4 * 1024 * 1024) });
        assert.equal(res.status, 422);
        assert.equal(res.headers.get("x-bili-gate"), "oversize-refusal-no-live-state");
        const j = (await res.json()) as { error?: { message: string; retryable: boolean } };
        assert.match(j.error?.message ?? "", /token/, "refusal names the token-window basis, not the byte ceiling");
        assert.match(j.error?.message ?? "", /1,000,000/, "names the resolved window");
        assert.equal(j.error?.retryable, true, "still a retryable policy refusal");
        // Negative row: a body that fits under the known window still rides direct
        // while the slot is empty — the guard must not over-refuse in-window work.
        const inWindow = "x".repeat(1 * 1024 * 1024); // 1 MiB → ~299K est tokens < 1M window
        assert.equal((await globalThis.fetch("http://127.0.0.1:8199/v1/messages", { method: "POST", body: inWindow })).status, 200, "in-window body stays direct");
        assert.deepEqual(sink.slice(1), ["http://127.0.0.1:8199/v1/messages"], "only the in-window send reaches the provider");
    } finally {
        globalThis.fetch = saved;
        _resetForTest();
    }
});

test("install: an empty-slot body over the window fails OPEN until a lane has stamped one (#5996 cold start)", async () => {
    const saved = globalThis.fetch;
    _resetForTest();
    const sink: string[] = [];
    globalThis.fetch = fakeFetch(sink);
    try {
        // No headersFor → nothing ever stamps the last-known window → cold start.
        const state: NativeInterceptState = { origin: "http://127.0.0.1:40922", ready: Promise.resolve("http://127.0.0.1:40922") };
        assert.equal(installNativeFetchIntercept(state), true);
        liveStateSlotEffect(state)()();
        // Same 4 MiB shape as above: under the byte cap, over any real window —
        // but with no window ever seen the fix must NOT invent a refusal; it fails
        // open to today's byte-cap-only semantics (direct 200).
        const res = await globalThis.fetch("http://127.0.0.1:8199/v1/messages", { method: "POST", body: "x".repeat(4 * 1024 * 1024) });
        assert.equal(res.status, 200, "cold start fails open: no window → byte-cap-only direct path");
        assert.deepEqual(sink, ["http://127.0.0.1:8199/v1/messages"]);
    } finally {
        globalThis.fetch = saved;
        _resetForTest();
    }
});

test("install: an empty-slot refusal names a >=1M resolved window verbatim (#5996)", async () => {
    const saved = globalThis.fetch;
    _resetForTest();
    const sink: string[] = [];
    globalThis.fetch = fakeFetch(sink);
    try {
        // Resolved window at/above the 1M floor: declaredWindow === window, so
        // the refusal must name it as THE window (the short form), not as a
        // floored local bar — the sibling fallbackOversizeRefusal distinction.
        const state: NativeInterceptState = {
            origin: "http://127.0.0.1:40923",
            ready: Promise.resolve("http://127.0.0.1:40923"),
            headersFor: () => ({ "x-bili-plugin-context-window": "2000000" }),
        };
        assert.equal(installNativeFetchIntercept(state), true);
        assert.equal((await globalThis.fetch("http://127.0.0.1:8199/v1/messages", { method: "POST", body: "{}" })).status, 200);
        liveStateSlotEffect(state)()();
        // 7.5 MiB < 8 MiB cap, ~2.24M est tokens > the 2M resolved window.
        const res = await globalThis.fetch("http://127.0.0.1:8199/v1/messages", { method: "POST", body: "x".repeat(7.5 * 1024 * 1024) });
        assert.equal(res.status, 422);
        assert.equal(res.headers.get("x-bili-gate"), "oversize-refusal-no-live-state");
        const j = (await res.json()) as { error?: { message: string } };
        assert.match(j.error?.message ?? "", /2,000,000/, "names the resolved window");
        assert.doesNotMatch(j.error?.message ?? "", /local bar/, "a >=1M resolved window is named as the window, not the floored bar");
    } finally {
        globalThis.fetch = saved;
        _resetForTest();
    }
});

test("the silent-direct ceiling defaults to 8 MiB and honors BILI_SILENT_DIRECT_MAX_MB (#5405 follow-up, #5826 review)", async () => {
    const savedEnv = process.env.BILI_SILENT_DIRECT_MAX_MB;
    const saved = globalThis.fetch;
    _resetForTest();
    const sink: string[] = [];
    globalThis.fetch = fakeFetch(sink);
    try {
        assert.equal(MAX_SILENT_DIRECT_BODY_BYTES, 8 * 1024 * 1024, "default ceiling is 8 MiB");
        const state: NativeInterceptState = { origin: "http://127.0.0.1:40913", ready: Promise.resolve("http://127.0.0.1:40913") };
        assert.equal(installNativeFetchIntercept(state), true);
        liveStateSlotEffect(state)()();
        // A ~3 MiB body (the shape of an in-window image-heavy session) died
        // at the old 2 MiB default with a retryable 422 that could never
        // succeed; under the new default it rides the clean direct path.
        const imgish = "x".repeat(3 * 1024 * 1024);
        assert.equal((await globalThis.fetch("http://127.0.0.1:8199/v1/chat/completions", { method: "POST", body: imgish })).status, 200, "3 MiB passes the 8 MiB default");
        // The knob lowers the ceiling for installs that want the tight guard.
        process.env.BILI_SILENT_DIRECT_MAX_MB = "1";
        const refused = await globalThis.fetch("http://127.0.0.1:8199/v1/chat/completions", { method: "POST", body: imgish });
        assert.equal(refused.status, 422);
        assert.equal(refused.headers.get("x-bili-gate"), "oversize-refusal-no-live-state");
        // Invalid values fall back to the default (tiny body passes again).
        for (const bad of ["abc", "0", "-2", ""]) {
            process.env.BILI_SILENT_DIRECT_MAX_MB = bad;
            assert.equal((await globalThis.fetch("http://127.0.0.1:8199/v1/messages", { method: "POST", body: "{}" })).status, 200);
        }
        delete process.env.BILI_SILENT_DIRECT_MAX_MB;
        assert.equal((await globalThis.fetch("http://127.0.0.1:8199/v1/chat/completions", { method: "POST", body: imgish })).status, 200, "default restored");
        assert.deepEqual(
            sink.filter((u) => u.includes("chat/completions")),
            ["http://127.0.0.1:8199/v1/chat/completions", "http://127.0.0.1:8199/v1/chat/completions"],
            "only the two default-cap 3 MiB sends pass",
        );
    } finally {
        globalThis.fetch = saved;
        if (savedEnv === undefined) delete process.env.BILI_SILENT_DIRECT_MAX_MB;
        else process.env.BILI_SILENT_DIRECT_MAX_MB = savedEnv;
        _resetForTest();
    }
});

test("install: a missing live-state slot logs direct sends once per generation (#5405)", async () => {
    const saved = process.env.XDG_STATE_HOME;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "bili-5405-state-log-"));
    process.env.XDG_STATE_HOME = root;
    const logFile = path.join(root, "billion-context", "bili.log");
    try {
        const state: NativeInterceptState = { origin: "http://127.0.0.1:40907", ready: Promise.resolve("http://127.0.0.1:40907") };
        const { sink } = await withPatch(state, async (fetch) => {
            liveStateSlotEffect(state)()();
            await fetch("http://127.0.0.1:8199/v1/messages", { method: "POST", body: "{}" });
            await fetch("http://127.0.0.1:8199/v1/messages", { method: "POST", body: "{}" });
        });
        assert.equal(sink.length, 2, "small direct sends still reach the provider");
        const lines = fs.readFileSync(logFile, "utf8").split("\n");
        const missing = lines.filter((l) => l.includes("intercept state missing"));
        assert.equal(missing.length, 1, "one warning per live-state generation");
        assert.match(missing[0], /\[warn\]/);
        assert.match(missing[0], /127\.0\.0\.1:8199/);
        assert.equal(lines.filter((l) => l.includes("live-state cleared")).length, 1);
    } finally {
        if (saved === undefined) delete process.env.XDG_STATE_HOME; else process.env.XDG_STATE_HOME = saved;
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("install: an unattributed oversized request is refused before direct send (#5405)", async () => {
    const state: NativeInterceptState = {
        origin: "http://127.0.0.1:40906",
        ready: Promise.resolve("http://127.0.0.1:40906"),
        takeoverGate: () => false,
    };
    const { sink } = await withPatch(state, async (fetch) => {
        const res = await fetch("http://127.0.0.1:8199/v1/messages", {
            method: "POST",
            body: "x".repeat(MAX_SILENT_DIRECT_BODY_BYTES + 1),
        });
        assert.equal(res.status, 422);
        assert.equal(res.headers.get("x-bili-gate"), "oversize-refusal-unattributed-bytes");
        assert.equal(((await res.json()) as { error: { retryable: boolean } }).error.retryable, true);
    });
    assert.deepEqual(sink, [], "the oversized request must not reach the provider");
});

test("install: the unattributed byte-cap refusal names the incompressible media share (#7450)", async () => {
    const savedEnv = process.env.BILI_SILENT_DIRECT_MAX_MB;
    process.env.BILI_SILENT_DIRECT_MAX_MB = "1"; // 1 MiB cap keeps the test bodies small
    const cap = 1024 * 1024;
    try {
        const state: NativeInterceptState = {
            origin: "http://127.0.0.1:40914",
            ready: Promise.resolve("http://127.0.0.1:40914"),
            takeoverGate: () => false,
        };
        const { sink } = await withPatch(state, async (fetch) => {
            // Dead-end case: the inline media alone exceeds the ceiling — no
            // folding can ever bring the body under it.
            const deadMedia = `data:image/png;base64,${"A".repeat(1_200_000)}`;
            const deadBody = JSON.stringify({
                model: "m",
                messages: [{ role: "user", content: [
                    { type: "text", text: "hi" },
                    { type: "image_url", image_url: { url: deadMedia } },
                ] }],
            });
            assert.ok(Buffer.byteLength(deadBody) > cap, "dead-end body exceeds the 1 MiB cap");
            const dead = await fetch("http://127.0.0.1:8199/v1/chat/completions", { method: "POST", body: deadBody });
            assert.equal(dead.status, 422);
            assert.equal(dead.headers.get("x-bili-gate"), "oversize-refusal-unattributed-bytes");
            const dj = (await dead.json()) as { error: { message: string } };
            assert.match(dj.error.message, new RegExp(deadMedia.length.toLocaleString("en-US") + " B is inline media"));
            assert.match(dj.error.message, /media alone already exceeds the ceiling/);

            // Foldable case: media under the ceiling, text pushes the total over —
            // the remainder is text a bili session can fold.
            const foldMedia = `data:image/png;base64,${"A".repeat(900_000)}`;
            const foldBody = JSON.stringify({
                model: "m",
                messages: [{ role: "user", content: [
                    { type: "text", text: "pad".repeat(60_000) },
                    { type: "image_url", image_url: { url: foldMedia } },
                ] }],
            });
            assert.ok(Buffer.byteLength(foldBody) > cap, "foldable body exceeds the 1 MiB cap");
            const fold = await fetch("http://127.0.0.1:8199/v1/chat/completions", { method: "POST", body: foldBody });
            assert.equal(fold.status, 422);
            const fj = (await fold.json()) as { error: { message: string } };
            assert.match(fj.error.message, new RegExp(foldMedia.length.toLocaleString("en-US") + " B is inline media"));
            assert.match(fj.error.message, /the rest is text a bili-managed session can fold/);

            // Negative: a pure-text body over the cap keeps the legacy wording —
            // no media claim, no byte-count basis change.
            const text = await fetch("http://127.0.0.1:8199/v1/chat/completions", { method: "POST", body: "x".repeat(cap + 1) });
            assert.equal(text.status, 422);
            const tj = (await text.json()) as { error: { message: string } };
            assert.doesNotMatch(tj.error.message, /inline media/);
            assert.match(tj.error.message, /Route the conversation through a bili-managed session/);
        });
        assert.deepEqual(sink, [], "the oversized requests must not reach the provider");
    } finally {
        if (savedEnv === undefined) delete process.env.BILI_SILENT_DIRECT_MAX_MB;
        else process.env.BILI_SILENT_DIRECT_MAX_MB = savedEnv;
    }
});

test("install: a missing live-state slot refuses an oversized Request-object model body too (#5405/#5408)", async () => {
    const saved = globalThis.fetch;
    _resetForTest();
    const sink: string[] = [];
    globalThis.fetch = fakeFetch(sink);
    try {
        const state: NativeInterceptState = { origin: "http://127.0.0.1:40908", ready: Promise.resolve("http://127.0.0.1:40908") };
        assert.equal(installNativeFetchIntercept(state), true);
        liveStateSlotEffect(state)()();
        const req = new Request("http://127.0.0.1:8199/v1/chat/completions", { method: "POST", body: "x".repeat(MAX_SILENT_DIRECT_BODY_BYTES + 1) });
        const res = await globalThis.fetch(req);
        assert.equal(res.status, 422);
        assert.equal(res.headers.get("x-bili-gate"), "oversize-refusal-no-live-state");
        assert.equal(req.bodyUsed, false, "the probe reads a clone — the original stays sendable (#2496)");
        assert.deepEqual(sink, [], "Request-carried bodies must be measured, not skipped");
    } finally {
        globalThis.fetch = saved;
        _resetForTest();
    }
});

test("install: the ceiling boundary — exactly at it passes, one byte over refuses (#5405/#5408)", async () => {
    const saved = globalThis.fetch;
    _resetForTest();
    const sink: string[] = [];
    globalThis.fetch = fakeFetch(sink);
    try {
        const state: NativeInterceptState = { origin: "http://127.0.0.1:40909", ready: Promise.resolve("http://127.0.0.1:40909") };
        assert.equal(installNativeFetchIntercept(state), true);
        liveStateSlotEffect(state)()();
        const url = "http://127.0.0.1:8199/v1/chat/completions";
        const atCeiling = await globalThis.fetch(url, { method: "POST", body: "x".repeat(MAX_SILENT_DIRECT_BODY_BYTES) });
        assert.equal(atCeiling.status, 200, "at the ceiling the by-design pass-through holds");
        const over = await globalThis.fetch(url, { method: "POST", body: "x".repeat(MAX_SILENT_DIRECT_BODY_BYTES + 1) });
        assert.equal(over.status, 422);
        assert.deepEqual(sink, [url], "only the under-ceiling dispatch reached the provider");
    } finally {
        globalThis.fetch = saved;
        _resetForTest();
    }
});

test("install: an unreadable stream body fails open when the slot is empty (#5405/#5408)", async () => {
    const stream = new ReadableStream<Uint8Array>({
        start(controller) {
            controller.enqueue(new Uint8Array(MAX_SILENT_DIRECT_BODY_BYTES + 1));
            controller.close();
        },
    });
    const saved = globalThis.fetch;
    _resetForTest();
    const sink: string[] = [];
    globalThis.fetch = fakeFetch(sink);
    try {
        const state: NativeInterceptState = { origin: "http://127.0.0.1:40910", ready: Promise.resolve("http://127.0.0.1:40910") };
        assert.equal(installNativeFetchIntercept(state), true);
        liveStateSlotEffect(state)()();
        const res = await globalThis.fetch("http://127.0.0.1:8199/v1/messages", { method: "POST", body: stream });
        assert.equal(res.status, 200, "never a false refusal from missing data");
        assert.equal(sink.length, 1);
    } finally {
        globalThis.fetch = saved;
        _resetForTest();
    }
});

test("install: incident shape — declared window 262144 with a ~3 MiB body is refused by the ceiling, not the floored-out doom math (#5405/#5408)", async () => {
    // The #4079 floor makes the doom bar max(262144, 1_000_000) tokens ≈ 4 MB
    // of bytes/4 reach; a 3 MiB body sails past it even though it exceeds the
    // declared window by ~3.7×. That is how the 975K-token field shape would
    // have slipped the gate path too.
    // The #5826 release review raised the DEFAULT ceiling to 8 MiB (owner
    // ruling: media-blind raw bytes killed in-window image sessions), and at
    // 8 MiB no body can sit between the ceiling and the 4 MB doom bar — so
    // this isolation pin sets the knob back to 2 MiB (which also proves the
    // knob takes effect on the unattributed arm).
    const savedEnv = process.env.BILI_SILENT_DIRECT_MAX_MB;
    process.env.BILI_SILENT_DIRECT_MAX_MB = "2";
    const state: NativeInterceptState = {
        origin: "http://127.0.0.1:40911",
        ready: Promise.resolve("http://127.0.0.1:40911"),
        takeoverGate: () => false,
    };
    try {
        const { sink } = await withPatch(state, async (fetch) => {
            const res = await fetch("http://127.0.0.1:8199/v1/chat/completions", {
                method: "POST",
                headers: { "x-bili-plugin-context-window": "262144" },
                body: "d".repeat(3 * 1024 * 1024),
            });
            assert.equal(res.status, 422);
            assert.equal(res.headers.get("x-bili-gate"), "oversize-refusal-unattributed-bytes", "ceiling arm, not the floored-out doom arm");
        });
        assert.deepEqual(sink, []);
    } finally {
        if (savedEnv === undefined) delete process.env.BILI_SILENT_DIRECT_MAX_MB;
        else process.env.BILI_SILENT_DIRECT_MAX_MB = savedEnv;
    }
});

test("install: degraded proxy-down direct sends keep window-math-only behavior — the ceiling does not apply (#5405/#5408)", async () => {
    // Scoping pin: non-degraded callers only. With no window source the doom
    // math is disarmed and #4079/#4516 say fail open — a known large window on
    // those paths can genuinely fit a big body (#4894 per-request resolution).
    const state: NativeInterceptState = { origin: undefined, ready: Promise.resolve(undefined) };
    const { sink, result } = await withPatch(state, async (fetch) => {
        return fetch("http://127.0.0.1:8199/v1/chat/completions", { method: "POST", body: "e".repeat(3 * 1024 * 1024) });
    });
    assert.equal(result.status, 200, "degraded direct send unchanged when the doom math is disarmed");
    assert.deepEqual(sink, ["http://127.0.0.1:8199/v1/chat/completions"]);
});

test("install: a restored lane body over the ceiling is refused even if the original request was small (#5405/#5408)", async () => {
    const state: NativeInterceptState = {
        origin: "http://127.0.0.1:40912",
        ready: Promise.resolve("http://127.0.0.1:40912"),
        takeoverGate: () => false,
        prepareDirectSend: async () => ({ outcome: "restored", body: "f".repeat(MAX_SILENT_DIRECT_BODY_BYTES + 1) }),
    };
    const { sink } = await withPatch(state, async (fetch) => {
        const res = await fetch("http://127.0.0.1:8199/v1/chat/completions", { method: "POST", body: "{}" });
        assert.equal(res.status, 422);
        assert.equal(res.headers.get("x-bili-gate"), "oversize-refusal-unattributed-bytes");
    });
    assert.deepEqual(sink, [], "what goes out is the RESTORED body — measure that, not the original");
});

test("install: the latest activation's own teardown clears the slot to clean direct (#3394)", async () => {
    const calls = await runHotReplace(async (api) => {
        const w = api.world("http://127.0.0.1:40904");
        assert.equal(w.install(), true);
        w.captureDispose()();
        await api.request("http://127.0.0.1:8199/v1/messages");
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "http://127.0.0.1:8199/v1/messages", "empty slot passes through direct, unrewritten");
});

test("install: successive hot-reimports keep routing on the newest world, stale disposers stay no-ops (#3617-E①)", async () => {
    // The shared driver's generalization case beyond the original #3394 trio:
    // three applied instances (A superseded by B superseded by C) plus A's
    // LATE dispose landing after C took over — routing must ride C end to end.
    const calls = await runHotReplace(async (api) => {
        const a = api.world("http://127.0.0.1:40911", () => ({ "x-bili-test": "A" }));
        assert.equal(a.install(), true);
        const disposeA = a.captureDispose();
        const b = api.world("http://127.0.0.1:40912", () => ({ "x-bili-test": "B" }));
        assert.equal(b.install(), false);
        const c = api.world("http://127.0.0.1:40913", () => ({ "x-bili-test": "C" }));
        assert.equal(c.install(), false);
        disposeA();
        await api.request("http://127.0.0.1:8199/v1/messages");
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "http://127.0.0.1:40913/bili/http://127.0.0.1:8199/v1/messages");
    assert.equal(calls[0].headers["x-bili-test"], "C");
});

test("install: Request-object input is re-dispatched with the rewritten URL", async () => {
    const state: NativeInterceptState = { origin: "http://127.0.0.1:40001", ready: Promise.resolve("http://127.0.0.1:40001") };
    const { sink } = await withPatch(state, async (fetch) => {
        const req = new Request("http://127.0.0.1:8199/v1/messages", { method: "POST", body: "{}" });
        const res = await fetch(req);
        assert.equal(res.status, 200);
    });
    assert.deepEqual(sink, ["http://127.0.0.1:40001/bili/http://127.0.0.1:8199/v1/messages"]);
});

test("install: failed respawn degrades to a direct send and fires onGiveUp", async () => {
    const calls: string[] = [];
    const dispatches: string[] = [];
    const saved = globalThis.fetch;
    _resetForTest();
    let failNext = true;
    let respawns = 0;
    let giveUps = 0;
    globalThis.fetch = (async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url;
        calls.push(url);
        if (failNext) {
            failNext = false;
            throw new TypeError("fetch failed");
        }
        return new Response("{}", { status: 200 });
    }) as typeof fetch;
    const state: NativeInterceptState = {
        origin: "http://127.0.0.1:40001",
        ready: Promise.resolve("http://127.0.0.1:40001"),
        respawn: () => {
            respawns += 1;
            return Promise.resolve(undefined);
        },
        onGiveUp: () => {
            giveUps += 1;
        },
        onDispatch: (_url, action) => dispatches.push(action),
    };
    try {
        assert.equal(installNativeFetchIntercept(state), true);
        const res = await globalThis.fetch("http://127.0.0.1:8199/v1/messages");
        assert.equal(res.status, 200);
        assert.deepEqual(calls, [
            "http://127.0.0.1:40001/bili/http://127.0.0.1:8199/v1/messages",
            "http://127.0.0.1:8199/v1/messages",
        ]);
        assert.deepEqual(dispatches, ["rewrite", "direct"]);
        assert.equal(state.origin, undefined);
        assert.equal(respawns, 1);
        assert.equal(giveUps, 1);
        // #4516: the degrade is NO LONGER permanent — a later model request
        // re-enters the owner's bootstrap as a cooldown-gated self-heal retry
        // (one attempt per window until the proxy comes back). Allow an
        // immediate retry and pin the positive direction of that gate.
        _setRespawnCooldownForTest(0);
        const res2 = await globalThis.fetch("http://127.0.0.1:8199/v1/messages");
        assert.equal(res2.status, 200);
        assert.equal(calls[2], "http://127.0.0.1:8199/v1/messages");
        assert.deepEqual(dispatches, ["rewrite", "direct", "direct"]);
        assert.equal(respawns, 2);
        assert.equal(giveUps, 1);
        // Negative direction (#3617): inside the cooldown window the
        // self-heal must NOT stack another respawn attempt.
        _setRespawnCooldownForTest(1_000_000);
        const res3 = await globalThis.fetch("http://127.0.0.1:8199/v1/messages");
        assert.equal(res3.status, 200);
        assert.equal(calls[3], "http://127.0.0.1:8199/v1/messages");
        assert.deepEqual(dispatches, ["rewrite", "direct", "direct", "direct"]);
        assert.equal(respawns, 2);
        assert.equal(giveUps, 1);
    } finally {
        globalThis.fetch = saved;
        _resetForTest();
    }
});

test("install: a consumed-body Request throws without triggering a respawn", async () => {
    const saved = globalThis.fetch;
    _resetForTest();
    let respawnCalls = 0;
    globalThis.fetch = (async () => new Response("{}", { status: 200 })) as typeof fetch;
    const state: NativeInterceptState = {
        origin: "http://127.0.0.1:40001",
        ready: Promise.resolve("http://127.0.0.1:40001"),
        respawn: () => {
            respawnCalls += 1;
            return Promise.resolve("http://127.0.0.1:40001");
        },
    };
    try {
        assert.equal(installNativeFetchIntercept(state), true);
        const req = new Request("http://127.0.0.1:8199/v1/messages", {
            method: "POST",
            body: ReadableStream.from([new TextEncoder().encode("{}")]),
            duplex: "half",
        } as RequestInit & { duplex?: string });
        await req.arrayBuffer();
        await assert.rejects(() => globalThis.fetch(req), TypeError);
        assert.equal(respawnCalls, 0);
    } finally {
        globalThis.fetch = saved;
        _resetForTest();
    }
});

test("routedBiliModelUrl: extracts the embedded model URL from /bili/ form", async () => {
    const { routedBiliModelUrl } = await import("../src/agent/native-intercept.ts");
    assert.equal(routedBiliModelUrl("http://127.0.0.1:40001/bili/http://127.0.0.1:8199/v1/messages"), "http://127.0.0.1:8199/v1/messages");
    assert.equal(routedBiliModelUrl("http://127.0.0.1:40001/bili/https://api.anthropic.com/v1/messages?beta=1"), "https://api.anthropic.com/v1/messages?beta=1");
    // Google-wire embedded target (#2493): header re-stamping applies too.
    assert.equal(
        routedBiliModelUrl("http://127.0.0.1:40001/bili/http://127.0.0.1:8317/v1beta/models/gemini-3.8-flash-high:streamGenerateContent?alt=sse"),
        "http://127.0.0.1:8317/v1beta/models/gemini-3.8-flash-high:streamGenerateContent?alt=sse",
    );
    // non-model embedded targets and plugin endpoints do not count
    assert.equal(routedBiliModelUrl("http://127.0.0.1:40001/bili/https://registry.npmjs.org/pkg"), undefined);
    assert.equal(routedBiliModelUrl("http://127.0.0.1:40001/__bili/plugin/manifest"), undefined);
    assert.equal(routedBiliModelUrl("http://127.0.0.1:8199/v1/messages"), undefined);
});

test("install: headersFor stamps an already-routed /bili/ request without rewriting (#941)", async () => {
    const saved = globalThis.fetch;
    _resetForTest();
    const seen: Array<{ url: string; headers: Record<string, string> }> = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url;
        const headers: Record<string, string> = {};
        if (init?.headers instanceof Headers) {
            init.headers.forEach((v, k) => (headers[k] = v));
        } else if (Array.isArray(init?.headers)) {
            for (const [k, v] of init?.headers as Array<[string, string]>) headers[k] = v;
        } else if (init?.headers && typeof init.headers === "object") {
            Object.assign(headers, init.headers as Record<string, string>);
        }
        seen.push({ url, headers });
        return new Response("{}", { status: 200 });
    }) as typeof fetch;
    try {
        const state: NativeInterceptState = {
            origin: "http://127.0.0.1:40001",
            ready: Promise.resolve("http://127.0.0.1:40001"),
            headersFor: () => ({ "x-bili-plugin": "dsh", "x-bili-plugin-conversation": "session-1" }),
        };
        assert.equal(installNativeFetchIntercept(state), true);
        await globalThis.fetch("http://127.0.0.1:40001/bili/http://127.0.0.1:8199/v1/messages", { method: "POST", headers: { "content-type": "application/json" } });
        assert.equal(seen.length, 1);
        assert.equal(seen[0].url, "http://127.0.0.1:40001/bili/http://127.0.0.1:8199/v1/messages");
        assert.equal(seen[0].headers["x-bili-plugin"], "dsh");
        assert.equal(seen[0].headers["x-bili-plugin-conversation"], "session-1");
        assert.equal(seen[0].headers["content-type"], "application/json");
    } finally {
        globalThis.fetch = saved;
        _resetForTest();
    }
});

test("install: attach mode rewrites to the attach origin and stamps (#809 + #941)", async () => {
    const saved = globalThis.fetch;
    _resetForTest();
    const seen: Array<{ url: string; headers: Record<string, string> }> = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url;
        const headers: Record<string, string> = {};
        const h = init?.headers;
        if (h instanceof Headers) {
            h.forEach((v, k) => (headers[k] = v));
        } else if (Array.isArray(h)) {
            for (const [k, v] of h as Array<[string, string]>) headers[k] = v;
        } else if (h && typeof h === "object") {
            Object.assign(headers, h as Record<string, string>);
        } else if (input instanceof Request) {
            input.headers.forEach((v, k) => (headers[k] = v));
        }
        seen.push({ url, headers });
        return new Response("{}", { status: 200 });
    }) as typeof fetch;
    try {
        const state: NativeInterceptState = {
            origin: "http://127.0.0.1:40001",
            ready: Promise.resolve("http://127.0.0.1:40001"),
            attach: true,
            headersFor: (url) => (url.includes("8199") ? { "x-bili-plugin": "dsh" } : undefined),
        };
        assert.equal(installNativeFetchIntercept(state), true);
        // plain-object init headers
        await globalThis.fetch("http://127.0.0.1:8199/v1/messages", { method: "POST", headers: { "x-keep": "1" } });
        // Headers-instance init headers
        await globalThis.fetch("http://127.0.0.1:8199/v1/messages", { method: "POST", headers: new Headers({ "x-keep": "2" }) });
        // entries-array init headers
        await globalThis.fetch("http://127.0.0.1:8199/v1/messages", { method: "POST", headers: [["x-keep", "3"]] });
        // no init at all
        await globalThis.fetch("http://127.0.0.1:8199/v1/messages");
        assert.deepEqual(
            seen.map((s) => s.url),
            [
                "http://127.0.0.1:40001/bili/http://127.0.0.1:8199/v1/messages",
                "http://127.0.0.1:40001/bili/http://127.0.0.1:8199/v1/messages",
                "http://127.0.0.1:40001/bili/http://127.0.0.1:8199/v1/messages",
                "http://127.0.0.1:40001/bili/http://127.0.0.1:8199/v1/messages",
            ],
        );
        for (const [i, s] of seen.entries()) {
            assert.equal(s.headers["x-bili-plugin"], "dsh", `call ${i}`);
            if (i < 3) assert.equal(s.headers["x-keep"], String(i + 1), `call ${i}`);
        }
        // headersFor undefined → no plugin headers, rewrite still happens
        await globalThis.fetch("http://127.0.0.1:9000/v1/messages");
        assert.equal(seen[4].url, "http://127.0.0.1:40001/bili/http://127.0.0.1:9000/v1/messages");
        assert.equal(seen[4].headers["x-bili-plugin"], undefined);
    } finally {
        globalThis.fetch = saved;
        _resetForTest();
    }
});

test("install: spawn mode stamps headers on the rewritten request (#941)", async () => {
    const saved = globalThis.fetch;
    _resetForTest();
    let headerDump = "";
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const h = new Headers(init?.headers);
        headerDump = h.get("x-bili-plugin") ?? "";
        return new Response("{}", { status: 200 });
    }) as typeof fetch;
    try {
        const state: NativeInterceptState = {
            origin: "http://127.0.0.1:40001",
            ready: Promise.resolve("http://127.0.0.1:40001"),
            headersFor: () => ({ "x-bili-plugin": "dsh" }),
        };
        assert.equal(installNativeFetchIntercept(state), true);
        await globalThis.fetch("http://127.0.0.1:8199/v1/messages", { method: "POST", headers: { "content-type": "application/json" } });
        assert.equal(headerDump, "dsh");
    } finally {
        globalThis.fetch = saved;
        _resetForTest();
    }
});

test("#1117 takeoverGate: unattributed model URL sends direct, never rewritten", async () => {
    const state: NativeInterceptState = { origin: "http://127.0.0.1:40001", ready: Promise.resolve("http://127.0.0.1:40001"), takeoverGate: () => false };
    const { sink } = await withPatch(state, async (fetch) => {
        const res = await fetch("http://127.0.0.1:8199/v1/messages", { method: "POST" });
        assert.equal(res.status, 200);
    });
    assert.deepEqual(sink, ["http://127.0.0.1:8199/v1/messages"]);
});

test("#1117 takeoverGate: attributed model URL still rewrites", async () => {
    const state: NativeInterceptState = { origin: "http://127.0.0.1:40001", ready: Promise.resolve("http://127.0.0.1:40001"), takeoverGate: () => true };
    const { sink } = await withPatch(state, async (fetch) => {
        const res = await fetch("http://127.0.0.1:8199/v1/messages", { method: "POST" });
        assert.equal(res.status, 200);
    });
    assert.deepEqual(sink, ["http://127.0.0.1:40001/bili/http://127.0.0.1:8199/v1/messages"]);
});

test("#2924 takeoverGate `refuse-oversized`: local protocol-shaped 422, upstream never called", async () => {
    const dispatches: string[] = [];
    const state: NativeInterceptState = {
        origin: "http://127.0.0.1:40001",
        ready: Promise.resolve("http://127.0.0.1:40001"),
        takeoverGate: (_url, _body) => "refuse-oversized",
        onDispatch: (_u, action) => dispatches.push(action),
    };
    const { sink } = await withPatch(state, async (fetch) => {
        const res = await fetch("http://127.0.0.1:8199/v1/messages", { method: "POST", body: JSON.stringify({ prompt: "x".repeat(8000) }) });
        assert.equal(res.status, 422, "the gate's oversize verdict must fail the request locally");
        assert.equal(res.headers.get("x-bili-gate"), "oversize-refusal");
        const body = (await res.json()) as { type: string; error: { type: string; message: string } };
        assert.equal(body.type, "error");
        assert.equal(body.error.type, "invalid_request_error");
        assert.match(body.error.message, /#2924/);
        // openai-shaped wire gets the openai error envelope
        const res2 = await fetch("http://127.0.0.1:8199/v1/chat/completions", { method: "POST", body: JSON.stringify({ prompt: "x".repeat(8000) }) });
        assert.equal(res2.status, 422);
        const body2 = (await res2.json()) as { error: { type: string; code: string; retryable: boolean } };
        assert.equal(body2.error.code, "bili_gate_oversize_refusal");
        assert.equal(body2.error.retryable, false);
    });
    assert.deepEqual(sink, [], "an oversize refusal must never reach the network");
    assert.deepEqual(dispatches, ["refused", "refused"]);
});

test("#8051 takeoverGate `refuse-host-dying`: local protocol-shaped 422 with the restart remedy, upstream never called", async () => {
    const dispatches: string[] = [];
    const state: NativeInterceptState = {
        origin: "http://127.0.0.1:40001",
        ready: Promise.resolve("http://127.0.0.1:40001"),
        takeoverGate: (_url, _body) => "refuse-host-dying",
        onDispatch: (_u, action) => dispatches.push(action),
    };
    const { sink } = await withPatch(state, async (fetch) => {
        const res = await fetch("http://127.0.0.1:8199/v1/messages", { method: "POST", body: JSON.stringify({ prompt: "x" }) });
        assert.equal(res.status, 422, "a dying-host verdict must fail the request locally");
        assert.equal(res.headers.get("x-bili-gate"), "host-dying-refusal");
        const body = (await res.json()) as { type: string; error: { type: string; message: string } };
        assert.equal(body.type, "error");
        assert.equal(body.error.type, "invalid_request_error");
        assert.match(body.error.message, /quit and reopen/);
        // openai-shaped wire gets the openai error envelope
        const res2 = await fetch("http://127.0.0.1:8199/v1/chat/completions", { method: "POST", body: JSON.stringify({ prompt: "x" }) });
        assert.equal(res2.status, 422);
        const body2 = (await res2.json()) as { error: { type: string; code: string; retryable: boolean } };
        assert.equal(body2.error.code, "bili_gate_host_dying_refusal");
        assert.equal(body2.error.retryable, false);
    });
    assert.deepEqual(sink, [], "a dying-host refusal must never reach the network");
    assert.deepEqual(dispatches, ["refused", "refused"]);
});

test("#2924 takeoverGate may return a Promise (threw settle-retry): awaited verdict drives the lane", async () => {
    // A pending verdict (dsh-native retrying a `threw` attribution) resolves
    // before the lane decides — the sync-boolean contract is unchanged, and
    // the async form flows through the same branches.
    const state: NativeInterceptState = { origin: "http://127.0.0.1:40001", ready: Promise.resolve("http://127.0.0.1:40001"), takeoverGate: async (_url, _body) => true };
    const { sink } = await withPatch(state, async (fetch) => {
        const res = await fetch("http://127.0.0.1:8199/v1/messages", { method: "POST" });
        assert.equal(res.status, 200);
    });
    assert.deepEqual(sink, ["http://127.0.0.1:40001/bili/http://127.0.0.1:8199/v1/messages"]);
});

test("#2924 takeoverGate async refusal still sends direct (uncompressed)", async () => {
    const state: NativeInterceptState = { origin: "http://127.0.0.1:40001", ready: Promise.resolve("http://127.0.0.1:40001"), takeoverGate: async () => false };
    const { sink } = await withPatch(state, async (fetch) => {
        const res = await fetch("http://127.0.0.1:8199/v1/messages", { method: "POST" });
        assert.equal(res.status, 200);
    });
    assert.deepEqual(sink, ["http://127.0.0.1:8199/v1/messages"]);
});

test("#2924 takeoverGate `refuse-oversized` on an already-routed /bili/ URL fails locally (no passthrough ride)", async () => {
    const saved = globalThis.fetch;
    _resetForTest();
    let networkCalled = false;
    globalThis.fetch = (async () => {
        networkCalled = true;
        return new Response("{}", { status: 200 });
    }) as typeof fetch;
    try {
        const dispatches: string[] = [];
        const state: NativeInterceptState = {
            origin: "http://127.0.0.1:40001",
            ready: Promise.resolve("http://127.0.0.1:40001"),
            takeoverGate: () => "refuse-oversized",
            headersFor: () => ({ "x-bili-plugin": "dsh" }),
            onDispatch: (_u, action) => dispatches.push(action),
        };
        assert.equal(installNativeFetchIntercept(state), true);
        const res = await globalThis.fetch("http://127.0.0.1:40001/bili/http://127.0.0.1:8199/v1/messages", { method: "POST", body: JSON.stringify({ prompt: "x".repeat(8000) }) });
        assert.equal(res.status, 422, "a provably-oversized routed body must fail locally, not ride the #1117 passthrough marker into a guaranteed upstream 400");
        assert.equal(res.headers.get("x-bili-gate"), "oversize-refusal");
        assert.equal(networkCalled, false, "the refusal must never reach the network");
        assert.deepEqual(dispatches, ["refused"]);
    } finally {
        globalThis.fetch = saved;
        _resetForTest();
    }
});

test("#1117 takeoverGate: unattributed /bili/-routed URL is marked x-bili-passthrough", async () => {
    const saved = globalThis.fetch;
    _resetForTest();
    let passthrough = "";
    let pluginHeader = "";
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const h = new Headers(init?.headers);
        passthrough = h.get("x-bili-passthrough") ?? "";
        pluginHeader = h.get("x-bili-plugin") ?? "";
        return new Response("{}", { status: 200 });
    }) as typeof fetch;
    try {
        const state: NativeInterceptState = {
            origin: "http://127.0.0.1:40001",
            ready: Promise.resolve("http://127.0.0.1:40001"),
            takeoverGate: () => false,
            headersFor: () => ({ "x-bili-plugin": "dsh" }),
        };
        assert.equal(installNativeFetchIntercept(state), true);
        const res = await globalThis.fetch("http://127.0.0.1:40001/bili/http://127.0.0.1:8199/v1/messages", { method: "POST" });
        assert.equal(res.status, 200);
        assert.equal(passthrough, "1", "unattributed routed request carries the passthrough marker");
        assert.equal(pluginHeader, "", "plugin headers are not stamped on an unattributed request");
    } finally {
        globalThis.fetch = saved;
        _resetForTest();
    }
});

test("#1117 takeoverGate: attributed /bili/-routed URL keeps plugin headers (no marker)", async () => {
    const saved = globalThis.fetch;
    _resetForTest();
    let passthrough = "";
    let pluginHeader = "";
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
        const h = new Headers(init?.headers);
        passthrough = h.get("x-bili-passthrough") ?? "";
        pluginHeader = h.get("x-bili-plugin") ?? "";
        return new Response("{}", { status: 200 });
    }) as typeof fetch;
    try {
        const state: NativeInterceptState = {
            origin: "http://127.0.0.1:40001",
            ready: Promise.resolve("http://127.0.0.1:40001"),
            takeoverGate: () => true,
            headersFor: () => ({ "x-bili-plugin": "dsh" }),
        };
        assert.equal(installNativeFetchIntercept(state), true);
        const res = await globalThis.fetch("http://127.0.0.1:40001/bili/http://127.0.0.1:8199/v1/messages", { method: "POST" });
        assert.equal(res.status, 200);
        assert.equal(passthrough, "");
        assert.equal(pluginHeader, "dsh");
    } finally {
        globalThis.fetch = saved;
        _resetForTest();
    }
});

test("#1117 takeoverGate: round-1 wire mode is preserved (attributed, no headers yet → still rewrites)", async () => {
    const state: NativeInterceptState = {
        origin: "http://127.0.0.1:40001",
        ready: Promise.resolve("http://127.0.0.1:40001"),
        takeoverGate: () => true,
        headersFor: () => undefined,
    };
    const { sink } = await withPatch(state, async (fetch) => {
        const res = await fetch("http://127.0.0.1:8199/v1/messages", { method: "POST" });
        assert.equal(res.status, 200);
    });
    assert.deepEqual(sink, ["http://127.0.0.1:40001/bili/http://127.0.0.1:8199/v1/messages"]);
});

// #1130: a settings overlay bakes the proxy origin into /bili/ URLs, so when
// the owning launcher of a SHARED proxy exits mid-session those baked URLs
// keep hitting the dead port — permanently, until this recovery lands.

test("install: routed /bili/ request against a dead attach origin recovers and reroutes (#1130)", async () => {
    const calls: string[] = [];
    const dispatches: string[] = [];
    const responses: string[] = [];
    const saved = globalThis.fetch;
    _resetForTest();
    globalThis.fetch = (async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url;
        calls.push(url);
        if (url.startsWith("http://127.0.0.1:40001/")) throw new TypeError("fetch failed");
        return new Response("{}", { status: 200 });
    }) as typeof fetch;
    let respawns = 0;
    const state: NativeInterceptState = {
        origin: "http://127.0.0.1:40001",
        ready: Promise.resolve("http://127.0.0.1:40001"),
        attach: true,
        respawn: () => {
            respawns += 1;
            state.origin = "http://127.0.0.1:40009";
            state.ready = Promise.resolve("http://127.0.0.1:40009");
            return Promise.resolve("http://127.0.0.1:40009");
        },
        onDispatch: (_url, action) => dispatches.push(action),
        onResponse: (u) => responses.push(u),
    };
    try {
        assert.equal(installNativeFetchIntercept(state), true);
        const res = await globalThis.fetch("http://127.0.0.1:40001/bili/http://127.0.0.1:8199/v1/messages");
        assert.equal(res.status, 200);
        assert.deepEqual(calls, [
            "http://127.0.0.1:40001/bili/http://127.0.0.1:8199/v1/messages",
            "http://127.0.0.1:40009/bili/http://127.0.0.1:8199/v1/messages",
        ]);
        assert.deepEqual(dispatches, ["self", "retry"]);
        assert.equal(respawns, 1);
        assert.equal(state.origin, "http://127.0.0.1:40009");
        // The overlay keeps baking the OLD origin — subsequent requests are
        // rerouted pre-emptively without paying another connection failure.
        const res2 = await globalThis.fetch("http://127.0.0.1:40001/bili/http://127.0.0.1:8199/v1/messages");
        assert.equal(res2.status, 200);
        assert.equal(calls[2], "http://127.0.0.1:40009/bili/http://127.0.0.1:8199/v1/messages");
        assert.deepEqual(dispatches, ["self", "retry", "retry"]);
        assert.equal(respawns, 1);
        // #3248: the ack channel reports the host-REQUESTED url even when the
        // send was pre-emptively rerouted to a fresh origin — consumers key
        // their in-flight plans by the url they saw at plan time.
        assert.deepEqual(responses, [
            "http://127.0.0.1:40001/bili/http://127.0.0.1:8199/v1/messages",
            "http://127.0.0.1:40001/bili/http://127.0.0.1:8199/v1/messages",
        ]);
    } finally {
        globalThis.fetch = saved;
        _resetForTest();
    }
});

// #2496: a network blip against a ROUTED /bili/ URL whose recovery lands back
// on the SAME origin used to be treated as give-up — the request went direct
// AND onGiveUp fired (omp/pi lanes delete BILLION_CONTEXT_PROXY there, right
// after bootstrap republished it), so the proxy variable stayed unset for the
// whole host process even though the proxy never died.
test("install: routed /bili/ transient failure recovering to the same origin retries there, no give-up (#2496)", async () => {
    const calls: string[] = [];
    const dispatches: string[] = [];
    const saved = globalThis.fetch;
    _resetForTest();
    let failures = 0;
    globalThis.fetch = (async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url;
        calls.push(url);
        if (url.startsWith("http://127.0.0.1:40001/") && failures < 1) {
            failures += 1;
            throw new TypeError("fetch failed");
        }
        return new Response("{}", { status: 200 });
    }) as typeof fetch;
    let respawns = 0;
    let giveUps = 0;
    const state: NativeInterceptState = {
        origin: "http://127.0.0.1:40001",
        ready: Promise.resolve("http://127.0.0.1:40001"),
        attach: true,
        respawn: () => {
            respawns += 1;
            // The attached proxy is still healthy — recovery lands on the SAME origin.
            state.origin = "http://127.0.0.1:40001";
            state.ready = Promise.resolve("http://127.0.0.1:40001");
            return Promise.resolve("http://127.0.0.1:40001");
        },
        onGiveUp: () => {
            giveUps += 1;
        },
        onDispatch: (_url, action) => dispatches.push(action),
    };
    try {
        assert.equal(installNativeFetchIntercept(state), true);
        const res = await globalThis.fetch("http://127.0.0.1:40001/bili/http://127.0.0.1:8199/v1/messages");
        assert.equal(res.status, 200);
        assert.deepEqual(calls, [
            "http://127.0.0.1:40001/bili/http://127.0.0.1:8199/v1/messages",
            "http://127.0.0.1:40001/bili/http://127.0.0.1:8199/v1/messages",
        ]);
        assert.deepEqual(dispatches, ["self", "retry"]);
        assert.equal(respawns, 1);
        assert.equal(giveUps, 0, "same-origin recovery is not a loss — onGiveUp must not fire");
        assert.equal(state.origin, "http://127.0.0.1:40001");
        // The baked URL stays valid as-is — no replaced-origin record, so the
        // next request goes straight through without another reroute.
        const res2 = await globalThis.fetch("http://127.0.0.1:40001/bili/http://127.0.0.1:8199/v1/messages");
        assert.equal(res2.status, 200);
        assert.equal(calls[2], "http://127.0.0.1:40001/bili/http://127.0.0.1:8199/v1/messages");
        assert.deepEqual(dispatches, ["self", "retry", "self"]);
        assert.equal(respawns, 1);
        assert.equal(giveUps, 0);
    } finally {
        globalThis.fetch = saved;
        _resetForTest();
    }
});

test("install: routed /bili/ request with no respawn degrades to a direct send (#1130)", async () => {
    const calls: string[] = [];
    const dispatches: string[] = [];
    const saved = globalThis.fetch;
    _resetForTest();
    globalThis.fetch = (async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url;
        calls.push(url);
        if (url.startsWith("http://127.0.0.1:40001/")) throw new TypeError("fetch failed");
        return new Response("{}", { status: 200 });
    }) as typeof fetch;
    let giveUps = 0;
    const state: NativeInterceptState = {
        origin: "http://127.0.0.1:40001",
        ready: Promise.resolve("http://127.0.0.1:40001"),
        attach: true,
        onGiveUp: () => {
            giveUps += 1;
        },
        onDispatch: (_url, action) => dispatches.push(action),
    };
    try {
        assert.equal(installNativeFetchIntercept(state), true);
        const res = await globalThis.fetch("http://127.0.0.1:40001/bili/http://127.0.0.1:8199/v1/messages");
        assert.equal(res.status, 200);
        assert.deepEqual(calls, [
            "http://127.0.0.1:40001/bili/http://127.0.0.1:8199/v1/messages",
            "http://127.0.0.1:8199/v1/messages",
        ]);
        assert.deepEqual(dispatches, ["self", "direct"]);
        assert.equal(giveUps, 1);
    } finally {
        globalThis.fetch = saved;
        _resetForTest();
    }
});

test("install: routed /bili/ request whose recovery also fails degrades to direct + onGiveUp (#1130)", async () => {
    const calls: string[] = [];
    const dispatches: string[] = [];
    const saved = globalThis.fetch;
    _resetForTest();
    globalThis.fetch = (async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url;
        calls.push(url);
        if (url.startsWith("http://127.0.0.1:40001/")) throw new TypeError("fetch failed");
        return new Response("{}", { status: 200 });
    }) as typeof fetch;
    let respawns = 0;
    let giveUps = 0;
    const state: NativeInterceptState = {
        origin: "http://127.0.0.1:40001",
        ready: Promise.resolve("http://127.0.0.1:40001"),
        attach: true,
        respawn: () => {
            respawns += 1;
            return Promise.resolve(undefined);
        },
        onGiveUp: () => {
            giveUps += 1;
        },
        onDispatch: (_url, action) => dispatches.push(action),
    };
    try {
        assert.equal(installNativeFetchIntercept(state), true);
        const res = await globalThis.fetch("http://127.0.0.1:40001/bili/http://127.0.0.1:8199/v1/messages");
        assert.equal(res.status, 200);
        assert.deepEqual(calls, [
            "http://127.0.0.1:40001/bili/http://127.0.0.1:8199/v1/messages",
            "http://127.0.0.1:8199/v1/messages",
        ]);
        assert.deepEqual(dispatches, ["self", "direct"]);
        assert.equal(respawns, 1);
        assert.equal(giveUps, 1);
        assert.equal(state.origin, undefined);
    } finally {
        globalThis.fetch = saved;
        _resetForTest();
    }

});

// #1365: routed-channel evidence — the fetch patch must record where this
// process's model traffic actually goes BEFORE any gate await, so attach
// recovery can see it even when the first request lands while tool
// registration is still pending.

test("#1365 noteRoutedOrigin: records origin, sticky per origin, hook fires on transitions only", () => {
    const seen: string[] = [];
    const state: NativeInterceptState = { origin: undefined, ready: Promise.resolve(undefined), onRoutedOriginObserved: (o) => seen.push(o) };
    noteRoutedOrigin(state, "http://127.0.0.1:8787/bili/https://api.anthropic.com/v1/messages");
    assert.equal(state.routedOrigin, "http://127.0.0.1:8787");
    noteRoutedOrigin(state, "http://127.0.0.1:8787/bili/http://127.0.0.1:8199/v1/chat/completions");
    assert.deepEqual(seen, ["http://127.0.0.1:8787"], "same-origin re-observation is a no-op");
    noteRoutedOrigin(state, "http://127.0.0.1:9999/bili/http://127.0.0.1:8199/v1/messages");
    assert.equal(state.routedOrigin, "http://127.0.0.1:9999", "last observation wins");
    assert.deepEqual(seen, ["http://127.0.0.1:8787", "http://127.0.0.1:9999"]);
    noteRoutedOrigin(state, "not a url");
    assert.equal(state.routedOrigin, "http://127.0.0.1:9999", "malformed input ignored");
    assert.equal(seen.length, 2);
});

// #3923: spawn-mode lanes (no owner hook) used to absorb routed-channel
// evidence SILENTLY — a `/bili/` URL baked against a foreign origin kept
// passing through to its baked instance while raw URLs followed state.origin,
// splitting one conversation across two live instances with zero signal until
// someone manually diffed [v=…] tags in the shared log. Now: one error line
// per foreign origin into bili.log. Warn-only — spawn mode has no recovery
// policy, so it never rebinds; attach lanes are untouched (their owner hook
// handles rebinds and the fallback only fires when no hook is armed).

test("#3923 noteRoutedOrigin spawn-mode fallback: foreign origin warns once per origin, never rebinds", () => {
    const saved = process.env.XDG_STATE_HOME;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "bili-3923-routed-"));
    process.env.XDG_STATE_HOME = root;
    // XDG_STATE_HOME override replaces the base dir entirely — no .local/state
    const logFile = path.join(root, "billion-context", "bili.log");
    try {
        const state: NativeInterceptState = { origin: "http://127.0.0.1:18802", ready: Promise.resolve("http://127.0.0.1:18802") };
        noteRoutedOrigin(state, "http://127.0.0.1:18991/bili/https://api.anthropic.com/v1/messages");
        noteRoutedOrigin(state, "http://127.0.0.1:18991/bili/http://127.0.0.1:8199/v1/chat/completions");
        assert.equal(state.routedOrigin, "http://127.0.0.1:18991");
        assert.equal(state.origin, "http://127.0.0.1:18802", "warn-only: spawn mode never rebinds");
        let lines = fs.readFileSync(logFile, "utf8").split("\n").filter((l) => l.includes("(#3923)"));
        assert.equal(lines.length, 1, "one line per foreign origin, not per request");
        assert.match(lines[0], /\[error\]/);
        assert.ok(lines[0].includes("http://127.0.0.1:18991") && lines[0].includes("http://127.0.0.1:18802"), "names both sides");

        const slashState: NativeInterceptState = { origin: "http://127.0.0.1:18993/", ready: Promise.resolve("http://127.0.0.1:18993/") };
        noteRoutedOrigin(slashState, "http://127.0.0.1:18993/bili/http://127.0.0.1:8199/v1/messages");
        lines = fs.readFileSync(logFile, "utf8").split("\n").filter((l) => l.includes("(#3923)"));
        assert.equal(lines.length, 1, "same origin modulo trailing slash is not a mismatch");
    } finally {
        if (saved === undefined) delete process.env.XDG_STATE_HOME; else process.env.XDG_STATE_HOME = saved;
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("#1365 pre-gate proof: first routed request records evidence while toolsReady is still pending", async () => {
    let releaseTools: () => void = () => {};
    const toolsReady = new Promise<void>((r) => { releaseTools = r; });
    const state: NativeInterceptState = {
        origin: undefined,
        ready: new Promise<string | undefined>(() => {}),
        toolsReady,
        readyTimeoutMs: 150,
    };
    const { sink } = await withPatchRecording(state, async (fetch) => {
        const pending = fetch("http://127.0.0.1:8787/bili/https://api.anthropic.com/v1/messages");
        // gate deliberately held — if evidence were recorded AFTER the gate,
        // routedOrigin would be undefined here and observeRoutedOrigin would
        // burn the full grace window → spawn fallback → the #1365 split-brain
        await new Promise((r) => setTimeout(r, 30));
        assert.equal(state.routedOrigin, "http://127.0.0.1:8787", "evidence recorded before any gate await");
        releaseTools();
        const res = await pending;
        assert.equal(res.status, 200);
    });
    assert.equal(sink.length, 1);
    assert.equal(sink[0].url, "http://127.0.0.1:8787/bili/https://api.anthropic.com/v1/messages");
});

test("#1365 unattributed /bili/ riders never record evidence (#1117 boundary)", async () => {
    const state: NativeInterceptState = {
        origin: "http://127.0.0.1:40001",
        ready: Promise.resolve("http://127.0.0.1:40001"),
        takeoverGate: () => false,
    };
    await withPatch(state, async (fetch) => {
        const res = await fetch("http://127.0.0.1:8787/bili/http://127.0.0.1:8199/v1/messages");
        assert.equal(res.status, 200);
    });
    assert.equal(state.routedOrigin, undefined, "another plugin's channel does not pin ours");
});

test("#1365 observeRoutedOrigin: pre-set evidence skips the window; expiry clean; mid-window arrival ends early", async () => {
    const saved = process.env.BILI_ATTACH_EVIDENCE_GRACE_MS;
    try {
        process.env.BILI_ATTACH_EVIDENCE_GRACE_MS = "60000";
        const withEvidence: NativeInterceptState = { origin: undefined, ready: Promise.resolve(undefined), routedOrigin: "http://127.0.0.1:8787" };
        const fast = await Promise.race([
            observeRoutedOrigin(withEvidence),
            new Promise<undefined>((r) => setTimeout(() => r(undefined), 2000)),
        ]);
        assert.equal(fast, "http://127.0.0.1:8787", "pre-set evidence must not pay the (60s) grace window");

        process.env.BILI_ATTACH_EVIDENCE_GRACE_MS = "50";
        const empty: NativeInterceptState = { origin: undefined, ready: Promise.resolve(undefined) };
        const t0 = Date.now();
        assert.equal(await observeRoutedOrigin(empty), undefined, "no evidence within the window → legacy path");
        assert.ok(Date.now() - t0 >= 40, "no-evidence path waits out the window");

        process.env.BILI_ATTACH_EVIDENCE_GRACE_MS = "2000";
        const late: NativeInterceptState = { origin: undefined, ready: Promise.resolve(undefined) };
        setTimeout(() => { late.routedOrigin = "http://127.0.0.1:9999"; }, 50);
        const t1 = Date.now();
        assert.equal(await observeRoutedOrigin(late), "http://127.0.0.1:9999", "mid-window arrival ends the wait early");
        assert.ok(Date.now() - t1 < 1500, "early return on mid-window evidence");
    } finally {
        if (saved === undefined) delete process.env.BILI_ATTACH_EVIDENCE_GRACE_MS;
        else process.env.BILI_ATTACH_EVIDENCE_GRACE_MS = saved;
    }
});

// — #1957: a health verdict describes a PROCESS GENERATION, not a URL —
// A respawn puts a new process behind the same origin (lane port memory,
// #1723). Verdicts obtained before that boundary — cached or still in flight
// — must not steer routing for the replacement.

test("#1957 same-origin respawn: replacement is probed for real (stale negative verdict discarded)", async (t) => {
    let now = 100_000;
    t.mock.method(Date, "now", () => now);
    const origin = "http://127.0.0.1:18787";
    let online = true;
    let probes = 0;
    let respawnCalls = 0;
    const state: NativeInterceptState = {
        origin,
        ready: Promise.resolve(origin),
        respawn: async () => {
            respawnCalls += 1;
            online = true;
            state.origin = origin;
            return origin;
        },
    };
    const resolve = createLiveOriginResolver(state, {
        probe: async () => { probes += 1; return online; },
        probeTtlMs: 2_000,
    });
    assert.equal(await resolve(), origin, "healthy hold fast-paths through the cached verdict");
    now += 2_001;
    online = false;
    const recovered = await resolve();
    assert.equal(respawnCalls, 1, "one respawn on death");
    assert.equal(recovered, origin, "post-recovery request must route to the respawned proxy");
    assert.equal(probes, 3, "replacement must be probed for real, not served from the stale negative cache");
    assert.equal(state.origin, origin);
});

test("#1957 new-origin respawn lands on the replacement's own origin", async (t) => {
    t.mock.method(Date, "now", () => 100_000);
    const dead = "http://127.0.0.1:1";
    const fresh = "http://127.0.0.1:2";
    const state: NativeInterceptState = {
        origin: dead,
        ready: Promise.resolve(dead),
        respawn: async () => { state.origin = fresh; return fresh; },
    };
    const resolve = createLiveOriginResolver(state, {
        probe: async (o: string) => o === fresh,
        probeTtlMs: 2_000,
    });
    assert.equal(await resolve(), fresh, "respawn lands on a different origin and passes its real probe");
    assert.equal(state.origin, fresh);
    assert.equal(await resolve(), fresh, "subsequent requests reuse the landed origin");
});

test("#1957 a replacement that fails its real probe degrades — the respawn URL is never trusted blindly", async (t) => {
    t.mock.method(Date, "now", () => 100_000);
    const origin = "http://127.0.0.1:18787";
    let giveUps = 0;
    let respawnCalls = 0;
    const state: NativeInterceptState = {
        origin,
        ready: Promise.resolve(origin),
        onGiveUp: () => { giveUps += 1; },
        respawn: async () => { respawnCalls += 1; state.origin = origin; return origin; },
    };
    const resolve = createLiveOriginResolver(state, {
        probe: async () => false,
        probeTtlMs: 2_000,
    });
    assert.equal(await resolve(), undefined, "an unhealthy replacement must not be routed to");
    assert.equal(respawnCalls, 1);
    assert.equal(giveUps, 1, "onGiveUp fires so the host can surface the loss");
});

test("#1957 failed respawn: cooldown suppresses re-fire within the window", async (t) => {
    let now = 100_000;
    t.mock.method(Date, "now", () => now);
    const origin = "http://127.0.0.1:18787";
    let giveUps = 0;
    let respawnCalls = 0;
    const state: NativeInterceptState = {
        origin,
        ready: Promise.resolve(origin),
        onGiveUp: () => { giveUps += 1; },
        respawn: async () => { respawnCalls += 1; return undefined; },
    };
    const resolve = createLiveOriginResolver(state, {
        probe: async () => false,
        probeTtlMs: 2_000,
    });
    assert.equal(await resolve(), undefined);
    assert.equal(respawnCalls, 1);
    now += 5_000;
    assert.equal(await resolve(), undefined, "still degraded inside the cooldown");
    assert.equal(respawnCalls, 1, "cooldown bounds attempts to one per interval");
    assert.equal(giveUps, 1, "loss is reported once per observed loss, not per degraded request");
    now += 15_001;
    assert.equal(await resolve(), undefined, "replacement still absent after the cooldown");
    assert.equal(respawnCalls, 2, "cooldown elapsed → retry bootstrap");
});

test("#1957 steady-state verdict reuse survives the fix (#928)", async (t) => {
    let now = 100_000;
    t.mock.method(Date, "now", () => now);
    const origin = "http://127.0.0.1:18787";
    let probes = 0;
    const state: NativeInterceptState = { origin, ready: Promise.resolve(origin) };
    const resolve = createLiveOriginResolver(state, {
        probe: async () => { probes += 1; return true; },
        probeTtlMs: 2_000,
    });
    for (let i = 0; i < 3; i++) assert.equal(await resolve(), origin);
    assert.equal(probes, 1, "steady-state requests ride the cached positive verdict");
    now += 2_001;
    assert.equal(await resolve(), origin, "after the TTL lapses a fresh probe confirms and routes");
    assert.equal(probes, 2);
});

test("#1957 a stale in-flight verdict cannot clobber a healthy same-origin replacement", async (t) => {
    t.mock.method(Date, "now", () => 100_000);
    const origin = "http://127.0.0.1:18787";
    let respawnCalls = 0;
    const gates: Array<(ok: boolean) => void> = [];
    const state: NativeInterceptState = {
        origin,
        ready: Promise.resolve(origin),
        respawn: async () => {
            respawnCalls += 1;
            state.origin = origin;   // replacement binds the SAME origin
            return origin;
        },
    };
    const resolve = createLiveOriginResolver(state, {
        probe: async () => new Promise<boolean>((res) => { gates.push(res); }),
        probeTtlMs: 2_000,
    });
    const tick = (): Promise<void> => new Promise((r) => { setTimeout(r, 0); });

    const first = resolve();
    const second = resolve();   // both hold the pre-respawn origin while probing
    assert.equal(gates.length, 2, "two concurrent in-flight probes");

    gates[0](false);   // caller 1 sees the OLD process dead
    await tick();      // → respawn fires, replacement lands on the same origin,
                       //   caller 1 starts its post-ready verification probe
    assert.equal(respawnCalls, 1);
    assert.equal(gates.length, 3, "caller 1 verifies the replacement for real");

    gates[1](false);   // caller 2's verdict arrives AFTER the boundary — stale
    await tick();      // it must be discarded, not acted on
    assert.equal(state.origin, origin, "stale verdict must not wipe the healthy replacement");
    assert.equal(respawnCalls, 1, "stale verdict must not trigger a redundant respawn");
    assert.ok(gates.length >= 4, "caller 2 must verify the current origin for real");

    gates[2](true);    // caller 1's verification: replacement is alive
    await tick();
    gates[3](true);    // caller 2's own verification of the current origin
    assert.equal(await first, origin);
    assert.equal(await second, origin, "caller 2 recovers through the shared ready");
});

// #2496 guard (PR #2581 review): a Request-object input whose body was
// DISTURBED by a failed send (the underlying fetch consumed it before
// throwing) is unrecoverable — `new Request(target, input)` on a used body
// throws a confusing "Body is unusable", and a retry/degrade would at best
// send garbage. The wrapper must surface the ORIGINAL failure instead of
// retrying, respawning, or degrading to a direct send.
test("install: routed /bili/ Request with a disturbed body fails with the original error — no retry, no respawn, no give-up (#2496)", async () => {
    const calls: string[] = [];
    const bodies: string[] = [];
    const dispatches: string[] = [];
    const saved = globalThis.fetch;
    _resetForTest();
    let failures = 0;
    let disturb = true; // phase 1 disturbs the body before failing; phase 2 fails clean
    globalThis.fetch = (async (input: string | URL | Request) => {
        const req = input instanceof Request ? input : undefined;
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url;
        calls.push(url);
        if (req !== undefined) {
            // Record the body BEFORE deciding the outcome (clone-then-read
            // keeps the original stream untouched for a potential retry).
            bodies.push(await req.clone().text());
        }
        if (url.startsWith("http://127.0.0.1:40001/") && failures < 1) {
            failures += 1;
            if (req !== undefined && disturb) {
                // Disturb the body — consume it, then fail. The wrapper's
                // retry path (`new Request(target, input)`) can no longer
                // rebuild a sendable request from this input.
                await req.text();
            }
            throw new TypeError("fetch failed");
        }
        return new Response("{}", { status: 200 });
    }) as typeof fetch;
    let respawns = 0;
    let giveUps = 0;
    const state: NativeInterceptState = {
        origin: "http://127.0.0.1:40001",
        ready: Promise.resolve("http://127.0.0.1:40001"),
        attach: true,
        respawn: () => {
            respawns += 1;
            state.origin = "http://127.0.0.1:40001";
            state.ready = Promise.resolve("http://127.0.0.1:40001");
            return Promise.resolve("http://127.0.0.1:40001");
        },
        onGiveUp: () => {
            giveUps += 1;
        },
        onDispatch: (_url, action) => dispatches.push(action),
    };
    const payload = JSON.stringify({ model: "m", messages: [{ role: "user", content: "hello" }] });
    try {
        assert.equal(installNativeFetchIntercept(state), true);
        // Phase 1: disturbed body — the original failure must bubble out.
        const disturbed = new Request("http://127.0.0.1:40001/bili/http://127.0.0.1:8199/v1/messages", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: payload,
        });
        await assert.rejects(
            globalThis.fetch(disturbed),
            (err: unknown) => err instanceof TypeError && err.message === "fetch failed",
            "the original 'fetch failed' must surface — not a confusing 'Body is unusable'",
        );
        assert.equal(calls.length, 1, "no retry may be attempted on a disturbed body");
        assert.deepEqual(dispatches, ["self"]);
        assert.equal(respawns, 0, "a disturbed body is not a proxy death — no respawn");
        assert.equal(giveUps, 0, "no give-up side effects");

        // Phase 2: UN-disturbed Request body — the same blip retries and the
        // forwarded body is byte-identical to what the caller handed in.
        failures = 0; // re-arm the one-shot failure for the second phase
        disturb = false; // phase 2 fails WITHOUT disturbing the body
        const intact = new Request("http://127.0.0.1:40001/bili/http://127.0.0.1:8199/v1/messages", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: payload,
        });
        const res = await globalThis.fetch(intact);
        assert.equal(res.status, 200, "intact body retries normally");
        assert.deepEqual(dispatches, ["self", "self", "retry"]);
        assert.equal(respawns, 1);
        assert.equal(giveUps, 0);
        assert.equal(bodies.length, 3);
        assert.equal(bodies[0], payload, "first attempt carried the caller's body");
        assert.equal(bodies[2], payload, "retry carried the SAME body bytes — no empty/garbled re-send");
    } finally {
        globalThis.fetch = saved;
        _resetForTest();
    }
});

// #2592/#2709 residual-leak closure: the fetch patch's unattributed-raw-URL
// branch now body-sniffs for dsh's compaction directive and diverts ONLY
// marker hits into the proxy's passthrough lane (where the #2709 guard makes
// the decisive check). Everything else keeps #1117 direct semantics.
const DSH_COMPACT_DIRECTIVE = "You are now acting as a compaction engine for this AI coding assistant. Summarize the conversation.";
function dshCompactionEnvelope(): string {
    return JSON.stringify({
        model: "deepseek-chat",
        messages: [
            { role: "user", content: "earlier turn" },
            { role: "assistant", content: "earlier reply" },
            { role: "user", content: DSH_COMPACT_DIRECTIVE },
        ],
    });
}

test("#2592/#2709: unattributed raw-URL compaction POST diverts into the passthrough lane", async () => {
    const dispatches: string[] = [];
    const state: NativeInterceptState = { origin: "http://127.0.0.1:40001", ready: Promise.resolve("http://127.0.0.1:40001"), takeoverGate: () => false, onDispatch: (_u, action) => dispatches.push(action) };
    const { sink } = await withPatch(state, async (fetch) => {
        const res = await fetch("https://api.deepseek.com/chat/completions", { method: "POST", body: dshCompactionEnvelope() });
        assert.equal(res.status, 200);
    });
    assert.deepEqual(sink, ["http://127.0.0.1:40001/bili/https://api.deepseek.com/chat/completions"]);
    assert.deepEqual(dispatches, ["rewrite"]);
});

test("#2592/#2709: diverted compaction POST carries the x-bili-passthrough marker", async () => {
    const state: NativeInterceptState = { origin: "http://127.0.0.1:40001", ready: Promise.resolve("http://127.0.0.1:40001"), takeoverGate: () => false };
    const { sink } = await withPatchRecording(state, async (fetch) => {
        const res = await fetch("https://api.deepseek.com/v1/chat/completions", { method: "POST", body: dshCompactionEnvelope() });
        assert.equal(res.status, 200);
    });
    assert.equal(sink.length, 1);
    assert.equal(sink[0].url, "http://127.0.0.1:40001/bili/https://api.deepseek.com/v1/chat/completions");
    assert.equal(sink[0].headers["x-bili-passthrough"], "1", "diverted request is passthrough-marked for the #2709 guard");
});

test("#2592/#2709: unattributed raw-URL POST without the marker still sends direct", async () => {
    const state: NativeInterceptState = { origin: "http://127.0.0.1:40001", ready: Promise.resolve("http://127.0.0.1:40001"), takeoverGate: () => false };
    const plain = JSON.stringify({ model: "deepseek-chat", messages: [{ role: "user", content: "normal turn mentioning compaction in passing is NOT the directive" }] });
    const { sink } = await withPatch(state, async (fetch) => {
        const res = await fetch("https://api.deepseek.com/chat/completions", { method: "POST", body: plain });
        assert.equal(res.status, 200);
    });
    assert.deepEqual(sink, ["https://api.deepseek.com/chat/completions"]);
});

test("#2592/#2709/#5686: marker-decisive compaction POST with dead proxy refuses LOCALLY instead of falling open", async () => {
    // Pre-#5686 this case fell open to a direct send — exactly the leak
    // window that let dsh checkpoints land under bili's feet (#5517 cluster).
    // The decisive marker + no usable proxy combination now refuses with a
    // protocol-shaped 422; nothing reaches the upstream provider.
    const state: NativeInterceptState = { origin: undefined, ready: Promise.resolve(undefined), takeoverGate: () => false };
    const { sink } = await withPatch(state, async (fetch) => {
        const res = await fetch("https://api.deepseek.com/chat/completions", { method: "POST", body: dshCompactionEnvelope() });
        assert.equal(res.status, 422);
        assert.equal(res.headers.get("x-bili-gate"), "dsh-compaction-refused");
    });
    assert.deepEqual(sink, [], "no upstream fetch — local refusal only");
});

test("#2592/#2709: Uint8Array body with the marker diverts; URLSearchParams form-encoding cannot carry the raw marker", async () => {
    const state: NativeInterceptState = { origin: "http://127.0.0.1:40001", ready: Promise.resolve("http://127.0.0.1:40001"), takeoverGate: () => false };
    const { sink } = await withPatch(state, async (fetch) => {
        const res1 = await fetch("https://api.deepseek.com/chat/completions", { method: "POST", body: new TextEncoder().encode(dshCompactionEnvelope()) });
        assert.equal(res1.status, 200);
        // Form encoding turns the directive's spaces into '+', so the raw
        // ASCII marker can never appear in a URLSearchParams body — no dsh
        // compaction call uses this form, and it can never false-positive.
        const res2 = await fetch("https://api.deepseek.com/chat/completions", { method: "POST", body: new URLSearchParams({ q: DSH_COMPACT_DIRECTIVE }) });
        assert.equal(res2.status, 200);
    });
    assert.deepEqual(sink, ["http://127.0.0.1:40001/bili/https://api.deepseek.com/chat/completions", "https://api.deepseek.com/chat/completions"]);
});

test("#2592/#2709: ReadableStream body cannot be peeked — fails open to direct", async () => {
    const state: NativeInterceptState = { origin: "http://127.0.0.1:40001", ready: Promise.resolve("http://127.0.0.1:40001"), takeoverGate: () => false };
    const stream = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new TextEncoder().encode(dshCompactionEnvelope())); c.close(); } });
    const { sink } = await withPatch(state, async (fetch) => {
        const res = await fetch("https://api.deepseek.com/chat/completions", { method: "POST", body: stream, duplex: "half" } as RequestInit);
        assert.equal(res.status, 200);
    });
    assert.deepEqual(sink, ["https://api.deepseek.com/chat/completions"]);
});

test("#2592/#2709: Request-object input with the marker diverts without disturbing the body", async () => {
    const state: NativeInterceptState = { origin: "http://127.0.0.1:40001", ready: Promise.resolve("http://127.0.0.1:40001"), takeoverGate: () => false };
    const req = new Request("https://api.anthropic.com/v1/messages", { method: "POST", body: dshCompactionEnvelope() });
    const { sink } = await withPatch(state, async (fetch) => {
        const res = await fetch(req);
        assert.equal(res.status, 200);
    });
    assert.deepEqual(sink, ["http://127.0.0.1:40001/bili/https://api.anthropic.com/v1/messages"]);
    assert.equal(req.bodyUsed, false, "the original Request stays sendable (#2496) — the sniff probed a clone");
});

// #4566: a host memoizes its proxy hop (Bun init.proxy from PI_PROXY_ANTHROPIC /
// env HTTP(S)_PROXY) for its whole process life. When the lane port moves under
// it, that stale hop must not ride bili-originated dispatches (loopback targets
// need no hop) and must be neutralized on direct fallbacks when it points at a
// bili-owned lane port. Positive+negative pairs per #3617 gate discipline.

type HopInit = RequestInit & { proxy?: string };

interface HopCall {
    url: string;
    init?: HopInit;
    noProxyDuringSend?: string | undefined;
}

function makeHopRecordingFetch(sink: HopCall[]) {
    return (async (input: string | URL | Request, init?: HopInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url;
        sink.push({ url, init, noProxyDuringSend: process.env.NO_PROXY });
        return new Response("{}", { status: 200 });
    }) as typeof fetch;
}

async function withHopPatch<T>(state: NativeInterceptState, fn: (fetch: typeof globalThis.fetch) => Promise<T>): Promise<{ sink: HopCall[]; result: T }> {
    const saved = globalThis.fetch;
    _resetForTest();
    const sink: HopCall[] = [];
    globalThis.fetch = makeHopRecordingFetch(sink);
    try {
        assert.equal(installNativeFetchIntercept(state), true);
        const result = await fn(globalThis.fetch);
        return { sink, result };
    } finally {
        globalThis.fetch = saved;
        _resetForTest();
    }
}

const HOP_ENV_KEYS = ["PI_PROXY", "PI_PROXY_ANTHROPIC", "BILLION_CONTEXT_PROXY", "HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy", "NO_PROXY", "no_proxy"];

async function withHopEnv<T>(vars: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
    const saved = new Map<string, string | undefined>();
    for (const k of HOP_ENV_KEYS) saved.set(k, process.env[k]);
    try {
        for (const [k, v] of Object.entries(vars)) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
        return await fn();
    } finally {
        for (const [k, v] of saved) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
    }
}

test("#4566: rewrite drops the host's stale hop — loopback proxy origin needs no hop", async () => {
    const state: NativeInterceptState = { origin: "http://127.0.0.1:41001", ready: Promise.resolve("http://127.0.0.1:41001") };
    const stale: HopInit = { method: "POST", proxy: "http://127.0.0.1:18788" };
    const { sink } = await withHopPatch(state, async (fetch) => {
        const res = await fetch("http://127.0.0.1:8199/v1/messages", stale);
        assert.equal(res.status, 200);
    });
    assert.deepEqual(sink.map((c) => c.url), ["http://127.0.0.1:41001/bili/http://127.0.0.1:8199/v1/messages"]);
    assert.ok(!("proxy" in (sink[0].init ?? {})), "stale init.proxy must not ride the rewritten dispatch");
});

test("#4566: rewrite drops the host's stale hop — IPv6 loopback proxy origin needs no hop", async () => {
    const state: NativeInterceptState = { origin: "http://[::1]:41008", ready: Promise.resolve("http://[::1]:41008") };
    const stale: HopInit = { method: "POST", proxy: "http://127.0.0.1:18788" };
    const { sink } = await withHopPatch(state, async (fetch) => {
        const res = await fetch("http://127.0.0.1:8199/v1/messages", stale);
        assert.equal(res.status, 200);
    });
    assert.deepEqual(sink.map((c) => c.url), ["http://[::1]:41008/bili/http://127.0.0.1:8199/v1/messages"]);
    assert.ok(!("proxy" in (sink[0].init ?? {})), "stale init.proxy must not ride the rewritten dispatch");
});

test("#4566: self branch drops the host's stale hop", async () => {
    const state: NativeInterceptState = { origin: "http://127.0.0.1:41002", ready: Promise.resolve("http://127.0.0.1:41002") };
    const stale: HopInit = { proxy: "http://127.0.0.1:18788" };
    const { sink } = await withHopPatch(state, async (fetch) => {
        const res = await fetch("http://127.0.0.1:41002/bili/http://127.0.0.1:8199/v1/messages", stale);
        assert.equal(res.status, 200);
    });
    assert.deepEqual(sink.map((c) => c.url), ["http://127.0.0.1:41002/bili/http://127.0.0.1:8199/v1/messages"]);
    assert.ok(!("proxy" in (sink[0].init ?? {})), "stale init.proxy must not ride the self dispatch");
});

test("#4566: reroute after respawn drops the stale hop on both sends", async () => {
    const state: NativeInterceptState = {
        origin: "http://127.0.0.1:41003",
        ready: Promise.resolve("http://127.0.0.1:41003"),
        attach: true,
        respawn: () => {
            state.origin = "http://127.0.0.1:41009";
            state.ready = Promise.resolve("http://127.0.0.1:41009");
            return Promise.resolve("http://127.0.0.1:41009");
        },
    };
    const saved = globalThis.fetch;
    _resetForTest();
    const calls: Array<{ url: string; init?: HopInit }> = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: HopInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url;
        calls.push({ url, init });
        if (url.startsWith("http://127.0.0.1:41003/")) throw new TypeError("fetch failed");
        return new Response("{}", { status: 200 });
    }) as typeof fetch;
    try {
        assert.equal(installNativeFetchIntercept(state), true);
        const res = await (globalThis.fetch as unknown as (u: string, i?: HopInit) => Promise<Response>)("http://127.0.0.1:41003/bili/http://127.0.0.1:8199/v1/messages", { proxy: "http://127.0.0.1:18788" });
        assert.equal(res.status, 200);
    } finally {
        globalThis.fetch = saved;
        _resetForTest();
    }
    assert.deepEqual(calls.map((c) => c.url), [
        "http://127.0.0.1:41003/bili/http://127.0.0.1:8199/v1/messages",
        "http://127.0.0.1:41009/bili/http://127.0.0.1:8199/v1/messages",
    ]);
    for (const c of calls) assert.ok(!("proxy" in (c.init ?? {})), `stale hop must not ride ${c.url}`);
});

test("#4566: fallback drops an init.proxy that points at a bili-owned lane port", async () => {
    const state: NativeInterceptState = { origin: undefined, ready: Promise.resolve(undefined), readyTimeoutMs: 50 };
    const owned: HopInit = { method: "POST", proxy: "http://127.0.0.1:18791" };
    await withHopEnv({ BILLION_CONTEXT_PROXY: "http://127.0.0.1:18791" }, async () => {
        const { sink } = await withHopPatch(state, async (fetch) => {
            const res = await fetch("https://api.anthropic.com/v1/messages", owned);
            assert.equal(res.status, 200);
        });
        assert.deepEqual(sink.map((c) => c.url), ["https://api.anthropic.com/v1/messages"]);
        assert.ok(!("proxy" in (sink[0].init ?? {})), "bili-owned stale hop dropped from the direct dispatch");
    });
});

test("#4566 negative: fallback keeps the user's own non-bili hop untouched", async () => {
    const state: NativeInterceptState = { origin: undefined, ready: Promise.resolve(undefined), readyTimeoutMs: 50 };
    const userHop: HopInit = { method: "POST", proxy: "http://user-proxy.example:3128" };
    await withHopEnv({ BILLION_CONTEXT_PROXY: "http://127.0.0.1:18791", HTTPS_PROXY: "http://user-proxy.example:3128" }, async () => {
        const { sink } = await withHopPatch(state, async (fetch) => {
            const res = await fetch("https://api.anthropic.com/v1/messages", userHop);
            assert.equal(res.status, 200);
        });
        assert.equal(sink[0].init?.proxy, "http://user-proxy.example:3128", "a user-chosen hop is never bili's to drop");
        assert.equal(sink[0].noProxyDuringSend, undefined, "a user-owned env hop must not arm NO_PROXY");
    });
    assert.equal(process.env.NO_PROXY, undefined, "env restored after the test");
});

test("#4566: fallback neutralizes a bili-owned env hop with a scoped NO_PROXY hold", async () => {
    const state: NativeInterceptState = { origin: undefined, ready: Promise.resolve(undefined), readyTimeoutMs: 50 };
    await withHopEnv({ BILLION_CONTEXT_PROXY: "http://127.0.0.1:18791", HTTPS_PROXY: "http://127.0.0.1:18791" }, async () => {
        const { sink } = await withHopPatch(state, async (fetch) => {
            const res = await fetch("https://api.anthropic.com/v1/messages", { method: "POST" });
            assert.equal(res.status, 200);
        });
        assert.ok((sink[0].noProxyDuringSend ?? "").includes("api.anthropic.com"), "target host exempted while the send is in flight");
    });
    assert.equal(process.env.NO_PROXY, undefined, "NO_PROXY restored exactly once the last hold releases");
});

test("#7319: fallback to an IPv6 literal host arms no NO_PROXY hold", async () => {
    const state: NativeInterceptState = { origin: undefined, ready: Promise.resolve(undefined), readyTimeoutMs: 50 };
    await withHopEnv({ BILLION_CONTEXT_PROXY: "http://127.0.0.1:18791", HTTPS_PROXY: "http://127.0.0.1:18791" }, async () => {
        const { sink } = await withHopPatch(state, async (fetch) => {
            const res = await fetch("https://[::1]:11434/v1/messages", { method: "POST" });
            assert.equal(res.status, 200);
        });
        assert.deepEqual(sink.map((c) => c.url), ["https://[::1]:11434/v1/messages"]);
        assert.equal(sink[0].noProxyDuringSend, undefined, "bracketed IPv6 must never be written into NO_PROXY — Python httpx children crash on it");
    });
    assert.equal(process.env.NO_PROXY, undefined, "NO_PROXY untouched after the send");
});

test("#7319 negative: fallback to an IPv4 loopback host still arms the NO_PROXY hold", async () => {
    const state: NativeInterceptState = { origin: undefined, ready: Promise.resolve(undefined), readyTimeoutMs: 50 };
    await withHopEnv({ BILLION_CONTEXT_PROXY: "http://127.0.0.1:18791", HTTP_PROXY: "http://127.0.0.1:18791" }, async () => {
        const { sink } = await withHopPatch(state, async (fetch) => {
            const res = await fetch("http://127.0.0.1:11434/v1/messages", { method: "POST" });
            assert.equal(res.status, 200);
        });
        assert.ok((sink[0].noProxyDuringSend ?? "").includes("127.0.0.1"), "IPv4 loopback is NO_PROXY-safe and must stay held");
    });
    assert.equal(process.env.NO_PROXY, undefined, "NO_PROXY restored once the hold releases");
});

async function waitFor(cond: () => boolean, what: string): Promise<void> {
    for (let i = 0; i < 500; i++) {
        if (cond()) return;
        await new Promise((r) => setTimeout(r, 1));
    }
    assert.fail(`timed out waiting for ${what}`);
}

test("#4566: NO_PROXY holds refcount concurrent fallbacks and restore the base value exactly", async () => {
    const state: NativeInterceptState = { origin: undefined, ready: Promise.resolve(undefined), readyTimeoutMs: 50 };
    const saved = globalThis.fetch;
    _resetForTest();
    await withHopEnv({ BILLION_CONTEXT_PROXY: "http://127.0.0.1:18791", HTTPS_PROXY: "http://127.0.0.1:18791", NO_PROXY: "base.example" }, async () => {
        const sink: HopCall[] = [];
        let releaseAll: () => void = () => {};
        const gate = new Promise<void>((r) => { releaseAll = r; });
        globalThis.fetch = (async (input: string | URL | Request, init?: HopInit) => {
            const url = typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url;
            sink.push({ url, init, noProxyDuringSend: process.env.NO_PROXY });
            await gate;
            return new Response("{}", { status: 200 });
        }) as typeof fetch;
        try {
            assert.equal(installNativeFetchIntercept(state), true);
            const p1 = (globalThis.fetch as unknown as (u: string, i?: HopInit) => Promise<Response>)("https://one.invalid/v1/messages", { method: "POST" });
            await waitFor(() => sink.length === 1, "first fallback to reach the underlying send");
            const p2 = (globalThis.fetch as unknown as (u: string, i?: HopInit) => Promise<Response>)("https://two.invalid/v1/messages", { method: "POST" });
            await waitFor(() => sink.length === 2, "second fallback to reach the underlying send");
            assert.ok((sink[1].noProxyDuringSend ?? "").includes("one.invalid") && (sink[1].noProxyDuringSend ?? "").includes("two.invalid"), "both hosts held while both sends are in flight");
            releaseAll();
            await Promise.all([p1, p2]);
            assert.equal(process.env.NO_PROXY, "base.example", "pre-existing NO_PROXY base restored verbatim");
        } finally {
            releaseAll();
            globalThis.fetch = saved;
            _resetForTest();
        }
    });
});

test("#4566: rewrite retry after a transient blip drops the stale hop too", async () => {
    let failures = 0;
    const saved = globalThis.fetch;
    _resetForTest();
    const state: NativeInterceptState = {
        origin: "http://127.0.0.1:41004",
        ready: Promise.resolve("http://127.0.0.1:41004"),
        respawn: () => {
            state.ready = Promise.resolve("http://127.0.0.1:41004");
            return Promise.resolve("http://127.0.0.1:41004");
        },
    };
    const sink: HopCall[] = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: HopInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url;
        if (failures < 1) {
            failures += 1;
            sink.push({ url, init });
            throw new TypeError("fetch failed");
        }
        return makeHopRecordingFetch(sink)(input, init);
    }) as typeof fetch;
    try {
        assert.equal(installNativeFetchIntercept(state), true);
        const res = await (globalThis.fetch as unknown as (u: string, i?: HopInit) => Promise<Response>)("http://127.0.0.1:8199/v1/messages", { method: "POST", proxy: "http://127.0.0.1:18788" });
        assert.equal(res.status, 200);
    } finally {
        globalThis.fetch = saved;
        _resetForTest();
    }
    assert.equal(sink.length, 2, "failed first send + successful retry");
    for (const c of sink) assert.ok(!("proxy" in (c.init ?? {})), `stale hop must not ride ${c.url}`);
});

// #3617 gate-direction completion for #4566: the loopback strip gate also has
// a keep direction (a hop must RIDE when the final target is NOT loopback —
// remote bili instances, e.g. container networking), and the dsh-compaction
// divert site carries the same strip as the other loopback sites.

test("#4566 negative: a non-loopback bili origin keeps the host's own hop", async () => {
    const state: NativeInterceptState = { origin: "http://bili-host.example:41006", ready: Promise.resolve("http://bili-host.example:41006") };
    const hop: HopInit = { method: "POST", proxy: "http://corp-proxy.example:3128" };
    const { sink } = await withHopPatch(state, async (fetch) => {
        const res = await fetch("https://api.anthropic.com/v1/messages", hop);
        assert.equal(res.status, 200);
    });
    assert.deepEqual(sink.map((c) => c.url), ["http://bili-host.example:41006/bili/https://api.anthropic.com/v1/messages"]);
    assert.equal(sink[0].init?.proxy, "http://corp-proxy.example:3128", "only loopback targets are hopless — a remote bili origin keeps the host's proxy posture");
});

test("#4566: dsh-compaction divert drops the stale hop like the other loopback sites", async () => {
    const state: NativeInterceptState = { origin: "http://127.0.0.1:41007", ready: Promise.resolve("http://127.0.0.1:41007"), takeoverGate: () => false };
    const stale: HopInit = { method: "POST", proxy: "http://127.0.0.1:18788", body: dshCompactionEnvelope() };
    const { sink } = await withHopPatch(state, async (fetch) => {
        const res = await fetch("https://api.deepseek.com/v1/chat/completions", stale);
        assert.equal(res.status, 200);
    });
    assert.deepEqual(sink.map((c) => c.url), ["http://127.0.0.1:41007/bili/https://api.deepseek.com/v1/chat/completions"]);
    assert.ok(!("proxy" in (sink[0].init ?? {})), "stale hop must not ride the diverted dispatch");
});

interface FullDispatchCall {
    url: string;
    method: string;
    headers: Record<string, string>;
    bodyText?: string;
}

async function withFullRecordingPatch<T>(
    state: NativeInterceptState,
    fn: (fetch: typeof globalThis.fetch) => Promise<T>,
): Promise<{ sink: FullDispatchCall[]; result: T }> {
    const saved = globalThis.fetch;
    _resetForTest();
    const sink: FullDispatchCall[] = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const method = init?.method ?? (input instanceof Request ? input.method : "GET");
        const src = init?.headers !== undefined ? init.headers : input instanceof Request ? input.headers : undefined;
        const headers: Record<string, string> = {};
        if (src !== undefined) {
            for (const [k, v] of new Headers(src).entries()) headers[k.toLowerCase()] = v;
        }
        let bodyText: string | undefined;
        if (typeof init?.body === "string") {
            bodyText = init.body;
        } else if (input instanceof Request && input.body !== null) {
            bodyText = await input.clone().text();
        }
        sink.push({ url, method: method.toUpperCase(), headers, bodyText });
        return new Response("{}", { status: 200 });
    }) as typeof fetch;
    try {
        assert.equal(installNativeFetchIntercept(state), true);
        const result = await fn(globalThis.fetch);
        return { sink, result };
    } finally {
        globalThis.fetch = saved;
        _resetForTest();
    }
}

test("conversation dispatch tracking: unrouted POST with conversation header fires hook, marks bypassed, and strips x-bili-plugin* across all header shapes without mutating caller inputs", async () => {
    const interactionsUrl = "https://generativelanguage.googleapis.com/v1beta/interactions:createPerUserQuota";
    const modelUrl = "https://api.anthropic.com/v1/messages";
    const sid = "conv-dispatch-strip";
    const unrouted: string[] = [];
    const state: NativeInterceptState = {
        origin: "http://127.0.0.1:41201",
        ready: Promise.resolve("http://127.0.0.1:41201"),
        onUnroutedModelUrl: (u) => { unrouted.push(u); },
    };

    const assertNoBiliPluginHeaders = (headers: Record<string, string>, label: string): void => {
        for (const key of Object.keys(headers)) {
            assert.equal(key.toLowerCase().startsWith("x-bili-plugin"), false, `${label}: unexpected leaked header "${key}"`);
        }
    };

    const { sink } = await withFullRecordingPatch(state, async (fetch) => {
        // Seed proxied state first so each shape proves it overwrites "proxied" → "bypassed".
        await fetch(modelUrl, { method: "POST", headers: { "x-bili-plugin": "pi", "x-bili-plugin-conversation": sid }, body: "{}" });
        const initial: ConversationDispatchKind | undefined = lastConversationDispatch(sid);
        assert.equal(initial, "proxied");

        // 1. Plain object headers (mixed-case x-bili-plugin* + non-bili headers).
        const plainHeaders: Record<string, string> = {
            "X-Bili-Plugin": "pi",
            "X-Bili-Plugin-Conversation": sid,
            "x-bili-plugin-context-window": "1000000",
            "x-bili-plugin-purpose": "conversation",
            "Authorization": "Bearer tok-plain",
            "Content-Type": "application/json",
            "User-Agent": "pi-plain/1.0",
        };
        const plainInit: RequestInit = { method: "POST", headers: plainHeaders, body: '{"input":[]}' };
        await fetch(interactionsUrl, plainInit);
        assert.equal(lastConversationDispatch(sid), "bypassed", "plain object unrouted POST flips proxied → bypassed");
        assert.equal(plainHeaders["X-Bili-Plugin"], "pi", "caller plain headers object not mutated");
        assert.equal(plainHeaders["X-Bili-Plugin-Conversation"], sid, "caller conversation header preserved");
        assert.equal(plainInit.headers, plainHeaders, "caller init.headers reference not mutated");

        // 2. Headers instance.
        await fetch(modelUrl, { method: "POST", headers: { "x-bili-plugin-conversation": sid }, body: "{}" });
        assert.equal(lastConversationDispatch(sid), "proxied");
        const headersInst = new Headers({
            "X-Bili-Plugin": "pi",
            "X-Bili-Plugin-Conversation": sid,
            "x-bili-plugin-model": "gemini-3",
            "Authorization": "Bearer tok-headers",
            "Content-Type": "application/json",
            "User-Agent": "pi-headers/1.0",
        });
        await fetch(interactionsUrl, { method: "POST", headers: headersInst, body: '{"input":[]}' });
        assert.equal(lastConversationDispatch(sid), "bypassed", "Headers instance unrouted POST flips proxied → bypassed");
        assert.equal(headersInst.get("x-bili-plugin"), "pi", "caller Headers instance not mutated");
        assert.equal(headersInst.get("x-bili-plugin-conversation"), sid);

        // 3. Tuple array headers.
        await fetch(modelUrl, { method: "POST", headers: { "x-bili-plugin-conversation": sid }, body: "{}" });
        assert.equal(lastConversationDispatch(sid), "proxied");
        const tupleHeaders: [string, string][] = [
            ["X-Bili-Plugin", "pi"],
            ["X-Bili-Plugin-Conversation", sid],
            ["x-bili-plugin-max-output", "8192"],
            ["Authorization", "Bearer tok-tuple"],
            ["Content-Type", "application/json"],
            ["User-Agent", "pi-tuple/1.0"],
        ];
        await fetch(interactionsUrl, { method: "POST", headers: tupleHeaders, body: '{"input":[]}' });
        assert.equal(lastConversationDispatch(sid), "bypassed", "tuple array unrouted POST flips proxied → bypassed");
        assert.equal(tupleHeaders.length, 6, "caller tuple array not mutated");
        assert.deepEqual(tupleHeaders[1], ["X-Bili-Plugin-Conversation", sid]);

        // 4. Request input with body.
        await fetch(modelUrl, { method: "POST", headers: { "x-bili-plugin-conversation": sid }, body: "{}" });
        assert.equal(lastConversationDispatch(sid), "proxied");
        const reqBody = '{"input":[{"type":"user_input","text":"hi"}]}';
        const req = new Request(interactionsUrl, {
            method: "POST",
            headers: {
                "X-Bili-Plugin": "pi",
                "X-Bili-Plugin-Conversation": sid,
                "x-bili-plugin-purpose": "conversation",
                "Authorization": "Bearer tok-req",
                "Content-Type": "application/json",
                "User-Agent": "pi-req/1.0",
            },
            body: reqBody,
        });
        await fetch(req);
        assert.equal(lastConversationDispatch(sid), "bypassed", "Request with body flips proxied → bypassed");
        assert.equal(req.headers.get("x-bili-plugin"), "pi", "caller Request headers not mutated");
        assert.equal(req.headers.get("x-bili-plugin-conversation"), sid);

        // 5. Request input with null body.
        await fetch(modelUrl, { method: "POST", headers: { "x-bili-plugin-conversation": sid }, body: "{}" });
        assert.equal(lastConversationDispatch(sid), "proxied");
        const emptyReq = new Request(interactionsUrl, {
            method: "POST",
            headers: {
                "X-Bili-Plugin": "pi",
                "X-Bili-Plugin-Conversation": sid,
                "Authorization": "Bearer tok-empty",
                "User-Agent": "pi-empty/1.0",
            },
        });
        await fetch(emptyReq);
        assert.equal(lastConversationDispatch(sid), "bypassed", "Request with null body flips proxied → bypassed");
        assert.equal(emptyReq.headers.get("x-bili-plugin-conversation"), sid, "caller null-body Request not mutated");
    });

    assert.equal(unrouted.length, 5, "onUnroutedModelUrl fired once per unrouted POST");
    assert.ok(unrouted.every((u) => u === interactionsUrl));

    const forwarded = sink.filter((c) => c.url === interactionsUrl);
    assert.equal(forwarded.length, 5, "all five unrouted POSTs forwarded directly");

    assertNoBiliPluginHeaders(forwarded[0].headers, "plain object");
    assert.equal(forwarded[0].headers["authorization"], "Bearer tok-plain");
    assert.equal(forwarded[0].headers["content-type"], "application/json");
    assert.equal(forwarded[0].headers["user-agent"], "pi-plain/1.0");

    assertNoBiliPluginHeaders(forwarded[1].headers, "Headers");
    assert.equal(forwarded[1].headers["authorization"], "Bearer tok-headers");
    assert.equal(forwarded[1].headers["content-type"], "application/json");
    assert.equal(forwarded[1].headers["user-agent"], "pi-headers/1.0");

    assertNoBiliPluginHeaders(forwarded[2].headers, "tuple array");
    assert.equal(forwarded[2].headers["authorization"], "Bearer tok-tuple");
    assert.equal(forwarded[2].headers["content-type"], "application/json");
    assert.equal(forwarded[2].headers["user-agent"], "pi-tuple/1.0");

    assertNoBiliPluginHeaders(forwarded[3].headers, "Request with body");
    assert.equal(forwarded[3].headers["authorization"], "Bearer tok-req");
    assert.equal(forwarded[3].headers["content-type"], "application/json");
    assert.equal(forwarded[3].headers["user-agent"], "pi-req/1.0");
    assert.equal(forwarded[3].bodyText, '{"input":[{"type":"user_input","text":"hi"}]}', "Request body survives header stripping");

    assertNoBiliPluginHeaders(forwarded[4].headers, "Request with null body");
    assert.equal(forwarded[4].headers["authorization"], "Bearer tok-empty");
    assert.equal(forwarded[4].headers["user-agent"], "pi-empty/1.0");
    assert.equal(forwarded[4].bodyText, undefined);
});

test("conversation dispatch tracking: proxied recovery across rewrite, /bili/ routed, and proxy self-URL + directSendOrRefuse fallback & negative guards (#3617)", async () => {
    const origin = "http://127.0.0.1:41202";
    const interactionsUrl = "https://generativelanguage.googleapis.com/v1beta/interactions:createPerUserQuota";
    const sid = "conv-dispatch-transitions";
    const unrouted: string[] = [];
    const state: NativeInterceptState = {
        origin,
        ready: Promise.resolve(origin),
        onUnroutedModelUrl: (u) => { unrouted.push(u); },
    };

    const { sink } = await withFullRecordingPatch(state, async (fetch) => {
        // Flip bypassed → proxied via rewritten model URL.
        await fetch(interactionsUrl, { method: "POST", headers: { "x-bili-plugin-conversation": sid }, body: "{}" });
        assert.equal(lastConversationDispatch(sid), "bypassed");
        await fetch("https://api.openai.com/v1/chat/completions", { method: "POST", headers: { "x-bili-plugin-conversation": sid }, body: "{}" });
        assert.equal(lastConversationDispatch(sid), "proxied", "rewritten model URL flips bypassed → proxied");

        // Flip bypassed → proxied via already-routed /bili/ URL.
        await fetch(interactionsUrl, { method: "POST", headers: { "x-bili-plugin-conversation": sid }, body: "{}" });
        assert.equal(lastConversationDispatch(sid), "bypassed");
        await fetch(`${origin}/bili/https://api.anthropic.com/v1/messages`, { method: "POST", headers: { "x-bili-plugin-conversation": sid }, body: "{}" });
        assert.equal(lastConversationDispatch(sid), "proxied", "already-routed /bili/ URL flips bypassed → proxied");

        // Flip bypassed → proxied via proxy self-URL.
        await fetch(interactionsUrl, { method: "POST", headers: { "x-bili-plugin-conversation": sid }, body: "{}" });
        assert.equal(lastConversationDispatch(sid), "bypassed");
        await fetch(`${origin}/v1/messages`, { method: "POST", headers: { "x-bili-plugin-conversation": sid }, body: "{}" });
        assert.equal(lastConversationDispatch(sid), "proxied", "proxy self-URL flips bypassed → proxied");

        // Negative #1: bili control URLs (/__bili/*, /__acp/*) must NOT flip to bypassed or strip headers.
        await fetch(`${origin}/__bili/plugin/tool`, {
            method: "POST",
            headers: { "x-bili-plugin": "pi", "x-bili-plugin-conversation": sid, "content-type": "application/json" },
            body: "{}",
        });
        await fetch(`${origin}/__acp/status`, {
            method: "POST",
            headers: { "x-bili-plugin": "pi", "x-bili-plugin-conversation": sid },
            body: "{}",
        });
        assert.equal(lastConversationDispatch(sid), "proxied", "control URLs must not flip proxied → bypassed");

        // Negative #2: GET and HEAD to unrouted URLs must NOT flip to bypassed or strip headers.
        await fetch("https://generativelanguage.googleapis.com/v1beta/interactions/inter-123", {
            method: "GET",
            headers: { "x-bili-plugin": "pi", "x-bili-plugin-conversation": sid },
        });
        await fetch(interactionsUrl, {
            method: "HEAD",
            headers: { "x-bili-plugin": "pi", "x-bili-plugin-conversation": sid },
        });
        assert.equal(lastConversationDispatch(sid), "proxied", "GET/HEAD must not flip proxied → bypassed");

        // Negative #3: unrouted POST with x-bili-plugin* and absent/blank x-bili-plugin-conversation
        // strips x-bili-plugin* headers (Fix 6) while NOT recording a dispatch entry.
        await fetch(interactionsUrl, {
            method: "POST",
            headers: { "x-bili-plugin": "pi", "x-bili-plugin-model": "gemini-2.5-pro", "authorization": "Bearer no-sid", "content-type": "application/json" },
            body: "{}",
        });
        await fetch(interactionsUrl, {
            method: "POST",
            headers: { "x-bili-plugin-conversation": "   ", "x-bili-plugin": "pi", "authorization": "Bearer blank-sid" },
            body: "{}",
        });
        // Negative #4 (#3617): unrouted POST with NO x-bili-plugin* headers passes through untouched.
        await fetch(interactionsUrl, {
            method: "POST",
            headers: { "authorization": "Bearer plain-no-bili", "content-type": "application/json", "x-custom": "keep" },
            body: '{"plain":true}',
        });
        assert.equal(lastConversationDispatch(sid), "proxied", "unrouted POST without conversation header leaves existing sid untouched");
        assert.equal(lastConversationDispatch(""), undefined, "blank conversation header is not recorded");
        assert.equal(lastConversationDispatch("   "), undefined, "whitespace-only conversation header is not recorded");

        // _resetConversationDispatchForTest clears dispatch state while keeping the intercept active.
        _resetConversationDispatchForTest();
        assert.equal(lastConversationDispatch(sid), undefined, "_resetConversationDispatchForTest clears state");
        await fetch(interactionsUrl, { method: "POST", headers: { "x-bili-plugin-conversation": sid }, body: "{}" });
        assert.equal(lastConversationDispatch(sid), "bypassed", "intercept stays active after _resetConversationDispatchForTest");
    });

    // After withFullRecordingPatch's finally block runs _resetForTest(), state must be empty.
    assert.equal(lastConversationDispatch(sid), undefined, "_resetForTest clears conversation dispatch state");
    assert.equal(unrouted.length, 7, "3 sid POSTs + 2 no-sid/blank-sid POSTs + 1 plain POST + 1 post-reset POST (control URLs and GET/HEAD excluded)");

    const controlCall = sink.find((c) => c.url === `${origin}/__bili/plugin/tool`);
    assert.equal(controlCall?.headers["x-bili-plugin"], "pi", "control URL headers left untouched");
    assert.equal(controlCall?.headers["x-bili-plugin-conversation"], sid);

    const getCall = sink.find((c) => c.url.endsWith("/interactions/inter-123"));
    assert.equal(getCall?.headers["x-bili-plugin"], "pi", "GET headers left untouched");
    assert.equal(getCall?.headers["x-bili-plugin-conversation"], sid);

    const noSidCall = sink.find((c) => c.url === interactionsUrl && c.headers["authorization"] === "Bearer no-sid");
    assert.ok(noSidCall, "no-sid unrouted POST forwarded");
    assert.equal(noSidCall.headers["x-bili-plugin"], undefined, "unrouted POST without x-bili-plugin-conversation still strips x-bili-plugin");
    assert.equal(noSidCall.headers["x-bili-plugin-model"], undefined, "unrouted POST without x-bili-plugin-conversation strips all x-bili-plugin* headers");
    assert.equal(noSidCall.headers["content-type"], "application/json");
    const blankSidCall = sink.find((c) => c.url === interactionsUrl && c.headers["authorization"] === "Bearer blank-sid");
    assert.ok(blankSidCall, "blank-sid unrouted POST forwarded");
    assert.equal(blankSidCall.headers["x-bili-plugin"], undefined, "whitespace-only conversation header still strips x-bili-plugin");
    assert.equal(blankSidCall.headers["x-bili-plugin-conversation"], undefined, "whitespace-only conversation header itself is stripped");
    const plainCall = sink.find((c) => c.url === interactionsUrl && c.headers["authorization"] === "Bearer plain-no-bili");
    assert.ok(plainCall, "plain unrouted POST without x-bili-plugin* forwarded");
    assert.equal(plainCall.headers["content-type"], "application/json");
    assert.equal(plainCall.headers["x-custom"], "keep");
    assert.equal(plainCall.bodyText, '{"plain":true}');
});

test("conversation dispatch tracking: directSendOrRefuse marks bypassed on degradation, sendProxied throws do not mark proxied, and nativeDshCompaction stays excluded", async () => {
    const sid = "conv-dispatch-fallback";
    const saved = globalThis.fetch;
    _resetForTest();
    let mode: "ok" | "typeerror" | "abort" = "ok";
    const calls: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        calls.push(url);
        if (mode === "typeerror" && url.includes("/bili/")) throw new TypeError("fetch failed");
        if (mode === "abort") throw new Error("request aborted");
        return new Response("{}", { status: 200 });
    }) as typeof fetch;

    try {
        // 1. Proxied request degrades to direct fallback when proxy dies and respawn returns undefined.
        let nativeDshCompact = false;
        const state: NativeInterceptState = {
            origin: "http://127.0.0.1:41203",
            ready: Promise.resolve("http://127.0.0.1:41203"),
            respawn: async () => undefined,
            isNativeDshCompaction: () => nativeDshCompact,
        };
        assert.equal(installNativeFetchIntercept(state), true);

        await globalThis.fetch("https://api.anthropic.com/v1/messages", {
            method: "POST",
            headers: { "x-bili-plugin-conversation": sid },
            body: "{}",
        });
        assert.equal(lastConversationDispatch(sid), "proxied");

        // Native DSH auxiliary compaction direct send must NOT poison main conversation dispatch state.
        nativeDshCompact = true;
        await globalThis.fetch("https://api.anthropic.com/v1/messages", {
            method: "POST",
            headers: { "x-bili-plugin-conversation": sid },
            body: "{}",
        });
        nativeDshCompact = false;
        assert.equal(lastConversationDispatch(sid), "proxied", "nativeDshCompaction direct send does not flip proxied → bypassed");

        // Proxy dies mid-session + respawn fails → directSendOrRefuse flips proxied → bypassed.
        mode = "typeerror";
        const fallbackRes = await globalThis.fetch("https://api.anthropic.com/v1/messages", {
            method: "POST",
            headers: { "x-bili-plugin-conversation": sid },
            body: "{}",
        });
        assert.equal(fallbackRes.status, 200);
        assert.equal(lastConversationDispatch(sid), "bypassed", "degraded direct fallback flips proxied → bypassed");
        assert.equal(calls[calls.length - 1], "https://api.anthropic.com/v1/messages");

        // Failed proxied send (non-TypeError throw) must NOT prematurely record "proxied".
        state.origin = "http://127.0.0.1:41204";
        state.ready = Promise.resolve("http://127.0.0.1:41204");
        mode = "abort";
        await assert.rejects(
            globalThis.fetch("https://api.anthropic.com/v1/messages", {
                method: "POST",
                headers: { "x-bili-plugin-conversation": sid },
                body: "{}",
            }),
            /request aborted/,
        );
        assert.equal(lastConversationDispatch(sid), "bypassed", "failed sendProxied does not overwrite bypassed with proxied");

        // Bootstrap-failed direct fallback (no origin from start) also marks bypassed.
        const sidBoot = "conv-dispatch-boot-fail";
        state.origin = undefined;
        state.ready = Promise.resolve(undefined);
        state.respawn = undefined;
        mode = "ok";
        await globalThis.fetch("https://api.openai.com/v1/chat/completions", {
            method: "POST",
            headers: { "x-bili-plugin-conversation": sidBoot },
            body: "{}",
        });
        assert.equal(lastConversationDispatch(sidBoot), "bypassed", "bootstrap-failed direct fallback records bypassed");
    } finally {
        globalThis.fetch = saved;
        _resetForTest();
    }
});

test("recordConversationDispatch LRU: refreshing active S0 prevents eviction across >256 sids while oldest untouched S1 is evicted (#3617)", async () => {
    _resetConversationDispatchForTest();
    try {
        // Boundary & negative baseline: exactly 256 entries evicts nothing; the 257th without refresh evicts S0.
        for (let i = 0; i < 256; i++) recordConversationDispatch(`S${i}`, "proxied");
        assert.equal(lastConversationDispatch("S0"), "proxied", "256th entry does not evict S0");
        assert.equal(lastConversationDispatch("S255"), "proxied");
        recordConversationDispatch("S256", "proxied");
        assert.equal(lastConversationDispatch("S0"), undefined, "257th entry evicts oldest unrefreshed S0");
        assert.equal(lastConversationDispatch("S1"), "proxied");
        assert.equal(lastConversationDispatch("S256"), "proxied");

        // Positive LRU refresh (same-value and updated-value refresh): S0 stays alive when refreshed before S256 lands.
        _resetConversationDispatchForTest();
        recordConversationDispatch("S0", "bypassed");
        recordConversationDispatch("S1", "proxied");
        // Refresh S0 so S1 becomes the oldest untouched entry, then fill S2..S256 (total 257 unique sids).
        recordConversationDispatch("S0", "bypassed");
        for (let i = 2; i <= 256; i++) recordConversationDispatch(`S${i}`, "proxied");
        assert.equal(lastConversationDispatch("S0"), "bypassed", "refreshed S0 survives eviction across >256 sids");
        assert.equal(lastConversationDispatch("S1"), undefined, "oldest untouched S1 is evicted instead of refreshed S0");
        assert.equal(lastConversationDispatch("S2"), "proxied");
        assert.equal(lastConversationDispatch("S256"), "proxied");

        // Also verify refreshing S0 right before the 257th insert (after S1..S255) moves it to MRU.
        _resetConversationDispatchForTest();
        recordConversationDispatch("S0", "bypassed");
        for (let i = 1; i <= 255; i++) recordConversationDispatch(`S${i}`, "proxied");
        recordConversationDispatch("S0", "proxied");
        recordConversationDispatch("S256", "proxied");
        assert.equal(lastConversationDispatch("S0"), "proxied", "S0 refreshed at 256 survives S256");
        assert.equal(lastConversationDispatch("S1"), undefined, "S1 evicted when S0 refreshed right before overflow");
    } finally {
        _resetConversationDispatchForTest();
    }
});

test("sendProxied captures conversation id before awaiting send even if caller mutates headers in flight", async () => {
    const saved = globalThis.fetch;
    _resetForTest();
    const sid = "conv-captured-before-await";
    const mutatedSid = "conv-mutated-in-flight";
    const headers: Record<string, string> = { "x-bili-plugin-conversation": sid };
    let mutatedInFlight = false;
    globalThis.fetch = (async () => {
        headers["x-bili-plugin-conversation"] = mutatedSid;
        mutatedInFlight = true;
        return new Response("{}", { status: 200 });
    }) as typeof fetch;

    try {
        const state: NativeInterceptState = {
            origin: "http://127.0.0.1:41205",
            ready: Promise.resolve("http://127.0.0.1:41205"),
        };
        assert.equal(installNativeFetchIntercept(state), true);
        await globalThis.fetch("https://api.openai.com/v1/chat/completions", { method: "POST", headers, body: "{}" });
        assert.equal(mutatedInFlight, true, "precondition: mutation ran inside in-flight send");
        assert.equal(lastConversationDispatch(sid), "proxied", "sid captured before await send");
        assert.equal(lastConversationDispatch(mutatedSid), undefined, "in-flight mutation does not misattribute dispatch");
    } finally {
        globalThis.fetch = saved;
        _resetForTest();
    }
});

test("withoutBiliPluginHeaders on Request: preserves redirect/referrer/referrerPolicy/signal/authorization, handles disturbed Request without throwing, and leaves headerless unrouted POST untouched (#3617)", async () => {
    const interactionsUrl = "https://generativelanguage.googleapis.com/v1beta/interactions:createPerUserQuota";
    const saved = globalThis.fetch;
    _resetForTest();
    const calls: Array<{ input: string | URL | Request; init: RequestInit | undefined }> = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        calls.push({ input, init });
        return new Response("{}", { status: 200 });
    }) as typeof fetch;

    try {
        const state: NativeInterceptState = {
            origin: "http://127.0.0.1:41206",
            ready: Promise.resolve("http://127.0.0.1:41206"),
        };
        assert.equal(installNativeFetchIntercept(state), true);

        // 1. Request carrying x-bili-plugin* (even without conversation header) rebuilds preserving metadata + signal.
        const ac = new AbortController();
        const metaReq = new Request(interactionsUrl, {
            method: "POST",
            redirect: "manual",
            referrer: "https://app.example/page",
            referrerPolicy: "no-referrer",
            signal: ac.signal,
            headers: {
                "X-Bili-Plugin": "pi",
                "x-bili-plugin-model": "gemini-2.5-pro",
                "Authorization": "Bearer tok-meta",
                "Content-Type": "application/json",
            },
            body: '{"meta":1}',
        });
        await globalThis.fetch(metaReq);
        assert.equal(calls.length, 1);
        const rebuilt = calls[0]!.input;
        assert.ok(rebuilt instanceof Request, "forwarded as Request");
        assert.notEqual(rebuilt, metaReq, "rebuilt Request rather than mutating caller Request");
        assert.equal(rebuilt.headers.get("x-bili-plugin"), null, "X-Bili-Plugin stripped");
        assert.equal(rebuilt.headers.get("x-bili-plugin-model"), null, "x-bili-plugin-* stripped");
        assert.equal(rebuilt.headers.get("authorization"), "Bearer tok-meta", "authorization preserved");
        assert.equal(rebuilt.headers.get("content-type"), "application/json", "content-type preserved");
        assert.equal(rebuilt.method, "POST");
        assert.equal(rebuilt.redirect, "manual", "redirect: manual preserved");
        assert.equal(rebuilt.referrer, "https://app.example/page", "referrer preserved");
        assert.equal(rebuilt.referrerPolicy, "no-referrer", "referrerPolicy preserved");
        assert.equal(await rebuilt.text(), '{"meta":1}', "body bytes preserved");
        assert.equal(rebuilt.signal.aborted, false);
        ac.abort();
        assert.equal(rebuilt.signal.aborted, true, "abort signal propagates to rebuilt Request");
        assert.equal(metaReq.headers.get("x-bili-plugin"), "pi", "caller Request headers untouched");

        // 2. Request with init.headers override strips x-bili-plugin* from init.headers.
        const overrideReq = new Request(interactionsUrl, { method: "POST", headers: { "X-Bili-Plugin": "pi" }, body: '{"o":1}' });
        await globalThis.fetch(overrideReq, {
            headers: { "X-Bili-Plugin": "pi", "Authorization": "Bearer tok-override" },
        });
        assert.equal(calls.length, 2);
        const overrideHeaders = new Headers(calls[1]!.init?.headers);
        assert.equal(overrideHeaders.get("x-bili-plugin"), null);
        assert.equal(overrideHeaders.get("authorization"), "Bearer tok-override");

        // 3. Already-disturbed Request: withoutBiliPluginHeaders catches clone failure and forwards original without throwing.
        const sidDisturbed = "conv-disturbed-req";
        const disturbedReq = new Request(interactionsUrl, {
            method: "POST",
            headers: {
                "X-Bili-Plugin": "pi",
                "X-Bili-Plugin-Conversation": sidDisturbed,
                "Authorization": "Bearer tok-disturbed",
            },
            body: '{"consumed":true}',
        });
        assert.equal(await disturbedReq.text(), '{"consumed":true}');
        assert.equal(disturbedReq.bodyUsed, true, "precondition: Request body is already disturbed");
        const disturbedRes = await globalThis.fetch(disturbedReq);
        assert.equal(disturbedRes.status, 200);
        assert.equal(calls.length, 3);
        assert.equal(calls[2]!.input, disturbedReq, "disturbed Request falls back to original Request without throwing");
        assert.equal(lastConversationDispatch(sidDisturbed), "bypassed", "dispatch still recorded as bypassed for disturbed Request");

        // 4. Negative (#3617): unrouted POST with NO x-bili-plugin* headers passes through completely untouched (same references).
        const cleanReq = new Request(interactionsUrl, {
            method: "POST",
            redirect: "manual",
            headers: { "Authorization": "Bearer tok-clean" },
            body: '{"clean":true}',
        });
        await globalThis.fetch(cleanReq);
        assert.equal(calls.length, 4);
        assert.equal(calls[3]!.input, cleanReq, "headerless Request passed through verbatim without rebuilding");
        assert.equal(calls[3]!.init, undefined);

        const cleanInit: RequestInit = { method: "POST", headers: { "Authorization": "Bearer tok-clean-init" }, body: "{}" };
        await globalThis.fetch(interactionsUrl, cleanInit);
        assert.equal(calls.length, 5);
        assert.equal(calls[4]!.input, interactionsUrl);
        assert.equal(calls[4]!.init, cleanInit, "headerless init passed through verbatim without cloning");
    } finally {
        globalThis.fetch = saved;
        _resetForTest();
    }
});
