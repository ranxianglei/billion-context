/**
 * #8781 — egressplane: the kernel's transient h_ content-hash root is
 * replaced by the row's server-issued identity `r<rid>` on pure-idless
 * lanes (owner ruling — server-issued identity, follow-up to #8776/#8780).
 *
 * The rewrite lives in stampEgressRids (host side, egress-gated): the diff
 * it already runs is the SAME diff the record runs, so the rid stamped onto
 * the message IS the rid the flow allocates. From then on every downstream
 * identity surface — assignRefs byRaw, the recorded bytes.id, the cold-load
 * overlay seed — keys the row by its rid: the id is assigned once and never
 * re-minted, and content churn can no longer move the identity.
 *
 * Pinned here (both directions, per the gate rule):
 *  1. FRESH idless lane: stamp rewrites h_ -> r<rid>; the recorded bytes
 *     carry the r-root; the msgid column stays the "" sentinel (a rid-root
 *     in the msgid column would read as a host id and arm the #8098 guard);
 *  2. resend: the client re-derives h_ (deterministic), the stamp rewrites
 *     to the SAME r<rid>, the record is op-free (bytes identical);
 *  3. parts: the element carries its HEAD row's rid; `#p<k>` suffixes
 *     survive (partNum column unchanged);
 *  4. HOST ledger: NEVER rewritten — a degraded turn keeps its h_ so
 *     recordEgressTurn's lost-id guard can still fault it (#8098/#8514);
 *  5. LEGACY ledger (rows recorded under h_ before #8781): those elements
 *     keep their h_ (the cold overlay seeds byRaw by the STORED bytes.id —
 *     rewriting only the live side would renumber citations after the
 *     first restart); NEW elements get r<rid>;
 *  6. cold load: the overlay seeds the citation space from the recorded
 *     r-root ids — live and cold are ONE space by construction;
 *  7. churn: an EDIT re-mints the content hash, yet the row keeps its
 *     rid and its r-root id (the identity does not move);
 *  8. reanchor: the create round force-retires and re-enters on FRESH
 *     rids — the rewrite follows them (the F2 contract, idless shape);
 *  9. the client-id namespace stays disjoint: validateMsgIds rejects an
 *     r-root host id (reserved-prefix, the SIBMARK precedent);
 * 10. stampEgressCitations keeps idless rows byte-identical — the r-root
 *     joins the ""/h_ exemptions (tags are #8767②'s business, not rid
 *     identity's).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { recordEgressTurn, buildEgressViewRows, EgressIdentityFaultError, EGRESS_SYSTEM_MSGID, type EgressOpLogStore, type EgressSourceMsg } from "../src/storage/egress-record.ts";
import { rebuildEgressKstateOverlay, egressBlockReplay, type EgressBlockSnapshot } from "../src/storage/egress-block.ts";
import { stampEgressRids, stampEgressCitations } from "../src/server/egress-lane-io.ts";
import { validateMsgIds } from "../src/msgid-pin.ts";
import { openSqliteDatabase } from "../src/storage/driver.ts";
import { diffEgressView, egressReplay, type EgressViewRow } from "../src/storage/egress-state.ts";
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
// 1. FRESH IDLESS LANE — h_ -> r<rid>, recorded bytes carry the r-root
// ---------------------------------------------------------------------------

test("1: fresh idless lane — stamp rewrites h_ to r<rid>; the record stores the r-root under the \"\" identity", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-8781-1";
    const msgs = [M(H(1), "hello"), M(H(2), "the answer", "assistant")];
    const stamped = stamp(st, sid, msgs);
    assert.deepEqual(stamped.map((m) => m.id), ["r1", "r2"], "the transient h_ root becomes the row's server-issued r<rid>");
    assert.deepEqual(stamped.map((m) => m.ledgerSeq), [1, 2], "the stamped rid IS the number the diff allocated");
    const view = turn(st, sid, stamped);
    assert.deepEqual(view.map((r) => [r.msgid, r.rid]), [[EGRESS_SYSTEM_MSGID, 0], ["", 1], ["", 2]], "the msgid column stays the \"\" sentinel — an r-root there would read as a host id");
    const rows = stateRows(st, sid).filter((r) => r.rid > 0);
    assert.deepEqual(rows.map((r) => bytesId(r)), ["r1", "r2"], "the recorded bytes carry the r-root — the live id and the stored id are ONE value");
    assert.ok(!rows.some((r) => /^h_/.test(r.msgid)), "no content-hash id in the msgid column");
});

// ---------------------------------------------------------------------------
// 2. RESEND — the client re-derives h_, the stamp rewrites to the SAME r<rid>,
//    and the record is op-free (bytes identical)
// ---------------------------------------------------------------------------

test("2: resend stability — re-derived h_ rewrites to the same r<rid>; the record writes ZERO ops", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-8781-2";
    const msgs = [M(H(1), "hello"), M(H(2), "the answer", "assistant")];
    turn(st, sid, stamp(st, sid, msgs));
    // the client lost its state and resends the FULL conversation: the codec
    // re-derives the SAME deterministic h_ ids (the content is unchanged).
    const before = flowCount(st, sid);
    const stamped = stamp(st, sid, msgs);
    assert.deepEqual(stamped.map((m) => m.id), ["r1", "r2"], "the rewrite lands on the SAME r<rid> — identity assigned once");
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
    assert.deepEqual(stamped.map((m) => m.id), ["r1", "r1#p1"], "both parts carry the head row's rid; the part suffix is preserved");
    assert.deepEqual(stamped.map((m) => m.ledgerSeq), [1, 2], "each part keeps its own row number");
    const view = turn(st, sid, stamped);
    assert.deepEqual(view.map((r) => [r.msgid, r.rid]), [[EGRESS_SYSTEM_MSGID, 0], ["", 1], ["", 2]], "one element, two \"\" rows");
    const rows = stateRows(st, sid).filter((r) => r.rid > 0);
    assert.deepEqual(rows.map((r) => [bytesId(r), r.part_num]), [["r1", null], ["r1#p1", 1]], "bytes.id carries the part form; part_num flags the #p1 row only");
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
// 5. LEGACY LEDGER — pre-#8781 h_ rows keep their h_; new elements get r<rid>
// ---------------------------------------------------------------------------

test("5: legacy h_ rows keep their h_ (cold-seed alignment); NEW elements get r<rid>", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-8781-5";
    // a session recorded BEFORE #8781: the ledger holds h_ bytes.
    turn(st, sid, [M(H(1), "legacy")]);
    const stamped = stamp(st, sid, [M(H(1), "legacy"), M(H(2), "new tail")]);
    assert.deepEqual(stamped.map((m) => m.id), [H(1), "r2"], "the legacy element keeps its h_ (its cold seed keys byRaw by the STORED h_); the new element takes the r-root");
    assert.deepEqual(stamped.map((m) => m.ledgerSeq), [1, 2], "numbering continues");
    const view = turn(st, sid, stamped);
    assert.deepEqual(view.map((r) => r.rid), [0, 1, 2], "the legacy row keeps rid 1, the new row takes rid 2");
    const rows = stateRows(st, sid);
    assert.equal(bytesId(rows.find((r) => r.rid === 1)!), H(1), "the legacy row's bytes are untouched (no churn)");
    assert.equal(bytesId(rows.find((r) => r.rid === 2)!), "r2", "the new row's bytes carry the r-root");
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
    assert.equal(overlay.messageRefs?.byRaw["r1"], "m00001", "the cold seed keys the recorded r-root at its issued number");
    assert.equal(overlay.messageRefs?.byRaw["r2"], "m00002", "second row, second number");
    assert.equal(overlay.messageRefs?.byRef["m00001"], "r1", "byRef maps the number back to the r-root");
    // and the live side: the stamp of a resend lands on the same r-roots the
    // overlay seeded — assignRefs will hit byRaw and mint NOTHING.
    const stamped = stamp(st, sid, [M(H(1), "hello"), M(H(2), "the answer", "assistant")]);
    assert.deepEqual(stamped.map((m) => m.id), ["r1", "r2"], "live ids == cold-seed keys by construction");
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
    assert.deepEqual(stamped.map((m) => m.id), ["r1"], "the r-root is stable under content churn — the identity does not move");
    assert.deepEqual(stamped.map((m) => m.ledgerSeq), [1], "the row keeps its rid");
    // the record: the 2026-12-16 no-U ruling freezes the accepted row —
    // the edit is dropped, zero U ops.
    const before = flowCount(st, sid);
    turn(st, sid, stamped);
    const u = dbOf(st).prepare("SELECT COUNT(*) AS c FROM egress_flow WHERE session_id = ? AND row_type = 'U'").get(sid) as { c: number };
    assert.equal(u.c, 0, "zero U — the edit is frozen to the ledger bytes");
    assert.equal(bytesId(stateRows(st, sid).find((r) => r.rid === 1)!), "r1", "the ledger bytes keep the r-root");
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
    assert.deepEqual(stamped.map((m) => m.id), ["r2"], "the r-root follows the fresh rid — identity and row number never diverge");
    const view = turn(st, sid, stamped, { reanchor: true });
    assert.deepEqual(view.map((r) => r.rid), [0, 2], "the retired rid 1 stays spent; the row re-enters at rid 2");
    assert.equal(bytesId(view.find((r) => r.rid === 2)!), "r2", "the re-entered row carries the fresh r-root");
});

// ---------------------------------------------------------------------------
// 9. NAMESPACE — a client id can never impersonate the r-root (the demote
//    would read it as a server identity and drop the client's own id)
// ---------------------------------------------------------------------------

test("9: validateMsgIds rejects an r-root client id (reserved-prefix, the SIBMARK precedent)", { timeout: 60_000 }, () => {
    assert.deepEqual(validateMsgIds(["r42"], 1), { ok: false, reason: "reserved-prefix" }, "r42 is the server-issued identity namespace");
    assert.deepEqual(validateMsgIds(["r0"], 1), { ok: true, ids: ["r0"] }, "r0 is NOT the namespace (rids start at 1) — a legal client id");
    assert.deepEqual(validateMsgIds(["rx1"], 1), { ok: true, ids: ["rx1"] }, "an r-root plus suffix is a different shape — a legal client id");
    assert.deepEqual(validateMsgIds(["u1", "r7"], 2), { ok: false, reason: "reserved-prefix" }, "the rejection holds inside a list");
});

// ---------------------------------------------------------------------------
// 10. CITATIONS — idless rows stay byte-identical: the r-root joins the
//     ""/h_ exemptions (tagging is #8767②'s business, not rid identity's)
// ---------------------------------------------------------------------------

test("10: stampEgressCitations exempts r-root rows — idless bytes stay byte-identical", { timeout: 60_000 }, () => {
    const rRow = { id: "r1", role: "assistant", contentType: "text", text: "x", ledgerSeq: 1 } as unknown as BiliMessage;
    const partRow = { id: "r1#p1", role: "assistant", contentType: "text", text: "y", ledgerSeq: 2 } as unknown as BiliMessage;
    const hostRow = { id: "A1", role: "assistant", contentType: "text", text: "z", ledgerSeq: 3 } as unknown as BiliMessage;
    const out = stampEgressCitations([rRow, partRow, hostRow]);
    assert.equal(out[0], rRow, "the r-root row is exempt — byte-identical (golden-pin clients)");
    assert.equal(out[1], partRow, "the part form is exempt too");
    assert.match(out[2]!.text!, /^<acp tokens="\d+" type="text">m00003<\/acp>\nz$/, "a host-id row still gets its citation tag");
});

// ---------------------------------------------------------------------------
// 11. #8780 — buildEgressViewRows reads the SERVER-ISSUED rid off an idless
//     row's r<rid> wire id into the transient `issuedRid`. This is the row's
//     identity DECLARATION (a tag is not required): the rid-first pass claims
//     idless rows by it, so identity stops depending on byte re-matching.
// ---------------------------------------------------------------------------

test("11: buildEgressViewRows reads the issued rid off an r<rid> wire id (#8780)", { timeout: 60_000 }, () => {
    const rows = buildEgressViewRows([
        M("r5", "hello"),
        M("r5#p1", "part", "assistant"),
        M(H(1), "hash-id row"),
        M("client-1", "host row"),
        M("r0", "not a namespace"),
        M("r-1", "negative is not a namespace"),
        M("rx1", "non-numeric is not a namespace"),
    ], undefined);
    assert.equal(rows[0]!.issuedRid, 5, "r<rid> root → issuedRid");
    assert.equal(rows[1]!.issuedRid, undefined,
        "part rows do NOT claim (their wire id carries the HEAD's rid, not their own row number) — they keep structural matching");
    assert.equal(rows[2]!.issuedRid, undefined, "a content hash is not an issued rid");
    assert.equal(rows[3]!.issuedRid, undefined, "a host id is not an issued rid");
    assert.equal(rows[4]!.issuedRid, undefined, "r0 is outside the rid namespace");
    assert.equal(rows[5]!.issuedRid, undefined, "r-1 is outside the rid namespace");
    assert.equal(rows[6]!.issuedRid, undefined, "rx1 is outside the rid namespace");
});

// ---------------------------------------------------------------------------
// 12. #8780 — the rid-first pass claims an idless row by its issued rid even
//     when a byte re-match would bind it to the WRONG row. Two idless text rows
//     swap bytes: rid-first (via issuedRid) keeps each row's rid (U ops); the
//     byte-matching fallback would mis-bind one and re-insert the other (D+I).
// ---------------------------------------------------------------------------

test("12: the rid-first pass claims an idless row by its issued rid (#8780)", { timeout: 60_000 }, () => {
    const rowA: EgressViewRow = { msgid: "", tokens: 1, type: "text", direction: "req", bytes: "X", rid: 1 };
    const rowB: EgressViewRow = { msgid: "", tokens: 1, type: "text", direction: "req", bytes: "Y", rid: 2 };
    const nextA: EgressViewRow = { msgid: "", tokens: 1, type: "text", direction: "req", bytes: "Y", issuedRid: 1 };
    const nextB: EgressViewRow = { msgid: "", tokens: 1, type: "text", direction: "req", bytes: "X", issuedRid: 2 };
    const ops = diffEgressView([rowA, rowB], [nextA, nextB], 2);
    // Both rows keep their rid — the U op is the edit, never a retire+reinsert.
    assert.ok(ops.every((o) => o.type === "U"), `identity held — U ops only, got ${JSON.stringify(ops.map((o) => o.type))}`);
    assert.deepEqual(ops.map((o) => (o as { rid: number }).rid), [1, 2]);
    // And the diff replays to exactly the next view.
    const replayed = egressReplay([rowA, rowB], ops);
    assert.equal(replayed.length, 2);
    assert.equal(replayed[0]!.bytes, "Y");
    assert.equal(replayed[1]!.bytes, "X");
});

// ---------------------------------------------------------------------------
// 13. #8780 review F1 — a create/reanchor whose conversation ECHOES an r-root
//     (what a cold-load overlay feeds the kernel) must re-mint the stale wire
//     id onto the fresh rid; otherwise the wire id diverges from the ledger rid
//     forever and the issuedRid claim misses every later turn.
// ---------------------------------------------------------------------------

test("13: a create/reanchor turn re-mints an echoed r-root onto the fresh rid (#8780 F1)", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-8780-13";
    // Turn 1: a fresh h_ row; the stamp mints r1 and the row records at rid 1.
    turn(st, sid, stamp(st, sid, [M(H(1), "a")]));
    // Turn 2: a create/reanchor whose conversation carries the echoed r-root.
    // The create force-retires rid 1 and re-enters on a fresh rid; the stamp
    // must re-mint the stale r1 onto the fresh number so the wire id never
    // diverges from the ledger rid.
    const stamped = stamp(st, sid, [M("r1", "a")], { reanchor: true });
    assert.deepEqual(stamped.map((m) => m.ledgerSeq), [2], "the create round mints a fresh rid above the frontier");
    assert.deepEqual(stamped.map((m) => m.id), ["r2"], "the echoed r-root is re-minted onto the fresh rid — wire id == ledger rid");
    const view = turn(st, sid, stamped, { reanchor: true });
    assert.deepEqual(view.map((r) => r.rid), [0, 2], "retired rid 1 stays spent; the row re-enters at rid 2");
    assert.equal(bytesId(view.find((r) => r.rid === 2)!), "r2", "the re-entered row carries the fresh r-root");
});

// ---------------------------------------------------------------------------
// 14. #8780 review F2 — the r<rid> reservation must also reject the PART form
//     (r<rid>#p<k>): elementOfCore strips the suffix at record time, so such a
//     host id would demote to msgid "" AND forge an issuedRid claim for a rid
//     the server never minted for it.
// ---------------------------------------------------------------------------

test("14: validateMsgIds rejects the r-root PART form (r<rid>#p<k>) (#8780 F2)", { timeout: 60_000 }, () => {
    assert.deepEqual(validateMsgIds(["r5#p1"], 1), { ok: false, reason: "reserved-prefix" },
        "the part form would demote to msgid \"\" AND forge issuedRid 5");
    assert.deepEqual(validateMsgIds(["r1#p99"], 1), { ok: false, reason: "reserved-prefix" },
        "any #p<k> suffix on an r-root is rejected");
    assert.deepEqual(validateMsgIds(["u1", "r7#p1"], 2), { ok: false, reason: "reserved-prefix" },
        "the rejection holds inside a list");
    assert.deepEqual(validateMsgIds(["client-1#p1"], 1), { ok: true, ids: ["client-1#p1"] },
        "a non-r-root part-suffixed id is a legal client id");
});

test.after(() => {
    for (const s of stores) s.closeQuietly();
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* keep on failure */ }
});