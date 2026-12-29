/**
 * #9570 point 2 — "compress 成功/失败需要可靠的判断方式——不要靠匹配回复文字":
 * every compress attempt (success AND refusal) leaves a machine-readable
 * record in the store, so "did the fold happen / why not" is answered by
 * READING THE STORE — never by matching the receipt text.
 *
 * Two carriers, one record shape (CompressResultRecord):
 *  - success → the block plane: the fold's record is stamped onto the
 *    BIRTHED blocks' egress_block_state payload (compressResult field).
 *    "产出了 block 即成功" — the block IS the success proof; the record
 *    carries the verdict code + counts. It is a BIRTH FACT: later turn
 *    pickups carry it forward from the stored snapshot (the #8242/#8312
 *    carry-forward discipline), so no spurious U rows ever appear.
 *  - every attempt (incl. refusals, which produce NO block) → the session
 *    plane: session_ext["compress:last-result"]. The block plane cannot
 *    host a blockless attempt (fabricating a block would be a data-model
 *    lie); session_ext is the schema-documented host-state escape hatch.
 *    Fork does not copy session_ext — documented, by design.
 *
 * The writer (recordCompressAttempt) gates on egressAuthority — the issue
 * scopes this to eg mode — and fails loud on anything it cannot record
 * (rule 0: no silent fallback), while a STORE write failure is logged and
 * swallowed (the fold already happened; bookkeeping must not kill it —
 * the re-anchor precedent in egress-fold-booking.ts).
 */

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
    LAST_COMPRESS_RESULT_KEY,
    buildCompressResultRecord,
    compressResultSucceeded,
    parseCompressResultRecord,
    readLastCompressResult,
    recordCompressAttempt,
    type CompressResultRecord,
} from "../src/compress-result.ts";
import {
    buildEgressBlockSnapshots,
    diffBlockSet,
    type EgressBlockSnapshot,
} from "../src/storage/egress-block.ts";
import { createInitialState, type CompressionBlock, type CompressionState } from "acp-kernel";
import { SessionStore, _setStoreForTest, getStore } from "../src/persist.ts";
import type { Session } from "../src/session.ts";
import type { ProxyToolResult } from "../src/proxy-tool-result.ts";

// ---------------------------------------------------------------- helpers

const tmpRoot = mkdtempSync(path.join(tmpdir(), "bili-compress-result-"));
after(() => {
    rmSync(tmpRoot, { recursive: true, force: true });
});

function freshStore(name: string): SessionStore {
    return new SessionStore({ dir: path.join(tmpRoot, name), enabled: true, debounceMs: 0 });
}

function egressSession(id: string): Session {
    return { id, metadata: { egressAuthority: true } } as unknown as Session;
}

function plainSession(id: string): Session {
    return { id, metadata: {} } as unknown as Session;
}

function block(over: Partial<CompressionBlock> = {}): CompressionBlock {
    return {
        blockId: "b1",
        runId: "r1",
        tier: 1,
        summary: "a summary",
        directMessageIds: ["r1", "r2", "r3"],
        effectiveMessageIds: ["r1", "r2", "r3"],
        coveredRanges: [{ start: 1, end: 3 }],
        directBlockIds: [],
        compressedTokens: 100,
        createdAt: 1_000,
        survivedCount: 0,
        generation: "young",
        active: true,
        ...over,
    };
}

function ledgerWith(b: CompressionBlock, compressResultStamp?: CompressResultRecord) {
    const state = createInitialState() as CompressionState;
    state.blocks = [b];
    const blockContents = new Map<string, { one: unknown | null; full: unknown }>([
        [b.blockId, { one: null, full: { text: "full block content", count: 3 } }],
    ]);
    return compressResultStamp === undefined
        ? { state, blockContents }
        : { state, blockContents, compressResultStamp };
}

const APPLIED: ProxyToolResult = {
    text: "[Compressed m1-m3 -> 2 block(s), ~512 tokens saved.]",
    outcome: "applied",
    blocksCreated: 2,
    tokensCompressed: 512,
};

// ------------------------------------------------- record shape (the code)

test("buildCompressResultRecord copies the verdict verbatim; an absent toolCallId stays absent", () => {
    const rec = buildCompressResultRecord({ code: "applied", blocksCreated: 2, tokensCompressed: 512, toolCallId: "call_9" });
    assert.equal(rec.code, "applied");
    assert.equal(rec.blocksCreated, 2);
    assert.equal(rec.tokensCompressed, 512);
    assert.equal(rec.toolCallId, "call_9");
    assert.ok(Number.isFinite(rec.at) && rec.at > 0);

    const bare = buildCompressResultRecord({ code: "partial", blocksCreated: 0, tokensCompressed: 0 });
    assert.equal(bare.toolCallId, undefined);
    assert.equal(JSON.parse(JSON.stringify(bare)).toolCallId, undefined, "absent callId is not a JSON key");
});

test("buildCompressResultRecord fails loud on anything it cannot record (rule 0)", () => {
    for (const bad of ["success", "failed", "", "APPLIED", 42, null, undefined]) {
        assert.throws(
            () => buildCompressResultRecord({ code: bad as never, blocksCreated: 1, tokensCompressed: 10 }),
            /invalid code/,
            "code " + String(bad) + " must not become a record",
        );
    }
    assert.throws(
        () => buildCompressResultRecord({ code: "applied", blocksCreated: -1, tokensCompressed: 10 }),
        /blocksCreated/,
    );
    assert.throws(
        () => buildCompressResultRecord({ code: "applied", blocksCreated: 1.5, tokensCompressed: 10 }),
        /blocksCreated/,
    );
    assert.throws(
        () => buildCompressResultRecord({ code: "applied", blocksCreated: 1, tokensCompressed: -5 }),
        /tokensCompressed/,
    );
    assert.throws(
        () => buildCompressResultRecord({ code: "applied", blocksCreated: 1, tokensCompressed: Number.POSITIVE_INFINITY }),
        /tokensCompressed/,
    );
    assert.throws(
        () => buildCompressResultRecord({ code: "applied", blocksCreated: 1, tokensCompressed: undefined as unknown as number }),
        /tokensCompressed/,
    );
});

test("compressResultSucceeded: applied|partial succeed, refused does not", () => {
    const rec = (code: "applied" | "partial" | "refused") =>
        buildCompressResultRecord({ code, blocksCreated: code === "refused" ? 0 : 1, tokensCompressed: 0 });
    assert.equal(compressResultSucceeded(rec("applied")), true);
    assert.equal(compressResultSucceeded(rec("partial")), true);
    assert.equal(compressResultSucceeded(rec("refused")), false);
});

test("the record round-trips through JSON verbatim", () => {
    const rec = buildCompressResultRecord({ code: "partial", blocksCreated: 1, tokensCompressed: 77, toolCallId: "c1", reason: "partial-note" });
    const back = parseCompressResultRecord(JSON.parse(JSON.stringify(rec)));
    assert.deepEqual(back, rec);
});

test("parseCompressResultRecord is probe-first: garbage in, null out — never throws", () => {
    for (const garbage of [
        null, undefined, "x", 42, {},
        { code: "applied" }, // missing counts
        { code: "bogus", blocksCreated: 1, tokensCompressed: 1, at: 1 },
        { code: "applied", blocksCreated: -1, tokensCompressed: 1, at: 1 },
        { code: "applied", blocksCreated: 1, tokensCompressed: "x", at: 1 },
        { code: "applied", blocksCreated: 1, tokensCompressed: 1, at: "yesterday" },
    ]) {
        assert.equal(parseCompressResultRecord(garbage), null, JSON.stringify(garbage) + " must parse to null");
    }
});

// --------------------------------------- block plane: success rides the block

test("a birthed block carries the fold's compress record on its snapshot", () => {
    const stamp = buildCompressResultRecord({ code: "applied", blocksCreated: 1, tokensCompressed: 300, toolCallId: "call_9" });
    const snaps = buildEgressBlockSnapshots(ledgerWith(block(), stamp));
    assert.deepEqual(snaps.get("b1")!.compressResult, stamp);
});

test("a birthed block without a stamp carries none", () => {
    const snaps = buildEgressBlockSnapshots(ledgerWith(block()));
    assert.equal(snaps.get("b1")!.compressResult, undefined);
});

test("the record is a birth fact: turn pickup carries it forward — no spurious U (#8312 class)", () => {
    const stamp = buildCompressResultRecord({ code: "applied", blocksCreated: 1, tokensCompressed: 300, toolCallId: "call_9" });
    const prev = buildEgressBlockSnapshots(ledgerWith(block(), stamp)); // birth turn
    // Later turn: the same block, ledger WITHOUT the stamp (pickup rebuilds).
    const next = buildEgressBlockSnapshots(ledgerWith(block()), prev);
    assert.deepEqual(next.get("b1")!.compressResult, stamp, "the stored record wins — it is a birth fact");
    assert.deepEqual(
        diffBlockSet(prev, next).filter((o) => o.blockId === "b1"),
        [],
        "carry-forward must not emit a spurious U",
    );
});

test("a corrupt stored record degrades to null, never to a crash", () => {
    const stamp = buildCompressResultRecord({ code: "applied", blocksCreated: 1, tokensCompressed: 300 });
    const snap = buildEgressBlockSnapshots(ledgerWith(block(), stamp)).get("b1")!;
    const wire = JSON.parse(JSON.stringify(snap)) as Record<string, unknown>;
    // The storage path parses stored payloads probe-first; a corrupt record
    // field must degrade to null (same discipline as every other optional).
    assert.equal(parseCompressResultRecord({ ...(wire.compressResult as object), code: "bogus" }), null);
    assert.deepEqual(parseCompressResultRecord(wire.compressResult), stamp);
});

// ------------------------- session plane: every attempt lands in session_ext

test("non-egress sessions record nothing (the issue scopes this to eg mode)", async () => {
    _setStoreForTest(freshStore("plain"));
    recordCompressAttempt(plainSession("s-plain"), "call_1", APPLIED);
    assert.equal(await readLastCompressResult("s-plain"), null);
});

test("an egress session persists the applied verdict — read the store, not the text", async () => {
    const store = freshStore("applied");
    _setStoreForTest(store);
    recordCompressAttempt(egressSession("s-applied"), "call_1", APPLIED);
    const rec = await readLastCompressResult("s-applied");
    assert.ok(rec, "the record must be readable back");
    assert.equal(rec.code, "applied");
    assert.equal(rec.blocksCreated, 2);
    assert.equal(rec.tokensCompressed, 512);
    assert.equal(rec.toolCallId, "call_1");
    assert.ok(Number.isFinite(rec.at));
    // The raw row is the same record under the documented key.
    assert.equal((store.getSessionExt("s-applied", LAST_COMPRESS_RESULT_KEY) as { code?: string })?.code, "applied");
    assert.equal(getStore(), store, "readLastCompressResult reads the same store the writer wrote");
});

test("a refused attempt is recorded too — refusal is a verdict, not a silence", async () => {
    _setStoreForTest(freshStore("refused"));
    recordCompressAttempt(
        egressSession("s-refused"),
        undefined,
        { text: "[Compression FAILED: nothing to compress]", outcome: "refused", blocksCreated: 0 },
    );
    const rec = await readLastCompressResult("s-refused");
    assert.ok(rec);
    assert.equal(rec.code, "refused");
    assert.equal(rec.blocksCreated, 0);
    assert.equal(rec.tokensCompressed, 0, "a refusal carries no token count — the writer fills 0");
    assert.equal(rec.toolCallId, undefined);
    assert.equal(compressResultSucceeded(rec), false);
});

test("a no-op fold (applied, 0 blocks, 0 tokens) records without throwing — #9570 review BLOCKER", async () => {
    // The #4521 no-op path (re-folding already-covered ranges — the dominant
    // compress class on long sessions) returns outcome:"applied" with
    // blocksCreated:0. Before the fix the site omitted tokensCompressed and
    // the loud validation below crashed EVERY no-op on egress sessions,
    // resurrecting the #9570 retry storm. The fix is at the source (the site
    // passes r.tokensCompressed); this pins the accepted shape.
    _setStoreForTest(freshStore("noop"));
    recordCompressAttempt(
        egressSession("s-noop"),
        "call_noop",
        { text: "[Compression no-op: nothing was folded and nothing failed]", outcome: "applied", blocksCreated: 0, tokensCompressed: 0, reason: "noop" },
    );
    const rec = await readLastCompressResult("s-noop");
    assert.ok(rec);
    assert.equal(rec.code, "applied");
    assert.equal(rec.blocksCreated, 0);
    assert.equal(rec.tokensCompressed, 0);
    assert.equal(rec.reason, "noop");
    assert.equal(compressResultSucceeded(rec), true, "a no-op is a success (nothing failed)");
});

test("an applied result without tokensCompressed fails loud — the no-op fix is at the source, not a writer coercion", () => {
    // Rule 0: the writer never coerces a missing counter into a stored guess —
    // a writer that omits it is a programming fault and surfaces.
    _setStoreForTest(freshStore("loud-noop"));
    assert.throws(
        () =>
            recordCompressAttempt(
                egressSession("s-loud-noop"),
                "c1",
                { text: "x", outcome: "applied", blocksCreated: 0 } as ProxyToolResult,
            ),
        /without tokensCompressed/,
    );
});

test("a result without a known outcome code fails loud (never a silent drop)", () => {
    _setStoreForTest(freshStore("loud"));
    assert.throws(
        () =>
            recordCompressAttempt(
                egressSession("s-loud"),
                "c1",
                { text: "x", outcome: "success" as never } as ProxyToolResult,
            ),
        /without a valid outcome code/,
    );
    assert.throws(
        () =>
            recordCompressAttempt(
                egressSession("s-loud2"),
                "c1",
                { text: "x", blocksCreated: -3, outcome: "applied", tokensCompressed: 1 } as ProxyToolResult,
            ),
        /blocksCreated/,
    );
});

test("a store write failure is logged and swallowed — the fold already happened", () => {
    _setStoreForTest({
        setSessionExt() {
            throw new Error("db down");
        },
    } as unknown as SessionStore);
    assert.doesNotThrow(() => recordCompressAttempt(egressSession("s-boom"), "c1", APPLIED));
});

test("the reader is probe-first: absent or corrupt, null", async () => {
    _setStoreForTest(freshStore("reader"));
    assert.equal(await readLastCompressResult("s-never"), null);
    _setStoreForTest({
        getSessionExt: () => ({ code: "bogus", blocksCreated: 1, tokensCompressed: 1, at: 1 }),
    } as unknown as SessionStore);
    assert.equal(await readLastCompressResult("s-corrupt"), null);
});

// The builder always sets the key; without a stamp the value is undefined
// (a stored row simply lacks the field — parseSnapshot reads it back as null).
test("EgressBlockSnapshot.compressResult: key always present, undefined without a stamp", () => {
    const snap: EgressBlockSnapshot = buildEgressBlockSnapshots(ledgerWith(block())).get("b1")!;
    assert.ok("compressResult" in snap, "the builder sets the key unconditionally");
    assert.equal(snap.compressResult, undefined);
});

// #9570 review: snapshotEqual normalizes undefined/null via `?? null` — a
// parsed stored row (null) and an in-memory birth (undefined) must compare
// EQUAL, or every restart-then-pickup turn would emit a spurious U (the #8312
// bug class). A real record vs null IS a change.
test("snapshotEqual treats absent and null compressResult as equal (no spurious U)", () => {
    const stamped = buildCompressResultRecord({ code: "applied", blocksCreated: 1, tokensCompressed: 10 });
    const base = buildEgressBlockSnapshots(ledgerWith(block())).get("b1")!;
    const withNull: EgressBlockSnapshot = { ...base, compressResult: null };
    const withUndef: EgressBlockSnapshot = { ...base, compressResult: undefined };
    assert.deepEqual(
        diffBlockSet(new Map([["b1", withNull]]), new Map([["b1", withUndef]])).filter((o) => o.blockId === "b1"),
        [],
        "null vs undefined must be equal — no spurious U",
    );
    const withStamp: EgressBlockSnapshot = { ...base, compressResult: stamped };
    const ops = diffBlockSet(new Map([["b1", withNull]]), new Map([["b1", withStamp]])).filter((o) => o.blockId === "b1");
    assert.equal(ops.length, 1, "a real record vs null is a change");
    assert.equal(ops[0].type, "U");
});
