// #6525/#6539 (发) opencode V1 full-resend envelope — the fetch-time glue in
// opencode-native.ts that positionally proves the transform-harvested host ids
// against the ACTUAL wire and stamps the x-bili-msg-ids header (the server's
// header channel, handle.ts) + feeds the shared watermark slot. The core
// alignment proof (alignedMsgIdsForWire) is covered by opencode-msgids.test.ts;
// these tests cover the glue: wire gating, sid lookup, degrade classes, and
// the never-overwrite / never-restamp-diverted guards.
import assert from "node:assert/strict";
import { describe, it, beforeEach, before, after } from "node:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { opencodeV1EnvelopeBeforeSend } from "../src/agent/opencode-native.js";
import { harvestOpencodeMsgIds, __resetOpencodeMsgIdsForTests } from "../src/agent/opencode-msgids.js";
import { INCREMENTAL_TURN_MARKER_HEADER } from "../src/agent/incremental-client.js";

const SID = "ses_v1_test";

function hostMsg(id: string, role: "user" | "assistant", texts: string[]): unknown {
    return { info: { id, role, sessionID: SID }, parts: texts.map((text) => ({ type: "text", text })) };
}
function wireMsg(role: "user" | "assistant", content: unknown): unknown {
    return { role, content };
}
function initFor(body: unknown, headers: Record<string, string> = {}): RequestInit {
    return { method: "POST", headers, body: JSON.stringify(body) };
}

describe("opencodeV1EnvelopeBeforeSend (opencode V1 full-resend envelope, #6525/#6539)", () => {
    // The legacy x-bili-msg-ids header lane is the FALLBACK for a turn the
    // envelope (x_bili_env) does NOT take over. Both rollout gates default ON
    // now — pluginEnvelope is percent:100 (src/rollout.ts) and the egress plane
    // is default-on (#8452) — so a proven turn swaps to the envelope and this
    // suite's header expectations would all read null. Pin BOTH gates off for
    // this suite to exercise the header lane in isolation, the same shape the
    // x_bili_env suite pins for its PLUGIN_ENVELOPE:0 degrade case. The XDG
    // tier is emptied so env > file > default resolves to the pin (issue7884
    // pattern). These tests are the V1 header-lane contract; the envelope lane
    // has its own suite below.
    const HEADER_LANE_KEYS = ["BILI_ROLLOUT_EGRESS_PLANE", "BILI_ROLLOUT_PLUGIN_ENVELOPE"];
    const HEADER_LANE_XDG = ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"];
    let headerLaneXdg = "";
    let headerLaneSaved: Record<string, string | undefined> = {};
    before(async () => {
        headerLaneXdg = await fs.mkdtemp(path.join(os.tmpdir(), "bili-oc1-headerlane-"));
        for (const k of [...HEADER_LANE_XDG, ...HEADER_LANE_KEYS]) headerLaneSaved[k] = process.env[k];
        for (const k of HEADER_LANE_XDG) process.env[k] = headerLaneXdg;
        for (const k of HEADER_LANE_KEYS) process.env[k] = "0";
    });
    after(async () => {
        for (const [k, v] of Object.entries(headerLaneSaved)) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
        await fs.rm(headerLaneXdg, { recursive: true, force: true });
    });
    beforeEach(() => {
        __resetOpencodeMsgIdsForTests();
    });

    it("stamps x-bili-msg-ids for a pure-text aligned turn", async () => {
        harvestOpencodeMsgIds(SID, [hostMsg("msg_a000000000001", "user", ["hello"]), hostMsg("msg_a000000000002", "assistant", ["hi there"])]);
        const init = initFor(
            { model: "claude-x", messages: [wireMsg("user", "hello"), wireMsg("assistant", "hi there")] },
            { "x-bili-plugin-conversation": SID },
        );
        await opencodeV1EnvelopeBeforeSend("https://up/v1/messages", init);
        assert.equal(new Headers(init.headers).get("x-bili-msg-ids"), "msg_a000000000001,msg_a000000000002");
    });

    it("accepts block-array content that lowers to the same text sequence", async () => {
        harvestOpencodeMsgIds(SID, [hostMsg("msg_b000000000001", "user", ["line1", "line2"])]);
        const init = initFor(
            { model: "claude-x", messages: [wireMsg("user", [{ type: "text", text: "line1" }, { type: "text", text: "line2" }])] },
            { "x-bili-plugin-conversation": SID },
        );
        await opencodeV1EnvelopeBeforeSend("https://up/v1/messages", init);
        assert.equal(new Headers(init.headers).get("x-bili-msg-ids"), "msg_b000000000001");
    });

    it("degrades (no header) when a harvested message carries a non-text part", async () => {
        // tool part → shape:null → poisons alignment for the whole turn.
        harvestOpencodeMsgIds(SID, [
            hostMsg("msg_c000000000001", "user", ["call the tool"]),
            { info: { id: "msg_c000000000002", role: "assistant", sessionID: SID }, parts: [{ type: "text", text: "" }, { type: "tool", tool: "bash" }] },
        ]);
        const init = initFor(
            { model: "claude-x", messages: [wireMsg("user", "call the tool"), wireMsg("assistant", "done")] },
            { "x-bili-plugin-conversation": SID },
        );
        await opencodeV1EnvelopeBeforeSend("https://up/v1/messages", init);
        assert.equal(new Headers(init.headers).get("x-bili-msg-ids"), null);
    });

    it("degrades when the wire count diverges from the harvest (race / drift)", async () => {
        harvestOpencodeMsgIds(SID, [hostMsg("msg_d000000000001", "user", ["one"])]);
        const init = initFor(
            { model: "claude-x", messages: [wireMsg("user", "one"), wireMsg("assistant", "two")] }, // 2 wire, 1 harvested
            { "x-bili-plugin-conversation": SID },
        );
        await opencodeV1EnvelopeBeforeSend("https://up/v1/messages", init);
        assert.equal(new Headers(init.headers).get("x-bili-msg-ids"), null);
    });

    it("degrades when no harvest exists for the conversation", async () => {
        const init = initFor(
            { model: "claude-x", messages: [wireMsg("user", "hello")] },
            { "x-bili-plugin-conversation": "ses_never_harvested" },
        );
        await opencodeV1EnvelopeBeforeSend("https://up/v1/messages", init);
        assert.equal(new Headers(init.headers).get("x-bili-msg-ids"), null);
    });

    it("degrades when the conversation header is absent", async () => {
        harvestOpencodeMsgIds(SID, [hostMsg("msg_e000000000001", "user", ["hello"])]);
        const init = initFor({ model: "claude-x", messages: [wireMsg("user", "hello")] }); // no conversation header
        await opencodeV1EnvelopeBeforeSend("https://up/v1/messages", init);
        assert.equal(new Headers(init.headers).get("x-bili-msg-ids"), null);
    });

    it("never restamps an incremental-lane (diverted) turn", async () => {
        harvestOpencodeMsgIds(SID, [hostMsg("msg_f000000000001", "user", ["hello"])]);
        const init = initFor(
            { model: "claude-x", messages: [wireMsg("user", "hello")] },
            { "x-bili-plugin-conversation": SID, [INCREMENTAL_TURN_MARKER_HEADER]: "turn-1" },
        );
        await opencodeV1EnvelopeBeforeSend("https://up/v1/messages", init);
        assert.equal(new Headers(init.headers).get("x-bili-msg-ids"), null);
    });

    it("never overwrites an already-present x-bili-msg-ids (a V2 request stamps its own)", async () => {
        harvestOpencodeMsgIds(SID, [hostMsg("msg_g000000000001", "user", ["hello"])]);
        const init = initFor(
            { model: "claude-x", messages: [wireMsg("user", "hello")] },
            { "x-bili-plugin-conversation": SID, "x-bili-msg-ids": "msg_preexisting0000" },
        );
        await opencodeV1EnvelopeBeforeSend("https://up/v1/messages", init);
        assert.equal(new Headers(init.headers).get("x-bili-msg-ids"), "msg_preexisting0000");
    });

    it("leaves non-anthropic-wire / non-object bodies untouched", async () => {
        harvestOpencodeMsgIds(SID, [hostMsg("msg_h000000000001", "user", ["hello"])]);
        // openai-shape (role tool present) fails wireMessagesLookAnthropic
        const openai = initFor(
            { model: "gpt-x", messages: [{ role: "tool", tool_call_id: "call_1", content: "x" }] },
            { "x-bili-plugin-conversation": SID },
        );
        await opencodeV1EnvelopeBeforeSend("https://up/v1/chat/completions", openai);
        assert.equal(new Headers(openai.headers).get("x-bili-msg-ids"), null);
    });
});

// #8187 follow-up (owner 2026-12-05): the x_bili_env lane on the SAME
// chokepoint — with both gates armed a proven anthropic-wire turn swaps the
// vendor body for the minimal envelope (and skips the legacy header stamp for
// that turn); any doubt keeps the legacy header lane (the block above pins
// that degrade shape under the default env). Gates arm through the rollout
// env vars against an EMPTY XDG tier (the issue7884 pattern — config tier
// empty, so env > file > default resolves to the test value).
const XDG_KEYS: readonly string[] = ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"];
let envGateXdg = "";

describe("opencodeV1EnvelopeBeforeSend (x_bili_env lane, #8187 follow-up)", () => {
    before(async () => {
        envGateXdg = await fs.mkdtemp(path.join(os.tmpdir(), "bili-oc1-envgate-"));
    });
    after(async () => {
        await fs.rm(envGateXdg, { recursive: true, force: true });
    });
    beforeEach(() => {
        __resetOpencodeMsgIdsForTests();
    });

    const withEnv = async (vars: Record<string, string | undefined>, fn: () => Promise<void>): Promise<void> => {
        const saved: Record<string, string | undefined> = {};
        for (const k of [...XDG_KEYS, "BILI_ROLLOUT_EGRESS_PLANE", "BILI_ROLLOUT_PLUGIN_ENVELOPE"]) saved[k] = process.env[k];
        for (const k of XDG_KEYS) process.env[k] = envGateXdg;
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

    it("both gates armed: proven anthropic-wire turn swaps to the minimal envelope body", async () => {
        await withEnv({ BILI_ROLLOUT_EGRESS_PLANE: "1", BILI_ROLLOUT_PLUGIN_ENVELOPE: "1" }, async () => {
            harvestOpencodeMsgIds(SID, [hostMsg("msg_e1a00000000001", "user", ["hello"]), hostMsg("msg_e1a00000000002", "assistant", ["hi there"])]);
            const init = initFor(
                { model: "claude-x", max_tokens: 100, system: "you are t", messages: [wireMsg("user", "hello"), wireMsg("assistant", "hi there")] },
                { "x-bili-plugin-conversation": SID },
            );
            await opencodeV1EnvelopeBeforeSend("https://up/v1/messages", init);
            const body = JSON.parse(init.body as string) as Record<string, unknown>;
            assert.equal(body.model, "claude-x");
            assert.equal(body.max_tokens, 100);
            assert.equal(body.x_bili_system, "you are t"); // the system carrier survives under the bili field
            assert.ok(!("messages" in body), "vendor conversation stripped");
            assert.ok(!("system" in body), "vendor system carrier stripped");
            const env = body.x_bili_env as { v: number; cmd: string; entries: Array<{ id: string; msg: unknown }> };
            assert.equal(env.v, 1);
            assert.equal(env.cmd, "create");
            assert.deepEqual(env.entries, [
                { id: "msg_e1a00000000001", msg: { role: "user", content: "hello" } },
                { id: "msg_e1a00000000002", msg: { role: "assistant", content: "hi there" } },
            ]);
            // legacy lane is SKIPPED for the envelope turn (dsh precedent: the
            // legacy msg-id stamp is disabled while the envelope rides)
            assert.equal(new Headers(init.headers).get("x-bili-msg-ids"), null);
            // #3304: the original body is stashed under a turn id stamped
            // atomically with the swap — a dead-proxy direct send restores
            // byte-identical or refuses instead of shipping lane-only bytes
            // upstream.
            assert.ok(new Headers(init.headers).get("x-bili-turn-id"));
        });
    });

    it("egress on + pluginEnvelope off (7884 shape): legacy header lane, body untouched", async () => {
        // #8279 GA: pluginEnvelope ships percent 100, so "off" is an EXPLICIT
        // "0" — leaving it absent means ON (which would swap the body).
        await withEnv({ BILI_ROLLOUT_EGRESS_PLANE: "1", BILI_ROLLOUT_PLUGIN_ENVELOPE: "0" }, async () => {
            harvestOpencodeMsgIds(SID, [hostMsg("msg_e1b00000000001", "user", ["hello"]), hostMsg("msg_e1b00000000002", "assistant", ["hi there"])]);
            const init = initFor(
                { model: "claude-x", messages: [wireMsg("user", "hello"), wireMsg("assistant", "hi there")] },
                { "x-bili-plugin-conversation": SID },
            );
            await opencodeV1EnvelopeBeforeSend("https://up/v1/messages", init);
            const body = JSON.parse(init.body as string) as Record<string, unknown>;
            assert.equal((body.messages as unknown[]).length, 2, "vendor body untouched");
            assert.ok(!("x_bili_env" in body));
            assert.equal(new Headers(init.headers).get("x-bili-msg-ids"), "msg_e1b00000000001,msg_e1b00000000002");
        });
    });

    it("both gates armed, ids unproven (count drift): no envelope, no legacy stamp", async () => {
        await withEnv({ BILI_ROLLOUT_EGRESS_PLANE: "1", BILI_ROLLOUT_PLUGIN_ENVELOPE: "1" }, async () => {
            harvestOpencodeMsgIds(SID, [
                hostMsg("msg_e1c00000000001", "user", ["hello"]),
                hostMsg("msg_e1c00000000002", "assistant", ["hi there"]),
                hostMsg("msg_e1c00000000003", "user", ["one more"]),
            ]);
            const init = initFor(
                { model: "claude-x", messages: [wireMsg("user", "hello"), wireMsg("assistant", "hi there")] },
                { "x-bili-plugin-conversation": SID },
            );
            await opencodeV1EnvelopeBeforeSend("https://up/v1/messages", init);
            const body = JSON.parse(init.body as string) as Record<string, unknown>;
            assert.equal((body.messages as unknown[]).length, 2, "vendor body untouched");
            assert.ok(!("x_bili_env" in body));
            assert.equal(new Headers(init.headers).get("x-bili-msg-ids"), null);
        });
    });

    it("openai-wire tool turn WITHOUT a harvest degrades (body stays full)", async () => {
        await withEnv({ BILI_ROLLOUT_EGRESS_PLANE: "1", BILI_ROLLOUT_PLUGIN_ENVELOPE: "1" }, async () => {
            const init = initFor(
                { model: "gpt-x", messages: [{ role: "tool", tool_call_id: "call_1", content: "x" }] },
                { "x-bili-plugin-conversation": SID },
            );
            await opencodeV1EnvelopeBeforeSend("https://up/v1/chat/completions", init);
            const body = JSON.parse(init.body as string) as Record<string, unknown>;
            assert.ok(!("x_bili_env" in body), "no harvest → nothing to prove → whole turn degrades");
            assert.equal(new Headers(init.headers).get("x-bili-msg-ids"), null);
        });
    });

    it("both gates armed, openai-wire tool turn proves harvested ids and swaps to the envelope (#8464)", async () => {
        // The V1 lane used to be anthropic-wire-only (#8187); with the openai
        // lowering it now proves an openai-compatible tool session too — the
        // gate's opencode V1 lane rides exactly this shape. assistant tool_calls
        // anchor by id+name; the tool message pairs via the call-id anchor; the
        // leading system run is hoisted out of the id space.
        await withEnv({ BILI_ROLLOUT_EGRESS_PLANE: "1", BILI_ROLLOUT_PLUGIN_ENVELOPE: "1" }, async () => {
            harvestOpencodeMsgIds(SID, [
                { info: { id: "msg_v1o1", role: "user", sessionID: SID }, parts: [{ type: "text", text: "read README" }] },
                { info: { id: "msg_v1o2", role: "assistant", sessionID: SID }, parts: [
                    { type: "text", text: "Reading." },
                    { type: "tool-call", id: "call_1", name: "read" },
                ] },
                { info: { id: "msg_v1o3", role: "tool", sessionID: SID }, parts: [
                    { type: "tool-result", id: "call_1", result: { type: "text", value: "file contents" } },
                ] },
            ]);
            const init = initFor(
                { model: "gpt-x", messages: [
                    { role: "system", content: "be terse" },
                    { role: "user", content: [{ type: "text", text: "read README" }] },
                    { role: "assistant", content: [{ type: "text", text: "Reading." }], tool_calls: [{ id: "call_1", type: "function", function: { name: "read", arguments: "{}" } }] },
                    { role: "tool", tool_call_id: "call_1", content: "file contents" },
                ] },
                { "x-bili-plugin-conversation": SID },
            );
            await opencodeV1EnvelopeBeforeSend("https://up/v1/chat/completions", init);
            const body = JSON.parse(init.body as string) as Record<string, unknown>;
            const env = body.x_bili_env as { v: number; cmd: string; entries: Array<{ id: string; msg: unknown }> };
            assert.ok(env !== undefined, "openai-wire tool turn stamps the envelope");
            assert.deepEqual(env.entries.map((e) => e.id), ["msg_v1o1", "msg_v1o2", "msg_v1o3"],
                "leading system hoisted out; tool message pairs with the tool→user harvest entry");
            assert.equal(new Headers(init.headers).get("x-bili-msg-ids"), null, "legacy header skipped while the envelope rides");
        });
    });
});
