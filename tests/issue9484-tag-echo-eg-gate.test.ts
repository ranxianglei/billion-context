import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// #9484: the tag-echo machine guesses which prose spans are model-mimicked
// bili tags by SHAPE (quote parity, attribute-column collisions). In eg
// (egress-plane) mode the server already holds every message's exact rid, so
// the guessing buys nothing and keeps the #9465 class of body-swallow risk
// alive — the owner ruling (2026-12-26) is: DEFAULT OFF under the egress
// plane, with a switch (BILI_ROLLOUT_TAG_ECHO_IN_EGRESS /
// rollout.features.tagEchoInEgress) to re-arm it; armed, it may only ever
// touch res (model output), never req — request content rides byte-intact.
//
// The contract pinned here:
//   1. gate truth table: plane off ⇒ armed; plane on + switch unset ⇒
//      DISARMED (the ruling default); switch values 0/false off, anything
//      else on; config file tier; env beats config; switch never re-arms
//      with the plane off;
//   2. createTagEchoFilterGated: disarmed ⇒ bytes verbatim + honest zero
//      stats (degenerate-turn accounting stays real); armed ⇒ echo span
//      stripped, surrounding prose kept;
//   3. non-stream openai lane (rewriteOpenaiJsonResponse): disarmed ⇒ body
//      byte-exact AND no "[tag-echo] stripped" log; armed ⇒ stripped +
//      logged;
//   4. scope discipline: the exact-grammar marker-line filter is NOT gated —
//      eg default still strips literal "[ACP]" lines (it does not guess);
//   5. req side: the inbound raw stage keeps render tags byte-intact in both
//      switch states (#1357) — the strip machine never sees request content.
//   6. non-stream exact-grammar parity (review round 2): disarmed non-stream
//      bodies still strip literal "[ACP]" marker lines and bili internal
//      artifacts — same content, same mode, same result as the streaming path.
//   7. disarmed passthrough on the OTHER wired lanes (review M1): the
//      responses-wire rewriter and the anthropic streaming adapter — each
//      whole-body/adapter site wires the gate its own way, so each gets a
//      smoke test (disarmed ⇒ echo rides byte-exact; armed ⇒ stripped).

const root = mkdtempSync(path.join(tmpdir(), "issue9484-"));
const cfgFile = path.join(root, "billion-context.json");

function setConfig(obj: unknown): void {
    writeFileSync(cfgFile, JSON.stringify(obj, null, 2), "utf8");
    process.env.BILI_CONFIG_FILE = cfgFile;
}
function clearConfig(): void {
    process.env.BILI_CONFIG_FILE = "/nonexistent/bili-issue9484-config.json";
}
function withEnv(vars: Record<string, string | undefined>, fn: () => void): void {
    const saved: [string, string | undefined][] = [];
    for (const [k, v] of Object.entries(vars)) {
        saved.push([k, process.env[k]]);
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
    }
    try { fn(); } finally {
        for (const [k, v] of saved) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
}

const filter = await import("../src/loop/tag-echo-filter.js");
const { rewriteOpenaiJsonResponse } = await import("../src/stream-openai.js");
const { rewriteResponsesJsonResponse } = await import("../src/stream-responses.js");
const { stripRawStage } = await import("../src/marker/engine.js");

const PLANE = "BILI_ROLLOUT_EGRESS_PLANE";
const SWITCH = "BILI_ROLLOUT_TAG_ECHO_IN_EGRESS";
const ECHO = "<acp a=b>hello from the model</acp a=b> tail prose";

// ---------------------------------------------------------------------------
// 1. gate truth table
// ---------------------------------------------------------------------------

test("gate: plane off ⇒ armed regardless of the switch", () => {
    clearConfig();
    withEnv({ [PLANE]: "0", [SWITCH]: undefined }, () => assert.equal(filter.tagEchoStripArmed(), true));
    withEnv({ [PLANE]: "0", [SWITCH]: "0" }, () => assert.equal(filter.tagEchoStripArmed(), true));
    withEnv({ [PLANE]: "false", [SWITCH]: "1" }, () => assert.equal(filter.tagEchoStripArmed(), true));
});

test("gate: plane on (the code default) + switch unset ⇒ DISARMED — the #9484 ruling", () => {
    clearConfig();
    withEnv({ [PLANE]: undefined, [SWITCH]: undefined }, () => assert.equal(filter.tagEchoStripArmed(), false));
    withEnv({ [PLANE]: "1", [SWITCH]: undefined }, () => assert.equal(filter.tagEchoStripArmed(), false));
});

test("gate: switch values — 0/false off, anything else on (env tier)", () => {
    clearConfig();
    withEnv({ [PLANE]: "1", [SWITCH]: "0" }, () => assert.equal(filter.tagEchoStripArmed(), false));
    withEnv({ [PLANE]: "1", [SWITCH]: "false" }, () => assert.equal(filter.tagEchoStripArmed(), false));
    withEnv({ [PLANE]: "1", [SWITCH]: "1" }, () => assert.equal(filter.tagEchoStripArmed(), true));
    withEnv({ [PLANE]: "1", [SWITCH]: "true" }, () => assert.equal(filter.tagEchoStripArmed(), true));
    withEnv({ [PLANE]: "1", [SWITCH]: "garbage" }, () => assert.equal(filter.tagEchoStripArmed(), true));
});

test("gate: config-file tier — boolean shorthand and {enabled} object, env beats file", () => {
    setConfig({ rollout: { features: { tagEchoInEgress: true } } });
    withEnv({ [PLANE]: "1", [SWITCH]: undefined }, () => assert.equal(filter.tagEchoStripArmed(), true));
    setConfig({ rollout: { features: { tagEchoInEgress: false } } });
    withEnv({ [PLANE]: "1", [SWITCH]: undefined }, () => assert.equal(filter.tagEchoStripArmed(), false));
    setConfig({ rollout: { features: { tagEchoInEgress: { enabled: true } } } });
    withEnv({ [PLANE]: "1", [SWITCH]: undefined }, () => assert.equal(filter.tagEchoStripArmed(), true));
    setConfig({ rollout: { features: { tagEchoInEgress: { enabled: false } } } });
    withEnv({ [PLANE]: "1", [SWITCH]: undefined }, () => assert.equal(filter.tagEchoStripArmed(), false));
    // review m1: an empty object is NOT an opt-in — it lands on the OFF default
    setConfig({ rollout: { features: { tagEchoInEgress: {} } } });
    withEnv({ [PLANE]: "1", [SWITCH]: undefined }, () => assert.equal(filter.tagEchoStripArmed(), false));
    // env tier wins over the file tier, both directions
    setConfig({ rollout: { features: { tagEchoInEgress: true } } });
    withEnv({ [PLANE]: "1", [SWITCH]: "0" }, () => assert.equal(filter.tagEchoStripArmed(), false));
    setConfig({ rollout: { features: { tagEchoInEgress: false } } });
    withEnv({ [PLANE]: "1", [SWITCH]: "1" }, () => assert.equal(filter.tagEchoStripArmed(), true));
});

// ---------------------------------------------------------------------------
// 2. gated factory
// ---------------------------------------------------------------------------

test("gated factory: disarmed ⇒ bytes verbatim, honest zero stats", () => {
    clearConfig();
    withEnv({ [PLANE]: "1", [SWITCH]: undefined }, () => {
        const f = filter.createTagEchoFilterGated();
        assert.equal(f.push(ECHO), ECHO);
        assert.equal(f.flush(), "");
        assert.equal(f.dropped(), false);
        const s = f.stats();
        assert.equal(s.inputChars, ECHO.length);
        assert.equal(s.outputChars, ECHO.length);
        assert.equal(s.dropCount, 0);
    });
});

test("gated factory: armed ⇒ echo processed (tag gone, stream changed)", () => {
    clearConfig();
    withEnv({ [PLANE]: "1", [SWITCH]: "1" }, () => {
        const f = filter.createTagEchoFilterGated();
        const out = f.push(ECHO) + f.flush();
        // The armed machine's span semantics (strip vs. swallow-the-tail, the
        // #9465 risk class) are NOT pinned here — #9484 only requires that the
        // gate flips the machine on; the echo tag itself must never survive.
        assert.ok(!out.includes("<acp"), "echo tag must not survive when armed");
        assert.notEqual(out, ECHO, "armed machine must actually process the echo");
    });
});

test("gated factory: armed ⇒ forwards onDrop to the machine (review A6)", () => {
    clearConfig();
    withEnv({ [PLANE]: "1", [SWITCH]: "1" }, () => {
        const drops: string[] = [];
        const f = filter.createTagEchoFilterGated((snippet: string) => drops.push(snippet));
        f.push(ECHO);
        f.flush();
        assert.ok(drops.length > 0, "onDrop must fire when the armed machine drops the echo");
        assert.equal(f.dropped(), true);
    });
});

// ---------------------------------------------------------------------------
// 3. non-stream openai lane
// ---------------------------------------------------------------------------

type OpenaiBody = { choices: Array<{ message: { content: string }; finish_reason: string }> };
function fakeBody(): OpenaiBody {
    return { choices: [{ message: { content: ECHO }, finish_reason: "stop" }] };
}
function fakeCtx(logs: string[]): never {
    return { core: {}, config: {}, messages: [], session: { metadata: {} }, log: (m: string) => logs.push(m) } as never;
}

test("non-stream openai: disarmed ⇒ body byte-exact, no strip log; armed ⇒ stripped + logged", () => {
    clearConfig();
    withEnv({ [PLANE]: "1", [SWITCH]: undefined }, () => {
        const logs: string[] = [];
        const out = rewriteOpenaiJsonResponse(fakeBody(), fakeCtx(logs)) as OpenaiBody;
        assert.equal(out.choices[0].message.content, ECHO);
        assert.deepEqual(logs, [], "disarmed pass must not claim a strip");
    });
    withEnv({ [PLANE]: "1", [SWITCH]: "1" }, () => {
        const logs: string[] = [];
        const out = rewriteOpenaiJsonResponse(fakeBody(), fakeCtx(logs)) as OpenaiBody;
        assert.ok(!out.choices[0].message.content.includes("<acp"), "armed pass must strip the echo");
        assert.ok(logs.some((l) => l.includes("[tag-echo] stripped")), "armed pass must log the strip");
    });
    withEnv({ [PLANE]: "0" }, () => {
        const out = rewriteOpenaiJsonResponse(fakeBody(), fakeCtx([])) as OpenaiBody;
        assert.ok(!out.choices[0].message.content.includes("<acp"), "plane off ⇒ armed regardless of switch");
    });
});

// ---------------------------------------------------------------------------
// 4. scope discipline: exact-grammar filters stay active under eg default
// ---------------------------------------------------------------------------

test("scope: marker-line strip is NOT shape-guessing — eg default still strips literal [ACP] lines", () => {
    clearConfig();
    withEnv({ [PLANE]: "1", [SWITCH]: undefined }, () => {
        const f = filter.composeStreamFilters(filter.createTagEchoFilterGated(), filter.createMarkerLineFilter());
        // MARKER_LINE anchors ^\p{So} — the marker must open its own line.
        const out = f.push("prose\n📦 [ACP] Compressed 123 blocks\nmore " + ECHO) + f.flush();
        assert.ok(!out.includes("[ACP]"), "exact marker line must still be stripped");
        assert.ok(out.includes("<acp a=b>"), "render-tag echo rides while the machine is disarmed");
        assert.ok(out.includes("prose") && out.includes("more"), "neighbouring prose survives");
    });
});

// ---------------------------------------------------------------------------
// 5. req side: inbound raw stage never touches render tags, both states
// ---------------------------------------------------------------------------

test("req side: raw stage keeps render tags byte-intact in both switch states (#1357, #9484 point 4)", () => {
    const reqText = "user text <acp a=b>quoted</acp a=b> end";
    clearConfig();
    for (const sw of [undefined, "1"]) {
        withEnv({ [PLANE]: "1", [SWITCH]: sw }, () => {
            const parsed = { messages: [{ role: "user", content: reqText }] };
            const counts = stripRawStage(parsed, "openai");
            assert.equal(parsed.messages[0].content, reqText, "req content must ride untouched — the strip machine never sees req");
            assert.equal(counts.markerLines, 0);
            assert.equal(counts.carriers, 0);
        });
    }
});

// ---------------------------------------------------------------------------
// 6. non-stream exact-grammar parity (review round 2): the SHAPE machine is
//    gated, but the exact-grammar channels stay active on the non-stream path
//    too — same content, same mode, same result as the streaming composition
//    (test 4 pins the streaming side).
// ---------------------------------------------------------------------------

test("non-stream disarmed: exact-grammar channels still strip (marker lines, bili artifacts) — streaming parity", () => {
    clearConfig();
    withEnv({ [PLANE]: "1", [SWITCH]: undefined }, () => {
        // Literal "[ACP]" marker line: exact grammar (emoji-anchored line
        // shape), not a guess — strips even with the machine disarmed.
        const markerBody: OpenaiBody = { choices: [{ message: { content: "answer prose\n📦 [ACP] Compressed 123 blocks\nmore prose" }, finish_reason: "stop" }] };
        const out1 = rewriteOpenaiJsonResponse(markerBody, fakeCtx([])) as OpenaiBody;
        assert.ok(!out1.choices[0].message.content.includes("[ACP]"), "marker line must strip even when the machine is disarmed");
        assert.ok(out1.choices[0].message.content.includes("answer prose"), "prose before the marker line survives");
        assert.ok(out1.choices[0].message.content.includes("more prose"), "prose after the marker line survives");
        // Bili internal artifact header: exact literal — same reasoning. The
        // forged-header cut removes the header through end-of-text, the
        // established stripBiliArtifacts behavior.
        const biliBody: OpenaiBody = { choices: [{ message: { content: "prose\n[Compressed conversation section]\ntail" }, finish_reason: "stop" }] };
        const out2 = rewriteOpenaiJsonResponse(biliBody, fakeCtx([])) as OpenaiBody;
        assert.ok(!out2.choices[0].message.content.includes("[Compressed conversation section]"), "bili internal header must strip even when disarmed");
        assert.ok(out2.choices[0].message.content.includes("prose"), "prose before the forged header survives");
        assert.ok(!out2.choices[0].message.content.includes("tail"), "forged header cuts to end of text (established behavior)");
        // Render-tag echo: shape machine — OFF when disarmed, rides byte-for-byte.
        const out3 = rewriteOpenaiJsonResponse(fakeBody(), fakeCtx([])) as OpenaiBody;
        assert.equal(out3.choices[0].message.content, ECHO, "render-tag echo rides while the machine is disarmed");
    });
});

// ---------------------------------------------------------------------------
// 7. disarmed passthrough on the other wired lanes (review M1)
// ---------------------------------------------------------------------------

test("responses wire (non-stream): disarmed ⇒ echo rides byte-exact, marker lines still strip; armed ⇒ stripped", () => {
    type RespBody = { output: Array<{ type?: string; role?: string; content: Array<{ type?: string; text: string }> }> };
    const bodyOf = (text: string): RespBody => ({ output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }] });
    const textOf = (b: RespBody): string => b.output[0].content[0].text;
    clearConfig();
    withEnv({ [PLANE]: "1", [SWITCH]: undefined }, () => {
        const logs: string[] = [];
        const out = rewriteResponsesJsonResponse(bodyOf(ECHO), fakeCtx(logs)) as RespBody;
        assert.equal(textOf(out), ECHO, "render-tag echo rides byte-exact on the responses wire while disarmed");
        assert.deepEqual(logs, [], "disarmed pass must not claim a strip");
        // exact-grammar channels stay active (streaming parity, test 6):
        const out2 = rewriteResponsesJsonResponse(bodyOf("answer prose\n📦 [ACP] Compressed 123 blocks\nmore prose"), fakeCtx([])) as RespBody;
        assert.ok(!textOf(out2).includes("[ACP]"), "marker line strips even when the machine is disarmed");
        assert.ok(textOf(out2).includes("answer prose") && textOf(out2).includes("more prose"), "surrounding prose survives");
    });
    withEnv({ [PLANE]: "1", [SWITCH]: "1" }, () => {
        const logs: string[] = [];
        const out = rewriteResponsesJsonResponse(bodyOf(ECHO), fakeCtx(logs)) as RespBody;
        assert.ok(!textOf(out).includes("<acp"), "armed: the shape machine strips the echo");
        assert.ok(logs.some((l) => l.includes("[tag-echo] stripped")), "armed: the strip is logged");
    });
});

test("anthropic adapter (streaming): disarmed ⇒ echo deltas ride byte-exact; armed ⇒ stripped", async () => {
    const { createAnthropicAdapter } = await import("../src/loop/index.js");
    const sseParts: string[] = [
        `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg_1", usage: { input_tokens: 100 } } })}\n\n`,
        `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`,
        `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: ECHO } })}\n\n`,
        `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
        `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } })}\n\n`,
        `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
    ];
    const drive = async (adapter: unknown): Promise<string> => {
        let joined = "";
        const a = adapter as { parseStream: (b: ReadableStream<Uint8Array>, n: number) => AsyncIterable<{ kind: string; delta?: string }> };
        for await (const ev of a.parseStream(new Response(sseParts.join(""), { status: 200 }).body!, 1)) {
            if (ev.kind === "text" && typeof ev.delta === "string") joined += ev.delta;
        }
        return joined;
    };
    // async-safe env scoping (withEnv is sync and would restore before the await)
    const withEnvAsync = async (vars: Record<string, string | undefined>, fn: () => Promise<void>): Promise<void> => {
        const saved: [string, string | undefined][] = [];
        for (const [k, v] of Object.entries(vars)) {
            saved.push([k, process.env[k]]);
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
        try { await fn(); } finally {
            for (const [k, v] of saved) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
        }
    };
    clearConfig();
    await withEnvAsync({ [PLANE]: "1", [SWITCH]: undefined }, async () => {
        const joined = await drive(createAnthropicAdapter({ model: "test" }));
        assert.equal(joined, ECHO, "echo deltas ride byte-exact through the anthropic adapter while disarmed");
    });
    await withEnvAsync({ [PLANE]: "1", [SWITCH]: "1" }, async () => {
        const joined = await drive(createAnthropicAdapter({ model: "test" }));
        assert.ok(!joined.includes("<acp"), "armed: the shape machine strips the echo on the adapter lane");
    });
});
