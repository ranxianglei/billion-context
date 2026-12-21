/**
 * #8753 (review F1/F9): the base handshake's prefix alignment against a REAL
 * post-fold flow — no fakes. A fold RETIRES view rows but never removes flow
 * rows, and the client's branch keeps the raw (unfolded) history, so the
 * prefix rows egressFlowRowsUpToRid returns MUST:
 *   - KEEP the retired elements (they are positional members of the client's
 *     branch — dropping them desyncs every later position);
 *   - EXCLUDE the fold CARRIER (msgid acp_summary_*, a RESERVED_PREFIX a
 *     client can never mint — carrying it into the prefix desyncs the element
 *     alignment, which is exactly the post-fold brick review F1 found:
 *     a carrier recorded BEFORE the anchor row sits inside `op_seq <= anchor`
 *     and every post-fold handshake 400'd envelope_base_mismatch).
 * The flow shape is produced by the real record path: recording the
 * post-fold conversation (the summary message replacing the covered
 * elements) makes diffEgressView emit D (retire) + I (carrier) + I (new)
 * rows — the same rows a production fold leaves behind (the block plane is
 * orthogonal to the flow prefix these tests pin).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { UnifiedStore } from "../src/storage/store.ts";
import { recordEgressTurn, type EgressSourceMsg } from "../src/storage/egress-record.ts";
import { parseEnvelope, buildAck, persistAckBase } from "../src/server/envelope.js";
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
const E = (id: string, role = "user") => ({ id, msg: { role, content: "x" } });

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

/** The rid buildAck would ack as the base: the view walk's last rid>0
 *  (envelope.ts currentBaseRid — the same definition). */
function ackedBaseRid(store: UnifiedStore, sid: string): number {
    const view = store.egressStateView(sid);
    for (let i = view.length - 1; i >= 0; i--) {
        const rid = view[i].rid;
        if (rid !== undefined && rid > 0) return rid;
    }
    return 0;
}

/** The element msgids of a row prefix (#8796: the handshake aligns the
 *  client's id-runs against these elements — head rows open elements, part
 *  rows belong to their head). */
function elementMsgids(rows: { msgid: string; partNum: number | null }[] | null): string[] {
    return (rows ?? []).filter((r) => r.partNum === null).map((r) => r.msgid);
}

test("post-fold handshake prefix: retired elements stay, the carrier is excluded (review F1)", () => {
    const dir = mkdtempSync(join(tmpdir(), "bili-8753-fold-"));
    const store = openStore(dir);
    try {
        const S = "s8753-fold";
        // Turn 1: u1, a1, u2 recorded (system row included by the record path).
        record(store, S, [M("u1", "one"), M("a1", "assistant-one", "assistant"), M("u2", "two")]);
        // Turn 2: the kernel folded [u1, a1, u2] into block b1; the recorded
        // conversation is now the post-fold history [carrier, u3]. The real
        // record path lands D (retire) + I (carrier) + I (u3) flow rows.
        record(store, S, [M("acp_summary_b1", "summary of u1, a1, u2"), M("u3", "three")]);

        // The fold really happened: the live view carries the carrier and the
        // covered elements are retired from it.
        const viewMsgids = store.egressStateView(S).map((r) => r.msgid);
        assert.ok(viewMsgids.includes("acp_summary_b1"), "the carrier is in the live view");
        assert.ok(!viewMsgids.includes("u1"), "u1 is retired from the live view");

        // The acked base = the post-fold element u3's rid (the carrier sits
        // BEFORE it in the flow — inside the `op_seq <= anchor` cut).
        const baseRid = ackedBaseRid(store, S);
        assert.ok(baseRid > 0, "a base rid is ackable after the fold");
        store.setEgressBaseRid(S, baseRid);

        // THE FIX: the prefix keeps the retired elements (the client's branch
        // still holds them — positional alignment survives the fold) and
        // excludes the carrier (server-minted; a client can never hold that
        // id). Before the GLOB exclusion this returned
        // [u1, a1, u2, acp_summary_b1, u3] and every post-fold handshake 400'd.
        const prefix = elementMsgids(store.egressFlowRowsUpToRid(S, baseRid));
        assert.deepEqual(prefix, ["u1", "a1", "u2", "u3"], "raw history, carrier excluded");
        assert.ok(!prefix.includes("acp_summary_b1"), "the carrier never enters the prefix");
    } finally {
        store.close();
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
});

test("a fold retiring the TAIL: the acked base IS the carrier rid — the prefix still aligns (review F1)", () => {
    const dir = mkdtempSync(join(tmpdir(), "bili-8753-fold-tail-"));
    const store = openStore(dir);
    try {
        const S = "s8753-fold-tail";
        record(store, S, [M("u1", "one"), M("a1", "assistant-one", "assistant"), M("u2", "two")]);
        // Turn 2: the kernel folded EVERYTHING — the recorded conversation is
        // just [carrier]. The view's last rid>0 row IS the carrier, so the
        // carrier's rid is what the client acks as its base.
        record(store, S, [M("acp_summary_b1", "summary of u1, a1, u2")]);
        const view = store.egressStateView(S);
        assert.ok(view.some((r) => r.msgid === "acp_summary_b1"), "the carrier is the tail of the view");
        const baseRid = ackedBaseRid(store, S);
        assert.ok(baseRid > 0);
        store.setEgressBaseRid(S, baseRid);

        // The anchor row IS the carrier I row — inside the op_seq cut — but
        // the GLOB exclusion drops it: the prefix is the raw pre-fold history
        // the client's branch still holds.
        const prefix = elementMsgids(store.egressFlowRowsUpToRid(S, baseRid));
        assert.deepEqual(prefix, ["u1", "a1", "u2"], "the carrier rid anchors, the carrier itself is excluded");

        // Later turns (rows AFTER the anchor) never leak into the prefix.
        record(store, S, [M("acp_summary_b1", "summary of u1, a1, u2"), M("u3", "three")]);
        assert.deepEqual(elementMsgids(store.egressFlowRowsUpToRid(S, baseRid)), ["u1", "a1", "u2"], "rows after the anchor stay excluded");
    } finally {
        store.close();
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
});

test("a base rid on an element's PART row still counts the element once (review F9)", () => {
    const dir = mkdtempSync(join(tmpdir(), "bili-8753-part-"));
    const store = openStore(dir);
    try {
        const S = "s8753-part";
        // u1, then a SPLIT element a4 (head + one #p1 part — every part row
        // carries its own rid), then u2.
        record(store, S, [M("u1", "one"), M("a4", "part-zero", "assistant"), M("a4#p1", "part-one", "assistant"), M("u2", "two")]);
        const view = store.egressStateView(S);
        const partRow = view.find((r) => r.msgid === "a4" && r.partNum === 1);
        assert.ok(partRow, "the split element's part row is in the view");
        // Simulate an ack whose base landed on the part row (the split element
        // was the branch tail when the ack was issued): the anchor row is a
        // PART row, and the op_seq cut ends inside the element.
        const baseRid = partRow.rid!;
        store.setEgressBaseRid(S, baseRid);
        // The prefix rows carry the element's head + its part row (the
        // element counts ONCE for alignment); u2 (after the anchor) excluded.
        const rows = store.egressFlowRowsUpToRid(S, baseRid);
        assert.deepEqual(rows, [
            { msgid: "u1", partNum: null },
            { msgid: "a4", partNum: null },
            { msgid: "a4", partNum: 1 },
        ], "the anchor row is the element's part row; its head rides with it");
        assert.deepEqual(elementMsgids(rows), ["u1", "a4"], "the split element counts once, anchored on its part row");
    } finally {
        store.close();
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
});

test("fold + the FULL handshake chain on the real store: parse → prefix scan → append rewrite → record → ack (review MINOR-2)", () => {
    const dir = mkdtempSync(join(tmpdir(), "bili-8753-chain-"));
    const store = openStore(dir);
    // Install the REAL store as the global so parseEnvelope/buildAck (which
    // resolve through getStore()?.egressOpLogStore()) run against it — the
    // chain below is the server's own code path, no fakes anywhere.
    _setStoreForTest({
        egressOpLogStore: () => store,
        closeQuietly: () => undefined, // _resetStoreForTest closes whatever is installed
        setSessionCommitListener: (_fn: unknown) => undefined,
    } as never);
    try {
        const S = "s8753-chain";
        // The sessions row the session API would have created: persistAckBase
        // writes the base with an UPDATE on sessions — without the row it
        // matches 0 rows and silently persists nothing.
        {
            const db = new DatabaseSync(join(dir, "index.db"));
            db.prepare("INSERT INTO sessions (session_id, created_at, updated_at) VALUES (?, ?, ?)").run(S, 1_000, 1_000);
            db.close();
        }
        // Turn 1: u1, a1, u2 — acked exactly like a successful turn (the relay
        // persists the base when it commits the ack header, #8833).
        record(store, S, [M("u1", "one"), M("a1", "assistant-one", "assistant"), M("u2", "two")]);
        const ack1 = buildAck(S);
        if (ack1) persistAckBase(S, ack1); // relay delivery (#8833)
        assert.ok(ack1, "turn 1 acks");
        const base1 = Number(ack1!);
        assert.equal(store.getEgressBaseRid(S), base1, "the ack persisted the base");
        // Turn 2: the kernel folded [u1, a1, u2] into block b1; the recorded
        // conversation is the post-fold history [carrier, u3] — the same
        // flow shape (D + I carrier + I new) a production fold leaves behind.
        record(store, S, [M("acp_summary_b1", "summary of u1, a1, u2"), M("u3", "three")]);
        const ack2 = buildAck(S);
        if (ack2) persistAckBase(S, ack2); // relay delivery (#8833)
        assert.ok(ack2, "the post-fold turn acks");
        const base2 = Number(ack2!);
        assert.ok(base2 > base1, "the base advanced past the fold");
        assert.equal(store.getEgressBaseRid(S), base2, "the persisted base followed");

        // The client NEVER saw the fold — its branch is the raw history plus
        // one new element. A restarted (ack-less) client rides the handshake:
        // the FULL chain runs on the real store — parseEnvelope → prefix
        // alignment (carrier excluded, retired elements kept) → append
        // rewrite. If the prefix ever regressed to live-view rows (carrier
        // included), the run alignment would diverge at the carrier slot and
        // this would throw instead of resolving (review MINOR-2's mutation).
        const env = parseEnvelope({
            v: 1,
            cmd: "base",
            entries: [E("u1"), E("a1", "assistant"), E("u2"), E("u3"), E("u4")],
        }, S);
        assert.equal(env.cmd, "append", "the handshake resolved to an append, not a 400");
        assert.equal(env.anchorRid, base2, "the anchor is the stored (post-fold) base");
        assert.deepEqual(env.ids, ["u4"], "only the unrecorded remainder rides");
        assert.deepEqual(env.entries.map((e) => e.id), ["u4"]);

        // prepare() would now record the tail turn and ack it.
        record(store, S, [M("acp_summary_b1", "summary of u1, a1, u2"), M("u3", "three"), M("u4", "four")]);
        const ack3 = buildAck(S);
        if (ack3) persistAckBase(S, ack3); // relay delivery (#8833)
        assert.ok(ack3, "the tail turn acks");
        const base3 = Number(ack3!);
        assert.ok(base3 > base2, "the tail turn acked a further base");
        assert.equal(store.getEgressBaseRid(S), base3, "the persisted base followed");
        assert.ok(store.egressStateView(S).some((r) => r.msgid === "u4"), "u4 landed in the live view");
        // The flow is append-only: the old anchor still resolves to the same
        // recorded prefix (nothing was re-cut or re-issued).
        assert.deepEqual(elementMsgids(store.egressFlowRowsUpToRid(S, base2)), ["u1", "a1", "u2", "u3"], "the prefix is append-only");
    } finally {
        _resetStoreForTest();
        store.close();
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
});