/**
 * #9613 regression: the write nonce (`_wn`, #9612) is append-seam metadata.
 * Booked rows carry it; every fresh render (client echo, fold source,
 * re-render) is clean. Before the fix every clean-vs-booked CONTENT
 * comparison read as a difference:
 *   - upsertEgressRows / buildFoldOps / buildFoldDeltaOps emitted a spurious
 *     U on every unchanged booked row → the armed gate faulted the turn
 *     (the #9232 T1/T3/T5/T6 red suite), or the write-seam tripwire threw
 *     EgressStateCorruptError on fold U bytes (fold-delta 9232-2/9362);
 *   - egressEchoContentEq never absorbed a res-echo (#8908/#8953 dead);
 *   - isServerIdMigrationU / isIdRemintU never fired (the booked side
 *     carries the nonce) → armed fork turns hard-failed (#9013's scenario).
 * The fix makes every content comparison nonce-invariant
 * (egressBookedBytesEq + normalize strips) and strips the nonce at
 * rebuildCoreFromLog so rebuilt cores never carry it. The nonce itself
 * stays IN booked bytes — the read-back tripwire
 * (tests/egress-write-nonce.test.ts) is untouched by this file.
 *
 * Scope note: the integration probes pin the OP-LEVEL delta (unarmed
 * record-only lanes write the diff op unconditionally, ruling 2026-12-18).
 * The ARMED full-window shapes are a separate contract — the #9590 frozen
 * view assertion faults them by design now; that conflict is tracked apart
 * from this fix (egress-turn-delta-9232 T1/T3/T6 baseline reds).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import {
    recordEgressTurnDelta,
    isIdRemintU,
    isServerIdMigrationU,
    type EgressOpLogStore,
    type EgressSourceMsg,
} from "../src/storage/egress-record.ts";
import { egressEchoContentEq } from "../src/storage/egress-view.ts";
import { planEgressTurn } from "../src/server/egress-turn-planner.ts";
import { egressBookedBytesEq, egressStripWriteNonce, EGRESS_WRITE_NONCE_KEY, type EgressViewRow, type UpdateOp } from "../src/storage/egress-state.ts";
import { rebuildCoreFromLog } from "../src/storage/egress-serve.ts";
import { openSqliteDatabase } from "../src/storage/driver.ts";

process.env.BILI_PERSIST_ZSTD = "0";
const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-nonce-eq-cfg-"));
process.env.BILI_CONFIG_FILE = path.join(cfgDir, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_TEST_FORCE_FULL_DDL = "1";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";

setRegistryForTest({});

function openStore(): EgressOpLogStore {
    // A UNIQUE dir per store — SessionStore shares index.db under its dir; a
    // shared dir leaks rows across tests with the same sid.
    const sdir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-nonce-eq-"));
    const s = new SessionStore({ dir: path.join(sdir, "sessions"), enabled: true, debounceMs: 15 });
    _setStoreForTest(s);
    const st = s.egressOpLogStore();
    assert.ok(st, "unified egress op-log store present");
    return st;
}

const M = (id: string, text: string, role: "user" | "assistant" = "user") =>
    ({ id, role, contentType: "text", text }) as EgressSourceMsg;
/** rid-only ruling (2026-12-18): the leading acp tag carries the rid and is
 *  what BINDS a resend to its ledger row (same shape as the 9232 suite). */
const TAG = (rid: number, tokens = 177) =>
    `\x3cacp tokens="${tokens}" type="text">m${String(rid).padStart(5, "0")}</acp>\n`;
const dbOf = (st: EgressOpLogStore) => (st as unknown as { db: ReturnType<typeof openSqliteDatabase>["db"] }).db;
const uRows = (db: ReturnType<typeof openSqliteDatabase>["db"], sid: string) =>
    (db.prepare("SELECT rid, msgid FROM egress_flow WHERE session_id = ? AND row_type = 'U' ORDER BY op_seq").all(sid) as Array<{ rid: number; msgid: string }>);

test("#9613 unit: egressBookedBytesEq / egressStripWriteNonce are nonce-invariant", () => {
    const clean = JSON.stringify({ id: "a1", role: "user", text: "alpha" });
    const booked = JSON.stringify({ id: "a1", role: "user", text: "alpha", [EGRESS_WRITE_NONCE_KEY]: 12345 });
    assert.ok(egressBookedBytesEq(booked, clean), "booked-with-nonce == clean re-render");
    assert.ok(egressBookedBytesEq(clean, booked), "the comparison is symmetric");
    assert.ok(egressBookedBytesEq(clean, clean), "identical bytes");
    assert.ok(egressBookedBytesEq(booked, booked), "identical booked bytes");
    const changed = JSON.stringify({ id: "a1", role: "user", text: "ALPHA", [EGRESS_WRITE_NONCE_KEY]: 999 });
    assert.ok(!egressBookedBytesEq(booked, changed), "a real content change still differs");
    const reordered = JSON.stringify({ role: "user", id: "a1", text: "alpha" });
    assert.ok(!egressBookedBytesEq(booked, reordered), "byte order is part of the bytes contract");
    assert.equal(egressStripWriteNonce(booked), clean, "strip removes exactly the nonce key");
    assert.equal(egressStripWriteNonce(clean), clean, "a clean payload passes through untouched");
    assert.equal(egressStripWriteNonce("not json"), "not json", "non-JSON falls back to raw bytes");
});

test("#9613 unit: egressEchoContentEq absorbs a booked row's clean echo (#8908)", () => {
    const clean = JSON.stringify({ id: "r1", role: "assistant", text: "hi" });
    const booked = JSON.stringify({ id: "r1", role: "assistant", text: "hi", [EGRESS_WRITE_NONCE_KEY]: 777 });
    assert.ok(egressEchoContentEq(booked, clean), "the nonce does not count as drift — absorption fires");
    assert.ok(egressEchoContentEq(clean, booked), "and symmetrically");
    const drifted = JSON.stringify({ id: "r1", role: "assistant", text: "hi!", [EGRESS_WRITE_NONCE_KEY]: 777 });
    assert.ok(!egressEchoContentEq(booked, drifted), "real content drift still fails the comparison");
});

test("#9613 unit: rebuildCoreFromLog strips the write nonce from rebuilt cores", () => {
    const row = {
        type: "text", rid: 1, msgid: "a1",
        bytes: JSON.stringify({ id: "a1", role: "user", text: "alpha", [EGRESS_WRITE_NONCE_KEY]: 42 }),
    } as unknown as EgressViewRow;
    const rebuilt = rebuildCoreFromLog([row]);
    assert.ok(rebuilt, "row rebuilds");
    const core = rebuilt[0] as unknown as Record<string, unknown>;
    assert.equal(core[EGRESS_WRITE_NONCE_KEY], undefined, "the nonce is stripped from the rebuilt core");
    assert.equal(core.text, "alpha", "content survives the strip");
    const bad = { type: "text", rid: 2, msgid: "a2", bytes: "not json" } as unknown as EgressViewRow;
    assert.equal(rebuildCoreFromLog([bad]), null, "a non-JSON row still degrades to null");
});

test("#9613 unit: the armed id-migration exemptions see through the write nonce (#9013)", () => {
    // #9013: rid is the sole identity — a U whose bytes differ from its
    // booked row ONLY in `id` is a re-identification, not content drift.
    // The booked side carries the write nonce; comparing raw bytes would
    // never let these exemptions fire on a booked row (every armed fork
    // turn hard-failed — #9013's exact scenario). Both helpers strip `_wn`
    // before the content compare (src/storage/egress-record.ts).
    const booked = (id: string) =>
        ({ rid: 1, bytes: JSON.stringify({ id, role: "user", text: "alpha", [EGRESS_WRITE_NONCE_KEY]: 42 }) }) as EgressViewRow;
    const u = (id: string, text = "alpha") =>
        ({ type: "U", rid: 1, bytes: JSON.stringify({ id, role: "user", text }) }) as UpdateOp;
    // isIdRemintU: ANY id-only change (a fork re-mint) is exempt ...
    assert.ok(isIdRemintU(u("r1"), [booked("old-elem-id")]), "an id-only change on a booked row is exempt");
    assert.ok(!isIdRemintU(u("r1", "ALPHA"), [booked("old-elem-id")]), "an id change WITH content drift still faults");
    assert.ok(!isIdRemintU(u("old-elem-id"), [booked("old-elem-id")]), "the same id is not a remint");
    // isServerIdMigrationU: placeholder-era shapes migrate to r<rid> ...
    assert.ok(isServerIdMigrationU(u("r1"), [booked("")]), "empty-id → r<rid> migration is exempt");
    assert.ok(isServerIdMigrationU(u("r1"), [booked("acp_flow_3")]), "placeholder id → r<rid> migration is exempt");
    assert.ok(!isServerIdMigrationU(u("r1", "ALPHA"), [booked("")]), "a migration with content drift still faults");
    assert.ok(!isServerIdMigrationU(u("client-elem"), [booked("")]), "a client id is not a server migration target");
});

test("#9613 integration: booked rows re-rendered clean land with no spurious U (the #9232-T1 shape)", { timeout: 30_000 }, () => {
    const st = openStore();
    const sid = "s-nonce-eq-t1";
    const rows = [M("a1", TAG(1) + "alpha"), M("a2", TAG(2) + "beta"), M("a3", TAG(3) + "gamma")];
    recordEgressTurnDelta(planEgressTurn({ store: st, sessionId: sid, prev: undefined, conversation: rows, systemText: "SYS", nowMs: 1_000, armed: false }));
    const v1 = st.egressStateView(sid);
    assert.ok(v1.find((r) => r.rid === 1)?.bytes?.includes(EGRESS_WRITE_NONCE_KEY), "the booked row carries the nonce");
    // OP-LEVEL delta contract: the U-gate and the #9590 frozen view
    // assertion are ARMED-only shapes (pinned by the #9232 suite and
    // tests/egress-write-nonce.test.ts); this probe pins the op diff itself,
    // which the record-only lanes write unconditionally (ruling
    // 2026-12-18). Identical survivors re-sent clean + one real change (a2)
    // + a fresh row (a4). Before the fix a1's clean re-render read as a
    // bytes difference → a spurious U on EVERY unchanged booked row (ledger
    // bloat on record-only lanes; armed-gate fault on armed ones).
    const resend = [M("a1", TAG(1) + "alpha"), M("a2", TAG(2, 999) + "beta-changed"), M("a3", TAG(3) + "gamma"), M("a4", TAG(4) + "delta")];
    const view = recordEgressTurnDelta(planEgressTurn({ store: st, sessionId: sid, prev: st.egressStateView(sid), baseSeq: st.egressStateMaxSeq(sid), conversation: resend, systemText: "SYS", nowMs: 2_000, armed: false }));
    assert.deepEqual(uRows(dbOf(st), sid).map((u) => u.rid), [2], "exactly one U — the real change; no spurious U from the nonce");
    assert.equal(view.find((r) => r.rid === 1)?.bytes, v1.find((r) => r.rid === 1)?.bytes, "the identical survivor is untouched");
    assert.ok(view.find((r) => r.rid === 2)?.bytes?.includes("beta-changed"), "the real change landed");
    assert.ok(view.find((r) => r.rid === 4)?.bytes?.includes("delta"), "the fresh row appended");
});

test("#9613 integration: a clean stateless resend of booked rows is a no-op (the #9232-T6 shape)", { timeout: 30_000 }, () => {
    const st = openStore();
    const sid = "s-nonce-eq-t6";
    recordEgressTurnDelta(planEgressTurn({ store: st, sessionId: sid, prev: undefined, conversation: [M("a1", TAG(1) + "alpha"), M("a2", TAG(2) + "beta")], systemText: "SYS", nowMs: 1_000, armed: false }));
    // A stateless client resends its whole window every turn: the seed rows
    // (a1/a2) bind clean against their booked (nonce-carrying) rows → no ops;
    // the tail (a3) appends. Before the fix the seed rows' clean re-render
    // read as a bytes difference → a spurious U on every seed row (#9021's
    // 500-loop shape on armed lanes; silent ledger bloat on record-only ones).
    const view = recordEgressTurnDelta(planEgressTurn({ store: st, sessionId: sid, prev: st.egressStateView(sid), baseSeq: st.egressStateMaxSeq(sid), conversation: [M("a1", TAG(1) + "alpha"), M("a2", TAG(2) + "beta"), M("a3", TAG(3) + "delta")], systemText: "SYS", nowMs: 2_000, armed: false }));
    assert.deepEqual(uRows(dbOf(st), sid), [], "seed resends produce no U");
    assert.equal(view.filter((r) => r.rid !== 0).length, 3, "two seeded rows bind clean + the tail appends");
    assert.ok(view.find((r) => r.rid === 3)?.bytes?.includes("delta"), "the tail row appended");
    assert.ok(view.find((r) => r.rid === 1)?.bytes?.includes(EGRESS_WRITE_NONCE_KEY), "the booked row keeps its nonce (tripwire intact)");
    // The returned view is the write-through projection; re-read the DB so
    // this file also pins PERSISTENCE (the booked row's nonce survives the
    // round trip — tests/egress-write-nonce.test.ts pins the write seam itself).
    const reread = st.egressStateView(sid);
    assert.ok(reread.find((r) => r.rid === 1)?.bytes?.includes(EGRESS_WRITE_NONCE_KEY), "the DB re-read still serves the booked nonce (tripwire intact)");
});
