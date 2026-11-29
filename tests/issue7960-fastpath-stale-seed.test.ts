// #7960: a host one-shot context injection (a `user` message that rides exactly
// one request, then the host stops resending it) is pinned into the fastpath
// seed at its wire slot. The next turn the host swaps that slot for a fresh
// `assistant`+`tool-call` message and appends the tool result — but the head
// check only covers the first 8 elements, so the middle-prefix slot swap is
// invisible and the rendered view carries the stale injection where the tool
// call should be → the following `role:"tool"` result is orphaned → upstream
// 400. The stale-seed tool-pair detection catches the specific shape and falls
// back to the legacy full-parse (which re-parses the true prefix and restores
// the pair).
import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import { openaiToCore } from "acp-kernel/wire";
import { evaluateWatermarkFastpath, finalizeWatermarkTurn, PF_COUNT_HEADER, PF_SEQ_HEADER } from "../src/server/fastpath.ts";
import { stripRawStage } from "../src/marker/engine.ts";
import { _setStoreForTest, _resetStoreForTest, type SessionStore } from "../src/persist.ts";
import type { Session } from "../src/session.ts";

process.env.BILI_ROLLOUT_PLUGIN_FULL_RESEND_WATERMARK = "1";

const LOGS: string[] = [];
const log = (level: string, msg: string): void => { LOGS.push(`${level} ${msg}`); };

const SYS = (t: string) => ({ role: "system", content: t });
const USR = (t: string) => ({ role: "user", content: t });
const TOOL_CALL = (id: string) => ({ role: "assistant", content: "", tool_calls: [{ id, type: "function", function: { name: "f", arguments: "{}" } }] });
const TOOL_RESULT = (id: string) => ({ role: "tool", content: "result", tool_call_id: id });

const bodyOf = (messages: unknown[], model = "m1"): string =>
    JSON.stringify({ model, stream: false, messages });

const headersOf = (h: Record<string, string>): http.IncomingMessage =>
    ({ headers: h }) as unknown as http.IncomingMessage;

const freshSession = (id: string): Session => ({ id }) as unknown as Session;

interface StubStore { ext: Map<string, unknown> }
const makeStubStore = (): StubStore => {
    const ext = new Map<string, unknown>();
    _setStoreForTest({
        closeQuietly: (): void => {},
        replicasAvailable: (): boolean => true,
        getSessionExt: (sid: string, k: string): unknown => ext.get(`${sid}\u0000${k}`),
        setSessionExt: (sid: string, k: string, v: unknown): void => { void ext.set(`${sid}\u0000${k}`, v); },
    } as unknown as SessionStore);
    return { ext };
};

const runTurn = (
    session: Session,
    reqHeaders: Record<string, string>,
    bodyText: string,
): { out: ReturnType<typeof evaluateWatermarkFastpath>; headers: Record<string, string> } => {
    const model = JSON.parse(bodyText).model as string;
    const out = evaluateWatermarkFastpath(bodyText, headersOf(reqHeaders), session, { pluginMode: true, titleGen: false, model }, log);
    const oracle = openaiToCore(JSON.parse(bodyText));
    const stripCounts = stripRawStage(JSON.parse(bodyText), "openai");
    const headers = finalizeWatermarkTurn(session, out, {
        model,
        legacyCores: out.hit !== null ? out.hit.view : oracle.msgs,
        rawSystemText: out.hit !== null ? out.hit.systemText : oracle.systemText,
        turnStripCounts: stripCounts,
    });
    return { out, headers };
};

// The seed turn's 10 filler user messages push the one-shot injection to slot
// 11 — beyond the 8-element head check, so the in-place head comparison cannot
// see the swap.
const SEED_PREFIX = [SYS("s"), USR("a1"), USR("a2"), USR("a3"), USR("a4"), USR("a5"), USR("a6"), USR("a7"), USR("a8"), USR("a9"), USR("a10")];

test("#7960: injection slot swapped for a tool-call → seed-prefix-tool-drift miss, uncredited, self-heals", () => {
    _resetStoreForTest();
    makeStubStore();
    const session = freshSession("pf-7960");
    // seed turn: 12 elements, the one-shot injection (user) at slot 11.
    const b1 = bodyOf([...SEED_PREFIX, USR("pi-lens one-shot injection")]);
    assert.equal(runTurn(session, {}, b1).out.decision, "no-stamp"); // stampT=12
    // failing turn: the host swaps slot 11 (injection → assistant tool-call) and
    // appends the tool result at slot 12. Head check (0..7) passes (unchanged);
    // the window is [12..13) = the tool result, whose toolCallId matches NO
    // tool-call core in (seed prefix + window) → the seed is stale → legacy.
    const b2 = bodyOf([...SEED_PREFIX, TOOL_CALL("call_00_WdLKh"), TOOL_RESULT("call_00_WdLKh")]);
    const { out } = runTurn(session, { [PF_COUNT_HEADER]: "12" }, b2);
    assert.equal(out.decision, "seed-prefix-tool-drift", LOGS.join("\n"));
    assert.equal(out.creditedMiss, false, "a genuine host swap is not a lying stamp — breaker must not arm");
    assert.equal(out.hit, null);
    // the missed turn went legacy + reseeded from real bytes; an identical
    // resend is no-progress, and one growth past the fresh watermark hits.
    const same = runTurn(session, { [PF_COUNT_HEADER]: "13" }, b2);
    assert.equal(same.out.decision, "no-progress", LOGS.join("\n"));
    const b3 = bodyOf([...JSON.parse(b2).messages, USR("i")]);
    const r3 = runTurn(session, { [PF_COUNT_HEADER]: "13" }, b3);
    assert.equal(r3.out.decision, "hit", LOGS.join("\n"));
    assert.ok(r3.out.hit);
    // the hit view must carry the assistant tool-call (not the stale injection)
    // and the tool result — the pair the legacy re-parse restored.
    const view = r3.out.hit.view;
    const oracle = openaiToCore(JSON.parse(b3));
    assert.equal(view.length, oracle.msgs.length);
    for (let i = 0; i < oracle.msgs.length; i++) {
        assert.equal(view[i]!.id, oracle.msgs[i]!.id, `id @${i}`);
        assert.equal(view[i]!.role, oracle.msgs[i]!.role, `role @${i}`);
    }
    const roles = view.map((m) => m.role);
    assert.ok(roles.includes("assistant"), "assistant tool-call present in the healed view");
    assert.ok(roles.includes("tool"), "tool result present in the healed view");
});

test("#7960 negative: a LEGAL window tool result (call in the prefix) still HITS", () => {
    _resetStoreForTest();
    makeStubStore();
    const session = freshSession("pf-7960-neg");
    // seed turn: the assistant tool-call is in the PREFIX (slot 11), so its
    // toolCallId IS in the seed cores — a later result in the window is legal.
    const b1 = bodyOf([...SEED_PREFIX, TOOL_CALL("call_00_legal")]);
    assert.equal(runTurn(session, {}, b1).out.decision, "no-stamp"); // stampT=12
    // next turn: append the tool result for the prefix call — legal, must hit.
    const b2 = bodyOf([...SEED_PREFIX, TOOL_CALL("call_00_legal"), TOOL_RESULT("call_00_legal")]);
    const { out } = runTurn(session, { [PF_COUNT_HEADER]: "12" }, b2);
    assert.equal(out.decision, "hit", LOGS.join("\n"));
    assert.ok(out.hit);
    const oracle = openaiToCore(JSON.parse(b2));
    assert.equal(out.hit.view.length, oracle.msgs.length, "view matches the legacy full-parse oracle");
});

test("#7960 negative: a window that carries BOTH the call and the result still HITS", () => {
    _resetStoreForTest();
    makeStubStore();
    const session = freshSession("pf-7960-neg2");
    // seed turn: no tool call in the prefix.
    const b1 = bodyOf([...SEED_PREFIX, USR("plain")]);
    assert.equal(runTurn(session, {}, b1).out.decision, "no-stamp"); // stampT=12
    // next turn: the host appends a fresh assistant tool-call AND its result in
    // the window — the call IS in the window cores, so the result is not orphaned.
    const b2 = bodyOf([...SEED_PREFIX, USR("plain"), TOOL_CALL("call_00_new"), TOOL_RESULT("call_00_new")]);
    const { out } = runTurn(session, { [PF_COUNT_HEADER]: "12" }, b2);
    assert.equal(out.decision, "hit", LOGS.join("\n"));
    assert.ok(out.hit);
    const oracle = openaiToCore(JSON.parse(b2));
    assert.equal(out.hit.view.length, oracle.msgs.length, "view matches the legacy full-parse oracle");
});
