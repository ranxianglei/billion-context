/**
 * #8953 identity-only reconcile — the echo stream locates rows BY RID, never by
 * content guessing.
 *
 * A server-generated assistant response is recorded the moment it is minted
 * (recordEgressGenerationOrphan — the reply.save() seam); the row lands with an
 * EMPTY msgid and its bytes.id canonicalized to the server-issued `r<rid>`.
 * When the NEXT turn echoes that row back, the echo carries the rid (tag or
 * `r<rid>` bytes id) and reconcileEchoedOrphans binds it to the ledger row by
 * RID — content is a CONFIRMATION, never the locating key.
 *
 * The three content-guessing fallbacks are RETIRED (owner ruling 2026-12-19,
 * #8953): the h_ fingerprint "orphan pool", the h_ full-table content match,
 * and the client-id absorption branch. An h_ id in the echo stream means the
 * identity chain broke (ingress stamps r<rid>, never h_) → hard fault. An
 * identity-less row is NOT guessed back onto anything either — but #8949
 * retired the acp_flow placeholder that used to occupy this slot, and with it
 * the point-3 hard fault: a row with no identity at all is a BIRTH, recorded
 * fresh above the frontier (it is still never content-absorbed — absorption
 * stays rid-only).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { recordEgressTurn, recordEgressTurnDelta, recordEgressGenerationOrphan, egressEchoContentEq, type EgressOpLogStore, type EgressSourceMsg } from "../src/storage/egress-record.ts";
import { EgressIdentityFaultError } from "../src/storage/egress-state.ts";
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

const isIdentityFault = (re: RegExp) => (err: unknown) =>
    err instanceof EgressIdentityFaultError && re.test((err as Error).message);

// --- #8953 point 1: h_ ids in the echo stream are a hard fault ---

test("#8953 point 1: an h_ id in the echo stream hard-faults — the orphan pool and the fingerprint fallback are gone", () => {
    const st = openStore();
    const sid = "s-h-fault";
    turn(st, sid, [M("u1", TAG(1) + "q")]);
    // Land a recorded orphan through the production seam first — even WITH a
    // recorded counterpart, the retired pool would have guessed the echo back;
    // #8953 faults it instead.
    recordEgressGenerationOrphan({
        store: st,
        sessionId: sid,
        message: orphan(H(5), "the answer"),
        nowMs: (now += 1_000),
    });
    const before = flowRows(st, sid);
    // The echo arrives with the kernel h_ re-mint from content: identity chain
    // broken (ingress stamps r<rid>, never h_) → throw, twice in a row
    // (deterministic fault), and NOTHING is recorded either time — no
    // "looks successful" ledger.
    assert.throws(
        () => turn(st, sid, [M("u1", TAG(1) + "q"), M(H(5), "the answer", "assistant")]),
        isIdentityFault(/content-hash id/),
    );
    assert.throws(
        () => turn(st, sid, [M("u1", TAG(1) + "q"), M(H(5), "the answer", "assistant")]),
        isIdentityFault(/content-hash id/),
    );
    assert.equal(flowRows(st, sid).length, before.length, "a faulted echo must write nothing to the ledger");
});

test("#8949 (amends #8953 point 3): an identity-less row is a BIRTH, not a fault — recorded fresh above the frontier", () => {
    const st = openStore();
    const sid = "s-no-identity";
    turn(st, sid, [M("u1", TAG(1) + "q")]);
    const before = flowRows(st, sid);
    // #8949 retired the acp_flow placeholder together with the point-3 hard
    // fault it caught: the codec mints "" on the plane (no identity yet), and
    // an identity-less row (no rid tag, no bytes id, msgid demoted to "") is a
    // BIRTH — it flows to the diff as an ordinary new entry, numbered fresh
    // above the frontier. It is still NEVER content-absorbed (absorption stays
    // rid-only), and the h_ fault (point 1) stands.
    assert.doesNotThrow(() => turn(st, sid, [M("u1", TAG(1) + "q"), M("", "the answer", "assistant")]));
    const after = flowRows(st, sid);
    assert.equal(after.length, before.length + 1, "the identity-less birth row lands as a fresh row");
    const fresh = after[after.length - 1];
    assert.equal(fresh.msgid, "", "the birth row carries no msgid");
    assert.ok(fresh.rid > 0, "the birth row is numbered fresh");
    // The rid-tagged u1 row is untouched (bound by its rid, content identical):
    // its original I row is the last flow entry for rid 1 — no rewrite.
    const u1 = after.find((r) => r.rid === 1);
    assert.ok(u1, "the rid-tagged row keeps its rid");
    assert.equal(u1.row_type, "I", "the rid-tagged row is not rewritten");
});

// --- the retained main path: r<rid> exact binding, content as confirmation ---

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

test("generation hook: the echoed reply carrying its r<rid> reconciles to the generated orphan — same row, no fault", () => {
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
    const orphanRid = before.find((r) => r.msgid === "")!.rid;
    assert.ok(orphanRid > 0, `expected the orphan to carry a server rid, got ${JSON.stringify(before)}`);
    // Echo: the client resends the conversation; the recorded row's identity is
    // the server-issued r<rid> (canonicalized at record time), so the echo comes
    // back carrying it and reconcile binds BY RID — content confirms, never
    // locates. Same row, no spurious U/I, no fault.
    turn(st, sid, [M("u1", TAG(1) + "q"), M(`r${orphanRid}`, "the answer", "assistant")]);
    const after = flowRows(st, sid);
    assert.equal(after.length, before.length, `echo must reconcile silently, got new rows: ${JSON.stringify(after.slice(before.length))}`);
    for (const r of after) assert.ok(!r.msgid.startsWith("h_"), `h_ id leaked onto the log: ${r.msgid}`);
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
    // IDLESS session (the codec mints "" on the egress plane since #8949 — no
    // identity until ingress stamps it): the client never mints a msgid, so the
    // reply lands as a "" row carrying the server rid (#8751 capture-time
    // recording — runs for every mode, host-skip removed).
    turn(st, sid, [M("", "q")]);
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

// --- retained regression guarantees ---

test("#8908 migration (review Finding 1): a dir-less res echo (pre-`dir` tag) is absorbed, not re-recorded", () => {
    const st = openStore();
    const sid = "s-dirless-res-echo";
    // Record a server reply as an orphan — it lands as direction "res" with a server rid.
    turn(st, sid, [M("u1", TAG(1) + "q")]);
    recordEgressGenerationOrphan({
        store: st,
        sessionId: sid,
        message: orphan(H(5), "the answer"),
        nowMs: (now += 1_000),
    });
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

test("#8908 review (duplicate content): absorption is located by rid, NEVER by content alone — a genuinely new row duplicating an existing row's text is recorded fresh, not silently swallowed", () => {
    const st = openStore();
    const sid = "s-dup-flow-8908";
    const bytesOf = (rid: number): string =>
        (dbOf(st).prepare("SELECT bytes FROM egress_flow WHERE session_id = ? AND rid = ? AND row_type = 'I'").get(sid, rid) as { bytes: string } | undefined)!.bytes;
    // Turn 1: one req row under the no-identity marker, rid-tagged — exactly
    // what the plugin-lane record leg sees (entry ids dropped, the codec mints
    // "" on the plane since #8949). It lands as rid 1, msgid "", content "yes".
    turn(st, sid, [M("", TAG(1) + "yes")]);
    const before = flowRows(st, sid);
    const firstBytes = bytesOf(1);
    // Turn 2: the SAME prefix row back + a GENUINELY NEW identical-content row
    // ("yes" typed twice). The prefix echo is a REQ row declaring rid 1, so the
    // res-only declaredRid branch leaves it unconsumed; a CONTENT-ONLY reconcile
    // then grabs the new "" row's "yes" into rid 1 — the fresh row is silently
    // lost (and on the absorb-and-keep variant the recorded row's id/text corrupt).
    // The rid-located reconcile must record the new row fresh (as master
    // does) and leave rid 1 byte-for-byte untouched.
    turn(st, sid, [M("", TAG(1) + "yes"), M("", "yes")]);
    const after = flowRows(st, sid);
    // Exactly one fresh row was recorded for the genuinely new message.
    assert.equal(after.length, before.length + 1,
        `a genuinely new row duplicating existing text must be recorded fresh, got new rows: ${JSON.stringify(after.slice(before.length))}`);
    const fresh = after[after.length - 1]!;
    assert.ok(typeof fresh.rid === "number" && fresh.rid > 1, `the new row must carry a fresh rid (> 1), got ${fresh.rid}`);
    assert.equal(fresh.msgid, "", "the new identity-less row carries an empty msgid (no client identity yet)");
    // The recorded row (rid 1) is untouched: still a single row, byte-for-byte identical
    // (no stolen id, no doubled citation tag, no content-absorbed corruption).
    const firstAfter = after.filter((r) => r.rid === 1 && r.row_type === "I");
    assert.equal(firstAfter.length, 1, `rid 1 must stay a single row, got ${firstAfter.length}`);
    assert.equal(bytesOf(1), firstBytes, "rid 1's bytes must be untouched by a duplicate-content fresh row");
});

test("#9044 Fix A pin: egressEchoContentEq absorbs an echo that differs ONLY in kernel-volatile sidecar fields (ts/wireIndex/ledgerSeq)", () => {
    // The ledger row (recorded at generation) and the client's echo of it carry
    // the same content, but the kernel re-stamps the volatile citation sidecars
    // on the echoed line (ts minted at first sight, wireIndex / ledgerSeq
    // re-rendered per request — acp-kernel deriveMessageId). None of them is
    // message content: the echo must still be absorbed onto the ledger row by
    // rid (#8908), not booked as a fresh row. This is the direct pin the e2e
    // cannot make — its stub never re-stamps, so the volatile divergence never
    // occurs there (review Finding: reverting the strip left the e2e green).
    const ledgerBytes = JSON.stringify({ id: "r3", role: "assistant", contentType: "text", text: "the answer", ts: 1_000, wireIndex: 5, ledgerSeq: 7 });
    const echoBytes = JSON.stringify({ id: "r3", role: "assistant", contentType: "text", text: "the answer", ts: 9_000, wireIndex: 12, ledgerSeq: 19 });
    assert.ok(egressEchoContentEq(ledgerBytes, echoBytes),
        "an echo differing only in ts/wireIndex/ledgerSeq must be content-equal (absorbed), not re-booked");
    // The strip must NOT swallow a genuine content change: same volatile
    // re-stamping, different text -> not equal.
    const diffTextBytes = JSON.stringify({ id: "r3", role: "assistant", contentType: "text", text: "a different answer", ts: 9_000, wireIndex: 12, ledgerSeq: 19 });
    assert.ok(!egressEchoContentEq(ledgerBytes, diffTextBytes),
        "a genuinely different text must not be absorbed as the same row");
});

// --- #9474 raw-wire sidecar symmetry: an anchor-less full resend echoes a
// booked res row with the protocol's verbatim item attached (rawResponsesItem /
// rawGoogleParts). Generation-time booking never carries one, so the echo must
// not fault on the sidecar alone — the sidecar IS the already-modelled content
// in protocol shape, not a content drift. ---

test("#9474 pin: egressEchoContentEq ignores raw-wire sidecars (generation-time booking never carries one)", () => {
    // The booked row (recorded at generation) has no sidecar; the client's echo
    // of it comes back through the wire parser, which attaches the verbatim
    // protocol item (rawResponsesItem on the responses lane, rawGoogleParts on
    // the google lane). The leading citation tag is stripped by the comparison
    // already (so the res/req dir attribute the kernel re-mints is invisible
    // here — the sidecar was the ONLY byte-level asymmetry that faulted the
    // echo, issue #9474); a genuine content change must still not be absorbed.
    const tag = (dir: string) => `\x3cacp dir="${dir}" tokens="66" type="text"\x3em00002\x3c/acp\x3e\n`;
    const ledgerBytes = JSON.stringify({ id: "r2", role: "assistant", contentType: "text", text: tag("res") + "the answer" });
    const echoResponses = JSON.stringify({ id: "r2", role: "assistant", contentType: "text", text: tag("req") + "the answer", rawResponsesItem: { type: "message", id: "msg_a0", role: "assistant", content: "the answer" } });
    assert.ok(egressEchoContentEq(ledgerBytes, echoResponses),
        "an echo carrying the verbatim protocol item (rawResponsesItem) must be content-equal (absorbed), not faulted as an unauthorized update");
    const echoGoogle = JSON.stringify({ id: "r2", role: "assistant", contentType: "text", text: tag("req") + "the answer", rawGoogleParts: [{ text: "the answer" }] });
    assert.ok(egressEchoContentEq(ledgerBytes, echoGoogle),
        "the google-lane sidecar (rawGoogleParts) must be ignored the same way");
    // The strip must NOT swallow a genuine content change: same sidecar,
    // different text -> not equal.
    const drift = JSON.stringify({ id: "r2", role: "assistant", contentType: "text", text: tag("req") + "a different answer", rawResponsesItem: { type: "message", id: "msg_a0", role: "assistant", content: "the answer" } });
    assert.ok(!egressEchoContentEq(ledgerBytes, drift),
        "a genuinely different text must not be absorbed as the same row");
});

test("#9474: an anchor-less full resend echoes a booked res row with a raw-wire sidecar — absorbed by rid, no faulting U", () => {
    const st = openStore();
    const sid = "s-9474-sidecar";
    turn(st, sid, [M("u1", TAG(1) + "q")]);
    recordEgressGenerationOrphan({
        store: st,
        sessionId: sid,
        message: orphan(H(9), "the answer"),
        nowMs: (now += 1_000),
    });
    const before = flowRows(st, sid);
    const orphanRid = before.find((r) => r.msgid === "")!.rid;
    const bookedBytes = (dbOf(st)
        .prepare("SELECT bytes FROM egress_flow WHERE session_id = ? AND rid = ? AND row_type = 'I'")
        .get(sid, orphanRid) as { bytes: string }).bytes;
    // The echo: the client resends the whole conversation WITHOUT an anchor
    // (#9471 moved the anchor into the reasoning channel, so the body carries
    // none). The responses/google parsers attach the verbatim protocol item
    // (rawResponsesItem); the kernel re-renders the row's own citation tag with
    // dir="req" (the default). Neither exists on the generation-time booking.
    // armed: the U-gate is live — pre-fix this faults with "unauthorized update
    // on ledger row rid <n>" (the echo is not absorbed, so the rid-bound upsert
    // sees a bytes change on a frozen row).
    const echo = M(`r${orphanRid}`, TAG(orphanRid) + "the answer", "assistant");
    (echo as EgressSourceMsg & { rawResponsesItem?: unknown }).rawResponsesItem = { type: "message", id: "msg_a0", role: "assistant", content: "the answer" };
    // The production lane records through the DELTA contract (recordEgressTurnDelta,
    // #9232 — recordEgressTurnSafely); the armed U-gate is its guard, and the
    // full-duplicate VIEW assertion does not apply to the delta seam. Mirror it.
    recordEgressTurnDelta({
        store: st,
        sessionId: sid,
        prev: st.egressStateView(sid),
        baseSeq: st.egressStateMaxSeq(sid),
        conversation: [M("u1", TAG(1) + "q"), echo],
        systemText: "SYS",
        nowMs: (now += 1_000),
        armed: true,
    });
    const after = flowRows(st, sid);
    assert.equal(after.length, before.length,
        `the echoed res row must be absorbed by rid, not re-booked, got new rows: ${JSON.stringify(after.slice(before.length))}`);
    const afterBytes = (dbOf(st)
        .prepare("SELECT bytes FROM egress_flow WHERE session_id = ? AND rid = ? AND row_type = 'I'")
        .get(sid, orphanRid) as { bytes: string }).bytes;
    assert.equal(afterBytes, bookedBytes, "the booked row's bytes must be untouched (KDD #10 byte fidelity)");
});

// --- #9474 (review Finding 1): the sidecar list must cover EVERY field a wire
// parser attaches to a res row that generation-time booking never carries — not
// just the raw* protocol items. anthropicThinking / thinkingSignature
// (anthropic), googleThoughtSignature (google), reasoningContent /
// reasoningPresent (openai) are re-attached by the lane parsers on echo, so an
// anchor-less full resend faults on them exactly as it did on rawResponsesItem
// pre-fix. The restampForJoin docstring (src/server/handoff-response.ts) already
// names anthropic thinkingSignature an accepted byte-distinct residual. ---

test("#9474 pin (review Finding 1): egressEchoContentEq ignores parser-attached markers/attestations on a booked res row", () => {
    const tag = (dir: string) => `<acp dir="${dir}" tokens="66" type="text">m00002</acp>
`;
    const ledgerBytes = JSON.stringify({ id: "r2", role: "assistant", contentType: "text", text: tag("res") + "the answer" });
    const echoWith = (extra: Record<string, unknown>) =>
        JSON.stringify({ id: "r2", role: "assistant", contentType: "text", text: tag("req") + "the answer", ...extra });
    // anthropic thinking-block markers (kernel/src/wire/anthropic.ts:236-237).
    assert.ok(egressEchoContentEq(ledgerBytes, echoWith({ anthropicThinking: true })),
        "anthropicThinking alone must not fault the echo");
    assert.ok(egressEchoContentEq(ledgerBytes, echoWith({ anthropicThinking: true, thinkingSignature: "EqQCCnEIBxABG..." })),
        "anthropicThinking + thinkingSignature must not fault the echo");
    // google signed-thought attestation (kernel/src/wire/google.ts:192).
    assert.ok(egressEchoContentEq(ledgerBytes, echoWith({ googleThoughtSignature: "CoWCAR8..." })),
        "googleThoughtSignature alone must not fault the echo");
    // openai reasoning second-stamp + blank-echo marker (kernel/src/wire/openai.ts:289,299).
    assert.ok(egressEchoContentEq(ledgerBytes, echoWith({ reasoningContent: "the answer" })),
        "reasoningContent (=== text) alone must not fault the echo");
    assert.ok(egressEchoContentEq(ledgerBytes, echoWith({ reasoningPresent: true })),
        "reasoningPresent alone must not fault the echo");
    // Real content drift still faults even when an attestation is present.
    const drift = JSON.stringify({ id: "r2", role: "assistant", contentType: "text", text: tag("req") + "a different answer", thinkingSignature: "EqQCCnEIBxABG..." });
    assert.ok(!egressEchoContentEq(ledgerBytes, drift),
        "a genuinely different text must not be absorbed just because a signature is present");
});

test("#9474: an anchor-less full resend echoes a booked res row with anthropic thinking markers — absorbed by rid, no faulting U (review Finding 1)", () => {
    const st = openStore();
    const sid = "s-9474-anthropic";
    turn(st, sid, [M("u1", TAG(1) + "q")]);
    recordEgressGenerationOrphan({
        store: st,
        sessionId: sid,
        message: orphan(H(9), "the answer"),
        nowMs: (now += 1_000),
    });
    const before = flowRows(st, sid);
    const orphanRid = before.find((r) => r.msgid === "")!.rid;
    const bookedBytes = (dbOf(st)
        .prepare("SELECT bytes FROM egress_flow WHERE session_id = ? AND rid = ? AND row_type = 'I'")
        .get(sid, orphanRid) as { bytes: string }).bytes;
    // The anthropic-lane parser attaches anthropicThinking + thinkingSignature to
    // thinking/reasoning blocks (kernel/src/wire/anthropic.ts:236-237); the
    // generation-time booking (src/server/handoff-response.ts) carries neither.
    // Pre-fix this faults with "unauthorized update on ledger row rid <n>" — the
    // exact production scenario for any Claude conversation with thinking blocks
    // (KDD #10 requires byte-verbatim thinking replay) once a full resend happens.
    const echo = M(`r${orphanRid}`, TAG(orphanRid) + "the answer", "assistant");
    const e = echo as EgressSourceMsg & { anthropicThinking?: boolean; thinkingSignature?: string };
    e.anthropicThinking = true;
    e.thinkingSignature = "EqQCCnEIBxABG...";
    recordEgressTurnDelta({
        store: st,
        sessionId: sid,
        prev: st.egressStateView(sid),
        baseSeq: st.egressStateMaxSeq(sid),
        conversation: [M("u1", TAG(1) + "q"), echo],
        systemText: "SYS",
        nowMs: (now += 1_000),
        armed: true,
    });
    const after = flowRows(st, sid);
    assert.equal(after.length, before.length,
        `the echoed res row must be absorbed by rid, not re-booked, got new rows: ${JSON.stringify(after.slice(before.length))}`);
    const afterBytes = (dbOf(st)
        .prepare("SELECT bytes FROM egress_flow WHERE session_id = ? AND rid = ? AND row_type = 'I'")
        .get(sid, orphanRid) as { bytes: string }).bytes;
    assert.equal(afterBytes, bookedBytes, "the booked row's bytes must be untouched (KDD #10 byte fidelity)");
});
