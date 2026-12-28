/**
 * #9603 case-1: the fold delta mapper's change detector must ignore RENDER
 * decorations — the citation tag layer and the kernel's #5608 ts stamp.
 *
 * The bug: buildFoldDeltaOps compared survivor bytes BYTE-EXACTLY
 * (`prevRow.bytes !== row.bytes`). The fold pipeline re-renders survivors,
 * and the kernel legitimately re-stamps `ts` (a rendering decoration, not
 * content) and re-mints the record-time citation tag. Either decoration
 * drift reads as content change → a phantom U → the armed U-gate has no
 * provenance for it → EgressInvariantFaultError "unauthorized update on
 * ledger row rid N — accepted bytes are frozen" → EVERY fold 500s for the
 * life of the session (the issue's case-1 reproduction).
 *
 * The fix: egressFoldBytesContentEq — both sides normalized (ts deleted,
 * leading tag layer stripped) before isDeepStrictEqual. A survivor whose
 * only drift is a moved stamp or a re-rendered tag emits NO U; real content
 * drift still emits a U and still meets the armed gate (the gate is UNARMED-
 * nothing — provenance exemptions stay the only escape, #9362's contract).
 *
 * Ground truth: the REAL production shape (ingressEgressRows → processTurn →
 * recordEgressTurn → egressOpLogSource → applyCompression → computeFoldDelta)
 * with the ts drift synthesized onto the kernel's survivor declarations —
 * the exact input the kernel emits when it re-stamps survivors.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import {
    recordEgressTurn,
    recordEgressFoldDelta,
    buildFoldDeltaOps,
    EgressInvariantFaultError,
    type EgressOpLogStore,
    type EgressSourceMsg,
} from "../src/storage/egress-record.ts";
import { egressOpLogSource } from "../src/plugin.ts";
import { ingressEgressRows } from "../src/server/egress-lane-io.ts";
import { createCore, defaultConfig, createInitialState } from "acp-kernel";

process.env.BILI_PERSIST_ZSTD = "0";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-9603-fold-content-eq-"));
process.env.BILI_CONFIG_FILE = path.join(dir, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_TEST_FORCE_FULL_DDL = "1";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";

setRegistryForTest({});
const stores: SessionStore[] = [];
let storeSeq = 0;
function openStore(): EgressOpLogStore {
    // UNIQUE dir per store (the 9232 harness note): SessionStore shares its
    // index.db under dir — two stores on one dir leak each other's rows.
    const s = new SessionStore({ dir: path.join(dir, "sessions-" + ++storeSeq), enabled: true, debounceMs: 15 });
    stores.push(s);
    _setStoreForTest(s);
    const st = s.egressOpLogStore();
    assert.ok(st, "unified egress op-log store present");
    return st;
}
test.after(() => {
    for (const s of stores) s.closeQuietly?.();
    fs.rmSync(dir, { recursive: true, force: true });
});
const dbOf = (st: EgressOpLogStore) => (st as unknown as { db: ReturnType<typeof import("../src/storage/driver.ts").openSqliteDatabase>["db"] }).db;
const uRows = (st: EgressOpLogStore, sid: string) =>
    (dbOf(st).prepare("SELECT rid FROM egress_flow WHERE session_id = ? AND row_type = 'U' ORDER BY op_seq").all(sid) as Array<{ rid: number }>);

const kernel = createCore();

function makeConfig() {
    const config = defaultConfig(128000, {
        preserveRecentMessages: 5,
        preserveRecentTokens: 50,
        compress: { minCompressRange: 1, maxSummaryLength: 20000, minSummaryLength: 10 },
    } as Parameters<typeof defaultConfig>[1]);
    (config as { egressPlaneOn?: boolean }).egressPlaneOn = true;
    return config;
}

function buildMsgs(): Array<Record<string, unknown>> {
    const msgs: Array<Record<string, unknown>> = [];
    const push = (role: string, contentType: string, text: string) =>
        msgs.push({ id: "", role, contentType, text });
    push("user", "text", "u1 " + "A".repeat(400));
    push("assistant", "text", "a1 " + "B".repeat(400));
    push("user", "text", "u2 " + "D".repeat(400));
    push("assistant", "text", "a2 " + "E".repeat(400));
    push("user", "text", "u3 " + "F".repeat(400));
    push("assistant", "text", "a3 " + "G".repeat(400));
    push("user", "text", "u4 " + "H".repeat(400));
    push("assistant", "text", "a4 " + "I".repeat(400));
    push("user", "text", "u5 " + "J".repeat(400));
    push("assistant", "text", "a5 " + "K".repeat(400));
    return msgs;
}

/** The real production shape: record the turn, extract foldSrc through the
 *  REAL egressOpLogSource, fold through applyCompression, and let the kernel
 *  declare the delta — the exact inputs buildFoldDeltaOps consumes. */
function setup() {
    const st = openStore();
    const sid = "s-9603-content-eq";
    const SYSTEM = "SYS-9603";
    const config = makeConfig();
    const msgs0 = buildMsgs();
    const stamped = ingressEgressRows(st as never, sid, msgs0 as never, SYSTEM, {});
    const state = createInitialState();
    const t1 = kernel.processTurn({ messages: stamped as never, state, config, tokenCount: 800 });
    recordEgressTurn({
        store: st,
        sessionId: sid,
        prev: st.egressStateView(sid),
        baseSeq: st.egressStateMaxSeq(sid),
        conversation: stamped as never,
        systemText: SYSTEM,
        nowMs: 1_000,
        armed: false,
    });
    const prevView = st.egressStateView(sid);
    const session = { id: sid, metadata: { egressAuthority: true }, state: t1.state } as never;
    const foldSrc = egressOpLogSource(session);
    assert.ok(foldSrc && foldSrc.length > 0, "foldSrc extracted through the real egressOpLogSource");
    const res = kernel.applyCompression({
        messages: foldSrc as never,
        state: t1.state,
        config,
        ranges: [{ startRef: "m00001", endRef: "m00005", summary: "Folded summary of the early exchange: " + "S".repeat(120) }],
    });
    assert.ok((res.result.blocksCreated ?? 0) > 0, "the fold created a block");
    const delta = kernel.computeFoldDelta({ messages: structuredClone(foldSrc) as never, state: structuredClone(res.state), config, tokenCount: 800, renderTags: "none" });
    assert.ok(delta.updated.length > 0, "the kernel declares surviving rows");
    return { st, sid, SYSTEM, config, foldSrc, prevView, delta };
}

test("#9603-1: a ts-only stamp drift on survivors emits NO U — the decoration is not content (the case-1 phantom-U reproduction)", () => {
    const { sid, prevView, foldSrc, delta } = setup();
    // Synthesize the kernel's re-stamp: every survivor's recorded bytes differ
    // from the fold output ONLY in ts (buildEgressViewRows keeps ts in the
    // recorded bytes; the fold pipeline re-stamps survivors from tsStamps).
    const drifted = delta.updated.map((u) => ({ ...u, message: { ...u.message, ts: 987_654_321 } as EgressSourceMsg }));
    const ops = buildFoldDeltaOps({
        sessionId: sid,
        prev: prevView,
        foldSrc,
        deletedIds: delta.deletedIds,
        inserted: delta.inserted,
        updated: drifted,
        ridHighWater: 0,
    });
    assert.equal(ops.filter((op) => op.type === "U").length, 0, "ts-only drift emits no U — the armed U-gate is never fed a phantom");
    assert.ok(ops.some((op) => op.type === "D"), "the covered rows still retire");
    assert.ok(ops.some((op) => op.type === "I"), "the carrier still inserts");
});

test("#9603-2: a tag-only re-render drift on survivors emits NO U — the tag layer is not content", () => {
    const { sid, prevView, foldSrc, delta } = setup();
    // Synthesize a re-rendered citation tag: same body, different tag attrs.
    const reTagged = delta.updated.map((u) => {
        const text = (u.message.text ?? "").replace(/^\x3cacp[^>]*>/, '\x3cacp dir="req" tokens="999" type="text"\x3e');
        return { ...u, message: { ...u.message, text } as EgressSourceMsg };
    });
    const ops = buildFoldDeltaOps({
        sessionId: sid,
        prev: prevView,
        foldSrc,
        deletedIds: delta.deletedIds,
        inserted: delta.inserted,
        updated: reTagged,
        ridHighWater: 0,
    });
    assert.equal(ops.filter((op) => op.type === "U").length, 0, "tag-only drift emits no U");
});

test("#9603-3: REAL content drift still emits a U — and the armed U-gate still faults without provenance (the gate stays armed)", () => {
    const { st, sid, SYSTEM, foldSrc, delta } = setup();
    const drifted = delta.updated.map((u, i) =>
        i === 0 ? { ...u, message: { ...u.message, text: `${u.message.text ?? ""} DRIFT` } as EgressSourceMsg } : u,
    );
    const ops = buildFoldDeltaOps({
        sessionId: sid,
        prev: st.egressStateView(sid),
        foldSrc,
        deletedIds: delta.deletedIds,
        inserted: delta.inserted,
        updated: drifted,
        ridHighWater: 0,
    });
    assert.equal(ops.filter((op) => op.type === "U").length, 1, "the content drift still surfaces as exactly one U");
    // The U has no provenance → the armed gate rejects → atomic fault. The fix
    // narrowed the DETECTOR, not the GATE (#9362's contract is untouched).
    assert.throws(
        () => recordEgressFoldDelta({ store: st, sessionId: sid, foldSrc, deletedIds: delta.deletedIds, inserted: delta.inserted, updated: drifted, systemText: SYSTEM, nowMs: 2_000 }),
        EgressInvariantFaultError,
        "real content drift without provenance still faults",
    );
    assert.equal(uRows(st, sid).length, 0, "the fault is atomic — nothing was written");
});

test("#9603-4: the ts-drifted fold LANDS end-to-end — no 500, no U row, the fold's D+I commit (the case-1 session-wide 500 loop closed)", () => {
    const { st, sid, SYSTEM, foldSrc, delta } = setup();
    const drifted = delta.updated.map((u) => ({ ...u, message: { ...u.message, ts: 987_654_321 } as EgressSourceMsg }));
    // Pre-fix this throws EgressInvariantFaultError "unauthorized update on
    // ledger row rid N — accepted bytes are frozen" on the FIRST drifted
    // survivor, and every subsequent fold of the session 500s the same way.
    const postView = recordEgressFoldDelta({
        store: st,
        sessionId: sid,
        foldSrc,
        deletedIds: delta.deletedIds,
        inserted: delta.inserted,
        updated: drifted,
        systemText: SYSTEM,
        nowMs: 2_000,
    });
    assert.equal(uRows(st, sid).length, 0, "the drifted fold wrote no U row");
    assert.ok(postView.some((r) => r.type === "acp_summary"), "the carrier row is live");
    for (const deletedId of delta.deletedIds) {
        const serverRid = /^r(\d+)$/.exec(deletedId)?.[1];
        if (serverRid) assert.ok(!postView.some((r) => r.rid === Number(serverRid)), `rid ${serverRid} retired`);
    }
});
