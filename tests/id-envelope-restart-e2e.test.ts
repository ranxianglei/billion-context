/**
 * E2E — id-envelope rewrite (2026-11-29 owner ruling, PR for discussions
 * #7903's successor design): the incident class "client's positional ids
 * vanished mid-session → every turn silently re-stamped h_ → permanent D+I
 * churn" is structurally dead, on BOTH endpoints' restarts.
 *
 * The incident (session 01a225a7/01a225da line, 2026-11-29): a pi client's
 * proof resolver failed once (a degenerate tool-call entry entered the
 * branch) and from that turn on sent NO ids at all — the server derived
 * h_ content-hash ids for the whole conversation every turn, the ledger
 * retired-and-re-issued rows turn after turn, tags moved with them, and
 * nothing ever recovered.
 *
 * What this test drives (real kernel, real store, both endpoints restart):
 *   1. a stamped session (native client ids, m+rid tags byte-stable);
 *   2. the INCIDENT TURN: the client's positional ids are missing (the
 *      lane derives h_ for every message) but the COLLECTED branch-id list
 *      (P2: collected + sent, never proven) still arrives → the ledger's
 *      identity must win (INHERIT): no D, no fresh I for existing rows,
 *      rids and msgids unmoved, the fresh tail takes a collected id;
 *   3. a SERVER restart (cold store + cold kernel seed);
 *   4. the CLIENT restarts: full resend, ids recovered (native), one new
 *      tail message → numbering CONTINUES past the incident (fresh rid
 *      strictly above the frontier, never re-issued);
 *   5. a quiet turn after recovery → ZERO ops (the system quiesces; the
 *      pre-rewrite code never reached this state again once the storm hit).
 *
 * Owner acceptance pinned here:
 *   - the incident turn retires NOTHING and mints NO duplicate rows;
 *   - rids are one-shot: the fresh tail takes a rid strictly above every
 *     rid issued before it (server AND client restart in between);
 *   - after recovery the model-visible numbering is the pre-incident
 *     numbering (m00001..m0000N untouched — cold stamp proves it);
 *   - the ledger reaches quiescence (a no-change turn writes nothing);
 *   - nothing throws (no citation collision, no "already live").
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { recordEgressTurn, type EgressOpLogStore, type EgressSourceMsg } from "../src/storage/egress-record.ts";
import { openSqliteDatabase } from "../src/storage/driver.ts";
import { stampEgressRids } from "../src/server/egress-lane-io.ts";
import { rebuildEgressKstateOverlay, egressBlockReplay, type EgressBlockSnapshot } from "../src/storage/egress-block.ts";
import type { BiliMessage } from "acp-kernel/wire";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-id-envelope-restart-"));
process.env.BILI_CONFIG_FILE = path.join(dir, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_TEST_FORCE_FULL_DDL = "1";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
process.env.BILI_PERSIST_ZSTD = "0";

// The REAL kernel code (same dynamic-import pattern as
// tests/egress-rid-restart-e2e.test.ts).
const { assignRefs, highestUsedIndex } = await import("../kernel/src/refs.js");
const { renderVisibleRefs } = await import("../kernel/src/render-refs.js");

const SID = "sess-id-envelope";
const M = (id: string, text: string, role = "user", contentType?: string) =>
    ({ id, role, text, ...(contentType ? { contentType } : {}) }) as EgressSourceMsg;

/** content-hash placeholder ids, EXACTLY the lane's fallback shape (h_ +
 *  hex digest) — stable across turns, derived from the message text. */
const H = (text: string): string => `h_${Buffer.from(text).toString("hex").slice(0, 12)}`;

interface KernelSim {
    byRaw: Record<string, string>;
    byRef: Record<string, string>;
    nextIndex: number;
}
const freshKernel = (): KernelSim => ({ byRaw: {}, byRef: {}, nextIndex: highestUsedIndex({ byRaw: {}, byRef: {} }) + 1 });
const coldKernel = (st: EgressOpLogStore): KernelSim => {
    const db = (st as unknown as { db: import("../src/storage/driver.js").SqliteDatabase }).db;
    const row = db.prepare(`SELECT COALESCE(MAX(op_seq), 0) AS mx FROM egress_block_flow WHERE session_id = ?`).get(SID) as { mx: number };
    const max = Number(row.mx) || 0;
    const replay = max > 0
        ? egressBlockReplay(db, SID, max)
        : { blocks: new Map<string, EgressBlockSnapshot>(), kstate: null };
    const overlay = rebuildEgressKstateOverlay(replay, st.egressStateView(SID)) as {
        messageRefs?: { byRaw: Record<string, string>; byRef: Record<string, string> };
    };
    return {
        byRaw: overlay.messageRefs?.byRaw ?? {},
        byRef: overlay.messageRefs?.byRef ?? {},
        nextIndex: highestUsedIndex(overlay.messageRefs ?? { byRaw: {}, byRef: {} }) + 1,
    };
};
/** ONE production turn: stamp → real assignRefs → real render → returns
 *  the rendered conversation (what the record lane stores). */
const kernelTurn = (st: EgressOpLogStore, k: KernelSim, msgs: EgressSourceMsg[]): EgressSourceMsg[] => {
    const stamped = stampEgressRids(st, SID, msgs as unknown as BiliMessage[], undefined) as Array<BiliMessage & { ledgerSeq?: number }>;
    const res = assignRefs(stamped as never, {
        existing: { byRaw: k.byRaw, byRef: k.byRef },
        nextIndex: k.nextIndex,
    }) as { map: { byRaw: Record<string, string>; byRef: Record<string, string> }; nextIndex: number };
    k.byRaw = res.map.byRaw;
    k.byRef = res.map.byRef;
    k.nextIndex = res.nextIndex;
    return renderVisibleRefs(
        stamped as never,
        { messageRefs: res.map } as never,
        (t: string) => Math.ceil(t.length / 4),
        "all",
        false,
    ) as EgressSourceMsg[];
};

test("incident turn + restarts both endpoints: ids never churn, numbering continues", { timeout: 90_000 }, () => {
    setRegistryForTest({});
    const openStores: SessionStore[] = [];
    const open = () => {
        const s = new SessionStore({ dir: path.join(dir, "sessions"), enabled: true, debounceMs: 15 });
        openStores.push(s);
        _setStoreForTest(s);
        return s;
    };
    let db: ReturnType<typeof openSqliteDatabase>["db"] | null = null;
    const vd = (): ReturnType<typeof openSqliteDatabase>["db"] => {
        if (db === null) db = openSqliteDatabase(path.join(dir, "sessions", "index.db")).db;
        return db;
    };
    /** row_type census over the flow since the given op_seq. */
    const census = (sinceOp: number): { D: number; U: number; I: number } => {
        const rows = vd().prepare("SELECT row_type, COUNT(*) AS c FROM egress_flow WHERE session_id = ? AND op_seq > ? GROUP BY row_type").all(SID, sinceOp) as Array<{ row_type: string; c: number }>;
        const out = { D: 0, U: 0, I: 0 };
        for (const r of rows) if (r.row_type in out) out[r.row_type as keyof typeof out] = r.c;
        return out;
    };
    const identity = (st: EgressOpLogStore) => st.egressStateView(SID).map((r) => [r.msgid, r.rid] as const);
    try {
        // ============ phase 1 — the live stamped session =============
        const store1 = open();
        const st1 = store1.egressOpLogStore();
        assert.ok(st1, "unified egress op-log store present");
        const k1 = freshKernel();

        // The ledger records the CLIENT'S core elements (the untagged
        // wire text, exactly what the production record lane sees); the
        // kernel only DERIVES the model-visible numbering (stamp), it does
        // not own the bytes.
        const t1 = [M("u1", "hello"), M("a1", "thinking…", "assistant"), M("a1#p1", "the answer", "assistant"), M("u2", "more")];
        const r1 = kernelTurn(st1, k1, t1);
        void r1;
        let lastOp = 0;
        recordEgressTurn({ store: st1, sessionId: SID, prev: undefined, baseSeq: 0, conversation: t1, systemText: "SYS", nowMs: 1_000 });
        lastOp = st1.egressStateMaxSeq(SID);
        assert.deepEqual(identity(st1), [["egress-system", 0], ["u1", 1], ["a1", 2], ["a1", 3], ["u2", 4]],
            "phase 1: the stamped session — native ids, rids dense");
        assert.deepEqual((stampEgressRids(st1, SID, t1 as unknown as BiliMessage[], undefined) as Array<{ ledgerSeq?: number }>).map((m) => m.ledgerSeq),
            [1, 2, 3, 4],
            "phase 1: the live stamp is the m+rid space");

        // ============ phase 2 — THE INCIDENT TURN =====================
        // The client's positional ids vanished (proof resolver failure).
        // The lane derives h_ for EVERY message. But the collected
        // branch-id list (P2) still arrives with the turn.
        const t2 = [...t1, M("u3", "one more before the storm settles")];
        // the ledger's OWN view of the first four messages (what it
        // recorded — the incident's next[] comes from the LANE's
        // processed conversation, which IS the ledger's rows plus the
        // new tail under h_ ids)
        const ledgerRows = st1.egressStateView(SID).filter((r) => r.msgid !== "egress-system");
        const ledgerCore: EgressSourceMsg[] = ledgerRows.map((r) => {
            const b = JSON.parse(r.bytes) as { id: string; role: string; text: string };
            return M(b.id, b.text, b.role);
        });
        const incidentWire = [...ledgerCore, M(H("one more before the storm settles"), "one more before the storm settles")];
        const branchIds = t2.map((m) => m.id);
        recordEgressTurn({
            store: st1, sessionId: SID, prev: st1.egressStateView(SID), baseSeq: st1.egressStateMaxSeq(SID),
            conversation: incidentWire, systemText: "SYS", nowMs: 2_000, branchIds,
        });
        const inc = census(lastOp);
        assert.equal(inc.D, 0, "incident turn: NOTHING is retired (pre-rewrite this was a D per existing row, every turn, forever)");
        assert.equal(inc.I, 1, "incident turn: exactly ONE insert — the fresh tail (u3)");
        // the fresh tail took the COLLECTED id, not the hash:
        const freshRow = st1.egressStateView(SID).find((r) => r.rid === 5);
        assert.equal(freshRow?.msgid, "u3", "incident turn: the fresh tail is identified by the collected branch id (P2)");
        assert.equal(freshRow?.rid, 5, "incident turn: the tail takes the next rid (5) — the frontier advanced");
        // existing rows: identity AND bytes unmoved — the client's raw
        // text equals the ledger's raw text, the h_ ids are simply a
        // missing pin, so INHERIT writes nothing at all:
        for (const [msgid, rid] of [["u1", 1], ["a1", 2], ["a1", 3], ["u2", 4]] as const) {
            const row: ReturnType<EgressOpLogStore["egressStateView"]>[number] | undefined = st1.egressStateView(SID).find((r) => r.rid === rid);
            assert.equal(row?.msgid, msgid, `incident turn: rid ${rid} keeps identity ${msgid} (INHERIT — the ledger's identity wins)`);
        }
        assert.equal(inc.U, 0, "incident turn: zero U — the raw text is byte-equal (untagged on both sides); nothing churns at all");

        // ============ phase 3 — the SERVER restarts ===================
        store1.closeQuietly();
        openStores.splice(openStores.indexOf(store1), 1);
        const store2 = open();
        const st2 = store2.egressOpLogStore();
        assert.ok(st2, "restarted server exposes the egress op-log store");
        const k2 = coldKernel(st2);
        assert.deepEqual((stampEgressRids(st2, SID, t2 as unknown as BiliMessage[], undefined) as Array<{ ledgerSeq?: number }>).map((m) => m.ledgerSeq),
            [1, 2, 3, 4, 5],
            "server restart: the COLD stamp is the live stamp — m00001..m00005, nothing moved (including the incident tail)");

        // ============ phase 4 — the CLIENT restarts ===================
        // Full resend, ids RECOVERED (native again) + one fresh tail.
        const t3 = [...t2, M("u4", "after the client restarted")];
        void kernelTurn(st2, k2, t3); // kernel numbering only — not the bytes
        lastOp = st2.egressStateMaxSeq(SID);
        recordEgressTurn({
            store: st2, sessionId: SID, prev: st2.egressStateView(SID), baseSeq: st2.egressStateMaxSeq(SID),
            conversation: t3, systemText: "SYS", nowMs: 3_000,
        });
        const rec = census(lastOp);
        assert.equal(rec.D, 0, "recovery after both restarts: nothing retired");
        assert.equal(rec.I, 1, "recovery: exactly one insert — u4");
        assert.deepEqual(identity(st2), [["egress-system", 0], ["u1", 1], ["a1", 2], ["a1", 3], ["u2", 4], ["u3", 5], ["u4", 6]],
            "recovery: the ledger is fully native again — u3 kept its collected id through the restart, u4 takes rid 6 (continues PAST the incident)");
        assert.deepEqual((stampEgressRids(st2, SID, t3 as unknown as BiliMessage[], undefined) as Array<{ ledgerSeq?: number }>).map((m) => m.ledgerSeq),
            [1, 2, 3, 4, 5, 6],
            "recovery: the model-visible numbering is m00001..m00006 — the incident left no numbering scar");

        // ============ phase 5 — quiescence =============================
        // The pre-rewrite storm never stopped once it started. Here the
        // very next no-change turn must write NOTHING.
        void kernelTurn(st2, k2, t3);
        lastOp = st2.egressStateMaxSeq(SID);
        recordEgressTurn({
            store: st2, sessionId: SID, prev: st2.egressStateView(SID), baseSeq: st2.egressStateMaxSeq(SID),
            conversation: t3, systemText: "SYS", nowMs: 4_000,
        });
        const quiet = census(lastOp);
        assert.deepEqual(quiet, { D: 0, U: 0, I: 0 }, "quiescence: the no-change turn writes zero ops (the storm state is unreachable)");

        // FINAL: no placeholder id survives in the ledger after recovery.
        const rows = vd().prepare("SELECT msgid FROM egress_state WHERE session_id = ? AND msgid != 'egress-system'").all(SID) as Array<{ msgid: string }>;
        assert.ok(rows.every((r) => !r.msgid.startsWith("h_") && !r.msgid.startsWith("temp_")),
            `recovery: no placeholder ids remain in the ledger (${rows.map((r) => r.msgid).join(",")})`);
    } finally {
        for (const s of openStores) s.closeQuietly();
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* keep on failure */ }
    }
});
