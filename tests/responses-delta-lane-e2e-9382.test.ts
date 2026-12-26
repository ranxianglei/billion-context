// [#9382] responses delta lane — full decision-chain integration test.
//
// Ties the NEW protocol's pieces together over a REAL egress ledger: an
// anchored responses request is probed (probeIncrResend), assembled from the
// ledger (assembleIncrementalView → seed + decoded tail), the relay decision is
// made (resolveResponsesRelay → CONTINUE on an observed wire tail), and the
// outbound body is rendered (responses adapter toWire → delta only +
// previous_response_id = the observed wire response id). This is the
// egress-mode acceptance for the new protocol (issue #9382 point 4): the
// ledger rid is the content truth, the wire reference is the observed response
// id, and the upstream row carries ONLY the delta — never the re-uploaded
// prefix.

import { test } from "node:test";
import assert from "node:assert/strict";
import { acpTag, indexToRef } from "acp-kernel";
import { probeIncrResend, assembleIncrementalView, type IncrProbeHit } from "../src/server/egress-incremental.ts";
import { renderAnchorTag } from "../src/server/egress-anchor.ts";
import {
    resolveResponsesRelay,
    resolveResponsesDelta,
    recordResponsesWireTail,
    RESPONSES_REANCHOR_KEY,
    type ResponsesRelayDecision,
} from "../src/server/responses-delta-lane.ts";
import { CONVERTERS } from "../src/server/lane-converters.ts";
import { _setStoreForTest } from "../src/persist.ts";
import type { SessionStore } from "../src/persist.ts";
import type { ToWireArgs } from "../src/server/lane-runtime.ts";
import type { EgressOpLogStore, EgressSourceMsg } from "../src/storage/egress-record.ts";
import type { Session } from "../src/session.ts";

process.env.BILI_PERSIST_ZSTD = "0";
process.env.BILI_STORAGE_UNIFIED = "full";

const LOG = (): ((level: string, msg: string) => void) => () => {};
const adapter = CONVERTERS.responses;

// --- ledger fixture (system + req rid1 + res rid2 anchor) -------------------

interface MockRow {
    rid?: number; msgid: string; partNum?: number; tokens: number; type: string;
    bytes: string; role?: string; direction?: "req" | "res";
}
function mockStore(rows: MockRow[]): EgressOpLogStore {
    return { egressStateView: () => rows as never } as unknown as EgressOpLogStore;
}
function coreRow(rid: number, id: string, role: "user" | "assistant", text: string, direction: "req" | "res"): MockRow {
    return { rid, msgid: id, partNum: 0, tokens: 1, type: "text", bytes: JSON.stringify({ id, role, contentType: "text", text }), role, direction };
}
const systemRow = (text: string): MockRow => ({ rid: 0, msgid: "egress-system", partNum: 0, tokens: 1, type: "system", bytes: text, role: "system", direction: "req" });

// A server-reply element carrying the record-time res citation tag PLUS the
// reply-end wire anchor that anchorTag() mints (#9036) — the probe forks at the
// anchor, so the echoed fixture must carry it.
function resContent(rid: number, text: string, tokens = 1): string {
    return acpTag(indexToRef(rid), tokens, "assistant", undefined, "res") + "\n" + text + renderAnchorTag(rid);
}
function resElResponses(rid: number, text: string): unknown {
    return { role: "assistant", content: resContent(rid, text) };
}
function userElResponses(text: string): unknown {
    return { role: "user", content: text };
}
function responsesBody(input: unknown[], extra: Record<string, unknown> = {}): string {
    return JSON.stringify({ model: "test-model", input, ...extra });
}

const LEDGER: MockRow[] = [
    systemRow("SYS"),
    coreRow(1, "u1", "user", "hello PREFIX", "req"),
    coreRow(2, "a2", "assistant", "world PREFIX", "res"),
];

function probeResponses(body: string): IncrProbeHit {
    const r = probeIncrResend({
        gate: { protocol: "responses", hasIdentity: true, pfOwned: false, responsesCompact: false },
        bodyText: body,
        gateOn: true,
    });
    assert.ok(r !== null, "the anchored responses body must probe-hit");
    return r.hit;
}

function sessionStub(): Session {
    return { id: "sess-responses-delta", metadata: {} } as unknown as Session;
}

// A key-aware session_ext store stub (#9392: the wire tail is PERSISTED via
// session_ext, so the stub must support set/delete and read back what was
// written; the re-anchor key returns the pending-fold flag).
function extStore(opts: { foldFlag?: boolean } = {}): SessionStore {
    const ext = new Map<string, unknown>();
    return {
        getSessionExt: (_sid: string, key: string) => {
            if (key === RESPONSES_REANCHOR_KEY) return opts.foldFlag ? true : undefined;
            return ext.get(key);
        },
        setSessionExt: (_sid: string, key: string, value: unknown) => { ext.set(key, value); },
        deleteSessionExt: (_sid: string, key: string) => { ext.delete(key); return 1; },
    } as unknown as SessionStore;
}

// --- the full chain ---------------------------------------------------------

test("responses delta lane: probe → ledger assemble → relay CONTINUE → toWire sends ONLY the delta", () => {
    // The client echoes the booked reply's wire anchor and appends a new tail.
    const body = responsesBody([
        { role: "system", content: "SYS" },
        userElResponses("hello PREFIX"),
        resElResponses(2, "world PREFIX"),
        userElResponses("NEW TAIL DELTA"),
    ]);
    const hit = probeResponses(body);
    assert.equal(hit.anchorRid, 2);
    assert.equal(hit.arrayKey, "input", "the responses conversation array is 'input'");

    // Assemble from the ledger: seed = rows 0..anchor, tail = the decoded new element.
    const v = assembleIncrementalView({ hit, st: mockStore(LEDGER), sessionId: "sess-responses-delta", log: LOG() });
    assert.ok(v !== null);
    assert.equal(v.seedCount, 2, "seed = the two ledger rows up to the anchor");
    assert.equal(v.tailCount, 1, "one new tail element");
    assert.deepEqual(v.core.map((m) => m.text), ["hello PREFIX", "world PREFIX", "NEW TAIL DELTA"]);

    // The server observed an upstream response id this turn (thread-tracking style).
    const session = sessionStub();
    // No fold pending → the relay continues on the observed wire tail. The
    // tail is persisted (#9392), so the store must be live BEFORE the record.
    _setStoreForTest(extStore());
    recordResponsesWireTail(session, "resp_observed_42");
    const relay: ResponsesRelayDecision = resolveResponsesRelay(session);
    assert.equal(relay.mode, "continue");
    assert.equal(relay.previousResponseId, "resp_observed_42");
    assert.equal(relay.reanchored, false);

    // Render the outbound body exactly as lane-run does: delta lane on, tailFrom
    // = the ledger seed count.
    const wire = adapter.toWire({
        core: v.core as never,
        nudgeText: undefined,
        model: "gpt-test",
        flowSystem: "SYS",
        tools: undefined,
        parsed: { model: "gpt-test", previous_response_id: "client_stale_id" },
        session,
        stream: true,
        opts: {},
        config: {},
        upstreamOrigin: "http://127.0.0.1:1",
        strictEchoArmed: false,
        log: LOG(),
        relay: { responsesDelta: resolveResponsesDelta(v.reconcile, relay, v.seedCount) },
    } as unknown as ToWireArgs);

    const input = wire.input as Array<{ role?: string; content?: unknown }>;
    // ONLY the delta rides upstream — the ledger prefix is NOT re-uploaded.
    assert.equal(input.length, 1, "the delta = core.slice(seedCount) = [NEW TAIL DELTA]");
    const serialized = JSON.stringify(input);
    assert.ok(serialized.includes("NEW TAIL DELTA"), "the new tail is present");
    assert.ok(!serialized.includes("hello PREFIX"), "the ledger prefix is NOT re-uploaded");
    assert.ok(!serialized.includes("world PREFIX"), "the ledger prefix is NOT re-uploaded");
    // The wire reference is the OBSERVED response id, overriding the client's stale one.
    assert.equal(wire.previous_response_id, "resp_observed_42");
    // The chain already carries the system context — no developer re-injection.
    assert.ok(!input.some((i) => i.role === "developer"), "no developer message on a delta continue");
});

test("responses delta lane: a fold forces the next turn to re-anchor (CREATE, full re-upload)", () => {
    const body = responsesBody([
        { role: "system", content: "SYS" },
        userElResponses("hello PREFIX"),
        resElResponses(2, "world PREFIX"),
        userElResponses("NEW TAIL DELTA"),
    ]);
    const hit = probeResponses(body);
    const v = assembleIncrementalView({ hit, st: mockStore(LEDGER), sessionId: "sess-responses-delta", log: LOG() });
    assert.ok(v !== null);

    const session = sessionStub();
    // A fold is pending → the relay re-anchors (CREATE) even though a wire tail exists.
    _setStoreForTest(extStore({ foldFlag: true }));
    recordResponsesWireTail(session, "resp_observed_42");
    const relay = resolveResponsesRelay(session);
    assert.equal(relay.mode, "create", "fold pending → CREATE, rebuild the continuation origin");
    assert.equal(relay.reanchored, true);

    const wire = adapter.toWire({
        core: v.core as never,
        nudgeText: undefined,
        model: "gpt-test",
        flowSystem: "SYS",
        tools: undefined,
        parsed: { model: "gpt-test" },
        session,
        stream: true,
        opts: {},
        config: {},
        upstreamOrigin: "http://127.0.0.1:1",
        strictEchoArmed: false,
        log: LOG(),
        relay: { responsesDelta: resolveResponsesDelta(v.reconcile, relay, v.seedCount) },
    } as unknown as ToWireArgs);

    const input = wire.input as Array<{ role?: string; content?: unknown }>;
    const serialized = JSON.stringify(input);
    // CREATE re-uploads the FULL view (seed + tail) so the upstream chain restarts.
    assert.ok(serialized.includes("hello PREFIX"), "CREATE re-uploads the full prefix");
    assert.ok(serialized.includes("NEW TAIL DELTA"));
    assert.equal(wire.previous_response_id, undefined, "CREATE strips previous_response_id (fresh chain)");
    assert.ok(input.some((i) => i.role === "developer"), "CREATE re-injects the system context");
});

test("responses delta lane: no observed wire tail yet → CREATE (cold start, full upload)", () => {
    const body = responsesBody([
        { role: "system", content: "SYS" },
        userElResponses("hello PREFIX"),
        resElResponses(2, "world PREFIX"),
        userElResponses("NEW TAIL DELTA"),
    ]);
    const hit = probeResponses(body);
    const v = assembleIncrementalView({ hit, st: mockStore(LEDGER), sessionId: "sess-responses-delta", log: LOG() });
    assert.ok(v !== null);

    // Cold start: no wire tail recorded yet (first turn of the session, or
    // after a self-heal reset — the LEDGER rid is the durable content truth).
    const session = sessionStub();
    _setStoreForTest(extStore());
    const relay = resolveResponsesRelay(session);
    assert.equal(relay.mode, "create", "no wire tail → CREATE (the durable ledger seed re-anchors upstream)");
    assert.equal(relay.reanchored, false);
});

test("responses delta lane: a reconcile turn (#9301) forces CREATE even when the relay says CONTINUE", () => {
    // #9382 review C1. A reply was generated and booked (rid3) but its delivery was
    // LOST — the client never saw it and keeps echoing the older anchor (rid2). The
    // ledger retires the orphan row (rid3); but the wire tail was recorded at
    // GENERATION time (core.ts finally) and still references rid3's response id. A
    // CONTINUE here would chain the delta AFTER a reply the ledger retired —
    // permanently diverging the upstream chain from the ledger (the content-truth
    // invariant this issue exists to protect). The reconcile turn must force CREATE
    // (full re-upload re-anchors the chain root to the ledger), NOT chain.
    const LEDGER_RECONCILE: MockRow[] = [
        systemRow("SYS"),
        coreRow(1, "u1", "user", "hello PREFIX", "req"),
        coreRow(2, "a2", "assistant", "world PREFIX", "res"),
        coreRow(3, "a3", "assistant", "LOST REPLY (delivery lost)", "res"),
    ];
    // The client echoes the OLDER anchor (rid2) + a new tail.
    const body = responsesBody([
        { role: "system", content: "SYS" },
        userElResponses("hello PREFIX"),
        resElResponses(2, "world PREFIX"),
        userElResponses("NEW TAIL DELTA"),
    ]);
    const hit = probeResponses(body);
    assert.equal(hit.anchorRid, 2);

    // lastAnchorRid=3: the server issued an anchor for rid3 (the lost reply), but
    // the client's anchor (rid2) is BEHIND the last issued anchor → reconcile.
    const v = assembleIncrementalView({ hit, st: mockStore(LEDGER_RECONCILE), sessionId: "sess-responses-delta", log: LOG(), lastAnchorRid: 3 });
    assert.ok(v !== null);
    assert.equal(v.reconcile, true, "a behind-but-live anchor is a reconciliation (#9301)");
    assert.equal(v.reconcileAnchorRid, 2);
    assert.equal(v.seedCount, 2, "the seed stops at the client's anchor — rid3 is an orphan, retired, not served");

    // The wire tail was recorded at generation time → the relay alone says CONTINUE.
    const session = sessionStub();
    _setStoreForTest(extStore());
    recordResponsesWireTail(session, "resp_lost_rid3");
    const relay = resolveResponsesRelay(session);
    assert.equal(relay.mode, "continue", "the relay alone would CONTINUE on the recorded wire tail");

    // But the reconcile turn forces CREATE — the chain root is re-anchored to the
    // ledger, NOT chained after the retired reply (resolveResponsesDelta override).
    const wire = adapter.toWire({
        core: v.core as never,
        nudgeText: undefined,
        model: "gpt-test",
        flowSystem: "SYS",
        tools: undefined,
        parsed: { model: "gpt-test", previous_response_id: "client_stale_id" },
        session,
        stream: true,
        opts: {},
        config: {},
        upstreamOrigin: "http://127.0.0.1:1",
        strictEchoArmed: false,
        log: LOG(),
        relay: { responsesDelta: resolveResponsesDelta(v.reconcile, relay, v.seedCount) },
    } as unknown as ToWireArgs);

    const input = wire.input as Array<{ role?: string; content?: unknown }>;
    const serialized = JSON.stringify(input);
    // CREATE re-uploads the FULL served view (seed up to the client's anchor + tail).
    assert.ok(serialized.includes("hello PREFIX"), "CREATE re-uploads the full prefix");
    assert.ok(serialized.includes("NEW TAIL DELTA"));
    // The retired orphan reply is NOT in the served view → NOT re-uploaded.
    assert.ok(!serialized.includes("LOST REPLY"), "the retired orphan reply (#9301) is NOT re-uploaded");
    // No chaining after a retired reply — the wire reference is stripped, fresh chain.
    assert.equal(wire.previous_response_id, undefined, "CREATE strips previous_response_id — no chaining after a retired reply");
    assert.ok(input.some((i) => i.role === "developer"), "CREATE re-injects the system context");
});
