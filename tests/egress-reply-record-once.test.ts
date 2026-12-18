/**
 * save() records a server reply EXACTLY ONCE (#8751 review MAJOR-1 regression).
 *
 * #8751 made the record-at-generation capture pass in save() run for EVERY mode
 * (host + idless): the reply is minted into the egress flow with an empty msgid
 * and an issued rid the moment the server returns it. save() also carries an
 * older return-time record (recordEgressReply). Once the capture pass lands the
 * reply, the return-time pass must NOT run too — its id seed counts the reply
 * content a second time (the capture orphan for a folded ledger, or an identical
 * earlier message for repeated content), so the derived kernel id gains a `_1`
 * suffix, the idempotency guard in recordEgressReply (bytes.id === msg.id) misses
 * the orphan row, and a SECOND row lands for the same reply.
 *
 * These tests pin the exactly-once property for both double-count shapes:
 *   1. folded session — the ledger seed already contains the capture orphan;
 *   2. repeated content — the reply equals a message already in the snapshot.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { recordEgressTurn, type EgressOpLogStore, type EgressSourceMsg } from "../src/storage/egress-record.ts";
import { createSession } from "../src/session.ts";
import { createHandoffReply } from "../src/server/handoff-response.ts";

process.env.BILI_PERSIST_ZSTD = "0";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-egress-record-once-"));
process.env.BILI_CONFIG_FILE = path.join(dir, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_TEST_FORCE_FULL_DDL = "1";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";

setRegistryForTest({});
const stores: SessionStore[] = [];
let storeSeq = 0;
function openStore(): EgressOpLogStore {
    const s = new SessionStore({ dir: path.join(dir, `sessions-${storeSeq++}`), enabled: true, debounceMs: 15 });
    stores.push(s);
    _setStoreForTest(s);
    const st = s.egressOpLogStore();
    assert.ok(st, "unified egress op-log store present");
    return st;
}
const dbOf = (st: EgressOpLogStore) =>
    (st as unknown as { db: { prepare(q: string): { all(...a: unknown[]): unknown[] } } }).db;

const M = (id: string, text: string, role: "user" | "assistant" = "user") =>
    ({ id, role, contentType: "text", text }) as EgressSourceMsg;
let now = 1_000;
function turn(st: EgressOpLogStore, sid: string, msgs: EgressSourceMsg[]): void {
    recordEgressTurn({
        store: st,
        sessionId: sid,
        prev: st.egressStateView(sid),
        baseSeq: st.egressStateMaxSeq(sid),
        conversation: msgs,
        systemText: "SYS",
        nowMs: (now += 1_000),
        armed: false,
    } as Parameters<typeof recordEgressTurn>[0]);
}
/** Empty-msgid rows = server-captured reply orphans (the client has not echoed
 *  them yet). A double-record shows up as MORE THAN ONE row for one reply. */
const emptyRows = (st: EgressOpLogStore, sid: string) =>
    dbOf(st)
        .prepare("SELECT op_seq, rid, msgid, bytes FROM egress_flow WHERE session_id = ? AND msgid = '' ORDER BY op_seq")
        .all(sid) as Array<{ op_seq: number; rid: number; msgid: string; bytes: string }>;

test("folded session: save() records the reply once (capture orphan only, no _1 duplicate)", () => {
    const st = openStore();
    const sid = "s-folded-once";
    // Host session with a recorded request turn.
    turn(st, sid, [M("u1", "question")]);
    // The resident snapshot is a FOLDED (pruned) re-render — the m7 ledger-seed path.
    const session = createSession(sid);
    session.stats.requests = 1;
    session.lastMessages = [M("u1", "question")] as never;
    session.lastMessagesFolded = true;

    const reply = createHandoffReply(session);
    reply.append("0", "text", "the answer");
    const captureRid = reply.save();
    assert.ok(captureRid != null && captureRid > 0, `capture rid expected, got ${captureRid}`);

    const rows = emptyRows(st, sid);
    assert.equal(rows.length, 1, `expected exactly ONE '' reply row, got ${rows.length}: ids=${JSON.stringify(rows.map((r) => JSON.parse(r.bytes).id))}`);
    // #8856: the res/orphan reply row now carries its citation tag (fix #1 —
    // #8759 restoration: the server-generated reply is tagged from its own rid).
    // Strip the leading tag to pin the reply CONTENT, which is what this test is
    // about (recorded once, no _1 duplicate).
    const stripCitationTag = (t: string) => t.replace(/^\x3cacp\b[^>]*>[^\x3c]*\x3c\/acp\x3e\n?/, "");
    assert.deepEqual(rows.map((r) => JSON.parse(r.bytes).text).map(stripCitationTag), ["the answer"]);
    assert.equal(rows[0]!.rid, captureRid, "the single row carries the rid save() returned");
});

test("repeated content: reply identical to a snapshot message records once", () => {
    const st = openStore();
    const sid = "s-repeat-once";
    // History already contains an assistant message; the NEW reply repeats it
    // (model echo / retry). The id seed counts the earlier message, so a second
    // record would mint a _1 id and duplicate the row.
    turn(st, sid, [M("u1", "question"), M("a1", "the answer", "assistant")]);
    const session = createSession(sid);
    session.stats.requests = 1;
    session.lastMessages = [M("u1", "question"), M("a1", "the answer", "assistant")] as never;

    const reply = createHandoffReply(session);
    reply.append("0", "text", "the answer");
    const captureRid = reply.save();
    assert.ok(captureRid != null && captureRid > 0, `capture rid expected, got ${captureRid}`);

    const rows = emptyRows(st, sid);
    assert.equal(rows.length, 1, `expected exactly ONE '' reply row, got ${rows.length}: ids=${JSON.stringify(rows.map((r) => JSON.parse(r.bytes).id))}`);
    assert.equal(rows[0]!.rid, captureRid);
});