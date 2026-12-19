/**
 * Record-at-generation orphan + echo reconcile (#8953).
 *
 * A server-generated assistant response is recorded the moment it is minted
 * (before the client ever echoes it back) with an EMPTY msgid: the server has
 * no client identity for it yet, and the kernel's self-generated `h_…`
 * content-hash id is forbidden on the op log (#8452). The row's identity is
 * its server rid.
 *
 * Owner ruling 2026-12-19 (#8953): echo absorption is identity-only, with
 * NO content-guessing fallbacks. The h_ orphan pool, the h_ full-table
 * content scan, and the client-id absorption branch are deleted. An `h_`
 * id in the echo stream is a broken identity and throws; an identity-less
 * placeholder declaring a rid with no live ledger row throws with
 * session/rid context; a client-id row goes through the normal diff. The
 * main path — a res echo declaring its rid (including the dir-less
 * pre-`dir` tag migration shape) — still absorbs by rid.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { recordEgressTurn, recordEgressGenerationOrphan, type EgressOpLogStore, type EgressSourceMsg } from "../src/storage/egress-record.ts";
import { openSqliteDatabase } from "../src/storage/driver.ts";
import { createSession } from "../src/session.ts";
import { createHandoffReply } from "../src/server/handoff-response.ts";

process.env.BILI_PERSIST_ZSTD = "0";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-egress-orphan-"));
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
const dbOf = (st: EgressOpLogStore) => (st as unknown as { db: ReturnType<typeof openSqliteDatabase>["db"] }).db;

const M = (id: string, text: string, role: "user" | "assistant" | "tool" = "user", contentType = "text") =>
    ({ id, role, contentType, text }) as EgressSourceMsg;
/** A server-generated response: canonical id in bytes, recorded as an orphan
 *  (empty msgid) because the client has not echoed it yet. */
const orphan = (id: string, text: string, role: "assistant" = "assistant") =>
    ({ ...M(id, text, role), orphan: true }) as EgressSourceMsg;
let now = 1_000;
function turn(
    st: EgressOpLogStore,
    sid: string,
    msgs: EgressSourceMsg[],
    opts: { systemText?: string; armed?: boolean } = {},
): void {
    recordEgressTurn({
        store: st,
        sessionId: sid,
        prev: st.egressStateView(sid),
        baseSeq: st.egressStateMaxSeq(sid),
        conversation: msgs,
        systemText: opts.systemText ?? "SYS",
        nowMs: (now += 1_000),
        armed: opts.armed ?? false,
    });
}
/** Flow rows for a session, in op order. */
const flowRows = (st: EgressOpLogStore, sid: string) =>
    dbOf(st)
        .prepare("SELECT op_seq, row_type, rid, msgid FROM egress_flow WHERE session_id = ? ORDER BY op_seq")
        .all(sid) as Array<{ op_seq: number; row_type: string; rid: number; msgid: string }>;

/** The kernel h_ shape (deriveMessageId): "h_" + 16 hex. */
const H = (n: number) => `h_${n.toString(16).padStart(16, "0")}`;
/** #8908: the ingress rid tag — the kernel-visible citation tag carrying a row's
 *  server-assigned rid (m<rid>). Production rows always carry it (assigned at
 *  ingress before the kernel); these unit tests bypass ingress, so they stamp it
 *  explicitly to exercise the rid-only binding. */
const TAG = (rid: number, tokens = 177) =>
    `\x3cacp dir="req" tokens="${tokens}" type="text"\x3em${String(rid).padStart(5, "0")}\x3c/acp\x3e\n`;
/** #8908 migration (review Finding 1): a rid tag with NO `dir` attribute — the
 *  shape master's acpTag minted before the dir attribute existed. A res row the
 *  server served before the upgrade carries this, so the client echoes it back
 *  dir-less and buildEgressViewRows computes its direction "req". */
const TAGLESS = (rid: number, tokens = 177) =>
    `\x3cacp tokens="${tokens}" type="text"\x3em${String(rid).padStart(5, "0")}\x3c/acp\x3e\n`;

test("record-at-generation: the orphan lands with an EMPTY msgid (no #8452 fault)", () => {
    const st = openStore();
    const sid = "s-orphan-record";
    // Generation: the client asked, the model answered. The answer is recorded
    // the instant it is minted — msgid empty, canonical id only in bytes.id.
    turn(st, sid, [M("u1", TAG(1) + "q"), orphan(H(5), "the answer")]);
    const rows = flowRows(st, sid);
    const assistant = rows.find((r) => r.row_type === "I" && r.rid > 0 && r.msgid !== "");
    // The orphan row IS present, with msgid="" (blank) — it never carries h_.
    const orphans = rows.filter((r) => r.msgid === "");
    assert.ok(orphans.length >= 1, `expected an empty-msgid orphan row, got ${JSON.stringify(rows)}`);
    // No h_ id anywhere on the log.
    for (const r of rows) assert.ok(!r.msgid.startsWith("h_"), `h_ id leaked onto the log: ${r.msgid}`);
});

test("#8953 reconcile: an echoed h_ row is a hard error, never content-matched to the orphan", () => {
    const st = openStore();
    const sid = "s-orphan-reconcile";
    // Generation.
    turn(st, sid, [M("u1", TAG(1) + "q"), orphan(H(5), "the answer")]);
    const before = flowRows(st, sid);
    // Echo carrying the kernel h_ id: reply identity is r<rid> since #8948,
    // so this is a broken identity. The old orphan pool content-matched it
    // to the recorded orphan; #8953 deletes that fallback — hard error,
    // and nothing is written.
    assert.throws(
        () => turn(st, sid, [M("u1", TAG(1) + "q"), M(H(5), "the answer", "assistant")]),
        /h_ id .* in the echo stream/,
    );
    assert.equal(flowRows(st, sid).length, before.length, "a faulted echo turn writes nothing");
});

test("#8953 reconcile: a repeated h_ echo faults every time and never writes", () => {
    const st = openStore();
    const sid = "s-orphan-idempotent";
    turn(st, sid, [M("u1", TAG(1) + "q"), orphan(H(5), "the answer")]);
    const before = flowRows(st, sid);
    // Two echoes (e.g. a retry) — both fault, neither adds a row. No
    // "looks successful" ledger is produced from a broken identity.
    assert.throws(() => turn(st, sid, [M("u1", TAG(1) + "q"), M(H(5), "the answer", "assistant")]), /h_ id .* in the echo stream/);
    assert.throws(() => turn(st, sid, [M("u1", TAG(1) + "q"), M(H(5), "the answer", "assistant")]), /h_ id .* in the echo stream/);
    assert.equal(flowRows(st, sid).length, before.length);
});

// --- recordEgressGenerationOrphan: the generation-side seam (reply.save()) ---

test("generation hook: recordEgressGenerationOrphan lands the reply as an empty-msgid orphan", () => {
    const st = openStore();
    const sid = "s-gen-hook-orphan";
    // First a normal request turn records the user message.
    turn(st, sid, [M("u1", TAG(1) + "q")]);
    // Generation: the server-minted reply is recorded the instant it is minted
    // (NOT via a client turn) — empty msgid, canonical id only in bytes.id.
    recordEgressGenerationOrphan({
        store: st,
        sessionId: sid,
        message: orphan(H(9), "the answer"),
        nowMs: (now += 1_000),
    });
    const rows = flowRows(st, sid);
    const orphans = rows.filter((r) => r.msgid === "");
    assert.ok(orphans.length >= 1, `expected an empty-msgid orphan row, got ${JSON.stringify(rows)}`);
    for (const r of rows) assert.ok(!r.msgid.startsWith("h_"), `h_ id leaked onto the log: ${r.msgid}`);
});

test("#8953 generation hook: an h_ echo of the generated reply is a hard error", () => {
    const st = openStore();
    const sid = "s-gen-hook-reconcile";
    turn(st, sid, [M("u1", TAG(1) + "q")]);
    recordEgressGenerationOrphan({
        store: st,
        sessionId: sid,
        message: orphan(H(9), "the answer"),
        nowMs: (now += 1_000),
    });
    const before = flowRows(st, sid);
    // Echo carrying H(9) as the row's id: broken identity, hard error, no
    // content-match onto the generated orphan, nothing written.
    assert.throws(
        () => turn(st, sid, [M("u1", TAG(1) + "q"), M(H(9), "the answer", "assistant")]),
        /h_ id .* in the echo stream/,
    );
    assert.equal(flowRows(st, sid).length, before.length, "a faulted echo turn writes nothing");
});

test("generation hook: a save() retry does not duplicate the orphan (idempotent)", () => {
    const st = openStore();
    const sid = "s-gen-hook-idempotent";
    turn(st, sid, [M("u1", TAG(1) + "q")]);
    recordEgressGenerationOrphan({ store: st, sessionId: sid, message: orphan(H(9), "the answer"), nowMs: (now += 1_000) });
    const before = flowRows(st, sid);
    recordEgressGenerationOrphan({ store: st, sessionId: sid, message: orphan(H(9), "the answer"), nowMs: (now += 1_000) });
    assert.equal(flowRows(st, sid).length, before.length);
});

test("wiring: reply.save() records the generated reply via getStore() — the hook fires end-to-end", () => {
    const st = openStore();
    const session = createSession("s-wiring-save");
    const sid = session.id;
    session.stats.requests = 1;
    // A request turn first (mirrors production: the flow exists before the reply).
    // IDLESS session (kernel-shaped h_ id, demoted to "" on record): the client
    // never mints a msgid, so the reply lands as a "" row carrying the server
    // rid (#8751 capture-time recording — runs for every mode, host-skip removed).
    turn(st, sid, [M(H(5), "q")]);
    const reply = createHandoffReply(session);
    reply.append("0", "text", "the answer");
    const captureRid = reply.save();
    const rows = flowRows(st, sid);
    // save() RETURNS the capture rid (the rid assigned to the recorded orphan row).
    // #8759: the wire no longer carries a tag — the rid is minted into the flow-table
    // bytes, not stamped onto the wire. A non-null return confirms the capture pass ran.
    assert.ok(captureRid != null && captureRid > 0, `save() must return the capture rid, got ${captureRid}`);
    const orphans = rows.filter((r) => r.msgid === "");
    assert.ok(orphans.length >= 1, `save() should record the generated reply as an egress orphan via getStore(), got ${JSON.stringify(rows)}`);
    assert.equal(captureRid, orphans[orphans.length - 1]!.rid, "save() returns the same rid as the recorded capture row");
    for (const r of rows) assert.ok(!r.msgid.startsWith("h_"), `a generated h_ id must never reach the log: ${r.msgid}`);
});

test("policy (#8751): a host session records a capture-time reply row (msgid=\"\") from save()", () => {
    const st = openStore();
    const session = createSession("s-host-capture");
    const sid = session.id;
    session.stats.requests = 1;
    // Host request turn: the ledger now holds a host msgid (u1).
    turn(st, sid, [M("u1", TAG(1) + "q")]);
    const before = flowRows(st, sid);
    const reply = createHandoffReply(session);
    reply.append("0", "text", "the answer");
    const captureRid = reply.save();
    const rows = flowRows(st, sid);
    // #8751: capture-time recording runs for EVERY mode (the old host-skip is
    // gone — rid, not msgid, is the first-class identity now). The reply lands
    // as a "" row carrying the server-issued rid: the client has not minted a
    // msgid yet, and the rid is the server's number, assigned at capture time.
    // The host's next turn re-sends the reply under its own msgid, which retires
    // this row (D via the suffix-run exemption) — fork/fold tolerate the
    // trailing "" row.
    assert.equal(rows.length, before.length + 1,
        `host session must gain exactly one capture row from save(): ${JSON.stringify(rows.slice(before.length))}`);
    const capture = rows[rows.length - 1]!;
    assert.equal(capture.msgid, "", "the capture row carries an empty msgid (the client echo has not arrived yet)");
    assert.ok(capture.rid! > 0, "the capture row is assigned a server rid at capture time");
    // #8759: save() returns the capture rid (the flow-table row's rid). The wire no
    // longer carries a serve-time stamp; a non-null captureRid is what keeps the
    // record-side fallback from double-recording the reply.
    assert.ok(captureRid != null && captureRid > 0, `save() must return the capture rid, got ${captureRid}`);
    assert.equal(captureRid, capture.rid, "save() returns the same rid as the recorded capture row");
    for (const r of rows) assert.ok(!r.msgid.startsWith("h_"), `h_ id must never reach the log: ${r.msgid}`);
});

test("#8908 migration (review Finding 1): a dir-less res echo (pre-`dir` tag) is absorbed, not re-recorded", () => {
    const st = openStore();
    const sid = "s-dirless-res-echo";
    // Record a server reply as an orphan — it lands as direction "res" with a server rid.
    turn(st, sid, [M("u1", TAG(1) + "q"), orphan(H(5), "the answer")]);
    const before = flowRows(st, sid);
    const resRid = before.find((r) => r.msgid === "")!.rid;
    assert.ok(resRid > 0, `expected a res orphan rid, got ${JSON.stringify(before)}`);
    // Echo the reply back the way a PRE-UPGRADE served copy would: a rid tag with
    // NO `dir` attribute. buildEgressViewRows computes its direction "req"
    // (dir-less, non-orphan), so the #8841 direction guard (res vs req) rejects
    // the bind and — without the migration fix — it re-enters fresh (duplicate).
    turn(st, sid, [M("u1", TAG(1) + "q"), M(H(5), TAGLESS(resRid) + "the answer", "assistant")]);
    const after = flowRows(st, sid);
    assert.equal(after.length, before.length,
        `dir-less res echo must be absorbed, got new rows: ${JSON.stringify(after.slice(before.length))}`);
});

test("#8908 review (duplicate content): absorption is located by rid/client-id, NEVER by content alone — a genuinely new row duplicating an existing row's text is recorded fresh, not silently swallowed", () => {
    const st = openStore();
    const sid = "s-dup-flow-8908";
    const bytesOf = (rid: number): string =>
        (dbOf(st).prepare("SELECT bytes FROM egress_flow WHERE session_id = ? AND rid = ? AND row_type = 'I'").get(sid, rid) as { bytes: string } | undefined)!.bytes;
    // Turn 1: one req row under a kernel flow-placeholder id, rid-tagged — exactly
    // what the plugin-lane record leg sees (entry ids dropped, the kernel mints
    // acp_* placeholders). It lands as rid 1, msgid "" (the placeholder demotes),
    // content "yes".
    turn(st, sid, [M("acp_flow", TAG(1) + "yes")]);
    const before = flowRows(st, sid);
    const firstBytes = bytesOf(1);
    // Turn 2: the SAME prefix row back + a GENUINELY NEW identical-content row
    // ("yes" typed twice). The prefix echo is a REQ row declaring rid 1, so the
    // res-only declaredRid branch leaves it unconsumed; a CONTENT-ONLY reconcile
    // then grabs the new acp_flow_1 "yes" into rid 1 — the fresh row is silently
    // lost (and on the absorb-and-keep variant the recorded row's id/text corrupt).
    // The rid/client-id located reconcile must record the new row fresh (as master
    // does) and leave rid 1 byte-for-byte untouched.
    turn(st, sid, [M("acp_flow", TAG(1) + "yes"), M("acp_flow_1", "yes")]);
    const after = flowRows(st, sid);
    // Exactly one fresh row was recorded for the genuinely new message.
    assert.equal(after.length, before.length + 1,
        `a genuinely new row duplicating existing text must be recorded fresh, got new rows: ${JSON.stringify(after.slice(before.length))}`);
    const fresh = after[after.length - 1]!;
    assert.ok(typeof fresh.rid === "number" && fresh.rid > 1, `the new row must carry a fresh rid (> 1), got ${fresh.rid}`);
    assert.equal(fresh.msgid, "", "the new flow-placeholder row carries an empty msgid (no client identity yet)");
    // The recorded row (rid 1) is untouched: still a single row, byte-for-byte identical
    // (no stolen id, no doubled citation tag, no content-absorbed corruption).
    const firstAfter = after.filter((r) => r.rid === 1 && r.row_type === "I");
    assert.equal(firstAfter.length, 1, `rid 1 must stay a single row, got ${firstAfter.length}`);
    assert.equal(bytesOf(1), firstBytes, "rid 1's bytes must be untouched by a duplicate-content fresh row");
});

test("#8953 reconcile: a client-id echo is NOT absorbed — it goes through the normal diff", () => {
    const st = openStore();
    const sid = "s-client-id-no-absorb";
    turn(st, sid, [M("u1", TAG(1) + "q"), M("a1", "the answer", "assistant")]);
    const before = flowRows(st, sid);
    // The same client ids and content come back untagged. The old client-id
    // branch absorbed the a1 row by id+content; #8953 deletes it — client
    // ids are not server identity, so both rows record through the normal
    // diff as fresh rows instead of being silently swallowed.
    turn(st, sid, [M("u1", "q"), M("a1", "the answer", "assistant")]);
    const after = flowRows(st, sid);
    assert.equal(after.length, before.length + 2,
        `client-id rows must not be absorbed, got new rows: ${JSON.stringify(after.slice(before.length))}`);
});

test("#8953 reconcile: an identity-less placeholder declaring an unknown rid is a hard error", () => {
    const st = openStore();
    const sid = "s-placeholder-unknown-rid";
    turn(st, sid, [M("u1", TAG(1) + "q")]);
    const before = flowRows(st, sid);
    // A placeholder row (msgid demotes to "") declaring rid 99, which no
    // live ledger row backs: broken echo identity. Explicit error carrying
    // the session and rid, never silently skipped, nothing written.
    assert.throws(
        () => turn(st, sid, [M("u1", TAG(1) + "q"), M("acp_flow", TAG(99) + "ghost")]),
        new RegExp(`identity-less placeholder row declares rid 99 .*session ${sid}`),
    );
    assert.equal(flowRows(st, sid).length, before.length, "a faulted echo turn writes nothing");
});
