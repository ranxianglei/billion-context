/**
 * #9682: a fold's carrier survivor must never book a U over its own booked
 * bytes.
 *
 * The booked carrier row carries the record-time citation tag AND the write
 * nonce (#9612 `_wn`); the kernel re-renders the SAME block's carrier clean
 * (prune.ts renderSummary — no tag, no nonce, fresh ledgerSeq). The
 * comparison seam (isTagOnlyU -> egressRecordBytesContentEq) must read that
 * as server-managed sidecar asymmetry and drop the U — otherwise every
 * re-fold with a surviving carrier faults `unauthorized update on ledger row
 * rid <carrier>` (the dsh gate's 17 throws on rid 563), the folded rows are
 * never retired (the delta dies before the append), and the context grows
 * unbounded — 1.5M tok / 38 overflows in the issue's run.
 *
 * Gate discipline (#3617), BOTH directions:
 *  - sidecar-only asymmetry (tag + _wn) drops the U — booking succeeds,
 *    zero ledger churn, folded rows retire;
 *  - GENUINE content drift on the booked carrier still faults loudly (the
 *    armed U-gate is NOT loosened), and an id change stays isIdRemintU's
 *    (#9013) business — never this comparator's.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { recordEgressTurn, recordEgressFoldDelta, EgressInvariantFaultError, type EgressOpLogStore, type EgressSourceMsg } from "../src/storage/egress-record.ts";
import { planEgressTurn } from "../src/server/egress-turn-planner.ts";
import { buildEgressViewRows, egressStripLeadingTagText, isTagOnlyU } from "../src/storage/egress-view.ts";
import { ingressEgressRows } from "../src/server/egress-lane-io.ts";
import { egressOpLogSource } from "../src/plugin.ts";
import { syncCarrierRidsFromLedger } from "../src/session.ts";
import type { EgressOp } from "../src/storage/egress-state.ts";
import { createCore, defaultConfig, createInitialState } from "acp-kernel";

process.env.BILI_PERSIST_ZSTD = "0";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-fold-sidecar-9682-"));
process.env.BILI_CONFIG_FILE = path.join(dir, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_TEST_FORCE_FULL_DDL = "1";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";

setRegistryForTest({});
const stores: SessionStore[] = [];
let storeSeq = 0;
function openStore(): EgressOpLogStore {
    // UNIQUE dir per store (the 9232 harness's isolation rule): SessionStore
    // shares its index.db under dir — two stores on one dir leak each
    // other's flow rows.
    const s = new SessionStore({ dir: path.join(dir, "sessions-" + ++storeSeq), enabled: true, debounceMs: 15 });
    stores.push(s);
    _setStoreForTest(s);
    const st = s.egressOpLogStore();
    assert.ok(st, "unified egress op-log store present");
    return st;
}
const dbOf = (st: EgressOpLogStore) => (st as unknown as { db: ReturnType<typeof import("../src/storage/driver.ts").openSqliteDatabase>["db"] }).db;
const uRows = (st: EgressOpLogStore, sid: string) =>
    (dbOf(st).prepare("SELECT rid, msgid FROM egress_flow WHERE session_id = ? AND row_type = 'U' ORDER BY op_seq").all(sid) as Array<{ rid: number; msgid: string | null }>);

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
    // The 9232 harness's plain scenario, extended to 14: u1 a1 ... a7. The
    // extra tail keeps fold 2's range (m00006-m00008) FULLY outside the
    // protected recent zone (last 5 messages of the 10-message fold source)
    // so the middle fold is a real fold, not a #4521 protected-zone no-op.
    const msgs: Array<Record<string, unknown>> = [];
    const push = (role: string, contentType: string, text: string) => msgs.push({ id: "", role, contentType, text });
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
    push("user", "text", "u6 " + "L".repeat(400));
    push("assistant", "text", "a6 " + "M".repeat(400));
    push("user", "text", "u7 " + "N".repeat(400));
    push("assistant", "text", "a7 " + "O".repeat(400));
    return msgs;
}

/** The issue's exact shape, end to end: turn 1 records the conversation;
 *  fold 1 folds the early range and BOOKS the carrier (inserted — nothing to
 *  U over, so it succeeds even pre-fix); syncCarrierRidsFromLedger persists
 *  the booked rid onto the block (production's bookEgressCompressFold does
 *  this, #9004); fold 2 then re-folds a MIDDLE range over the ledger view so
 *  the booked carrier SURVIVES — re-rendered clean by the kernel with its
 *  ledgerSeq, declared as an `updated` survivor. That re-rendered-vs-booked
 *  comparison is the #9682 trigger. Returns both folds' products. */
function prepareIssueShape(sid: string) {
    const st = openStore();
    const SYSTEM = "SYS-9682";
    const config = makeConfig();
    const msgs0 = buildMsgs();
    const stamped = ingressEgressRows(st as never, sid, msgs0 as never, SYSTEM, {});
    const state = createInitialState();
    const t1 = kernel.processTurn({ messages: stamped as never, state, config, tokenCount: 800 });
    recordEgressTurn(planEgressTurn({
        store: st,
        sessionId: sid,
        prev: st.egressStateView(sid),
        baseSeq: st.egressStateMaxSeq(sid),
        conversation: stamped as never,
        systemText: SYSTEM,
        nowMs: 1_000,
        armed: false,
    }));
    const session = { id: sid, metadata: { egressAuthority: true }, state: t1.state } as never;
    const foldSrc1 = egressOpLogSource(session);
    assert.ok(foldSrc1 && foldSrc1.length > 0, "foldSrc extracted through the real egressOpLogSource");
    const res1 = kernel.applyCompression({
        messages: foldSrc1 as never,
        state: t1.state,
        config,
        fold: { view: foldSrc1 as never, config },
        ranges: [{ startRef: "m00001", endRef: "m00005", summary: "Folded summary of the early exchange: " + "S".repeat(120) }],
    });
    assert.ok((res1.result.blocksCreated ?? 0) > 0, "fold 1 created a block");
    assert.ok(res1.fold, "applyCompression exposes the fold declaration");
    // BOOK fold 1 — the carrier lands as an INSERT (no prev row to U over).
    const view1 = recordEgressFoldDelta({
        store: st,
        sessionId: sid,
        foldSrc: foldSrc1,
        deletedIds: res1.fold.deletedIds,
        inserted: res1.fold.inserted,
        updated: res1.fold.updated,
        systemText: SYSTEM,
        nowMs: 2_000,
    });
    const carrier1 = view1.find((r) => r.type === "acp_summary");
    assert.ok(carrier1, "fold 1 booked the carrier row");
    assert.equal(typeof carrier1.rid, "number", "the carrier row carries its booked rid");
    // Production mirror (#9004): the booked carrier rid is persisted onto the
    // block so the kernel stamps it as ledgerSeq on every re-render.
    const session2 = { id: sid, metadata: { egressAuthority: true }, state: res1.state } as never;
    syncCarrierRidsFromLedger(session2, view1);
    const foldSrc2 = egressOpLogSource(session2);
    assert.ok(foldSrc2 && foldSrc2.length > 0, "fold 2 source extracted through the real egressOpLogSource");
    // Fold 2: a MIDDLE range over the survivors — the carrier (tail anchor,
    // last in the replay order) survives. The refs must be ALIVE ones:
    // m00002-m00004 died with fold 1 (deadRefs), and a range over dead refs
    // is a no-op, not a fold.
    const res2 = kernel.applyCompression({
        messages: foldSrc2 as never,
        state: res1.state,
        config,
        fold: { view: foldSrc2 as never, config },
        ranges: [{ startRef: "m00006", endRef: "m00008", summary: "Second fold over the survivors: " + "T".repeat(120) }],
    });
    assert.ok((res2.result.blocksCreated ?? 0) > 0, "fold 2 created a block");
    assert.ok(res2.fold, "fold 2 declaration exposed");
    // The trigger, asserted: the booked carrier SURVIVES fold 2 as an
    // `updated` survivor (the kernel re-rendered it clean + ledgerSeq).
    const carrierId = (JSON.parse(carrier1.bytes).id as string);
    assert.ok(res2.fold.updated.some((u) => u.id === carrierId), "the booked carrier survives fold 2 as an updated row — the #9682 trigger");
    return { st, sid, SYSTEM, config, foldSrc2, res2, view1, carrier1, carrierId };
}

test("#9682: a kernel re-render of the booked carrier (clean text + ledgerSeq) is sidecar-only against its booked bytes (tag + _wn) — isTagOnlyU drops the U", () => {
    const { st, sid, view1, carrier1 } = prepareIssueShape("s-9682-unit");
    // The booked premise: write nonce + record-time tag, no ledgerSeq.
    const booked = JSON.parse(carrier1.bytes);
    assert.equal(typeof booked._wn, "number", "the booked carrier carries the write nonce (#9612)");
    assert.ok(typeof booked.text === "string" && booked.text.startsWith("\x3cacp"), "the booked carrier carries the record-time tag (#8856)");
    assert.ok(!("ledgerSeq" in booked), "ledgerSeq never rides into booked bytes (stripped at write time)");
    // The kernel's re-render of the SAME block (prune.ts renderSummary shape):
    // clean text, no tag, no nonce, ledgerSeq = the booked rid.
    const cleanText = egressStripLeadingTagText(booked.text);
    const rerender = buildEgressViewRows([{ id: booked.id, role: "system", contentType: "text", text: cleanText, ledgerSeq: carrier1.rid } as unknown as EgressSourceMsg], undefined)[0]!;
    assert.ok(!("_wn" in JSON.parse(rerender.bytes)), "the re-render carries no write nonce");
    const rerenderU: EgressOp = { type: "U", rid: carrier1.rid as number, bytes: rerender.bytes };
    assert.ok(isTagOnlyU(rerenderU, view1), "#9682: sidecar-only asymmetry (tag + _wn) is not content drift — the U drops");
    // NEGATIVE (#3617): genuine content drift still fails the comparator.
    const drifted = JSON.parse(rerender.bytes);
    drifted.text = cleanText + "\nTAMPERED";
    assert.ok(!isTagOnlyU({ type: "U", rid: carrier1.rid as number, bytes: JSON.stringify(drifted) }, view1), "genuine content drift is NOT sidecar-only — it stays a fault candidate");
    // NEGATIVE (#3617): an id change is isIdRemintU's (#9013) business, never this comparator's.
    const remint = JSON.parse(rerender.bytes);
    remint.id = "r" + ((carrier1.rid as number) + 1);
    assert.ok(!isTagOnlyU({ type: "U", rid: carrier1.rid as number, bytes: JSON.stringify(remint) }, view1), "an id change never compares sidecar-only");
});

test("#9682 regression (the issue's exact shape): re-folding with the booked carrier surviving books NO U — the delta lands, the folded rows retire, the carrier's bytes are untouched", () => {
    const { st, sid, SYSTEM, foldSrc2, res2, view1, carrier1 } = prepareIssueShape("s-9682-e2e");
    // Pre-fix this call threw EgressInvariantFaultError: unauthorized update
    // on ledger row rid <carrier> — the issue's 17 throws, after which the
    // delta died unbooked and the folded rows stayed live forever.
    const view2 = recordEgressFoldDelta({
        store: st,
        sessionId: sid,
        foldSrc: foldSrc2,
        deletedIds: res2.fold!.deletedIds,
        inserted: res2.fold!.inserted,
        updated: res2.fold!.updated,
        systemText: SYSTEM,
        nowMs: 3_000,
    });
    // Zero ledger churn on the surviving carrier.
    const carriers = view2.filter((r) => r.type === "acp_summary");
    assert.equal(carriers.length, 2, "fold 1's carrier survives + fold 2's new carrier landed");
    assert.equal(carriers.find((r) => r.rid === carrier1.rid)!.bytes, carrier1.bytes, "the surviving carrier is BYTE-identical — the sidecar-only U never booked");
    assert.ok(carriers.some((r) => r.rid !== carrier1.rid), "fold 2's carrier is a fresh row");
    assert.equal(uRows(st, sid).length, 0, "no U row was ever booked");
    // The folded rows RETIRED — the issue's unbounded growth was exactly
    // these rows never retiring.
    const rowFor = (frag: string) => view1.find((r) => typeof r.bytes === "string" && r.bytes.includes(frag));
    for (const frag of ["a3 ", "a4 ", "u4 "]) {
        const row = rowFor(frag);
        assert.ok(row, `sanity: the ${frag.trim()} row is in view1`);
        assert.ok(!view2.some((r) => r.rid === row.rid), `folded row ${frag.trim()} (rid ${row.rid}) retired`);
    }
    // Pass-through survivors stay live and byte-identical.
    for (const frag of ["u5 ", "a5 "]) {
        const row = rowFor(frag);
        assert.ok(row, `sanity: the ${frag.trim()} row is in view1`);
        const after = view2.find((r) => r.rid === row.rid);
        assert.ok(after, `survivor ${frag.trim()} still live`);
        assert.equal(after.bytes, row.bytes, `pass-through survivor ${frag.trim()} byte-identical`);
    }
});

test("#9682 gate (#3617 both directions): genuine content drift on the booked carrier STILL faults loudly — the fix narrows the comparator, it does not loosen the armed U-gate", () => {
    const { st, sid, SYSTEM, foldSrc2, res2, carrierId } = prepareIssueShape("s-9682-drift");
    const tampered = res2.fold!.updated.map((u) =>
        u.id === carrierId ? { ...u, message: { ...u.message, text: (u.message.text ?? "") + "\nTAMPERED" } } : u,
    );
    assert.throws(
        () => recordEgressFoldDelta({
            store: st,
            sessionId: sid,
            foldSrc: foldSrc2,
            deletedIds: res2.fold!.deletedIds,
            inserted: res2.fold!.inserted,
            updated: tampered,
            systemText: SYSTEM,
            nowMs: 3_000,
        }),
        (err: unknown) => err instanceof EgressInvariantFaultError && /unauthorized update on ledger row rid/.test(err.message),
        "genuine carrier drift must still fault with the frozen-bytes error",
    );
    assert.equal(uRows(st, sid).length, 0, "the faulted booking wrote nothing — atomic");
});
