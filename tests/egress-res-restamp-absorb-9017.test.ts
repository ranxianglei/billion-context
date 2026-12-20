// #9017: a res row that re-enters the ledger with only the kernel's volatile
// sidecar re-stamp (ts) must ABSORB through the identity channel instead of
// faulting the armed U-check. Genuine content drift must still fault.
//
// Root cause (issue #9017): the kernel stampTimestamps node
// (createCore with timestamps on, the host default) mints a ts onto any
// message whose id the kernel has never seen. When the incremental seed
// re-enters a ledger res-orphan row - recorded via the response path, so the
// kernel never saw its id and its bytes carry no ts - for the first time, the
// kernel stamps a ts, the bytes drift, and egressEchoContentEq (which stripped
// only the id and the leading tag) failed to recognise the row as the ledger
// row coming home. The diff then bound the rid and emitted a U on a res row,
// which assertEgressOpsInvariants rejected (accepted bytes are frozen) and the
// turn died with a 500, wedging the session.
// Fix: egressEchoContentEq now also strips the server-managed volatile
// sidecars (wireIndex / ts / ledgerSeq - the EGRESS_SIDEKEY_DROP set), so the
// kernel's own re-stamp of a re-entered ledger row absorbs through the
// identity channel. This is NOT the content-guessing absorption #8953 retired:
// the row still binds strictly by identity (its r<rid> / declared rid), and a
// genuine content change still fails the equality and reaches the armed gate.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import {
    recordEgressTurn,
    EgressInvariantFaultError,
    type EgressOpLogStore,
    type EgressSourceMsg,
} from "../src/storage/egress-record.ts";
import { openSqliteDatabase } from "../src/storage/driver.ts";

process.env.BILI_PERSIST_ZSTD = "0";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-egress-9017-"));
process.env.BILI_CONFIG_FILE = path.join(dir, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_TEST_FORCE_FULL_DDL = "1";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";

setRegistryForTest({});
const stores: SessionStore[] = [];
function openStore(): EgressOpLogStore {
    const s = new SessionStore({ dir: path.join(dir, "sessions"), enabled: true, debounceMs: 15 });
    stores.push(s);
    _setStoreForTest(s);
    const st = s.egressOpLogStore();
    assert.ok(st, "unified egress op-log store present");
    return st;
}
type DB = ReturnType<typeof openSqliteDatabase>["db"];
const dbOf = (st: EgressOpLogStore): DB => (st as unknown as { db: DB }).db;
const uRows = (db: DB, sid: string) =>
    db.prepare("SELECT rid FROM egress_flow WHERE session_id = ? AND row_type = 'U' ORDER BY op_seq").all(sid) as Array<{ rid: number }>;
const ledgerBytes = (db: DB, sid: string, rid: number) => {
    const r = db.prepare("SELECT bytes FROM egress_state WHERE session_id = ? AND rid = ?").get(sid, rid) as { bytes: string } | undefined;
    return r ? r.bytes : undefined;
};
const flowRids = (db: DB, sid: string) =>
    db.prepare("SELECT rid FROM egress_flow WHERE session_id = ? ORDER BY op_seq").all(sid) as Array<{ rid: number }>;

let now = 1_000;
function turn(st: EgressOpLogStore, sid: string, msgs: EgressSourceMsg[], armed: boolean) {
    return recordEgressTurn({
        store: st,
        sessionId: sid,
        prev: st.egressStateView(sid),
        baseSeq: st.egressStateMaxSeq(sid),
        conversation: msgs,
        systemText: "SYS",
        nowMs: (now += 1_000),
        armed,
        reanchor: false,
        truncatedRids: new Set<number>(),
    });
}

// The res-tag shape stampEgressOpCitations mints for a recorded res row
// (dir="res", the reasoning content type). egressEchoContentEq strips the
// leading tag, so the exact tokens do not matter - only that the row DECLARES
// its res rid and therefore binds through the declaredRid identity channel.
const resTag = (rid: number) =>
    '<acp dir="res" tokens="2" type="reasoning">m' + String(rid).padStart(5, "0") + "</acp>\n";

// A res reasoning message in the response-orphan shape. Turn 1 records it with
// no ts (the response path never runs the kernel stampTimestamps node), so the
// ledger row carries no ts. Turn 2 re-sends it the way the incremental seed
// does: same identity + content, plus the ts the kernel now stamps.
function resMsg(body: string, withTag: boolean, extraTs?: number): EgressSourceMsg {
    const text = withTag ? resTag(1) + body : body;
    const m: Record<string, unknown> = {
        id: "r1",
        role: "assistant",
        contentType: "reasoning",
        text,
        direction: "res",
    };
    if (extraTs !== undefined) m.ts = extraTs;
    return m as unknown as EgressSourceMsg;
}

test("#9017 a res row re-entering with only the kernel ts re-stamp absorbs (no armed-gate fault, ledger frozen)", () => {
    const st = openStore();
    const sid = "s9017-absorb";
    // Turn 1: birth the res reasoning row (no ts in the recorded bytes).
    turn(st, sid, [resMsg("REASONING BODY", false)], false);
    const db = dbOf(st);
    const before = ledgerBytes(db, sid, 1);
    assert.ok(before, "ledger row rid 1 recorded");
    assert.ok(before && !before.includes('"ts"'), "the ledger res row carries no ts (response-path orphan)");
    const ridsAfterT1 = flowRids(db, sid).map((x) => x.rid);
    // Turn 2: the same row comes home carrying its res rid + the kernel ts
    // re-stamp (sidecar drift only). Before the fix this emitted a U on rid 1
    // and the armed gate rejected it (500). After the fix it absorbs.
    turn(st, sid, [resMsg("REASONING BODY", true, 123456)], true); // must not throw
    assert.deepEqual(uRows(db, sid), [], "the sidecar re-stamp absorbed; no U written");
    assert.equal(ledgerBytes(db, sid, 1), before, "the ledger bytes are frozen (unchanged)");
    assert.deepEqual(flowRids(db, sid).map((x) => x.rid), ridsAfterT1, "no duplicate row re-entered the ledger");
});

test("#9017 genuine content drift on a res row still faults the armed gate (tamper detection intact)", () => {
    const st = openStore();
    const sid = "s9017-tamper";
    turn(st, sid, [resMsg("REASONING BODY", false)], false);
    const db = dbOf(st);
    const before = ledgerBytes(db, sid, 1);
    // Turn 2: the row comes home with CHANGED content (not just a sidecar). The
    // sidecar-tolerant equality must NOT absorb this; the U reaches the armed
    // gate and is rejected, leaving the frozen bytes untouched.
    assert.throws(
        () => turn(st, sid, [resMsg("A DIFFERENT REASONING BODY", true, 123456)], true),
        EgressInvariantFaultError,
        "genuine content drift on a frozen res row must still fault",
    );
    assert.equal(ledgerBytes(db, sid, 1), before, "the ledger bytes are frozen after the rejected drift");
});

test.after(() => {
    for (const s of stores) s.closeQuietly?.();
    fs.rmSync(dir, { recursive: true, force: true });
});
