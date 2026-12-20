import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { openSqliteDatabase } from "../src/storage/driver.ts";
import { migrateSchema } from "../src/storage/schema.ts";
import { egressAppendTurn, egressFlowWalkBack, egressMaterializeState, egressStateAt, egressStateRead } from "../src/storage/egress-state.ts";
import { recordEgressTurn, type EgressOpLogStore } from "../src/storage/egress-record.ts";
import { recordEgressTurnSafely, resolveEgressAuthority, type EgressAuthorityOutcome } from "../src/server/egress-lane-io.ts";
import type { BiliMessage } from "acp-kernel/wire";
import type { Session } from "../src/session.ts";

const S = "sess-resend-8970";
const M = (id: string, text: string, role: BiliMessage["role"] = "user"): BiliMessage => ({ id, role, contentType: "text", text });
const quiet = () => {};

function open() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-egress-resend-"));
    const { db } = openSqliteDatabase(path.join(dir, "index.db"));
    migrateSchema(db);
    const store: EgressOpLogStore = {
        egressAppendTurn: (sid, ops, baseSeq, nowMs) => egressAppendTurn(db, sid, ops, nowMs, { baseSeq }),
        egressStateView: (sid) => egressStateRead(db, sid),
        egressStateViewAt: (sid, seq) => egressStateAt(db, sid, seq),
        egressStateMaxSeq: (sid) => (db.prepare("SELECT COALESCE(MAX(op_seq), 0) AS mx FROM egress_flow WHERE session_id = ?").get(sid) as { mx: number }).mx,
        egressStateTruncateAfter: (sid, seq) => {
            const b = db.prepare("DELETE FROM egress_flow WHERE session_id = ? AND op_seq > ?").run(sid, seq);
            egressMaterializeState(db, sid, egressStateAt(db, sid, seq), Date.now());
            return Number(b.changes);
        },
        egressFlowWalkBack: (sid) => egressFlowWalkBack(db, sid),
    };
    return { db, store, dir };
}

function recordOutcome(store: EgressOpLogStore, sessionId: string, outcome: EgressAuthorityOutcome) {
    if (outcome.recordCore === null) return null;
    return recordEgressTurnSafely(store, sessionId, {
        prev: outcome.base.length > 0 ? outcome.base : undefined,
        baseSeq: outcome.baseSeq,
        conversation: outcome.recordCore,
        systemText: "sys",
        log: quiet,
    });
}

function dumpRows(db: ReturnType<typeof openSqliteDatabase>["db"], sid: string) {
    return (db.prepare("SELECT rid, msgid, direction, bytes FROM egress_state WHERE session_id = ? ORDER BY rid").all(sid) as { rid: number; msgid: string; direction: string; bytes: string }[])
        .map((r) => ({ rid: r.rid, msgid: r.msgid, dir: r.direction, tagged: /\x3cacp /.test(r.bytes) }));
}

test("#8970 repro: exact resend zero-op; edited resend with a NEW element id over-allocates a rid", () => {
    const H = open();
    const session = { metadata: {} } as unknown as Session;
    try {
        const a1 = resolveEgressAuthority({ session, st: H.store, sessionId: S, core: [M("m1", "alpha")], log: quiet, armed: true });
        assert.equal(a1.bootstrapping, true);
        recordOutcome(H.store, S, a1);

        const a2 = resolveEgressAuthority({ session, st: H.store, sessionId: S, core: [M("m1", "alpha"), M("m2", "beta")], log: quiet, armed: true });
        recordOutcome(H.store, S, a2);
        const baseRows = dumpRows(H.db, S);
        console.log("BASE after turn2:", JSON.stringify(baseRows));
        assert.equal(baseRows.length, 3, "system + m1 + m2");

        // CASE 1: exact resend (identical bytes) — must be zero-op.
        const c1 = resolveEgressAuthority({ session, st: H.store, sessionId: S, core: [M("m1", "alpha"), M("m2", "beta")], log: quiet, armed: true });
        recordOutcome(H.store, S, c1);
        const after1 = dumpRows(H.db, S);
        console.log("CASE1 exact resend:", JSON.stringify(after1));
        assert.equal(after1.length, 3, "exact resend adds no rows");

        // CASE 2: resend with an EDIT under the SAME msgid — structural key stable.
        const c2 = resolveEgressAuthority({ session, st: H.store, sessionId: S, core: [M("m1", "alpha"), M("m2", "beta-EDITED")], log: quiet, armed: true });
        recordOutcome(H.store, S, c2);
        const after2 = dumpRows(H.db, S);
        console.log("CASE2 edited resend (same msgid):", JSON.stringify(after2));

        // CASE 3: resend with an EDIT under a NEW msgid — #8970 regression. The
        // structural key changes (m2 -> m2x) so structural matching cannot tell
        // it is an edit; positional tail binding must bind it back to m2's rid
        // (NO extra rid) and the edited content must land on that row.
        const c3 = resolveEgressAuthority({ session, st: H.store, sessionId: S, core: [M("m1", "alpha"), M("m2x", "beta-EDITED")], log: quiet, armed: true });
        recordOutcome(H.store, S, c3);
        const after3 = dumpRows(H.db, S);
        console.log("CASE3 edited resend (new msgid):", JSON.stringify(after3));
        assert.equal(after3.length, after2.length, "#8970: an edited resend with a new element id must NOT mint an extra rid");
        // The edit is reflected on the bound row (rid stable, bytes updated) —
        // not silently dropped, and not duplicated into a second row.
        const tailRid = after2[after2.length - 1].rid;
        const tailBytes = (H.db.prepare("SELECT bytes FROM egress_state WHERE session_id = ? AND rid = ?").get(S, tailRid) as { bytes: string }).bytes;
        assert.match(tailBytes, /beta-EDITED/, "#8970: the edited content must land on the bound rid");
    } finally {
        H.db.close();
        fs.rmSync(H.dir, { recursive: true, force: true });
    }
});
