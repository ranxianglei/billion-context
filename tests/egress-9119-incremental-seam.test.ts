/**
 * #9119 incremental seam (full-duplicate-write assertion).
 *
 * The assertion (src/storage/egress-record.ts assertNoFullDuplicateWrites)
 * inspects next — the recording surface — not the op batch. Every legitimate
 * incremental flow re-declares already-accepted rids: the sanctioned server-side
 * re-record arms (#8966 incremental-resend, compress fold, reanchor) replay the
 * session's OWN ledger seed, and a plain client full resend
 * (egress-authority-pinned "steady turn") echoes its accepted prefix. Those
 * echoed rows bind an accepted rid with IDENTICAL bytes, so upsertEgressRows
 * emits ZERO ops for them — they are echoes, not writes. But because they sit in
 * next declaring an accepted rid, the assertion read them as a full-mode
 * rewrite and 500ed ("full-duplicate write to existing ledger row rid 1").
 *
 * Fix: after the ops/spine are computed and before the assertion, cut from
 * `next` exactly the rows that BIND an accepted rid — the echoed prefix (the
 * sanctioned re-record arms AND a plain client full resend both replay rows
 * already in the ledger; identical bytes → zero ops) plus exempt drifts (whose
 * U the armed U-gate already validated). This completes the
 * reconcileEchoedOrphans contract ("the echoed prefix is cut away by rid, only
 * the fresh tail enters"). The cut is unconditional — steady client traffic
 * echoes too and must record. The write set (`ops`) is computed and untouched;
 * an UNBOUND drift gets a fresh rid, survives the cut, and the assertion still
 * faults it.
 *
 * Teeth are intact (the assertion is NOT modified):
 *  - a drifted re-declaration (accepted rid, DIFFERENT bytes) becomes a U op and
 *    the armed U-gate (assertEgressOpsInvariants) throws before the cut;
 *  - a drifted re-declaration that fails to bind (no U op) survives the cut and
 *    the #9119 assertion itself throws.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { recordEgressTurn, EgressInvariantFaultError, type EgressOpLogStore, type EgressSourceMsg } from "../src/storage/egress-record.ts";
import { openSqliteDatabase } from "../src/storage/driver.ts";

process.env.BILI_PERSIST_ZSTD = "0";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-egress-9119-"));
process.env.BILI_CONFIG_FILE = path.join(dir, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_TEST_FORCE_FULL_DDL = "1";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";

setRegistryForTest({});
function openStore(): EgressOpLogStore {
    const s = new SessionStore({ dir: path.join(dir, "sessions"), enabled: true, debounceMs: 15 });
    _setStoreForTest(s);
    const st = s.egressOpLogStore();
    assert.ok(st, "unified egress op-log store present");
    return st;
}
const dbOf = (st: EgressOpLogStore) => (st as unknown as { db: ReturnType<typeof openSqliteDatabase>["db"] }).db;

const M = (id: string, text: string, role: "user" | "assistant" | "tool" = "user", contentType = "text") =>
    ({ id, role, contentType, text }) as EgressSourceMsg;
const TAG = (rid: number, tokens = 177, direction = "req") =>
    '<acp dir="' + direction + '" tokens="' + tokens + '" type="text">m' + String(rid).padStart(5, "0") + "</acp>\n";
let now = 1_000;
function turn(
    st: EgressOpLogStore,
    sid: string,
    msgs: EgressSourceMsg[],
    opts: { systemText?: string; armed?: boolean; reanchor?: boolean; incrementalResend?: boolean } = {},
): ReturnType<typeof recordEgressTurn> {
    return recordEgressTurn({
        store: st,
        sessionId: sid,
        prev: st.egressStateView(sid),
        baseSeq: st.egressStateMaxSeq(sid),
        conversation: msgs,
        systemText: opts.systemText ?? "SYS",
        nowMs: (now += 1_000),
        armed: opts.armed ?? true,
        reanchor: opts.reanchor ?? false,
        incrementalResend: opts.incrementalResend ?? false,
    });
}
const flowRows = (db: ReturnType<typeof openSqliteDatabase>["db"], sid: string) =>
    db.prepare("SELECT row_type, rid FROM egress_flow WHERE session_id = ? ORDER BY op_seq").all(sid) as Array<{ row_type: string; rid: number | null }>;

test("#9119 seam: the sanctioned incremental arm re-recording its own seed rows is NOT a full-duplicate write", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-9119-seam";
    turn(st, sid, [M("a1", TAG(1) + "alpha")], { armed: true });
    assert.equal(st.egressStateView(sid).filter((r) => r.msgid === "a1").length, 1, "seed row recorded");
    turn(st, sid, [M("a1", TAG(1) + "alpha"), M("b1", TAG(2) + "bravo")], { armed: true, incrementalResend: true });
    const view = st.egressStateView(sid);
    assert.ok(view.some((r) => r.msgid === "b1"), "the fresh tail row recorded");
    assert.equal(view.filter((r) => r.msgid === "a1").length, 1, "the echoed seed row was not duplicated");
    const u = flowRows(dbOf(st), sid).filter((r) => r.row_type === "U");
    assert.equal(u.length, 0, "an echoed seed row produces no U (nothing rewritten)");
});

test("#9119 seam: a plain client full resend (steady turn, no sanctioned flag) records — regression for egress-authority-pinned", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-9119-steady";
    turn(st, sid, [M("a1", TAG(1) + "alpha"), M("b1", TAG(2) + "bravo", "assistant")], { armed: true });
    const out = turn(st, sid, [M("a1", TAG(1) + "alpha"), M("b1", TAG(2) + "bravo", "assistant"), M("c1", TAG(3) + "charlie")], { armed: true, incrementalResend: false });
    assert.ok(out, "the steady turn records (does not fault)");
    const view = st.egressStateView(sid);
    assert.ok(view.some((r) => r.msgid === "c1"), "the fresh tail row recorded");
    assert.equal(view.filter((r) => r.msgid === "a1").length, 1, "echoed row a1 not duplicated");
    assert.equal(view.filter((r) => r.msgid === "b1").length, 1, "echoed row b1 not duplicated");
    assert.equal(flowRows(dbOf(st), sid).filter((r) => r.row_type === "U").length, 0, "echoes produce no U");
});

test("#9119 teeth: a drifted re-declaration of an accepted row faults at the U-gate (atomic)", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-9119-teeth-drift";
    turn(st, sid, [M("a1", TAG(1) + "alpha")], { armed: true });
    assert.throws(
        () => turn(st, sid, [M("a1", TAG(1) + "ALPHA drifted by the client"), M("b1", TAG(2) + "bravo")], { armed: true, incrementalResend: false }),
        (err: unknown) => err instanceof EgressInvariantFaultError && /unauthorized update on ledger row rid 1/.test(String((err as Error).message)),
        "a drifted accepted row faults (frozen bytes)",
    );
    assert.equal(flowRows(dbOf(st), sid).filter((r) => r.row_type === "I" && r.rid === 2).length, 0, "the refused turn recorded nothing");
});

test("#9119 teeth: a drifted re-declaration that fails to bind (no U op) faults at the #9119 assertion itself", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-9119-teeth-assertion";
    turn(st, sid, [M("a1", TAG(1) + "alpha")], { armed: true });
    assert.throws(
        () => turn(st, sid, [M("x1", TAG(1, 177, "res") + "ALPHA drifted")], { armed: true, incrementalResend: false }),
        (err: unknown) => err instanceof EgressInvariantFaultError && /full-duplicate write to existing ledger row rid 1/.test(String((err as Error).message)),
        "the #9119 assertion faults a bind-failed drifted re-declaration of an accepted rid",
    );
    assert.equal(flowRows(dbOf(st), sid).filter((r) => r.row_type === "I" && r.rid === 2).length, 0, "the faulted turn recorded nothing");
});
