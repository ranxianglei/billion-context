/**
 * #8378: web content hydration for egress-plane sessions — the 7-table
 * (KDD #25 / #7474) owner layout in which NO messages table exists at all:
 *
 *  1. messageContentByMsgIds reads the bytes from the egress_flow I/U rows
 *     (last-write-wins per (msgid, part ordinal)); the fold's RANGE D rows
 *     carry no msgid and never hide an I row (pruned ≠ gone, #4738), while a
 *     per-message D row excludes the key (a real delete). Part-suffixed wire
 *     ids (elem#pN, #8098) decode to the (msgid, part_num) the flow stores.
 *  2. The restart's viewFor rebuilds session.blockContents from the
 *     egress_block_state payload's one/full JSON — the web block-content tab
 *     and messageLeaves' snapshot fallback work without a resident window.
 *  3. End to end: buildSessionDetail / buildBlockContent / buildMessageContent
 *     on a RESTARTED session hydrate the block's direct messages even though
 *     the resident window cannot carry them (the owner's "该消息已不在会话里"
 *     wall of missing leaves).
 */

process.env.BILI_PERSIST_ZSTD = "0";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
// The owner's real layout (#7474): unified full + the 7-table egress DDL —
// NO BILI_TEST_FORCE_FULL_DDL, so no messages table exists to fall back to.
process.env.BILI_STORAGE_UNIFIED = "full";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const hermetic = mkdtempSync(join(tmpdir(), "bili-eg-web-hydration-hermetic-"));
process.env.BILI_CONFIG_FILE = join(hermetic, "no-config.json");

import { test } from "node:test";
import assert from "node:assert/strict";
import { createInitialState, assignRefs, emptyRefMap, type CoreMessage } from "acp-kernel";
import type { BiliMessage } from "acp-kernel/wire";
import { SessionStore, _setStoreForTest, _resetStoreForTest } from "../src/persist.ts";
import { recordEgressTurn } from "../src/storage/egress-record.ts";
import { planEgressTurn } from "../src/server/egress-turn-planner.ts";
import { openSqliteDatabase, type SqliteDatabase } from "../src/storage/driver.ts";
import type { EgressBlockOp, EgressBlockSnapshot } from "../src/storage/egress-block.ts";
import { buildBlockContent, buildEgressFlowOp, buildEgressFlowPage, buildEgressFlowPageBefore, buildMessageContent, buildSessionDetail } from "../src/web/sessions-data.ts";

type Db = SqliteDatabase;

// Core-shape messages (what recordEgressTurn serializes: bytes = the FINAL
// core JSON {id, role, contentType, text}) — the wire/BiliMessage shape has no
// top-level text and would store empty bodies.
const bm = (id: string): BiliMessage => ({ id, role: "user", contentType: "text", text: id } as unknown as BiliMessage);

function makeSession(sessionId: string, messages: BiliMessage[]): object {
    const state = createInitialState();
    state.messageRefs = assignRefs(messages as unknown as CoreMessage[], { existing: emptyRefMap(), nextIndex: 0 }).map;
    return {
        id: sessionId,
        meta: { protocol: "anthropic" },
        stats: { requests: 0, tokensSaved: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, cacheSamples: 0, lastInputTokens: 0, compressCreditTokens: 0, contextTokens: 0},
        metadata: {} as Record<string, unknown>,
        state,
        createdAt: Date.now(),
        lastSeen: Date.now(),
        blockContents: new Map(),
        inFlight: 0,
        persisted: false,

    };
}

/** The session record shape SessionStore.writeNow ingests. */
function persistable(session: object, messages: BiliMessage[]): never {
    return {
        ...session,
        lastMessages: messages as never,
        lastMessagesFolded: false,
        pluginSnapshot: undefined,

    } as never;
}

const FULL_TEXT = "[user]\nm00004 — archived turn body\n\n[user]\nm00005 — archived turn body";

const SNAPSHOT: EgressBlockSnapshot = {
    tier: 1,
    coveredRanges: [{ start: 4, end: 5 }],
    supersedesBlockId: null,
    active: true,
    reaped: false,
    one: null,
    full: JSON.stringify({ text: FULL_TEXT, count: 2 }),
    summaryText: "archived turn (part 1)",
    runId: "run-1",
    directMessageIds: ["u4", "u5"],
    effectiveMessageIds: ["u4", "u5"],
    directBlockIds: [],
    compressedTokens: 1000,
    createdAt: 1_700_000_000_000,
    survivedCount: 0,
    generation: 1,
};

test("#8378: egress sessions hydrate web message + block content from the op log and the block ledger", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bili-eg-web-hydration-"));
    let store: SessionStore = new SessionStore({ enabled: true, dir, debounceMs: 60000 });
    _setStoreForTest(store);
    let db: Db | null = null;
    const vd = (): Db => { if (db === null) db = openSqliteDatabase(join(dir, "index.db")).db; return db; };
    try {
        const sid = "sess-eg-web-hydration";
        const ids = ["u1", "u2", "u3", "u4", "u5"];
        const msgs = ids.map(bm);
        const session = makeSession(sid, msgs);
        // A NORMAL (pre-arm) save: the sessions row that makes the session loadable.
        // The record carries NO resident window (lastMessages: []) — the owner's
        // exact shape after a restart: the refs and the blocks load, but the
        // message bytes must come from the op log, never be guessed.
        await store.writeNow(persistable(session, []));

        // The plane records the turn — system sentinel rid 0, u1..u5 rids 1..5.
        const u = store.egressOpLogStore();
        assert.ok(u, "the egress op-log store exists on the unified sidecar");
        const rows = recordEgressTurn(planEgressTurn({ store: u!, sessionId: sid, prev: undefined, conversation: msgs as unknown as CoreMessage[], systemText: "sys", nowMs: 1_000_000 }));
        assert.equal(rows.length, 6, "system row + 5 messages");

        // The block ledger: one folded block over u4/u5 with its content snapshot.
        const ops: EgressBlockOp[] = [{ type: "I", blockId: "b1", snapshot: SNAPSHOT }];
        u!.egressBlockAppendOps(sid, ops, null, 1_000_001);

        // ---- 1. messageContentByMsgIds serves the flow bytes ----------------
        const got = store.unifiedMessageContentByIds(sid, ["u4", "u5"]);
        assert.ok(got !== null, "the unified store answers content lookups");
        assert.equal(got!.length, 2, "both direct messages resolve");
        const byId = new Map(got!.map((r) => [r.msgId, r]));
        assert.equal(byId.get("u4")!.role, "user");
        assert.equal((JSON.parse(byId.get("u4")!.content) as { id?: string }).id, "u4", "the bytes ARE the stored message");
        assert.deepEqual(store.unifiedMessageContentByIds(sid, ["nope"]), [], "unknown ids come back absent");

        // Part-suffixed wire ids decode (#8098): x#p2 → (msgid x, part_num 2);
        // the bare element id has NO head row and stays absent.
        const xBytes = JSON.stringify({ id: "alpha", role: "assistant", contentType: "text", text: "part two", wireIndex: 900, ts: 1 });
        vd().prepare("INSERT INTO egress_flow (session_id, op_seq, row_type, rid, msgid, part_num, type, payload, bytes, created_at) VALUES (?, ?, 'I', 900, 'alpha', 2, 'text', '{}', ?, 1700000000000)").run(sid, 900, xBytes);
        const partRows = store.unifiedMessageContentByIds(sid, ["alpha#p2"]);
        assert.equal(partRows!.length, 1, "the part row resolves through its wire id");
        assert.equal((JSON.parse(partRows![0]!.content) as { text?: string }).text, "part two");
        assert.deepEqual(store.unifiedMessageContentByIds(sid, ["alpha"]), [], "no head row — the bare id stays absent");

        // A per-message D row is a REAL delete — it excludes the key...
        vd().prepare("INSERT INTO egress_flow (session_id, op_seq, row_type, rid, msgid, part_num, type, payload, bytes, created_at) VALUES (?, ?, 'D', 3, 'u3', NULL, NULL, '{}', NULL, 1700000000001)").run(sid, 901);
        assert.deepEqual(store.unifiedMessageContentByIds(sid, ["u3"]), [], "a real delete excludes the message");
        // ...while the fold's RANGE D rows carry no msgid and never hide an I row.
        vd().prepare("INSERT INTO egress_flow (session_id, op_seq, row_type, rid, msgid, part_num, type, payload, bytes, created_at) VALUES (?, ?, 'D', NULL, NULL, NULL, NULL, '{\"start\":1,\"end\":3}', NULL, 1700000000002)").run(sid, 902);
        assert.equal(store.unifiedMessageContentByIds(sid, ["u4"])!.length, 1, "fold range-D never hides a folded message");

        // ---- 2. RESTART: the cold load rebuilds blockContents --------------
        await store.closeQuietly();
        _resetStoreForTest();
        store = new SessionStore({ enabled: true, dir, debounceMs: 60000 });
        _setStoreForTest(store);
        assert.ok(await store.waitForReplicas(5000), "unified store ready after restart");

        const loaded = await store.loadAsync(sid);
        assert.ok(loaded !== null, "the session loads from the egress tables alone");
        const lstate = (loaded as unknown as { state?: { messageRefs?: { byRaw?: Record<string, string> }; blocks?: { blockId: string }[] } }).state;
        assert.equal(lstate?.messageRefs?.byRaw?.["u4"], "m00004", "the rid citation space is rebuilt");
        assert.equal(lstate?.blocks?.length, 1);
        assert.equal(lstate?.blocks?.[0]?.blockId, "b1");
        const contents = (loaded as unknown as { blockContents?: Map<string, { one: unknown; full: { text?: string } }> }).blockContents;
        const bc = contents?.get("b1");
        assert.ok(bc, "blockContents is rebuilt from egress_block_state (#8378)");
        assert.equal(bc!.full.text, FULL_TEXT, "the frozen full snapshot survives the restart");
        assert.equal(bc!.one, null, "one stays null when the ledger row carries none");

        // ---- 3. the web reads hydrate — no "missing" leaves ----------------
        const detail = await buildSessionDetail(sid);
        assert.ok(detail !== null, "the web detail renders for the egress session");
        const bd = detail!.blockDetails[0];
        assert.equal(bd.blockId, "b1");
        assert.deepEqual(bd.directMessageRefs, ["m00004", "m00005"], "direct refs resolve through the rebuilt ledger");
        assert.equal(bd.directMessages.length, 2);
        for (const leaf of bd.directMessages) {
            assert.notEqual(leaf.missing, true, `leaf ${leaf.ref} must hydrate, not go missing (#8378)`);
            assert.ok(leaf.preview && leaf.preview.length > 0, `leaf ${leaf.ref} carries a preview`);
            assert.ok(!leaf.preview.startsWith("{"), `leaf ${leaf.ref} previews the message TEXT, not raw JSON`);
            assert.ok(leaf.preview.includes(leaf.ref === "m00004" ? "u4" : "u5"), `leaf ${leaf.ref} previews its own message`);
            assert.equal(leaf.role, "user");
        }

        const content = await buildBlockContent(sid, "b1", "full");
        assert.ok(content.ok, "the block-content tab resolves from the rebuilt blockContents");
        if (content.ok) assert.ok(content.text.includes("archived turn body"), "the tab serves the frozen text");

        const msg = await buildMessageContent(sid, "m00004");
        assert.ok(msg.ok, "the per-message endpoint hydrates from the flow bytes");
        if (msg.ok) assert.ok(msg.text.includes("u4"), "the message text is served");
    } finally {
        _resetStoreForTest();
        store.closeQuietly();
        try { (db as { close(): void } | null)?.close(); } catch { /* best-effort */ }
        try {
            rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
        } catch {
            // transient OS tmpdir — a cleanup failure must not fail the test.
        }
    }
});

test("#9013: a U flow row (NULL msgid) resolves web content by RID — and a reminted id resolves through the bytes-id index", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bili-eg-web-9013-"));
    let store: SessionStore = new SessionStore({ enabled: true, dir, debounceMs: 60000 });
    _setStoreForTest(store);
    let db: Db | null = null;
    const vd = (): Db => { if (db === null) db = openSqliteDatabase(join(dir, "index.db")).db; return db; };
    try {
        const sid = "sess-eg-web-9013";
        const msgs = [bm("u1")];
        const session = makeSession(sid, msgs);
        await store.writeNow(persistable(session, []));
        const u = store.egressOpLogStore();
        assert.ok(u, "the egress op-log store exists");
        recordEgressTurn(planEgressTurn({ store: u!, sessionId: sid, prev: undefined, conversation: msgs as unknown as CoreMessage[], systemText: "sys", nowMs: 1_000_000 }));
        // The birth I row: rid 1, msgid "u1", text "u1". A U flow row carries NO
        // msgid (#9013) — it addresses the row by rid. The web lookup must
        // resolve it by RID, not by msgid (agent A's regression: a NULL-msgid U
        // never matched msgid IN (...), so the UI served the stale I bytes).
        const uBytes = JSON.stringify({ id: "u1", role: "user", contentType: "text", text: "u1-edited" });
        vd().prepare("INSERT INTO egress_flow (session_id, op_seq, row_type, rid, msgid, part_num, type, payload, bytes, created_at) VALUES (?, ?, 'U', 1, NULL, NULL, 'text', '{}', ?, 1700000000003)").run(sid, 903, uBytes);
        const edited = store.unifiedMessageContentByIds(sid, ["u1"]);
        assert.equal(edited!.length, 1, "the rid-addressed U resolves the message");
        assert.equal((JSON.parse(edited![0]!.content) as { text?: string }).text, "u1-edited", "the U's bytes win over the I birth bytes");
        // A fork remint: another U on rid 1 whose bytes carry a NEW id. The
        // reminted id has no I row of its own — the lookup must find it through
        // the id inside the U's bytes (the bytes-id index, pass 3).
        const forkBytes = JSON.stringify({ id: "child-u1", role: "user", contentType: "text", text: "u1-forked" });
        vd().prepare("INSERT INTO egress_flow (session_id, op_seq, row_type, rid, msgid, part_num, type, payload, bytes, created_at) VALUES (?, ?, 'U', 1, NULL, NULL, 'text', '{}', ?, 1700000000004)").run(sid, 904, forkBytes);
        const forked = store.unifiedMessageContentByIds(sid, ["child-u1"]);
        assert.equal(forked!.length, 1, "the reminted id resolves through the U bytes-id index");
        assert.equal((JSON.parse(forked![0]!.content) as { text?: string }).text, "u1-forked");
        // Last-write-wins on the rid: the birth id "u1" now serves the latest U.
        const latest = store.unifiedMessageContentByIds(sid, ["u1"]);
        assert.equal((JSON.parse(latest![0]!.content) as { text?: string }).text, "u1-forked", "the rid serves the latest U's bytes");
    } finally {
        _resetStoreForTest();
        store.closeQuietly();
        try { (db as { close(): void } | null)?.close(); } catch { /* best-effort */ }
        try {
            rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
        } catch {
            // transient OS tmpdir — a cleanup failure must not fail the test.
        }
    }
});

test("#9841: the handoff tab lists egress_state messages by m-number — originals load on click", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bili-eg-web-handoff-"));
    let store: SessionStore = new SessionStore({ enabled: true, dir, debounceMs: 60000 });
    _setStoreForTest(store);
    try {
        const sid = "sess-eg-web-handoff";
        const ids = ["u1", "u2", "u3", "u4", "u5"];
        const msgs = ids.map(bm);
        const session = makeSession(sid, msgs);
        // The owner's restart shape: NO resident window — the handoff list can
        // only come from the egress_state table, never from lastMessages.
        await store.writeNow(persistable(session, []));
        const u = store.egressOpLogStore();
        assert.ok(u, "the egress op-log store exists on the unified sidecar");
        // The plane records the turn — system sentinel rid 0, the tools head
        // row (rid -1, #9801) and u1..u5 rids 1..5. Owner ask (2027-01-01):
        // the head rows are the handoff's BASE messages too — they list with
        // the m00000 / m-00001 refs instead of being skipped.
        recordEgressTurn(planEgressTurn({ store: u!, sessionId: sid, prev: undefined, conversation: msgs as unknown as CoreMessage[], systemText: "sys", toolsInput: '[{"name":"shell","description":"run a shell command"}]', nowMs: 1_000_000 }));

        const detail = await buildSessionDetail(sid);
        assert.ok(detail !== null, "the web detail renders for the egress session");
        const rows = detail!.handoffMsgs;
        assert.ok(Array.isArray(rows), "the egress session hands off through the message list");
        assert.equal(rows!.length, 7, "the head rows (system rid 0, tools rid -1) are base messages too");
        assert.deepEqual(rows!.map((r) => r.ref), ["m00000", "m-00001", "m00001", "m00002", "m00003", "m00004", "m00005"], "refs in pos order — the head rows keep their reserved numbers");
        assert.equal(rows![0]!.role, "system", "the system prompt row carries its role");
        const sysPrev = rows![0]!.preview;
        assert.ok(sysPrev !== undefined && sysPrev.includes("sys"), "the system prompt previews its text");
        assert.equal(rows![1]!.ref, "m-00001", "the tools declaration keeps its negative number");
        assert.equal(rows![1]!.role, "tools", "the tools row's content type is its badge");
        const toolsPrev = rows![1]!.preview;
        assert.ok(toolsPrev !== undefined && toolsPrev.includes("shell"), "the tools row previews its tool names");
        for (let i = 0; i < 5; i++) {
            assert.equal(rows![i + 2]!.role, "user", `row ${i + 3} carries its role`);
            const prev = rows![i + 2]!.preview;
            assert.ok(prev !== undefined && prev.includes("u" + (i + 1)), `row ${i + 3} previews its own message text`);
            // The recorded bytes carry the leading acp citation tag; the
            // preview must be tag-stripped (the tree leaves show clean text).
            assert.ok(prev !== undefined && !prev.startsWith("\x3cacp"), `row ${i + 3} preview is tag-stripped`);
        }

        // Click-to-open: the shared /message endpoint serves the row's bytes.
        const msg = await buildMessageContent(sid, "m00003");
        assert.ok(msg.ok, "the handoff row resolves through the message endpoint");
        if (msg.ok) assert.ok(msg.text.includes("u3"), "the served text is the row's own message");
        // The head rows resolve too — the system prompt and the tools
        // declaration are openable like any message.
        const sysMsg = await buildMessageContent(sid, "m00000");
        assert.ok(sysMsg.ok, "the system row resolves through the message endpoint");
        if (sysMsg.ok) assert.ok(sysMsg.text.includes("sys") && sysMsg.role === "system", "the served system text is the prompt itself");
        const toolsMsg = await buildMessageContent(sid, "m-00001");
        assert.ok(toolsMsg.ok, "the tools row resolves through its negative ref");
        if (toolsMsg.ok) assert.ok(toolsMsg.text.includes("shell"), "the served tools bytes are the declaration itself");
        // A rid the view does not carry stays an honest miss (no invention).
        const gone = await buildMessageContent(sid, "m00006");
        assert.equal(gone.ok, false, "a rid outside the view is not fabricated");

        // The markdown handoff document still ships alongside (copy/download).
        assert.equal(typeof detail!.handoffMd, "string");

        // A NON-egress session keeps the markdown handoff — no list.
        const plainSid = "sess-plain-no-egress";
        await store.writeNow(persistable(makeSession(plainSid, msgs), msgs));
        const plain = await buildSessionDetail(plainSid);
        assert.ok(plain !== null);
        assert.equal(plain!.handoffMsgs, undefined, "a session without egress_state rows has no message list");
    } finally {
        _resetStoreForTest();
        store.closeQuietly();
        try {
            rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
        } catch {
            // transient OS tmpdir — a cleanup failure must not fail the test.
        }
    }
});

test("#9841: an unparseable egress_state row stays in the handoff list — the number is not silently dropped", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bili-eg-web-handoff-corrupt-"));
    let store: SessionStore = new SessionStore({ enabled: true, dir, debounceMs: 60000 });
    _setStoreForTest(store);
    let db: Db | null = null;
    const vd = (): Db => { if (db === null) db = openSqliteDatabase(join(dir, "index.db")).db; return db; };
    try {
        const sid = "sess-eg-web-handoff-corrupt";
        const msgs = [bm("u1")];
        await store.writeNow(persistable(makeSession(sid, msgs), []));
        const u = store.egressOpLogStore();
        assert.ok(u, "the egress op-log store exists on the unified sidecar");
        recordEgressTurn(planEgressTurn({ store: u!, sessionId: sid, prev: undefined, conversation: msgs as unknown as CoreMessage[], systemText: "sys", nowMs: 1_000_000 }));
        // A hand-written row whose bytes are NOT a core message. The twin
        // invariant checks structure only (I twin + op_seq agreement), so a
        // consistent flow/state pair IS the corruption fixture — no production
        // path writes unparseable bytes, the row can only arrive damaged.
        vd().prepare("INSERT INTO egress_flow (session_id, op_seq, row_type, rid, msgid, part_num, type, payload, bytes, created_at) VALUES (?, ?, 'I', 2, 'u2', NULL, 'text', '{}', 'not-json', 1700000000100)").run(sid, 900);
        vd().prepare("INSERT INTO egress_state (session_id, rid, msgid, part_num, pos, op_seq, tokens, type, direction, role, ts, sys_in, payload, bytes, created_at) VALUES (?, 2, 'u2', NULL, 2, 900, 1, 'text', 'req', 'assistant', NULL, NULL, '{}', 'not-json', 1700000000100)").run(sid);
        // A REASONING part (contentType "reasoning") — the owner's report: a
        // thinking message listed as a bare "assistant" reads as a plain turn.
        // The row must carry the contentType so the pane can badge it 思考.
        const reasoningBytes = JSON.stringify({
            id: "r1",
            role: "assistant",
            contentType: "reasoning",
            text: "\x3cacp name=\"egress\"\x3e\x3c/acp\x3e\ndeep thought about the plan",
        });
        vd().prepare("INSERT INTO egress_flow (session_id, op_seq, row_type, rid, msgid, part_num, type, payload, bytes, created_at) VALUES (?, ?, 'I', 3, 'r1', NULL, 'text', '{}', ?, 1700000000200)").run(sid, 901, reasoningBytes);
        vd().prepare("INSERT INTO egress_state (session_id, rid, msgid, part_num, pos, op_seq, tokens, type, direction, role, ts, sys_in, payload, bytes, created_at) VALUES (?, 3, 'r1', NULL, 3, 901, 1, 'text', 'req', 'assistant', NULL, NULL, '{}', ?, 1700000000200)").run(sid, reasoningBytes);

        const detail = await buildSessionDetail(sid);
        assert.ok(detail !== null, "the web detail renders for the egress session");
        const rows = detail!.handoffMsgs;
        assert.ok(Array.isArray(rows), "the egress session hands off through the message list");
        assert.deepEqual(rows!.map((r) => r.ref), ["m00000", "m00001", "m00002", "m00003"], "the unparseable row keeps its number — and so do the system head row and the reasoning row");
        assert.ok(rows![1]!.preview !== undefined, "the healthy row previews its text");
        assert.equal(rows![2]!.role, "assistant", "the corrupt row falls back to its column role");
        assert.equal(rows![2]!.preview, "not-json", "the corrupt row previews its raw stored bytes");
        assert.equal(rows![3]!.contentType, "reasoning", "the reasoning part carries its contentType — the pane badges it 思考, not a bare assistant turn");
        const reasonPrev = rows![3]!.preview;
        assert.ok(reasonPrev !== undefined && reasonPrev.includes("deep thought about the plan"), "the reasoning row previews its thinking text");
        assert.ok(reasonPrev !== undefined && !reasonPrev.startsWith("\x3cacp"), "the reasoning preview is tag-stripped");
        // Click-to-open serves the stored representation itself — the honest
        // answer when the bytes are not a core message.
        const msg = await buildMessageContent(sid, "m00002");
        assert.ok(msg.ok, "the corrupt row resolves through the message endpoint");
        if (msg.ok) assert.equal(msg.text, "not-json", "the stored bytes are served verbatim");
    } finally {
        _resetStoreForTest();
        store.closeQuietly();
        try { (db as { close(): void } | null)?.close(); } catch { /* best-effort */ }
        try {
            rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
        } catch {
            // transient OS tmpdir — a cleanup failure must not fail the test.
        }
    }
});

test("#9841: the flow-log tab pages the egress_flow record by op_seq — keyset, metadata only, payload on click", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bili-eg-web-flow-"));
    let store: SessionStore = new SessionStore({ enabled: true, dir, debounceMs: 60000 });
    _setStoreForTest(store);
    let db: Db | null = null;
    const vd = (): Db => { if (db === null) db = openSqliteDatabase(join(dir, "index.db")).db; return db; };
    try {
        const sid = "sess-eg-web-flow";
        const ids = ["u1", "u2", "u3", "u4", "u5"];
        const msgs = ids.map(bm);
        const session = makeSession(sid, msgs);
        // The owner's restart shape: NO resident window — the flow log is the
        // only record of the turn.
        await store.writeNow(persistable(session, []));
        const u = store.egressOpLogStore();
        assert.ok(u, "the egress op-log store exists on the unified sidecar");
        recordEgressTurn(planEgressTurn({ store: u!, sessionId: sid, prev: undefined, conversation: msgs as unknown as CoreMessage[], systemText: "sys", toolsInput: '[{"name":"shell","description":"run a shell command"}]', nowMs: 1_000_000 }));

        // op_seq 1 = the system head op, 2 = the tools head op, 3..7 = u1..u5.
        const page1 = buildEgressFlowPage(sid, 0, 2);
        assert.ok(page1.ok, "the first page reads");
        assert.deepEqual(page1.rows.map((r) => r.opSeq), [1, 2], "the keyset walk starts at the head ops");
        assert.equal(page1.rows[0]!.rowType, "I");
        assert.equal(page1.rows[0]!.rid, 0, "the system head op carries rid 0");
        assert.equal(page1.rows[0]!.type, "system");
        assert.equal(page1.rows[1]!.rid, -1, "the tools head op carries the reserved rid -1");
        assert.equal(page1.total, 7, "COUNT over the session's flow rows");
        assert.equal(page1.nextAfter, 2);
        assert.equal(page1.hasMore, true);
        const page2 = buildEgressFlowPage(sid, 2, 3);
        assert.ok(page2.ok);
        assert.deepEqual(page2.rows.map((r) => r.opSeq), [3, 4, 5], "the walk continues exactly where the last page ended");
        assert.equal(page2.rows[0]!.rid, 1, "u1's insert op");
        // #9841 (owner ask): the flow rows carry the SAME message identity as
        // the handoff pane — role, m-ref, preview — so the log reads like the
        // handoff list instead of an opaque op dump.
        assert.equal(page2.rows[0]!.role, "user", "u1's flow row carries its role");
        assert.equal(page2.rows[0]!.ref, "m00001", "the flow row carries its message number");
        const flowPrev = page2.rows[0]!.preview;
        assert.ok(flowPrev !== undefined && flowPrev.includes("u1"), "u1's flow row previews its text");
        const lastPage = buildEgressFlowPage(sid, 0, 200, true);
        assert.ok(lastPage.ok);
        assert.deepEqual(lastPage.rows.map((r) => r.opSeq), [1, 2, 3, 4, 5, 6, 7], "jump-to-end returns the whole (small) log oldest-first");
        assert.equal(lastPage.hasMore, false);
        // #9841 (owner ask): a row whose message left the live view reads as
        // deleted — a D physically removes the state row and rids are never
        // re-issued, so "rid absent from egress_state" is the whole test.
        vd().prepare("DELETE FROM egress_state WHERE session_id = ? AND rid = 2").run(sid);
        const gonePage = buildEgressFlowPage(sid, 0, 7);
        assert.ok(gonePage.ok);
        assert.equal(gonePage.rows[3]!.deleted, true, "the op whose rid left the state reads deleted");
        assert.equal(gonePage.rows[0]!.deleted, false, "the system head row reads alive");
        assert.equal(gonePage.rows[1]!.deleted, false, "the tools head row reads alive");
        assert.equal(gonePage.rows[2]!.deleted, false, "a still-recorded message reads alive");
        assert.equal(gonePage.rows[6]!.deleted, false, "the newest message reads alive");
        // The system head op has no role column on the flow table — its role
        // badge falls back to the content type, like the handoff's head row.
        assert.equal(lastPage.rows[0]!.role, "system", "the system op's role falls back to its content type");
        const sysFlowPrev = lastPage.rows[0]!.preview;
        assert.ok(sysFlowPrev !== undefined && sysFlowPrev.includes("sys"), "the system op previews the stored prompt");
        // The click-to-open point read: payload + bytes — none of the list's
        // metadata-only restriction.
        const op = buildEgressFlowOp(sid, 1);
        assert.ok(op.ok && op.op, "the head op resolves");
        if (op.ok && op.op) {
            assert.equal(op.op.rowType, "I");
            const payload = JSON.parse(op.op.payload) as { type?: string };
            assert.equal(payload.type, "system", "the payload is the op's birth record");
            assert.ok(op.op.bytes !== null && op.op.bytes.includes("sys"), "the bytes are the stored system prompt");
        }
        const userOp = buildEgressFlowOp(sid, 3);
        assert.ok(userOp.ok && userOp.op);
        if (userOp.ok && userOp.op) assert.ok(userOp.op.bytes !== null && userOp.op.bytes.includes("u1"), "u1's op carries its own bytes");
        const missing = buildEgressFlowOp(sid, 999);
        assert.equal(missing.ok, false, "an unknown op is not fabricated");
        // The list carries METADATA ONLY — payload/bytes ride the point read.
        assert.ok(!("payload" in page1.rows[0]!) && !("bytes" in page1.rows[0]!), "list rows carry no payload/bytes columns");
        // Jump-to-end windows the NEWEST `limit` ops when the log is longer.
        const tail = buildEgressFlowPage(sid, 0, 3, true);
        assert.ok(tail.ok);
        assert.deepEqual(tail.rows.map((r) => r.opSeq), [5, 6, 7], "jump-to-end shows the newest window, oldest-first");
        assert.equal(tail.hasMore, false);
        // #9841 (owner ask): 上一页 — the backwards keyset walk returns the
        // page immediately preceding a window, aligned to the page size.
        const backPage = buildEgressFlowPageBefore(sid, 4, 2);
        assert.ok(backPage.ok);
        assert.deepEqual(backPage.rows.map((r) => r.opSeq), [2, 3], "the page before op 4 is ops 2–3");
        assert.equal(backPage.rows[0]!.ref, "m-00001", "the backwards page carries the same row identity");
        assert.equal(backPage.hasMore, true, "rows exist before op 2");
        const firstBack = buildEgressFlowPageBefore(sid, 2, 2);
        assert.ok(firstBack.ok);
        assert.deepEqual(firstBack.rows.map((r) => r.opSeq), [1], "the first page-back stops at op 1");
        assert.equal(firstBack.hasMore, false, "nothing before op 1");
        // The 2MiB ceiling: the point read truncates and flags.
        vd().prepare("INSERT INTO egress_flow (session_id, op_seq, row_type, rid, msgid, part_num, type, payload, bytes, created_at) VALUES (?, 8, 'I', 6, 'u6', NULL, 'text', '{}', ?, 1700000000200)").run(sid, "x".repeat(2 * 1024 * 1024 + 10));
        const big = buildEgressFlowOp(sid, 8);
        assert.ok(big.ok && big.op, "the oversized op resolves");
        if (big.ok && big.op) {
            assert.equal(big.op.truncated, true, "oversized bytes are flagged");
            assert.equal(big.op.bytes !== null ? big.op.bytes.length : 0, 2 * 1024 * 1024, "bytes cut at the ceiling");
        }
        // #9841 review (中): the rid-NULL guard in the deleted CASE keeps D
        // rows — deletion RECORDS, not messages — from reading deleted;
        // without the guard every deletion would grey out twice (the D record
        // AND the original I row). U rows edit in place and stay alive while
        // their message lives. Neither row type had a fixture before.
        vd().prepare("INSERT INTO egress_flow (session_id, op_seq, row_type, rid, msgid, part_num, type, direction, payload, bytes, created_at) VALUES (?, 9, 'D', NULL, NULL, NULL, 'text', NULL, '{\"start\":2,\"end\":2}', NULL, 1700000000300)").run(sid);
        vd().prepare("INSERT INTO egress_flow (session_id, op_seq, row_type, rid, msgid, part_num, type, direction, payload, bytes, created_at) VALUES (?, 10, 'U', 3, NULL, NULL, 'text', 'res', '{\"role\":\"assistant\"}', NULL, 1700000000400)").run(sid);
        vd().prepare("INSERT INTO egress_flow (session_id, op_seq, row_type, rid, msgid, part_num, type, direction, payload, bytes, created_at) VALUES (?, 11, 'D', NULL, NULL, NULL, 'text', NULL, '{\"start\":4,\"end\":6}', NULL, 1700000000500)").run(sid);
        const guardPage = buildEgressFlowPage(sid, 7, 3);
        assert.ok(guardPage.ok);
        assert.deepEqual(guardPage.rows.map((r) => r.opSeq), [8, 9, 10], "the window after op 7 carries the D and U fixtures");
        assert.equal(guardPage.rows[1]!.rowType, "D");
        assert.equal(guardPage.rows[1]!.deleted, false, "a D row is a deletion record, not a message — it never reads deleted");
        assert.equal(guardPage.rows[2]!.rowType, "U");
        assert.equal(guardPage.rows[2]!.deleted, false, "a U row on a live rid reads alive");
        assert.equal(guardPage.rows[1]!.preview, "m00002", "a D row's preview is its delete range in m-ref language (start = end → one ref)");
        const rangePage = buildEgressFlowPage(sid, 10, 1);
        assert.ok(rangePage.ok);
        assert.equal(rangePage.rows[0]!.preview, "m00004–m00006", "a multi-rid D range renders start–end");
        vd().prepare("DELETE FROM egress_state WHERE session_id = ? AND rid = 3").run(sid);
        const uGone = buildEgressFlowPage(sid, 7, 3);
        assert.ok(uGone.ok);
        assert.equal(uGone.rows[2]!.deleted, true, "once the message leaves the live view, its U row reads deleted too — the verdict follows the rid, not the op type");
        // A non-egress session: the flow is simply empty — not an error.
        const plainSid = "sess-plain-no-flow";
        await store.writeNow(persistable(makeSession(plainSid, msgs), msgs));
        const plain = buildEgressFlowPage(plainSid, 0, 10);
        assert.ok(plain.ok);
        assert.equal(plain.total, 0);
        assert.equal(plain.rows.length, 0);
    } finally {
        _resetStoreForTest();
        store.closeQuietly();
        try { (db as { close(): void } | null)?.close(); } catch { /* best-effort */ }
        try {
            rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
        } catch {
            // transient OS tmpdir — a cleanup failure must not fail the test.
        }
    }
});


test("#9841: cold-load leaves — folded messages resolve refs + previews from the flow log", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bili-eg-web-leaves-"));
    let store: SessionStore = new SessionStore({ enabled: true, dir, debounceMs: 60000 });
    _setStoreForTest(store);
    let db: Db | null = null;
    const vd = (): Db => { if (db === null) db = openSqliteDatabase(join(dir, "index.db")).db; return db; };
    try {
        const sid = "sess-eg-web-leaves";
        // r-shaped ids mirror the production shape: stampEgressRids rewrites the
        // kernel content-hash ids to r<rid>, so a FOLDED block's frozen
        // directMessageIds carry r<rid> raw ids (#8781 id unification).
        const ids = ["r1", "r2", "r3", "r4"];
        const msgs = ids.map(bm);
        const session = makeSession(sid, msgs);
        // A NORMAL (pre-arm) save: the sessions row that makes the session
        // loadable. The record carries NO resident window — the owner's exact
        // cold shape: refs and blocks load, message bytes must come from the
        // flow log, never be guessed.
        await store.writeNow(persistable(session, []));

        // The plane records the turn — system sentinel rid 0, r1..r4 rids 1..4.
        const u = store.egressOpLogStore();
        assert.ok(u, "the egress op-log store exists on the unified sidecar");
        recordEgressTurn(planEgressTurn({ store: u!, sessionId: sid, prev: undefined, conversation: msgs as unknown as CoreMessage[], systemText: "sys", nowMs: 1_000_000 }));

        // The block ledger: one folded block over r2/r3 (the fold's own D
        // removed their egress_state rows — simulated here by the direct
        // delete the production applyOpsToState performs).
        const SNAP: EgressBlockSnapshot = {
            tier: 1,
            coveredRanges: [{ start: 2, end: 3 }],
            supersedesBlockId: null,
            active: true,
            reaped: false,
            one: null,
            full: JSON.stringify({ text: "[user]\nm00002 — folded body\n\n[user]\nm00003 — folded body", count: 2 }),
            summaryText: "folded pair (part 1)",
            runId: "run-1",
            directMessageIds: ["r2", "r3"],
            effectiveMessageIds: ["r2", "r3"],
            directBlockIds: [],
            compressedTokens: 1000,
            createdAt: 1_700_000_000_000,
            survivedCount: 0,
            generation: 1,
        };
        u!.egressBlockAppendOps(sid, [{ type: "I", blockId: "b1", snapshot: SNAP }], null, 1_000_001);
        // The production D re-packs pos after the delete (applyOpsToState),
        // keeping the view's continuity invariant — mirror it exactly.
        const delPos = vd().prepare("SELECT pos FROM egress_state WHERE session_id = ? AND rid IN (2, 3) ORDER BY pos").all(sid) as { pos: number }[];
        assert.equal(delPos.length, 2, "both folded rows exist before the delete");
        const delSpan = delPos[1].pos - delPos[0].pos + 1;
        vd().prepare("DELETE FROM egress_state WHERE session_id = ? AND rid IN (2, 3)").run(sid);
        vd().prepare("UPDATE egress_state SET pos = pos - ? WHERE session_id = ? AND pos > ?").run(delSpan, sid, delPos[1].pos);

        // The arm latch: the identity row carries egressAuthority (KDD #25 —
        // the sessions table holds identity only; ensureEgressIdentity is the
        // lane's arming write, egress-lane-io.ts).
        u!.ensureEgressIdentity({
            sessionId: sid,
            parentSessionId: null,
            protocol: "anthropic",
            label: null,
            title: null,
            hostTitle: null,
            namespace: "proxy",
            origin: null,
            createdAt: Date.now(),
            updatedAt: Date.now(),
            metaJson: JSON.stringify({ protocol: "anthropic", label: null, title: null, hostTitle: null }),
            metadataJson: JSON.stringify({ egressAuthority: true }),
        });

        // ---- RESTART: the cold load rebuilds blocks + refs from the tables --
        await store.closeQuietly();
        _resetStoreForTest();
        store = new SessionStore({ enabled: true, dir, debounceMs: 60000 });
        _setStoreForTest(store);
        assert.ok(await store.waitForReplicas(5000), "unified store ready after restart");

        const loaded = await store.loadAsync(sid);
        assert.ok(loaded !== null, "the session loads from the egress tables alone");
        const lstate = (loaded as unknown as { metadata?: Record<string, unknown>; state?: { messageRefs?: { byRaw?: Record<string, string> }; blocks?: { blockId: string }[] } }).state;
        const lmeta = (loaded as unknown as { metadata?: Record<string, unknown> }).metadata;
        assert.equal(lmeta?.["egressAuthority"], true, "the identity metadata survives the cold load");
        assert.equal(lstate?.blocks?.length, 1, "the folded block rebuilds from egress_block_state");
        assert.equal(lstate?.blocks?.[0]?.blockId, "b1");
        assert.equal(lstate?.messageRefs?.byRaw?.["r1"], "m00001", "live refs rebuild");
        assert.equal(lstate?.messageRefs?.byRaw?.["r2"], undefined, "a FOLDED message has no live ref — the wall this fix removes");

        // ---- the web reads hydrate the folded leaves from the flow log ------
        const detail = await buildSessionDetail(sid);
        assert.ok(detail !== null, "the web detail renders for the egress session");
        assert.equal(detail!.storageMode, "egress", "the identity metadata marks the egress mode");
        const bd = detail!.blockDetails[0];
        assert.equal(bd.blockId, "b1");
        assert.deepEqual(bd.directMessageRefs, ["m00002", "m00003"], "the folded direct refs resolve from the flow log, not the wall");
        assert.equal(bd.directMessages.length, 2, "both folded leaves list — no tree_msgs_unavailable wall");
        for (const leaf of bd.directMessages) {
            assert.notEqual(leaf.missing, true, `leaf ${leaf.ref} must hydrate, not go missing (#9841 cold-load leaves)`);
            assert.equal(leaf.role, "user");
            assert.ok(leaf.preview && leaf.preview.length > 0, `leaf ${leaf.ref} carries a preview`);
            assert.ok(!leaf.preview.startsWith("\x3cacp"), `leaf ${leaf.ref} preview is tag-stripped`);
            assert.ok(leaf.preview.includes(leaf.ref === "m00002" ? "r2" : "r3"), `leaf ${leaf.ref} previews its own message`);
        }

        const msg = await buildMessageContent(sid, "m00002");
        assert.ok(msg.ok, "the per-message endpoint serves a folded message from the flow bytes");
        if (msg.ok) assert.ok(msg.text.includes("r2"), "the folded message text is served");
    } finally {
        _resetStoreForTest();
        store.closeQuietly();
        try { (db as { close(): void } | null)?.close(); } catch { /* best-effort */ }
        try {
            rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
        } catch {
            // transient OS tmpdir — a cleanup failure must not fail the test.
        }
    }
});
