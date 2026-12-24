// #9114 — the incremental send must cover ALL FOUR wire protocols on every
// client lane. The engine (envelope SDK + server wire anchor) is
// protocol-agnostic; this file pins the CLIENT contract of the opencode V2
// http.request seam for the two wires the old guards excluded: responses
// (`input`) and google (`contents`). Steady-state turns must ship
// [anchor + delta]; the first turn (no anchor) fails closed with the full
// body (fail-closed is the designed behavior, pinned here so a future
// refactor cannot turn it into a silent stale-prefix resend).

import assert from "node:assert";
import http from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { once } from "node:events";
import test from "node:test";

process.env.NODE_ENV = "test";

import biliOpencodePlugin from "../src/agent/opencode.ts";
import { opencodeV1EnvelopeBeforeSend } from "../src/agent/opencode-native.js";
import { ompIncrementalBeforeSend } from "../src/agent/omp-native.js";

const XDG_KEYS = ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"] as const;

function saveEnv(): Record<string, string | undefined> {
    const saved: Record<string, string | undefined> = {};
    for (const k of XDG_KEYS) saved[k] = process.env[k];
    return saved;
}
function restoreEnv(saved: Record<string, string | undefined>): void {
    for (const k of XDG_KEYS) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k]!;
    }
}
function armEgress(dir: string): void {
    for (const k of XDG_KEYS) process.env[k] = dir;
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
}

// The server's #9041 wire anchor in its strict rendered form (hex-escaped per
// AGENTS.md — in test source the angle brackets must not form live markup).
const anchorTag = (rid: number): string => `\x3cbili-anchor rid="${rid}"\x3e\x3c/bili-anchor\x3e`;

// responses-wire conversation items (the shape opencode 2.x sends on the
// /v1/responses door): message items carry typed content blocks.
const respMsg = (role: string, text: string): Record<string, unknown> => ({
    type: "message",
    role,
    content: [{ type: role === "assistant" ? "output_text" : "input_text", text }],
});
// google-wire conversation (Gemini native): role user/model, bare text parts.
const googleMsg = (role: string, text: string): Record<string, unknown> => ({
    role,
    parts: [{ text }],
});

function startFakeProxyV2(): Promise<{ origin: string; close: () => Promise<void> }> {
    const server = http.createServer((_req, res) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
    });
    server.listen(0, "127.0.0.1");
    return once(server, "listening").then(() => ({
        origin: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
        close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    }));
}

// Minimal V2 plugin ctx — the same seam shape tests/opencode-v2.test.ts
// drives; only the http.request registration is exercised here.
function makeFakeCtx() {
    let modelRequestCb: ((e: Record<string, unknown>) => void | Promise<void>) | undefined;
    const disposed: number[] = [];
    const ctx = {
        session: {
            hook: async (name: string, cb: (e: Record<string, unknown>) => void | Promise<void>) => {
                if (name === "http.request") modelRequestCb = cb;
                return { dispose: () => { disposed.push(1); } };
            },
            synthetic: async () => ({}),
        },
        tool: { transform: async (cb: (editor: { add: (t: unknown) => void }) => void) => { cb({ add: () => {} }); return { dispose: () => { disposed.push(2); } }; } },
        command: { transform: async (cb: (editor: { add: (c: unknown) => void }) => void) => { cb({ add: () => {} }); return { dispose: () => { disposed.push(3); } }; } },
        event: {
            subscribe: (opts?: { signal?: AbortSignal }) => {
                opts?.signal?.addEventListener("abort", () => {}, { once: true });
                return { [Symbol.asyncIterator]: (): AsyncIterator<{ type?: unknown; data?: Record<string, unknown> }> => ({ next: async () => ({ done: true as const, value: undefined }) }) };
            },
        },
        catalog: { model: { list: async () => ({ data: [{ providerID: "qwen", id: "m1", limit: { context: 262144 } }] }) } },
    };
    return {
        ctx,
        disposed,
        /** Fire the http.request seam with a REAL fetch Request (the shape
         *  opencode 2.x hands the hook) and return the event after the hook
         *  ran — replaceRequestPayload moves e.request to a new Request. */
        fireHttpRequest: async (opts: { sessionID?: unknown; url: string; body: unknown; agent?: string }) => {
            const request = new Request(opts.url, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify(opts.body),
            });
            const event: { sessionID?: unknown; agent?: unknown; request: unknown } = {
                sessionID: opts.sessionID,
                agent: opts.agent,
                request,
            };
            await modelRequestCb!(event as Record<string, unknown>);
            const after = event.request as Request;
            const text = await after.clone().text();
            return { payload: text.length === 0 ? undefined : JSON.parse(text) as Record<string, unknown>, headers: after.headers };
        },
    };
}

async function withV2Env<T>(fn: () => Promise<T>): Promise<T> {
    const saved = saveEnv();
    const savedPlugin = process.env.BILLION_CONTEXT_PLUGIN;
    const savedProxy = process.env.BILLION_CONTEXT_PROXY;
    delete process.env.BILLION_CONTEXT_PLUGIN;
    delete process.env.BILLION_CONTEXT_PROXY;
    try {
        return await fn();
    } finally {
        restoreEnv(saved);
        if (savedPlugin !== undefined) process.env.BILLION_CONTEXT_PLUGIN = savedPlugin;
        if (savedProxy !== undefined) process.env.BILLION_CONTEXT_PROXY = savedProxy;
    }
}

test("#9114 V2 responses wire: anchored conversation ships [anchor + delta], not the full input", async () => {
    const dir = mkdtempSync(join(tmpdir(), "incr9114-resp-"));
    const proxy = await startFakeProxyV2();
    await withV2Env(async () => {
        armEgress(dir);
        const fake = makeFakeCtx();
        const cleanup = await biliOpencodePlugin.setup(fake.ctx as never);
        try {
            const baseURL = `${proxy.origin}/bili/http://upstream.example/v1/responses`;
            // Round 1 (no anchor): fail closed — the FULL input ships.
            const r1 = await fake.fireHttpRequest({
                sessionID: "ses_9114_resp",
                url: baseURL,
                body: { model: "qwen4", stream: true, input: [respMsg("user", "hi")] },
            });
            assert.deepEqual(r1.payload!.input, [respMsg("user", "hi")], "round 1 ships the full input (no anchor → fail closed)");

            // Round 2: the conversation now carries the server's wire anchor
            // on the assistant reply. The hook must truncate to [anchor + delta].
            const input = [respMsg("user", "hi"), respMsg("assistant", `hello ${anchorTag(2)}`), respMsg("user", "follow-up")];
            const r2 = await fake.fireHttpRequest({
                sessionID: "ses_9114_resp",
                url: baseURL,
                body: { model: "qwen4", stream: true, input },
            });
            assert.deepEqual(r2.payload!.input, [respMsg("assistant", `hello ${anchorTag(2)}`), respMsg("user", "follow-up")],
                "round 2 ships [anchor + delta] — the pre-anchor prefix is dropped");
            assert.equal(r2.payload!.model, "qwen4", "scalars ride through untouched");
            assert.equal(r2.payload!.stream, true);
            assert.equal(r2.headers.get("x-bili-plugin-conversation"), "ses_9114_resp", "conversation header stamped");
        } finally {
            cleanup();
            await proxy.close();
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

test("#9114 V2 google wire: anchored conversation ships [anchor + delta] contents", async () => {
    const dir = mkdtempSync(join(tmpdir(), "incr9114-gog-"));
    const proxy = await startFakeProxyV2();
    await withV2Env(async () => {
        armEgress(dir);
        const fake = makeFakeCtx();
        const cleanup = await biliOpencodePlugin.setup(fake.ctx as never);
        try {
            // The route gate (native-intercept isModelApiUrl) only admits
            // model-API-shaped URLs — a real Gemini door carries the
            // models/<id>:generateContent suffix, not a bare /v1beta.
            const baseURL = `${proxy.origin}/bili/http://upstream.example/v1beta/models/gemini-2.5-pro:generateContent`;
            // Pin the fixture shape: a "simplified" bare /v1beta baseURL would
            // fail the route gate and silently skip the envelope path, making
            // this test pass for the wrong reason in permissive environments.
            assert.match(baseURL, /\/models\/[^/]+:generateContent$/);
            const contents = [googleMsg("user", "hi"), googleMsg("model", `hello ${anchorTag(2)}`), googleMsg("user", "follow-up")];
            // Gemini native bodies carry NO model field (the model rides the
            // URL) — the guard must not require one.
            const r = await fake.fireHttpRequest({
                sessionID: "ses_9114_gog",
                url: baseURL,
                body: { contents },
            });
            assert.deepEqual(r.payload!.contents, [googleMsg("model", `hello ${anchorTag(2)}`), googleMsg("user", "follow-up")],
                "anchored contents truncate to [anchor + delta]");
        } finally {
            cleanup();
            await proxy.close();
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

// ── opencode V1 (1.x server-hook beforeSend lane) — same wire-agnostic contract.
// The V1 lane reads its session id from the x-bili-plugin-conversation header
// (chat.headers stamps it for EVERY wire), so responses/google bodies now reach
// the envelope instead of full-resenting (the old model+messages guard). ──
test("#9114 V1 responses wire: anchored conversation ships [anchor + delta] input", async () => {
    const dir = mkdtempSync(join(tmpdir(), "incr9114-v1resp-"));
    await withV2Env(async () => {
        armEgress(dir);
        try {
            const sid = "ses_9114_v1_resp";
            const headers = { "x-bili-plugin-conversation": sid };
            // Round 1 (no anchor): fail closed — the FULL input ships, and the
            // turn is stamped with a turn id (the envelope lane owns it).
            const init1: RequestInit = {
                method: "POST",
                headers,
                body: JSON.stringify({ model: "qwen4", input: [respMsg("user", "hi")] }),
            };
            await opencodeV1EnvelopeBeforeSend("http://upstream.example/v1/responses", init1);
            assert.deepEqual(JSON.parse(init1.body as string).input, [respMsg("user", "hi")], "round 1 ships the full input");
            assert.ok(new Headers(init1.headers).get("x-bili-turn-id") !== null, "round 1 stamped a turn id");

            // Round 2: anchored — truncate to [anchor + delta].
            const input = [respMsg("user", "hi"), respMsg("assistant", `hello ${anchorTag(2)}`), respMsg("user", "follow-up")];
            const init2: RequestInit = {
                method: "POST",
                headers,
                body: JSON.stringify({ model: "qwen4", input }),
            };
            await opencodeV1EnvelopeBeforeSend("http://upstream.example/v1/responses", init2);
            assert.deepEqual(JSON.parse(init2.body as string).input,
                [respMsg("assistant", `hello ${anchorTag(2)}`), respMsg("user", "follow-up")],
                "round 2 ships [anchor + delta] — the pre-anchor prefix is dropped");
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

test("#9114 V1 google wire: model-less body with contents truncates to [anchor + delta]", async () => {
    const dir = mkdtempSync(join(tmpdir(), "incr9114-v1gog-"));
    await withV2Env(async () => {
        armEgress(dir);
        try {
            const sid = "ses_9114_v1_gog";
            const contents = [googleMsg("user", "hi"), googleMsg("model", `hello ${anchorTag(2)}`), googleMsg("user", "follow-up")];
            const init: RequestInit = {
                method: "POST",
                headers: { "x-bili-plugin-conversation": sid },
                body: JSON.stringify({ contents }),
            };
            await opencodeV1EnvelopeBeforeSend("http://upstream.example/v1beta/models/x:generateContent", init);
            assert.deepEqual(JSON.parse(init.body as string).contents,
                [googleMsg("model", `hello ${anchorTag(2)}`), googleMsg("user", "follow-up")],
                "anchored contents truncate to [anchor + delta] (no model field required)");
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

// ── omp (fetch-layer lane) — identity is the body prompt_cache_key (omp never
// emits header events). #9114 widened stampPromptCacheKey to input/contents
// bodies, so ompIncrementalBeforeSend's wire guard now lets them through. ──
test("#9114 omp responses wire: pck-bearing body truncates to [anchor + delta]", async () => {
    const dir = mkdtempSync(join(tmpdir(), "incr9114-ompresp-"));
    await withV2Env(async () => {
        armEgress(dir);
        try {
            const sid = "sess_9114_omp_resp";
            const body = (input: unknown[]): string => JSON.stringify({ model: "gpt-5", prompt_cache_key: sid, input });
            const init1: RequestInit = { method: "POST", headers: {}, body: body([respMsg("user", "hi")]) };
            await ompIncrementalBeforeSend("http://upstream.example/v1/responses", init1);
            assert.deepEqual(JSON.parse(init1.body as string).input, [respMsg("user", "hi")], "round 1 ships the full input");
            assert.equal(new Headers(init1.headers).get("x-bili-plugin-conversation"), sid, "conversation header stamped from pck");

            const init2: RequestInit = {
                method: "POST",
                headers: {},
                body: body([respMsg("user", "hi"), respMsg("assistant", `hello ${anchorTag(2)}`), respMsg("user", "follow-up")]),
            };
            await ompIncrementalBeforeSend("http://upstream.example/v1/responses", init2);
            assert.deepEqual(JSON.parse(init2.body as string).input,
                [respMsg("assistant", `hello ${anchorTag(2)}`), respMsg("user", "follow-up")],
                "round 2 ships [anchor + delta]");
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

test("#9114 omp google wire: pck-bearing contents truncate to [anchor + delta]", async () => {
    const dir = mkdtempSync(join(tmpdir(), "incr9114-ompGog-"));
    await withV2Env(async () => {
        armEgress(dir);
        try {
            const sid = "sess_9114_omp_gog";
            const contents = [googleMsg("user", "hi"), googleMsg("model", `hello ${anchorTag(2)}`), googleMsg("user", "follow-up")];
            const init: RequestInit = {
                method: "POST",
                headers: {},
                body: JSON.stringify({ contents, prompt_cache_key: sid }),
            };
            await ompIncrementalBeforeSend("http://upstream.example/v1beta/models/x:generateContent", init);
            assert.deepEqual(JSON.parse(init.body as string).contents,
                [googleMsg("model", `hello ${anchorTag(2)}`), googleMsg("user", "follow-up")],
                "anchored contents truncate to [anchor + delta]");
            assert.equal(new Headers(init.headers).get("x-bili-plugin"), "omp");
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

test("#9114 omp: no prompt_cache_key — body untouched (no identity, no truncation)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "incr9114-omppck0-"));
    await withV2Env(async () => {
        armEgress(dir);
        try {
            const init: RequestInit = { method: "POST", headers: {}, body: JSON.stringify({ model: "gpt-5", input: [respMsg("user", "hi")] }) };
            await ompIncrementalBeforeSend("http://upstream.example/v1/responses", init);
            assert.deepEqual(JSON.parse(init.body as string).input, [respMsg("user", "hi")], "body byte-identical without pck");
            assert.equal(new Headers(init.headers).get("x-bili-turn-id"), null, "no turn stamped");
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});
