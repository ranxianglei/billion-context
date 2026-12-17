/**
 * #8815: the base handshake hard-400s a LIVE session when the host drops an
 * injected message from the branch. Field shape (dsh lane, 2026-12-17):
 * a `dsh-mnemon` memory-snapshot injection was recorded positionally, the
 * host later superseded it and stopped sending it on the wire, and the
 * post-restart `cmd=base` handshake aligned positionally — the first dropped
 * element read as divergence:
 *   envelope_base_mismatch — branch diverges from the recorded prefix at
 *   element 68 (client "c6c86f63-…" vs server "b0f492f5-…")
 * The append path never re-validated the prefix, so the deletion stayed
 * invisible until the restart handshake #8753 exists to save.
 *
 * Pinned here: alignment is a SUBSEQUENCE. A recorded element absent from
 * the whole remaining branch is retired (D rows) and the walk resyncs;
 * insertion/reorder still 400s; the anchor moves to the last consumed
 * element; a second handshake over the same branch is idempotent.
 *
 * Real-store pattern copied from tests/issue8796-base-handshake-granularity.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { UnifiedStore } from "../src/storage/store.ts";
import { recordEgressTurn, type EgressSourceMsg } from "../src/storage/egress-record.ts";
import { parseEnvelopeForLane, EnvelopeRejectError } from "../src/server/envelope.js";
import { _resetStoreForTest, _setStoreForTest } from "../src/persist.js";

process.env.NODE_ENV = "test";
process.env.BILI_PERSIST_ZSTD = "0";
process.env.BILI_STORAGE_UNIFIED = "full";

function openStore(dir: string): UnifiedStore {
    const saved = process.env.BILI_ROLLOUT_EGRESS_PLANE;
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
    try {
        return UnifiedStore.open(join(dir, "index.db"));
    } finally {
        if (saved === undefined) delete process.env.BILI_ROLLOUT_EGRESS_PLANE;
        else process.env.BILI_ROLLOUT_EGRESS_PLANE = saved;
    }
}

const M = (id: string, text: string, role = "user") => ({ id, role, contentType: "text", text }) as EgressSourceMsg;
const USER = (id: string, text: string) => ({ id, msg: { role: "user", content: text } });
const MSG = (id: string, text = "block") => ({ id, msg: { role: "assistant", content: [{ type: "output_text", text }] } });
const THINK = (id: string) => ({ id, msg: { type: "reasoning", summary: [] } });
const CALL = (id: string, callId = "call_1") => ({ id, msg: { type: "function_call", name: "read", call_id: callId, arguments: "{}" } });

let now = 1_000;
function record(store: UnifiedStore, sid: string, msgs: EgressSourceMsg[]) {
    return recordEgressTurn({
        store,
        sessionId: sid,
        prev: store.egressStateView(sid),
        baseSeq: store.egressStateMaxSeq(sid),
        conversation: msgs,
        systemText: "SYS",
        nowMs: (now += 1_000),
        armed: false,
    });
}

function ackedBaseRid(store: UnifiedStore, sid: string): number {
    const view = store.egressStateView(sid);
    for (let i = view.length - 1; i >= 0; i--) {
        const rid = view[i].rid;
        if (rid !== undefined && rid > 0) return rid;
    }
    return 0;
}

function installStore(store: UnifiedStore): void {
    _setStoreForTest({
        egressOpLogStore: () => store,
        closeQuietly: () => undefined,
        setSessionCommitListener: (_fn: unknown) => undefined,
    } as never);
}

function seedSession(dir: string, sid: string): void {
    const db = new DatabaseSync(join(dir, "index.db"));
    db.prepare("INSERT INTO sessions (session_id, created_at, updated_at) VALUES (?, ?, ?)").run(sid, 1_000, 1_000);
    db.close();
}

function ridOf(store: UnifiedStore, sid: string, msgid: string): number {
    const row = store.egressStateView(sid).find((r) => r.msgid === msgid);
    assert.ok(row?.rid !== undefined, `${msgid} must be live in the view`);
    return row.rid!;
}

function dRowRanges(dir: string, sid: string): { start: number; end: number }[] {
    const db = new DatabaseSync(join(dir, "index.db"), { readOnly: true });
    try {
        const rows = db.prepare("SELECT payload FROM egress_flow WHERE session_id = ? AND row_type = 'D'").all(sid) as { payload: string }[];
        return rows.map((r) => JSON.parse(r.payload) as { start: number; end: number });
    } finally {
        db.close();
    }
}

test("#8815 a host-dropped middle element (superseded snapshot) resyncs: retired by D row, anchor on last consumed, tail appended", () => {
    const dir = mkdtempSync(join(tmpdir(), "bili-8815-mid-"));
    const store = openStore(dir);
    installStore(store);
    try {
        const S = "s8815-mid";
        seedSession(dir, S);
        // recorded prefix: u1, mA fan-out (head + #p1 + #p2), mS (the snapshot
        // injection), mB, mC — the gate shape, rids 1..7 after the system row.
        record(store, S, [
            M("u1", "one"),
            M("mA", "part zero", "assistant"),
            M("mA#p1", "part one", "assistant"),
            M("mA#p2", "part two", "assistant"),
            M("mS", "MNEMON RUNTIME MEMORY SNAPSHOT v1"),
            M("mB", "reply", "assistant"),
            M("mC", "reply two", "assistant"),
        ]);
        store.setEgressBaseRid(S, ackedBaseRid(store, S));
        const snapRid = ridOf(store, S, "mS");

        // fresh process: mS is gone from the branch (superseded), u2 is new.
        const branch = [USER("u1", "one"), THINK("mA"), MSG("mA"), CALL("mA"), MSG("mB"), MSG("mC"), USER("u2", "two")];
        const env = parseEnvelopeForLane({ v: 1, cmd: "base", entries: branch }, "responses", S);
        assert.equal(env.cmd, "append");
        assert.equal(env.anchorId, "mC", "anchor is the last consumed element");
        assert.equal(env.anchorRid, ridOf(store, S, "mC"), "anchorRid is that element's last row rid (the base rid — mC is last)");
        assert.deepEqual(env.ids, ["u2"], "only the genuinely new tail is appended");

        // record the resolved branch: the snapshot must be gone from the live
        // view and a D row must cover exactly its rid range.
        record(store, S, [
            M("u1", "one"),
            M("mA", "part zero", "assistant"),
            M("mA#p1", "part one", "assistant"),
            M("mA#p2", "part two", "assistant"),
            M("mB", "reply", "assistant"),
            M("mC", "reply two", "assistant"),
            M("u2", "two"),
        ]);
        const viewIds = store.egressStateView(S).map((r) => r.msgid);
        assert.ok(!viewIds.includes("mS"), "the dropped snapshot no longer serves");
        assert.ok(viewIds.includes("u2"), "the tail recorded");
        const ranges = dRowRanges(dir, S);
        assert.ok(ranges.some((r) => r.start === snapRid && r.end === snapRid), `a D row retires exactly rid ${snapRid}: ${JSON.stringify(ranges)}`);

        // idempotency: a second fresh-process handshake over the SAME branch
        // resolves to an empty-tail append — the retire re-derives/skips
        // without re-issuing a D (which would throw) or 400ing. (The stored
        // base advances first, as buildAck would have persisted it.)
        store.setEgressBaseRid(S, ackedBaseRid(store, S));
        const again = parseEnvelopeForLane({ v: 1, cmd: "base", entries: branch }, "responses", S);
        assert.equal(again.cmd, "append");
        assert.deepEqual(again.ids, [], "whole branch is prefix now");
    } finally {
        _resetStoreForTest();
        store.close();
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
});

test("#8815 a dropped TRAILING element (no later resync) still fences 400 and retires nothing (#8753 fence boundary)", () => {
    const dir = mkdtempSync(join(tmpdir(), "bili-8815-tail-"));
    const store = openStore(dir);
    installStore(store);
    try {
        const S = "s8815-tail";
        seedSession(dir, S);
        record(store, S, [M("u1", "one"), M("mA", "reply", "assistant"), M("mB", "last notice")]);
        store.setEgressBaseRid(S, ackedBaseRid(store, S));

        // mB (the recorded last element) dropped, mX appended: the branch
        // ends inside the recorded prefix with no resync after the drop —
        // truncation/substituted suffix, fork-shaped. Hard fence, and the
        // ledger is untouched (no speculative retire on a rejecting path).
        assert.throws(
            () => parseEnvelopeForLane({ v: 1, cmd: "base", entries: [USER("u1", "one"), MSG("mA"), USER("mX", "next")] }, "responses", S),
            (e: unknown) => e instanceof EnvelopeRejectError && e.fault === "envelope_base_mismatch",
            "trailing deletion without resync fences",
        );
        assert.ok(store.egressStateView(S).some((r) => r.msgid === "mB"), "mB still live — nothing retired");
        assert.deepEqual(dRowRanges(dir, S), [], "no D rows written on the reject path");
    } finally {
        _resetStoreForTest();
        store.close();
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
});

test("#8815 insertion and reorder still fence 400; a branch sharing nothing with the prefix still fences", () => {
    const dir = mkdtempSync(join(tmpdir(), "bili-8815-fence-"));
    const store = openStore(dir);
    installStore(store);
    try {
        const S = "s8815-fence";
        seedSession(dir, S);
        record(store, S, [M("u1", "one"), M("mA", "reply", "assistant"), M("mB", "reply two", "assistant")]);
        store.setEgressBaseRid(S, ackedBaseRid(store, S));
        const expect400 = (entries: unknown[], name: string) => assert.throws(
            () => parseEnvelopeForLane({ v: 1, cmd: "base", entries }, "responses", S),
            (e: unknown) => e instanceof EnvelopeRejectError && e.fault === "envelope_base_mismatch",
            name,
        );
        // insertion: mX injected before mA — mA still exists later in the branch.
        expect400([USER("u1", "one"), USER("mX", "x"), MSG("mA"), MSG("mB"), USER("u2", "two")], "inserted element before a survivor");
        // reorder: mB before mA.
        expect400([USER("u1", "one"), MSG("mB"), MSG("mA"), USER("u2", "two")], "reordered elements");
        // nothing survives: a foreign branch on this sid.
        expect400([USER("z1", "one"), MSG("z2")], "no surviving element");
    } finally {
        _resetStoreForTest();
        store.close();
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
});