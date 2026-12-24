// #8994 — retire x_bili_env: the plugin channel aligns with the proxy idless
// mode. The client truncates the conversation FULL→INCREMENTAL itself —
// [anchor + delta], where the anchor is the last element carrying a wire
// anchor (#9041; the res-tag fallback is retired, #9036/rule 0) — and sends an
// ORDINARY body. The server rides the same
// incremental arm the proxy uses (rid de-dup + tailKey + deferred booking).
//
// This file pins the CLIENT half: the truncation contract of attach().

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { createEnvelopeAttach } from "../src/agent/envelope-attach.ts";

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

// The server's reply tag as it rides an assistant element (dir="res"). In test
// source the angle brackets are hex-escaped per AGENTS.md (\x3c / \x3e).
const resTag = (rid: string) => `\x3cacp dir="res" tokens="2" type="text"\x3e${rid}\x3c/acp\x3e`;

const anchor = (rid: number) => `\x3cbili-anchor rid="${rid}"\x3e\x3c/bili-anchor\x3e`;

const SYS = { role: "system", content: "you are t" };
const U1 = { role: "user", content: "hi" };
const A1_TAGGED = { role: "assistant", content: `${resTag("m00002")}hello ${anchor(2)}` };
const U2 = { role: "user", content: "follow-up" };

function body(messages: unknown[]): Record<string, unknown> {
    return { model: "gpt-test", stream: false, temperature: 0.2, messages };
}

test("anchored conversation → attach() ships [anchor + delta], drops the prefix", () => {
    const dir = mkdtempSync(join(tmpdir(), "incr-cli-1-"));
    const saved = saveEnv();
    test.after(() => { rmSync(dir, { recursive: true, force: true }); restoreEnv(saved); });
    armEgress(dir);

    const sdk = createEnvelopeAttach();
    // [system, u1, a1(res-tagged anchor), u2] — anchor is index 2.
    const payload = body([SYS, U1, A1_TAGGED, U2]);
    const out = sdk.attach(payload, "sess-1", () => undefined) as Record<string, unknown>;
    assert.ok(out !== undefined, "gate on + sid → shaped body");
    const msgs = out.messages as unknown[];
    // openai keeps the leading system run INSIDE the conversation:
    // [system, a1(anchor), u2] — u1 (pre-anchor) is dropped, system preserved.
    assert.deepEqual(msgs, [SYS, A1_TAGGED, U2], "pre-anchor prefix dropped, system run + anchor + delta kept");
    assert.equal(out.model, "gpt-test", "scalars ride through untouched");
    assert.equal(out.temperature, 0.2);
    assert.equal("x_bili_env" in out, false, "no envelope field — ordinary body");
    assert.equal(sdk.lastBail, "", "no bail");
});

test("unanchored conversation → attach() ships the FULL body (server full-parses)", () => {
    const dir = mkdtempSync(join(tmpdir(), "incr-cli-2-"));
    const saved = saveEnv();
    test.after(() => { rmSync(dir, { recursive: true, force: true }); restoreEnv(saved); });
    armEgress(dir);

    const sdk = createEnvelopeAttach();
    // No dir="res" tag anywhere (first turn): never guess a truncation point.
    const payload = body([SYS, U1]);
    const out = sdk.attach(payload, "sess-2", () => undefined) as Record<string, unknown>;
    assert.deepEqual(out.messages, [SYS, U1], "full conversation ships unchanged");
    assert.equal("x_bili_env" in out, false);
    assert.equal(sdk.lastBail, "");
});

test("anchor with no leading system run (anthropic-style top-level system)", () => {
    const dir = mkdtempSync(join(tmpdir(), "incr-cli-3-"));
    const saved = saveEnv();
    test.after(() => { rmSync(dir, { recursive: true, force: true }); restoreEnv(saved); });
    armEgress(dir);

    const sdk = createEnvelopeAttach();
    // anthropic wire: system is a TOP-LEVEL field, messages have no leading run.
    const payload = { model: "claude-x", stream: false, system: "you are t", messages: [U1, A1_TAGGED, U2] };
    const out = sdk.attach(payload, "sess-3", () => undefined) as Record<string, unknown>;
    const msgs = out.messages as unknown[];
    // leadingSystemRunLen=0 (no leading system/developer in messages) →
    // [a1(anchor), u2]; the top-level system field is kept by {...payload}.
    assert.deepEqual(msgs, [A1_TAGGED, U2], "anchor + delta, top-level system untouched");
    assert.equal(out.system, "you are t", "top-level system preserved");
});

test("gate off → silent undefined (legacy full body goes out unchanged)", () => {
    const dir = mkdtempSync(join(tmpdir(), "incr-cli-4-"));
    const saved = saveEnv();
    test.after(() => { rmSync(dir, { recursive: true, force: true }); restoreEnv(saved); });
    for (const k of XDG_KEYS) process.env[k] = dir;
    // egressPlaneGateOn() defaults ON when neither env nor config says
    // otherwise, so the off switch must be explicit.
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "0";

    const sdk = createEnvelopeAttach();
    const out = sdk.attach(body([SYS, U1, A1_TAGGED, U2]), "sess-4", () => undefined);
    assert.equal(out, undefined, "egress off → no shaping");
});
