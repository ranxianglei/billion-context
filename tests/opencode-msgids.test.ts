// #4491 host wiring (opencode) — msgIds on incremental-lane turns.
//
// Stakes (all unit-level over the two seams the wiring owns, harness shaped
// like tests/opencode-incremental.test.ts):
//   1. ids flow end to end: the V1 `experimental.chat.messages.transform`
//      harvest lands on the planned turn body aligned 1:1 with the wire
//      messages — seed carries the full list, the post-ack delta carries
//      only the delta's ids (sliced in lockstep with the messages);
//   2. all-or-nothing: one message without a usable id (or with a part that
//      cannot be proven to lower 1:1) drops the whole msgIds field;
//   3. V2 shape — the dispatch fires with no V1 hook ever having run
//      (http.request sees only the wire) → no msgIds field, degrade safe.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

process.env.NODE_TEST_CONTEXT = "1";

const { maybeIncrementalOpencode, opencodeIncrementalOnResponse, __resetOpencodeIncrementalForTests, createV1ServerHooks } = await import("../src/agent/opencode-native.ts");
const { __resetIncrementalClientForTests } = await import("../src/agent/incremental-client.ts");
const { __resetOpencodeMsgIdsForTests, harvestOpencodeMsgIds, deriveOpencodeEntry, alignedMsgIdsForOpenAiWire, alignedMsgIdsForGoogleWire, alignedMsgIdsForResponsesWire, alignedMsgIdsForWireAuto } = await import("../src/agent/opencode-msgids.ts");
const { envelopeWireEntries } = await import("../src/agent/envelope-attach.ts");
import type { V2HttpRequestEvent, V2State } from "../src/agent/opencode-v2.ts";

const MODEL_URL = "https://api.anthropic.com/v1/messages";

async function fakeLane(): Promise<{ base: string; close: () => Promise<void> }> {
    const srv = createServer((req, res) => {
        if (req.method === "GET" && req.url === "/__bili/plugin/turn") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: true, protocol: 1, feature: "pluginIncrementalTurns", enabled: true, storage: "unified" }));
            return;
        }
        res.writeHead(404); res.end("{}");
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const { port } = srv.address() as AddressInfo;
    return { base: `http://127.0.0.1:${port}`, close: () => new Promise<void>((r) => srv.close(() => r())) };
}

function fakeEvent(body: unknown, sid: string): { e: V2HttpRequestEvent; url: string } {
    const req = new Request(MODEL_URL, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer sk-test" },
        body: JSON.stringify(body),
    });
    const e = { request: req, sessionID: sid } as unknown as V2HttpRequestEvent;
    return { e, url: req.url };
}

function state(base: string): V2State {
    return { proxyBase: base } as unknown as V2State;
}

/** The outgoing headers of a swapped Request, normalized exactly like
 *  native-intercept's outgoingHeadersOf does for a Request-object input. */
function headersOf(req: Request): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, v] of req.headers) out[k.toLowerCase()] = v;
    return out;
}

async function plannedBody(e: V2HttpRequestEvent): Promise<Record<string, unknown>> {
    return JSON.parse(await (e.request as Request).clone().json().then((j) => JSON.stringify(j))) as Record<string, unknown>;
}

/** opencode 1.x messages.transform fire: host messages {info, parts}. */
function hostMessage(id: string, role: "user" | "assistant", text: string, sid: string): { info: { id: string; role: string; sessionID: string }; parts: unknown[] } {
    return { info: { id, role, sessionID: sid }, parts: [{ type: "text", text }] };
}

const wmsg = (role: string, text: string) => ({ role, content: [{ type: "text", text }] });

const lanes: { close: () => Promise<void> }[] = [];
after(async () => {
    for (const l of lanes) await l.close();
    __resetIncrementalClientForTests();
    __resetOpencodeIncrementalForTests();
    __resetOpencodeMsgIdsForTests();
});

test("opencode msgids: V1 harvest rides the turn body 1:1 — seed full, delta sliced", async () => {
    __resetIncrementalClientForTests();
    __resetOpencodeIncrementalForTests();
    __resetOpencodeMsgIdsForTests();
    const lane = await fakeLane();
    lanes.push(lane);
    const s = state(lane.base);
    const hooks = createV1ServerHooks(() => lane.base, {}, {});

    const sid = "ses_msgid_1";
    await hooks["experimental.chat.messages.transform"]?.({}, { messages: [hostMessage("msg_u1", "user", "hello", sid)] });
    const t1 = fakeEvent({ model: "claude-test", max_tokens: 512, system: "be terse", messages: [wmsg("user", "hello")] }, sid);
    await maybeIncrementalOpencode(t1.e, s);
    const body1 = await plannedBody(t1.e);
    assert.equal((body1.messages as unknown[]).length, 1, "seed swap happened");
    assert.deepEqual(body1.msgIds, ["msg_u1"], "seed carries the harvested id aligned 1:1 with the wire message");
    assert.equal((t1.e.request as Request).headers.get("x-bili-plugin-turn"), "1", "marker still stamped");

    opencodeIncrementalOnResponse(t1.url, new Response("{}", { status: 200, headers: { "x-bili-applied-seq": "1" } }), headersOf(t1.e.request as Request));

    // next turn: the host re-fires the transform with the settled history —
    // the streaming-settled assistant arrives under its own id
    await hooks["experimental.chat.messages.transform"]?.({}, { messages: [
        hostMessage("msg_u1", "user", "hello", sid),
        hostMessage("msg_a1", "assistant", "hi there", sid),
        hostMessage("msg_u2", "user", "next", sid),
    ] });
    const t2 = fakeEvent({ model: "claude-test", max_tokens: 512, system: "be terse", messages: [wmsg("user", "hello"), wmsg("assistant", "hi there"), wmsg("user", "next")] }, sid);
    await maybeIncrementalOpencode(t2.e, s);
    const body2 = await plannedBody(t2.e);
    assert.equal((body2.messages as unknown[]).length, 2, "delta turn rides only the suffix");
    assert.deepEqual(body2.msgIds, ["msg_a1", "msg_u2"], "delta msgIds sliced in lockstep with the delta messages");
});

test("opencode msgids: one unusable message drops the whole field (all-or-nothing)", async () => {
    __resetIncrementalClientForTests();
    __resetOpencodeIncrementalForTests();
    __resetOpencodeMsgIdsForTests();
    const lane = await fakeLane();
    lanes.push(lane);
    const s = state(lane.base);
    const hooks = createV1ServerHooks(() => lane.base, {}, {});
    const sid = "ses_msgid_2";

    // a message without a host id → no msgIds at all (never mis-align)
    await hooks["experimental.chat.messages.transform"]?.({}, { messages: [
        hostMessage("msg_u1", "user", "hello", sid),
        { info: { role: "assistant", sessionID: sid }, parts: [{ type: "text", text: "hi" }] },
        hostMessage("msg_u2", "user", "next", sid),
    ] });
    const t1 = fakeEvent({ model: "claude-test", max_tokens: 512, messages: [wmsg("user", "hello"), wmsg("assistant", "hi"), wmsg("user", "next")] }, sid);
    await maybeIncrementalOpencode(t1.e, s);
    const body1 = await plannedBody(t1.e);
    assert.equal((body1.messages as unknown[]).length, 3, "seed swap happened");
    assert.equal("msgIds" in body1, false, "a missing id drops the field for the whole turn");

    // a tool-bearing part cannot be proven to lower 1:1 → same degradation
    const sid2 = "ses_msgid_2b";
    await hooks["experimental.chat.messages.transform"]?.({}, { messages: [
        hostMessage("msg_t1", "assistant", "calling", sid2),
        { info: { id: "msg_t2", role: "assistant", sessionID: sid2 }, parts: [{ type: "tool", tool: "bash", state: {} }] },
    ] });
    const t2 = fakeEvent({ model: "claude-test", max_tokens: 512, messages: [wmsg("assistant", "calling"), { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: "out" }] }] }, sid2);
    await maybeIncrementalOpencode(t2.e, s);
    const body2 = await plannedBody(t2.e);
    assert.equal("msgIds" in body2, false, "non-text parts degrade the turn to content-derived identities");
});

test("opencode msgids: V2 shape (no V1 hook fired) carries no msgIds — degrade safe", async () => {
    __resetIncrementalClientForTests();
    __resetOpencodeIncrementalForTests();
    __resetOpencodeMsgIdsForTests();
    const lane = await fakeLane();
    lanes.push(lane);
    const s = state(lane.base);
    const sid = "ses_msgid_3";

    // http.request sees only the wire: no harvest exists for this session
    const msgs1 = [{ role: "user", content: "hello opencode" }];
    const t1 = fakeEvent({ model: "claude-test", max_tokens: 512, system: "be terse", messages: msgs1 }, sid);
    await maybeIncrementalOpencode(t1.e, s);
    const body1 = await plannedBody(t1.e);
    assert.equal((body1.messages as unknown[]).length, 1, "seed swap happened");
    assert.equal("msgIds" in body1, false, "V2-shaped seed carries no msgIds");

    opencodeIncrementalOnResponse(t1.url, new Response("{}", { status: 200, headers: { "x-bili-applied-seq": "1" } }), headersOf(t1.e.request as Request));

    const msgs2 = [...msgs1, { role: "assistant", content: "hi" }, { role: "user", content: "next" }];
    const t2 = fakeEvent({ model: "claude-test", max_tokens: 512, system: "be terse", messages: msgs2 }, sid);
    await maybeIncrementalOpencode(t2.e, s);
    const body2 = await plannedBody(t2.e);
    assert.equal((body2.messages as unknown[]).length, 2, "delta planned");
    assert.equal("msgIds" in body2, false, "V2-shaped delta carries no msgIds either");
});

test("opencode msgids: content drift between harvest still rides its positionally-harvested id (JUST SEND)", async () => {
    __resetIncrementalClientForTests();
    __resetOpencodeIncrementalForTests();
    __resetOpencodeMsgIdsForTests();
    const lane = await fakeLane();
    lanes.push(lane);
    const s = state(lane.base);
    const hooks = createV1ServerHooks(() => lane.base, {}, {});
    const sid = "ses_msgid_4";

    // the wire text differs from the harvested parts → ids would mis-align
    await hooks["experimental.chat.messages.transform"]?.({}, { messages: [hostMessage("msg_u1", "user", "hello", sid)] });
    const t1 = fakeEvent({ model: "claude-test", max_tokens: 512, messages: [wmsg("user", "hello EDITED")] }, sid);
    await maybeIncrementalOpencode(t1.e, s);
    const body1 = await plannedBody(t1.e);
    assert.equal((body1.messages as unknown[]).length, 1, "seed swap happened");
    assert.deepEqual(body1.msgIds, ["msg_u1"], "JUST SEND: drifted content still rides its positionally-harvested id (same count/order) — the server validates");
    opencodeIncrementalOnResponse(t1.url, new Response("{}", { status: 200, headers: { "x-bili-applied-seq": "1" } }), headersOf(t1.e.request as Request));

    // cache_control on the wire is transport-only — alignment must survive it
    const sid2 = "ses_msgid_4b";
    await hooks["experimental.chat.messages.transform"]?.({}, { messages: [hostMessage("msg_c1", "user", "cached", sid2)] });
    const t2 = fakeEvent({ model: "claude-test", max_tokens: 512, messages: [{ role: "user", content: [{ type: "text", text: "cached", cache_control: { type: "ephemeral" } }] }] }, sid2);
    await maybeIncrementalOpencode(t2.e, s);
    const body2 = await plannedBody(t2.e);
    assert.deepEqual(body2.msgIds, ["msg_c1"], "cache_control markers do not break the 1:1 proof");
});

test("opencode msgids: a single-flight-blocked turn does not burn its ids (#4491/#3378)", async () => {
    __resetIncrementalClientForTests();
    __resetOpencodeIncrementalForTests();
    __resetOpencodeMsgIdsForTests();
    const lane = await fakeLane();
    lanes.push(lane);
    const s = state(lane.base);
    const hooks = createV1ServerHooks(() => lane.base, {}, {});

    const sid = "ses_guard_burn";
    await hooks["experimental.chat.messages.transform"]?.({}, { messages: [hostMessage("msg_u1", "user", "hello", sid)] });
    const t1 = fakeEvent({ model: "claude-test", max_tokens: 512, system: "be terse", messages: [wmsg("user", "hello")] }, sid);
    await maybeIncrementalOpencode(t1.e, s);
    assert.equal((t1.e.request as Request).headers.get("x-bili-plugin-turn"), "1", "seed converted, left UN-acked");

    // While the seed is still pending, the next turn hits the single-flight
    // guard: the request must ride the normal pipeline untouched — and the
    // blocked attempt must NOT claim this turn's ids.
    await hooks["experimental.chat.messages.transform"]?.({}, { messages: [
        hostMessage("msg_u1", "user", "hello", sid),
        hostMessage("msg_a1", "assistant", "hi there", sid),
        hostMessage("msg_u2", "user", "next", sid),
    ] });
    const wire2 = { model: "claude-test", max_tokens: 512, system: "be terse", messages: [wmsg("user", "hello"), wmsg("assistant", "hi there"), wmsg("user", "next")] };
    const t2b = fakeEvent(wire2, sid);
    await maybeIncrementalOpencode(t2b.e, s);
    assert.equal((t2b.e.request as Request).headers.get("x-bili-plugin-turn"), null, "guard: blocked attempt rides the normal pipeline");
    assert.deepEqual(await plannedBody(t2b.e), JSON.parse(JSON.stringify(wire2)), "body untouched by the blocked attempt");

    // The seed acks; the host retries the same turn — the delta ids must
    // still ride (a burned claim would silently drop the whole field).
    opencodeIncrementalOnResponse(t1.url, new Response("{}", { status: 200, headers: { "x-bili-applied-seq": "1" } }), headersOf(t1.e.request as Request));
    const t2 = fakeEvent(wire2, sid);
    await maybeIncrementalOpencode(t2.e, s);
    const body2 = await plannedBody(t2.e);
    assert.deepEqual(body2.msgIds, ["msg_a1", "msg_u2"], "blocked attempt did not burn the delta ids");
});

// ── #5743 redo: REAL host ids from both seams (V2 "context" event shapes,
// tool sessions, the #5741 repeated-prompt scenario). The host message
// shapes below mirror live 2.0.4 captures (anthropic provider): role
// user/assistant/tool, content parts text / tool-call / tool-result.

function ctxMessage(id: string, role: string, content: unknown[]): { id: string; role: string; content: unknown[] } {
    return { id, role, content };
}

/** Simulate one `ctx.session.hook("context")` fire (V2 seam). */
function fireContext(sid: string, messages: unknown[]): void {
    harvestOpencodeMsgIds(sid, messages);
}

test("opencode msgids: V2 context seam carries real ids through a TOOL session", async () => {
    __resetIncrementalClientForTests();
    __resetOpencodeIncrementalForTests();
    __resetOpencodeMsgIdsForTests();
    const lane = await fakeLane();
    lanes.push(lane);
    const s = state(lane.base);
    const sid = "ses_v2ctx_1";

    // Turn 1: user asks, assistant calls read(), the result comes back as a
    // host role-"tool" message carrying an ERROR result.
    fireContext(sid, [
        ctxMessage("msg_vu1", "user", [{ type: "text", text: "read README.md" }]),
    ]);
    const t1 = fakeEvent({ model: "claude-test", max_tokens: 512, system: "be terse", messages: [
        { role: "user", content: [{ type: "text", text: "read README.md" }] },
        { role: "assistant", content: [
            { type: "text", text: "Reading." },
            { type: "tool_use", id: "toolu_1", name: "read", input: { path: "README.md" }, cache_control: { type: "ephemeral" } },
        ] },
        { role: "user", content: [
            { type: "tool_result", tool_use_id: "toolu_1", content: "{\"error\":{}}", is_error: true, cache_control: { type: "ephemeral" } },
        ] },
    ] }, sid);
    // NOTE: fired BEFORE the request assembled — order inside the handler:
    // context first, http.request after; the seed below replans against this
    // latest fire exactly like the live hook does.
    fireContext(sid, [
        ctxMessage("msg_vu1", "user", [{ type: "text", text: "read README.md" }]),
        ctxMessage("msg_va1", "assistant", [
            { type: "text", text: "Reading." },
            { type: "tool-call", id: "toolu_1", name: "read", input: { path: "README.md" }, providerExecuted: false },
        ]),
        ctxMessage("msg_vt1", "tool", [
            { type: "tool-result", id: "toolu_1", name: "read", result: { type: "error", value: { error: {} } }, providerExecuted: false },
        ]),
    ]);
    await maybeIncrementalOpencode(t1.e, s);
    const body1 = await plannedBody(t1.e);
    assert.deepEqual(body1.msgIds, ["msg_vu1", "msg_va1", "msg_vt1"],
        "seed rides REAL host ids — text, tool-call (assistant), tool-result (host role \"tool\" normalized to wire \"user\"); error flag matched via is_error");

    opencodeIncrementalOnResponse(t1.url, new Response("{}", { status: 200, headers: { "x-bili-applied-seq": "1" } }), headersOf(t1.e.request as Request));

    // Turn 2: assistant settles on text; the delta must carry exactly its
    // own fresh id, sliced in lockstep with the suffix messages.
    fireContext(sid, [
        ctxMessage("msg_vu1", "user", [{ type: "text", text: "read README.md" }]),
        ctxMessage("msg_va1", "assistant", [
            { type: "text", text: "Reading." },
            { type: "tool-call", id: "toolu_1", name: "read", input: { path: "README.md" }, providerExecuted: false },
        ]),
        ctxMessage("msg_vt1", "tool", [
            { type: "tool-result", id: "toolu_1", name: "read", result: { type: "error", value: { error: {} } }, providerExecuted: false },
        ]),
        ctxMessage("msg_va2", "assistant", [{ type: "text", text: "It failed: missing file." }]),
        ctxMessage("msg_vu2", "user", [{ type: "text", text: "ok thanks" }]),
    ]);
    const t2 = fakeEvent({ model: "claude-test", max_tokens: 512, system: "be terse", messages: [
        { role: "user", content: [{ type: "text", text: "read README.md" }] },
        { role: "assistant", content: [
            { type: "text", text: "Reading." },
            { type: "tool_use", id: "toolu_1", name: "read", input: { path: "README.md" }, cache_control: { type: "ephemeral" } },
        ] },
        { role: "user", content: [
            { type: "tool_result", tool_use_id: "toolu_1", content: "{\"error\":{}}", is_error: true, cache_control: { type: "ephemeral" } },
        ] },
        { role: "assistant", content: [{ type: "text", text: "It failed: missing file." }] },
        { role: "user", content: [{ type: "text", text: "ok thanks" }] },
    ] }, sid);
    await maybeIncrementalOpencode(t2.e, s);
    const body2 = await plannedBody(t2.e);
    assert.equal((body2.messages as unknown[]).length, 2, "delta rides only the suffix");
    assert.deepEqual(body2.msgIds, ["msg_va2", "msg_vu2"], "delta rides ONLY the fresh host ids");
});

test("opencode msgids: #5741 repeated-prompt turns get DISTINCT real ids", async () => {
    __resetIncrementalClientForTests();
    __resetOpencodeIncrementalForTests();
    __resetOpencodeMsgIdsForTests();
    const lane = await fakeLane();
    lanes.push(lane);
    const s = state(lane.base);
    const sid = "ses_repeat_1";

    // Turn 1: prompt "go" → ids r1/a1.
    fireContext(sid, [ctxMessage("msg_r1", "user", [{ type: "text", text: "go" }])]);
    const w1 = { model: "claude-test", max_tokens: 512, system: "s", messages: [{ role: "user", content: [{ type: "text", text: "go" }] }] };
    const t1 = fakeEvent(w1, sid);
    await maybeIncrementalOpencode(t1.e, s);
    assert.deepEqual((await plannedBody(t1.e)).msgIds, ["msg_r1"]);
    opencodeIncrementalOnResponse(t1.url, new Response("{}", { status: 200, headers: { "x-bili-applied-seq": "1" } }), headersOf(t1.e.request as Request));

    // Turn 2: the BYTE-IDENTICAL prompt resends — opencode mints a FRESH id
    // for it. With derived content hashes both occurrences would collide;
    // the client must vouch the SECOND id so the lane pins a second row.
    fireContext(sid, [
        ctxMessage("msg_r1", "user", [{ type: "text", text: "go" }]),
        ctxMessage("msg_a1", "assistant", [{ type: "text", text: "done" }]),
        ctxMessage("msg_r2", "user", [{ type: "text", text: "go" }]),
    ]);
    const t2 = fakeEvent({ model: "claude-test", max_tokens: 512, system: "s", messages: [
        { role: "user", content: [{ type: "text", text: "go" }] },
        { role: "assistant", content: [{ type: "text", text: "done" }] },
        { role: "user", content: [{ type: "text", text: "go" }] },
    ] }, sid);
    await maybeIncrementalOpencode(t2.e, s);
    const body2 = await plannedBody(t2.e);
    assert.equal((body2.messages as unknown[]).length, 2,
        "delta covers the acked prompt's reply plus the repeated prompt itself");
    assert.deepEqual(body2.msgIds, ["msg_a1", "msg_r2"],
        "the repeated prompt vouches its OWN fresh id (msg_r2) — never collides with the pinned msg_r1 row");
});

test("opencode msgids: reasoning↔thinking aligns; noise parts skip; unknown parts degrade", async () => {
    __resetIncrementalClientForTests();
    __resetOpencodeIncrementalForTests();
    __resetOpencodeMsgIdsForTests();
    const lane = await fakeLane();
    lanes.push(lane);
    const s = state(lane.base);

    // reasoning part ↔ thinking block; v1 bookkeeping parts carry no wire block
    const sid = "ses_think_1";
    fireContext(sid, [
        ctxMessage("msg_h1", "assistant", [
            { type: "reasoning", text: "hmm…" },
            { type: "text", text: "answer" },
        ]),
    ]);
    let t = fakeEvent({ model: "claude-test", max_tokens: 512, messages: [
        { role: "assistant", content: [
            { type: "thinking", thinking: "hmm…", signature: "sig" },
            { type: "text", text: "answer" },
        ] },
    ] }, sid);
    await maybeIncrementalOpencode(t.e, s);
    assert.deepEqual((await plannedBody(t.e)).msgIds, ["msg_h1"], "reasoning part proves onto the thinking block positionally");

    // an UNRECOGNIZED part type must drop the field (never guess)
    const sid2 = "ses_unknown_1";
    fireContext(sid2, [
        ctxMessage("msg_k1", "user", [{ type: "source-url", url: "https://example.com" }]),
    ]);
    const t2 = fakeEvent({ model: "claude-test", max_tokens: 512, messages: [
        { role: "user", content: [{ type: "text", text: "whatever" }] },
    ] }, sid2);
    await maybeIncrementalOpencode(t2.e, s);
    assert.equal("msgIds" in (await plannedBody(t2.e)), false, "unknown part types degrade to content-derived identities");

    // duplicate ids drop the whole field even when every position otherwise aligns
    const sid3 = "ses_dup_1";
    fireContext(sid3, [
        ctxMessage("msg_d1", "user", [{ type: "text", text: "a" }]),
        ctxMessage("msg_d1", "assistant", [{ type: "text", text: "b" }]),
    ]);
    const t3 = fakeEvent({ model: "claude-test", max_tokens: 512, messages: [
        { role: "user", content: [{ type: "text", text: "a" }] },
        { role: "assistant", content: [{ type: "text", text: "b" }] },
    ] }, sid3);
    await maybeIncrementalOpencode(t3.e, s);
    assert.equal("msgIds" in (await plannedBody(t3.e)), false, "duplicate ids can never ride");
});

test("opencode msgids: deriveOpencodeEntry unit-level normalization", () => {
    const e1 = deriveOpencodeEntry(ctxMessage("msg_x1", "tool", [
        { type: "tool-result", id: "toolu_9", name: "bash", result: { type: "error", value: "boom" }, providerExecuted: false },
    ]));
    assert.equal(e1.shape?.role, "user", "host role \"tool\" normalizes to wire \"user\"");
    assert.deepEqual(e1.shape?.toks, [`r\u0000toolu_9\u00001`], "tool-result anchored by id + error flag");

    const e2 = deriveOpencodeEntry({ info: { id: "msg_y1", role: "assistant", sessionID: "s" }, parts: [
        { type: "step-start" },
        { type: "text", text: "hi" },
        { type: "tool", tool: "bash", callID: "call_7", state: { status: "running" } },
        { type: "snapshot", snapshot: "abc" },
    ] });
    assert.deepEqual(e2.shape?.toks, [`t\u0000hi`, `c\u0000call_7\u0000bash`], "v1 bookkeeping parts (step-start/snapshot) skip; tool part anchors by callID+name");

    assert.equal(deriveOpencodeEntry({ info: { role: "system" }, parts: [] }).shape, null, "non-conversation roles poison the entry only");
    assert.equal(deriveOpencodeEntry({ id: "not-a-host-id", role: "user", content: [] }).id, "not-a-host-id", "a foreign-shaped id rides verbatim (JUST SEND — the client does not filter id shape; the SERVER decides)");
});

// ── openai-wire alignment (envelope seam — opencode-v2.ts maybeAttachEnvelope).
// The gate's opencode2 lane rides an openai-compatible provider, so the
// envelope path must prove harvested host ids onto an OPENAI-WIRE messages
// array: leading system/developer run skipped (hoisted out of the id space),
// assistant tool_calls anchored by id+name, tool messages paired with the
// harvest's `tool`→`user` normalization and matched on the call-id anchor.

test("opencode msgids: openai wire proves harvested ids (system skipped, tool session)", () => {
    __resetOpencodeMsgIdsForTests();
    const sid = "ses_oai_1";
    fireContext(sid, [
        ctxMessage("msg_ou1", "user", [{ type: "text", text: "read README" }]),
        ctxMessage("msg_oa1", "assistant", [
            { type: "text", text: "Reading." },
            { type: "tool-call", id: "call_1", name: "read", input: { path: "README" }, providerExecuted: false },
        ]),
        ctxMessage("msg_ot1", "tool", [
            { type: "tool-result", id: "call_1", name: "read", result: { type: "text", value: "file contents" }, providerExecuted: false },
        ]),
    ]);
    const wire = [
        { role: "system", content: "be terse" },
        { role: "user", content: [{ type: "text", text: "read README" }] },
        { role: "assistant", content: [{ type: "text", text: "Reading." }], tool_calls: [{ id: "call_1", type: "function", function: { name: "read", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "call_1", content: "file contents" },
    ];
    assert.deepEqual(alignedMsgIdsForOpenAiWire(sid, wire), ["msg_ou1", "msg_oa1", "msg_ot1"],
        "leading system skipped; assistant tool_calls anchored by id+name; tool message pairs with the tool→user harvest entry via the call-id anchor");
});

// ── whole-tool-group msgid inheritance (#8696 follow-up, owner ruling
// 2026-12-15). In the REAL opencode V2 runtime the tool-result message is the
// assistant's tool_call rendered back and carries NO host id of its own
// (id === "") — the fixture above idealizes it with "msg_ot1". The harvest
// must join the id-less tool result to the assistant that issued the call so
// the whole group shares one msgid; that is what removes the "" envelope
// anchor #8696 had to paper over with a create fallback.

test("opencode msgids: an id-less tool result inherits the owning assistant's msgid (whole group shares one id)", () => {
    __resetOpencodeMsgIdsForTests();
    const sid = "ses_oai_inherit";
    fireContext(sid, [
        ctxMessage("msg_ou1", "user", [{ type: "text", text: "read README" }]),
        ctxMessage("msg_oa1", "assistant", [
            { type: "text", text: "Reading." },
            { type: "tool-call", id: "call_1", name: "read", input: { path: "README" }, providerExecuted: false },
        ]),
        ctxMessage("", "tool", [
            { type: "tool-result", id: "call_1", name: "read", result: { type: "text", value: "file contents" }, providerExecuted: false },
        ]),
    ]);
    const wire = [
        { role: "system", content: "be terse" },
        { role: "user", content: [{ type: "text", text: "read README" }] },
        { role: "assistant", content: [{ type: "text", text: "Reading." }], tool_calls: [{ id: "call_1", type: "function", function: { name: "read", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "call_1", content: "file contents" },
    ];
    assert.deepEqual(alignedMsgIdsForOpenAiWire(sid, wire), ["msg_ou1", "msg_oa1", "msg_oa1"],
        "the id-less tool result reuses the assistant's msgid — the whole tool group shares one id (the within-group duplicate is the server's call)");
});

test("opencode msgids: every id-less tool result in one call group inherits the same assistant msgid", () => {
    __resetOpencodeMsgIdsForTests();
    const sid = "ses_oai_multi";
    fireContext(sid, [
        ctxMessage("msg_ou1", "user", [{ type: "text", text: "read both" }]),
        ctxMessage("msg_oa1", "assistant", [
            { type: "tool-call", id: "call_1", name: "read", input: { path: "A" }, providerExecuted: false },
            { type: "tool-call", id: "call_2", name: "read", input: { path: "B" }, providerExecuted: false },
        ]),
        ctxMessage("", "tool", [
            { type: "tool-result", id: "call_1", name: "read", result: { type: "text", value: "A" }, providerExecuted: false },
        ]),
        ctxMessage("", "tool", [
            { type: "tool-result", id: "call_2", name: "read", result: { type: "text", value: "B" }, providerExecuted: false },
        ]),
    ]);
    assert.deepEqual(alignedMsgIdsForOpenAiWire(sid, [
        { role: "user", content: "read both" },
        { role: "assistant", content: "", tool_calls: [{ id: "call_1", type: "function", function: { name: "read", arguments: "{}" } }, { id: "call_2", type: "function", function: { name: "read", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "call_1", content: "A" },
        { role: "tool", tool_call_id: "call_2", content: "B" },
    ]), ["msg_ou1", "msg_oa1", "msg_oa1", "msg_oa1"],
        "both id-less tool results inherit the one assistant msgid — the field reproduction's [user, assistant, \"\", \"\"] now rides [msg_u, msg_a, msg_a, msg_a]");
});

test("opencode msgids: a tool result that already has its own id keeps it (inheritance never overwrites)", () => {
    __resetOpencodeMsgIdsForTests();
    const sid = "ses_oai_keep";
    fireContext(sid, [
        ctxMessage("msg_ou1", "user", [{ type: "text", text: "read README" }]),
        ctxMessage("msg_oa1", "assistant", [
            { type: "tool-call", id: "call_1", name: "read", input: { path: "README" }, providerExecuted: false },
        ]),
        ctxMessage("msg_ot1", "tool", [
            { type: "tool-result", id: "call_1", name: "read", result: { type: "text", value: "file contents" }, providerExecuted: false },
        ]),
    ]);
    assert.deepEqual(alignedMsgIdsForOpenAiWire(sid, [{ role: "user", content: "read README" }]), ["msg_ou1", "msg_oa1", "msg_ot1"],
        "a tool result with its own id is never overwritten by the assistant's (JUST SEND rides all three harvested ids)");
});

test("opencode msgids: an id-less tool result whose call chain is unprovable stays \"\" (graceful — the server decides)", () => {
    __resetOpencodeMsgIdsForTests();
    const sid = "ses_oai_nochain";
    // The tool result references a call id no assistant in this conversation
    // issued (foreign/unknown) — the join fails, so the entry stays "" exactly
    // as before; the server's pin then degrades that turn (never a crash).
    fireContext(sid, [
        ctxMessage("msg_ou1", "user", [{ type: "text", text: "go" }]),
        ctxMessage("", "tool", [
            { type: "tool-result", id: "call_unknown", name: "read", result: { type: "text", value: "x" }, providerExecuted: false },
        ]),
    ]);
    assert.deepEqual(alignedMsgIdsForOpenAiWire(sid, [{ role: "user", content: "go" }]), ["msg_ou1", ""],
        "an unprovable call-id chain falls back to \"\" (no inheritance) — the client never guesses a join");
});

test("opencode msgids: openai wire — drift, count mismatch, and duplicate ids all ride (JUST SEND — the client sends the ids it harvested as-is; pairing and validity are the server's call)", () => {
    __resetOpencodeMsgIdsForTests();
    const sid = "ses_oai_2";
    fireContext(sid, [ctxMessage("msg_ou1", "user", [{ type: "text", text: "hello" }])]);
    // wire text differs from the harvest → still rides its positionally-harvested id (no content proof)
    assert.deepEqual(alignedMsgIdsForOpenAiWire(sid, [{ role: "user", content: [{ type: "text", text: "hello EDITED" }] }]), ["msg_ou1"]);
    // count mismatch rides too — the client sends the ids it harvested; it does
    // not pre-validate that the two lists line up (owner principle: just send).
    assert.deepEqual(alignedMsgIdsForOpenAiWire(sid, [
        { role: "user", content: "hello" },
        { role: "assistant", content: "extra" },
    ]), ["msg_ou1"], "count mismatch rides — the client does not pre-validate pairing");
    // duplicate ids ride verbatim — the server validates (no client-side duplicate rejection)
    fireContext(sid, [
        ctxMessage("msg_dup", "user", [{ type: "text", text: "a" }]),
        ctxMessage("msg_dup", "assistant", [{ type: "text", text: "b" }]),
    ]);
    assert.deepEqual(alignedMsgIdsForOpenAiWire(sid, [
        { role: "user", content: "a" },
        { role: "assistant", content: "b" },
    ]), ["msg_dup", "msg_dup"], "duplicate ids ride verbatim — the server validates");
});

test("opencode msgids: alignedMsgIdsForWireAuto entry point (openai + google payloads)", () => {
    __resetOpencodeMsgIdsForTests();
    const sid = "ses_auto_1";
    fireContext(sid, [ctxMessage("msg_au1", "user", [{ type: "text", text: "hi" }])]);
    assert.deepEqual(alignedMsgIdsForWireAuto(sid, { messages: [{ role: "user", content: "hi" }] }), ["msg_au1"],
        "an openai-shaped payload proves its harvested ids through the auto entry point");
    assert.deepEqual(alignedMsgIdsForWireAuto(sid, { contents: [{ role: "user", parts: [{ text: "hi" }] }] }), ["msg_au1"],
        "a google-shaped payload (contents) lowers its harvested ids through the auto entry point (JUST SEND)");
    assert.equal(alignedMsgIdsForWireAuto(sid, { model: "x" }), undefined, "a payload with no conversation array rides without ids");
});

test("opencode msgids: google wire lowers harvested ids onto contents (JUST SEND — system rides systemInstruction, never contents)", () => {
    __resetOpencodeMsgIdsForTests();
    const sid = "ses_google_1";
    fireContext(sid, [
        ctxMessage("msg_gu1", "user", [{ type: "text", text: "read README" }]),
        ctxMessage("msg_ga1", "assistant", [
            { type: "text", text: "Reading." },
            { type: "tool-call", id: "call_1", name: "read", input: { path: "README" }, providerExecuted: false },
        ]),
    ]);
    // google wire: `contents` carries the conversation; the system prompt rides
    // the top-level `systemInstruction` and NEVER appears in `contents`.
    const contents = [
        { role: "user", parts: [{ text: "read README" }] },
        { role: "model", parts: [{ text: "Reading." }] },
    ];
    assert.deepEqual(alignedMsgIdsForGoogleWire(sid, contents), ["msg_gu1", "msg_ga1"],
        "google contents lowers to the harvested ids verbatim — no content/role/count proof (JUST SEND)");
    // the auto entry point reaches the same lowering for a full google body
    assert.deepEqual(alignedMsgIdsForWireAuto(sid, {
        contents,
        systemInstruction: { parts: [{ text: "be terse" }] },
        generationConfig: { temperature: 0.2 },
    }), ["msg_gu1", "msg_ga1"], "a full google body lowers through the auto entry point");
    // no harvest for this sid → degrade safe
    assert.equal(alignedMsgIdsForGoogleWire("ses_google_missing", contents), undefined, "no harvest → undefined (degrade safe)");
});

// ── responses-wire alignment (envelope seam — opencode2's /v1/responses lane).
// opencode2 rides the Responses API statelessly (store=false, no
// previous_response_id): `input` carries the FULL conversation as typed items
// (message / function_call / function_call_output / reasoning …). One assistant
// host message splits into a message item + one function_call item per tool
// call, so the call items ride on the owning assistant's id (fc budget), and a
// tool result is a function_call_output paired on the call-id anchor. The
// leading system run rides `instructions`, never `input` — a system/developer
// MESSAGE item in `input` has no harvest counterpart and bails.

test("opencode msgids: responses wire proves harvested ids (single user message = the gate case)", () => {
    __resetOpencodeMsgIdsForTests();
    const sid = "ses_resp_1";
    fireContext(sid, [ctxMessage("msg_ru1", "user", [{ type: "text", text: "read README" }])]);
    const input = [
        { type: "message", role: "user", content: [{ type: "input_text", text: "read README" }] },
    ];
    assert.deepEqual(alignedMsgIdsForResponsesWire(sid, input), ["msg_ru1"],
        "a single user message item proves its harvested host id (the opencode2 gate shape)");
});

test("opencode msgids: responses wire proves a full tool session (assistant splits into message + function_call)", () => {
    __resetOpencodeMsgIdsForTests();
    const sid = "ses_resp_2";
    fireContext(sid, [
        ctxMessage("msg_ru1", "user", [{ type: "text", text: "read README" }]),
        ctxMessage("msg_ra1", "assistant", [
            { type: "text", text: "Reading." },
            { type: "tool-call", id: "call_1", name: "read", input: { path: "README" }, providerExecuted: false },
        ]),
        ctxMessage("msg_rt1", "tool", [
            { type: "tool-result", id: "call_1", name: "read", result: { type: "text", value: "file contents" }, providerExecuted: false },
        ]),
    ]);
    const input = [
        { type: "message", role: "user", content: [{ type: "input_text", text: "read README" }] },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "Reading." }] },
        { type: "function_call", call_id: "call_1", name: "read", arguments: "{\"path\":\"README\"}" },
        { type: "function_call_output", call_id: "call_1", output: "file contents" },
    ];
    assert.deepEqual(alignedMsgIdsForResponsesWire(sid, input), ["msg_ru1", "msg_ra1", "msg_ra1", "msg_rt1"],
        "the assistant's function_call item rides on the assistant's own id (fc budget); the tool result pairs on the call-id anchor");
});

test("opencode msgids: responses wire tool-call-only assistant (no message item) consumes the entry", () => {
    __resetOpencodeMsgIdsForTests();
    const sid = "ses_resp_3";
    fireContext(sid, [
        ctxMessage("msg_ra1", "assistant", [
            { type: "tool-call", id: "call_1", name: "read", input: { path: "README" }, providerExecuted: false },
        ]),
    ]);
    const input = [
        { type: "function_call", call_id: "call_1", name: "read", arguments: "{}" },
    ];
    assert.deepEqual(alignedMsgIdsForResponsesWire(sid, input), ["msg_ra1"],
        "a function_call with no preceding message item starts the assistant turn and consumes the harvest entry");
});

test("opencode msgids: responses wire reasoning item rides the assistant id so ids stay 1:1 with input (#8464)", () => {
    __resetOpencodeMsgIdsForTests();
    const sid = "ses_resp_reason";
    // A reasoning model (the gate's qwen4-35b-a3b) emits a reasoning part; the
    // assistant entry's harvest tokens are [o:r, t␀text, c␀call␀name].
    fireContext(sid, [
        ctxMessage("msg_ru1", "user", [{ type: "text", text: "read README" }]),
        ctxMessage("msg_ra1", "assistant", [
            { type: "reasoning", text: "hmm…" },
            { type: "text", text: "Reading." },
            { type: "tool-call", id: "call_1", name: "read", input: { path: "README" }, providerExecuted: false },
        ]),
    ]);
    const input = [
        { type: "message", role: "user", content: [{ type: "input_text", text: "read README" }] },
        { type: "reasoning", id: "rs_1", summary: [] },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "Reading." }] },
        { type: "function_call", call_id: "call_1", name: "read", arguments: "{\"path\":\"README\"}" },
    ];
    const ids = alignedMsgIdsForResponsesWire(sid, input);
    assert.deepEqual(ids, ["msg_ru1", "msg_ra1", "msg_ra1", "msg_ra1"],
        "the reasoning item takes its OWN id slot (riding the assistant id) — the sibling message item + function_call ride the same id");
    assert.equal(ids?.length, input.length,
        "ids is 1:1 with the input items so the kernel zipWireEntries (length-match) does not bail the envelope");
});

test("opencode msgids: responses wire reasoning-only assistant turn consumes its entry on the reasoning item", () => {
    __resetOpencodeMsgIdsForTests();
    const sid = "ses_resp_reason_only";
    fireContext(sid, [
        ctxMessage("msg_ra1", "assistant", [{ type: "reasoning", text: "thinking…" }]),
    ]);
    const input = [{ type: "reasoning", id: "rs_1", summary: [] }];
    assert.deepEqual(alignedMsgIdsForResponsesWire(sid, input), ["msg_ra1"],
        "a reasoning-only assistant turn (every harvest token o:r) has no sibling item, so the reasoning item consumes the entry");
});

test("opencode msgids: a reasoning responses turn produces an attachable envelope (ids 1:1, #8464)", () => {
    __resetOpencodeMsgIdsForTests();
    const sid = "ses_resp_env";
    fireContext(sid, [
        ctxMessage("msg_ru1", "user", [{ type: "text", text: "read README" }]),
        ctxMessage("msg_ra1", "assistant", [
            { type: "reasoning", text: "hmm…" },
            { type: "text", text: "Reading." },
 { type: "tool-call", id: "call_1", name: "read", input: { path: "README" }, providerExecuted: false },
        ]),
    ]);
    const payload = {
        model: "qwen4-35b-a3b",
        input: [
            { type: "message", role: "user", content: [{ type: "input_text", text: "read README" }] },
            { type: "reasoning", id: "rs_1", summary: [] },
            { type: "message", role: "assistant", content: [{ type: "output_text", text: "Reading." }] },
            { type: "function_call", call_id: "call_1", name: "read", arguments: "{\"path\":\"README\"}" },
        ],
    };
    const ids = alignedMsgIdsForResponsesWire(sid, payload.input);
    const entries = envelopeWireEntries(payload, ids);
    assert.notEqual(entries, undefined,
        "the reasoning turn must produce wire entries (not bail) — otherwise the envelope never attaches and the server derives an h_ id (400)");
    assert.equal(entries?.length, 4, "one entry per input item (1:1)");
    assert.deepEqual(entries?.map((e) => e.id), ["msg_ru1", "msg_ra1", "msg_ra1", "msg_ra1"],
        "the reasoning item rides the assistant id; the message item + function_call ride the same id");
});

test("opencode msgids: responses wire drift / reasoning / system / unexhausted degrade to undefined", () => {
    __resetOpencodeMsgIdsForTests();
    const sid = "ses_resp_4";
    fireContext(sid, [ctxMessage("msg_ru1", "user", [{ type: "text", text: "hello" }])]);
    // content drift → no proof
    assert.equal(alignedMsgIdsForResponsesWire(sid, [
        { type: "message", role: "user", content: [{ type: "input_text", text: "hello EDITED" }] },
    ]), undefined);
    // a reasoning item with no assistant entry to ride → degrade (a reasoning
    // WITH an assistant sibling rides its id — see the reasoning tests above)
    assert.equal(alignedMsgIdsForResponsesWire(sid, [
        { type: "reasoning", id: "rs_1", summary: [] },
        { type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] },
    ]), undefined);
    // system/developer MID-conversation → no harvest counterpart → degrade.
    // (A LEADING system/developer run is skipped, not degraded — opencode2
    // puts its system prompt at input[0]; see the leading-run test below.)
    fireContext(sid, [
        ctxMessage("msg_ru1", "user", [{ type: "text", text: "hello" }]),
        ctxMessage("msg_ru2", "user", [{ type: "text", text: "world" }]),
    ]);
    assert.equal(alignedMsgIdsForResponsesWire(sid, [
        { type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] },
        { type: "message", role: "system", content: [{ type: "input_text", text: "be terse" }] },
        { type: "message", role: "user", content: [{ type: "input_text", text: "world" }] },
    ]), undefined, "a system/developer item mid-conversation is structural drift → degrade");
    // harvest not exhausted (input shorter than the full conversation) → refuse
    fireContext(sid, [
        ctxMessage("msg_ru1", "user", [{ type: "text", text: "a" }]),
        ctxMessage("msg_ru2", "user", [{ type: "text", text: "b" }]),
    ]);
    assert.equal(alignedMsgIdsForResponsesWire(sid, [
        { type: "message", role: "user", content: [{ type: "input_text", text: "a" }] },
    ]), undefined, "a delta wire that leaves harvest entries unconsumed is refused, not misaligned");
    // no harvest at all → undefined
    assert.equal(alignedMsgIdsForResponsesWire("ses_missing", [
        { type: "message", role: "user", content: [{ type: "input_text", text: "a" }] },
    ]), undefined);
});

test("opencode msgids: responses wire skips a LEADING developer/system run (opencode2 input[0] = system prompt, #8464)", () => {
    __resetOpencodeMsgIdsForTests();
    const sid = "ses_resp_lead";
    // opencode2 puts its system prompt at `input[0]` as a developer message.
    // It has no harvest counterpart AND the server rejects system/developer
    // in entries (envelope.ts assertLaneWireEntry) — so the aligner skips the
    // leading run (it rides x_bili_system / the server's own systemParts
    // hoist), and the conversation proves its ids 1:1.
    fireContext(sid, [
        ctxMessage("msg_ru1", "user", [{ type: "text", text: "read README" }]),
        ctxMessage("msg_ra1", "assistant", [{ type: "text", text: "Reading." }]),
    ]);
    const input = [
        { type: "message", role: "developer", content: [{ type: "input_text", text: "be terse" }] },
        { type: "message", role: "user", content: [{ type: "input_text", text: "read README" }] },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "Reading." }] },
    ];
    const ids = alignedMsgIdsForResponsesWire(sid, input);
    assert.deepEqual(ids, ["msg_ru1", "msg_ra1"],
        "the leading developer run is skipped (no id slot); the conversation proves its harvested ids");
    // envelope level: zipWireEntries lead-skips the responses developer run,
    // so the envelope covers the conversation (developer excluded) 1:1.
    const payload = { model: "qwen4-35b-a3b", input };
    const entries = envelopeWireEntries(payload, ids);
    assert.notEqual(entries, undefined,
        "the envelope must attach (ids 1:1 with the conversation minus the leading developer run) — otherwise the server derives an h_ id (400)");
    assert.equal(entries?.length, 2, "one entry per conversation item (the leading developer run is excluded)");
    assert.deepEqual(entries?.map((e) => e.id), ["msg_ru1", "msg_ra1"]);
    // no entry carries a developer/system role (the server rejects those).
    for (const e of entries ?? []) {
        const role = (e.msg as { role?: string }).role;
        assert.ok(role !== "developer" && role !== "system",
            `entry must not carry a system/developer role, got ${role}`);
    }
});

test("opencode msgids: responses wire skips a LEADING developer run even when the harvest ALSO recorded the system prompt (shape:null, #8464)", () => {
    __resetOpencodeMsgIdsForTests();
    const sid = "ses_resp_lead_harvest";
    // The host context hook may include the system prompt as a leading
    // system message; deriveOpencodeEntry maps it to shape:null (no wire
    // counterpart). The aligner must skip BOTH the leading wire developer item
    // AND the leading shape:null harvest entry so the conversation aligns.
    fireContext(sid, [
        ctxMessage("msg_rs1", "system", [{ type: "text", text: "be terse" }]),
        ctxMessage("msg_ru1", "user", [{ type: "text", text: "read README" }]),
        ctxMessage("msg_ra1", "assistant", [{ type: "text", text: "Reading." }]),
    ]);
    const input = [
        { type: "message", role: "developer", content: [{ type: "input_text", text: "be terse" }] },
        { type: "message", role: "user", content: [{ type: "input_text", text: "read README" }] },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "Reading." }] },
    ];
    const ids = alignedMsgIdsForResponsesWire(sid, input);
    assert.deepEqual(ids, ["msg_ru1", "msg_ra1"],
        "the leading shape:null harvest entry (system prompt) AND the leading wire developer item are both skipped; the conversation proves its ids");
    const payload = { model: "qwen4-35b-a3b", input };
    const entries = envelopeWireEntries(payload, ids);
    assert.notEqual(entries, undefined, "the envelope must attach — otherwise the server derives an h_ id (400)");
    assert.equal(entries?.length, 2, "one entry per conversation item (leading developer run excluded)");
    assert.deepEqual(entries?.map((e) => e.id), ["msg_ru1", "msg_ra1"]);
});

test("opencode msgids: alignedMsgIdsForWireAuto lowers a responses payload through the responses aligner", () => {
    __resetOpencodeMsgIdsForTests();
    const sid = "ses_resp_auto";
    fireContext(sid, [ctxMessage("msg_ru1", "user", [{ type: "text", text: "hi" }])]);
    assert.deepEqual(
        alignedMsgIdsForWireAuto(sid, { model: "gpt-test", input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }] }),
        ["msg_ru1"],
        "a responses-shaped payload (input) proves its harvested ids through the auto entry point");
});
