/**
 * #9232 (turn-delta half): the per-turn recording seam lands the turn DELTA —
 * fresh rows → I, bound-and-changed rows → U (provenance or fault, unchanged),
 * byte-identical survivors → no op, never D. The armed full-duplicate VIEW
 * assertion belongs to the view-recording contract (recordEgressTurn); the
 * production per-turn seam (recordEgressTurnSafely → recordEgressTurnDelta)
 * no longer produces a view, so it no longer feeds the assertion.
 *
 * The incident (issue #9232, the non-fold family): a full-pass arm turn
 * (armed + non-empty ledger — interleaved tails, D-lane renders, plain
 * resends) records the kernel's FULL output view; every surviving row binds
 * its prev rid and the view assertion throws "full-duplicate write to
 * existing ledger row rid N" — even when the resend is byte-identical (a
 * no-op op-wise). The op-level delta was always there (upsertEgressRows);
 * only the assertion's inspection of the full view made the path non-
 * incremental. T1/T6 are the production shapes; T2 pins the unchanged
 * fail-closed guard; T3 pins that the assertion never changed ops; T5 pins
 * the assertion is UNTOUCHED on the view-recording entry.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { recordEgressTurn, recordEgressTurnDelta, EgressInvariantFaultError, type EgressOpLogStore, type EgressSourceMsg } from "../src/storage/egress-record.ts";
import { planEgressTurn } from "../src/server/egress-turn-planner.ts";;
import { openSqliteDatabase } from "../src/storage/driver.ts";

process.env.BILI_PERSIST_ZSTD = "0";
const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-turn-delta-cfg-"));
process.env.BILI_CONFIG_FILE = path.join(cfgDir, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_TEST_FORCE_FULL_DDL = "1";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";

setRegistryForTest({});
function openStore(): EgressOpLogStore {
    // A UNIQUE dir per store — SessionStore shares index.db under its dir; a
    // shared dir leaks rows across tests with the same sid (the fold-delta
    // suite's own lesson).
    const sdir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-turn-delta-"));
    const s = new SessionStore({ dir: path.join(sdir, "sessions"), enabled: true, debounceMs: 15 });
    _setStoreForTest(s);
    const st = s.egressOpLogStore();
    assert.ok(st, "unified egress op-log store present");
    return st;
}
const dbOf = (st: EgressOpLogStore) => (st as unknown as { db: ReturnType<typeof openSqliteDatabase>["db"] }).db;

const M = (id: string, text: string, role: "user" | "assistant" | "tool" = "user", contentType = "text") =>
    ({ id, role, contentType, text }) as EgressSourceMsg;
/** rid-only ruling (2026-12-18): the leading acp tag carries the rid and is
 *  what BINDS a resend to its ledger row (same shape as the 8921/8098 files). */
const TAG = (rid: number, tokens = 177) =>
    `\x3cacp tokens="${tokens}" type="text"\x3em${String(rid).padStart(5, "0")}\x3c/acp\x3e\n`;
const uRows = (db: ReturnType<typeof openSqliteDatabase>["db"], sid: string) =>
    (db.prepare("SELECT rid, msgid FROM egress_flow WHERE session_id = ? AND row_type = 'U' ORDER BY op_seq").all(sid) as Array<{ rid: number; msgid: string }>);
const live = (view: Array<{ rid?: number }>) => view.filter((r) => r.rid !== 0);
const SID = (tag: string) => `s-turn-delta-${tag}`;

const T1_ROWS = [M("a1", TAG(1) + "alpha"), M("a2", TAG(2) + "beta"), M("a3", TAG(3) + "gamma")];
const FULL_ARM_T2 = [M("a1", TAG(1) + "alpha"), M("a2", TAG(2, 999) + "beta-changed"), M("a3", TAG(3) + "gamma"), M("a4", TAG(4) + "delta")];

test("#9232-T1: the full-arm production shape lands — identical survivors, provenance U, fresh I; no view-assertion fault", { timeout: 30_000 }, () => {
    const st = openStore();
    const sid = SID("t1");
    recordEgressTurnDelta(planEgressTurn({ store: st, sessionId: sid, prev: undefined, conversation: T1_ROWS, systemText: "SYS", nowMs: 1_000, armed: false }));
    const v1 = st.egressStateView(sid);
    assert.equal(live(v1).length, 3, "turn 1 recorded three rows");
    const a1Bytes = v1.find((r) => r.rid === 1)?.bytes;
    // The full-arm shape: every surviving row re-sent (a1/a2/a3) + a fresh row
    // (a4), one provenance-carried change (a2 — the kernel truncation shape,
    // truncatedRids {2}). The OLD path threw /full-duplicate/ here — the
    // assertion fired on a1's byte-identical bind, though the op-level delta
    // for it was already a no-op.
    const view = recordEgressTurnDelta(planEgressTurn({ store: st, sessionId: sid, prev: st.egressStateView(sid), baseSeq: st.egressStateMaxSeq(sid), conversation: FULL_ARM_T2, systemText: "SYS", nowMs: 2_000, armed: true, truncatedRids: new Set([2]) }));
    const row = (rid: number) => view.find((r) => r.rid === rid);
    assert.equal(row(1)?.bytes, a1Bytes, "the identical survivor is untouched (no op)");
    assert.ok(row(2)?.bytes?.includes("beta-changed"), "the provenance U landed");
    assert.equal(row(3)?.bytes?.includes("gamma"), true, "the identical survivor is untouched");
    assert.ok(row(4)?.bytes?.includes("delta"), "the fresh row appended");
    assert.deepEqual(uRows(dbOf(st), sid).map((u) => u.rid), [2], "exactly one U — the provenance-carried change (U flow rows carry no msgid of their own)");
});

test("#9232-T2: drift on a bound row without provenance still faults — fail-closed, atomic", { timeout: 30_000 }, () => {
    const st = openStore();
    const sid = SID("t2");
    recordEgressTurnDelta(planEgressTurn({ store: st, sessionId: sid, prev: undefined, conversation: T1_ROWS, systemText: "SYS", nowMs: 1_000, armed: false }));
    // Same shape as T1 but WITHOUT the truncatedRids declaration: the U-gate
    // cannot tell server-side rendering from client tampering — unchanged.
    assert.throws(
        () => recordEgressTurnDelta(planEgressTurn({ store: st, sessionId: sid, prev: st.egressStateView(sid), baseSeq: st.egressStateMaxSeq(sid), conversation: FULL_ARM_T2, systemText: "SYS", nowMs: 2_000, armed: true })),
        (err: unknown) => err instanceof EgressInvariantFaultError,
    );
    assert.deepEqual(uRows(dbOf(st), sid), [], "no U landed");
    const v = st.egressStateView(sid);
    assert.ok(!v.find((r) => r.rid === 2)?.bytes?.includes("beta-changed"), "the drifted row is untouched");
    assert.equal(v.find((r) => r.rid === 4), undefined, "the turn's fresh row did not land either (atomic)");
});

test("#9232-T3: the delta entry and the unarmed view entry produce the SAME view — the assertion never changed ops", { timeout: 30_000 }, () => {
    const stA = openStore();
    const stB = openStore();
    const sidA = SID("t3a");
    const sidB = SID("t3b");
    recordEgressTurnDelta(planEgressTurn({ store: stA, sessionId: sidA, prev: undefined, conversation: T1_ROWS, systemText: "SYS", nowMs: 1_000, armed: false }));
    recordEgressTurnDelta(planEgressTurn({ store: stB, sessionId: sidB, prev: undefined, conversation: T1_ROWS, systemText: "SYS", nowMs: 1_000, armed: false }));
    const vA = recordEgressTurnDelta(planEgressTurn({ store: stA, sessionId: sidA, prev: stA.egressStateView(sidA), baseSeq: stA.egressStateMaxSeq(sidA), conversation: FULL_ARM_T2, systemText: "SYS", nowMs: 2_000, armed: true, truncatedRids: new Set([2]) }));
    const vB = recordEgressTurn(planEgressTurn({ store: stB, sessionId: sidB, prev: stB.egressStateView(sidB), baseSeq: stB.egressStateMaxSeq(sidB), conversation: FULL_ARM_T2, systemText: "SYS", nowMs: 2_000, armed: false }));
    assert.deepEqual(vA, vB, "identical views — the view assertion was never an op producer");
});

test("#9232-T4: the incremental tail arm is unchanged — fresh row only, no U", { timeout: 30_000 }, () => {
    const st = openStore();
    const sid = SID("t4");
    recordEgressTurnDelta(planEgressTurn({ store: st, sessionId: sid, prev: undefined, conversation: T1_ROWS, systemText: "SYS", nowMs: 1_000, armed: false }));
    const view = recordEgressTurnDelta(planEgressTurn({ store: st, sessionId: sid, prev: st.egressStateView(sid), baseSeq: st.egressStateMaxSeq(sid), conversation: [M("a4", TAG(4) + "delta")], systemText: "SYS", nowMs: 2_000, armed: true }));
    assert.deepEqual(uRows(dbOf(st), sid), [], "the tail arm produces no U");
    assert.equal(live(view).length, 4, "three rows plus the tail");
    assert.ok(view.find((r) => r.rid === 4)?.bytes?.includes("delta"), "the tail row appended");
});

test("#9232-T5: the armed full-duplicate assertion is UNTOUCHED on the view-recording entry — a view-producing armed turn that rewrites an accepted rid still faults", { timeout: 30_000 }, () => {
    const st = openStore();
    const sid = SID("t5");
    recordEgressTurnDelta(planEgressTurn({ store: st, sessionId: sid, prev: undefined, conversation: [M("a1", TAG(1) + "alpha")], systemText: "SYS", nowMs: 1_000, armed: false }));
    assert.throws(
        () => recordEgressTurn(planEgressTurn({ store: st, sessionId: sid, prev: st.egressStateView(sid), baseSeq: st.egressStateMaxSeq(sid), conversation: [M("a1", TAG(1) + "alpha")], systemText: "SYS", nowMs: 2_000, armed: true })),
        (err: unknown) => err instanceof EgressInvariantFaultError && /full-duplicate/.test((err as Error).message),
    );
    assert.equal(live(st.egressStateView(sid)).length, 1, "nothing landed");
});

test("#9232-T6: the stateless incremental-resend arm lands — seed resends are no-ops, the tail appends (the #9021 shape the view assertion was 500-looping)", { timeout: 30_000 }, () => {
    const st = openStore();
    const sid = SID("t6");
    recordEgressTurnDelta(planEgressTurn({ store: st, sessionId: sid, prev: undefined, conversation: [M("a1", TAG(1) + "alpha"), M("a2", TAG(2) + "beta")], systemText: "SYS", nowMs: 1_000, armed: false }));
    // A stateless client resends its whole window every turn: the seed rows
    // (a1/a2) bind and are byte-identical → no ops; the tail (a3) appends.
    const view = recordEgressTurnDelta(planEgressTurn({ store: st, sessionId: sid, prev: st.egressStateView(sid), baseSeq: st.egressStateMaxSeq(sid), conversation: [M("a1", TAG(1) + "alpha"), M("a2", TAG(2) + "beta"), M("a3", TAG(3) + "charlie")], systemText: "SYS", nowMs: 2_000, armed: true, incrementalResend: true }));
    assert.deepEqual(uRows(dbOf(st), sid), [], "seed resends produce no U");
    assert.equal(live(view).length, 3, "two seeds plus the tail");
    assert.ok(view.find((r) => r.rid === 3)?.bytes?.includes("charlie"), "the tail row appended");
});
