/**
 * Record-at-generation orphan reconcile — the "服务端响应直接入数据库" design.
 *
 * A server-generated assistant response is recorded the moment it is minted
 * (before the client ever echoes it back) with an EMPTY msgid: the server has
 * no client identity for it yet, and the kernel's self-generated `h_…`
 * content-hash id is forbidden on the op log (#8452). The canonical id lives
 * in `bytes.id` ONLY.
 *
 * When the NEXT turn echoes the row back, the kernel re-mints the same
 * `h_…` id from the content and the client sends it as the row's msgid. The
 * reconcile pass (recordEgressTurn → reconcileEchoedOrphans) blanks that
 * echoed msgid WHEN — and ONLY when — it equals the bytes.id of a recorded
 * empty-msgid orphan, so the structural-key match keeps it the SAME row (no
 * spurious U/I) and the `h_…` id never reaches the log.
 *
 * Narrow by construction: an echoed `h_…` with NO recorded orphan counterpart
 * is left untouched — the #8098-7/-8 hard fault (a degraded/disconnected
 * turn's self-hash with nothing to reconcile against) still fires.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { recordEgressTurn, recordEgressGenerationOrphan, EgressIdentityFaultError, type EgressOpLogStore, type EgressSourceMsg } from "../src/storage/egress-record.ts";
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

test("record-at-generation: the orphan lands with an EMPTY msgid (no #8452 fault)", () => {
    const st = openStore();
    const sid = "s-orphan-record";
    // Generation: the client asked, the model answered. The answer is recorded
    // the instant it is minted — msgid empty, canonical id only in bytes.id.
    turn(st, sid, [M("u1", "q"), orphan(H(5), "the answer")]);
    const rows = flowRows(st, sid);
    const assistant = rows.find((r) => r.row_type === "I" && r.rid > 0 && r.msgid !== "");
    // The orphan row IS present, with msgid="" (blank) — it never carries h_.
    const orphans = rows.filter((r) => r.msgid === "");
    assert.ok(orphans.length >= 1, `expected an empty-msgid orphan row, got ${JSON.stringify(rows)}`);
    // No h_ id anywhere on the log.
    for (const r of rows) assert.ok(!r.msgid.startsWith("h_"), `h_ id leaked onto the log: ${r.msgid}`);
});

test("reconcile: the echoed h_ row matches the recorded orphan — same row, no spurious U/I, no fault", () => {
    const st = openStore();
    const sid = "s-orphan-reconcile";
    // Generation.
    turn(st, sid, [M("u1", "q"), orphan(H(5), "the answer")]);
    const before = flowRows(st, sid);
    // Echo: the client resends the conversation; the kernel re-mints H(5) from
    // the content and it arrives as the row's msgid. Without the reconcile this
    // h_ would reach the log and #8452 would 400 the whole request.
    turn(st, sid, [M("u1", "q"), M(H(5), "the answer", "assistant")]);
    const after = flowRows(st, sid);
    // The echo added NO new flow rows: the orphan reconciled to the echoed row
    // (structural-key match, bytes identical → no op). No spurious U, no D.
    assert.equal(after.length, before.length, `echo must reconcile silently, got new rows: ${JSON.stringify(after.slice(before.length))}`);
    for (const r of after) assert.ok(!r.msgid.startsWith("h_"), `h_ id leaked onto the log: ${r.msgid}`);
});

test("reconcile is NARROW: a proven session's echoed h_ with no recorded orphan still faults (#8098-7 shape)", () => {
    const st = openStore();
    const sid = "s-orphan-narrow";
    // #8514 server-issued identity: a genuinely-idless turn's self-hash is
    // demoted to "" (it never reaches the log). But a session that already
    // recorded a HOST id is proven — a degraded re-send that self-hashes with
    // no recorded orphan counterpart must FAULT, not silently degrade. This is
    // the narrow case the orphan reconcile + identity guard preserve: only
    // recorded orphans are exempted; an unreconciled h_ still faults.
    turn(st, sid, [M("u1", "real question")]);
    const provenRows = flowRows(st, sid).length;
    assert.ok(provenRows > 0, "setup: the host turn must record");
    // The degraded re-send: h_ with no recorded orphan to reconcile against.
    assert.throws(
        () => turn(st, sid, [M("u1", "real question"), M(H(7), "degraded row", "assistant")]),
        (err: unknown) => err instanceof EgressIdentityFaultError && /self-generated content-hash id/.test((err as Error).message),
    );
    // Atomic: the faulting turn recorded NOTHING new.
    assert.equal(flowRows(st, sid).length, provenRows);
});

test("reconcile: orphan bytes stay stable across a second echo (idempotent, still no fault)", () => {
    const st = openStore();
    const sid = "s-orphan-idempotent";
    turn(st, sid, [M("u1", "q"), orphan(H(5), "the answer")]);
    const before = flowRows(st, sid);
    // Two echoes (e.g. a retry) — both reconcile to the same orphan, neither
    // adds a row, neither faults.
    turn(st, sid, [M("u1", "q"), M(H(5), "the answer", "assistant")]);
    turn(st, sid, [M("u1", "q"), M(H(5), "the answer", "assistant")]);
    assert.equal(flowRows(st, sid).length, before.length);
});

// --- recordEgressGenerationOrphan: the generation-side seam (reply.save()) ---

test("generation hook: recordEgressGenerationOrphan lands the reply as an empty-msgid orphan", () => {
    const st = openStore();
    const sid = "s-gen-hook-orphan";
    // First a normal request turn records the user message.
    turn(st, sid, [M("u1", "q")]);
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

test("generation hook: the echoed reply reconciles to the generated orphan (end-to-end, no fault)", () => {
    const st = openStore();
    const sid = "s-gen-hook-reconcile";
    turn(st, sid, [M("u1", "q")]);
    recordEgressGenerationOrphan({
        store: st,
        sessionId: sid,
        message: orphan(H(9), "the answer"),
        nowMs: (now += 1_000),
    });
    const before = flowRows(st, sid);
    // Echo: the client resends the conversation; the kernel re-mints H(9) as the
    // row's msgid. The reconcile blanks it onto the recorded orphan — same row.
    turn(st, sid, [M("u1", "q"), M(H(9), "the answer", "assistant")]);
    const after = flowRows(st, sid);
    assert.equal(after.length, before.length, `echo must reconcile silently, got new rows: ${JSON.stringify(after.slice(before.length))}`);
    for (const r of after) assert.ok(!r.msgid.startsWith("h_"), `h_ id leaked onto the log: ${r.msgid}`);
});

test("generation hook: a save() retry does not duplicate the orphan (idempotent)", () => {
    const st = openStore();
    const sid = "s-gen-hook-idempotent";
    turn(st, sid, [M("u1", "q")]);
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
    turn(st, sid, [M("u1", "q")]);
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
