process.env.BILI_PERSIST_ZSTD = "0";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
process.env.BILI_TEST_FORCE_FULL_DDL = "1";
process.env.BILI_ROLLOUT_PLUGIN_LANE_SERVER_HISTORY = "1";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const hermetic = mkdtempSync(join(tmpdir(), "9301-hermetic-"));
process.env.BILI_CONFIG_FILE = join(hermetic, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "full";

import { test } from "node:test";
import assert from "node:assert/strict";
import type { CoreMessage } from "acp-kernel";
import { SessionStore, _setStoreForTest, _resetStoreForTest } from "../src/persist.ts";
import { recordEgressTurn } from "../src/storage/egress-record.ts";
import { planEgressTurn } from "../src/server/egress-turn-planner.ts";
import { openSqliteDatabase } from "../src/storage/driver.ts";
import { assembleIncrementalView, EGRESS_LAST_ANCHOR_KEY } from "../src/server/egress-incremental.ts";
import { EGRESS_SYSTEM_MSGID } from "../src/storage/egress-state.ts";

type Db = ReturnType<typeof openSqliteDatabase>["db"];
type SessionStoreType = InstanceType<typeof SessionStore>;

function openStore(dir: string): SessionStoreType {
    const s = new SessionStore({ enabled: true, dir, debounceMs: 60000 });
    _setStoreForTest(s);
    return s;
}
function closeStore(store: SessionStoreType, dir: string, db: Db | null): void {
    _resetStoreForTest();
    store.closeQuietly();
    db?.close();
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* EBUSY */ }
}

// A conversation that produces rid1..rid4: req, res, req, res. rid2 is the reply
// the client RECEIVED (its anchor); rid3+rid4 are a reply booked AFTER it whose
// delivery was lost (the client never saw them) — the #9301 orphans.
const TURN1 = [
    { id: "r1", role: "user", text: "hello-1" },
    { id: "r2", role: "assistant", text: "world-2", direction: "res" },
    { id: "r3", role: "user", text: "tool-result-3" },
    { id: "r4", role: "assistant", text: "lost-reply-4", direction: "res" },
] as unknown as CoreMessage[];

test("#9301 reconcile: the reconciled turn retires the orphan rows and keeps the bound prefix", () => {
    const dir = mkdtempSync(join(tmpdir(), "9301-reconcile-"));
    const store = openStore(dir);
    let db: Db | null = null;
    try {
        const sid = "9301-reconcile";
        const ustore = () => store.egressOpLogStore()!;

        // ---- turn 1: book rows rid1..rid4 ----
        recordEgressTurn(planEgressTurn({ store: ustore(), sessionId: sid, prev: undefined, conversation: TURN1, systemText: "sys", nowMs: 1_000_000 }));
        const view1 = ustore().egressStateView(sid);
        const live1 = view1.map((r) => r.rid).filter((rid): rid is number => typeof rid === "number" && rid >= 1).sort((a, b) => a - b);
        console.log("[turn1] live rids =", live1.join(","));
        assert.deepEqual(live1, [1, 2, 3, 4], "turn 1 books rid1..rid4");

        // ---- the client received the reply at rid2 (anchor 2); the server booked
        // ---- rid3+rid4 (a reply whose delivery was lost) and issued anchor 4 ----
        store.setSessionExt(sid, EGRESS_LAST_ANCHOR_KEY, 4);

        // ---- assemble: the client's anchor 2 is BEHIND the issued 4 -> reconcile ----
        const hit = {
            anchorRid: 2, anchorIndex: 0, total: 1, arrayKey: "messages",
            elementSpans: [], body: {} as never, imageProbeHit: true,
            protocol: "openai", bodySystemText: "",
        } as never;
        const v = assembleIncrementalView({ hit, st: ustore(), sessionId: sid, log: () => {}, lastAnchorRid: 4 });
        assert.ok(v !== null, "a behind-but-live anchor reconciles, not hard-fails");
        assert.equal(v.reconcile, true, "the view is flagged for reconcile");

        // ---- record the reconciled turn: the seed (bound to rid1, rid2) + a fresh
        // ---- tail + a regenerated reply. reconcileAnchorRid:2 routes the record leg
        // ---- to buildReconcileOps, which retires the orphan band (rid3, rid4) after
        // ---- the anchor and keeps the bound prefix. ----
        const reconcileConv = [
            { id: "r1", role: "user", text: "hello-1" },                                     // seed req — binds rid1
            { id: "r2", role: "assistant", text: "world-2", direction: "res" },               // seed res — binds rid2
            { id: "u3-retry", role: "user", text: "tool-result-3-retry" },                    // fresh tail
            { id: "a4-regen", role: "assistant", text: "regenerated-reply", direction: "res" }, // fresh reply
        ] as unknown as CoreMessage[];
        recordEgressTurn(planEgressTurn({ store: ustore(), sessionId: sid, prev: undefined, conversation: reconcileConv, systemText: "sys", nowMs: 1_005_000, reanchor: true, incrementalResend: true, reconcileAnchorRid: 2 }));

        // ---- assert: orphans retired, prefix kept, regenerated reply fresh ----
        const view2 = ustore().egressStateView(sid);
        const live2 = view2.map((r) => r.rid).filter((rid): rid is number => typeof rid === "number" && rid >= 1).sort((a, b) => a - b);
        console.log("[reconcile] live rids after =", live2.join(","));
        assert.ok(!live2.includes(3), "orphan rid3 (the lost reply's req) retired");
        assert.ok(!live2.includes(4), "orphan rid4 (the lost reply) retired");
        assert.ok(live2.includes(1), "prefix rid1 preserved");
        assert.ok(live2.includes(2), "prefix rid2 (the client's anchor) preserved");
        assert.ok(live2.some((rid) => rid > 4), "the regenerated reply entered fresh (rid above the frontier)");
        assert.ok(view2.some((r) => r.msgid === EGRESS_SYSTEM_MSGID), "the rid-0 system row survives the scoped retire");
    } finally {
        closeStore(store, dir, db);
        rmSync(hermetic, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
});

// The PRODUCTION shape (#9176): the incremental lane records ONLY the regenerated
// TAIL — the seed prefix is NOT spliced back into the recorded conversation (the
// ledger is the only full view). Without the scoped retire (buildReconcileOps via
// reconcileAnchorRid), a whole-round re-anchor would retire the ENTIRE prefix along
// with the orphans — silently losing the conversation history and re-wedging the
// session on the next delivery loss (#9301's blocker). This test is the
// production-shape guarantee.
test("#9301 reconcile: TAIL-ONLY record (production shape) keeps the prefix, retires only orphans", () => {
    const dir = mkdtempSync(join(tmpdir(), "9301-tailonly-"));
    const store = openStore(dir);
    let db: Db | null = null;
    try {
        const sid = "9301-tailonly";
        const ustore = () => store.egressOpLogStore()!;

        // ---- turn 1: book rows rid1..rid4 ----
        recordEgressTurn(planEgressTurn({ store: ustore(), sessionId: sid, prev: undefined, conversation: TURN1, systemText: "sys", nowMs: 1_000_000 }));

        // ---- client received the reply at rid2 (anchor 2); server issued anchor 4 ----
        store.setSessionExt(sid, EGRESS_LAST_ANCHOR_KEY, 4);

        // ---- record the reconciled turn: TAIL-ONLY conversation (the kernel output
        // ---- is just the regenerated tail — NO seed rows), reconcileAnchorRid=2 so
        // ---- the scoped retire keeps the prefix the client still holds. ----
        const tailOnlyConv = [
            { id: "u3-retry", role: "user", text: "tool-result-3-retry" },                     // fresh tail req
            { id: "a4-regen", role: "assistant", text: "regenerated-reply", direction: "res" }, // fresh regenerated reply
        ] as unknown as CoreMessage[];
        recordEgressTurn(planEgressTurn({ store: ustore(), sessionId: sid, prev: undefined, conversation: tailOnlyConv, systemText: "sys", nowMs: 1_005_000, reanchor: true, incrementalResend: true, reconcileAnchorRid: 2 }));

        // ---- assert: orphans retired, PREFIX KEPT and IN ORDER at the head ----
        const view2 = ustore().egressStateView(sid);
        const order2 = view2.map((r) => r.rid).filter((rid): rid is number => typeof rid === "number" && rid >= 1);
        console.log("[tail-only reconcile] live rids after =", order2.join(","));
        assert.ok(!order2.includes(3), "orphan rid3 retired");
        assert.ok(!order2.includes(4), "orphan rid4 retired");
        assert.deepEqual(order2.slice(0, 2), [1, 2], "the prefix stays at the head in order — the regenerated tail must NOT be inserted before it");
        assert.ok(order2.slice(2).every((rid) => rid > 4), "the regenerated rows follow the prefix (fresh, above the frontier)");
        assert.ok(view2.some((r) => r.msgid === EGRESS_SYSTEM_MSGID), "the rid-0 system row survives the scoped retire");
    } finally {
        closeStore(store, dir, db);
        rmSync(hermetic, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
});

// B-minor-3: a reconcile turn on a CHAIN-DECLARED session. A client-driven chain turn
// that retires rows trips the #8774 chain-anchor guard (400). A reconcile sets
// reanchor=true (server-side repair of a lost delivery, not a client-driven chain
// record), so the guard is exempt and the scoped retire still runs — pin the exemption.
test("#9301 reconcile on a chain-declared session: reanchor=true exempts the #8774 chain-anchor guard, orphans still retire", () => {
    const dir = mkdtempSync(join(tmpdir(), "9301-chain-"));
    const store = openStore(dir);
    let db: Db | null = null;
    try {
        const sid = "9301-chain";
        const ustore = () => store.egressOpLogStore()!;

        recordEgressTurn(planEgressTurn({ store: ustore(), sessionId: sid, prev: undefined, conversation: TURN1, systemText: "sys", nowMs: 1_000_000 }));
        store.setSessionExt(sid, EGRESS_LAST_ANCHOR_KEY, 4);

        const tailOnlyConv = [
            { id: "u3-retry", role: "user", text: "tool-result-3-retry" },
            { id: "a4-regen", role: "assistant", text: "regenerated-reply", direction: "res" },
        ] as unknown as CoreMessage[];
        // chainDeclared:true would 400 a client-driven retire; reanchor:true (set by the
        // reconcile path) exempts it. If the exemption were lost this would throw.
        recordEgressTurn(planEgressTurn({ store: ustore(), sessionId: sid, prev: undefined, conversation: tailOnlyConv, systemText: "sys", nowMs: 1_005_000, reanchor: true, incrementalResend: true, reconcileAnchorRid: 2, chainDeclared: true }));

        const view2 = ustore().egressStateView(sid);
        const order2 = view2.map((r) => r.rid).filter((rid): rid is number => typeof rid === "number" && rid >= 1);
        console.log("[chain reconcile] live rids after =", order2.join(","));
        assert.ok(!order2.includes(3) && !order2.includes(4), "orphans retired even on a chain-declared session");
        assert.deepEqual(order2.slice(0, 2), [1, 2], "the prefix is kept");
        assert.ok(view2.some((r) => r.msgid === EGRESS_SYSTEM_MSGID), "the rid-0 system row survives");
    } finally {
        closeStore(store, dir, db);
        rmSync(hermetic, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
});

// #10137 symptom 3 (RECORD leg): an EMPTY flow cut reconciles against the system
// sentinel (reconcileAnchorRid=0), so buildReconcileOps keeps ONLY the system head
// (keptPrev=[system]). When the regenerated turn OMITS the system row — the #9275
// declare-once omission turn, systemText="" on an established armed session — the
// fresh tail must STILL chain AFTER the system head. Pre-fix upsert's prevFrontierRid
// (non-head rows only) was undefined for a head-only keptPrev, so the first fresh row
// anchored after:null → inserted at the FRONT → the system prompt was displaced to the
// END of the persisted live view (data-integrity corruption in exactly the new
// empty-seed scenario). The invariant: the system head stays at pos0 regardless of
// whether the regenerated turn carries a system row.
test("#10137 empty-cut reconcile: the system head stays at the FRONT when the regenerated turn omits the system row", () => {
    const dir = mkdtempSync(join(tmpdir(), "10137-emptycut-"));
    const store = openStore(dir);
    let db: Db | null = null;
    try {
        const sid = "10137-emptycut";
        const ustore = () => store.egressOpLogStore()!;

        // ---- turn 1: book [sys(0), u1(1), a2(2)] ----
        const turn1 = [
            { id: "r1", role: "user", text: "first" },
            { id: "r2", role: "assistant", text: "second", direction: "res" },
        ] as unknown as CoreMessage[];
        recordEgressTurn(planEgressTurn({ store: ustore(), sessionId: sid, prev: undefined, conversation: turn1, systemText: "SYS", nowMs: 1_000_000 }));
        const view1 = ustore().egressStateView(sid);
        assert.equal(view1[0].msgid, EGRESS_SYSTEM_MSGID, "turn1: the system head is at pos0");

        // ---- the dead anchor's flow cut is EMPTY (a fold covered everything below the
        // ---- earliest anchor): the assembler scopes the reconcile to the system sentinel
        // ---- (reconcileAnchorRid=0). The regenerated turn carries ONLY the fresh tail and
        // ---- OMITS the system row (systemText="" — the declare-once omission turn). ----
        const regen = [
            { id: "u3", role: "user", text: "third" },
            { id: "a3", role: "assistant", text: "reply", direction: "res" },
        ] as unknown as CoreMessage[];
        recordEgressTurn(planEgressTurn({ store: ustore(), sessionId: sid, prev: undefined, conversation: regen, systemText: "", nowMs: 1_005_000, reanchor: true, incrementalResend: true, reconcileAnchorRid: 0 }));

        const view2 = ustore().egressStateView(sid);
        const order2 = view2.map((r) => r.rid);
        console.log("[empty-cut reconcile] persisted view rids =", order2.join(","));
        // The system head MUST remain at pos0 — the fresh tail chains AFTER it, never after:null.
        assert.equal(view2[0].msgid, EGRESS_SYSTEM_MSGID, "the system head stays at the FRONT after an empty-cut reconcile (no after:null displacement)");
        assert.equal(view2[0].rid, 0, "the system head keeps sentinel rid 0 at pos0");
        // The orphan band below the empty cut (rid1, rid2) is retired; the tail entered fresh.
        const live2 = view2.map((r) => r.rid).filter((rid): rid is number => typeof rid === "number" && rid >= 1);
        assert.ok(!live2.includes(1) && !live2.includes(2), "the orphan band below the empty cut is retired");
        assert.ok(live2.some((rid) => rid > 2), "the regenerated tail entered fresh above the frontier");
        const sysPos = view2.findIndex((r) => r.msgid === EGRESS_SYSTEM_MSGID);
        const tailPos = view2.findIndex((r) => typeof r.rid === "number" && r.rid > 2);
        assert.ok(sysPos >= 0 && tailPos >= 0 && sysPos < tailPos, "the system head precedes the regenerated tail in the persisted view");
    } finally {
        closeStore(store, dir, db);
        rmSync(hermetic, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
});
