// #9078(F2): omp's conversation identity at the fetch layer. omp never emits
// header events, so the conversation id is the body's prompt_cache_key; the
// fetch chokepoint (ompIncrementalBeforeSend) aligns the host branch's stable
// entry ids against the ACTUALLY-sent messages and feeds the SHARED watermark
// channel (pf-channel) — the same id channel opencode-native and dsh-native
// use. The retired #3248 plugin-turn lane (planIncrementalTurn body.msgIds /
// x-bili-applied-seq ack) is gone; the envelope cut itself is covered in
// tests/omp-native-incremental.test.ts. Alignment stays all-or-nothing: any
// misalignment drops the WHOLE captured list (a misaligned id would pin the
// wrong identity server-side), so every degrade path asserts count-only.
import { after, test } from "node:test";
import assert from "node:assert/strict";

process.env.NODE_TEST_CONTEXT = "1";

const { ompIncrementalBeforeSend, __resetOmpIncrementalForTests } = await import("../src/agent/omp-native.ts");
const { __resetIncrementalClientForTests, noteHostMsgIdHint, wireMessagesLookAnthropic } = await import("../src/agent/incremental-client.ts");
const { ompBranchMsgIdEntries } = await import("../src/agent/pi.ts");
const { pfLearnStamp, pfRequestHeaders } = await import("../src/agent/pf-channel.ts");

const MODEL_URL = "https://api.openai-anthropic.example/v1/messages";
const PF_CONVO = "x-bili-plugin-conversation";

type CtxShape = Parameters<typeof ompBranchMsgIdEntries>[0];

function initOf(body: unknown): RequestInit {
    return { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
}

/** omp branch entry shapes (pi-family session tree): message entries carry a
 *  stable id; model_change / native-compaction entries ride alongside without
 *  one (the compaction summary references firstKeptEntryId instead). */
const msgEntry = (id: string, role: "user" | "assistant", text: string) => ({ type: "message", id, message: { role, content: [{ type: "text", text }] }, timestamp: "2026-10-24T00:00:00.000Z" });
const wire = (role: "user" | "assistant", text: string) => ({ role, content: text });

/** Drive the exact stash the omp extension performs per model request: the
 *  (id, role) extraction from the live branch, keyed by the session id the
 *  prompt_cache_key will carry. */
function stashHint(sid: string, branch: unknown[]): void {
    const ctx = { sessionManager: { getSessionId: () => sid, getBranch: () => branch } } as CtxShape;
    noteHostMsgIdHint(sid, ompBranchMsgIdEntries(ctx));
}

/** Drive one outgoing request through the fetch-layer seam. The watermark
 *  capture (pfChannel.pfCaptureIds) happens inside, keyed by the sid; there is
 *  no single-flight ack to settle anymore (#3248 retired). */
async function convert(sid: string, messages: unknown[]): Promise<void> {
    const init = initOf({ model: "claude-test", max_tokens: 512, prompt_cache_key: sid, messages });
    await ompIncrementalBeforeSend(MODEL_URL, init);
}

after(() => {
    __resetIncrementalClientForTests();
    __resetOmpIncrementalForTests();
});

// ── hint extraction: shape mismatches degrade to an empty hint, never a
//    partial one (the extractor is orthogonal to the envelope cut). ──

test("omp msgids: the branch extractor skips id-less entries and degrades safely", () => {
    // model_change entries ride the branch but have no message slot — the
    // extractor skips them, so the alignment below still carries.
    const ctx = { sessionManager: { getSessionId: () => "s", getBranch: () => [
        msgEntry("m1", "user", "hello"),
        { type: "model_change", id: "mc1", from: "model-a", to: "model-b" },
        msgEntry("m2", "assistant", "hi"),
    ] } } as CtxShape;
    const entries = ompBranchMsgIdEntries(ctx);
    assert.equal(entries.length, 2, "model_change is transparent to the extraction");
    assert.deepEqual(entries.map((e) => e.id), ["m1", "m2"], "only message entries with stable ids are extracted");

    // A throwing / missing sessionManager degrades to an empty hint — never a
    // stale one (the alignment then drops the whole list, count-only).
    const ctxThrow = { sessionManager: { getSessionId: () => "s", getBranch: () => { throw new Error("boom"); } } } as CtxShape;
    assert.deepEqual(ompBranchMsgIdEntries(ctxThrow), [], "throwing getBranch degrades to an empty hint");
    assert.deepEqual(ompBranchMsgIdEntries({} as CtxShape), [], "missing sessionManager degrades to an empty hint");
});

// ── watermark: the aligned list feeds the SHARED pf-channel for the
//    chokepoint to stamp (x-bili-pf-count + x-bili-pf-tail-ids). ──

test("omp watermark: an aligned branch feeds pf-channel for the chokepoint to stamp", async () => {
    __resetIncrementalClientForTests();
    __resetOmpIncrementalForTests();
    const sid = "omp-pf-aligned";

    stashHint(sid, [msgEntry("e1a2b3c4", "user", "hello"), msgEntry("e5f6a7b8", "assistant", "hi there")]);
    await convert(sid, [wire("user", "hello"), wire("assistant", "hi there")]);
    // The watermark channel learned the list client-side; once a server stamp
    // exists the single chokepoint emits count + tail-ids for this sid.
    pfLearnStamp({ [PF_CONVO]: sid }, 200, new Headers({ "x-bili-pf-seq": "2" }));
    const out = pfRequestHeaders({ [PF_CONVO]: sid });
    assert.equal(out["x-bili-pf-count"], "2");
    assert.equal(out["x-bili-pf-tail-ids"], "e5f6a7b8", "K=2 ⇒ anchor element 1 + new elements");
});

test("omp watermark: a misaligned branch CLEARS the channel list (count-only)", async () => {
    __resetIncrementalClientForTests();
    __resetOmpIncrementalForTests();
    const sid = "omp-pf-misaligned";

    // Prove the list lands first, then break alignment and expect the next
    // request to wipe it rather than ride a stale one.
    stashHint(sid, [msgEntry("e1a2b3c4", "user", "hello")]);
    await convert(sid, [wire("user", "hello")]);
    pfLearnStamp({ [PF_CONVO]: sid }, 200, new Headers({ "x-bili-pf-seq": "1" }));
    assert.equal(pfRequestHeaders({ [PF_CONVO]: sid })["x-bili-pf-tail-ids"], "e1a2b3c4", "first turn proves capture landed");

    stashHint(sid, [msgEntry("e1a2b3c4", "user", "hello"), msgEntry("e9c0d1e2", "user", "WRONG role order")]);
    await convert(sid, [wire("user", "hello"), wire("assistant", "edited reply")]);
    const out = pfRequestHeaders({ [PF_CONVO]: sid });
    assert.deepEqual(out, { "x-bili-pf-count": "1" }, "failed alignment clears the stored list — count-only, never a stale slice");
});

// ── wire-shape authority: omp egress picks its format per model (#2583), so
//    an openai-wire session (tool_calls / role:"tool") is NOT captured by the
//    fetch layer — the shared before_provider_request resolver owns that id
//    channel, and a fetch-layer clear would erase its working list. ──

const oaiEntry = (id: string, role: string) => ({ type: "message", id, message: { role, content: [{ type: "text", text: "x" }] }, timestamp: "2026-10-24T00:00:00.000Z" });
const OAI_TOOL_TURN = [
    { role: "user", content: "what time is it" },
    { role: "assistant", content: "", tool_calls: [{ id: "call_1", type: "function", function: { name: "clock", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "call_1", content: "12:00" },
];

test("omp watermark: an OPENAI-shaped turn is NOT captured by the fetch layer", async () => {
    __resetIncrementalClientForTests();
    __resetOmpIncrementalForTests();
    const sid = "omp-pf-openai-wire";
    assert.equal(wireMessagesLookAnthropic(OAI_TOOL_TURN), false, "fixture is genuinely non-anthropic");

    stashHint(sid, [oaiEntry("a1b2c3d4", "user"), oaiEntry("b2c3d4e5", "assistant"), oaiEntry("c3d4e5f6", "tool")]);
    await convert(sid, structuredClone(OAI_TOOL_TURN));
    pfLearnStamp({ [PF_CONVO]: sid }, 200, new Headers({ "x-bili-pf-seq": "3" }));
    assert.deepEqual(pfRequestHeaders({ [PF_CONVO]: sid }), { "x-bili-pf-count": "3" }, "no fetch-layer capture for this shape — count-only until the shared hook lands a list");
});

test("omp watermark: an openai-shaped turn neither lands nor clears (no fetch-layer clobber)", async () => {
    __resetIncrementalClientForTests();
    __resetOmpIncrementalForTests();
    const sid = "omp-pf-openai-mismatch";

    // An anthropic-aligned turn first so a list is on file…
    stashHint(sid, [msgEntry("a1b2c3d4", "user", "hello")]);
    await convert(sid, [wire("user", "hello")]);
    pfLearnStamp({ [PF_CONVO]: sid }, 200, new Headers({ "x-bili-pf-seq": "1" }));
    assert.equal(pfRequestHeaders({ [PF_CONVO]: sid })["x-bili-pf-tail-ids"], "a1b2c3d4", "first turn proves capture landed");

    // …then a genuinely-openai turn whose host-internal roles do not pair up:
    // the fetch layer must leave the stored list UNTOUCHED — clearing here
    // would erase the shared before_provider_request resolver's working list
    // for the same conversation id.
    stashHint(sid, [oaiEntry("a1b2c3d4", "user"), oaiEntry("b2c3d4e5", "assistant"), oaiEntry("c9d8e7f6", "WRONG ROLE")]);
    await convert(sid, structuredClone(OAI_TOOL_TURN));
    const out = pfRequestHeaders({ [PF_CONVO]: sid });
    assert.deepEqual(out, { "x-bili-pf-count": "1", "x-bili-pf-tail-ids": "a1b2c3d4" }, "the anthropic-landed list survives the openai turn intact — no fetch-layer clobber");
});
