// #9609 — recordEgressTurn/Delta 纯净化:记录腿只写上游下发的 ops(只记录+
// 检测),增删改的推导全部在 planEgressTurn(上游决策腿,src/server/
// egress-turn-planner.ts)。本测试钉死六件事:
//   1. plan 不写库,record 写的就是 plan 下发的东西(不重推导);
//   2. record 对下发的 D 原样执行(不会因为"没推导出来"而忽略);
//   3. armed 冻结校验(#8098/#9591)在纯净化后依然生效;
//   4. 记录腿唯一的判断(owner ruling 2026-12-28):上游报的 I 撞已有 rid
//      → 其实是 U → 拒绝(不改判、不重推导),unarmed 也生效;
//   5. 批内 D 先行:撞 rid 判断按批内最新状态解析;spent-rid 重用归 store
//      的 one-shot 规则管(#9612 系列),记录腿不越权改判。
//   6. #9656:armed 门禁对带读回 nonce 的 booked-rid U 照样拒绝——剥离重打
//      发生在写入缝,豁免只认 rid 身份,伪造 nonce 换不来任何放行。
process.env.BILI_PERSIST_ZSTD = "0";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
process.env.BILI_TEST_FORCE_FULL_DDL = "1";
process.env.BILI_ROLLOUT_PLUGIN_LANE_SERVER_HISTORY = "1";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const hermetic = mkdtempSync(join(tmpdir(), "9609-hermetic-"));
process.env.BILI_CONFIG_FILE = join(hermetic, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "full";

import { test } from "node:test";
import assert from "node:assert/strict";
import type { CoreMessage } from "acp-kernel";
import { SessionStore, _setStoreForTest, _resetStoreForTest } from "../src/persist.ts";
import { recordEgressTurn, EgressInvariantFaultError, EgressStateCorruptError } from "../src/storage/egress-record.ts";
import { planEgressTurn } from "../src/server/egress-turn-planner.ts";
type SessionStoreType = InstanceType<typeof SessionStore>;

function openStore(dir: string): SessionStoreType {
    const s = new SessionStore({ enabled: true, dir, debounceMs: 60000 });
    _setStoreForTest(s);
    return s;
}
function closeStore(store: SessionStoreType, dir: string): void {
    _resetStoreForTest();
    store.closeQuietly();
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* EBUSY */ }
}

const TURN2 = [
    { id: "r1", role: "user", text: "hello-1" },
    { id: "r2", role: "assistant", text: "world-2", direction: "res" },
] as unknown as CoreMessage[];
const TURN4 = [
    { id: "r1", role: "user", text: "hello-1" },
    { id: "r2", role: "assistant", text: "world-2", direction: "res" },
    { id: "r3", role: "user", text: "tool-result-3" },
    { id: "r4", role: "assistant", text: "lost-reply-4", direction: "res" },
] as unknown as CoreMessage[];

function flowRids(view: { rid?: number | null }[]): number[] {
    return view.map((r) => r.rid).filter((rid): rid is number => typeof rid === "number" && rid >= 1).sort((a, b) => a - b);
}

test("#9609 plan writes nothing; record writes exactly the planned ops", () => {
    const dir = mkdtempSync(join(tmpdir(), "9609-plan-"));
    const store = openStore(dir);
    try {
        const sid = "9609-plan";
        const ustore = store.egressOpLogStore()!;
        const planned = planEgressTurn({ store: ustore, sessionId: sid, prev: undefined, conversation: TURN2, systemText: "sys", nowMs: 1_000_000 });
        // The planner resolved prev/next/ops — and wrote NOTHING:
        assert.deepEqual(ustore.egressStateView(sid), [], "planEgressTurn must not write to the store");
        assert.ok(planned.ops.length >= 2, "planner produced ops");
        assert.ok(planned.ops.every((op) => op.type === "I"), "fresh session = all inserts");
        const view = recordEgressTurn(planned);
        assert.deepEqual(flowRids(view), [1, 2], "record wrote the planned inserts");
        assert.deepEqual(flowRids(ustore.egressStateView(sid)), [1, 2], "and they are in the store");
    } finally {
        closeStore(store, dir);
    }
});

test("#9609 record never re-derives: truncated planned ops land as-is", () => {
    const dir = mkdtempSync(join(tmpdir(), "9609-noderive-"));
    const store = openStore(dir);
    try {
        const sid = "9609-noderive";
        const ustore = store.egressOpLogStore()!;
        const planned = planEgressTurn({ store: ustore, sessionId: sid, prev: undefined, conversation: TURN4, systemText: "sys", nowMs: 1_000_000 });
        assert.deepEqual(flowRids(planned.next), [1, 2, 3, 4], "planner saw the full conversation");
        // The upstream hands record a SUBSET — rid3/rid4 dropped. The record
        // leg has no conversation to re-derive from: it writes the subset.
        planned.next = planned.next.slice(0, 3);
        planned.ops = planned.ops.slice(0, 3);
        const view = recordEgressTurn(planned);
        assert.deepEqual(flowRids(view), [1, 2], "record wrote exactly the handed-down ops");
        assert.deepEqual(flowRids(ustore.egressStateView(sid)), [1, 2], "rid3/rid4 never materialized");
    } finally {
        closeStore(store, dir);
    }
});

test("#9609 record honors an upstream D without re-derivation", () => {
    const dir = mkdtempSync(join(tmpdir(), "9609-dpass-"));
    const store = openStore(dir);
    try {
        const sid = "9609-dpass";
        const ustore = store.egressOpLogStore()!;
        recordEgressTurn(planEgressTurn({ store: ustore, sessionId: sid, prev: undefined, conversation: TURN2, systemText: "sys", nowMs: 1_000_000 }));
        const prev = ustore.egressStateView(sid);
        assert.deepEqual(flowRids(prev), [1, 2]);
        // Upstream decides: delete rid1. Record executes the D verbatim.
        const next = prev.filter((r) => r.rid !== 1);
        const view = recordEgressTurn({
            store: ustore, sessionId: sid, prev, next,
            ops: [{ type: "D", start: 1, end: 1 }],
            nowMs: 2_000_000, systemText: "sys",
        });
        assert.deepEqual(flowRids(view), [2], "the upstream D retired rid1");
        assert.deepEqual(flowRids(ustore.egressStateView(sid)), [2], "rid1 gone from the store");
    } finally {
        closeStore(store, dir);
    }
});

test("#9609 the frozen armed gates still fire after purification", () => {
    const dir = mkdtempSync(join(tmpdir(), "9609-gates-"));
    const store = openStore(dir);
    try {
        const sid = "9609-gates";
        const ustore = store.egressOpLogStore()!;
        recordEgressTurn(planEgressTurn({ store: ustore, sessionId: sid, prev: undefined, conversation: TURN2, systemText: "sys", nowMs: 1_000_000 }));
        const prev = ustore.egressStateView(sid);
        const row1 = prev.find((r) => r.rid === 1)!;
        // Valid recorded bytes, original citation tag KEPT, content under the
        // tag replaced — real content drift, so no exemption class matches.
        const { _wn: _bookedNonce, ...rec } = JSON.parse(row1.bytes) as { text?: string; _wn?: number };
        const tagged = String(rec.text ?? "");
        const closeIdx = tagged.indexOf("</acp>");
        const tamperedText = closeIdx >= 0 ? tagged.slice(0, closeIdx + 6) + "tampered-by-hand" : tagged + " tampered-by-hand";
        // The booked write nonce (_wn, #9612) is a write-time marker, never
        // content — the write seam strips and re-mints it (#9656). This test
        // builds clean tamper bytes without it.
        const tamperedBytes = JSON.stringify({ ...rec, text: tamperedText });
        assert.notEqual(tamperedBytes, row1.bytes, "tamper actually changes the bytes");
        // unarmed: no gate — the write goes through (baseline).
        const view = recordEgressTurn({ store: ustore, sessionId: sid, prev, next: prev, ops: [{ type: "U", rid: 1, bytes: tamperedBytes }], nowMs: 2_000_000, systemText: "sys" });
        assert.match(view.find((r) => r.rid === 1)?.bytes ?? "", /tampered-by-hand/, "unarmed baseline wrote the U");
        // armed: the frozen invariant gate rejects the non-exempt U.
        assert.throws(
            () => recordEgressTurn({ store: ustore, sessionId: sid, prev, next: prev, ops: [{ type: "U", rid: 1, bytes: tamperedBytes }], nowMs: 3_000_000, systemText: "sys", armed: true }),
            (err: unknown) => err instanceof EgressInvariantFaultError && /accepted bytes are frozen/.test((err as Error).message),
            "armed record still rejects an unauthorized U",
        );
    } finally {
        closeStore(store, dir);
    }
});

test("#9656 the armed gate refuses a booked-rid U that carries a read-back nonce — a forged identity buys no exemption", () => {
    const dir = mkdtempSync(join(tmpdir(), "9656-forge-"));
    const store = openStore(dir);
    try {
        const sid = "9656-forge";
        const ustore = store.egressOpLogStore()!;
        recordEgressTurn(planEgressTurn({ store: ustore, sessionId: sid, prev: undefined, conversation: TURN2, systemText: "sys", nowMs: 1_000_000 }));
        const prev = ustore.egressStateView(sid);
        const row1 = prev.find((r) => r.rid === 1)!;
        // Read-back replay: the writer echoes the BOOKED bytes verbatim —
        // nonce and all. #9656 moved the strip + re-mint to the write seam, so
        // the seam no longer refuses by nonce; refusing a booked-rid rewrite
        // is the armed U-gate's job, and the nonce buys NO exemption: the gate
        // judges rid identity, never the nonce value.
        assert.match(row1.bytes, /"_wn":\s*\d+/, "the booked row carries its write nonce");
        assert.throws(
            () => recordEgressTurn({ store: ustore, sessionId: sid, prev, next: prev, ops: [{ type: "U", rid: 1, bytes: row1.bytes }], nowMs: 2_000_000, systemText: "sys", armed: true }),
            (err: unknown) => err instanceof EgressInvariantFaultError && /accepted bytes are frozen/.test((err as Error).message),
            "the armed gate refuses the read-back U on the booked rid — the stale nonce forges no identity",
        );
        assert.deepEqual(ustore.egressStateView(sid), prev, "the refusal wrote nothing");
    } finally {
        closeStore(store, dir);
    }
});

test("#9609 the ONE judgement: an upstream I on a live rid is rejected as a disguised U", () => {
    const dir = mkdtempSync(join(tmpdir(), "9609-ivu-"));
    const store = openStore(dir);
    try {
        const sid = "9609-ivu";
        const ustore = store.egressOpLogStore()!;
        recordEgressTurn(planEgressTurn({ store: ustore, sessionId: sid, prev: undefined, conversation: TURN2, systemText: "sys", nowMs: 1_000_000 }));
        const prev = ustore.egressStateView(sid);
        assert.deepEqual(flowRids(prev), [1, 2]);
        // Upstream reports rid 1 as an INSERT — but rid 1 is already alive:
        // the report is really a U. The record leg's one and only judgement.
        // It does NOT relabel (silently rewriting an I into a U would hide a
        // caller bug — no-fallback rule): it rejects, unarmed or not, with
        // the same verdict the ledger replay would reach.
        for (const armed of [false, true]) {
            assert.throws(
                () => recordEgressTurn({
                    store: ustore, sessionId: sid, prev, next: prev,
                    ops: [{ type: "I", msgid: "r1", rid: 1, after: null, tokens: 3, typeTag: "user", bytes: "{}" }],
                    nowMs: 2_000_000, systemText: "sys", armed,
                }),
                (err: unknown) => err instanceof EgressStateCorruptError && /duplicate row id 1/.test((err as Error).message) && /it is a U/.test((err as Error).message),
                `armed=${armed}: I-on-live-rid rejected as a disguised U`,
            );
        }
        // Neither rejection wrote anything.
        assert.deepEqual(flowRids(ustore.egressStateView(sid)), [1, 2], "the rejection wrote nothing");
    } finally {
        closeStore(store, dir);
    }
});

test("#9609 in-batch D resolves first; spent-rid reuse stays the store's one-shot call", () => {
    const dir = mkdtempSync(join(tmpdir(), "9609-rebuild-"));
    const store = openStore(dir);
    try {
        const sid = "9609-rebuild";
        const ustore = store.egressOpLogStore()!;
        recordEgressTurn(planEgressTurn({ store: ustore, sessionId: sid, prev: undefined, conversation: TURN2, systemText: "sys", nowMs: 1_000_000 }));
        const prev = ustore.egressStateView(sid);
        const row1 = prev.find((r) => r.rid === 1)!;
        // The booked write nonce (_wn, #9612) is stripped and re-minted at
        // the write seam (#9656) — this test builds clean bytes without it.
        const { _wn: _bookedNonce, ...rec } = JSON.parse(row1.bytes) as { text?: string; _wn?: number };
        const rebornBytes = JSON.stringify(rec);
        // (a) D-then-I on the SAME rid: the record leg's collision check sees
        // the in-batch D first (the row no longer "already exists" → not a
        // disguised U), so it does NOT fire its own verdict — the write goes
        // down and the STORE's one-shot rule issues the rejection. The record
        // leg neither relabels nor pre-empts a rule it does not own.
        assert.throws(
            () => recordEgressTurn({
                store: ustore, sessionId: sid, prev, next: prev,
                ops: [
                    { type: "D", start: 1, end: 1 },
                    { type: "I", msgid: "r1", rid: 1, after: null, tokens: 3, typeTag: "user", bytes: rebornBytes },
                ],
                nowMs: 2_000_000, systemText: "sys",
            }),
            (err: unknown) => err instanceof EgressStateCorruptError && /rids are one-shot/.test((err as Error).message),
            "the store's one-shot rule — not the record leg's U verdict — rejects spent-rid reuse",
        );
        // (b) D-then-I on a FRESH rid: fully legal, lands as handed down.
        const view = recordEgressTurn({
            store: ustore, sessionId: sid, prev, next: prev,
            ops: [
                { type: "D", start: 1, end: 1 },
                { type: "I", msgid: "r1b", rid: 3, after: 2, tokens: 3, typeTag: "user", bytes: rebornBytes },
            ],
            nowMs: 3_000_000, systemText: "sys",
        });
        assert.deepEqual(flowRids(view), [2, 3], "delete rid1 + insert rid3 went through");
        assert.deepEqual(flowRids(ustore.egressStateView(sid)), [2, 3], "and landed in the store");
    } finally {
        closeStore(store, dir);
    }
});
