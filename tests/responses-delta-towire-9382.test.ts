// [#9382] responses delta lane — toWire rendering integration tests.
//
// The outbound half of the responses delta protocol lives in the responses
// adapter's toWire (lane-converters.ts): on a delta CONTINUE it renders ONLY the
// ledger-derived delta (core.slice(tailFrom)) and sets previous_response_id to
// the observed upstream wire tail; on CREATE (or no delta lane) it re-uploads the
// FULL view and strips previous_response_id (the existing full protocol,
// untouched). These pin that the delta lane renders a delta + wire reference,
// and — critically — that the old full protocol is byte-for-byte unchanged when
// no responsesDelta is present (issue #9382 point 4: two independent protocols).

import { test } from "node:test";
import assert from "node:assert/strict";
import { CONVERTERS } from "../src/server/lane-converters.ts";
import type { ToWireArgs } from "../src/server/lane-runtime.ts";

const adapter = CONVERTERS.responses;

interface CoreStub { id: string; role: string; contentType: string; text: string }
function coreMsg(id: string, role: string, text: string): CoreStub {
    return { id, role, contentType: "text", text };
}

// A four-message conversation: two "prefix" turns (m0,m1) the ledger already
// holds, then two "delta" turns (m2,m3) past a tailFrom:2 cut.
const CORE: CoreStub[] = [
    coreMsg("m0", "user", "user message 0 PREFIX"),
    coreMsg("m1", "assistant", "assistant reply 1 PREFIX"),
    coreMsg("m2", "user", "user message 2 DELTA"),
    coreMsg("m3", "assistant", "assistant reply 3 DELTA"),
];

function baseArgs(overrides: Partial<ToWireArgs>): ToWireArgs {
    return {
        core: [],
        nudgeText: undefined,
        model: "gpt-test",
        flowSystem: "",
        tools: undefined,
        parsed: {},
        session: { id: "sess-towire", metadata: {} },
        stream: true,
        opts: {},
        config: {},
        upstreamOrigin: "http://127.0.0.1:1",
        strictEchoArmed: false,
        log: () => {},
        ...overrides,
    } as unknown as ToWireArgs;
}

interface WireItem { type?: string; role?: string; content?: unknown }
function inputOf(body: Record<string, unknown>): WireItem[] {
    return body.input as WireItem[];
}
function dump(items: WireItem[]): string {
    return JSON.stringify(items);
}

// --- CONTINUE: delta only + wire reference ---------------------------------

test("continue renders ONLY the ledger-derived delta (core.slice(tailFrom)), not the full view", () => {
    const body = adapter.toWire(baseArgs({
        core: CORE as never,
        flowSystem: "You are a test assistant.",
        relay: { responsesDelta: { mode: "continue", previousResponseId: "resp_tail", tailFrom: 2 } },
    }));
    const input = inputOf(body);
    assert.equal(input.length, 2, "delta = core.slice(2) = [m2, m3]");
    const text = dump(input);
    assert.ok(text.includes("user message 2 DELTA"));
    assert.ok(text.includes("assistant reply 3 DELTA"));
    assert.ok(!text.includes("user message 0 PREFIX"), "the ledger prefix must NOT be re-uploaded");
    assert.ok(!text.includes("assistant reply 1 PREFIX"));
});

test("continue references the observed upstream response id, overriding the client's stale one", () => {
    const body = adapter.toWire(baseArgs({
        core: CORE as never,
        parsed: { model: "gpt-test", previous_response_id: "client_stale_id" },
        relay: { responsesDelta: { mode: "continue", previousResponseId: "resp_tail", tailFrom: 2 } },
    }));
    assert.equal(body.previous_response_id, "resp_tail");
});

test("continue does NOT re-inject the developer/system message (the chain already carries it)", () => {
    const body = adapter.toWire(baseArgs({
        core: CORE as never,
        flowSystem: "You are a test assistant.",
        relay: { responsesDelta: { mode: "continue", previousResponseId: "resp_tail", tailFrom: 2 } },
    }));
    const roles = inputOf(body).map((i) => i.role);
    assert.ok(!roles.includes("developer"), "no developer message on a delta continue");
    assert.ok(!roles.includes("system"), "no system message on a delta continue");
});

// --- CREATE / no delta lane: full protocol untouched -----------------------

test("no delta lane → FULL view + developer message, previous_response_id stripped (old protocol unchanged)", () => {
    const body = adapter.toWire(baseArgs({
        core: CORE as never,
        flowSystem: "You are a test assistant.",
        parsed: { model: "gpt-test", previous_response_id: "client_stale_id" },
        // no responsesDelta — the existing full protocol path
    }));
    const input = inputOf(body);
    // full = developer (injected) + 4 core items
    assert.equal(input.length, 5);
    const text = dump(input);
    assert.ok(text.includes("user message 0 PREFIX"), "the full view re-uploads the prefix");
    assert.ok(text.includes("assistant reply 1 PREFIX"));
    assert.ok(text.includes("user message 2 DELTA"));
    assert.ok(text.includes("assistant reply 3 DELTA"));
    assert.equal(body.previous_response_id, undefined, "previous_response_id stripped on the full protocol");
    assert.equal(input[0]?.role, "developer", "developer message injected at the head on CREATE");
    assert.ok(String(input[0]?.content ?? "").includes("You are a test assistant."));
});

test("mode:create on the delta lane also re-uploads full (no tailFrom → not a continue)", () => {
    const body = adapter.toWire(baseArgs({
        core: CORE as never,
        flowSystem: "You are a test assistant.",
        parsed: { model: "gpt-test" },
        relay: { responsesDelta: { mode: "create" } },
    }));
    const text = dump(inputOf(body));
    assert.ok(text.includes("user message 0 PREFIX"), "create re-uploads the full view");
    assert.equal(body.previous_response_id, undefined);
});

// --- empty delta (#8994 re-ask): input:[] + wire reference, pinned ----------

test("empty delta (tailCount=0) renders input:[] but still carries the wire reference", () => {
    // #8994: an empty tailSpans is a valid continue/re-ask — the client's request
    // adds nothing past the anchor. The delta lane slices to [] and still chains
    // on the observed upstream response id (the upstream sees "continue, no new
    // input"). This pins the behavior; whether an OpenAI-compatible upstream
    // accepts input:[] is a separate (unverified) question — see the PR notes.
    const body = adapter.toWire(baseArgs({
        core: CORE as never,
        flowSystem: "You are a test assistant.",
        relay: { responsesDelta: { mode: "continue", previousResponseId: "resp_tail", tailFrom: CORE.length } },
    }));
    const input = inputOf(body);
    assert.equal(input.length, 0, "empty delta → no items past the seed");
    assert.equal(body.previous_response_id, "resp_tail", "the wire reference still chains");
    const roles = input.map((i) => i.role);
    assert.ok(!roles.includes("developer"), "no developer message on an empty delta continue either");
});

// --- delta lane owns previous_response_id (ACP_KEEP_RESPONSE_ID review) ------

test("delta CREATE strips a client previous_response_id even though the delta lane is active", () => {
    // #9382 review (ACP_KEEP_RESPONSE_ID): when the delta lane is active the relay
    // owns previous_response_id — CREATE means a fresh chain, so the client's own
    // id must NOT survive (it would chain onto a response the proxy abandoned).
    const body = adapter.toWire(baseArgs({
        core: CORE as never,
        flowSystem: "You are a test assistant.",
        parsed: { model: "gpt-test", previous_response_id: "client_stale_id" },
        relay: { responsesDelta: { mode: "create" } },
    }));
    assert.equal(body.previous_response_id, undefined, "delta CREATE never carries a previous_response_id");
});

// --- nudge rides on top of the delta ---------------------------------------

test("nudge is appended after the delta on a continue", () => {
    const body = adapter.toWire(baseArgs({
        core: CORE as never,
        nudgeText: "continue please",
        relay: { responsesDelta: { mode: "continue", previousResponseId: "resp_tail", tailFrom: 2 } },
    }));
    const input = inputOf(body);
    assert.equal(input.length, 3, "2 delta items + 1 nudge");
    assert.equal(input[input.length - 1]?.role, "user");
    assert.equal(input[input.length - 1]?.content, "continue please");
});

// --- egress plane forces store=true so delta-lane chaining persists (#9404) --

test("egress plane forces store=true so upstream persists responses for delta-lane chaining", () => {
    // #9404: the delta lane chains on previous_response_id, which requires the
    // upstream to persist the referenced response. codex sends store=false;
    // sglang does not persist under store=false, so the next CONTINUE 404s with
    // "Response with id '...' not found". The responses adapter forces store=true
    // under the egress plane (also the Responses API default). Pin both directions.
    const prev = process.env.BILI_ROLLOUT_EGRESS_PLANE;
    try {
        // gate ON: store forced true regardless of the client's value
        process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
        const on = adapter.toWire(baseArgs({ core: CORE as never, parsed: { model: "gpt-test", store: false } }));
        assert.equal(on.store, true, "gate on forces store=true even when the client asked for false");

        // gate OFF: store untouched — the client's value is preserved (old full protocol)
        process.env.BILI_ROLLOUT_EGRESS_PLANE = "0";
        const off = adapter.toWire(baseArgs({ core: CORE as never, parsed: { model: "gpt-test", store: false } }));
        assert.equal(off.store, false, "gate off leaves the client's store untouched");
    } finally {
        if (prev === undefined) delete process.env.BILI_ROLLOUT_EGRESS_PLANE;
        else process.env.BILI_ROLLOUT_EGRESS_PLANE = prev;
    }
});
