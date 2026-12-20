// #8966 egress-plane incremental-resend arm — rid-anchored.
//
// Covers the probe (rid anchor location + gates + fail-soft) and the ledger
// assembly (seed-from-ledger + decoded tail), for all four wire protocols.
// The anchor is the server-issued ACP rid tag the client echoed back — NEVER a
// byte prefix. Every non-certain checkpoint must degrade to the legacy full
// parse (null / undefined), byte-identical to pre-#8966 behavior.

import { test } from "node:test";
import assert from "node:assert/strict";
import { acpTag, indexToRef } from "acp-kernel";
import type { BiliMessage } from "acp-kernel/wire";
import {
    probeIncrResend,
    assembleIncrementalView,
    tryAssembleIncrView,
    incrArrayKey,
    INCR_MIN_BODY_BYTES,
    INCR_MAX_TAIL_ELEMENTS,
    type IncrGate,
    type IncrProbeHit,
} from "../src/server/egress-incremental.ts";
import { egressAppendTurn, egressFlowWalkBack, egressStateAt, egressStateRead } from "../src/storage/egress-state.ts";
import { recordEgressTurn, type EgressOpLogStore } from "../src/storage/egress-record.ts";
import { rebuildCoreFromLog } from "../src/storage/egress-serve.ts";
import { openSqliteDatabase } from "../src/storage/driver.ts";
import { migrateSchema } from "../src/storage/schema.ts";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

process.env.BILI_PERSIST_ZSTD = "0";
const hermetic = fs.mkdtempSync(path.join(os.tmpdir(), "bili-egress-incr-hermetic-"));
process.env.BILI_CONFIG_FILE = path.join(hermetic, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "legacy";

const LOG = (): ((level: string, msg: string) => void) => () => {};

// --- body builders -----------------------------------------------------------

/** The record-time res citation tag exactly as stampEgressOpCitations mints
 *  it: acpTag(indexToRef(rid), tokens, type, undefined, "res") + "\n" + body. */
function resContent(rid: number, text: string, tokens = 1): string {
    return acpTag(indexToRef(rid), tokens, "assistant", undefined, "res") + "\n" + text;
}

function openaiBody(messages: unknown[], extra: Record<string, unknown> = {}): string {
    return JSON.stringify({ model: "test-model", messages, ...extra });
}
function anthropicBody(messages: unknown[], extra: Record<string, unknown> = {}): string {
    return JSON.stringify({ model: "test-model", max_tokens: 64, messages, ...extra });
}
function googleBody(contents: unknown[], extra: Record<string, unknown> = {}): string {
    return JSON.stringify({ model: "test-model", contents, ...extra });
}
function responsesBody(input: unknown[], extra: Record<string, unknown> = {}): string {
    return JSON.stringify({ model: "test-model", input, ...extra });
}

const baseGate = (over: Partial<IncrGate> = {}): IncrGate => ({
    protocol: "openai",
    bodyBytes: INCR_MIN_BODY_BYTES,
    hasIdentity: true,
    pfOwned: false,
    pluginLane: false,
    responsesCompact: false,
    ...over,
});

// --- probeIncrResend: anchor location ----------------------------------------

test("probe: openai locates the last value-start res tag as the rid anchor", () => {
    const body = openaiBody([
        { role: "user", content: "hello" },
        { role: "assistant", content: resContent(2, "world") },
        { role: "user", content: "third" },
    ]);
    const r = probeIncrResend({ gate: baseGate(), bodyText: body, gateOn: true, featureOn: true });
    assert.ok(r !== null, "hit expected");
    assert.equal(r.hit.anchorRid, 2);
    assert.equal(r.hit.anchorIndex, 1);
    assert.equal(r.hit.total, 3);
    assert.equal(r.hit.arrayKey, "messages");
    assert.equal(r.hit.protocol, "openai");
    // synth carries the decoded scalars, conversation array = null marker
    assert.equal(r.synth.model, "test-model");
    assert.equal(r.synth.messages, null);
});

test("probe: a model echo of a res tag mid-text is NOT an anchor (value-start only)", () => {
    const body = openaiBody([
        { role: "user", content: "hello" },
        // res tag here is value-start (the real anchor)
        { role: "assistant", content: resContent(2, "world") },
        // a later element whose text MENTIONS a res tag mid-text (preceded by a
        // space, not the opening quote) — must be skipped, not taken as anchor
        { role: "user", content: `look at <acp dir="res" tokens="1" type="assistant">m00009</acp> inline` },
    ]);
    const r = probeIncrResend({ gate: baseGate(), bodyText: body, gateOn: true, featureOn: true });
    assert.ok(r !== null);
    assert.equal(r.hit.anchorRid, 2, "the mid-text echo (rid 9) must not win over the value-start tag (rid 2)");
    assert.equal(r.hit.anchorIndex, 1);
});

test("probe: no res tag -> null (legacy full parse)", () => {
    const body = openaiBody([
        { role: "user", content: "hello" },
        { role: "user", content: "third" },
    ]);
    assert.equal(probeIncrResend({ gate: baseGate(), bodyText: body, gateOn: true, featureOn: true }), null);
});

test("probe: a dir=req tag is not an anchor (only res replies anchor)", () => {
    const reqTag = acpTag(indexToRef(3), 1, "user", undefined, "req") + "\n" + "hello";
    const body = openaiBody([
        { role: "user", content: reqTag },
        { role: "user", content: "third" },
    ]);
    assert.equal(probeIncrResend({ gate: baseGate(), bodyText: body, gateOn: true, featureOn: true }), null);
});

test("probe: anchor on the LAST element (empty tail) -> null", () => {
    const body = openaiBody([
        { role: "user", content: "hello" },
        { role: "assistant", content: resContent(2, "world") },
    ]);
    assert.equal(probeIncrResend({ gate: baseGate(), bodyText: body, gateOn: true, featureOn: true }), null);
});

test("probe: gates off / lane owned / small body / oversized tail -> null", () => {
    const body = openaiBody([
        { role: "user", content: "hello" },
        { role: "assistant", content: resContent(2, "world") },
        { role: "user", content: "third" },
    ]);
    assert.equal(probeIncrResend({ gate: baseGate(), bodyText: body, gateOn: false, featureOn: true }), null, "egress plane gate off");
    assert.equal(probeIncrResend({ gate: baseGate(), bodyText: body, gateOn: true, featureOn: false }), null, "feature flag off");
    assert.equal(probeIncrResend({ gate: baseGate({ pfOwned: true }), bodyText: body, gateOn: true, featureOn: true }), null, "pf lane owns it");
    assert.equal(probeIncrResend({ gate: baseGate({ pluginLane: true }), bodyText: body, gateOn: true, featureOn: true }), null, "plugin lane");
    assert.equal(probeIncrResend({ gate: baseGate({ responsesCompact: true }), bodyText: body, gateOn: true, featureOn: true }), null, "compact passthrough");
    assert.equal(probeIncrResend({ gate: baseGate({ bodyBytes: INCR_MIN_BODY_BYTES - 1 }), bodyText: body, gateOn: true, featureOn: true }), null, "below the 1MiB floor");
    // oversized tail
    const many = [{ role: "user", content: "hello" }, { role: "assistant", content: resContent(2, "world") }];
    for (let i = 0; i < INCR_MAX_TAIL_ELEMENTS + 1; i++) many.push({ role: "user", content: "x" + i });
    assert.equal(probeIncrResend({ gate: baseGate(), bodyText: openaiBody(many), gateOn: true, featureOn: true }), null, "tail over the cap");
});

test("probe: #7857 identity — no conversation header AND no prompt_cache_key -> null", () => {
    const body = openaiBody([
        { role: "user", content: "hello" },
        { role: "assistant", content: resContent(2, "world") },
        { role: "user", content: "third" },
    ]);
    assert.equal(probeIncrResend({ gate: baseGate({ hasIdentity: false }), bodyText: body, gateOn: true, featureOn: true }), null, "no identity at all");
});

test("probe: #7857 identity — prompt_cache_key alone is a safe identity when no conversation header", () => {
    const body = openaiBody(
        [
            { role: "user", content: "hello" },
            { role: "assistant", content: resContent(2, "world") },
            { role: "user", content: "third" },
        ],
        { prompt_cache_key: "sess-abc" },
    );
    const r = probeIncrResend({ gate: baseGate({ hasIdentity: false }), bodyText: body, gateOn: true, featureOn: true });
    assert.ok(r !== null, "a prompt_cache_key is a scanned top-level string identity");
    assert.equal(r.hit.anchorRid, 2);
});

test("probe: all four protocols resolve their conversation array key", () => {
    assert.equal(incrArrayKey("openai"), "messages");
    assert.equal(incrArrayKey("anthropic"), "messages");
    assert.equal(incrArrayKey("google"), "contents");
    assert.equal(incrArrayKey("responses"), "input");

    const gBody = googleBody([
        { role: "user", parts: [{ text: "hello" }] },
        { role: "model", parts: [{ text: resContent(2, "world") }] },
        { role: "user", parts: [{ text: "third" }] },
    ]);
    const g = probeIncrResend({ gate: baseGate({ protocol: "google" }), bodyText: gBody, gateOn: true, featureOn: true });
    assert.ok(g !== null);
    assert.equal(g.hit.arrayKey, "contents");
    assert.equal(g.hit.anchorRid, 2);

    const rBody = responsesBody([
        { role: "user", content: "hello" },
        { role: "assistant", content: resContent(2, "world") },
        { role: "user", content: "third" },
    ]);
    const r = probeIncrResend({ gate: baseGate({ protocol: "responses" }), bodyText: rBody, gateOn: true, featureOn: true });
    assert.ok(r !== null);
    assert.equal(r.hit.arrayKey, "input");
    assert.equal(r.hit.anchorRid, 2);

    const aBody = anthropicBody([
        { role: "user", content: "hello" },
        { role: "assistant", content: resContent(2, "world") },
        { role: "user", content: "third" },
    ]);
    const a = probeIncrResend({ gate: baseGate({ protocol: "anthropic" }), bodyText: aBody, gateOn: true, featureOn: true });
    assert.ok(a !== null);
    assert.equal(a.hit.arrayKey, "messages");
    assert.equal(a.hit.anchorRid, 2);
});

// --- assembleIncrementalView: ledger seed + decoded tail ---------------------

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

function hitFrom(body: string, protocol: IncrGate["protocol"] = "openai"): IncrProbeHit {
    const r = probeIncrResend({ gate: baseGate({ protocol }), bodyText: body, gateOn: true, featureOn: true });
    assert.ok(r !== null, "probe must hit to build a test hit");
    return r.hit;
}

test("assemble: seed comes from the ledger, tail is decoded — prefix churn is irrelevant", () => {
    // ledger: system + req rid1 + res rid2 (the anchor)
    const rows = [
        systemRow("SYS"),
        coreRow(1, "u1", "user", "hello", "req"),
        coreRow(2, "a2", "assistant", "world", "res"),
    ];
    // body: the client RE-SERIALIZED the prefix differently (whitespace/key
    // order churn) but echoed the res tag; the new turn is appended.
    const body = openaiBody([
        { role: "user", content: "hello" },
        { role: "assistant", content: resContent(2, "world") },
        { role: "user", content: "third" },
    ]);
    const hit = hitFrom(body);
    const v = assembleIncrementalView({ hit, st: mockStore(rows), sessionId: "s", log: LOG() });
    assert.ok(v !== null, "assemble must succeed");
    assert.equal(v.seedCount, 2, "seed = ledger rows 0..anchor (system skipped)");
    assert.equal(v.tailCount, 1);
    assert.equal(v.core.length, 3);
    assert.deepEqual(v.core.map((m) => m.text), ["hello", "world", "third"]);
    assert.deepEqual(v.core.map((m) => m.role), ["user", "assistant", "user"]);
    assert.equal(v.systemText, "SYS", "system text comes from the ledger system row");
});

test("assemble: a STALE anchor (not the ledger's last res rid) -> null", () => {
    const rows = [
        systemRow("SYS"),
        coreRow(1, "u1", "user", "hello", "req"),
        coreRow(2, "a2", "assistant", "world", "res"),
        coreRow(4, "a4", "assistant", "newer", "res"),
    ];
    // body echoes the OLDER res tag (rid 2), but the ledger's last res is rid 4
    const body = openaiBody([
        { role: "user", content: "hello" },
        { role: "assistant", content: resContent(2, "world") },
        { role: "user", content: "third" },
    ]);
    const hit = hitFrom(body);
    assert.equal(hit.anchorRid, 2);
    const v = assembleIncrementalView({ hit, st: mockStore(rows), sessionId: "s", log: LOG() });
    assert.equal(v, null, "stale anchor must degrade to the legacy full parse");
});

test("assemble: anchor rid is not a res row in the ledger -> null", () => {
    const rows = [
        systemRow("SYS"),
        coreRow(1, "u1", "user", "hello", "req"),
        coreRow(2, "a2", "assistant", "world", "res"),
    ];
    // body's last res tag is rid 7, which the ledger never issued
    const body = openaiBody([
        { role: "user", content: "hello" },
        { role: "assistant", content: resContent(2, "world") },
        { role: "user", content: "mid" },
        { role: "assistant", content: resContent(7, "later") },
        { role: "user", content: "third" },
    ]);
    const hit = hitFrom(body);
    assert.equal(hit.anchorRid, 7);
    const v = assembleIncrementalView({ hit, st: mockStore(rows), sessionId: "s", log: LOG() });
    assert.equal(v, null, "an anchor rid absent from the ledger degrades to legacy");
});

test("assemble: empty seed (anchor is the ledger's first content row, nothing before it but system) -> still assembles", () => {
    // anchor res is the FIRST content row; seed = [that res row] only
    const rows = [
        systemRow("SYS"),
        coreRow(2, "a2", "assistant", "world", "res"),
    ];
    const body = openaiBody([
        { role: "assistant", content: resContent(2, "world") },
        { role: "user", content: "third" },
    ]);
    const hit = hitFrom(body);
    const v = assembleIncrementalView({ hit, st: mockStore(rows), sessionId: "s", log: LOG() });
    assert.ok(v !== null);
    assert.equal(v.seedCount, 1, "seed = just the anchor res row");
    assert.equal(v.core.length, 2);
    assert.deepEqual(v.core.map((m) => m.text), ["world", "third"]);
});

test("assemble: a tail carrying system content -> null (anchor mis-placed)", () => {
    const rows = [
        systemRow("SYS"),
        coreRow(1, "u1", "user", "hello", "req"),
        coreRow(2, "a2", "assistant", "world", "res"),
    ];
    // openai: a system message AFTER the anchor — the tail would carry system
    const body = openaiBody([
        { role: "user", content: "hello" },
        { role: "assistant", content: resContent(2, "world") },
        { role: "system", content: "you are a pirate" },
        { role: "user", content: "third" },
    ]);
    const hit = hitFrom(body);
    const v = assembleIncrementalView({ hit, st: mockStore(rows), sessionId: "s", log: LOG() });
    assert.equal(v, null, "a system element in the tail means the anchor was mis-placed");
});

test("assemble: ledger store unavailable (egressStateView throws) -> null", () => {
    const rows = [systemRow("SYS"), coreRow(1, "u1", "user", "hello", "req"), coreRow(2, "a2", "assistant", "world", "res")];
    const boom = { egressStateView: () => { throw new Error("db down"); } } as unknown as EgressOpLogStore;
    const body = openaiBody([
        { role: "user", content: "hello" },
        { role: "assistant", content: resContent(2, "world") },
        { role: "user", content: "third" },
    ]);
    const hit = hitFrom(body);
    assert.equal(assembleIncrementalView({ hit, st: boom, sessionId: "s", log: LOG() }), null);
});

// --- tryAssembleIncrView: lane-side entry guards -----------------------------

test("tryAssemble: undefined hit / reprepare / internal fallback / null store -> undefined", () => {
    const rows = [systemRow("SYS"), coreRow(1, "u1", "user", "hello", "req"), coreRow(2, "a2", "assistant", "world", "res")];
    const st = mockStore(rows);
    const body = openaiBody([
        { role: "user", content: "hello" },
        { role: "assistant", content: resContent(2, "world") },
        { role: "user", content: "third" },
    ]);
    const hit = hitFrom(body);
    const base = { isReprepare: false, internalFallback: false, st, sessionId: "s", log: LOG() };
    assert.equal(tryAssembleIncrView({ ...base, incrHit: undefined }), undefined, "no hit");
    assert.equal(tryAssembleIncrView({ ...base, incrHit: hit, isReprepare: true }), undefined, "re-prepare re-decodes the real body");
    assert.equal(tryAssembleIncrView({ ...base, incrHit: hit, internalFallback: true }), undefined, "internal fallback turn");
    assert.equal(tryAssembleIncrView({ ...base, incrHit: hit, st: null }), undefined, "store unavailable");
    const v = tryAssembleIncrView({ ...base, incrHit: hit });
    assert.ok(v !== null && v !== undefined, "the armed path assembles");
});

// --- integration: real ledger, real body, full probe -> assemble --------------

interface Harness {
    db: ReturnType<typeof openSqliteDatabase>["db"];
    store: EgressOpLogStore;
    dir: string;
}
function open(): Harness {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-egress-incr-"));
    const { db } = openSqliteDatabase(path.join(dir, "index.db"));
    migrateSchema(db);
    const store = {
        egressAppendTurn: (sid: string, ops: Parameters<typeof egressAppendTurn>[2], baseSeq: number, nowMs: number) => egressAppendTurn(db, sid, ops, nowMs, { baseSeq }),
        egressStateView: (sid: string) => egressStateRead(db, sid),
        egressStateViewAt: (sid: string, seq: number) => egressStateAt(db, sid, seq),
        egressStateMaxSeq: (sid: string) => (db.prepare(`SELECT COALESCE(MAX(op_seq), 0) AS mx FROM egress_flow WHERE session_id = ?`).get(sid) as { mx: number }).mx,
        egressStateTruncateAfter: (sid: string, seq: number) => Number(db.prepare(`DELETE FROM egress_flow WHERE session_id = ? AND op_seq > ?`).run(sid, seq).changes),
        egressFlowWalkBack: (sid: string) => egressFlowWalkBack(db, sid),
    } satisfies EgressOpLogStore;
    return { db, store, dir };
}
function close(H: Harness): void {
    H.db.close();
    fs.rmSync(H.dir, { recursive: true, force: true });
}

test("integration: a recorded turn's last res rid anchors a re-sent body; seed+tail rebuilds the full conversation", () => {
    const H = open();
    try {
        const S = "sess-incr-1";
        // Turn 1: the server records [user hello, assistant world(res)] with a system.
        const turn1: BiliMessage[] = [
            { id: "u1", role: "user", contentType: "text", text: "hello" } as BiliMessage,
            { id: "a2", role: "assistant", contentType: "text", text: "world", direction: "res" } as BiliMessage,
        ];
        const view = recordEgressTurn({ store: H.store, sessionId: S, prev: undefined, conversation: turn1, systemText: "SYS", nowMs: 1000 });
        // Read the ledger's LAST res rid (the number the client will echo back).
        let lastResRid = -1;
        for (const r of view) if (r.direction === "res" && typeof r.rid === "number" && r.rid >= 1) lastResRid = r.rid;
        assert.ok(lastResRid >= 1, "the recorded turn must have issued a res rid");

        // Turn 2 body: the proxy client re-sends the FULL conversation, echoing the
        // server's last reply (with its res tag) and appending a new user turn.
        // Pad past the 1MiB floor so the probe's size gate is honestly satisfied.
        const pad = "x".repeat(INCR_MIN_BODY_BYTES);
        const body = openaiBody([
            { role: "user", content: "hello" },
            { role: "assistant", content: resContent(lastResRid, "world") },
            { role: "user", content: pad },
            { role: "user", content: "third" },
        ]);
        assert.ok(body.length >= INCR_MIN_BODY_BYTES, "the body must honestly clear the 1MiB floor");

        const probe = probeIncrResend({ gate: baseGate({ bodyBytes: Buffer.byteLength(body) }), bodyText: body, gateOn: true, featureOn: true });
        assert.ok(probe !== null, "the probe must arm on the echoed res tag");
        assert.equal(probe.hit.anchorRid, lastResRid);

        const v = assembleIncrementalView({ hit: probe.hit, st: H.store, sessionId: S, log: LOG() });
        assert.ok(v !== null, "the ledger assembly must succeed against the real ledger");
        // The assembled core = ledger seed (hello, world) + decoded tail (pad, third).
        // The ledger seed rows carry the record-time egress-citation ACP tag
        // (stampEgressOpCitations); the live pipeline strips those via stripAcpTags
        // on the incoming-history path, so assert on the tag-stripped content.
        const stripLead = (t: string): string => t.replace(/^<acp\b[^>]*>[^<]*<\/acp>\n/, "");
        const texts = v.core.map((m) => (typeof m.text === "string" ? stripLead(m.text) : ""));
        assert.equal(texts[0], "hello");
        assert.equal(texts[1], "world");
        assert.equal(texts[texts.length - 1], "third", "the new user turn is the tail");
        assert.equal(v.systemText, "SYS");
        assert.ok(v.core.length >= 4, "seed + tail spans the whole conversation");
    } finally {
        close(H);
    }
});
