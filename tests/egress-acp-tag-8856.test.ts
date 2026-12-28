/**
 * #8856 — egress plane acp citation tag: the three fixes and the owner's
 * two assertions.
 *
 * Owner assertion (2026-12-18, issue #8856): (1) every flow-table row's bytes
 * carry an acp tag; (2) that tag's rid EQUALS the flow row's rid. Either
 * failing is a hard error. This file pins the record-time stamper that makes
 * both halves true by construction:
 *
 *  - issue 1 (res rows untagged): the record-at-generation orphan path and
 *    the reply-record path land tagged rows like every other row.
 *  - issue 2 (idless-row exemption starved the stamper): the record-layer
 *    stamper keys on the op's rid — an idless row's empty msgid is irrelevant.
 *  - issue 3 (stamped rid vs recorded rid off-by-one): the tag is minted from
 *    the SAME buildFoldOps that issued the row's rid — a message's
 *    lookahead ledgerSeq can never leak into the tag.
 *
 * The system row (sentinel rid 0, raw text bytes, not addressable — the
 * kernel never mints a citation for it) is exempt, documented in the stamper.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SessionStore, _setStoreForTest, getStore } from "../src/persist.ts";
import { setLogCapture } from "../src/logger.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { recordEgressTurn, recordEgressGenerationOrphan, stampEgressOpCitations, assertEgressCitationInvariant, EgressInvariantFaultError, isEgressRecordingFault, type EgressOpLogStore, type EgressSourceMsg } from "../src/storage/egress-record.ts";
import { planEgressTurn } from "../src/server/egress-turn-planner.ts";
import { LEADING_ACP_TAG_RE } from "../src/storage/egress-view.ts";;
import { EGRESS_SYSTEM_MSGID, type EgressOp } from "../src/storage/egress-state.ts";
import { openSqliteDatabase } from "../src/storage/driver.ts";
import { createSession } from "../src/session.ts";
import { createHandoffReply } from "../src/server/handoff-response.ts";
import { recordEgressReply } from "../src/server/egress-lane-io.ts";
import type { BiliMessage } from "acp-kernel/wire";

process.env.BILI_PERSIST_ZSTD = "0";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-egress-acp-tag-8856-"));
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
    recordEgressTurn(planEgressTurn({
        store: st,
        sessionId: sid,
        prev: st.egressStateView(sid),
        baseSeq: st.egressStateMaxSeq(sid),
        conversation: msgs,
        systemText: opts.systemText ?? "SYS",
        nowMs: (now += 1_000),
        armed: opts.armed ?? false,
    }));
}
/** Flow rows for a session, in op order (with bytes). */
const flowRows = (st: EgressOpLogStore, sid: string) =>
    dbOf(st)
        .prepare("SELECT op_seq, row_type, rid, msgid, bytes FROM egress_flow WHERE session_id = ? ORDER BY op_seq")
        .all(sid) as Array<{ op_seq: number; row_type: string; rid: number; msgid: string; bytes: string }>;
/** Materialized state rows for a session (with bytes). */
const stateRows = (st: EgressOpLogStore, sid: string) =>
    dbOf(st)
        .prepare("SELECT rid, msgid, bytes FROM egress_state WHERE session_id = ? ORDER BY rid")
        .all(sid) as Array<{ rid: number; msgid: string; bytes: string }>;

/** The kernel h_ shape (deriveMessageId): "h_" + 16 hex. */
const H = (n: number) => `h_${n.toString(16).padStart(16, "0")}`;
/** A leading citation tag — \x3c/\x3e escapes per the repo source rule. */
const TAG = (rid: number, tokens = 177) =>
    `\x3cacp dir="req" tokens="${tokens}" type="text"\x3em${String(rid).padStart(5, "0")}\x3c/acp\x3e\n`;
/** The rid a row's bytes DECLARE in their leading acp tag — null when the
 *  first leading tag is absent or carries no parseable ref. */
function declaredRidOf(bytes: string): number | null {
    let rec: { text?: unknown };
    try {
        rec = JSON.parse(bytes);
    } catch {
        return null;
    }
    const text = typeof rec.text === "string" ? rec.text : "";
    const m = LEADING_ACP_TAG_RE.exec(text);
    if (m === null) return null;
    const mm = /^m0*(\d{1,7})$/.exec(m[1].trim().toLowerCase());
    return mm === null ? null : Number(mm[1]);
}
/** OWNER ASSERTION (issue #8856), both halves: the row's bytes carry a
 *  leading acp tag AND the tag's rid equals the row's rid. */
function assertRowTagged(row: { rid: number; msgid: string; bytes: string }, label: string): void {
    assert.notEqual(row.msgid, EGRESS_SYSTEM_MSGID, `${label}: the system row is out of scope`);
    const declared = declaredRidOf(row.bytes);
    assert.ok(declared !== null, `${label}: rid ${row.rid} carries no leading acp tag: ${row.bytes.slice(0, 160)}`);
    assert.equal(declared, row.rid, `${label}: tag declares m${String(declared).padStart(5, "0")} but the row's rid is ${row.rid}`);
}
const iOp = (msgid: string, rid: number, text: string, role = "user", contentType = "text"): Extract<EgressOp, { type: "I" }> => ({
    type: "I",
    msgid,
    rid,
    after: rid - 1,
    tokens: 1,
    typeTag: "text",
    bytes: JSON.stringify({ id: msgid, role, contentType, text }),
});

// --- the owner's two assertions, per row kind ---------------------------------

test("#8856-1: every recorded req row's bytes carry a leading acp tag declaring its own rid (flow + state)", () => {
    const st = openStore();
    const sid = "s-8856-req-rows";
    turn(st, sid, [M("u1", "q"), M("a1", "the answer", "assistant")]);
    const inserted = flowRows(st, sid).filter((r) => r.row_type === "I" && r.rid > 0);
    assert.ok(inserted.length >= 2, `expected >=2 inserted rows, got ${JSON.stringify(inserted)}`);
    for (const r of inserted) assertRowTagged(r, "flow");
    for (const r of stateRows(st, sid).filter((x) => x.rid > 0)) assertRowTagged(r, "state");
});

test("#8856-2: res rows are tagged too — the record-at-generation orphan lands with its rid declared (issue 1)", () => {
    const st = openStore();
    const sid = "s-8856-res-orphan";
    turn(st, sid, [M("u1", "q")]);
    const rid = recordEgressGenerationOrphan({
        store: st,
        sessionId: sid,
        message: orphan(H(9), "the answer"),
        nowMs: (now += 1_000),
    });
    assert.ok(rid !== null && rid > 0, `save-side capture must return a rid, got ${rid}`);
    const flowOrphan = flowRows(st, sid).find((r) => r.row_type === "I" && r.rid === rid);
    assert.ok(flowOrphan !== undefined, "the orphan row must be in the flow");
    assert.equal(flowOrphan!.msgid, "", "the orphan row keeps its empty msgid");
    assertRowTagged(flowOrphan!, "orphan flow");
    const stateOrphan = stateRows(st, sid).find((r) => r.rid === rid);
    assert.ok(stateOrphan !== undefined, "the orphan row must be in the state");
    assertRowTagged(stateOrphan!, "orphan state");
});

test("#8856-3: the tag's rid comes from the RECORD diff, never a message's lookahead ledgerSeq (issue 3)", () => {
    const st = openStore();
    const sid = "s-8856-drift";
    // stampEgressRids' lookahead can mint a ledgerSeq that a later-inserted
    // turn separator pushes out of alignment (the issue's rid-29/30 drift).
    // The recorded tag must declare the row's ACTUAL rid — a wrong ledgerSeq
    // on the message can never leak into the bytes.
    turn(st, sid, [
        { ...M("u1", "q"), ledgerSeq: 99 },
        { ...M("a1", "drifted", "assistant"), ledgerSeq: 98 },
    ]);
    const rows = stateRows(st, sid).filter((r) => r.rid > 0);
    assert.ok(rows.length >= 2);
    for (const r of rows) {
        assertRowTagged(r, "drift");
        assert.notEqual(declaredRidOf(r.bytes), 98);
        assert.notEqual(declaredRidOf(r.bytes), 99);
    }
});

test("#8856-4 → #9121: separator-shaped rows never reach the ledger — the record seam refuses them loudly", () => {
    const st = openStore();
    const sid = "s-8856-sep";
    // #9121 (owner ruling 2026-12-22): turn separators are OUTBOUND-ONLY
    // ordering markers (src/turn-separator.ts). Booking one into the flow
    // re-minted the same positional id (acp_turn_sep_1) under a fresh rid
    // every turn — the rid-inflation / #9029-collision / ts-drift class.
    // This test's OLD premise ("separator rows tag like any row") encoded
    // that bug; the record seam now refuses separator rows before any write
    // (rule 0 — loud fault, nothing booked). The tagging generality it used
    // to pin stays covered by #8856-3/-6 (drift ledgerSeq, empty text).
    assert.throws(
        () => turn(st, sid, [M("u1", "q"), M("acp_turn_sep_1", "───", "user"), M("a1", "a", "assistant")]),
        (err: unknown) => err instanceof EgressInvariantFaultError && /turn separator row acp_turn_sep_1 reached the flow writer/.test(String(err)),
        "the guard names the offending row and the contract it broke",
    );
    assert.deepEqual(flowRows(st, sid), [], "the refused turn wrote NOTHING — not even the system row");
});

test("#8856-5: the system row (sentinel rid 0) is exempt — raw bytes, no tag, no fault", () => {
    const st = openStore();
    const sid = "s-8856-system";
    turn(st, sid, [M("u1", "q")], { systemText: "SYS PROMPT" });
    const sys = stateRows(st, sid).find((r) => r.msgid === EGRESS_SYSTEM_MSGID);
    assert.ok(sys !== undefined, "the system row must exist");
    assert.equal(sys!.bytes, "SYS PROMPT", "the system row keeps its raw bytes — no tag is minted for it");
    assert.equal(sys!.rid, 0);
    // the turn itself succeeded and the addressable rows are tagged
    assertRowTagged(stateRows(st, sid).find((r) => r.rid === 1)!, "after-system");
});

test("#8856-6: an empty-text row is tagged (empty content), the assertion passes", () => {
    const st = openStore();
    const sid = "s-8856-empty";
    turn(st, sid, [M("u1", "")]);
    const row = stateRows(st, sid).find((r) => r.rid === 1);
    assert.ok(row !== undefined);
    assertRowTagged(row!, "empty-text");
});

// --- the assertion itself: violations are hard errors ---------------------------

test("#8856-7: assertEgressCitationInvariant throws on a missing or wrong-rid tag; D and system rows are skipped", () => {
    const untagged = iOp("u1", 1, "hi");
    assert.throws(
        () => assertEgressCitationInvariant("s-8856-assert", [untagged]),
        EgressInvariantFaultError,
        "an untagged row must fault",
    );
    const wrongRid = iOp("u1", 1, TAG(2) + "hi");
    assert.throws(
        () => assertEgressCitationInvariant("s-8856-assert", [wrongRid]),
        EgressInvariantFaultError,
        "a tag declaring a different rid must fault",
    );
    const foreign = iOp("u1", 1, TAG(7) + "hi");
    assert.throws(
        () => assertEgressCitationInvariant("s-8856-assert", [foreign]),
        EgressInvariantFaultError,
        "a foreign (non-matching) leading tag must fault — the first tag is the contract",
    );
    // D ops carry no bytes; the system row is out of scope — neither faults.
    assert.doesNotThrow(() =>
        assertEgressCitationInvariant("s-8856-assert", [
            { type: "D", start: 1, end: 2 },
            { ...iOp(EGRESS_SYSTEM_MSGID, 0, "raw system text"), msgid: EGRESS_SYSTEM_MSGID, rid: 0 },
        ]),
    );
});

test("#8856-8: stampEgressOpCitations faults on bytes that are not a JSON object record", () => {
    const notJson: EgressOp = { ...iOp("u1", 1, "hi"), bytes: "not json" };
    assert.throws(() => stampEgressOpCitations("s-8856-stamp", [notJson]), EgressInvariantFaultError);
    const notObject: EgressOp = { ...iOp("u1", 1, "hi"), bytes: '"a string"' };
    assert.throws(() => stampEgressOpCitations("s-8856-stamp", [notObject]), EgressInvariantFaultError);
});

test("#8856-9: the stamper is idempotent — a second pass leaves the bytes byte-identical", () => {
    const ops: EgressOp[] = [iOp("u1", 1, "hi"), iOp("a1", 2, "yo", "assistant")];
    stampEgressOpCitations("s-8856-idem", ops);
    const snap = ops.map((o) => (o.type === "I" ? o.bytes : ""));
    for (let i = 0; i < snap.length; i++) assertRowTagged({ rid: i + 1, msgid: `m${i}`, bytes: snap[i]! }, "stamped");
    stampEgressOpCitations("s-8856-idem", ops);
    assert.deepEqual(ops.map((o) => (o.type === "I" ? o.bytes : "")), snap, "the second pass must change nothing");
});

test("#8856-10: a foreign leading tag SURVIVES — the canonical tag is prepended and the FIRST tag declares the row's rid", () => {
    const st = openStore();
    const sid = "s-8856-foreign";
    // Model-imitated (or drifted) tag riding the content: the record layer
    // never rewrites content — it prepends its own tag; the first tag is the
    // contract (R5 semantics, same as the retired serve-time stamper).
    turn(st, sid, [M("u1", TAG(3) + "real text")]);
    const row = stateRows(st, sid).find((r) => r.rid === 1);
    assert.ok(row !== undefined);
    assertRowTagged(row!, "foreign");
    const text = JSON.parse(row!.bytes).text as string;
    assert.ok(text.includes("m00003"), `the foreign tag must survive in the content: ${text.slice(0, 200)}`);
});

// --- echo / retry absorbency ----------------------------------------------------

test("#8856-11: echoing a recorded conversation back adds no rows — the tag asymmetry is absorbed (no-U drop)", () => {
    const st = openStore();
    const sid = "s-8856-echo";
    turn(st, sid, [M("r1", "q"), M("r2", "answer", "assistant")]);
    const before = flowRows(st, sid);
    // #8953: the echoed copy carries the server-issued r<rid> identity (what the
    // kernel stamp / the served log hand back on a real resend), so reconcile
    // binds it by rid; the content check strips the acp tag, so the tag asymmetry
    // between the ledger's stamped bytes and the untagged echo is absorbed — no
    // new rows, no content-hash guessing.
    turn(st, sid, [M("r1", "q"), M("r2", "answer", "assistant")]);
    assert.deepEqual(flowRows(st, sid), before, "an echo must record nothing new");
});

test("#8856-12: an orphan save() retry is tag-idempotent — no second row, bytes keep exactly one tag", () => {
    const st = openStore();
    const sid = "s-8856-retry";
    turn(st, sid, [M("u1", "q")]);
    const rid1 = recordEgressGenerationOrphan({ store: st, sessionId: sid, message: orphan(H(9), "the answer"), nowMs: (now += 1_000) });
    assert.ok(rid1 !== null && rid1 > 0);
    const before = flowRows(st, sid);
    const rid2 = recordEgressGenerationOrphan({ store: st, sessionId: sid, message: orphan(H(9), "the answer"), nowMs: (now += 1_000) });
    assert.equal(rid2, null, "a retry must be idempotent (no new op)");
    assert.deepEqual(flowRows(st, sid), before, "a retry must add no flow rows");
    const row = before.find((r) => r.row_type === "I" && r.rid === rid1);
    assert.ok(row !== undefined);
    const text = JSON.parse(row!.bytes).text as string;
    assert.equal(text.split("\x3cacp ").length - 1, 1, `exactly one citation tag, got: ${text.slice(0, 200)}`);
});

// --- end-to-end through reply.save() --------------------------------------------

test("#8856-13: e2e — reply.save() records the generated reply tagged with its capture rid", () => {
    const st = openStore();
    const sid = "s-8856-save";
    const session = createSession(sid);
    session.stats.requests = 1;
    turn(st, sid, [M("r1", "q")]);
    const reply = createHandoffReply(session);
    reply.append("0", "text", "the answer");
    const captureRid = reply.save();
    assert.ok(typeof captureRid === "number" && captureRid > 0, `save() must return the capture rid, got ${captureRid}`);
    const rows = flowRows(st, sid);
    const orphans = rows.filter((r) => r.msgid === "" && r.row_type === "I");
    assert.ok(orphans.length >= 1, `save() should record the generated reply, got ${JSON.stringify(rows.map((r) => r.msgid))}`);
    assert.equal(captureRid, orphans[orphans.length - 1]!.rid, "save() returns the same rid as the recorded capture row");
    assertRowTagged(rows.find((r) => r.row_type === "I" && r.rid === captureRid)!, "save capture");
    for (const r of rows.filter((x) => x.row_type === "I" && x.rid > 0)) assertRowTagged(r, "save flow");
});
// --- the tool-call exemption (arguments are not citable text) -------------------

test("#8856-14: a tool-call row is EXEMPT — its text IS the wire arguments; a tool-result row IS tagged (type \"tool\")", () => {
    const st = openStore();
    const sid = "s-8856-toolcall";
    const args = '{"query":"what is egress?"}';
    turn(st, sid, [
        M("r1", "question with a call"),
        { id: "r2", role: "assistant", contentType: "tool-call", text: args, toolCallId: "call_x1", toolName: "search" } as unknown as EgressSourceMsg,
        M("r3", "RESULT", "tool", "tool-result"),
    ]);
    const rows = flowRows(st, sid).filter((r) => r.row_type === "I" && r.rid > 0);
    const callRow = rows.find((r) => JSON.parse(r.bytes).contentType === "tool-call");
    assert.ok(callRow !== undefined, "the tool-call row landed");
    assert.equal(
        JSON.parse(callRow!.bytes).text,
        args,
        "the tool-call's text stays the RAW wire arguments — every wire parser emits `arguments: m.text`, so tagging it would corrupt the arguments on every serve-from-log rebuild (the kernel's own renderTags policy never tags tool-call cores either)",
    );
    const resultRow = rows.find((r) => JSON.parse(r.bytes).contentType === "tool-result");
    assert.ok(resultRow !== undefined, "the tool-result row landed");
    const rText = JSON.parse(resultRow!.bytes).text as string;
    assert.ok(
        rText.startsWith('\x3cacp dir="req" tokens="2" type="tool"\x3em00003\x3c/acp\x3e\nRESULT'),
        `the tool-result IS tagged with type "tool" and its own rid ("RESULT"=6 chars → tokens 2), got: ${rText.slice(0, 140)}`,
    );
    for (const r of rows) {
        if (JSON.parse(r.bytes).contentType === "tool-call") continue;
        assertRowTagged(r, "tool conversation");
    }
});

// ── owner-assertion PROPAGATION (review P1-1): the fault must reach the wire ──

test("#8856-15: an invariant fault from the reply-record path PROPAGATES (rethrow) and is error-logged — never swallowed as a warn", () => {
    const st = openStore();
    const sid = "s-8856-rethrow";
    turn(st, sid, [M("r1", "question")]);
    // Spy store: every method inherited from the real store, but the append
    // throws the owner's fault — standing in for a stamped-rows assertion trip
    // inside recordEgressTurn (the last line before the wire).
    const spy = Object.create(st) as EgressOpLogStore;
    spy.egressAppendTurn = () => {
        throw new EgressInvariantFaultError("simulated: a flow row's bytes carry no acp tag");
    };
    const lines: Array<[string, string]> = [];
    const log = (level: string, msg: string) => { lines.push([level, msg]); };
    const reply = [{ id: "r2", role: "assistant", contentType: "text", text: "the answer" }] as unknown as BiliMessage[];
    assert.throws(
        () => recordEgressReply(sid, reply, log, spy),
        EgressInvariantFaultError,
        "the fault must reach the caller: recordEgressReply is the reply path's last line, and a swallowed assertion is exactly what the owner forbade (issue #8856: 任何一个不成立直接报错)",
    );
    assert.ok(
        lines.some(([level, msg]) => level === "error" && msg.includes("citation-tag assertion")),
        `an error line names the fault before it flies (observability must not regress): ${JSON.stringify(lines)}`,
    );
    assert.ok(
        !lines.some(([level]) => level === "warn"),
        `no degraded warn on the fault path: ${JSON.stringify(lines)}`,
    );
});

test("#8856-16: a NON-assertion append failure in eg mode is MARKED and RETHROWN — the old best-effort warn+false is now non-eg only (rule 0 — 兜底移除, owner ruling 'eg mode: failure is failure', #9061 batch-3)", () => {
    const st = openStore();
    const sid = "s-8856-degrade";
    turn(st, sid, [M("r1", "question")]);
    const spy = Object.create(st) as EgressOpLogStore;
    spy.egressAppendTurn = () => {
        // a GENERIC (non-assertion, non-CAS) append failure — e.g. disk busy /
        // transient I/O. NOT an EgressInvariantFaultError (the owner's hard
        // assertion, #8856-15) and NOT an EgressConcurrentWriteError (the #8970
        // benign CAS guard, exempted in both modes).
        throw new Error("simulated: transient append failure");
    };
    const lines: Array<[string, string]> = [];
    const log = (level: string, msg: string) => { lines.push([level, msg]); };
    const reply = [{ id: "r2", role: "assistant", contentType: "text", text: "the answer" }] as unknown as BiliMessage[];
    let threw: unknown;
    try {
        recordEgressReply(sid, reply, log, spy);
    } catch (e) {
        threw = e;
    }
    assert.ok(threw !== undefined, "eg mode: a non-assertion append failure must rethrow (failure=failure) — the turn must not 'succeed' with a silently missing reply row; the old best-effort warn+false contract is non-eg only now");
    assert.ok(isEgressRecordingFault(threw), "the rethrown fault is MARKED so every landing site attributes it to egress recording, never to upstream/transport");
    assert.ok(
        !lines.some(([level]) => level === "warn"),
        "no degraded warn on the eg fault path — recordEgressReply throws for the caller (handoff-response.ts) to log the surfacing: " + JSON.stringify(lines),
    );
});

test("#8856-17: capture-path (reply.save()) invariant fault is error-logged and rethrown — never a silent skip (review A P1-1)", () => {
    const st = openStore();
    const sid = "s-8856-capture-fault";
    const session = createSession(sid);
    session.stats.requests = 1;
    // Baseline turn so the flow table is non-empty — the capture path
    // (record-at-generation) only runs when the session already has a ledger,
    // exactly like the #13 happy path.
    turn(st, sid, [M("r1", "q")]);
    // Spy store: same shape as #15 — every method inherited from the real store,
    // but the append throws the owner's fault, standing in for an assertion trip
    // inside the capture recording path. save() reaches the store through
    // getStore().egressOpLogStore(), so patch the SessionStore to hand back the spy.
    const sPatch = getStore() as unknown as { egressOpLogStore?: () => EgressOpLogStore | null };
    const spy = Object.create(st) as EgressOpLogStore;
    spy.egressAppendTurn = () => {
        throw new EgressInvariantFaultError("simulated: a flow row's bytes carry no acp tag");
    };
    sPatch.egressOpLogStore = () => spy;
    // save() logs with loggerLog (not an injected fn), so collect the server log
    // through the logger's test sink.
    const lines: Array<[string, string]> = [];
    setLogCapture((level, msg) => { lines.push([level, msg]); });
    try {
        const reply = createHandoffReply(session);
        reply.append("0", "text", "the answer");
        assert.throws(
            () => reply.save(),
            EgressInvariantFaultError,
            "save() must rethrow the capture-path invariant fault — the owner's assertion is never a silent skip (issue #8856: 任何一个不成立直接报错)",
        );
    } finally {
        delete sPatch.egressOpLogStore;
        setLogCapture(null);
    }
    assert.ok(
        lines.some(([level, msg]) => level === "error" && msg.includes("citation-tag assertion")),
        `an error line names the fault before it flies — the capture path is the mainline (every turn after the first) and its downstream rethrows are all silent (review A P1-1): ${JSON.stringify(lines)}`,
    );
});
