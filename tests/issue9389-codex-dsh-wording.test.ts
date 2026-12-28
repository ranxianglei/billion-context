// Issue #9389: the #9174 clean-lane refactor deleted the codex native-compaction
// producer (local forge + endpoint forge + prompt form detection). Restoring it
// forced one policy narrowing on the dsh side: dsh 0.3.0's instruction wording
// is byte-identical to codex's built-in auto-compact template, and the text
// match is host-blind, so every codex prompt-form compaction was convicted by
// the dsh guard and answered 422 instead of reaching the forge or forwarding.
//
// These pins are the guard rails for that narrowing: the wording may only lose
// its decisiveness on the Responses wire (codex's own wire), everything else —
// declarations, the 0.2.x wording, the other wires — must keep convicting.
import assert from "node:assert/strict";
import test from "node:test";

process.env.NODE_ENV = "test";

import type { Session } from "../src/session.ts";
import { CODEX_COMPACT_PROMPT_ANCHOR, hasCompactionPrompt } from "../src/codex-compact.ts";
import { _setStoreForTest, type SessionStore } from "../src/persist.ts";
import { filterAbsentSummaries, markCodexForgeReanchor } from "../src/server/codex-forge.ts";
import { DSH_CODEX_SHARED_WORDING_INDEX, isDshCompactionCall, isDshCompactionCallDecisive } from "../src/server/dsh-compaction-guard.ts";
import { RESPONSES_REANCHOR_KEY } from "../src/server/responses-delta-lane.ts";

const CODEX_TEMPLATE = `${CODEX_COMPACT_PROMPT_ANCHOR} Create a handoff summary for another LLM that will resume the task.`;
const DSH_02X_TEMPLATE = "You are now acting as a compaction engine for this AI coding assistant. Produce a detailed summary of the conversation so far.";

function responsesBody(text: string, role: "user" | "assistant" = "user") {
    return { model: "gpt-resp", input: [{ type: "message", role, content: [{ type: "input_text", text }] }] };
}

test("#9389: the codex-shared wording is not decisive on the Responses wire, but the bare API stays", () => {
    const body = responsesBody(CODEX_TEMPLATE);
    assert.equal(isDshCompactionCall("responses", body), true, "isDshCompactionCall keeps its documented text semantics");
    assert.equal(isDshCompactionCallDecisive("responses", body), false, "codex's own template must not be convicted on codex's wire");
    assert.equal(DSH_CODEX_SHARED_WORDING_INDEX >= 0, true);
});

test("#9389: the 0.2.x wording and every non-Responses wire stay decisive", () => {
    const legacy = responsesBody(DSH_02X_TEMPLATE);
    assert.equal(isDshCompactionCallDecisive("responses", legacy), true);
    // chat-shaped body: same codex template, different wire — untouched.
    const chat = { model: "m", messages: [{ role: "user", content: CODEX_TEMPLATE }] };
    assert.equal(isDshCompactionCallDecisive("openai", chat), true);
    assert.equal(isDshCompactionCallDecisive("anthropic", chat), true);
});

test("#9389: hasCompactionPrompt detects codex's prompt form and only that", () => {
    assert.equal(hasCompactionPrompt(responsesBody(CODEX_TEMPLATE).input), true);
    // A midpoint message is not the compaction prompt: the scan must stop at the
    // first non-user message so an echoed older summary cannot trip it.
    assert.equal(hasCompactionPrompt([
        { type: "message", role: "user", content: [{ type: "input_text", text: CODEX_TEMPLATE }] },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] },
        { type: "message", role: "user", content: [{ type: "input_text", text: "ordinary follow-up" }] },
    ]), false);
    assert.equal(hasCompactionPrompt(responsesBody(CODEX_TEMPLATE, "assistant").input), false);
    assert.equal(hasCompactionPrompt(undefined), false);
});

test("#9389: a local forge re-anchors the responses delta lane", () => {
    const calls: Array<{ id: string; key: string; value: unknown }> = [];
    const fake = {
        setSessionExt(id: string, key: string, value: unknown) { calls.push({ id, key, value }); },
        getSessionExt() { return undefined; },
        setSessionCommitListener() {},
    } as unknown as SessionStore;
    _setStoreForTest(fake);
    try {
        const logs: string[] = [];
        markCodexForgeReanchor({ id: "sess-9389" } as unknown as Session, (level, msg) => logs.push(`${level}:${msg}`));
        assert.deepEqual(logs, []);
        assert.deepEqual(calls, [{ id: "sess-9389", key: RESPONSES_REANCHOR_KEY, value: true }]);
    } finally {
        _setStoreForTest(undefined as unknown as SessionStore);
    }
});

test("#9389: digest already present in the history is not re-injected into the developer head", () => {
    const summary = "SUMMARY-9389-UNIQUE-TEXT";
    const msgs = [{ role: "assistant", content: [{ type: "text", text: `prefix ${summary} suffix` }] }];
    assert.deepEqual(filterAbsentSummaries([summary, "OTHER-SUMMARY"], msgs), ["OTHER-SUMMARY"]);
    assert.deepEqual(filterAbsentSummaries([], msgs), []);
});
