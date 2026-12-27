/**
 * 身份表收拢 (proposal discussions/7591, PR 7617) — the REAL-flow E2E:
 * an isolated production-shaped DB driven through the production seams,
 * the same way the 7581 dual-clock E2E drives its folds:
 *
 *   runStage0 (the lane's stage-0)  →  SessionStore facade  →  UnifiedStore
 *   recordEgressTurn @ prepare,    writeNow @ save,     real kernel fold,
 *   full process RESTART,          GC + manual archive through the facade.
 *
 * Pinned end-to-end:
 *   A. the legacy path is untouched — a non-egress session still runs the
 *      full l1 ledger path (row created, second turn echoes from it);
 *   B. an egress-on session's stage-0 is STATELESS across a restart —
 *      echo/anchor is replay math against the op log, its positions come
 *      from the message frontier (egressMessageHighWater), and NO l1 row
 *      is ever read or written for it
 *      (its convBound verdict is lane-supplied; the store lookup would
 *      hit the claim row the normal save path writes — which is exactly
 *      why the lane passes the in-memory value);
 *   C. the position frontier is the message frontier, NOT the live-view
 *      length — after a REAL kernel fold the live view is 50 rows while
 *      the frontier is 81 (system sentinel + 80 originals + the carrier). The fold's D ops shrink the STATE view (7773),
 *      but the flow is append-only and keeps every row it ever wrote, so
 *      raw MAX(rid) IS the frontier: the stateless branch must read it
 *      through egressMessageHighWater (the review-critical fix this test
 *      pins);
 *   D. the R3 latch lands on the SESSIONS row (no l1 row for the sid),
 *      survives a restart, and the operator clear releases it;
 *   F. double-latched migration state (pre-migration l1 latch +
 *      post-migration sessions latch under one key): reads are latched,
 *      one clear releases BOTH carriers (review M1, real facade);
 *   E. GC: egress-aware freshness skips the idle egress-on session whose
 *      op log is recent (its updated_at is 40 days old — pre-fix it
 *      archived here and lost the op log), the legacy twin archives;
 *      manual archive: egress-on refused, legacy proceeds.
 */

process.env.BILI_PERSIST_ZSTD = "0";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
// KDD #25: these suites assert the LEGACY table shape (l1 rows, GC, fork
// reads) while egressPlane=1 — they simulate a pre-gate DB, so force the
// full table set (the production gate would skip the 12 legacy tables on
// this fresh test database; the 7-table invariant is covered by
// tests/eg-sweep-egress-identity.test.ts).
process.env.BILI_TEST_FORCE_FULL_DDL = "1";
process.env.BILI_ROLLOUT_PLUGIN_LANE_SERVER_HISTORY = "1";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const hermetic = mkdtempSync(join(tmpdir(), "bili-identity-e2e-hermetic-"));
process.env.BILI_CONFIG_FILE = join(hermetic, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "full";

import { test } from "node:test";
import assert from "node:assert/strict";
import type { CoreMessage } from "acp-kernel";
import { createCore, createInitialState, defaultConfig, assignRefs, emptyRefMap } from "acp-kernel";
import { parseCompressInput } from "../src/compress-tool.ts";
import { applyRanges, type RewriteCtx } from "../src/stream.ts";
import { SessionStore, _setStoreForTest, _resetStoreForTest } from "../src/persist.ts";
import type { BiliMessage } from "acp-kernel/wire";
import { recordEgressTurn } from "../src/storage/egress-record.ts";
import { ingressEgressRows } from "../src/server/egress-lane-io.ts";
import { egressOpLogSource } from "../src/plugin.ts";
import { openSqliteDatabase } from "../src/storage/driver.ts";
import { egressStateView } from "../src/storage/egress-state.ts";
import { EGRESS_SYSTEM_MSGID } from "../src/storage/egress-record.ts";

type Ctx = Omit<RewriteCtx, "log"> & { log: (m: string) => void };

const MESSAGES = Array.from({ length: 80 }, (_, i) => ({
    id: `raw${i}`,
    role: (i % 2 ? "assistant" : "user") as "assistant" | "user",
    text: "lorem ipsum dolor sit amet conseq ".repeat(8) + i,
})) as unknown as CoreMessage[];

// fold m00010..m00040 (refs) = raw9..raw39 → 31 messages collapse into the
// summary; raw0..raw8 + summary + raw40..raw79 remain (50 messages).
const SPEC = () => parseCompressInput({ content: [{ startId: "m00010", endId: "m00040", summary: "the thirty-one folded messages agree to refactor the cache layer" }] }, "call-identity-consolidate-e2e");

function makeCtx(sessionId: string, messages: CoreMessage[] = MESSAGES): Ctx {
    const session = {
        id: sessionId,
        meta: { protocol: "anthropic" },
        stats: { requests: 0, tokensSaved: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, cacheSamples: 0, lastInputTokens: 0, compressCreditTokens: 0, contextTokens: 0},
        metadata: {} as Record<string, unknown>,
        state: createInitialState(),
        createdAt: Date.now(),
        lastSeen: Date.now(),
        blockContents: new Map(),
        inFlight: 0,
        persisted: false,

    };
    const ctx = {
        core: createCore(),
        config: defaultConfig(200000, { preserveRecentMessages: 5, preserveRecentTokens: 0 }),
        messages: [...messages],
        session,
        log: (_m: string) => undefined,
    } as Ctx;
    ctx.session.state.messageRefs = assignRefs(messages, { existing: emptyRefMap(), nextIndex: 0 }).map;
    return ctx;
}

/** The session record shape SessionStore.writeNow ingests (same adaptation
 *  the #3982/#7577 tests use; lastMessages = the message log). */
function persistable(ctx: Ctx, messages: CoreMessage[]): never {
    return {
        ...ctx.session,
        lastMessages: messages as never,
        lastMessagesFolded: false,
        pluginSnapshot: undefined,

    } as never;
}

type Db = ReturnType<typeof openSqliteDatabase>["db"];

function openStore(dir: string): SessionStore {
    const s = new SessionStore({ enabled: true, dir, debounceMs: 60000 });
    _setStoreForTest(s);
    return s;
}

function closeStore(store: SessionStore, dir: string, db: Db | null): void {
    _resetStoreForTest();
    store.closeQuietly();
    db?.close(); // the test's own read-only handle — must close before rmSync
    try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {
        // Windows: a SQLite handle can still be releasing asynchronously after
        // closeQuietly (EBUSY on unlink); the dir is in the OS tmpdir and is
        // transient — a cleanup failure must not fail the test.
    }
}

const bm = (id: string): BiliMessage => ({ id, role: "user", content: [{ type: "text", text: id }] } as unknown as BiliMessage);

const L1_COUNT = (db: Db, sid: string) => (db.prepare("SELECT count(*) AS n FROM l1_world WHERE sess_raw = ?").get(sid) as { n: number }).n;
const FLOW_SEQS = (db: Db, sid: string) => (db.prepare("SELECT op_seq FROM egress_flow WHERE session_id = ? ORDER BY op_seq").all(sid) as { op_seq: number }[]).map((r) => r.op_seq);
const assertDense = (seqs: number[]) => {
    for (let i = 1; i < seqs.length; i++) {
        assert.equal(seqs[i], seqs[i - 1]! + 1, `flow stays dense at op ${seqs[i]}`);
    }
};

test("A: a legacy (non-egress) session still runs the full l1 path — byte-identical discipline", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bili-identity-e2e-"));
    let store = openStore(dir);
    let db: Db | null = null;
    const vd = () => { if (db === null) db = openSqliteDatabase(join(dir, "index.db")).db; return db; };
    try {
        const sid = "sess-legacy-e2e";
        const ctx = makeCtx(sid, [bm("l1"), bm("l2"), bm("l3"), bm("l4"), bm("l5")]);
        await store.writeNow(persistable(ctx, ctx.messages));

        const u = () => store.egressOpLogStore();
        const d1 = u()!.snapStage0(sid, ["l1", "l2", "l3", "l4", "l5"]);
        assert.equal(d1.decision.mode, "issue", "first turn issues the cursor (legacy verdict vocabulary)");
        assert.equal(L1_COUNT(vd(), sid), 1, "the l1 ledger row landed (legacy path intact)");
        assert.equal(FLOW_SEQS(vd(), sid).length, 0, "no egress flow row for a non-egress session");

        const d2 = u()!.snapStage0(sid, ["l1", "l2", "l3", "l4", "l5"]);
        assert.equal(d2.decision.mode, "echo", "second turn echoes from the l1 ledger");
        assert.equal(d2.decision.replay, true);
    } finally {
        closeStore(store, dir, db);
    }
});


test("B: an egress-on session runs a STATELESS stage-0 — no l1 row ever, across a restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bili-identity-e2e-"));
    let store = openStore(dir);
    let db: Db | null = null;
    const vd = () => { if (db === null) db = openSqliteDatabase(join(dir, "index.db")).db; return db; };
    const ids = ["m1", "m2", "m3", "m4", "m5"];
    const msgs = ids.map(bm);
    try {
        const sid = "sess-egress-convbound";
        const ctx = makeCtx(sid, msgs);
        ctx.session.metadata["egressAuthority"] = true;
        ctx.session.metadata["pluginAgent"] = "claude";
        const ustore = () => store.egressOpLogStore();

        // turn 1 prepare: NO flow row exists yet and the egress save path is
        // index-only (the op log, not a sessions row, is what marks the
        // session egress-on) — so the FIRST turn runs the legacy path and
        // leaves one dormant l1 row; stateless-ness starts at turn 2.
        const d1 = ustore()!.snapStage0(sid, [...ids]);
        assert.equal(d1.decision.mode, "issue", "turn 1 is still the legacy path — the flag is not durable yet");
        assert.equal(L1_COUNT(vd(), sid), 1, "the turn-1 legacy l1 row (dormant — never routed again once the flow row exists)");

        // turn 1 save: the op log lands
        const row1 = recordEgressTurn({ store: ustore()!, sessionId: sid, prev: undefined, conversation: msgs as unknown as CoreMessage[], systemText: "sys", nowMs: 1_000_000 });
        assert.equal(row1.length, 6, "system row + 5 messages");
        await store.writeNow(persistable(ctx, ctx.messages));

        // turn 2: echo — the same 5 ids are all in the flow, now STATELESS
        const d2 = ustore()!.snapStage0(sid, [...ids]);
        assert.equal(d2.decision.mode, "echo", "the egress verdict is replay math, not ledger math");
        assert.equal(d2.decision.replay, true);
        assert.equal(d2.decision.window.maxPos, 5, "frontier = MAX(rid): the system row is sentinel 0, the 5 messages rids 1..5");

        // turn 3: grown array — the new id lands AT the frontier, past it.
        // The conversation is the PRODUCTION echo shape: an egress-on session
        // swaps every paired slot to the ledger-recorded bytes before the
        // kernel and the record leg ever see them (ruling 7439-5), so turn 3
        // resends turn 1's rows exactly as recorded — citation-tagged text
        // (stampEgressOpCitations) — plus the fresh id. The tagged rows bind
        // BY RID (the declaredRid fallback of #8908's rid-only binding) and
        // turn 3 adds exactly one row. A bare client-id resend (no tag, no
        // rid) cannot bind post-#9298 and re-mints every row — a shape the
        // record leg never sees on this branch (the swap replaces it first).
        const echoed = row1.filter((r) => r.msgid !== EGRESS_SYSTEM_MSGID).map((r) => JSON.parse(r.bytes) as BiliMessage);
        const msgs3 = [...echoed, bm("m6")];
        const d3 = ustore()!.snapStage0(sid, [...ids, "m6"]);
        assert.equal(d3.decision.mode, "anchor");
        assert.deepEqual(d3.decision.newIdPos, [{ id: "m6", pos: 6 }], "the new id's position comes from MAX(rid)");
        assert.equal(d3.decision.window.maxPos, 6);
        const row3 = recordEgressTurn({ store: ustore()!, sessionId: sid, prev: row1, conversation: msgs3 as unknown as CoreMessage[], systemText: "sys", nowMs: 1_005_000 });
        assert.equal(row3.length, 7);
        await store.writeNow(persistable(ctx, msgs3));

        // stateless from turn 2 on, pinned on the raw rows
        assert.equal(L1_COUNT(vd(), sid), 1, "still exactly the dormant turn-1 row — no l1 row ever moves again");
        assertDense(FLOW_SEQS(vd(), sid));
        assert.equal(FLOW_SEQS(vd(), sid).length, 7, "6 I-rows (turn 1) + 1 (turn 3)");
        assert.equal(egressStateView(vd(), sid).length, 7, "system row + 6 live messages");

        // ---- RESTART: the verdict survives with no ledger to read -------
        await store.closeQuietly();
        _resetStoreForTest();
        store = openStore(dir);
        assert.ok(await store.waitForReplicas(5000), "unified store ready after restart");
        assert.equal(await store.loadAsync(sid), null, "by design on this branch (#7474 P2): an egress-on session lands NO sessions row — the op log is the only authority; nothing to load");
        const d4 = store.egressOpLogStore()!.snapStage0(sid, [...ids, "m6"]);
        assert.equal(d4.decision.mode, "echo", "echo after restart — the op log is the authority");
        assert.equal(d4.decision.window.maxPos, 6);
        assert.equal(L1_COUNT(vd(), sid), 1, "still just the dormant turn-1 row");
        assert.equal(store.egressOpLogStore()!.snapR3Latched(sid), false, "not latched");
    } finally {
        closeStore(store, dir, db);
    }
});

test("C: after a REAL kernel fold the position frontier is MAX(rid), not the live-view length", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bili-identity-e2e-"));
    let store = openStore(dir);
    let db: Db | null = null;
    const vd = () => { if (db === null) db = openSqliteDatabase(join(dir, "index.db")).db; return db; };
    try {
        const sid = "sess-egress-fold";
        const ctx = makeCtx(sid);
        ctx.session.metadata["egressAuthority"] = true;
        ctx.session.metadata["pluginAgent"] = "claude";
        await store.writeNow(persistable(ctx, ctx.messages));
        const ustore = () => store.egressOpLogStore();

        // Production-shaped turn 1: the serve pipeline stamps the conversation
        // BEFORE the kernel sees it (ingressEgressRows: rid mint + r<rid>
        // re-key + ledgerSeq stamp — id-less rows are the wire shape, the
        // codec mints no id for them), the kernel runs on the stamped view and
        // the record leg records THAT stamped view. This is the only shape the
        // fold booking path works in: egressOpLogSource replays the flow keyed
        // by the kernel's r<rid> refs, and the ledger bytes must carry the
        // r<rid> ids for the fold's survivor bytes to compare equal (id churn
        // would book a U per survivor — the delta path freezes those).
        const wireMsgs = ctx.messages.map((m) => ({ ...m, id: "" })) as unknown as BiliMessage[];
        const stamped = ingressEgressRows(ustore() as never, sid, wireMsgs as never, "sys", {});
        ctx.session.state = createInitialState();
        const t1 = ctx.core.processTurn({ messages: stamped as never, state: ctx.session.state, config: ctx.config, tokenCount: 6000, tokenCountSource: "usage" });
        ctx.session.state = t1.state;

        const row1 = recordEgressTurn({ store: ustore()!, sessionId: sid, prev: undefined, conversation: stamped as never, systemText: "sys", nowMs: 1_000_000 });
        assert.equal(row1.length, 81, "system + 80");
        await store.writeNow(persistable(ctx, stamped as unknown as CoreMessage[]));

        // foldSrc through the REAL egressOpLogSource — the production fold
        // input (#8887): the dense op-log replay with the structured rid baked
        // at source (stampFlowNumbers), the compress tool folds THIS, never a
        // raw client resend.
        const foldSrc = egressOpLogSource(ctx.session as never);
        assert.ok(foldSrc !== null && foldSrc.length === 80, "foldSrc = the dense 80-row conversation");
        ctx.messages = foldSrc;

        // the real fold: applyRanges puts the block in the kernel state (the
        // coverage ranges are proven from the ledgerSeq stamps — #9120) AND
        // books it into the egress op-log (#9501's bookEgressCompressFold
        // chokepoint — the D-run retiring the covered rows + the summary I).
        // The kernel-side computeFoldDelta below is asserted for shape only;
        // the ledger is NOT re-booked by hand (that double-book is #9553).
        // #8908 removed D from the normal record path — a plain recordEgressTurn
        // can never retire rows, so only the fold booker emits the D.
        const res = applyRanges(SPEC(), ctx);
        assert.equal(res.outcome, "applied", `real fold expected, got: ${(res.text ?? "").slice(0, 200)}`);
        const foldDelta = ctx.core.computeFoldDelta({
            messages: foldSrc,
            state: ctx.session.state,
            config: { ...ctx.config, egressPlaneOn: true },
            tokenCount: 6000,
            renderTags: "none",
        });
        ctx.session.state = foldDelta.state;
        assert.equal(foldDelta.deletedIds.length, 31, "the covered 31 ids retire");
        assert.equal(foldDelta.inserted.length, 1, "the summary carrier lands");
        const folded = ctx.core.processTurn({
            messages: foldSrc,
            state: ctx.session.state,
            config: ctx.config,
            tokenCount: 6000,
            tokenCountSource: "usage",
        }).messages;
        assert.equal(folded.length, 50, "80 - 31 + 1 summary");

        // #9553: applyRanges already booked the fold (see above) — read the booked
        // view. The former manual recordEgressFoldDelta double-booked it, so the
        // append-only flow kept a second D+I pair and the fingerprint assert below
        // died on [I x81, D, I, D, I] instead of [I x81, D, I].
        const row2 = ustore()!.egressStateView(sid);
        // #9570: the fold now also books the compress RECEIPT (a res row) so the
        // next turn's incremental seed carries the tool-call + result pair — one
        // extra live row over the pre-#9570 "system + 50 folded".
        assert.equal(row2.length, 52, "system + 50 folded + the #9570 booked receipt");
        await store.writeNow(persistable(ctx, folded));

        // the split this test pins: the live view SHRANK, the frontier did not.
        // The flow is append-only (#7439/7773): the fold's D ops trim the
        // STATE rows of the covered messages, but the flow keeps every row it
        // ever wrote, so raw MAX(rid) IS the frontier.
        const view = egressStateView(vd(), sid);
        assert.equal(view.length, 52, "system row + the folded 50 + the #9570 booked receipt — the live view SHRANK");
        const flowTypes = (vd().prepare("SELECT row_type FROM egress_flow WHERE session_id = ? ORDER BY op_seq").all(sid) as { row_type: string }[]).map((r) => r.row_type);
        // the flow keeps everything (append-only, #7439): turn 1's 81 I rows
        // intact, then the fold's ops (the -D range for the covered originals,
        // the -I summary). The 49 survivors' re-render drift is FROZEN by the
        // 2026-12-16 no-U ruling (the record-only freeze drops it before the
        // diff — a U row in the egress table is an error), so there are no
        // U re-render rows. The STATE table in contrast holds the materialized
        // live view (7773).
        // #9570: the fold's delta now ends with TWO I rows — the summary carrier
        // then the booked compress receipt (appended after it, so it lands at the
        // top of the rid frontier where the #9076 anchor names it).
        const expectedFlowTypes = [...Array(81).fill("I"), "D", "I", "I"] as string[];
        assert.deepEqual(flowTypes, expectedFlowTypes, "the flow keeps everything (append-only, #7439): turn 1's 81 I rows, then the fold's ops (1 D for the covered range, 1 I summary, 1 I #9570 receipt) — survivor re-renders are frozen, no U rows — the state plane is materialized, no base row");
        const stateRows = (vd().prepare("SELECT COUNT(*) AS n FROM egress_state WHERE session_id = ?").get(sid) as { n: number }).n;
        assert.equal(stateRows, 52, "the state table is the materialized live view (7773) — 52 live rows (incl. the #9570 receipt), no op copies, no base row");
        const highWater = (vd().prepare("SELECT COALESCE(MAX(rid), 0) AS m FROM egress_flow WHERE session_id = ?").get(sid) as { m: number }).m;
        assert.equal(highWater, 82, "the system row is sentinel 0, the 80 originals rids 1..80, the fold's summary I-row 81, the #9570 receipt I-row 82 — the flow's MAX(rid) IS the frontier");

        // a steady-state turn echoing three LIVE ids: the verdict carries the
        // FRONTIER as maxPos. This computed 0 the turn right after every fold
        // under the pruned-flow build (raw MAX(rid) with nothing left
        // above the floor) — under the append-only flow it is the max rid
        // of the retained rows, and under the live-length math it would say 50.
        // The echoed ids are the BYTES ids, not the msgid column: an id-less
        // wire client's rows carry server r<rid> stamps whose stored msgid is
        // demoted to "" (egress-record.ts Path A — the r-root IS the
        // identity), and the pin ledger reads the bytes id back out (store.ts
        // egressRowPinId) — the served conversation the client echoes carries
        // exactly those ids (rebuildCoreFromLog serves bytes verbatim).
        const tail = view
            .filter((r) => r.msgid !== EGRESS_SYSTEM_MSGID)
            .slice(-3)
            .map((r) => (JSON.parse(r.bytes) as { id: string }).id);
        const d = store.egressOpLogStore()!.snapStage0(sid, tail);
        assert.equal(d.decision.mode, "echo", "the live tail is all in the flow — echo");
        assert.equal(d.decision.window.maxPos, 82, "maxPos = 82 (the base highWater — the #9570 receipt is the top rid) — NOT 0 (raw MAX(rid) post-compaction) and NOT 52 (the live count)");
    } finally {
        closeStore(store, dir, db);
    }
});


test("F: double-latched migration state — one clear releases BOTH carriers (review M1)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bili-identity-e2e-"));
    const store = openStore(dir);
    let db: Db | null = null;
    const vd = () => { if (db === null) db = openSqliteDatabase(join(dir, "index.db")).db; return db; };
    const sid = "sess-double-latched";
    try {
        const ctx = makeCtx(sid, [bm("x")]);
        ctx.session.metadata["egressAuthority"] = true;
        await store.writeNow(persistable(ctx, ctx.messages));
        // pre-migration latch (l1 placeholder row), then the post-migration
        // re-latch lands on the sessions row — same raw key, both set
        vd().prepare("INSERT INTO l1_world (sess_raw, ledger_id, witness_probe, issued_at, r3_latched_at) VALUES (?, ?, '', ?, ?)")
            .run(sid, sid, 1_000_000, 1_000_000);
        store.snapR3Latch(sid);
        assert.equal((vd().prepare("SELECT r3_latched_at FROM l1_world WHERE sess_raw = ?").get(sid) as { r3_latched_at: number | null }).r3_latched_at, 1_000_000, "legacy carrier holds its latch");
        assert.ok((vd().prepare("SELECT r3_latched_at FROM sessions WHERE session_id = ?").get(sid) as { r3_latched_at: number | null }).r3_latched_at != null, "sessions carrier holds its latch");
        assert.equal(store.snapR3Latched(sid), true, "read: latched");

        const cleared = store.snapR3LatchClear(sid);
        assert.equal(cleared, sid, "the clear reports a release (the sessions carrier hit)");
        assert.equal(store.snapR3Latched(sid), false, "the legacy READ-FALLBACK did not re-latch the session");
        assert.equal((vd().prepare("SELECT r3_latched_at FROM l1_world WHERE sess_raw = ?").get(sid) as { r3_latched_at: number | null }).r3_latched_at, null, "the l1 carrier was cleared too");
    } finally {
        closeStore(store, dir, db);
    }
});

test("E: GC and manual archive — the idle egress-on session with a recent op log survives; the legacy twin archives", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bili-identity-e2e-"));
    const store = openStore(dir);
    let db: Db | null = null;
    const vd = () => { if (db === null) db = openSqliteDatabase(join(dir, "index.db")).db; return db; };
    const now = Date.now();
    const OLD = now - 40 * 86_400_000;
    try {
        await store.waitForReplicas(5000);
        const eSid = "sess-egress-idle";
        const lSid = "sess-legacy-idle";
        const mSid = "sess-legacy-manual";
        const ustore = () => store.egressOpLogStore();
        assert.ok(ustore(), "unified store ready");
        // idle egress-on: the sessions row is 40 days old, the OP LOG is fresh
        vd().prepare("INSERT INTO sessions (session_id, created_at, updated_at, metadata_json) VALUES (?, ?, ?, ?)").run(eSid, OLD, OLD, JSON.stringify({ egressAuthority: true }));
        recordEgressTurn({ store: ustore()!, sessionId: eSid, prev: undefined, conversation: [bm("e1")] as unknown as CoreMessage[], systemText: "sys", nowMs: now });
        // legacy twins: 40 days old, no op log, a couple of content rows each
        const contentHash = (s: string) => {
            const bytes = Buffer.from(`${s} body`);
            vd().prepare("INSERT INTO content (hash, byte_len, refcount, algo, bytes) VALUES (?, ?, 2, 'sha256', ?)").run(s, bytes.length, bytes);
            return s;
        };
        // the age-sweep victim is 40 days old; the manual-archive twin is
        // fresh (it must survive the sweep to be archived by hand below)
        for (const s of [lSid, mSid]) {
            const ts = s === mSid ? now : OLD;
            vd().prepare("INSERT INTO sessions (session_id, created_at, updated_at, metadata_json) VALUES (?, ?, ?, ?)").run(s, ts, ts, JSON.stringify({}));
            contentHash(s);
            vd().prepare("INSERT INTO messages (session_id, seq, msg_id, ref, ref_num, role, kind, content_hash, ts) VALUES (?, 1, ?, 'r1', 1, 'user', 'text', ?, ?)").run(s, `${s}-m1`, s, now);
        }

        // ---- the age sweep (GC) ------------------------------------------
        const gc = store.unifiedGc({ archiveAfterDays: 30 });
        assert.ok(gc, "unified gc available");
        assert.equal(gc.archived, 1, "exactly the legacy twin archived");
        const status = (s: string) => (vd().prepare("SELECT status FROM sessions WHERE session_id = ?").get(s) as { status: string }).status;
        assert.equal(status(lSid), "archived", "legacy twin archived by the age sweep");
        assert.equal(status(eSid), "active", "the egress-on session survived — freshness = the op log (its updated_at alone would have archived it pre-fix)");
        assert.equal((vd().prepare("SELECT count(*) AS n FROM egress_flow WHERE session_id = ?").get(eSid) as { n: number }).n, 2, "its op log is intact");

        // ---- manual archive (bili sessions archive) -----------------------
        const refused = store.unifiedArchiveSession(eSid);
        assert.equal(refused?.ok, false, "manual archive refuses the egress-on session");
        assert.match(refused?.reason ?? "", /egress-on/, "the reason names the missing op-log export");
        assert.equal(status(eSid), "active", "the refusal left the session untouched");
        const ok = store.unifiedArchiveSession(mSid);
        assert.ok(ok?.ok, "manual archive proceeds for the legacy session");
    } finally {
        closeStore(store, dir, db);
    }
});
