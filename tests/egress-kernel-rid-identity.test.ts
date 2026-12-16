/**
 * #8781 — egressplane: the kernel's transient h_ content-hash root is
 * replaced by the row's server-issued identity `acp_r<rid>` on pure-idless
 * lanes (owner ruling — server-issued identity, follow-up to #8776/#8780).
 *
 * The rewrite lives in stampEgressRids (host side, egress-gated): the diff
 * it already runs is the SAME diff the record runs, so the rid stamped onto
 * the message IS the rid the flow allocates. From then on every downstream
 * identity surface — assignRefs byRaw, the recorded bytes.id, the cold-load
 * overlay seed — keys the row by its rid: the id is assigned once and never
 * re-minted, and content churn can no longer move the identity.
 *
 * The minted shape is `acp_r<rid>` (server-minted precedent: acp_summary_,
 * acp_turn_sep_), NOT bare `r<rid>`: bare r+N is a LEGAL client-id shape
 * (the repo's own envelope e2e mints "r1" — round 1's reservation of it
 * 400'd legal handshakes, CI run 49805688918). The validators reject the
 * exact `acp_r<rid>` server shape at every canonical entry, so bare r-ids
 * stay client ids end to end and the minted shape can never collide with
 * one.
 *
 * Pinned here (both directions, per the gate rule):
 *  1. FRESH idless lane: stamp rewrites h_ -> acp_r<rid>; the recorded bytes
 *     carry the r-root; the msgid column stays the "" sentinel (a rid-root
 *     in the msgid column would read as a host id and arm the #8098 guard);
 *  2. resend: the client re-derives h_ (deterministic), the stamp rewrites
 *     to the SAME acp_r<rid>, the record is op-free (bytes identical);
 *  3. parts: the element carries its HEAD row's rid; `#p<k>` suffixes
 *     survive (partNum column unchanged);
 *  4. HOST ledger: NEVER rewritten — a degraded turn keeps its h_ so
 *     recordEgressTurn's lost-id guard can still fault it (#8098/#8514);
 *  5. LEGACY ledger (rows recorded under h_ before #8781): those elements
 *     keep their h_ (the cold overlay seeds byRaw by the STORED bytes.id —
 *     rewriting only the live side would renumber citations after the
 *     first restart); NEW elements get acp_r<rid>;
 *  6. cold load: the overlay seeds the citation space from the recorded
 *     r-root ids — live and cold are ONE space by construction;
 *  7. churn: an EDIT re-mints the content hash, yet the row keeps its
 *     rid and its r-root id (the identity does not move);
 *  8. reanchor: the create round force-retires and re-enters on FRESH
 *     rids — the rewrite follows them (the F2 contract, idless shape);
 *  9. the client-id namespace stays disjoint: the canonical validators
 *     (validateMsgIds / validateRunIds / validateWireMsgIds, both forms)
 *     reject the `acp_r<rid>` server shape (reserved-prefix, the SIBMARK
 *     precedent — review round 1 Major A: the runs form was the missed
 *     third entry) and KEEP bare r-ids legal (client-id namespace);
 * 10. stampEgressCitations keeps idless rows byte-identical — the r-root
 *     joins the ""/h_ exemptions (tags are #8767②'s business, not rid
 *     identity's); a client-declared bare r-id is NOT exempt (it is a
 *     host id and gets its tag like any host row);
 * 11. a client-declared r-shaped id is NEVER demoted — it stays the row's
 *     msgid identity (the e2e contract: elements2() == ["r1"]).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { recordEgressTurn, EgressIdentityFaultError, EGRESS_SYSTEM_MSGID, type EgressOpLogStore, type EgressSourceMsg } from "../src/storage/egress-record.ts";
import { rebuildEgressKstateOverlay, egressBlockReplay, type EgressBlockSnapshot } from "../src/storage/egress-block.ts";
import { stampEgressRids, stampEgressCitations } from "../src/server/egress-lane-io.ts";
import { validateMsgIds, validateRunIds, validateWireMsgIds, wirePinGroups, renderCoreId, elementOfCore, EGRESS_RID_ROOT_RE } from "../src/msgid-pin.ts";
import { openSqliteDatabase } from "../src/storage/driver.ts";
import type { BiliMessage } from "acp-kernel/wire";

process.env.BILI_PERSIST_ZSTD = "0";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-8781-"));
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

/** The kernel h_ shape (deriveMessageId): "h_" + 16 hex (+ ClusterCounter _N). */
const H = (n: number, suffix?: number) => `h_${n.toString(16).padStart(16, "0")}${suffix === undefined ? "" : `_${suffix}`}`;
/** The server-minted row identity stampEgressRids writes: `acp_r<rid>` (the
 *  `acp_` prefix keeps it disjoint from legal client ids — bare "r1" stays
 *  a client id; CI run 49805688918 proved the bare-r reservation wrong). */
const ridId = (n: number) => `acp_r${n}`;
const M = (id: string, text: string, role: "user" | "assistant" | "tool" = "user", contentType = "text") =>
    ({ id, role, contentType, text }) as EgressSourceMsg;
type StampMsgs = Parameters<typeof stampEgressRids>[2];
const stamp = (st: EgressOpLogStore, sid: string, msgs: EgressSourceMsg[], opts?: { reanchor?: boolean }) =>
    stampEgressRids(st, sid, msgs as unknown as BiliMessage[], undefined, opts) as Array<BiliMessage & { ledgerSeq?: number }>;

let now = 9_000;
function turn(st: EgressOpLogStore, sid: string, msgs: EgressSourceMsg[], opts: { reanchor?: boolean } = {}): EgressViewRowLike[] {
    return recordEgressTurn({
        store: st,
        sessionId: sid,
        prev: st.egressStateView(sid),
        baseSeq: st.egressStateMaxSeq(sid),
        conversation: msgs,
        systemText: "SYS",
        nowMs: (now += 1_000),
        ...(opts.reanchor ? { reanchor: true } : {}),
    }) as EgressViewRowLike[];
}
type EgressViewRowLike = { msgid: string; rid?: number; bytes?: string; role?: string };
const stateRows = (st: EgressOpLogStore, sid: string) =>
    dbOf(st)
        .prepare("SELECT rid, msgid, part_num, bytes FROM egress_state WHERE session_id = ? ORDER BY rid")
        .all(sid) as Array<{ rid: number; msgid: string; part_num: number | null; bytes: string }>;
const flowCount = (st: EgressOpLogStore, sid: string) =>
    (dbOf(st).prepare("SELECT COUNT(*) AS c FROM egress_flow WHERE session_id = ?").get(sid) as { c: number }).c;
const bytesId = (row: { bytes?: string }) => (JSON.parse(row.bytes ?? "{}") as { id?: string }).id;

// ---------------------------------------------------------------------------
// 1. FRESH IDLESS LANE — h_ -> acp_r<rid>, recorded bytes carry the r-root
// ---------------------------------------------------------------------------

test("1: fresh idless lane — stamp rewrites h_ to acp_r<rid>; the record stores the r-root under the \"\" identity", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-8781-1";
    const msgs = [M(H(1), "hello"), M(H(2), "the answer", "assistant")];
    const stamped = stamp(st, sid, msgs);
    assert.deepEqual(stamped.map((m) => m.id), [ridId(1), ridId(2)], "the transient h_ root becomes the row's server-issued acp_r<rid>");
    assert.deepEqual(stamped.map((m) => m.ledgerSeq), [1, 2], "the stamped rid IS the number the diff allocated");
    const view = turn(st, sid, stamped);
    assert.deepEqual(view.map((r) => [r.msgid, r.rid]), [[EGRESS_SYSTEM_MSGID, 0], ["", 1], ["", 2]], "the msgid column stays the \"\" sentinel — an r-root there would read as a host id");
    const rows = stateRows(st, sid).filter((r) => r.rid > 0);
    assert.deepEqual(rows.map((r) => bytesId(r)), [ridId(1), ridId(2)], "the recorded bytes carry the r-root — the live id and the stored id are ONE value");
    assert.ok(!rows.some((r) => /^h_/.test(r.msgid)), "no content-hash id in the msgid column");
});

// ---------------------------------------------------------------------------
// 2. RESEND — the client re-derives h_, the stamp rewrites to the SAME
//    acp_r<rid>, and the record is op-free (bytes identical)
// ---------------------------------------------------------------------------

test("2: resend stability — re-derived h_ rewrites to the same acp_r<rid>; the record writes ZERO ops", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-8781-2";
    const msgs = [M(H(1), "hello"), M(H(2), "the answer", "assistant")];
    turn(st, sid, stamp(st, sid, msgs));
    // the client lost its state and resends the FULL conversation: the codec
    // re-derives the SAME deterministic h_ ids (the content is unchanged).
    const before = flowCount(st, sid);
    const stamped = stamp(st, sid, msgs);
    assert.deepEqual(stamped.map((m) => m.id), [ridId(1), ridId(2)], "the rewrite lands on the SAME acp_r<rid> — identity assigned once");
    assert.deepEqual(stamped.map((m) => m.ledgerSeq), [1, 2], "rids preserved across the resend");
    const view = turn(st, sid, stamped);
    assert.equal(flowCount(st, sid), before, "zero ops — the recorded bytes are identical (the r-root never churns)");
    assert.deepEqual(view.map((r) => r.rid), [0, 1, 2], "rids preserved");
});

// ---------------------------------------------------------------------------
// 3. PARTS — the element carries its HEAD row's rid; #p<k> suffixes survive
// ---------------------------------------------------------------------------

test("3: multi-part element — parts share the head row's rid, #p<k> suffixes and part_num survive", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-8781-3";
    // the incident shape (egress-rid-restart-e2e): reasoning head + text part
    // under one element id — wire ids "h_x" and "h_x#p1".
    const msgs = [M(H(5), "reasoning…", "assistant"), M(`${H(5)}#p1`, "the answer", "assistant")];
    const stamped = stamp(st, sid, msgs);
    assert.deepEqual(stamped.map((m) => m.id), [ridId(1), `${ridId(1)}#p1`], "both parts carry the head row's rid; the part suffix is preserved");
    assert.deepEqual(stamped.map((m) => m.ledgerSeq), [1, 2], "each part keeps its own row number");
    const view = turn(st, sid, stamped);
    assert.deepEqual(view.map((r) => [r.msgid, r.rid]), [[EGRESS_SYSTEM_MSGID, 0], ["", 1], ["", 2]], "one element, two \"\" rows");
    const rows = stateRows(st, sid).filter((r) => r.rid > 0);
    assert.deepEqual(rows.map((r) => [bytesId(r), r.part_num]), [[ridId(1), null], [`${ridId(1)}#p1`, 1]], "bytes.id carries the part form; part_num flags the #p1 row only");
});

// ---------------------------------------------------------------------------
// 4. HOST LEDGER — never rewritten; the lost-id guard keeps its teeth
// ---------------------------------------------------------------------------

test("4: host ledger — a degraded h_ turn is NOT rewritten (the #8098/#8514 fault still fires)", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-8781-4";
    turn(st, sid, [M("host-u1", "what is 2+2?")]);
    // a degraded turn on a host ledger: the client lost its ids, the codec
    // minted h_. The stamp must leave the id ALONE so recordEgressTurn's
    // pre-check can see it and fault (rewriting it here would blind the
    // guard — the ledger would re-base under hash ids, #8098).
    const stamped = stamp(st, sid, [M(H(1), "degraded")]);
    assert.deepEqual(stamped.map((m) => m.id), [H(1)], "the h_ id survives the stamp on a host ledger");
    assert.deepEqual(stamped.map((m) => m.ledgerSeq), [2], "the rid stamp still happens (numbering is unaffected by the gate)");
    assert.throws(
        () => turn(st, sid, [M(H(1), "degraded")]),
        EgressIdentityFaultError,
        "the lost-id guard faults the degraded turn — the rewrite did not blind it",
    );
});

// ---------------------------------------------------------------------------
// 5. LEGACY LEDGER — pre-#8781 h_ rows keep their h_; new elements get
//    acp_r<rid>
// ---------------------------------------------------------------------------

test("5: legacy h_ rows keep their h_ (cold-seed alignment); NEW elements get acp_r<rid>", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-8781-5";
    // a session recorded BEFORE #8781: the ledger holds h_ bytes.
    turn(st, sid, [M(H(1), "legacy")]);
    const stamped = stamp(st, sid, [M(H(1), "legacy"), M(H(2), "new tail")]);
    assert.deepEqual(stamped.map((m) => m.id), [H(1), ridId(2)], "the legacy element keeps its h_ (its cold seed keys byRaw by the STORED h_); the new element takes the r-root");
    assert.deepEqual(stamped.map((m) => m.ledgerSeq), [1, 2], "numbering continues");
    const view = turn(st, sid, stamped);
    assert.deepEqual(view.map((r) => r.rid), [0, 1, 2], "the legacy row keeps rid 1, the new row takes rid 2");
    const rows = stateRows(st, sid);
    assert.equal(bytesId(rows.find((r) => r.rid === 1)!), H(1), "the legacy row's bytes are untouched (no churn)");
    assert.equal(bytesId(rows.find((r) => r.rid === 2)!), ridId(2), "the new row's bytes carry the r-root");
});

// ---------------------------------------------------------------------------
// 6. COLD LOAD — the overlay seeds the citation space from the recorded
//    r-root ids: live and cold are ONE space by construction
// ---------------------------------------------------------------------------

test("6: cold-load overlay keys byRaw by the recorded r-root — no renumber after a restart", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-8781-6";
    turn(st, sid, stamp(st, sid, [M(H(1), "hello"), M(H(2), "the answer", "assistant")]));
    // the production cold-load path (same derivation as
    // server-issued-identity test 6 / egress-rid-restart-e2e coldKernel).
    const db = dbOf(st);
    const blk = db.prepare("SELECT COALESCE(MAX(op_seq), 0) AS mx FROM egress_block_flow WHERE session_id = ?").get(sid) as { mx: number };
    const replay = Number(blk.mx) > 0
        ? egressBlockReplay(db, sid, Number(blk.mx))
        : { blocks: new Map<string, EgressBlockSnapshot>(), kstate: null };
    const overlay = rebuildEgressKstateOverlay(replay, st.egressStateView(sid)) as {
        messageRefs?: { byRaw: Record<string, string>; byRef: Record<string, string> };
    };
    assert.equal(overlay.messageRefs?.byRaw[ridId(1)], "m00001", "the cold seed keys the recorded r-root at its issued number");
    assert.equal(overlay.messageRefs?.byRaw[ridId(2)], "m00002", "second row, second number");
    assert.equal(overlay.messageRefs?.byRef["m00001"], ridId(1), "byRef maps the number back to the r-root");
    // and the live side: the stamp of a resend lands on the same r-roots the
    // overlay seeded — assignRefs will hit byRaw and mint NOTHING.
    const stamped = stamp(st, sid, [M(H(1), "hello"), M(H(2), "the answer", "assistant")]);
    assert.deepEqual(stamped.map((m) => m.id), [ridId(1), ridId(2)], "live ids == cold-seed keys by construction");
});

// ---------------------------------------------------------------------------
// 7. CHURN — an edit re-mints the content hash, yet the rid and the r-root
//    do not move (the identity is the ledger number, not the fingerprint)
// ---------------------------------------------------------------------------

test("7: churn resistance — an edited message keeps its rid and its r-root id", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-8781-7";
    turn(st, sid, stamp(st, sid, [M(H(1), "the first draft")]));
    // the client edits the message: the codec re-mints a DIFFERENT h_ (the
    // content hash moved). Pre-#8781 that new h_ missed byRaw and the
    // citation re-numbered; now the structural match pins the rid and the
    // rewrite lands the SAME r-root.
    const stamped = stamp(st, sid, [M(H(9), "the first draft, corrected")]);
    assert.deepEqual(stamped.map((m) => m.id), [ridId(1)], "the r-root is stable under content churn — the identity does not move");
    assert.deepEqual(stamped.map((m) => m.ledgerSeq), [1], "the row keeps its rid");
    // the record: the 2026-12-16 no-U ruling freezes the accepted row —
    // the edit is dropped, zero U ops.
    const before = flowCount(st, sid);
    turn(st, sid, stamped);
    const u = dbOf(st).prepare("SELECT COUNT(*) AS c FROM egress_flow WHERE session_id = ? AND row_type = 'U'").get(sid) as { c: number };
    assert.equal(u.c, 0, "zero U — the edit is frozen to the ledger bytes");
    assert.equal(bytesId(stateRows(st, sid).find((r) => r.rid === 1)!), ridId(1), "the ledger bytes keep the r-root");
    assert.equal(flowCount(st, sid), before, "the frozen record wrote ZERO ops");
});

// ---------------------------------------------------------------------------
// 8. REANCHOR — the create round force-retires and re-enters on FRESH rids;
//    the rewrite follows them (the F2 contract, idless shape)
// ---------------------------------------------------------------------------

test("8: reanchor — the rewrite follows the fresh rids the create round mints", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-8781-8";
    turn(st, sid, stamp(st, sid, [M(H(1), "a")]));
    // the create re-prepare: reanchor retires every row and re-enters the
    // conversation on fresh rids — the stamp must carry the FRESH ones (the
    // F2 break: a stale rid makes every later echo anchor on a retired row).
    const stamped = stamp(st, sid, [M(H(1), "a")], { reanchor: true });
    assert.deepEqual(stamped.map((m) => m.ledgerSeq), [2], "the create round mints a fresh rid above the frontier");
    assert.deepEqual(stamped.map((m) => m.id), [ridId(2)], "the r-root follows the fresh rid — identity and row number never diverge");
    const view = turn(st, sid, stamped, { reanchor: true });
    assert.deepEqual(view.map((r) => r.rid), [0, 2], "the retired rid 1 stays spent; the row re-enters at rid 2");
    assert.equal(bytesId(view.find((r) => r.rid === 2)!), ridId(2), "the re-entered row carries the fresh r-root");
});

// ---------------------------------------------------------------------------
// 9. NAMESPACE — a client id can never impersonate the server-issued r-root
//    shape (the demote would read it as a server identity and drop the
//    client's own id). Bare r-ids are LEGAL client ids (the envelope e2e
//    mints "r1") — the reservation targets exactly the `acp_r<rid>` shape.
// ---------------------------------------------------------------------------

test("9: the acp_r namespace is reserved at every client-id entry; bare r-ids stay legal", { timeout: 60_000 }, () => {
    assert.deepEqual(validateMsgIds([ridId(42)], 1), { ok: false, reason: "reserved-prefix" }, "acp_r42 is the server-issued identity namespace");
    // bare r-ids are legal client ids — round 1 rejected them and 400'd
    // legal envelope handshakes (CI run 49805688918).
    assert.deepEqual(validateMsgIds(["r42", "r1"], 2), { ok: true, ids: ["r42", "r1"] }, "bare r-ids stay legal client ids");
    assert.deepEqual(validateMsgIds(["acp_r0"], 1), { ok: true, ids: ["acp_r0"] }, "acp_r0 is NOT the namespace (rids start at 1) — a legal client id");
    assert.deepEqual(validateMsgIds(["acp_r01"], 1), { ok: true, ids: ["acp_r01"] }, "acp_r01 is NOT the namespace (no leading zeros) — a legal client id");
    assert.deepEqual(validateMsgIds(["rx1"], 1), { ok: true, ids: ["rx1"] }, "acp_r plus a suffix is a different shape — a legal client id");
    assert.deepEqual(validateMsgIds(["u1", ridId(7)], 2), { ok: false, reason: "reserved-prefix" }, "the rejection holds inside a list");
    // review round 1 (Major A): the runs form is a third client entry point
    // (responses-lane envelope e.id / stage0 wire-form runs) — same rejection.
    assert.deepEqual(validateRunIds([ridId(42)], true), { ok: false, reason: "reserved-prefix" }, "validateRunIds rejects the server shape");
    assert.deepEqual(validateRunIds(["r42", "r1"], true).ok, true, "validateRunIds keeps bare r-ids legal");
    const g = wirePinGroups([
        { id: "d0", role: "user", contentType: "text", text: "a", wireIndex: 0 },
        { id: "d1", role: "assistant", contentType: "text", text: "b", wireIndex: 1 },
    ] as BiliMessage[]);
    assert.ok(g);
    assert.deepEqual(validateWireMsgIds([ridId(42), "u2"], g!, true, { runs: true }), { ok: false, reason: "reserved-prefix" }, "wire-form runs rejects the server shape");
    assert.deepEqual(validateWireMsgIds([ridId(42), "u2"], g!, true), { ok: false, reason: "reserved-prefix" }, "wire-form per-core rejects the server shape");
    // "acp_r42#p1" host id: SIBMARK-encoded on the wire, decodes back to the
    // FULL string — never the bare server shape (encoding-disjoint from the
    // server's plain-part form "acp_r<rid>#p<k>").
    const encoded = renderCoreId("acp_r42#p1", 0);
    assert.equal(elementOfCore(encoded).element, "acp_r42#p1");
    assert.ok(!EGRESS_RID_ROOT_RE.test(elementOfCore(encoded).element));
});

// ---------------------------------------------------------------------------
// 10. CITATIONS — idless rows stay byte-identical: the server-minted acp_r
//     root joins the ""/h_ exemptions (tagging is #8767②'s business, not rid
//     identity's). A bare r-id is a LEGAL client id — it is NOT exempt.
// ---------------------------------------------------------------------------

test("10: stampEgressCitations exempts the server-minted acp_r root; a bare r-id is a client id and gets its tag", { timeout: 60_000 }, () => {
    const rRow = { id: ridId(1), role: "assistant", contentType: "text", text: "x", ledgerSeq: 1 } as unknown as BiliMessage;
    const partRow = { id: `${ridId(1)}#p1`, role: "assistant", contentType: "text", text: "y", ledgerSeq: 2 } as unknown as BiliMessage;
    const clientRRow = { id: "r1", role: "assistant", contentType: "text", text: "w", ledgerSeq: 3 } as unknown as BiliMessage;
    const hostRow = { id: "A1", role: "assistant", contentType: "text", text: "z", ledgerSeq: 4 } as unknown as BiliMessage;
    const out = stampEgressCitations([rRow, partRow, clientRRow, hostRow]);
    assert.equal(out[0], rRow, "the server-minted acp_r root is exempt — byte-identical (golden-pin clients)");
    assert.equal(out[1], partRow, "the part form is exempt too");
    assert.notEqual(out[2], clientRRow, "a bare r-id is a LEGAL client id — not exempt");
    assert.match(out[2]!.text!, /^<acp tokens="\d+" type="text">m00003<\/acp>\nw$/, "the client's own r-shaped row gets its citation tag");
    assert.match(out[3]!.text!, /^<acp tokens="\d+" type="text">m00004<\/acp>\nz$/, "a host-id row still gets its citation tag");
});

// ---------------------------------------------------------------------------
// 11. A client-declared r-shaped id is a HOST id — the demote net and the
//     rewrite gate both key on the server-minted acp_r shape, so it lands
//     verbatim (envelope-e2e mints "r1"; CI run 49805688918 proved the bare-r
//     reservation wrong)
// ---------------------------------------------------------------------------

test("11: a client-declared r-shaped id lands verbatim — no demote, no rewrite", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-8781-11";
    turn(st, sid, [M("r1", "hello"), M("r2", "the answer", "assistant")]);
    const rows = stateRows(st, sid).filter((r) => r.rid > 0);
    assert.deepEqual(rows.map((r) => r.msgid), ["r1", "r2"], "the client's r-shaped ids land in the msgid column verbatim — the demote net is the server-minted acp_r shape only");
    assert.deepEqual(rows.map((r) => bytesId(r)), ["r1", "r2"], "the recorded bytes keep the client ids");
    const stamped = stamp(st, sid, [M("r1", "hello"), M("r2", "the answer", "assistant")]);
    assert.deepEqual(stamped.map((m) => m.id), ["r1", "r2"], "a ledger that already carries host ids is never rewritten (the everProven gate)");
});

test.after(() => {
    for (const s of stores) s.closeQuietly();
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* keep on failure */ }
});