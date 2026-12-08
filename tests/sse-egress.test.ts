// SSE-egress plane tests (owner ruling 2026-12-07, docs/sse-egressplane.md).
//
// Covers the three new pieces:
//   1. inbound adapter (`src/server/sse-egress/inbound.ts`) — reconstruct the
//      live view from the op-log frontier + client tail, arm under rule (b)
//      (`pluginMode || reliableIncrementalIdentity`), record into the op log;
//   2. outbound client (`src/server/sse-egress/outbound.ts`) — drive the
//      upstream Interactions SSE stream, parse events, handle continuation;
//   3. the mock stateful upstream (`tests/helpers/interactions-mock.ts`) that
//      both exercise against.
//
// Interactions ONLY (owner ruling): no cloudcode/CCPA path here.

import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { openSqliteDatabase } from "../src/storage/driver.ts";
import { migrateSchema } from "../src/storage/schema.ts";
import { egressAppendTurn, egressFlowWalkBack, egressMaterializeState, egressStateAt, egressStateRead } from "../src/storage/egress-state.ts";
import { recordEgressTurn, type EgressOpLogStore } from "../src/storage/egress-record.ts";
import { egressAuthorityArmed, resolveEgressAuthority } from "../src/server/egress-lane-io.ts";
import { reconstructLiveView, resolveSseEgressTurn } from "../src/server/sse-egress/inbound.ts";
import { parseStreamFrame, parseInteractionStream, streamInteractionTurn, runInteractionTurn, buildReforgeRequest, captureInteractionsResponse, reconstructModelMessage } from "../src/server/sse-egress/outbound.ts";
import { interactionsToCore, coreToInteractions } from "../src/server/sse-egress/convert.ts";
import { InteractionStatus, isInteractionsRequest, isInteractionsPath, normalizeEventName, type CreateInteractionRequest } from "../src/server/sse-egress/wire.ts";
import { InteractionsMock } from "./helpers/interactions-mock.ts";
import type { BiliMessage } from "acp-kernel/wire";
import type { Session } from "../src/session.ts";

// The egress plane gate (egressPlaneGateOn) reads this env at call time; the
// arming rule (b) tests need it ON to exercise `pluginMode || reliable-
// IncrementalIdentity`. Set before any test runs (the gate is read lazily).
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";

const S = "sess-sse-egress";
const M = (id: string, text: string, role: BiliMessage["role"] = "user"): BiliMessage => ({ id, role, contentType: "text", text });

function open() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-sse-egress-"));
    const { db } = openSqliteDatabase(path.join(dir, "index.db"));
    migrateSchema(db);
    const store: EgressOpLogStore = {
        egressAppendTurn: (sid, ops, baseSeq, nowMs) => egressAppendTurn(db, sid, ops, nowMs, { baseSeq }),
        egressStateView: (sid) => egressStateRead(db, sid),
        egressStateViewAt: (sid, seq) => egressStateAt(db, sid, seq),
        egressStateMaxSeq: (sid) => (db.prepare(`SELECT COALESCE(MAX(op_seq), 0) AS mx FROM egress_flow WHERE session_id = ?`).get(sid) as { mx: number }).mx,
        egressStateTruncateAfter: (sid, seq) => {
            const b = db.prepare(`DELETE FROM egress_flow WHERE session_id = ? AND op_seq > ?`).run(sid, seq);
            egressMaterializeState(db, sid, egressStateAt(db, sid, seq), Date.now());
            return Number(b.changes);
        },
        egressFlowWalkBack: (sid) => egressFlowWalkBack(db, sid),
    };
    return { db, store, dir };
}

const noopLog = (): void => {};

// ── arming rule (b) ──────────────────────────────────────────────────────────

test("arming rule (b): reliableIncrementalIdentity arms WITHOUT pluginMode", () => {
    // pluginMode=false but a reliable incremental identity → armed (rule b).
    assert.equal(
        egressAuthorityArmed({ pluginMode: false, pinned: true, sideRequest: false, reliableIncrementalIdentity: true }),
        true,
        "a stateful incremental client arms via reliableIncrementalIdentity",
    );
    // Neither pluginMode nor a reliable identity → NOT armed (the #7574 floor).
    assert.equal(
        egressAuthorityArmed({ pluginMode: false, pinned: true, sideRequest: false }),
        false,
        "no pluginMode and no reliable identity stays record-only",
    );
    // pluginMode alone still arms (regression: the old rule must not break).
    assert.equal(egressAuthorityArmed({ pluginMode: true, pinned: true, sideRequest: false }), true);
    // A side request never arms even with a reliable identity.
    assert.equal(
        egressAuthorityArmed({ pluginMode: false, pinned: true, sideRequest: true, reliableIncrementalIdentity: true }),
        false,
        "side requests stay out of the authority seam",
    );
    // Unpinned never arms.
    assert.equal(
        egressAuthorityArmed({ pluginMode: false, pinned: false, sideRequest: false, reliableIncrementalIdentity: true }),
        false,
        "an unpinned incremental turn stays record-only",
    );
});

// ── inbound adapter: reconstruct + arm + record ──────────────────────────────

test("inbound: reconstructLiveView appends the client tail onto the op-log base", () => {
    const H = open();
    try {
        // Seed the op log with a base conversation (m1, m2).
        let view = recordEgressTurn({ store: H.store, sessionId: S, prev: undefined, conversation: [M("m1", "alpha")], systemText: "sys", nowMs: 1 });
        view = recordEgressTurn({ store: H.store, sessionId: S, prev: view, conversation: [M("m1", "alpha"), M("m2", "beta")], systemText: "sys", nowMs: 2 });
        // A delta turn: the client sends ONLY the new tail (m3).
        const full = reconstructLiveView(H.store, S, [M("m3", "gamma")]);
        assert.ok(full !== null, "a healthy log reconstructs");
        const ids = full!.map((m) => m.id);
        assert.deepEqual(ids, ["m1", "m2", "m3"], "live view = base ++ tail");
    } finally {
        H.db.close();
fs.rmSync(H.dir, { recursive: true, force: true });
    }
});

test("inbound: reconstructLiveView de-dups a create that re-sends known rows", () => {
    const H = open();
    try {
        let view = recordEgressTurn({ store: H.store, sessionId: S, prev: undefined, conversation: [M("m1", "alpha")], systemText: "sys", nowMs: 1 });
        view = recordEgressTurn({ store: H.store, sessionId: S, prev: view, conversation: [M("m1", "alpha"), M("m2", "beta")], systemText: "sys", nowMs: 2 });
        // A `create` re-sends the WHOLE conversation including known rows.
        const full = reconstructLiveView(H.store, S, [M("m1", "alpha"), M("m2", "beta"), M("m3", "gamma")]);
        assert.ok(full !== null);
        const ids = full!.map((m) => m.id);
        assert.deepEqual(ids, ["m1", "m2", "m3"], "re-sent known rows do not double-count");
    } finally {
        H.db.close();
        fs.rmSync(H.dir, { recursive: true, force: true });
    }
});

test("inbound: resolveSseEgressTurn arms + returns the full live view (bootstrap)", () => {
    const H = open();
    try {
        const session = { id: S, metadata: {}, state: {}, stats: {} } as unknown as Session;
        // Turn 1: empty op log → bootstrap. The client's full payload IS the view.
        const r = resolveSseEgressTurn({ session, st: H.store, sessionId: S, core: [M("m1", "alpha"), M("m2", "beta")], log: noopLog });
        assert.ok(r !== null, "bootstrap resolves");
        assert.equal(r!.armed, true, "rule (b) arms the incremental turn");
        assert.equal(r!.bootstrapping, true, "an empty log bootstraps");
        assert.deepEqual(r!.fullView.map((m) => m.id), ["m1", "m2"], "bootstrap view = client payload");
    } finally {
        H.db.close();
        fs.rmSync(H.dir, { recursive: true, force: true });
    }
});

test("inbound: resolveSseEgressTurn on a delta turn keeps base + tail", () => {
    const H = open();
    try {
        const session = { id: S, metadata: {}, state: {}, stats: {} } as unknown as Session;
        // Seed turn 1 by RECORDING it (resolveSseEgressTurn only resolves; the
        // lane records the kernel output via recordAuthorityTurn after the
        // kernel — here we seed the log directly to simulate a recorded turn 1).
        recordEgressTurn({ store: H.store, sessionId: S, prev: undefined, conversation: [M("m1", "alpha")], systemText: "sys", nowMs: 1 });
        // Turn 2: a delta (m2) appended to the recorded base.
        const r = resolveSseEgressTurn({ session, st: H.store, sessionId: S, core: [M("m2", "beta")], log: noopLog });
        assert.ok(r !== null);
        assert.equal(r!.armed, true);
        assert.equal(r!.bootstrapping, false, "a seeded log is no longer bootstrapping");
        assert.deepEqual(r!.fullView.map((m) => m.id), ["m1", "m2"], "delta turn = base ++ tail");
    } finally {
        H.db.close();
        fs.rmSync(H.dir, { recursive: true, force: true });
    }
});

// ── outbound client: SSE parsing ─────────────────────────────────────────────

test("outbound: parseStreamFrame reads event + data into a StreamEvent", () => {
    const frame = `event: interaction.status_update\ndata: ${JSON.stringify({ interaction_id: "i-1", status: 17, continuation_token: "tok-abc" })}\n\n`;
    const ev = parseStreamFrame(frame);
    assert.ok(ev !== null);
    assert.equal(ev!.event, "interaction.status_update");
    assert.equal(ev!.interaction_id, "i-1");
    assert.equal(ev!.status, InteractionStatus.REQUIRES_CONTINUATION);
    assert.equal(ev!.continuation_token, "tok-abc");
});

test("outbound: parseStreamFrame normalizes legacy event names", () => {
    const frame = `event: interaction.start\ndata: ${JSON.stringify({ interaction_id: "i-2", status: 2 })}\n\n`;
    const ev = parseStreamFrame(frame);
    assert.ok(ev !== null);
    assert.equal(ev!.event, "interaction.created", "interaction.start → interaction.created");
});

test("outbound: parseStreamFrame returns null for non-JSON / empty frames", () => {
    assert.equal(parseStreamFrame(`: keep-alive\n\n`), null);
    assert.equal(parseStreamFrame(`data: not-json\n\n`), null);
});

// ── outbound client: end-to-end against the mock ─────────────────────────────

test("outbound: streamInteractionTurn consumes a completed mock turn", async () => {
    const mock = new InteractionsMock();
    const base = await mock.start();
    try {
        const events = [];
        const gen = streamInteractionTurn(
            { interaction_id: "client-proposed-1", previous_interaction_id: undefined, store: true },
            { streamPath: `${base}/v1beta1/interactions:streamCreate`, fetchImpl: fetch },
        );
        let step = await gen.next();
        while (!step.done) {
            events.push(step.value);
            step = await gen.next();
        }
        const result = step.value;
        assert.ok(events.length >= 3, "the stream yielded created + step + completed events");
        assert.equal(result.status, InteractionStatus.COMPLETED);
        assert.equal(result.requiresContinuation, false);
        // The client-proposed id passes through byte-exact (bili mints nothing).
        assert.equal(result.interactionId, "client-proposed-1");
    } finally {
        await mock.stop();
    }
});

test("outbound: runInteractionTurn aggregates a completed turn", async () => {
    const mock = new InteractionsMock();
    const base = await mock.start();
    try {
        const result = await runInteractionTurn(
            { interaction_id: "agg-1", store: true },
            { streamPath: `${base}/v1beta1/interactions:streamCreate`, fetchImpl: fetch },
        );
        assert.equal(result.status, InteractionStatus.COMPLETED);
        assert.equal(result.interactionId, "agg-1");
        assert.equal(result.requiresContinuation, false);
    } finally {
        await mock.stop();
    }
});

test("outbound: REQUIRES_CONTINUATION surfaces the token + flag", async () => {
    const mock = new InteractionsMock({ forceContinuationOnce: true });
    const base = await mock.start();
    try {
        const result = await runInteractionTurn(
            { interaction_id: "cont-1", store: true },
            { streamPath: `${base}/v1beta1/interactions:streamCreate`, fetchImpl: fetch },
        );
        assert.equal(result.status, InteractionStatus.REQUIRES_CONTINUATION);
        assert.equal(result.requiresContinuation, true);
        assert.ok(typeof result.continuationToken === "string" && result.continuationToken.startsWith("mock-cont-"), "a continuation token was issued");
    } finally {
        await mock.stop();
    }
});

// ── mock server: stateful chain ──────────────────────────────────────────────

test("mock: a continue turn sees the prior interaction's steps", async () => {
    const mock = new InteractionsMock();
    const base = await mock.start();
    try {
        await runInteractionTurn(
            { interaction_id: "chain-1", store: true },
            { streamPath: `${base}/v1beta1/interactions:streamCreate`, fetchImpl: fetch },
        );
        // The mock recorded chain-1.
        assert.ok(mock.interactions.has("chain-1"), "the first interaction is stored");
        const first = mock.interactions.get("chain-1")!;
        assert.ok(first.steps.length >= 2, "the first interaction has user + model steps");
        // A continue turn references chain-1.
        await runInteractionTurn(
            { interaction_id: "chain-2", previous_interaction_id: "chain-1", store: true },
            { streamPath: `${base}/v1beta1/interactions:streamCreate`, fetchImpl: fetch },
        );
        const second = mock.interactions.get("chain-2")!;
        assert.ok(second.steps.length > first.steps.length, "the continue turn appended to the chain");
        assert.equal(second.previousId, "chain-1");
    } finally {
        await mock.stop();
    }
});

// ── reforge / fork (the outbound reforge primitive, docs/sse-egressplane.md §3.1) ──

test("reforge: buildReforgeRequest carries the fork ref + folded steps; bili mints no id", () => {
    const req = buildReforgeRequest({
        prior: { interaction_id: "prior-1", step_filter: { max_step_index: 3 } },
        interactionId: "reforge-1",
        steps: [
            { type: "user_input", content: "[folded summary of turns 1-3]" },
            { type: "user_input", content: "new delta" },
        ],
        systemInstruction: "sys",
    });
    assert.equal(req.interaction_id, "reforge-1", "the caller's proposed id passes through (bili mints nothing)");
    assert.deepEqual(req.forked_interaction, { interaction_id: "prior-1", step_filter: { max_step_index: 3 } }, "the fork reference is carried byte-exact");
    assert.equal(req.initial_steps!.length, 2, "the folded payload rides as initial_steps");
    assert.equal(req.system_instruction, "sys");
});

test("mock: a fork seeds a NEW interaction from its source and never mutates the source", async () => {
    const mock = new InteractionsMock();
    const base = await mock.start();
    try {
        // Seed a prior interaction (2 steps: user + model).
        await runInteractionTurn(
            { interaction_id: "prior-1", store: true },
            { streamPath: `${base}/v1beta1/interactions:streamCreate`, fetchImpl: fetch },
        );
        const prior = mock.interactions.get("prior-1")!;
        assert.equal(prior.steps.length, 2, "the prior has user + model steps");

        // A sliced fork: max_step_index=0 seeds only the prior's first step.
        const slicedResult = await runInteractionTurn(
            buildReforgeRequest({
                prior: { interaction_id: "prior-1", step_filter: { max_step_index: 0 } },
                interactionId: "reforge-sliced",
                steps: [{ type: "user_input", content: "[folded summary]" }],
            }),
            { streamPath: `${base}/v1beta1/interactions:streamCreate`, fetchImpl: fetch },
        );
        assert.equal(slicedResult.status, InteractionStatus.COMPLETED);
        const sliced = mock.interactions.get("reforge-sliced")!;
        assert.ok(sliced, "the fork created a NEW interaction");
        assert.deepEqual(sliced.steps[0], prior.steps[0], "the fork's opening step is seeded from the fork source");
        assert.notEqual(sliced.interactionId, prior.interactionId, "the fork is a distinct interaction");

        // The source is untouched by the fork (reforge never rewrites a live chain).
        assert.equal(mock.interactions.get("prior-1")!.steps.length, 2, "the fork source is not mutated");

        // A full fork (no step_filter) seeds the source's ENTIRE state → longer.
        await runInteractionTurn(
            buildReforgeRequest({
                prior: { interaction_id: "prior-1" },
                interactionId: "reforge-full",
                steps: [{ type: "user_input", content: "[folded summary]" }],
            }),
            { streamPath: `${base}/v1beta1/interactions:streamCreate`, fetchImpl: fetch },
        );
        const full = mock.interactions.get("reforge-full")!;
        assert.ok(full.steps.length > sliced.steps.length, "the full fork seeds more of the source than the sliced fork");
    } finally {
        await mock.stop();
    }
});

// ── outbound response capture (the relay tee's capture leg, docs/sse-egressplane.md §3.1/§6) ──

test("outbound capture: reconstructModelMessage folds step/content deltas into one assistant message", () => {
    const msg = reconstructModelMessage([
        { event: "interaction.created", interaction_id: "i1", status: 2 },
        { event: "step.start", index: 0 },
        { event: "step.delta", index: 0, delta: { text: "hello " } },
        { event: "step.delta", index: 0, delta: { text: "world" } },
        { event: "step.stop", index: 0 },
        { event: "interaction.completed", interaction_id: "i1", status: 3 },
    ]);
    assert.ok(msg, "the deltas fold into a message");
    assert.equal(msg!.role, "assistant");
    assert.equal(msg!.contentType, "text");
    assert.equal(msg!.text, "hello world");
    assert.match(msg!.id, /^h_/, "the id is content-derived (bili mints nothing)");
    // No textual delta → null (nothing to record).
    assert.equal(reconstructModelMessage([{ event: "interaction.completed", status: 3 }]), null);
    // A string delta also folds.
    assert.equal(
        reconstructModelMessage([{ event: "content.delta", delta: "abc" }])?.text,
        "abc",
    );
});

// ── M1 regression (outbound): the stateful framer must survive adversarial
// chunking here too. parseInteractionStream got the same fix as parseClaudeStream
// (feed ONLY the newly decoded chunk; flush the decoder tail + finish() at EOF);
// the byte-drip case below is the one that lost EVERY event under the old
// accumulator (probe-confirmed), so it pins the fix against future regressions.

const IX_SSE_FIXTURE = [
    `event: interaction.created\ndata: {"interaction_id":"int_1"}\n\n`,
    `event: step.delta\ndata: {"index":0,"delta":{"text":"hello "}}\n\n`,
    `event: step.delta\ndata: {"index":0,"delta":{"text":"world"}}\n\n`,
    `event: interaction.completed\ndata: {"interaction_id":"int_1","status":3}\n\n`,
].join("");

function chunkedStream(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
    return new ReadableStream<Uint8Array>({
        start(c) { for (const ch of chunks) c.enqueue(ch); c.close(); },
    });
}

test("outbound framer M1: parseInteractionStream survives a byte-by-byte drip", async () => {
    const bytes = new TextEncoder().encode(IX_SSE_FIXTURE);
    const drip = Array.from(bytes, (b) => new Uint8Array([b]));
    const gen = parseInteractionStream(chunkedStream(drip), {});
    let step = await gen.next();
    while (!step.done) step = await gen.next();
    const result = step.value;
    assert.equal(result.status, InteractionStatus.COMPLETED, "the terminal event survives the drip");
    assert.equal(result.interactionId, "int_1");
    const msg = reconstructModelMessage(result.events);
    assert.ok(msg, "the step deltas survive the drip");
    assert.equal(msg!.text, "hello world");
});

test("outbound capture: the reply is appended to the op log so the next turn's reconstructLiveView sees it", async () => {
    const { store } = open();
    const sessionId = "sess-capture-e2e";
    const mock = new InteractionsMock();
    const base = await mock.start();
    try {
        // The request side (prepare-interactions) recorded the user turn + sys.
        const reqMsgs: BiliMessage[] = [M("u1", "hello", "user")];
        const viewBefore = recordEgressTurn({
            store, sessionId, prev: undefined, baseSeq: 0,
            conversation: reqMsgs, systemText: "sys", nowMs: 1000,
        });
        assert.equal(viewBefore.length, 2, "sys + the user turn");

        // The relay tee's capture leg drains the upstream SSE stream into the log.
        const upstream = await fetch(`${base}/v1beta1/interactions:streamCreate`, {
            method: "POST",
            headers: { "content-type": "application/json", accept: "text/event-stream" },
            body: JSON.stringify({ interaction_id: "cap-1", store: true }),
        });
        await captureInteractionsResponse({
            st: store, sessionId,
            conversation: reqMsgs, systemText: "sys",
            body: upstream.body, log: noopLog,
        });

        const viewAfter = store.egressStateView(sessionId);
        assert.equal(viewAfter.length, viewBefore.length + 1, "exactly one row appended (the assistant reply)");
        const reply = viewAfter[viewAfter.length - 1]!;
        assert.match(reply.msgid, /^h_/, "the reply id is content-derived");
        const rec = JSON.parse(reply.bytes) as { role: string; contentType: string; text: string };
        assert.equal(rec.role, "assistant");
        assert.equal(rec.contentType, "text");
        assert.equal(rec.text, "mock assistant reply", "the captured reply text matches the upstream delta");
    } finally {
        await mock.stop();
    }
});

test("outbound capture: fail-open — an unrecorded session records nothing and never throws", async () => {
    const { store } = open();
    // The lane never recorded this session (no request side) → capture is a no-op.
    await captureInteractionsResponse({
        st: store, sessionId: "sess-capture-unrecorded",
        conversation: [M("u1", "hello", "user")], systemText: "sys",
        body: null, log: noopLog,
    });
    assert.equal(store.egressStateView("sess-capture-unrecorded").length, 0, "nothing was recorded");
});

test("mock: serves an OpenAI-compatible completions shape", async () => {
    const mock = new InteractionsMock();
    const base = await mock.start();
    try {
        const res = await fetch(`${base}/v1/chat/completions`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ model: "gpt-mock", messages: [{ role: "user", content: "hi" }] }),
        });
        assert.equal(res.status, 200);
        const json = (await res.json()) as { choices: Array<{ message: { content: string } }> };
        assert.equal(json.choices[0]!.message.content, "mock openai reply");
    } finally {
        await mock.stop();
    }
});

// ── conversion bridges: interactionsToCore / coreToInteractions ──────────────

test("convert: interactionsToCore maps each step type to the right core role/contentType", () => {
    const req: CreateInteractionRequest = {
        initial_steps: [
            { type: "user_input", content: "hello" },
            { type: "model_output", content: "hi there" },
            { type: "thought", content: "let me think" },
            { type: "tool_call", id: "call-1", content: { name: "read_file", text: "reading" } },
            { type: "tool_result", call_id: "call-1", response: "file contents" },
        ],
    };
    const { msgs } = interactionsToCore(req);
    assert.equal(msgs.length, 5, "all five mapped steps survive");
    assert.deepEqual(
        msgs.map((m) => [m.role, m.contentType]),
        [
            ["user", "text"],
            ["assistant", "text"],
            ["assistant", "reasoning"],
            ["assistant", "tool-call"],
            ["tool", "tool-result"],
        ],
        "each step type maps to the expected role/contentType",
    );
    // tool_result backfills the toolName from its paired tool_call.
    const result = msgs[4]!;
    assert.equal(result.toolName, "read_file", "tool_result inherits the tool name");
    assert.equal(result.toolCallId, "call-1");
});

test("convert: interactionsToCore skips compaction / harness_message / unknown steps", () => {
    const req: CreateInteractionRequest = {
        initial_steps: [
            { type: "user_input", content: "hello" },
            { type: "compaction", content: "summarized" },
            { type: "harness_message", content: "system note" },
            { type: "mystery", content: "unknown" },
        ],
    };
    const { msgs } = interactionsToCore(req);
    assert.equal(msgs.length, 1, "only the user_input step maps");
    assert.equal(msgs[0]!.role, "user");
});

test("convert: interactionsToCore extracts system_instruction into systemText", () => {
    const req: CreateInteractionRequest = {
        system_instruction: "be helpful",
        initial_steps: [{ type: "user_input", content: "hello" }],
    };
    const { systemText } = interactionsToCore(req);
    assert.equal(systemText, "be helpful");
});

test("convert: interactionsToCore derives content-based ids (bili mints nothing)", () => {
    const req: CreateInteractionRequest = {
        initial_steps: [
            { type: "user_input", content: "hello" },
            { type: "model_output", content: "hi" },
        ],
    };
    const { msgs } = interactionsToCore(req);
    // Ids are content-derived: same content → same id across conversions.
    const again = interactionsToCore(req);
    assert.deepEqual(msgs.map((m) => m.id), again.msgs.map((m) => m.id), "ids are deterministic");
    assert.ok(msgs.every((m) => m.id.startsWith("h_")), "ids use the canonical h_ scheme");
});

test("convert: coreToInteractions rebuilds steps and passes client ids through", () => {
    const core = [
        M("m1", "hello", "user"),
        M("m2", "hi", "assistant"),
    ];
    const req = coreToInteractions(core, { interactionId: "client-1", previousInteractionId: "prev-1" });
    assert.deepEqual(
        req.initial_steps,
        [
            { type: "user_input", content: "hello" },
            { type: "model_output", content: "hi" },
        ],
        "core messages rebuild into Interactions steps",
    );
    // bili mints no identity: the client-proposed ids pass through byte-exact.
    assert.equal(req.interaction_id, "client-1");
    assert.equal(req.previous_interaction_id, "prev-1");
});

test("convert: a core→Interactions→core round-trip preserves text-step ids", () => {
    const req: CreateInteractionRequest = {
        initial_steps: [
            { type: "user_input", content: "hello" },
            { type: "model_output", content: "hi" },
        ],
    };
    const first = interactionsToCore(req);
    const rebuilt = coreToInteractions(first.msgs);
    const second = interactionsToCore(rebuilt);
    assert.deepEqual(
        second.msgs.map((m) => [m.id, m.role, m.contentType, m.text]),
        first.msgs.map((m) => [m.id, m.role, m.contentType, m.text]),
        "the round-trip is identity for text steps",
    );
});

// ── request detection: isInteractionsRequest (the lane-routing discriminator) ──
//
// handle.ts routes an inbound body to prepareInteractions ONLY when
// `egressPlaneGateOn() && isInteractionsRequest(body)`, checked BEFORE the
// anthropic/openai/responses/google protocol branches. These cases pin the
// contract both ways: every Interactions shape matches, and NO legacy wire
// body does — a false positive here would misroute a legacy lane into the
// Interactions prepare path (which forwards with a placeholder protocol and
// compressInjected:false), so the negative cases are the load-bearing ones.

test("detect: isInteractionsRequest matches every Interactions request shape", () => {
    // REST create with a fresh step list.
    assert.equal(isInteractionsRequest({ initial_steps: [{ type: "user_input", content: "hi" }] }), true);
    // REST create keyed by a prior interaction to continue.
    assert.equal(isInteractionsRequest({ previous_interaction_id: "int-1", initial_steps: [] }), true);
    // The legacy step_list alias.
    assert.equal(isInteractionsRequest({ step_list: [{ type: "user_input", content: "hi" }] }), true);
    // A client-proposed interaction id on its own is enough to identify the wire.
    assert.equal(isInteractionsRequest({ interaction_id: "client-1" }), true);
    // Bidi client-event wrappers (create / continue).
    assert.equal(isInteractionsRequest({ interaction: { type: "create" } }), true);
    assert.equal(isInteractionsRequest({ interaction: { type: "continue" } }), true);
    // The Connect current-turn input field on its own identifies the wire —
    // no OpenAI / Anthropic / Google family uses the plural `inputs`.
    assert.equal(isInteractionsRequest({ inputs: [{ type: "user_input", content: "hi" }] }), true);
});

test("detect: isInteractionsRequest never matches a legacy wire body (misroute guard)", () => {
    // OpenAI chat completions.
    assert.equal(isInteractionsRequest({ model: "gpt-4o", messages: [{ role: "user", content: "hi" }], stream: true }), false);
    // Anthropic messages.
    assert.equal(isInteractionsRequest({ model: "claude-x", messages: [{ role: "user", content: "hi" }], max_tokens: 1024, stream: true }), false);
    // Google generateContent (contents + system_instruction, no Interactions keys).
    assert.equal(isInteractionsRequest({ contents: [{ role: "user", parts: [{ text: "hi" }] }], system_instruction: "be helpful" }), false);
    // OpenAI Responses (input array).
    assert.equal(isInteractionsRequest({ model: "gpt-4o", input: [{ role: "user", content: "hi" }], stream: true }), false);
    // Non-objects and empties.
    assert.equal(isInteractionsRequest(null), false);
    assert.equal(isInteractionsRequest(undefined), false);
    assert.equal(isInteractionsRequest("initial_steps"), false);
    assert.equal(isInteractionsRequest(42), false);
    assert.equal(isInteractionsRequest([]), false);
    assert.equal(isInteractionsRequest({}), false);
    // A bidi wrapper whose type is neither create nor continue.
    assert.equal(isInteractionsRequest({ interaction: { type: "ping" } }), false);
});

// ── proto-JSON wire shapes (protocol audit 2026-12-08) ───────────────────────
//
// The REAL wire carries genai.Step as a pure proto `oneof type`, so proto-JSON
// serializes the chosen member member-as-key — `{ tool_call: { function_call:
// { name, arguments } } }` — with no scalar `type` field. Earlier bili builds
// (and the tests above) used a flat `{ type: "tool_call", content, response }`
// tag. These cases pin that the lane reads the real proto shape too (and that
// the flat shape keeps working), plus the proto `InitialSteps{steps:[…]}`
// wrapper, `system_input`, the bidi `create_interaction` framing, the path-
// gated bare REST create, and the canonical step.* event-name normalization.

test("convert: proto-JSON oneof steps — tool_call.function_call / tool_result.function_result", () => {
    const req: CreateInteractionRequest = {
        initial_steps: [
            { user_input: { content_string: "read the file" } },
            { tool_call: { id: "call-1", function_call: { name: "read_file", arguments: { path: "/tmp/x" } } } },
            { tool_result: { call_id: "call-1", function_result: { name: "read_file", result: "file contents", is_error: false } } },
        ],
    };
    const { msgs } = interactionsToCore(req);
    assert.equal(msgs.length, 3, "all three proto steps survive");
    assert.deepEqual(
        msgs.map((m) => [m.role, m.contentType]),
        [["user", "text"], ["assistant", "tool-call"], ["tool", "tool-result"]],
    );
    const call = msgs[1]!;
    assert.equal(call.toolName, "read_file", "tool name comes from function_call.name");
    assert.equal(call.toolCallId, "call-1");
    assert.match(call.text ?? "", /\/tmp\/x/, "arguments render from function_call.arguments");
    const result = msgs[2]!;
    assert.equal(result.toolName, "read_file");
    assert.equal(result.toolCallId, "call-1");
    assert.match(result.text ?? "", /file contents/, "result renders from function_result.result");
});

test("convert: proto-JSON model_output / user_input content shapes", () => {
    const req: CreateInteractionRequest = {
        initial_steps: [
            { user_input: { content_list: { contents: [{ text: { text: "hello " } }, { text: { text: "world" } }] } } },
            { model_output: { content: [{ text: { text: "hi" } }] } },
        ],
    };
    const { msgs } = interactionsToCore(req);
    assert.equal(msgs.length, 2);
    assert.equal(msgs[0]!.role, "user");
    assert.equal(msgs[0]!.text, "hello \nworld", "content_list parts join with newlines");
    assert.equal(msgs[1]!.role, "assistant");
    assert.equal(msgs[1]!.text, "hi");
});

test("convert: interactionsToCore unwraps the proto InitialSteps{steps:[…]} wrapper", () => {
    const req = {
        initial_steps: {
            steps: [
                { type: "user_input", content: "hello" },
                { type: "model_output", content: "hi" },
            ],
        },
    } as unknown as CreateInteractionRequest;
    const { msgs } = interactionsToCore(req);
    assert.equal(msgs.length, 2, "the nested steps are read");
    assert.deepEqual(
        msgs.map((m) => [m.role, m.contentType]),
        [["user", "text"], ["assistant", "text"]],
    );
});

test("convert: a system_input step maps to a system message (proto + flat)", () => {
    const proto = interactionsToCore({
        initial_steps: [{ system_input: { content: "be terse" } }],
    });
    assert.equal(proto.msgs.length, 1);
    assert.equal(proto.msgs[0]!.role, "system", "system_input maps to role:system (kernel MessageRole)");
    assert.equal(proto.msgs[0]!.contentType, "text");
    assert.equal(proto.msgs[0]!.text, "be terse");
    const flat = interactionsToCore({
        initial_steps: [{ type: "system_input", content: "be terse" }],
    });
    assert.equal(flat.msgs[0]!.role, "system");
});

test("detect: isInteractionsRequest matches bidi create/reconnect + path-confirmed bare REST create", () => {
    // gRPC/Connect bidi ClientEventBatch framing (events.proto oneof members).
    assert.equal(isInteractionsRequest({ create_interaction: { model: "m" } }), true);
    assert.equal(isInteractionsRequest({ reconnect_interaction: { interaction_id: "i1" } }), true);
    // Bare REST create { model, input } — ONLY on a confirmed Interactions path.
    assert.equal(isInteractionsRequest({ model: "gemini-x", input: "hi" }, "/v1beta/interactions"), true);
    assert.equal(isInteractionsRequest({ model: "gemini-x", input: [{ role: "user" }] }, "/v1beta/interactions:streamCreate"), true);
    // Same body WITHOUT the Interactions path stays unclaimed (Responses safety).
    assert.equal(isInteractionsRequest({ model: "gpt-4o", input: "hi" }), false);
    assert.equal(isInteractionsRequest({ model: "gpt-4o", input: "hi" }, "/v1/responses"), false);
    // A path that merely contains the substring does not confirm the lane.
    assert.equal(isInteractionsRequest({ model: "m", input: "hi" }, "/api/myinteractions"), false);
});

test("detect: isInteractionsPath recognizes the Interactions REST surface", () => {
    assert.equal(isInteractionsPath("/v1beta/interactions"), true);
    assert.equal(isInteractionsPath("/interactions"), true);
    assert.equal(isInteractionsPath("/v1beta/interactions:streamCreate"), true);
    assert.equal(isInteractionsPath("/v1/interactions/abc123"), true);
    assert.equal(isInteractionsPath("/v1/responses"), false);
    assert.equal(isInteractionsPath("/api/myinteractions"), false);
    assert.equal(isInteractionsPath("/interactionsXYZ"), false);
});

test("wire: normalizeEventName folds legacy content.* onto the canonical step.* names", () => {
    assert.equal(normalizeEventName("interaction.start"), "interaction.created");
    assert.equal(normalizeEventName("interaction.complete"), "interaction.completed");
    assert.equal(normalizeEventName("content.start"), "step.start");
    assert.equal(normalizeEventName("content.delta"), "step.delta");
    assert.equal(normalizeEventName("content.stop"), "step.stop");
    // Canonical names pass through unchanged.
    assert.equal(normalizeEventName("step.delta"), "step.delta");
    assert.equal(normalizeEventName("interaction.created"), "interaction.created");
});

test("outbound capture: reconstructModelMessage reads the proto StepDeltaData text shape", () => {
    const msg = reconstructModelMessage([
        { event: "step.delta", index: 0, delta: { text: { text: "hello " } } },
        { event: "step.delta", index: 0, delta: { text: { text: "world" } } },
    ]);
    assert.ok(msg, "the proto TextDelta folds into a message");
    assert.equal(msg!.text, "hello world");
    assert.equal(msg!.role, "assistant");
});

// ── current-turn input: Connect `inputs` / REST `input` (the server-state default) ──
//
// A server-state (default) request chains via `previous_interaction_id` and
// sends ONLY this turn's new input — Connect `inputs` (events.proto field 6,
// repeated Step) or REST `input` (a bare string / a list of steps). The history
// stays server-side, so `initial_steps` is empty on these. Without reading
// `inputs`/`input`, interactionsToCore would return zero messages and the
// kernel would never see the new user turn — the most common shape after the
// first exchange.

test("convert: interactionsToCore reads the current turn from Connect `inputs`", () => {
    const req: CreateInteractionRequest = {
        previous_interaction_id: "int-1",
        inputs: [{ type: "user_input", content: "what about the tests?" }],
    };
    const { msgs } = interactionsToCore(req);
    assert.equal(msgs.length, 1, "the new input step survives");
    assert.equal(msgs[0]!.role, "user");
    assert.equal(msgs[0]!.text, "what about the tests?");
});

test("convert: interactionsToCore reads the bare REST `input` string", () => {
    // The docs' simple create: { model, input: "..." } — `input` is a bare string.
    const req = { model: "gemini-x", input: "hello there" } as unknown as CreateInteractionRequest;
    const { msgs } = interactionsToCore(req);
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0]!.role, "user");
    assert.equal(msgs[0]!.text, "hello there");
});

test("convert: interactionsToCore reads a REST `input` that is a list of steps", () => {
    // `InteractionsInput.ofSteps` serializes `input` as an array of Step objects.
    const req = {
        model: "gemini-x",
        input: [{ type: "user_input", content: "hello" }, { type: "model_output", content: "hi" }],
    } as unknown as CreateInteractionRequest;
    const { msgs } = interactionsToCore(req);
    assert.equal(msgs.length, 2);
    assert.deepEqual(
        msgs.map((m) => [m.role, m.text]),
        [["user", "hello"], ["assistant", "hi"]],
    );
});

test("convert: interactionsToCore puts client-side history BEFORE the current `inputs`", () => {
    const req: CreateInteractionRequest = {
        initial_steps: [{ type: "user_input", content: "first" }],
        inputs: [{ type: "user_input", content: "second" }],
    };
    const { msgs } = interactionsToCore(req);
    assert.deepEqual(
        msgs.map((m) => m.text),
        ["first", "second"],
        "history ++ current order is preserved",
    );
});

test("detect: isInteractionsRequest matches the Connect `config` oneof members", () => {
    // A Connect create keyed by the model config (no step list, no previous id):
    // the `model_interaction` / `agent_interaction` member alone identifies it.
    assert.equal(isInteractionsRequest({ model_interaction: { model: "gemini-x" } }), true);
    assert.equal(isInteractionsRequest({ agent_interaction: { agent: "deep-research" } }), true);
    // The common shape: a model config + this turn's inputs.
    assert.equal(isInteractionsRequest({ model_interaction: { model: "gemini-x" }, inputs: [{ type: "user_input" }] }), true);
});