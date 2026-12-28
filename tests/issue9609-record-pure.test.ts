// #9609 — recordEgressTurn/Delta 纯净化:记录腿只写上游下发的 ops(只记录+
// 检测),增删改的推导全部在 planEgressTurn(上游决策腿)。本测试钉死三件事:
//   1. plan 不写库,record 写的就是 plan 下发的东西(不重推导);
//   2. record 对下发的 D 原样执行(不会因为"没推导出来"而忽略);
//   3. armed 冻结校验(#8098/#9591)在纯净化后依然生效。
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
import { planEgressTurn, recordEgressTurn, EgressInvariantFaultError } from "../src/storage/egress-record.ts";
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
        // The booked write nonce (_wn, #9612) must NOT ride along — an incoming
        // op carrying it is the read-back tripwire (egress-state stampEgressWriteNonce).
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
