// #9484: the tag-echo machine is disarmed by default under the egress plane
// (eg mode — the server holds exact message identities there, so the
// shape-guessing strip is retired behind a switch). This file pins the
// machine's ARMED behavior: declare the armed environment explicitly
// (switch on; the plane stays at its default).
process.env.BILI_ROLLOUT_TAG_ECHO_IN_EGRESS = "1";
/**
 * #8920 — the res response carries the record-time acp tag back to the client.
 *
 * #8915 needs the client to position messages by rid instead of branch length.
 * The prerequisite is that the client can read each message's rid off the
 * response. The server already mints an acp tag per message at RECORD time
 * (stampEgressOpCitations — tag rid == flow-row rid), but #8751/#8759 retired
 * the serve-time wire stamp, so the res went out as raw model output with no
 * rid. This pins the fix: the tag is EXTRACTED from the stamped flow-table bytes
 * (never recomputed — no serve-time re-stamp) and prepended VERBATIM at the head
 * of the reply content on both res paths — the non-streaming JSON path (the
 * relay splices it into the protocol's text content) and the streaming path (the
 * compress loop buffers the turn and flushes the tag ahead of the first text
 * chunk). Per the owner's decision the tag rides in the content, not a side
 * field; the host strips it when rendering.
 *
 * Source rule: literal <acp / </acp> are written as \x3c / \x3e escapes.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createCore, createInitialState } from "acp-kernel";
import type { Config, CoreMessage } from "acp-kernel";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { recordEgressTurn, recordEgressGenerationOrphan, recordEgressGenerationOrphanEx, type EgressOpLogStore, type EgressSourceMsg } from "../src/storage/egress-record.ts";
import { planEgressTurn } from "../src/server/egress-turn-planner.ts";
import { LEADING_ACP_TAG_RE } from "../src/storage/egress-view.ts";;
import { openSqliteDatabase } from "../src/storage/driver.ts";
import { createSession } from "../src/session.ts";
import type { Session } from "../src/session.ts";
import { createHandoffReply } from "../src/server/handoff-response.ts";
import { prependAcpTagToWire } from "../src/server/acp-tag-wire.ts";
import { runCompressLoop, createOpenaiAdapter, createAnthropicAdapter, createResponsesAdapter } from "../src/loop/index.ts";
import { buildCompressSystemPrompt } from "../src/compress-tool.ts";

process.env.BILI_PERSIST_ZSTD = "0";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-issue8920-res-acp-tag-"));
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
const orphan = (id: string, text: string, role: "assistant" = "assistant") =>
    ({ ...M(id, text, role), orphan: true }) as EgressSourceMsg;
const H = (n: number) => `h_${n.toString(16).padStart(16, "0")}`;
let now = 1_000;
function turn(st: EgressOpLogStore, sid: string, msgs: EgressSourceMsg[], opts: { systemText?: string; armed?: boolean } = {}): void {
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
const flowRows = (st: EgressOpLogStore, sid: string) =>
    dbOf(st)
        .prepare("SELECT op_seq, row_type, rid, msgid, bytes FROM egress_flow WHERE session_id = ? ORDER BY op_seq")
        .all(sid) as Array<{ op_seq: number; row_type: string; rid: number; msgid: string; bytes: string }>;

/** The rid declared by an acp TAG string (not bytes): `<acp ...>m00007</acp>` → 7. */
function tagRid(tag: string): number | null {
    const m = LEADING_ACP_TAG_RE.exec(tag);
    if (m === null) return null;
    const mm = /^m0*(\d{1,7})$/.exec(m[1].trim().toLowerCase());
    return mm === null ? null : Number(mm[1]);
}

// A representative record-time tag, written with \x3c/\x3e escapes per the source rule.
const CITATION = '\x3cacp dir="req" tokens="42" type="text"\x3em00007\x3c/acp\x3e';

// --- record path: the tag is extracted from the stamped bytes, not recomputed ----

test("#8920-1: recordEgressGenerationOrphanEx returns the minted rid AND the record-time tag from the stamped bytes", () => {
    const st = openStore();
    const sid = "s-8920-ex";
    turn(st, sid, [M("u1", "q")]);
    const recorded = recordEgressGenerationOrphanEx({
        store: st,
        sessionId: sid,
        message: orphan(H(9), "the answer"),
        nowMs: (now += 1_000),
    });
    assert.ok(recorded !== null, "the orphan was recorded");
    assert.ok(recorded.rid > 0, `a rid was minted, got ${recorded.rid}`);
    assert.ok(recorded.tag !== null, "the record-time tag was extracted");
    // The tag is a full leading acp tag whose declared rid equals the minted rid.
    assert.match(recorded.tag!, LEADING_ACP_TAG_RE, "the tag is a full leading acp tag");
    assert.equal(tagRid(recorded.tag!), recorded.rid, "the tag's rid equals the minted rid");
    // And it is byte-identical to the tag stamped into the persisted flow row.
    const row = flowRows(st, sid).find((r) => r.row_type === "I" && r.msgid === "" && r.rid === recorded.rid);
    assert.ok(row !== undefined, `the orphan row (empty msgid, rid ${recorded.rid}) landed`);
    const rowText = JSON.parse(row!.bytes).text as string;
    assert.ok(rowText.startsWith(recorded.tag!), `the row's text starts with the extracted tag:\n${rowText.slice(0, 160)}`);
});

test("#8920-3: recordEgressGenerationOrphan (wrapper) still returns number | null — the #8759/#8856 API is intact", () => {
    const st = openStore();
    const sid = "s-8920-wrapper";
    turn(st, sid, [M("u1", "q")]);
    const rid = recordEgressGenerationOrphan({
        store: st,
        sessionId: sid,
        message: orphan(H(9), "the answer"),
        nowMs: (now += 1_000),
    });
    assert.equal(typeof rid, "number", "the wrapper still returns a number");
    assert.ok((rid as number) > 0, `a positive rid, got ${rid}`);
});

// --- end-to-end through reply.save(): citation() is what both res paths consume ---

test("#8920-2: reply.save() captures the record-time tag; citation() surfaces it for the res wire", () => {
    const st = openStore();
    const sid = "s-8920-citation";
    const session = createSession(sid);
    session.stats.requests = 1;
    turn(st, sid, [M("r1", "q")]);
    const reply = createHandoffReply(session);
    assert.equal(reply.citation(), null, "citation() is null before save()");
    reply.append("0", "text", "the answer");
    const captureRid = reply.save();
    assert.ok(typeof captureRid === "number" && captureRid > 0, `save() returns the capture rid, got ${captureRid}`);
    const tag = reply.citation();
    assert.ok(tag !== null, "citation() returns the tag after save()");
    assert.equal(tagRid(tag!), captureRid, "the citation tag's rid equals save()'s capture rid");
    // The tag is the one stamped into the recorded flow row (byte-identical).
    const row = flowRows(st, sid).find((r) => r.row_type === "I" && r.rid === captureRid);
    assert.ok(row !== undefined, `the recorded row (rid ${captureRid}) landed`);
    const rowText = JSON.parse(row!.bytes).text as string;
    assert.ok(rowText.startsWith(tag!), `the recorded row's text starts with citation()'s tag:\n${rowText.slice(0, 160)}`);
});

test("#8932: identical replies get separate citations; saving one reply twice does not allocate another", () => {
    const st = openStore();
    const session = createSession("s-8932-identical-replies");
    session.stats.requests = 1;
    turn(st, session.id, [M("r1", "q")]);
    const first = createHandoffReply(session);
    first.append("0", "text", "same answer");
    const firstRid = first.save();
    assert.ok(firstRid);
    first.save();

    session.stats.requests++;
    const second = createHandoffReply(session);
    second.append("0", "text", "same answer");
    const citation = second.mintEarly();
    assert.ok(citation);
    const secondRid = second.save();
    assert.ok(secondRid && secondRid > firstRid);
    assert.equal(tagRid(citation), secondRid);
    const rows = st.egressStateView(session.id).filter((row) => row.rid === firstRid || row.rid === secondRid);
    assert.equal(rows.length, 2);
    assert.equal(st.egressStateMaxRid?.(session.id), secondRid);
});

test("#8936: revising a saved capture preserves the published RID and existing tool row", () => {
    for (const stream of [false, true]) {
        const st = openStore();
        const session = createSession(`s-8936-save-again-${stream}`);
        session.stats.requests = 1;
        turn(st, session.id, [M("r1", "q")]);
        const reply = createHandoffReply(session);
        reply.append("stream_text", "text", "before");
        reply.tool("1", "example", "call_1", '{}');
        const earlyTag = stream ? reply.mintEarly() : null;
        const rid = reply.save();
        const tag = reply.citation();
        assert.ok(rid && tag);
        if (stream) assert.equal(tag, earlyTag);
        const maxRid = st.egressStateMaxRid?.(session.id);

        reply.replace([
            { id: "text", role: "assistant", contentType: "text", text: "before after" },
            { id: "tool", role: "assistant", contentType: "tool-call", toolName: "example", toolCallId: "call_1", text: '{}' },
        ]);
        assert.equal(reply.save(), rid);
        assert.equal(reply.citation(), tag);
        const row = st.egressStateView(session.id).find((row) => row.rid === rid);
        assert.ok(row);
        assert.equal(JSON.parse(row.bytes).text, `${tag}\nbefore after`);
        assert.equal(st.egressStateMaxRid?.(session.id), maxRid);

        const toolRid = st.egressStateView(session.id).find((row) => row.rid !== undefined && row.rid > rid && JSON.parse(row.bytes).contentType === "tool-call")?.rid;
        assert.ok(toolRid);
        reply.tool("1", "example", "call_1", '{"value":1}');
        assert.equal(reply.save(), rid);
        const tool = st.egressStateView(session.id).find((row) => row.rid === toolRid);
        assert.ok(tool);
        assert.equal(JSON.parse(tool.bytes).text, '{"value":1}');
        assert.equal(st.egressStateMaxRid?.(session.id), maxRid);
    }
});

test("#8936: retrying a failed revision of a saved JSON reply does not allocate a second RID", (t) => {
    const st = openStore();
    const session = createSession("s-8936-save-revision-fault");
    session.stats.requests = 1;
    session.lastMessages = [{ id: "r1", role: "user", contentType: "text", text: "q" }];
    turn(st, session.id, [M("r1", "q")]);
    const reply = createHandoffReply(session);
    reply.append("text", "text", "before");
    const rid = reply.save();
    const tag = reply.citation();
    assert.ok(rid && tag);
    const maxRid = st.egressStateMaxRid?.(session.id);
    const append = st.egressAppendTurn.bind(st);
    let faulted = false;
    t.mock.method(st, "egressAppendTurn", (...args: Parameters<typeof append>) => {
        if (!faulted && args[1].some((op) => op.type === "U")) {
            faulted = true;
            throw new Error("SIMULATED db fault on update append");
        }
        return append(...args);
    });

    reply.append("text", "text", " after");
    // 2026-12-22 ruling (rule 0 — "eg mode: failure is failure"): in eg mode a
    // reply-recording failure is a hard fault — save() rethrows it instead of the
    // legacy warn-and-continue. The failed revision must STILL not allocate a
    // second RID (the invariant this test guards).
    assert.throws(() => reply.save(), /SIMULATED db fault on update append/, "eg mode: the faulted revision rethrows instead of swallowing");
    assert.equal(faulted, true);
    assert.equal(st.egressStateMaxRid?.(session.id), maxRid, "the failed revision allocated no second RID");
    // Retrying the revision after the transient fault clears completes the fold:
    // same rid, full text, still no second RID.
    assert.equal(reply.save(), rid);
    assert.equal(reply.citation(), tag);
    const row = st.egressStateView(session.id).find((candidate) => candidate.rid === rid);
    assert.ok(row);
    assert.equal(JSON.parse(row.bytes).text, `${tag}\nbefore after`);
    assert.equal(st.egressStateMaxRid?.(session.id), maxRid);
});

// --- early mint (skeleton): the rid is minted at the FIRST chunk so the wire can
//     prepend the tag in real time; save() folds the full reply into that SAME row ---

test("#8920-10: early mint + save folds the full reply into the early row in place (same rid, full text) — not a duplicate row", () => {
    const st = openStore();
    const sid = "s-8920-early-mint";
    const session = createSession(sid);
    session.stats.requests = 1;
    turn(st, sid, [M("r1", "q")]);
    const reply = createHandoffReply(session);
    // The first text chunk arrives: mint the rid NOW (partial content) so the wire
    // can prepend the tag in real time instead of buffering the whole turn.
    reply.append("0", "text", "Hel");
    const tag = reply.mintEarly();
    assert.ok(tag !== null, "mintEarly minted a tag");
    assert.match(tag!, LEADING_ACP_TAG_RE, "the early tag is a full leading acp tag");
    const earlyRid = tagRid(tag!);
    assert.ok(earlyRid !== null && earlyRid > 0, `an early rid was issued: ${earlyRid}`);
    // The early (partial) row is already in the flow at rid earlyRid.
    const earlyRow = st.egressStateView(sid).find((r) => r.rid === earlyRid);
    assert.ok(earlyRow !== undefined, "the early partial row landed in the flow");
    // The rest of the reply streams in; save() must fold it into the SAME row.
    reply.append("0", "text", "lo world");
    const captureRid = reply.save();
    assert.equal(captureRid, earlyRid, `save() returns the early rid unchanged (got ${captureRid})`);
    assert.equal(reply.citation(), tag, "citation() is the early tag the wire prepends");
    // Exactly ONE row holds the full reply text (a duplicate would mean the full
    // reply appended a second row under a new rid instead of updating the early one).
    const view = st.egressStateView(sid);
    const fullRows = view.filter((r) => {
        try { return typeof JSON.parse(r.bytes).text === "string" && (JSON.parse(r.bytes).text as string).includes("Hello world"); } catch { return false; }
    });
    assert.equal(fullRows.length, 1, `exactly one row holds the full reply, got ${fullRows.length}`);
    // The early row survived (not retired) and now carries the FULL text + a tag
    // whose rid is still earlyRid.
    const row = view.find((r) => r.rid === earlyRid);
    assert.ok(row !== undefined, "the early row (rid) is still in the view (not retired)");
    const rowText = JSON.parse(row!.bytes).text as string;
    assert.ok(rowText.includes("Hello world"), `the early row now holds the FULL text:\n${rowText.slice(0, 200)}`);
    const rowTag = LEADING_ACP_TAG_RE.exec(rowText)?.[0] ?? null;
    assert.ok(rowTag !== null, "the row carries a leading tag");
    assert.equal(tagRid(rowTag!), earlyRid, "the row's tag rid equals the early rid (wire tag stays valid)");
});

// #8920-12 — the interrupted-turn twin of #8920-10. save() only runs on a CLEAN
// completion; a truncated / aborted / MAX_LOOP_ROUNDS / upstream-error turn never
// reaches it. Without foldEarly the early row would hold only the FIRST chunk's
// text while the client saw the whole stream — the row the wire tag points at would
// be garbage. runCompressLoop calls foldEarly from its finally (every exit shape),
// so the early row must be UPDATED to the full streamed text in place (same rid).
test("#8920-12: interrupted turn — foldEarly folds the FULL streamed text into the early row (same rid, one row); save() never ran", () => {
    const st = openStore();
    const sid = "s-8920-foldearly";
    const session = createSession(sid);
    session.stats.requests = 1;
    turn(st, sid, [M("r1", "q")]);
    const reply = createHandoffReply(session);
    // The first text chunk arrives: mintEarly records the PARTIAL row and hands the
    // tag to the wire (this is what reaches the client in real time, mid-stream).
    reply.append("0", "text", "Hel");
    const tag = reply.mintEarly();
    assert.ok(tag !== null, "mintEarly minted a tag at the first chunk");
    const earlyRid = tagRid(tag!);
    assert.ok(earlyRid !== null && earlyRid > 0, `an early rid was issued: ${earlyRid}`);
    // The early (partial) row is already in the flow at rid earlyRid.
    const earlyRow = st.egressStateView(sid).find((r) => r.rid === earlyRid);
    assert.ok(earlyRow !== undefined, "the early partial row landed in the flow");
    // More text streams in AFTER the mint (the turn is still running).
    reply.append("0", "text", "lo world");
    // The turn is INTERRUPTED: save() never runs. The finally calls foldEarly, which
    // must UPDATE the early row to the full text — not leave the partial "Hel" behind,
    // not append a second row.
    reply.foldEarly();
    const view = st.egressStateView(sid);
    // Exactly ONE row holds the full reply text (a duplicate would mean foldEarly
    // appended a second row instead of updating the early one in place).
    const fullRows = view.filter((r) => {
        try { return typeof JSON.parse(r.bytes).text === "string" && (JSON.parse(r.bytes).text as string).includes("Hello world"); } catch { return false; }
    });
    assert.equal(fullRows.length, 1, `exactly one row holds the full streamed text after foldEarly, got ${fullRows.length}`);
    // The early row survived (not retired) and now carries the FULL text + a tag whose
    // rid is still earlyRid.
    const row = view.find((r) => r.rid === earlyRid);
    assert.ok(row !== undefined, "the early row (rid) is still in the view (not retired)");
    const rowText = JSON.parse(row!.bytes).text as string;
    assert.ok(rowText.includes("Hello world"), `the early row now holds the FULL text (not the partial first chunk):\n${rowText.slice(0, 200)}`);
    const rowTag = LEADING_ACP_TAG_RE.exec(rowText)?.[0] ?? null;
    assert.ok(rowTag !== null, "the row carries a leading tag");
    assert.equal(tagRid(rowTag!), earlyRid, "the row's tag rid equals the early rid (wire tag stays valid)");
    // citation() reflects the early tag the wire already prepended.
    assert.equal(reply.citation(), tag, "citation() is the early tag the wire prepends");
});

// #8920-13 — review HIGH #1 regression: the reply exceeds HANDOFF_REPLY_MAX_BYTES
// mid-stream and put() discards it, but the early row's wire tag is ALREADY on the
// wire. Without a fold at discard the row would be left holding only the first
// chunk (a dangling partial row under a live tag). discard() now folds the current
// content into the early row BEFORE clearing, so the row holds the reply up to the
// cap (realistic streaming = many small deltas, so the accumulated text is large).
test("#8920-13: cap-discard after mint folds the reply up to the cap into the early row (no dangling first-chunk-only row)", () => {
    const st = openStore();
    const sid = "s-8920-cap-discard";
    const session = createSession(sid);
    session.stats.requests = 1;
    turn(st, sid, [M("r1", "q")]);
    const reply = createHandoffReply(session);
    // First text chunk: mint the rid (partial row) — the wire tag goes out NOW.
    reply.append("0", "text", "Hel");
    const tag = reply.mintEarly();
    assert.ok(tag !== null, "mintEarly minted a tag");
    const earlyRid = tagRid(tag!);
    assert.ok(earlyRid !== null && earlyRid > 0, `an early rid was issued: ${earlyRid}`);
    // Stream many deltas until the reply exceeds HANDOFF_REPLY_MAX_BYTES (1.5 MB)
    // and put() discards it. 50 KB deltas: the cap trips around delta ~30; later
    // appends are no-ops (discarded). At the trip, `messages` holds ~1.5 MB and
    // discard()'s fold records it into the early row.
    const chunk = "y".repeat(50_000);
    for (let i = 0; i < 40; i++) reply.append("0", "text", chunk);
    // The early row must NOT be left holding only the first chunk. The fold at
    // discard recorded the accumulated reply (up to the cap) into it.
    const view = st.egressStateView(sid);
    const row = view.find((r) => r.rid === earlyRid);
    assert.ok(row !== undefined, "the early row (rid) is still in the view (not retired)");
    const rowText = JSON.parse(row!.bytes).text as string;
    // Without the discard-fold this would be ~44 bytes ("Hel" + tag); the fold makes
    // it the full accumulated reply (well over the cap's worth of text).
    assert.ok(rowText.length > 100_000, `the early row holds the reply up to the cap, not just the first chunk (len=${rowText.length})`);
    const rowTag = LEADING_ACP_TAG_RE.exec(rowText)?.[0] ?? null;
    assert.ok(rowTag !== null, "the row carries a leading tag");
    assert.equal(tagRid(rowTag!), earlyRid, "the row's tag rid equals the early rid (wire tag stays valid)");
});

// #8920-14 — review HIGH #2 regression: a new request lands on the session while
// this turn is still streaming (the client cancels a slow generation and resends —
// the exact scenario #8920 targets). save()'s requests/lastMessages guards would
// make the end-of-turn fold a no-op and strand a partial row under a live wire tag.
// foldEarly() deliberately does NOT re-check those guards (the early row belongs to
// THIS turn; updateEgressOrphanRowBytes rewrites it BY RID and never consults the
// snapshot), so the fold still completes the row.
test("#8920-14: interleaved request mid-stream — foldEarly STILL folds the early row (guards no longer strand a partial row)", () => {
    const st = openStore();
    const sid = "s-8920-interleaved";
    const session = createSession(sid);
    session.stats.requests = 1;
    turn(st, sid, [M("r1", "q")]);
    const reply = createHandoffReply(session);
    // First text chunk: mint the rid (partial row) — the wire tag goes out NOW.
    reply.append("0", "text", "Hel");
    const tag = reply.mintEarly();
    assert.ok(tag !== null, "mintEarly minted a tag");
    const earlyRid = tagRid(tag!);
    assert.ok(earlyRid !== null && earlyRid > 0, `an early rid was issued: ${earlyRid}`);
    // More text streams in.
    reply.append("0", "text", "lo world");
    // An interleaved request lands mid-stream: a new request bumps stats.requests
    // while this turn is still running. (The review's probe D used exactly this
    // signal; foldEarly no longer re-checks requests/lastMessages, so the fold
    // still completes the early row.)
    session.stats.requests = 2;
    // The turn ends (interrupted); the finally calls foldEarly. It MUST still fold
    // the early row — leaving it at "Hel" under a live wire tag is the regression.
    reply.foldEarly();
    const view = st.egressStateView(sid);
    const fullRows = view.filter((r) => {
        try { return typeof JSON.parse(r.bytes).text === "string" && (JSON.parse(r.bytes).text as string).includes("Hello world"); } catch { return false; }
    });
    assert.equal(fullRows.length, 1, `exactly one row holds the full streamed text after foldEarly under an interleaved request, got ${fullRows.length}`);
    const row = view.find((r) => r.rid === earlyRid);
    assert.ok(row !== undefined, "the early row (rid) is still in the view (not retired)");
    const rowText = JSON.parse(row!.bytes).text as string;
    assert.ok(rowText.includes("Hello world"), `the early row holds the FULL text despite the interleaved request:\n${rowText.slice(0, 200)}`);
    const rowTag = LEADING_ACP_TAG_RE.exec(rowText)?.[0] ?? null;
    assert.ok(rowTag !== null, "the row carries a leading tag");
    assert.equal(tagRid(rowTag!), earlyRid, "the row's tag rid equals the early rid (wire tag stays valid)");
});

// #8920-15 — review MEDIUM-1 regression: a transient DB fault (e.g. SQLite BUSY /
// disk-full) inside save()'s fold used to (a) set earlyBound=true BEFORE the
// fallible update, so the finally's foldEarly() could never retry; and (b) skip the
// safety net (it lived INSIDE the same try), leaving captureRid null so the
// response-time fallback fired and RETIRED the early row the wire tag points at —
// a dangling tag plus the full reply under an unannounced rid. Fix: earlyBound is
// set only on success, the safety net moved OUT of the try, and non-invariant
// faults are logged. Here the fold's U-append throws; under the 2026-12-22 eg
// ruling ("failure is failure") save() RETHROWS the fault, but the early row must
// still survive and a later foldEarly() must repair it to full text.
test("#8920-15: transient db fault during save()'s fold — early row survives under the live wire tag, foldEarly retries to full text", () => {
    const st = openStore();
    const sid = "s-8920-db-fault";
    const session = createSession(sid);
    session.stats.requests = 1;
    turn(st, sid, [M("r1", "q")]);
    const reply = createHandoffReply(session);
    // First text chunk: mint the rid (partial row) — the wire tag goes out NOW.
    reply.append("0", "text", "Hel");
    const tag = reply.mintEarly();
    assert.ok(tag !== null, "mintEarly minted a tag");
    const earlyRid = tagRid(tag!);
    assert.ok(earlyRid !== null && earlyRid > 0, `an early rid was issued: ${earlyRid}`);
    reply.append("0", "text", "lo world");
    // Patch the store so the NEXT U-op append (save's fold) throws a transient db
    // fault. The mint's I-op appends already happened before the patch, so only the
    // fold is affected; foldEarly() below runs with the patch restored.
    const rec = st as unknown as Record<string, (...a: unknown[]) => unknown>;
    const hadOwn = Object.prototype.hasOwnProperty.call(rec, "egressAppendTurn");
    const origAppend = rec.egressAppendTurn;
    let faulted = false;
    rec.egressAppendTurn = ((...args: unknown[]) => {
        const ops = args[1] as Array<{ type?: string }> | undefined;
        if (!faulted && Array.isArray(ops) && ops.some((o) => o?.type === "U")) {
            faulted = true;
            throw new Error("SIMULATED db fault on update append");
        }
        return origAppend.apply(st, args as never[]);
    }) as (...a: unknown[]) => unknown;
    let saveThrew: unknown = null;
    let capRid: number | null | undefined = null;
    try { capRid = reply.save(); } catch (err) { saveThrew = err; }
    if (hadOwn) rec.egressAppendTurn = origAppend;
    else delete rec.egressAppendTurn;
    // 2026-12-22 ruling (rule 0 — "eg mode: failure is failure"): in eg mode the
    // transient fold fault is a hard fault — save() RETHROWS it instead of the
    // legacy warn-and-continue. The MEDIUM-1 invariants still hold: the early row
    // survives (the response-time fallback that would retire it never runs, because
    // save() threw before reaching it), and — because earlyBound was NOT set (the
    // update failed before the success branch) — a later manual foldEarly(), called
    // after the fault is cleared, repairs the row to full text.
    assert.ok(saveThrew instanceof Error && /SIMULATED db fault on update append/.test(saveThrew.message), `eg mode: save() rethrew the transient fold fault, got: ${String(saveThrew)}`);
    assert.equal(faulted, true, "the fold's U-append was reached and faulted");
    // save() threw before returning, so no rid came back from this call.
    assert.equal(capRid, null, "save() threw before returning a rid (eg hard-fault)");
    // The early row survives the fold fault (not retired) — the wire tag stays valid.
    const rowAfterSave = st.egressStateView(sid).find((r) => r.rid === earlyRid);
    assert.ok(rowAfterSave !== undefined, "the early row survives the fold fault (not retired) — wire tag stays valid");
    // earlyBound was NOT set (the U-append threw before the success branch), and
    // save()'s eg-mode rethrow skipped the response-time safety net (hence
    // capRid === null above; the early row survives). save() has no finally-fold of
    // its own — that belongs to runCompressLoop, which this direct save() call never
    // enters — so the repair is the MANUAL foldEarly() below, called after the fault
    // is cleared. It completes the row to full text and re-captures the citation tag.
    reply.foldEarly();
    const view = st.egressStateView(sid);
    const row = view.find((r) => r.rid === earlyRid);
    assert.ok(row !== undefined, "the early row is still present after the retry fold");
    const rowText = JSON.parse(row!.bytes).text as string;
    assert.ok(rowText.includes("Hello world"), `the retry fold completed the row to full text:\n${rowText.slice(0, 200)}`);
    const rowTag = LEADING_ACP_TAG_RE.exec(rowText)?.[0] ?? null;
    assert.ok(rowTag !== null, "the row carries a leading tag");
    assert.equal(tagRid(rowTag!), earlyRid, "the row's tag rid equals the early rid (wire tag stays valid)");
    // foldEarly() re-captured the citation tag (ties the wire tag back to the row).
    assert.equal(reply.citation(), tag, "foldEarly re-captured the early tag (ties the wire tag to the row)");
});

// --- JSON wire: the tag is spliced onto the head of the protocol's text content ---

test("#8920-4: prependAcpTagToWire splices the tag onto the head of the content (every protocol)", () => {
    // openai — string content
    {
        const json = { choices: [{ message: { role: "assistant", content: "Hello" } }] };
        prependAcpTagToWire(json, "openai", CITATION);
        assert.equal((json.choices[0].message as { content: string }).content, CITATION + "Hello");
    }
    // openai — array content (first text part)
    {
        const json = { choices: [{ message: { role: "assistant", content: [{ type: "text", text: "Hi" }] } }] };
        prependAcpTagToWire(json, "openai", CITATION);
        const parts = json.choices[0].message.content as Array<{ type: string; text: string }>;
        assert.equal(parts[0].text, CITATION + "Hi");
    }
    // anthropic — content[] blocks
    {
        const json = { role: "assistant", content: [{ type: "text", text: "Bonjour" }] };
        prependAcpTagToWire(json, "anthropic", CITATION);
        assert.equal((json.content[0] as { text: string }).text, CITATION + "Bonjour");
    }
    // responses — output[] items with output_text
    {
        const json = { output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Salut" }] }] };
        prependAcpTagToWire(json, "responses", CITATION);
        assert.equal(((json.output[0] as { content: Array<{ text: string }> }).content[0]).text, CITATION + "Salut");
    }
    // google — candidates[0].content.parts[]
    {
        const json = { candidates: [{ content: { role: "model", parts: [{ text: "Hola" }] } }] };
        prependAcpTagToWire(json, "google", CITATION);
        assert.equal(((json.candidates[0] as { content: { parts: Array<{ text: string }> } }).content.parts[0]).text, CITATION + "Hola");
    }
    // missing field → no-op (does not throw, does not corrupt)
    {
        const json = { choices: [] };
        prependAcpTagToWire(json, "openai", CITATION);
        assert.deepEqual(json, { choices: [] });
    }
});

// --- streaming wire: the loop buffers the turn and flushes the tag ahead of text --

type MockReply = ReturnType<typeof createHandoffReply>;

function makeCtx(id: string, reply: MockReply | undefined): {
    core: ReturnType<typeof createCore>;
    config: Config;
    messages: CoreMessage[];
    session: Session;
    log: (m: string) => void;
    reply: MockReply | undefined;
} {
    return {
        core: createCore(),
        config: { modelContextLimit: 200000 } as Config,
        messages: [],
        session: {
            id,
            meta: {},
            stats: { requests: 0, tokensSaved: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, cacheSamples: 0, lastInputTokens: 0, contextTokens: 0, compressCreditTokens: 0},
            metadata: {},
            state: createInitialState(),
            createdAt: Date.now(),
            lastSeen: Date.now(),
            blockContents: new Map(),
            inFlight: 0,
            persisted: false,

        },
        log: () => {},
        reply,
    };
}

/** A minimal openai-wire SSE stream: role chunk, one content delta, finish, [DONE]. */
function openaiSse(text: string): ReadableStream<Uint8Array> {
    const frame = (obj: unknown) => `data: ${JSON.stringify(obj)}\n\n`;
    const sse = [
        frame({ id: "c1", object: "chat.completion.chunk", created: 1, model: "gpt", choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] }),
        frame({ id: "c1", object: "chat.completion.chunk", created: 1, model: "gpt", choices: [{ index: 0, delta: { content: text }, finish_reason: null }] }),
        frame({ id: "c1", object: "chat.completion.chunk", created: 1, model: "gpt", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 1 } }),
        `data: [DONE]\n\n`,
    ].join("");
    return new Response(sse, { status: 200 }).body!;
}

async function drainStream(ctx: ReturnType<typeof makeCtx>, text: string): Promise<string> {
    const chunks: Buffer[] = [];
    for await (const chunk of runCompressLoop(openaiSse(text), ctx, { model: "gpt", messages: [], stream: true }, { url: "http://mock", headers: {} }, createOpenaiAdapter({ model: "gpt" }))) {
        chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString("utf8");
}

test("#8920-5: streaming — the record-time tag is flushed ahead of the first text chunk", async () => {
    const reply = { append: () => {}, tool: () => {}, replace: () => {}, discard: () => {}, save: () => 1, citation: () => CITATION, mintEarly: () => CITATION, foldEarly: () => {}, anchorTag: () => null } as unknown as MockReply;
    const out = await drainStream(makeCtx("s-8920-stream", reply), "Hello");
    // The tag rides as a JSON string value, so its quotes are escaped in the frame.
    const tagFrame = JSON.stringify(CITATION);
    const tagPos = out.indexOf(tagFrame);
    const textPos = out.indexOf(JSON.stringify("Hello"));
    assert.ok(tagPos >= 0, `the record-time tag is on the wire:\n${out.slice(0, 200)}`);
    assert.ok(textPos >= 0, "the text content is on the wire");
    assert.ok(tagPos < textPos, `the tag precedes the text content (tag@${tagPos} < text@${textPos})`);
});

test("#8920-6: streaming — no tag is prepended when citation() is null (wire unchanged)", async () => {
    const reply = { append: () => {}, tool: () => {}, replace: () => {}, discard: () => {}, save: () => 1, citation: () => null, mintEarly: () => null, foldEarly: () => {}, anchorTag: () => null } as unknown as MockReply;
    const out = await drainStream(makeCtx("s-8920-stream-null", reply), "Hello");
    assert.ok(!out.includes(JSON.stringify(CITATION)), "no record-time tag when citation() is null");
    assert.ok(out.includes(JSON.stringify("Hello")), "the text content still streams");
});

// #8920-7 — the dual review flagged a "round-2 echo" bug: the client history already
// carries a record-time tag from a previous turn and the model echoes it at the head
// of its reply; the concern was the echoed copy surviving onto the wire (double tag)
// or causing an echo/record asymmetry. The adapter's tag-echo filter strips the
// echoed copy from the model prose BEFORE the loop sees it (symmetrically for both
// the record path and the wire path), so flushOut's freshly minted record-time tag is
// the only tag. This pins that: echo a DIFFERENT tag than the one citation() returns,
// assert the echoed copy never reaches the wire and exactly one record-time tag leads.
test("#8920-7: streaming — a tag the model echoes from history is stripped; exactly one record-time tag leads the wire", async () => {
    // A tag with a DIFFERENT rid than CITATION (m00006 vs m00007) so a surviving echo
    // is unambiguously detectable.
    const echoTag = '\x3cacp dir="req" tokens="41" type="text"\x3em00006\x3c/acp\x3e';
    const reply = { append: () => {}, tool: () => {}, replace: () => {}, discard: () => {}, save: () => 1, citation: () => CITATION, mintEarly: () => CITATION, foldEarly: () => {}, anchorTag: () => null } as unknown as MockReply;
    // The model emits the echoed tag (from history) followed by real content.
    const out = await drainStream(makeCtx("s-8920-stream-echo", reply), echoTag + "World");
    const tagFrame = JSON.stringify(CITATION);
    const echoFrame = JSON.stringify(echoTag);
    const occurrences = out.split(tagFrame).length - 1;
    assert.equal(occurrences, 1, `exactly one record-time tag on the wire (the echoed copy is stripped by the adapter), got ${occurrences}:\n${out.slice(0, 400)}`);
    assert.ok(!out.includes(echoFrame), `the model-echoed tag (rid ${tagRid(echoTag)}) never reaches the wire`);
    const tagPos = out.indexOf(tagFrame);
    const textPos = out.indexOf(JSON.stringify("World"));
    assert.ok(tagPos >= 0 && textPos >= 0 && tagPos < textPos, `the record-time tag leads the content (tag@${tagPos} < text@${textPos})`);
});

// --- streaming: block/item-structured wires must render the tag FIRST -------
// #8920 streaming fix: anthropic assembles content by block index and responses
// by output_index, so a fresh emitText(tag) block/item would render AFTER the
// text. The fix splices the tag into the first text delta instead. These pin it
// (the OpenAI-only #8920-5 could not catch the trailing-tag bug).

function sseStream(chunks: string[]): ReadableStream<Uint8Array> {
    const enc = new TextEncoder();
    let i = 0;
    return new ReadableStream<Uint8Array>({ pull(c) { if (i < chunks.length) c.enqueue(enc.encode(chunks[i++])); else c.close(); } });
}
const ev = (type: string, data: unknown): string => `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;

function anthropicSse(text: string): ReadableStream<Uint8Array> {
    return sseStream([
        ev("message_start", { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 2 } } }),
        ev("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
        ev("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } }),
        ev("content_block_stop", { type: "content_block_stop", index: 0 }),
        ev("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } }),
        ev("message_stop", { type: "message_stop" }),
    ]);
}

function responsesSse(text: string): ReadableStream<Uint8Array> {
    return sseStream([
        ev("response.created", { type: "response.created", response: { id: "resp_1", status: "in_progress" } }),
        ev("response.output_item.added", { type: "response.output_item.added", output_index: 0, item: { id: "msg_1", type: "message", role: "assistant", content: [] } }),
        ev("response.content_part.added", { type: "response.content_part.added", item_id: "msg_1", output_index: 0, content_index: 0, part: { type: "output_text", text: "" } }),
        ev("response.output_text.delta", { type: "response.output_text.delta", item_id: "msg_1", output_index: 0, content_index: 0, delta: text }),
        ev("response.output_text.done", { type: "response.output_text.done", item_id: "msg_1", output_index: 0, content_index: 0, text }),
        ev("response.content_part.done", { type: "response.content_part.done", item_id: "msg_1", output_index: 0, content_index: 0, part: { type: "output_text", text } }),
        ev("response.output_item.done", { type: "response.output_item.done", output_index: 0, item: { id: "msg_1", type: "message", role: "assistant", content: [{ type: "output_text", text }] } }),
        ev("response.completed", { type: "response.completed", response: { id: "resp_1", status: "completed", output: [{ id: "msg_1", type: "message", role: "assistant", content: [{ type: "output_text", text }] }] } }),
    ]);
}

async function drainWith(ctx: ReturnType<typeof makeCtx>, stream: ReadableStream<Uint8Array>, adapter: Parameters<typeof runCompressLoop>[4], body: Record<string, unknown>): Promise<string> {
    const chunks: Buffer[] = [];
    for await (const chunk of runCompressLoop(stream, ctx, body, { url: "http://mock", headers: {} }, adapter)) {
        chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString("utf8");
}

/** Parse SSE frames out of a wire string into their data payloads. */
function parseSseFrames(wire: string): Array<Record<string, unknown>> {
    const out: Array<Record<string, unknown>> = [];
    for (const frame of wire.split("\n\n")) {
        const dataLine = frame.split("\n").find((l) => l.startsWith("data:"));
        if (!dataLine) continue;
        const payload = dataLine.replace(/^data:\s?/, "");
        if (payload === "[DONE]") continue;
        try { out.push(JSON.parse(payload) as Record<string, unknown>); } catch { /* non-JSON frame */ }
    }
    return out;
}

test("#8920-8: anthropic streaming — the tag is spliced into the first text block; it renders at the head, not as a trailing block", async () => {
    const reply = { append: () => {}, tool: () => {}, replace: () => {}, discard: () => {}, save: () => 1, citation: () => CITATION, mintEarly: () => CITATION, foldEarly: () => {}, anchorTag: () => null } as unknown as MockReply;
    const out = await drainWith(makeCtx("s-8920-anthropic", reply), anthropicSse("Hello"), createAnthropicAdapter({ model: "claude" }), { model: "claude", messages: [], stream: true, max_tokens: 10 });
    const blocks = new Map<number, string>();
    for (const obj of parseSseFrames(out)) {
        const d = obj.delta as Record<string, unknown> | undefined;
        if (obj.type === "content_block_delta" && d?.type === "text_delta" && typeof d.text === "string") {
            const idx = obj.index as number;
            blocks.set(idx, (blocks.get(idx) ?? "") + d.text);
        }
    }
    assert.ok(blocks.size >= 1, `anthropic produced a text block:\n${out.slice(0, 400)}`);
    const firstIdx = Math.min(...blocks.keys());
    assert.ok(blocks.get(firstIdx)!.startsWith(CITATION), `the first text block (index ${firstIdx}) starts with the record-time tag; got ${JSON.stringify(blocks.get(firstIdx)!.slice(0, 80))}`);
    assert.equal(blocks.size, 1, `the tag is spliced into the existing block, not emitted as a new trailing block (indices: ${[...blocks.keys()].sort((a, b) => a - b).join(",")})`);
});

test("#8920-9: responses streaming — the tag is spliced into the first output_text item; it renders at the head, not as a trailing item", async () => {
    const reply = { append: () => {}, tool: () => {}, replace: () => {}, discard: () => {}, save: () => 1, citation: () => CITATION, mintEarly: () => CITATION, foldEarly: () => {}, anchorTag: () => null } as unknown as MockReply;
    const out = await drainWith(makeCtx("s-8920-responses", reply), responsesSse("Hello"), createResponsesAdapter(), { model: "gpt", messages: [], stream: true });
    const items = new Map<number, string>();
    for (const obj of parseSseFrames(out)) {
        if (obj.type === "response.output_text.delta" && typeof obj.delta === "string") {
            const idx = (obj.output_index as number) ?? 0;
            items.set(idx, (items.get(idx) ?? "") + obj.delta);
        }
    }
    assert.ok(items.size >= 1, `responses produced a text item:\n${out.slice(0, 400)}`);
    const firstIdx = Math.min(...items.keys());
    assert.ok(items.get(firstIdx)!.startsWith(CITATION), `the first text item (output_index ${firstIdx}) starts with the record-time tag; got ${JSON.stringify(items.get(firstIdx)!.slice(0, 80))}`);
    assert.equal(items.size, 1, `the tag is spliced into the existing item, not emitted as a new trailing item (output indices: ${[...items.keys()].sort((a, b) => a - b).join(",")})`);
    const frames = parseSseFrames(out);
    const event = (type: string) => frames.find((frame) => frame.type === type);
    assert.equal(event("response.output_text.done")?.text, CITATION + "Hello");
    assert.deepEqual(event("response.content_part.done")?.part, { type: "output_text", text: CITATION + "Hello" });
    const item = { id: "msg_1", type: "message", role: "assistant", content: [{ type: "output_text", text: CITATION + "Hello" }] };
    assert.deepEqual(event("response.output_item.done")?.item, item);
    assert.deepEqual((event("response.completed")?.response as { output?: unknown })?.output, [item]);
});

// --- streaming: real-time delivery (the early mint kills the end-of-turn buffer) --

// #8920-11 — the whole point of the early-mint redesign: the client must receive text
// IN REAL TIME, not wait for the whole turn. The OLD design buffered every wire frame
// in outBuffer and flushed only at a turn exit (flushOut), so a long generation sent
// the client ZERO bytes until it finished. This pins the fix: a text frame reaches the
// consumer WHILE THE STREAM IS STILL OPEN (no finish, no [DONE], no close) — the
// early-mint design yields it the moment the delta is parsed.
test("#8920-11: streaming — the first text frame reaches the consumer BEFORE the stream ends (no end-of-turn buffer)", async () => {
    const enc = new TextEncoder();
    let ctrl!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({ start(c) { ctrl = c; } });
    const reply = { append: () => {}, tool: () => {}, replace: () => {}, discard: () => {}, save: () => 1, citation: () => CITATION, mintEarly: () => CITATION, foldEarly: () => {}, anchorTag: () => null } as unknown as MockReply;
    const ctx = makeCtx("s-8920-realtime", reply);
    const it = runCompressLoop(stream, ctx, { model: "gpt", messages: [], stream: true }, { url: "http://mock", headers: {} }, createOpenaiAdapter({ model: "gpt" }))[Symbol.asyncIterator]();
    const chunkFrame = (delta: Record<string, unknown>, finish: string | null, usage?: Record<string, unknown>) =>
        enc.encode(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: "gpt", choices: [{ index: 0, delta, finish_reason: finish }], ...(usage ? { usage } : {}) })}\n\n`);
    // A race that never leaves a pending timer behind (clearTimeout on settle).
    const withTimeout = <T,>(p: Promise<T>, ms: number): Promise<T | "timeout"> => {
        let t: ReturnType<typeof setTimeout> | undefined;
        const guard = new Promise<"timeout">((r) => { t = setTimeout(() => r("timeout"), ms); });
        return Promise.race([p, guard]).finally(() => clearTimeout(t));
    };
    let sawText = false;
    try {
        // A text delta arrives and the stream STAYS OPEN — exactly like a long
        // generation mid-flight. The OLD design yields NOTHING here (it buffers every
        // frame to the turn end); the early-mint design yields the tag + text frame.
        ctrl.enqueue(chunkFrame({ content: "Hello" }, null));
        // Pull frames (bounded) until the text lands. If the loop still buffered to the
        // end of the turn, no frame ever arrives and the assert below fires.
        const deadline = Date.now() + 5000;
        while (Date.now() < deadline && !sawText) {
            const res = await withTimeout(it.next(), 1000);
            if (res === "timeout" || res.done === true) break;
            const s = (res.value as Buffer).toString("utf8");
            if (s.includes(JSON.stringify("Hello"))) sawText = true;
        }
    } finally {
        // Always finish + close the stream and drain, so the generator completes and
        // releases resources even if the assertion below fails. A finish_reason + [DONE]
        // gives a CLEAN completion (save() on the mock reply, no truncation retry).
        try {
            ctrl.enqueue(chunkFrame({}, "stop", { prompt_tokens: 5, completion_tokens: 1 }));
            ctrl.enqueue(enc.encode("data: [DONE]\n\n"));
            ctrl.close();
        } catch { /* controller may already be closed or erroring */ }
        for (let i = 0; i < 50; i++) {
            const res = await withTimeout(it.next(), 500);
            if (res === "timeout" || res.done === true) break;
        }
    }
    assert.ok(sawText, "the text frame reached the consumer while the stream was still OPEN (no end-of-turn buffer)");
});
