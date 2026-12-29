/**
 * #9232 (turn-delta half): the per-turn recording seam lands the turn DELTA —
 * fresh rows → I, bound-and-changed rows → U (provenance or fault, unchanged),
 * byte-identical survivors → no op, never D. The armed full-duplicate VIEW
 * assertion belongs to the view-recording contract (recordEgressTurn); the
 * production per-turn seam (recordEgressTurnSafely → recordEgressTurnDelta)
 * lands the delta. 2026-12-27 (owner directive, #9590/#9591): the armed
 * full-duplicate-write assertion runs on EVERY armed record — the delta path
 * included, no `if (!deltaMode)` bypass; assertion + call site are hash-pinned
 * by scripts/egress-dupwrite-guard.mjs, so the exemption cannot be re-added.
 *
 * The incident (issue #9232, the non-fold family): a full-pass arm turn
 * (armed + non-empty ledger — interleaved tails, D-lane renders, plain
 * resends) records the kernel's FULL output view; every surviving row binds
 * its prev rid and the view assertion throws "full-duplicate write to
 * existing ledger row rid N" — even when the resend is byte-identical (a
 * no-op op-wise). The op-level delta was always there (upsertEgressRows);
 * only the assertion's inspection of the full view made the path non-
 * incremental. The tests pinning the retired delta exemption (#9232-T1/T3 —
 * "byte-identical resends are no-ops on the delta entry") are removed with it;
 * live invariants stay pinned: T2 (drift without provenance still faults), T4
 * (incremental tail arm unchanged). T5 (view-recording entry still faults on
 * an accepted-rid rewrite) now asserts the U-gate's "unauthorized update" —
 * with the tag-only-U filter retired (#9689 goal ⑥), the echo U reaches the
 * U-gate before the full-duplicate view assertion can fire; the rewrite still
 * faults fail-closed (nothing lands), so the pinned invariant holds.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { recordEgressTurn, recordEgressTurnDelta, EgressInvariantFaultError, type EgressOpLogStore, type EgressSourceMsg } from "../src/storage/egress-record.ts";
import { planEgressTurn } from "../src/server/egress-turn-planner.ts";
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

test("#9232-T4: the incremental tail arm is unchanged — fresh row only, no U", { timeout: 30_000 }, () => {
    const st = openStore();
    const sid = SID("t4");
    recordEgressTurnDelta(planEgressTurn({ store: st, sessionId: sid, prev: undefined, conversation: T1_ROWS, systemText: "SYS", nowMs: 1_000, armed: false }));
    const view = recordEgressTurnDelta(planEgressTurn({ store: st, sessionId: sid, prev: st.egressStateView(sid), baseSeq: st.egressStateMaxSeq(sid), conversation: [M("a4", TAG(4) + "delta")], systemText: "SYS", nowMs: 2_000, armed: true }));
    assert.deepEqual(uRows(dbOf(st), sid), [], "the tail arm produces no U");
    assert.equal(live(view).length, 4, "three rows plus the tail");
    assert.ok(view.find((r) => r.rid === 4)?.bytes?.includes("delta"), "the tail row appended");
});

test("#9232-T5: a view-producing armed turn that rewrites an accepted rid still faults on the view-recording entry (U-gate 'unauthorized update'; the full-duplicate view assertion is pre-empted by the U-gate on this path)", { timeout: 30_000 }, () => {
    const st = openStore();
    const sid = SID("t5");
    recordEgressTurnDelta(planEgressTurn({ store: st, sessionId: sid, prev: undefined, conversation: [M("a1", TAG(1) + "alpha")], systemText: "SYS", nowMs: 1_000, armed: false }));
    assert.throws(
        () => recordEgressTurn(planEgressTurn({ store: st, sessionId: sid, prev: st.egressStateView(sid), baseSeq: st.egressStateMaxSeq(sid), conversation: [M("a1", TAG(1) + "alpha")], systemText: "SYS", nowMs: 2_000, armed: true })),
        (err: unknown) => err instanceof EgressInvariantFaultError && /unauthorized update/.test((err as Error).message),
    );
    assert.equal(live(st.egressStateView(sid)).length, 1, "nothing landed");
});
