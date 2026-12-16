// #8187 / discussions/7978: the shared plugin-Envelope CLIENT SDK
// (src/agent/envelope-attach.ts) — one implementation plugged into every
// host adapter (pi/omp/dsh) instead of each lane re-implementing the gate /
// minimal body / system extraction / ack state machine.
//
// Pins the SDK contract the adapters rely on:
//   - the two-gate mirror is SILENT (a gate-off install must not log or
//     evaluate the host walker per turn — the #7884 field incident shape);
//   - the openai-only wire gate is silent (other lanes 400 a present field);
//   - a should-have-stamped bail is recorded in lastBail;
//   - the minimal body keeps ONLY the scalar/capability keys + x_bili_system
//     + x_bili_env — never the vendor messages (owner ruling 2026-11-30);
//   - noteResponse accepts a Headers instance or a plain record, and the
//     ack state machine (create → append → malformed-disable) survives the
//     SDK seam unchanged.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { createEnvelopeAttach, extractSystemContent, MINIMAL_BODY_KEYS, zipWireEntries } from "../src/agent/envelope-attach.ts";

const XDG_KEYS = ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"] as const;
const GATE_KEYS = ["BILI_ROLLOUT_EGRESS_PLANE", "BILI_ROLLOUT_PLUGIN_ENVELOPE"] as const;

function saveEnv(): Record<string, string | undefined> {
    const saved: Record<string, string | undefined> = {};
    for (const k of [...XDG_KEYS, ...GATE_KEYS]) saved[k] = process.env[k];
    return saved;
}
function restoreEnv(saved: Record<string, string | undefined>): void {
    for (const k of [...XDG_KEYS, ...GATE_KEYS]) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k]!;
    }
}

/** XDG at an empty dir (the config-file tier cannot re-arm anything) + both
 *  rollout gates forced — the only state in which the SDK may stamp. */
function armGates(dir: string): void {
    for (const k of XDG_KEYS) process.env[k] = dir;
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
    process.env.BILI_ROLLOUT_PLUGIN_ENVELOPE = "1";
}

const SYS = { role: "system", content: "you are t" };
const U1 = { role: "user", content: "hi" };
const A1 = { role: "assistant", content: "hello" };

function openAiBody(): Record<string, unknown> {
    return {
        model: "gpt-test",
        stream: false,
        temperature: 0.2,
        max_tokens: 64,
        tools: [{ type: "function", function: { name: "f" } }],
        messages: [SYS, U1],
    };
}

test("gate off (either gate) → silent undefined, walker never runs", () => {
    const dir = mkdtempSync(join(tmpdir(), "envsdk-gate-"));
    const saved = saveEnv();
    test.after(() => {
        rmSync(dir, { recursive: true, force: true });
        restoreEnv(saved);
    });
    for (const k of XDG_KEYS) process.env[k] = dir;
    delete process.env.BILI_ROLLOUT_EGRESS_PLANE;
    delete process.env.BILI_ROLLOUT_PLUGIN_ENVELOPE;

    const sdk = createEnvelopeAttach();
    let walked = 0;
    for (const gates of [
        // #8452 flipped the egress-plane default ON, so "off" is now an
        // EXPLICIT "0" for BOTH gates — deleting the env means ON (the old
        // "plane defaults off; absent = off" premise is gone).
        { BILI_ROLLOUT_EGRESS_PLANE: "0", BILI_ROLLOUT_PLUGIN_ENVELOPE: "0" }, // both off
        // plane on, feature OFF (#7884 shape). #8279 GA: pluginEnvelope ships
        // percent 100, so "off" is an EXPLICIT "0" — deleting the env means ON.
        { BILI_ROLLOUT_EGRESS_PLANE: "1", BILI_ROLLOUT_PLUGIN_ENVELOPE: "0" },
        { BILI_ROLLOUT_EGRESS_PLANE: "0", BILI_ROLLOUT_PLUGIN_ENVELOPE: "1" }, // feature on, plane off
    ]) {
        delete process.env.BILI_ROLLOUT_EGRESS_PLANE;
        delete process.env.BILI_ROLLOUT_PLUGIN_ENVELOPE;
        for (const [k, v] of Object.entries(gates)) process.env[k] = v;
        const out = sdk.attach(openAiBody(), "conv-1", () => {
            walked += 1;
            return [{ id: "u1", msg: U1 }];
        });
        assert.equal(out, undefined, `gates=${JSON.stringify(gates)}`);
    }
    assert.equal(walked, 0, "the host id seam must not run when the gates say no");
    assert.equal(sdk.lastBail, "", "gate-off bails are silent by design");
});

test("no sid → silent undefined, walker never runs", () => {
    const dir = mkdtempSync(join(tmpdir(), "envsdk-wire-"));
    const saved = saveEnv();
    test.after(() => {
        rmSync(dir, { recursive: true, force: true });
        restoreEnv(saved);
    });
    armGates(dir);

    const sdk = createEnvelopeAttach();
    let walked = 0;
    const entries = () => {
        walked += 1;
        return [{ id: "u1", msg: U1 }];
    };
    assert.equal(sdk.attach(openAiBody(), undefined, entries), undefined);
    assert.equal(sdk.attach(openAiBody(), "", entries), undefined);
    assert.equal(walked, 0);
    assert.equal(sdk.lastBail, "");
});

test("4-LANE: anthropic / google / responses bodies stamp with per-wire minimal keys + system carrier", () => {
    const dir = mkdtempSync(join(tmpdir(), "envsdk-4lane-"));
    const saved = saveEnv();
    test.after(() => {
        rmSync(dir, { recursive: true, force: true });
        restoreEnv(saved);
    });
    armGates(dir);

    const sdk = createEnvelopeAttach();
    // anthropic: system rides `system` (top level), conversation = `messages`
    const aOut = sdk.attach(
        {
            model: "claude-x",
            max_tokens: 1024,
            anthropic_version: "vertex-2023-10-16",
            system: "you are terse",
            messages: [{ role: "user", content: [{ type: "text", text: "x" }] }],
        },
        "conv-a",
        () => [{ id: "u1", msg: { role: "user", content: [{ type: "text", text: "x" }] } }],
    )!;
    assert.deepEqual(Object.keys(aOut).sort(), ["max_tokens", "model", "x_bili_env", "x_bili_system"], "anthropic minimal body = kept scalars + bili fields only");
    assert.equal(aOut["x_bili_system"], "you are terse");
    assert.equal("messages" in aOut, false, "the vendor conversation array is dropped");

    // google: system rides `systemInstruction`, conversation = `contents`
    const gOut = sdk.attach(
        {
            contents: [{ role: "user", parts: [{ text: "x" }] }],
            systemInstruction: { parts: [{ text: "be brief" }] },
            generationConfig: { temperature: 0.2 },
        },
        "conv-g",
        () => [{ id: "u1", msg: { role: "user", parts: [{ text: "x" }] } }],
    )!;
    assert.deepEqual(Object.keys(gOut).sort(), ["generationConfig", "x_bili_env", "x_bili_system"], "google minimal body");
    assert.equal(gOut["x_bili_system"], "be brief");
    assert.equal("contents" in gOut, false);

    // responses: system rides `instructions`, conversation = `input`
    const rOut = sdk.attach(
        {
            model: "gpt-r",
            instructions: "stay focused",
            input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "x" }] }],
        },
        "conv-r",
        () => [{ id: "u1", msg: { type: "message", role: "user", content: [{ type: "input_text", text: "x" }] } }],
    )!;
    assert.deepEqual(Object.keys(rOut).sort(), ["model", "x_bili_env", "x_bili_system"], "responses minimal body");
    assert.equal(rOut["x_bili_system"], "stay focused");
    assert.equal("input" in rOut, false);

    // A system/developer ENTRY on the responses lane: there is NO client-side
    // role proof anymore (the directive: the client sends what it has; the
    // SERVER's assertLaneWireEntry rejects a system entry — that is the server's
    // reject-class call, not the client's to pre-validate). The host normally
    // normalizes system into `instructions` before calling, so this is the
    // defensive tail, not the common path.
});

test("4-LANE: an entry role the wire cannot carry rides — no client-side role proof (the SERVER's assertLaneWireEntry is the decider)", () => {
    const dir = mkdtempSync(join(tmpdir(), "envsdk-role-"));
    const saved = saveEnv();
    test.after(() => {
        rmSync(dir, { recursive: true, force: true });
        restoreEnv(saved);
    });
    armGates(dir);

    const sdk = createEnvelopeAttach();
    // a tool result on the anthropic wire (its role `tool` is openai-only).
    // No client-side role proof: the entry rides and the SERVER decides
    // (assertLaneWireEntry rejects a role the lane cannot carry). A system
    // carrier is present so the entry role is the only variable under test.
    const out = sdk.attach(
        { model: "m", system: "SYS", anthropic_version: "vertex-2023-10-16", messages: [{ role: "user", content: "x" }] },
        "conv-role",
        () => [{ id: "t1", msg: { role: "tool", content: "r" } }],
    );
    assert.notEqual(out, undefined, "no client-side role proof — the tool-role entry rides");
});

test("entries bail (host seam undefined) → recorded in lastBail", () => {
    const dir = mkdtempSync(join(tmpdir(), "envsdk-bail-"));
    const saved = saveEnv();
    test.after(() => {
        rmSync(dir, { recursive: true, force: true });
        restoreEnv(saved);
    });
    armGates(dir);

    const sdk = createEnvelopeAttach();
    assert.equal(sdk.attach(openAiBody(), "conv-3", () => undefined), undefined);
    assert.match(sdk.lastBail, /entries unavailable/);
});

test("exotic system (non-text parts) → full body kept, bail recorded", () => {
    const dir = mkdtempSync(join(tmpdir(), "envsdk-sys-"));
    const saved = saveEnv();
    test.after(() => {
        rmSync(dir, { recursive: true, force: true });
        restoreEnv(saved);
    });
    armGates(dir);

    const sdk = createEnvelopeAttach();
    const body = openAiBody();
    body["messages"] = [
        { role: "system", content: [{ type: "tool", tool: { name: "x" } }] },
        U1,
    ];
    assert.equal(sdk.attach(body, "conv-4", () => [{ id: "u1", msg: U1 }]), undefined);
    assert.match(sdk.lastBail, /no usable system content/);
});

test("happy path → minimal body: scalar keys + x_bili_system + x_bili_env, no vendor messages", () => {
    const dir = mkdtempSync(join(tmpdir(), "envsdk-happy-"));
    const saved = saveEnv();
    test.after(() => {
        rmSync(dir, { recursive: true, force: true });
        restoreEnv(saved);
    });
    armGates(dir);

    const sdk = createEnvelopeAttach();
    const body = openAiBody();
    body["some_vendor_field"] = "dropped";
    const out = sdk.attach(body, "conv-5", () => [{ id: "u1", msg: U1 }])!;
    assert.notEqual(out, undefined);
    // conversation bytes are GONE from the body
    assert.ok(!("messages" in out));
    assert.ok(!("some_vendor_field" in out));
    // scalars + capability surface survive, verbatim
    assert.equal(out["model"], "gpt-test");
    assert.equal(out["stream"], false);
    assert.equal(out["temperature"], 0.2);
    assert.equal(out["max_tokens"], 64);
    assert.deepEqual(out["tools"], [{ type: "function", function: { name: "f" } }]);
    // system rides its own field, the envelope the conversation
    assert.equal(out["x_bili_system"], "you are t");
    const env = out["x_bili_env"] as { v: number; cmd: string; entries: unknown[] };
    assert.equal(env.v, 1);
    assert.equal(env.cmd, "base"); // fresh sid — no ack yet, the whole branch rides the handshake
    assert.deepEqual(env.entries, [{ id: "u1", msg: U1 }]);
    // every kept non-envelope key is in the allow-list
    for (const k of Object.keys(out)) {
        assert.ok(k === "x_bili_env" || k === "x_bili_system" || (MINIMAL_BODY_KEYS as readonly string[]).includes(k), `unexpected body key ${k}`);
    }
});

test("no system block in the body → no x_bili_system field (still envelope-shaped)", () => {
    const dir = mkdtempSync(join(tmpdir(), "envsdk-nosys-"));
    const saved = saveEnv();
    test.after(() => {
        rmSync(dir, { recursive: true, force: true });
        restoreEnv(saved);
    });
    armGates(dir);

    const sdk = createEnvelopeAttach();
    const out = sdk.attach({ model: "m", messages: [U1] }, "conv-6", () => [{ id: "u1", msg: U1 }])!;
    assert.ok(!("x_bili_system" in out));
    assert.equal((out["x_bili_env"] as { cmd: string }).cmd, "base");
});

test("ack state machine through the SDK seam: base handshake → append → 500/malformed keep the ack (loud fault, no silent re-seed)", () => {
    const dir = mkdtempSync(join(tmpdir(), "envsdk-ack-"));
    const saved = saveEnv();
    test.after(() => {
        rmSync(dir, { recursive: true, force: true });
        restoreEnv(saved);
    });
    armGates(dir);

    const sdk = createEnvelopeAttach();
    const E = (id: string) => ({ id, msg: { role: "user", content: id } });

    // turn 1: the base handshake (whole branch — the server resolves it)
    let env = sdk.attach(openAiBody(), "conv-7", () => [E("u1"), E("a1"), E("u2")])!["x_bili_env"] as { cmd: string; anchorId?: string; entries: { id: string }[] };
    assert.equal(env.cmd, "base");
    assert.deepEqual(env.entries.map((e) => e.id), ["u1", "a1", "u2"]);

    // 200 + ack (Headers instance — the dsh/pi shape) → the next turn APPENDS
    // from the anchor u2 (the last sent entry).
    sdk.noteResponse("conv-7", 200, new Headers({ "x-bili-ack": "12,3" }));
    env = sdk.attach(openAiBody(), "conv-7", () => [E("u1"), E("a1"), E("u2"), E("a2")])!["x_bili_env"] as { cmd: string; anchorId?: string; entries: { id: string }[] };
    assert.equal(env.cmd, "append");
    assert.equal(env.anchorId, "u2");
    assert.deepEqual(env.entries.map((e) => e.id), ["a2"]);

    // non-200 (no malformed fault) → the self-heal is REMOVED (#8738): the ack
    // is KEPT, so the next turn APPENDS from the retained anchor (no silent
    // create-resend — and create is fenced on a live ledger anyway).
    sdk.noteResponse("conv-7", 500, new Headers());
    env = sdk.attach(openAiBody(), "conv-7", () => [E("u1"), E("a1"), E("u2"), E("a2")])!["x_bili_env"] as { cmd: string; anchorId?: string; entries: { id: string }[] };
    assert.equal(env.cmd, "append", "the ack is kept — no silent create-resend");
    assert.deepEqual(env.entries.map((e) => e.id), ["a2"]);

    // 400 + envelope_malformed (2026-12-04 ruling: NO fallback, NO disable)
    // → the fault is surfaced through client.lastError for the host log, and
    // the ack is KEPT (#8738: the self-heal was removed) — the NEXT turn
    // appends from the retained anchor, never silently re-creating (create is
    // fenced on a live ledger) and never slipping onto a legacy lane (there is
    // none anymore).
    sdk.noteResponse("conv-7", 400, new Headers({ "x-bili-env-fault": "envelope_malformed" }));
    assert.equal(sdk.client.lastError, "status=400 fault=envelope_malformed");
    env = sdk.attach(openAiBody(), "conv-7", () => [E("u1"), E("a1"), E("u2"), E("a2")])!["x_bili_env"] as { cmd: string; anchorId?: string; entries: { id: string }[] };
    assert.equal(env.cmd, "append", "stuck-malformed sessions keep the envelope, never silently re-create");
});

// ── #8753: restart survival WITHOUT host persistence. The base lives on the
// SERVER (sessions.egress_base_rid, written on every ack) and a restarted
// process (dsh runs `dsh headless --session-id` ONE-SHOT PER TURN — a fresh
// EnvelopeClientState every time) simply re-sends its whole branch as cmd
// "base"; the server resolves the continuation point in that one request. The
// old host-owned ack-file persistence (dsh-envelope-acks/) is gone — there is
// no client-side state left to persist.
test("a restarted SDK (fresh process, no persistence) rides the base handshake — the server resolves it (#8753)", () => {
    const dir = mkdtempSync(join(tmpdir(), "envsdk-restart-"));
    const saved = saveEnv();
    test.after(() => {
        rmSync(dir, { recursive: true, force: true });
        restoreEnv(saved);
    });
    armGates(dir);

    // Process 1: turn 1 hands the whole branch over as "base", gets a 200+ack.
    const sdk1 = createEnvelopeAttach();
    const E = (id: string) => ({ id, msg: { role: "user", content: id } });
    let env = sdk1.attach(openAiBody(), "conv-9", () => [E("u1"), E("a1"), E("u2")])!["x_bili_env"] as { cmd: string; base?: number; anchorId?: string; entries: { id: string }[] };
    assert.equal(env.cmd, "base");
    assert.deepEqual(env.entries.map((e) => e.id), ["u1", "a1", "u2"]);
    sdk1.noteResponse("conv-9", 200, new Headers({ "x-bili-ack": "12,3" }));

    // Process 2 (the dsh one-shot restart): a FRESH SDK — nothing in memory,
    // nothing on disk. Its first turn must ride the handshake with the whole
    // (grown) branch: the server finds the stored base, verifies the branch
    // starts with the recorded prefix and appends the remainder. A fabricated
    // `create` here would be fenced on the live ledger (the exact failure this
    // fixes); a host-persisted boundary is no longer needed.
    const sdk2 = createEnvelopeAttach();
    env = sdk2.attach(openAiBody(), "conv-9", () => [E("u1"), E("a1"), E("u2"), E("a2")])!["x_bili_env"] as { cmd: string; base?: number; entries: { id: string }[] };
    assert.equal(env.cmd, "base", "a restarted SDK re-sends the whole branch as the handshake — never a fenced create");
    assert.deepEqual(env.entries.map((e) => e.id), ["u1", "a1", "u2", "a2"]);
    // and once the handshake is acked, the same process appends incrementally
    sdk2.noteResponse("conv-9", 200, new Headers({ "x-bili-ack": "13,4" }));
    env = sdk2.attach(openAiBody(), "conv-9", () => [E("u1"), E("a1"), E("u2"), E("a2"), E("u3")])!["x_bili_env"] as { cmd: string; base?: number; entries: { id: string }[] };
    assert.equal(env.cmd, "append");
    assert.equal(env.base, 13, "the append echoes the acked base back (the server's divergence fence)");
    assert.deepEqual(env.entries.map((e) => e.id), ["u3"]);
});

test("in-process ack state still promotes appends after the first ack (no persistence involved)", () => {
    const dir = mkdtempSync(join(tmpdir(), "envsdk-nopersist-"));
    const saved = saveEnv();
    test.after(() => {
        rmSync(dir, { recursive: true, force: true });
        restoreEnv(saved);
    });
    armGates(dir);
    const sdk = createEnvelopeAttach();
    const E = (id: string) => ({ id, msg: { role: "user", content: id } });
    sdk.attach(openAiBody(), "conv-10", () => [E("u1"), E("u2")]);
    sdk.noteResponse("conv-10", 200, new Headers({ "x-bili-ack": "2,2" }));
    const env = sdk.attach(openAiBody(), "conv-10", () => [E("u1"), E("u2"), E("u3")])!["x_bili_env"] as { cmd: string };
    assert.equal(env.cmd, "append", "in-memory boundary still appends within one process");
});

test("noteResponse without an ack header on an unacked session → the base handshake again (no boundary to append from)", () => {
    const dir = mkdtempSync(join(tmpdir(), "envsdk-noack-"));
    const saved = saveEnv();
    test.after(() => {
        rmSync(dir, { recursive: true, force: true });
        restoreEnv(saved);
    });
    armGates(dir);

    const sdk = createEnvelopeAttach();
    const E = (id: string) => ({ id, msg: { role: "user", content: id } });
    sdk.attach(openAiBody(), "conv-8", () => [E("u1"), E("u2")]);
    sdk.noteResponse("conv-8", 200, new Headers({ "content-type": "text/event-stream" })); // 200, no x-bili-ack
    const env = sdk.attach(openAiBody(), "conv-8", () => [E("u1"), E("u2"), E("u3")])!["x_bili_env"] as { cmd: string };
    assert.equal(env.cmd, "base");
});

test("zipWireEntries: core-aligned ids zip 1:1 past the leading system run; mismatch degrades", () => {
    const msgs = [SYS, { role: "developer", content: "d" }, U1, A1];
    assert.deepEqual(zipWireEntries(msgs, ["u1", "a1"]), [
        { id: "u1", msg: U1 },
        { id: "a1", msg: A1 },
    ]);
    // mis-pair (shifted array) → undefined: degrade, never zip shifted
    assert.equal(zipWireEntries(msgs, ["u1"]), undefined);
    assert.equal(zipWireEntries(msgs, ["u1", "a1", "x"]), undefined);
    assert.equal(zipWireEntries(msgs, undefined), undefined);
    // no non-system wire elements left → undefined (empty branch)
    assert.equal(zipWireEntries([SYS], []), undefined);
});

test("extractSystemContent: string / text-parts / exotic / absent", () => {
    assert.equal(extractSystemContent({ messages: [{ role: "system", content: "abc" }, U1] }), "abc");
    assert.equal(extractSystemContent({ messages: [{ role: "system", content: [{ type: "text", text: "a" }, { type: "text", text: "b" }] }, U1] }), "ab");
    assert.equal(extractSystemContent({ messages: [{ role: "system", content: [{ type: "tool", tool: 1 }] }, U1] }), "");
    assert.equal(extractSystemContent({ messages: [U1] }), undefined);
    // the leading block ends at the first non-system/developer message
    assert.equal(extractSystemContent({ messages: [U1, { role: "system", content: "late" }] }), undefined);
});
