// #8187 follow-up (owner 2026-12-05): the x_bili_env lane on opencode V2 —
// with both gates armed the http.request hook swaps the vendor body (ANY
// detectable wire — the V2 twin covers every wire, where the V1 lane is
// anthropic-only) for the minimal envelope over the SAME core-aligned host id
// list the x-bili-msg-ids stamp uses; the http.response seam feeds acks so
// the next turn appends from the anchor instead of re-creating. Any doubt
// (gate off, ids unproven, incremental turn) keeps the full vendor body.
//
// The fake ctx captures http.request + http.response only (every other ctx
// seam is `?.`-guarded in the setup); the event carries a REAL fetch Request
// because the envelope seam probes for req.clone (a host-shaped plain object
// degrades by design).
import assert from "node:assert/strict";
import { describe, it, before, after } from "node:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { createOpencodeV2Setup } from "../src/agent/opencode-v2.js";
import { INCREMENTAL_TURN_MARKER_HEADER } from "../src/agent/incremental-client.js";

const SID = "ses_v2env_test";
// Launcher-mode hook bails unless the URL reveals a bili proxy (the /bili/<upstream>
// zero-config prefix) — same shape the real launcher rewrites provider URLs to.
const UP_URL = "http://127.0.0.1:8199/bili/https://up.example/v1/messages";
const UP_URL_RESP = "http://127.0.0.1:8199/bili/https://up.example/v1/responses";

type HookCb = (e: unknown) => unknown;

function makeCtx() {
    let requestCb: HookCb | undefined;
    let responseCb: HookCb | undefined;
    let contextCb: HookCb | undefined;
    const ctx = {
        session: {
            hook: async (name: string, cb: HookCb) => {
                if (name === "http.request") requestCb = cb;
                else if (name === "http.response") responseCb = cb;
                else if (name === "context") contextCb = cb;
                return { dispose: () => {} };
            },
        },
    };
    const fire = async (e: Record<string, unknown>): Promise<void> => {
        if (requestCb === undefined) throw new Error("http.request hook not registered");
        await requestCb(e);
    };
    const respond = async (e: Record<string, unknown>): Promise<void> => {
        if (responseCb === undefined) throw new Error("http.response hook not registered");
        await responseCb(e);
    };
    // The context hook is where REAL opencode V2 builds carry the host ids
    // (the http.request seam sees only the wire body — event.messages is
    // undefined on real builds). Fire it to harvest ids the way a live turn does.
    const fireContext = async (e: Record<string, unknown>): Promise<void> => {
        if (contextCb === undefined) throw new Error("context hook not registered");
        await contextCb(e);
    };
    return { ctx, fire, respond, fireContext };
}

const XDG_KEYS: readonly string[] = ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"];
let envGateXdg = "";

const withEnv = async (vars: Record<string, string | undefined>, fn: () => Promise<void>): Promise<void> => {
    const saved: Record<string, string | undefined> = {};
    for (const k of [...XDG_KEYS, "BILI_ROLLOUT_EGRESS_PLANE", "BILI_ROLLOUT_PLUGIN_ENVELOPE", "BILLION_CONTEXT_PLUGIN"]) saved[k] = process.env[k];
    for (const k of XDG_KEYS) process.env[k] = envGateXdg;
    process.env.BILLION_CONTEXT_PLUGIN = "1";
    for (const [k, v] of Object.entries(vars)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
    }
    try {
        await fn();
    } finally {
        for (const [k, v] of Object.entries(saved)) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
    }
};

const GATE_ON = { BILI_ROLLOUT_EGRESS_PLANE: "1", BILI_ROLLOUT_PLUGIN_ENVELOPE: "1" };
// #8452: a DEFAULT install now resolves both gates ON (egress plane defaults
// on, pluginEnvelope is {percent:100}), so "gates off" can no longer be
// expressed by leaving the rollout env unset — that would arm the envelope.
// Force both gates explicitly off so this lane still proves the pre-envelope
// safety property: with the bili gates disarmed, the vendor body goes out
// byte-identical (no x_bili_env, messages array intact).
const GATE_OFF = { BILI_ROLLOUT_EGRESS_PLANE: "0", BILI_ROLLOUT_PLUGIN_ENVELOPE: "0" };

function req(url: string, body: unknown, headers: Record<string, string> = {}): Request {
    return new Request(url, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
    });
}

const readSwapped = async (e: { request?: unknown }): Promise<Record<string, unknown>> => {
    const r = e.request as Request | undefined;
    if (r === undefined || typeof r.text !== "function") throw new Error("event no longer carries a Request");
    return JSON.parse(await r.text()) as Record<string, unknown>;
};

describe("createOpencodeV2Setup (x_bili_env lane, #8187 follow-up)", () => {
    before(async () => {
        envGateXdg = await fs.mkdtemp(path.join(os.tmpdir(), "bili-oc2-envgate-"));
    });
    after(async () => {
        await fs.rm(envGateXdg, { recursive: true, force: true });
    });

    it("both gates armed: anthropic-wire turn swaps to the minimal envelope body, stamped headers ride along", async () => {
        await withEnv(GATE_ON, async () => {
            const h = makeCtx();
            await createOpencodeV2Setup({})(h.ctx as never);
            // Real-build shape: the context hook fires first with the full
            // {id,role,content}[] list and harvests the host ids (the http.request
            // seam carries NO ids — event.messages is undefined on real builds,
            // owner ruling 2026-12-09). Fire it so the envelope stamps from the harvest.
            await h.fireContext({
                sessionID: SID,
                messages: [
                    { id: "msg_v2a00000000001", role: "user", content: [{ type: "text", text: "hello" }] },
                    { id: "msg_v2a00000000002", role: "assistant", content: [{ type: "text", text: "hi there" }] },
                ],
            });
            const e = {
                sessionID: SID,
                request: req(UP_URL, {
                    model: "claude-x",
                    max_tokens: 100,
                    system: "you are t",
                    messages: [{ role: "user", content: "hello" }, { role: "assistant", content: "hi there" }],
                }),
            };
            await h.fire(e);
            const body = await readSwapped(e);
            assert.equal(body.model, "claude-x");
            assert.equal(body.max_tokens, 100);
            assert.equal(body.x_bili_system, "you are t");
            assert.ok(!("messages" in body), "vendor conversation stripped");
            assert.ok(!("system" in body), "vendor system carrier stripped");
            const env = body.x_bili_env as { v: number; cmd: string; entries: Array<{ id: string; msg: unknown }> };
            assert.equal(env.v, 1);
            assert.equal(env.cmd, "create");
            assert.deepEqual(env.entries, [
                { id: "msg_v2a00000000001", msg: { role: "user", content: "hello" } },
                { id: "msg_v2a00000000002", msg: { role: "assistant", content: "hi there" } },
            ]);
            // The stamped lane header survives the payload replacement. The
            // legacy x-bili-msg-ids header is NOT stamped on the envelope lane —
            // the request seam carries no ids (e.messages undefined on real
            // builds, owner ruling 2026-12-09) and §14 makes the envelope the
            // only id channel, so the header is legitimately absent here.
            const swapped = e.request as Request;
            assert.equal(swapped.headers.get("x-bili-plugin-conversation"), SID);
        });
    });

    it("both gates armed: responses-wire turn swaps too (every wire covered per mode)", async () => {
        await withEnv(GATE_ON, async () => {
            const h = makeCtx();
            await createOpencodeV2Setup({})(h.ctx as never);
            // Real-build shape: harvest the host ids via the context hook first.
            await h.fireContext({
                sessionID: `${SID}_resp`,
                messages: [
                    { id: "msg_v2b00000000001", role: "user", content: [{ type: "text", text: "hello" }] },
                    { id: "msg_v2b00000000002", role: "assistant", content: [{ type: "text", text: "hi there" }] },
                ],
            });
            const e = {
                sessionID: `${SID}_resp`,
                request: req(UP_URL_RESP, {
                    model: "gpt-x",
                    input: [
                        { type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] },
                        { type: "message", role: "assistant", content: [{ type: "output_text", text: "hi there" }] },
                    ],
                }),
            };
            await h.fire(e);
            const body = await readSwapped(e);
            assert.equal(body.model, "gpt-x");
            assert.ok(!("input" in body), "vendor conversation stripped");
            const env = body.x_bili_env as { v: number; cmd: string; entries: Array<{ id: string; msg: unknown }> };
            assert.equal(env.v, 1);
            assert.equal(env.cmd, "create");
            assert.deepEqual(env.entries, [
                { id: "msg_v2b00000000001", msg: { type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] } },
                { id: "msg_v2b00000000002", msg: { type: "message", role: "assistant", content: [{ type: "output_text", text: "hi there" }] } },
            ]);
        });
    });

    it("ack on the http.response seam makes the next turn append from the anchor", async () => {
        await withEnv(GATE_ON, async () => {
            const h = makeCtx();
            await createOpencodeV2Setup({})(h.ctx as never);
            // turn 1: create — harvest the two host ids via the context hook first.
            await h.fireContext({
                sessionID: `${SID}_ack`,
                messages: [
                    { id: "msg_v2c00000000001", role: "user", content: [{ type: "text", text: "hello" }] },
                    { id: "msg_v2c00000000002", role: "assistant", content: [{ type: "text", text: "hi there" }] },
                ],
            });
            const e1 = {
                sessionID: `${SID}_ack`,
                request: req(UP_URL, {
                    model: "claude-x",
                    messages: [{ role: "user", content: "hello" }, { role: "assistant", content: "hi there" }],
                }),
            };
            await h.fire(e1);
            const body1 = await readSwapped(e1);
            assert.equal((body1.x_bili_env as { cmd: string }).cmd, "create");
            // the server acks on the envelope turn; the host delivers it via http.response
            await h.respond({
                request: e1.request,
                response: new Response(null, { status: 200, headers: { "x-bili-ack": "1,2" } }),
            });
            // turn 2: one more message — the anchor is the last-acked entry.
            // Harvest the full 3-id list (the context hook re-fires each turn).
            await h.fireContext({
                sessionID: `${SID}_ack`,
                messages: [
                    { id: "msg_v2c00000000001", role: "user", content: [{ type: "text", text: "hello" }] },
                    { id: "msg_v2c00000000002", role: "assistant", content: [{ type: "text", text: "hi there" }] },
                    { id: "msg_v2c00000000003", role: "user", content: [{ type: "text", text: "next" }] },
                ],
            });
            const e2 = {
                sessionID: `${SID}_ack`,
                request: req(UP_URL, {
                    model: "claude-x",
                    messages: [
                        { role: "user", content: "hello" },
                        { role: "assistant", content: "hi there" },
                        { role: "user", content: "next" },
                    ],
                }),
            };
            await h.fire(e2);
            const body2 = await readSwapped(e2);
            const env2 = body2.x_bili_env as { cmd: string; anchorId?: string; entries: Array<{ id: string; msg: unknown }> };
            assert.equal(env2.cmd, "append");
            assert.equal(env2.anchorId, "msg_v2c00000000002");
            assert.deepEqual(env2.entries, [{ id: "msg_v2c00000000003", msg: { role: "user", content: "next" } }]);
        });
    });

    it("a concurrent side (title) 404 does not consume the main turn's ack — the next turn still appends", async () => {
        await withEnv(GATE_ON, async () => {
            const h = makeCtx();
            await createOpencodeV2Setup({})(h.ctx as never);
            const sid = `${SID}_side404`;
            // turn 1: create — harvest the two host ids via the context hook.
            await h.fireContext({
                sessionID: sid,
                messages: [
                    { id: "msg_v2s00000000001", role: "user", content: [{ type: "text", text: "hello" }] },
                    { id: "msg_v2s00000000002", role: "assistant", content: [{ type: "text", text: "hi there" }] },
                ],
            });
            const e1 = {
                sessionID: sid,
                request: req(UP_URL, {
                    model: "claude-x",
                    messages: [{ role: "user", content: "hello" }, { role: "assistant", content: "hi there" }],
                }),
            };
            await h.fire(e1);
            const body1 = await readSwapped(e1);
            assert.equal((body1.x_bili_env as { cmd: string }).cmd, "create");
            // opencode's session-title dispatch is a SIDE request on the SAME
            // conversation id (agent "title"). stampHeaders stamps
            // x-bili-plugin-agent=title; maybeAttachEnvelope skips it (no envelope).
            const eTitle = {
                sessionID: sid,
                agent: "title",
                request: req(UP_URL, { model: "title-model", messages: [{ role: "user", content: "title this" }] }),
            };
            await h.fire(eTitle);
            const titleReq = eTitle.request as Request;
            assert.equal(titleReq.headers.get("x-bili-plugin-agent"), "title");
            // The title model is usually absent, so the side dispatch 404s — and
            // it lands BEFORE the main turn's 200. Without the response-side
            // side-skip this 404 hit noteResponse's non-200 branch and deleted the
            // MAIN request's in-flight `sent` (same sid key), so the main's real
            // ack below landed on an empty `sent` and was dropped: the boundary
            // never formed and the next turn shaped a `create` the fence rejects
            // (envelope_create_not_first), bricking every later turn.
            await h.respond({ request: titleReq, response: new Response(null, { status: 404 }) });
            // the server acks the MAIN envelope turn; the host delivers it via http.response.
            await h.respond({
                request: e1.request,
                response: new Response(null, { status: 200, headers: { "x-bili-ack": "1,2" } }),
            });
            // turn 2: one more message. The ack survived the side 404, so the anchor
            // is the last-acked entry and this is an append — not a fenced create.
            await h.fireContext({
                sessionID: sid,
                messages: [
                    { id: "msg_v2s00000000001", role: "user", content: [{ type: "text", text: "hello" }] },
                    { id: "msg_v2s00000000002", role: "assistant", content: [{ type: "text", text: "hi there" }] },
                    { id: "msg_v2s00000000003", role: "user", content: [{ type: "text", text: "next" }] },
                ],
            });
            const e2 = {
                sessionID: sid,
                request: req(UP_URL, {
                    model: "claude-x",
                    messages: [
                        { role: "user", content: "hello" },
                        { role: "assistant", content: "hi there" },
                        { role: "user", content: "next" },
                    ],
                }),
            };
            await h.fire(e2);
            const body2 = await readSwapped(e2);
            const env2 = body2.x_bili_env as { cmd: string; anchorId?: string };
            assert.equal(env2.cmd, "append");
            assert.equal(env2.anchorId, "msg_v2s00000000002");
        });
    });

    it("a hard 400 on an append turn keeps the anchor — the next turn appends (self-heal removed)", async () => {
        await withEnv(GATE_ON, async () => {
            const h = makeCtx();
            await createOpencodeV2Setup({})(h.ctx as never);
            const reSid = `${SID}_reanchor`;
            // Real-build shape: harvest the host ids via the context hook before
            // each turn (the http.request seam carries NO ids — event.messages is
            // undefined on real builds). Each turn re-fires the context hook with
            // the full {id,role,content}[] list.
            const ctxMsgs = (n: number) =>
                [
                    { id: "msg_v2r00000000001", role: "user", text: "hello" },
                    { id: "msg_v2r00000000002", role: "assistant", text: "hi there" },
                    { id: "msg_v2r00000000003", role: "user", text: "next" },
                    { id: "msg_v2r00000000004", role: "assistant", text: "ok" },
                ]
                    .slice(0, n)
                    .map((m) => ({ id: m.id, role: m.role, content: [{ type: "text", text: m.text }] }));
            // turn 1: create — the server acks the tail (anchor = last entry).
            await h.fireContext({ sessionID: reSid, messages: ctxMsgs(2) });
            const e1 = {
                sessionID: reSid,
                request: req(UP_URL, {
                    model: "claude-x",
                    messages: [{ role: "user", content: "hello" }, { role: "assistant", content: "hi there" }],
                }),
            };
            await h.fire(e1);
            await h.respond({
                request: e1.request,
                response: new Response(null, { status: 200, headers: { "x-bili-ack": "1,2" } }),
            });
            // turn 2: append from the anchor — the server rejects it with a hard
            // 400 + env fault (no x-bili-ack header on a failure response).
            await h.fireContext({ sessionID: reSid, messages: ctxMsgs(3) });
            const e2 = {
                sessionID: reSid,
                request: req(UP_URL, {
                    model: "claude-x",
                    messages: [
                        { role: "user", content: "hello" },
                        { role: "assistant", content: "hi there" },
                        { role: "user", content: "next" },
                    ],
                }),
            };
            await h.fire(e2);
            const body2 = await readSwapped(e2);
            assert.equal((body2.x_bili_env as { cmd: string }).cmd, "append", "turn 2 appends from the acked anchor");
            await h.respond({
                request: e2.request,
                response: new Response(null, { status: 400, headers: { "x-bili-env-fault": "envelope_reanchor" } }),
            });
            // turn 3: the self-heal is REMOVED — the hard 400 KEEPS the anchor,
            // so the next turn APPENDS from the retained anchor instead of
            // silently re-creating the whole branch. (The dead-anchor loop this
            // used to guard against is now the server's to hard-assert; the
            // client no longer papers over a fault with a quiet create-resend.)
            await h.fireContext({ sessionID: reSid, messages: ctxMsgs(4) });
            const e3 = {
                sessionID: reSid,
                request: req(UP_URL, {
                    model: "claude-x",
                    messages: [
                        { role: "user", content: "hello" },
                        { role: "assistant", content: "hi there" },
                        { role: "user", content: "next" },
                        { role: "assistant", content: "ok" },
                    ],
                }),
            };
            await h.fire(e3);
            const body3 = await readSwapped(e3);
            const env3 = body3.x_bili_env as { cmd: string; anchorId?: string };
            assert.equal(env3.cmd, "append", "the hard 400 kept the anchor — the next turn appends, no silent create-resend");
            assert.equal(env3.anchorId, "msg_v2r00000000002");
        });
    });

    it("gates off (explicit): the vendor body goes out untouched", async () => {
        await withEnv(GATE_OFF, async () => {
            const h = makeCtx();
            await createOpencodeV2Setup({})(h.ctx as never);
            const e = {
                sessionID: `${SID}_off`,
                messages: [{ id: "msg_v2d00000000001", role: "user" }],
                request: req(UP_URL, { model: "claude-x", messages: [{ role: "user", content: "hello" }] }),
            };
            await h.fire(e);
            const body = await readSwapped(e);
            assert.ok(Array.isArray(body.messages), "vendor body untouched");
            assert.ok(!("x_bili_env" in body));
        });
    });

    it("both gates armed, ids unproven (a missing id poisons the turn): body stays full", async () => {
        await withEnv(GATE_ON, async () => {
            const h = makeCtx();
            await createOpencodeV2Setup({})(h.ctx as never);
            const e = {
                sessionID: `${SID}_badids`,
                messages: [{ id: "msg_v2e00000000001", role: "user" }, { role: "assistant" }],
                request: req(UP_URL, { model: "claude-x", messages: [{ role: "user", content: "hello" }, { role: "assistant", content: "hi" }] }),
            };
            await h.fire(e);
            const body = await readSwapped(e);
            assert.ok(Array.isArray(body.messages), "vendor body untouched");
            assert.ok(!("x_bili_env" in body));
        });
    });

    // REAL-BUILD SHAPE (the #5825 correction): on opencode >=2.0 the
    // http.request seam carries NO ids (event.messages is undefined) — the host
    // ids live on the `context` hook, which fires right before request assembly.
    // This test fires the context hook (harvest) then http.request with NO
    // e.messages, and asserts the envelope is STILL stamped from the harvest —
    // i.e. opencode rides x_bili_env exactly like pi, proving alignment with the
    // pi envelope path rather than the dead e.messages fallback.
    it("real-build shape: no e.messages on http.request — ids harvested from the context hook stamp the envelope (pi-aligned)", async () => {
        await withEnv(GATE_ON, async () => {
            const h = makeCtx();
            await createOpencodeV2Setup({})(h.ctx as never);
            const sid = `${SID}_harvest`;
            // 1. the context hook fires first with the full {id,role,content}[] list
            //    (V2 context content is an array of AI-SDK parts, not a string —
            //     hook-message.ts types it ReadonlyArray<object>)
            await h.fireContext({
                sessionID: sid,
                messages: [
                    { id: "msg_v2h00000000001", role: "user", content: [{ type: "text", text: "hello" }] },
                    { id: "msg_v2h00000000002", role: "assistant", content: [{ type: "text", text: "hi there" }] },
                ],
            });
            // 2. http.request fires with NO e.messages (real-build shape) — the
            //    envelope must be stamped from the harvest, not the dead fallback.
            const e = {
                sessionID: sid,
                request: req(UP_URL, {
                    model: "claude-x",
                    messages: [{ role: "user", content: "hello" }, { role: "assistant", content: "hi there" }],
                }),
            };
            await h.fire(e);
            const body = await readSwapped(e);
            const env = body.x_bili_env as { v: number; cmd: string; entries: Array<{ id: string; msg: unknown }> } | undefined;
            assert.ok(env !== undefined, "envelope stamped from the context-hook harvest (no e.messages on the request event)");
            assert.equal(env.cmd, "create");
            assert.deepEqual(env.entries.map((x) => x.id), ["msg_v2h00000000001", "msg_v2h00000000002"]);
        });
    });

    it("both gates armed, incremental lane owns the turn (marker header): never re-stamped", async () => {
        await withEnv(GATE_ON, async () => {
            const h = makeCtx();
            await createOpencodeV2Setup({})(h.ctx as never);
            const e = {
                sessionID: `${SID}_inc`,
                messages: [{ id: "msg_v2f00000000001", role: "user" }],
                request: req(UP_URL, { model: "claude-x", messages: [{ role: "user", content: "hello" }] }, { [INCREMENTAL_TURN_MARKER_HEADER]: "1" }),
            };
            await h.fire(e);
            const body = await readSwapped(e);
            assert.ok(Array.isArray(body.messages), "vendor body untouched");
            assert.ok(!("x_bili_env" in body));
        });
    });
});

// ───────────────────────────────────────────────────────────────────────────
// #19 scenario coverage (owner review 2026-12-12): the REAL-build shape on
// EVERY detectable wire. Real opencode V2 http.request carries NO ids
// (event.messages undefined) — the host ids live on the `context` hook. These
// cases fire the context hook (harvest) then http.request with NO e.messages,
// proving the harvested msgids lower onto each wire's conversation carrier and
// stamp the x_bili_env envelope: anthropic (`messages` + top-level `system`),
// openai (`messages`, default detection), google (`contents` +
// `systemInstruction` — the #19 fix), responses (`input` + `instructions`,
// token-proven). The per-wire id lowering lives in alignedMsgIdsForWireAuto;
// these wire it exactly like a live turn, which is the "构造场景 case" the
// owner asked for on top of the per-wire unit lowering tests.
// ───────────────────────────────────────────────────────────────────────────
describe("scenario: real-build harvest stamps x_bili_env on all 4 wires (#19)", () => {
    // Host conversation as the V2 `context` hook delivers it: AI-SDK parts, no
    // system entry (system rides a dedicated carrier on every wire).
    const harvest = (ids: readonly string[]) =>
        ids.map((id, i) => ({
            id,
            role: i % 2 === 0 ? "user" : "assistant",
            content: [{ type: "text", text: i % 2 === 0 ? "hello" : "hi there" }],
        }));
    const envIds = (body: Record<string, unknown>): string[] | undefined => {
        const env = body.x_bili_env as { entries?: Array<{ id: string }> } | undefined;
        return env?.entries?.map((x) => x.id);
    };

    it("anthropic: top-level system carrier, conversation in messages", async () => {
        await withEnv(GATE_ON, async () => {
            const h = makeCtx();
            await createOpencodeV2Setup({})(h.ctx as never);
            const sid = `${SID}_sc_ant`;
            await h.fireContext({ sessionID: sid, messages: harvest(["msg_sca00000000001", "msg_sca00000000002"]) });
            const e = {
                sessionID: sid,
                request: req(UP_URL, {
                    model: "claude-x",
                    max_tokens: 1024,
                    system: "you are terse",
                    messages: [
                        { role: "user", content: [{ type: "text", text: "hello" }] },
                        { role: "assistant", content: [{ type: "text", text: "hi there" }] },
                    ],
                }),
            };
            await h.fire(e);
            const body = await readSwapped(e);
            assert.ok(body.x_bili_env !== undefined, "anthropic envelope stamped from harvest");
            assert.equal(body.x_bili_system, "you are terse", "system rides the top-level carrier");
            assert.equal("messages" in body, false, "vendor conversation stripped");
            assert.deepEqual(envIds(body), ["msg_sca00000000001", "msg_sca00000000002"]);
        });
    });

    it("openai: messages wire (default detection), no system carrier", async () => {
        await withEnv(GATE_ON, async () => {
            const h = makeCtx();
            await createOpencodeV2Setup({})(h.ctx as never);
            const sid = `${SID}_sc_oai`;
            await h.fireContext({ sessionID: sid, messages: harvest(["msg_sco00000000001", "msg_sco00000000002"]) });
            const e = {
                sessionID: sid,
                request: req(UP_URL, {
                    model: "gpt-x",
                    messages: [
                        { role: "user", content: "hello" },
                        { role: "assistant", content: "hi there" },
                    ],
                }),
            };
            await h.fire(e);
            const body = await readSwapped(e);
            assert.ok(body.x_bili_env !== undefined, "openai envelope stamped from harvest");
            assert.equal("messages" in body, false, "vendor conversation stripped");
            assert.deepEqual(envIds(body), ["msg_sco00000000001", "msg_sco00000000002"]);
        });
    });

    it("google: contents + systemInstruction carrier (the #19 fix)", async () => {
        await withEnv(GATE_ON, async () => {
            const h = makeCtx();
            await createOpencodeV2Setup({})(h.ctx as never);
            const sid = `${SID}_sc_gg`;
            await h.fireContext({ sessionID: sid, messages: harvest(["msg_scg00000000001", "msg_scg00000000002"]) });
            const e = {
                sessionID: sid,
                request: req(UP_URL, {
                    model: "gemini-x",
                    contents: [
                        { role: "user", parts: [{ text: "hello" }] },
                        { role: "model", parts: [{ text: "hi there" }] },
                    ],
                    systemInstruction: { parts: [{ text: "be brief" }] },
                }),
            };
            await h.fire(e);
            const body = await readSwapped(e);
            assert.ok(body.x_bili_env !== undefined, "google envelope stamped from harvest (the #19 fix)");
            assert.equal(body.x_bili_system, "be brief", "system rides systemInstruction");
            assert.equal("contents" in body, false, "vendor conversation stripped");
            assert.deepEqual(envIds(body), ["msg_scg00000000001", "msg_scg00000000002"]);
        });
    });

    it("responses: input + instructions carrier (token-proven)", async () => {
        await withEnv(GATE_ON, async () => {
            const h = makeCtx();
            await createOpencodeV2Setup({})(h.ctx as never);
            const sid = `${SID}_sc_rsq`;
            await h.fireContext({ sessionID: sid, messages: harvest(["msg_scr00000000001", "msg_scr00000000002"]) });
            const e = {
                sessionID: sid,
                request: req(UP_URL_RESP, {
                    model: "gpt-r",
                    instructions: "stay focused",
                    input: [
                        { type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] },
                        { type: "message", role: "assistant", content: [{ type: "output_text", text: "hi there" }] },
                    ],
                }),
            };
            await h.fire(e);
            const body = await readSwapped(e);
            assert.ok(body.x_bili_env !== undefined, "responses envelope stamped from harvest");
            assert.equal(body.x_bili_system, "stay focused", "system rides instructions");
            assert.equal("input" in body, false, "vendor conversation stripped");
            assert.deepEqual(envIds(body), ["msg_scr00000000001", "msg_scr00000000002"]);
        });
    });
});
