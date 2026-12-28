/**
 * #9232: the fold booking lands a DELTA, not a full view.
 *
 * The old fold booking re-rendered the WHOLE session through processTurn and
 * diffed the full view — the armed full-duplicate assertion (which inspects a
 * full VIEW) rejected every fold with a surviving row, because the re-rendered
 * view necessarily re-declares the accepted rids. The fix (owner ruling
 * 2026-12-24): the kernel computes the fold's DELTA (computeFoldDelta — the
 * same pipeline, diffed in ID space, the view never crosses the boundary) and
 * the host lands the declared delta through the gated append
 * (recordEgressFoldDelta). The assertion is UNTOUCHED — it keeps guarding
 * every view-producing path (#9244's skip-the-assertion approach was closed).
 *
 * Ground truth: the delta ops must equal EXACTLY the ops the old full-diff
 * produced (buildFoldOps over the re-rendered view), and the landed store
 * view must equal the replay of those ops. These cases pin that equivalence,
 * the provenance exemptions, the exclusion-survival edge (#9570: an excluded
 * row is NOT retired — absence is not a declaration), and the state
 * parity of computeFoldDelta vs the re-render it replaces.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import {
    recordEgressTurn,
    recordEgressFoldDelta,
    buildFoldDeltaOps,
    buildEgressViewRows,
    isTagOnlyU,
    stampEgressOpCitations,
    EgressInvariantFaultError,
    type EgressOpLogStore,
    type EgressSourceMsg,
} from "../src/storage/egress-record.ts";
import { buildFoldOps, egressReplay, EGRESS_WRITE_NONCE_KEY, type EgressOp } from "../src/storage/egress-state.ts";
import { ingressEgressRows, reasoningBlankRidsFromRefs, egressTruncationRids, foldReasoningReclaimRids } from "../src/server/egress-lane-io.ts";
import { egressOpLogSource } from "../src/plugin.ts";
import { createCore, defaultConfig, createInitialState } from "acp-kernel";

process.env.BILI_PERSIST_ZSTD = "0";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-fold-delta-9232-"));
process.env.BILI_CONFIG_FILE = path.join(dir, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_TEST_FORCE_FULL_DDL = "1";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";

setRegistryForTest({});
const stores: SessionStore[] = [];
let storeSeq = 0;
function openStore(): EgressOpLogStore {
    // UNIQUE dir per store: SessionStore shares its index.db under dir — two
    // stores on one dir leak each other's flow rows (same sid → the second
    // store reads the first's post-fold view and the fold resolves nothing).
    // Isolation first.
    const s = new SessionStore({ dir: path.join(dir, "sessions-" + ++storeSeq), enabled: true, debounceMs: 15 });
    stores.push(s);
    _setStoreForTest(s);
    const st = s.egressOpLogStore();
    assert.ok(st, "unified egress op-log store present");
    return st;
}
const dbOf = (st: EgressOpLogStore) => (st as unknown as { db: ReturnType<typeof import("../src/storage/driver.ts").openSqliteDatabase>["db"] }).db;
const uRows = (st: EgressOpLogStore, sid: string) =>
    (dbOf(st).prepare("SELECT rid, msgid FROM egress_flow WHERE session_id = ? AND row_type = 'U' ORDER BY op_seq").all(sid) as Array<{ rid: number; msgid: string | null }>);

const M = (id: string, text: string, role: "user" | "assistant" | "tool" = "user", contentType = "text") =>
    ({ id, role, contentType, text }) as EgressSourceMsg;
const TAG = (rid: number, tokens = 177) =>
    `\x3cacp dir="req" tokens="${tokens}" type="text"\x3em${String(rid).padStart(5, "0")}\x3c/acp\x3e\n`;
let now = 1_000;

const kernel = createCore();
// #9619: a timestamps-ON core. The fold harness books `stamped` (no `ts`) into the
// ledger, so a timestamps-ON re-render stamps `ts` onto survivors the ledger never
// carried — the exact ledger-vs-render bytes mismatch that made the host emit a false
// U. This core reproduces that mismatch; the `kernel` above (timestamps off) cannot.
const kernelTs = createCore({ timestamps: true });

function makeConfig(withReasoning: boolean) {
    const config = defaultConfig(128000, {
        preserveRecentMessages: 5,
        preserveRecentTokens: 50,
        compress: { minCompressRange: 1, maxSummaryLength: 20000, minSummaryLength: 10 },
    } as Parameters<typeof defaultConfig>[1]);
    (config as { egressPlaneOn?: boolean }).egressPlaneOn = true;
    if (withReasoning) (config as { reasoningBlank?: { enabled: boolean; threshold: number; tail: boolean } }).reasoningBlank = { enabled: true, threshold: 2048, tail: true };
    return config;
}

function buildMsgs(withReasoning: boolean): Array<Record<string, unknown>> {
    const msgs: Array<Record<string, unknown>> = [];
    const push = (role: string, contentType: string, text: string, extra: Record<string, unknown> = {}) =>
        msgs.push({ id: "", role, contentType, text, ...extra });
    if (withReasoning) {
        push("user", "text", "u1 " + "A".repeat(400));
        push("assistant", "text", "a1 " + "B".repeat(400));
        push("user", "text", "u2 " + "D".repeat(400));
        push("user", "text", "u3 " + "F".repeat(400));
        push("assistant", "reasoning", "reason " + "R".repeat(3000));
        push("assistant", "text", "a3 " + "G".repeat(400));
        push("assistant", "tool-call", "", { toolCallId: "call_1", toolName: "echo" });
        push("tool", "tool-result", "r1 " + "C".repeat(400), { toolCallId: "call_1" });
        push("user", "text", "u4 " + "H".repeat(400));
        push("assistant", "text", "a4 " + "I".repeat(400));
        push("user", "text", "u5 " + "J".repeat(400));
    } else {
        push("user", "text", "u1 " + "A".repeat(400));
        push("assistant", "text", "a1 " + "B".repeat(400));
        push("user", "text", "u2 " + "D".repeat(400));
        push("assistant", "text", "a2 " + "E".repeat(400));
        push("user", "text", "u3 " + "F".repeat(400));
        push("assistant", "text", "a3 " + "G".repeat(400));
        push("user", "text", "u4 " + "H".repeat(400));
        push("assistant", "text", "a4 " + "I".repeat(400));
        push("user", "text", "u5 " + "J".repeat(400));
        push("assistant", "text", "a5 " + "K".repeat(400));
    }
    return msgs;
}

/** Wire harness: turn 1 records the conversation, foldSrc is extracted through
 *  the REAL egressOpLogSource, and the fold itself runs through
 *  applyCompression — the exact production input shape of the fold booking. */
function setup(scenario: "plain" | "reasoning", k: typeof kernel = kernel) {
    const st = openStore();
    const sid = "s-fold-delta-" + scenario;
    const SYSTEM = "SYS-9232";
    const config = makeConfig(scenario === "reasoning");
    const msgs0 = buildMsgs(scenario === "reasoning");
    const stamped = ingressEgressRows(st as never, sid, msgs0 as never, SYSTEM, {});
    const state = createInitialState();
    const t1 = k.processTurn({ messages: stamped as never, state, config, tokenCount: 800 });
    recordEgressTurn({
        store: st,
        sessionId: sid,
        prev: st.egressStateView(sid),
        baseSeq: st.egressStateMaxSeq(sid),
        conversation: stamped as never,
        systemText: SYSTEM,
        nowMs: 1_000,
        armed: false,
    });
    const prevView = st.egressStateView(sid);
    const session = { id: sid, metadata: { egressAuthority: true }, state: t1.state } as never;
    const foldSrc = egressOpLogSource(session);
    assert.ok(foldSrc && foldSrc.length > 0, "foldSrc extracted through the real egressOpLogSource");
    const res = k.applyCompression({
        messages: foldSrc as never,
        state: t1.state,
        config,
        ranges: [{ startRef: "m00001", endRef: scenario === "reasoning" ? "m00003" : "m00005", summary: "Folded summary of the early exchange: " + "S".repeat(120) }],
    });
    assert.ok((res.result.blocksCreated ?? 0) > 0, "the fold created a block");
    return { st, sid, SYSTEM, config, foldSrc, foldState: res.state, prevView };
}

test("#9232-1: the delta maps onto EXACTLY the ops the old full-diff produced, and lands without the full-duplicate fault (the issue's reproduction)", { timeout: 60_000 }, () => {
    const { st, sid, SYSTEM, config, foldSrc, foldState, prevView } = setup("plain");
    const delta = kernel.computeFoldDelta({ messages: structuredClone(foldSrc) as never, state: structuredClone(foldState), config, tokenCount: 800, renderTags: "none" });
    // Path A — the OLD fold booking's product: full re-render + full view diff.
    const turnA = kernel.processTurn({ messages: structuredClone(foldSrc) as never, state: structuredClone(foldState), config, renderTags: "none", tokenCount: 800 });
    const highWater = st.egressStateMaxRid?.(sid) ?? 0;
    const opsA = buildFoldOps(prevView, buildEgressViewRows(turnA.messages as never, SYSTEM), highWater, { reanchor: false });
    // Path B — the delta declarations mapped onto ledger ops.
    const opsB = buildFoldDeltaOps({
        sessionId: sid,
        prev: prevView,
        foldSrc,
        deletedIds: delta.deletedIds,
        inserted: delta.inserted,
        updated: delta.updated,
        ridHighWater: highWater,
    });
    assert.deepEqual(opsB, opsA, "the delta maps onto EXACTLY the ops the full-diff would have produced");
    assert.ok(opsB.some((op) => op.type === "D"), "the covered rows retire");
    assert.ok(opsB.some((op) => op.type === "I"), "the carrier inserts");
    // Landing: no full-duplicate fault — the store view converges to the
    // replay of the same ops through the mirrored stamp chain.
    const postView = recordEgressFoldDelta({
        store: st,
        sessionId: sid,
        foldSrc,
        deletedIds: delta.deletedIds,
        inserted: delta.inserted,
        updated: delta.updated,
        systemText: SYSTEM,
        nowMs: 2_000,
        truncatedRids: egressTruncationRids(foldState),
    });
    const mirror = structuredClone(opsA) as EgressOp[];
    mirror.splice(0, mirror.length, ...mirror.filter((op) => !isTagOnlyU(op, prevView)));
    stampEgressOpCitations(sid, mirror);
    for (const op of mirror) if (op.type === "I" && op.ts === undefined) op.ts = 2_000;
    for (const op of mirror) if ((op.type === "I" || op.type === "U") && op.rid === 0) op.sysIn = SYSTEM;
    const replayed = egressReplay(prevView, mirror, sid);
    assert.equal(postView.length, replayed.length, "the landed view has the replayed shape");
    for (let i = 0; i < replayed.length; i++) {
        for (const k of ["rid", "msgid", "bytes", "type", "direction", "role", "ts", "partNum", "tokens"] as const) {
            assert.deepEqual(postView[i][k], replayed[i][k], `row ${i} field ${k}`);
        }
    }
    // The carrier is live; the covered rids retired.
    assert.ok(postView.some((r) => r.type === "acp_summary"), "the carrier row is live");
    for (const rid of [2, 3, 4, 5]) assert.ok(!postView.some((r) => r.rid === rid), `rid ${rid} retired`);
});

test("#9232-2: the reasoning-blank U lands via provenance; without the declaration the armed U-gate faults (atomic)", { timeout: 60_000 }, () => {
    const { st, sid, SYSTEM, config, foldSrc, foldState, prevView } = setup("reasoning");
    const delta = kernel.computeFoldDelta({ messages: structuredClone(foldSrc) as never, state: structuredClone(foldState), config, tokenCount: 800, renderTags: "none" });
    const rids = reasoningBlankRidsFromRefs(delta.reasoningBlankRefs);
    assert.ok(rids && rids.size > 0, "the blank declaration is present");
    const turnA = kernel.processTurn({ messages: structuredClone(foldSrc) as never, state: structuredClone(foldState), config, renderTags: "none", tokenCount: 800 });
    const highWater = st.egressStateMaxRid?.(sid) ?? 0;
    const opsA = buildFoldOps(prevView, buildEgressViewRows(turnA.messages as never, SYSTEM), highWater, { reanchor: false });
    const opsB = buildFoldDeltaOps({
        sessionId: sid,
        prev: prevView,
        foldSrc,
        deletedIds: delta.deletedIds,
        inserted: delta.inserted,
        updated: delta.updated,
        ridHighWater: highWater,
    });
    // `_wn` is the write-seam nonce — write metadata stamped fresh on every append.
    // The #9619 delta path strips it from freshly-booked bytes; the full-diff
    // reference (buildFoldOps) carries it from the ledger-derived source. The two
    // agree on the semantic ops — compare modulo the nonce.
    const stripWriteNonce = (ops: typeof opsA) =>
        ops.map((op) => {
            if ((op.type === "U" || op.type === "I") && typeof op.bytes === "string") {
                const obj = JSON.parse(op.bytes) as Record<string, unknown>;
                if (obj && typeof obj === "object" && !Array.isArray(obj) && Object.hasOwn(obj, "_wn")) {
                    const rest = { ...obj };
                    delete rest["_wn"];
                    return { ...op, bytes: JSON.stringify(rest) };
                }
            }
            return op;
        });
    assert.deepEqual(stripWriteNonce(opsB), stripWriteNonce(opsA), "the delta maps onto EXACTLY the ops the full-diff would have produced (modulo the write-nonce)");
    assert.equal(opsB.filter((op) => op.type === "U").length, 1, "exactly one U — the blanked reasoning row");
    // Without the provenance the armed U-gate refuses — atomically.
    assert.throws(
        () => recordEgressFoldDelta({ store: st, sessionId: sid, foldSrc, deletedIds: delta.deletedIds, inserted: delta.inserted, updated: delta.updated, systemText: SYSTEM, nowMs: 2_000 }),
        EgressInvariantFaultError,
        "an undeclared U on the fold booking faults — exemption is provenance",
    );
    assert.equal(uRows(st, sid).length, 0, "the fault is atomic — nothing was written");
    // With it, the U lands and the ledger converges to the blanked bytes.
    const postView = recordEgressFoldDelta({
        store: st,
        sessionId: sid,
        foldSrc,
        deletedIds: delta.deletedIds,
        inserted: delta.inserted,
        updated: delta.updated,
        systemText: SYSTEM,
        nowMs: 2_000,
        reasoningBlankRids: rids,
        truncatedRids: egressTruncationRids(foldState),
    });
    const blanked = postView.find((r) => r.rid === 5);
    assert.ok(blanked, "the reasoning row is live");
    // The 3000-char reasoning is GONE from the row (blanked). The landed text
    // carries the canonical citation stamp (stampEgressOpCitations — the same
    // stamp the old path's landing applied), so assert content absence, not
    // the empty string.
    const blankedText = JSON.parse(blanked!.bytes).text as string;
    assert.ok(!blankedText.includes("R".repeat(50)), "the reasoning content is gone — the row converged to the blanked bytes");
});

test("#9232-3: the armed full-duplicate assertion is UNTOUCHED — a view-producing turn that rewrites an accepted rid still faults (#9244 did not happen)", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-armed-guard";
    const turn = (msgs: EgressSourceMsg[], opts: { armed?: boolean; truncatedRids?: ReadonlySet<number> } = {}) =>
        recordEgressTurn({
            store: st,
            sessionId: sid,
            prev: st.egressStateView(sid),
            baseSeq: st.egressStateMaxSeq(sid),
            conversation: msgs,
            systemText: "SYS",
            nowMs: (now += 1_000),
            armed: opts.armed ?? true,
            truncatedRids: opts.truncatedRids,
        });
    turn([M("a1", TAG(1) + "alpha")], { armed: false });
    // The U-gate exemption passes (provenance declared) — but the VIEW
    // assertion still rejects the rewrite of the accepted rid.
    assert.throws(
        () => turn([M("a1", TAG(1) + "rewritten")], { truncatedRids: new Set([1]) }),
        (err: unknown) => err instanceof EgressInvariantFaultError && /full-duplicate/.test((err as Error).message),
        "the view-level assertion still guards every view-producing path",
    );
    assert.equal(uRows(st, sid).length, 0, "atomic — nothing was written");
});

test("#9570: a prev row with no foldSrc counterpart (egressOpLogSource-excluded) SURVIVES the fold — absence is not retirement, only explicit deletedIds declarations retire", { timeout: 60_000 }, () => {
    const { st, sid, SYSTEM, config, foldSrc, foldState, prevView } = setup("plain");
    // A stray client-id row lands AFTER the wire turn: no r<rid> kernel id →
    // egressOpLogSource drops it from foldSrc → the kernel declares NOTHING
    // about it. #9570: the old path retired it by absence from the re-rendered
    // view — which killed a compress tool-call row mid-flight (its receipt
    // still in flight, not yet echoed), breaking the [tool_call, tool_result]
    // pair and making the upstream model re-send the compress call forever.
    // The delta must leave it alone.
    recordEgressTurn({
        store: st,
        sessionId: sid,
        prev: st.egressStateView(sid),
        baseSeq: st.egressStateMaxSeq(sid),
        conversation: [M("c9", "stray client row")],
        systemText: SYSTEM,
        nowMs: 1_500,
        armed: false,
    });
    const prevView2 = st.egressStateView(sid);
    const stray = prevView2.find((r) => r.msgid === "c9");
    assert.ok(stray, "the stray row is in the view");
    const delta = kernel.computeFoldDelta({ messages: structuredClone(foldSrc) as never, state: structuredClone(foldState), config, tokenCount: 800, renderTags: "none" });
    const opsB = buildFoldDeltaOps({
        sessionId: sid,
        prev: prevView2,
        foldSrc,
        deletedIds: delta.deletedIds,
        inserted: delta.inserted,
        updated: delta.updated,
        ridHighWater: st.egressStateMaxRid?.(sid) ?? 0,
    });
    assert.ok(
        !opsB.some((op) => op.type === "D" && op.start <= (stray.rid as number) && op.end >= (stray.rid as number)),
        `no D run covers the stray row's rid ${stray.rid} — the kernel declared nothing about it`,
    );
    const postView = recordEgressFoldDelta({
        store: st,
        sessionId: sid,
        foldSrc,
        deletedIds: delta.deletedIds,
        inserted: delta.inserted,
        updated: delta.updated,
        systemText: SYSTEM,
        nowMs: 2_000,
        truncatedRids: egressTruncationRids(foldState),
    });
    assert.ok(postView.some((r) => r.msgid === "c9"), "the stray row SURVIVES the fold — absence is not retirement (#9570)");
});

test("#9232-5: computeFoldDelta commits the SAME state surface the re-render it replaces committed", { timeout: 60_000 }, () => {
    for (const scenario of ["plain", "reasoning"] as const) {
        const { config, foldSrc, foldState } = setup(scenario);
        const delta = kernel.computeFoldDelta({ messages: structuredClone(foldSrc) as never, state: structuredClone(foldState), config, tokenCount: 800, renderTags: "none" });
        const turnA = kernel.processTurn({ messages: structuredClone(foldSrc) as never, state: structuredClone(foldState), config, renderTags: "none", tokenCount: 800 });
        assert.deepEqual(delta.state, turnA.state, `state parity (${scenario})`);
    }
});

test("#9232-6: buildFoldDeltaOps unit pins — consecutive-insert anchor chain, all-deleted system anchor, empty-foldSrc exclusion survival (#9570)", () => {
    const SYSTEM = "SYS";
    // Hand-built prev rows: buildEgressViewRows does NOT assign rids (the
    // recording leg / replay does), so stamp them here — a store view always
    // carries valid rids (egressReplay validates every I rid ≥ 1).
    const prevWithRids = (pairs: Array<[string, string, number]>) => {
        const rows = buildEgressViewRows(pairs.map(([id, text]) => M(id, text)), SYSTEM);
        pairs.forEach(([, , rid], i) => { rows[i + 1]!.rid = rid; });
        return rows;
    };
    // (a) two consecutive insertions: the second anchors on the FIRST's fresh
    // rid (freshRidById chain ≡ buildFoldOps's `last = insRid`).
    {
        const prev = prevWithRids([["r1", "one", 1], ["r2", "two", 2]]);
        const ops = buildFoldDeltaOps({
            sessionId: "s-unit-a",
            prev,
            foldSrc: [M("r1", "one"), M("r2", "two")],
            deletedIds: ["r2"],
            inserted: [
                { afterId: "r1", message: M("acp_summary_b1", "summary one") },
                { afterId: "acp_summary_b1", message: M("acp_summary_b2", "summary two") },
            ],
            updated: [],
            ridHighWater: 0,
        });
        assert.equal(ops.length, 3);
        assert.deepEqual(ops[0], { type: "D", start: 2, end: 2 });
        const i1 = ops[1] as { rid: number; after: number | null; msgid: string };
        const i2 = ops[2] as { rid: number; after: number | null; msgid: string };
        assert.equal(i1.rid, 3); assert.equal(i1.after, 1); assert.equal(i1.msgid, "acp_summary_b1");
        assert.equal(i2.rid, 4); assert.equal(i2.after, 3); assert.equal(i2.msgid, "acp_summary_b2");
    }
    // (b) all flow rows deleted + a carrier: afterId null anchors on the
    // system row's sentinel rid 0.
    {
        const prev = prevWithRids([["r1", "one", 1], ["r2", "two", 2]]);
        const ops = buildFoldDeltaOps({
            sessionId: "s-unit-b",
            prev,
            foldSrc: [M("r1", "one"), M("r2", "two")],
            deletedIds: ["r1", "r2"],
            inserted: [{ afterId: null, message: M("acp_summary_b1", "summary") }],
            updated: [],
            ridHighWater: 0,
        });
        assert.equal(ops.length, 2);
        assert.deepEqual(ops[0], { type: "D", start: 1, end: 2 });
        const i = ops[1] as { rid: number; after: number | null; msgid: string };
        assert.equal(i.rid, 3);
        assert.equal(i.after, 0, "the carrier anchors on the system sentinel rid 0");
    }
    // (c) #9570: empty foldSrc — every prev flow row was EXCLUDED from the
    // fold input, the kernel declared nothing → the delta emits NOTHING
    // (absence is not retirement; the old path retired the whole flow by
    // declared absence).
    {
        const prev = prevWithRids([["r1", "one", 1], ["r2", "two", 2]]);
        const ops = buildFoldDeltaOps({
            sessionId: "s-unit-c",
            prev,
            foldSrc: [],
            deletedIds: [],
            inserted: [],
            updated: [],
            ridHighWater: 0,
        });
        assert.deepEqual(ops, [], "empty foldSrc + empty declarations retire nothing — absence is not retirement (#9570)");
    }
});

test("#9362: the fold declares EVERY reasoning rid it carries — a reasoning U the blank declaration missed still lands (the birth-without-D leak closed)", { timeout: 60_000 }, () => {
    const { st, sid, SYSTEM, config, foldSrc, foldState } = setup("reasoning");
    const delta = kernel.computeFoldDelta({ messages: structuredClone(foldSrc) as never, state: structuredClone(foldState) as never, config, tokenCount: 800, renderTags: "none" });
    // The reasoning row survives the fold in `updated` with changed (blanked) bytes.
    const reasoningUpdated = delta.updated.filter((u) => u.message.contentType === "reasoning");
    assert.ok(reasoningUpdated.length > 0, "the fold delta carries the reasoning row");
    // Simulate the #9362 production gap: the kernel's blank declaration MISSES the
    // reasoning rid (reasoningBlankRefs empty — as when the row is below the blank
    // threshold but its bytes still change on the fold re-render; production rid 154).
    const gapDelta = { ...delta, reasoningBlankRefs: [] };
    const blankRidsOnly = reasoningBlankRidsFromRefs(gapDelta.reasoningBlankRefs);
    assert.equal(blankRidsOnly.size, 0, "the blank declaration missed the reasoning rid");
    // Without the fix's declaration the armed U-gate faults — the #9362 leak: the whole
    // booking aborts atomically, so neither the D-retirement nor the carrier lands and
    // the block is left born-but-never-retired (gate [5] "块出生没有退休批次").
    assert.throws(
        () => recordEgressFoldDelta({ store: st, sessionId: sid, foldSrc, deletedIds: gapDelta.deletedIds, inserted: gapDelta.inserted, updated: gapDelta.updated, systemText: SYSTEM, nowMs: 2_000, reasoningBlankRids: blankRidsOnly }),
        EgressInvariantFaultError,
        "a reasoning U the blank declaration missed faults without the complete declaration",
    );
    assert.equal(uRows(st, sid).length, 0, "the fault is atomic — nothing was written");
    // The fix: declare every reasoning rid the delta carries (from `updated`), not just
    // the ones the kernel's blank node happened to zero — through the REAL production
    // helper, so a wiring regression in src/plugin.ts is caught here.
    const reasoningReclaimRids = foldReasoningReclaimRids(gapDelta.reasoningBlankRefs, gapDelta.updated);
    assert.ok(reasoningReclaimRids.size > 0, "the fix's declaration covers the reasoning rid");
    // With it the booking lands: the carrier is live and the covered rows retire — the
    // D-retirement + carrier #9362 lost, now written.
    const postView = recordEgressFoldDelta({ store: st, sessionId: sid, foldSrc, deletedIds: gapDelta.deletedIds, inserted: gapDelta.inserted, updated: gapDelta.updated, systemText: SYSTEM, nowMs: 2_000, reasoningBlankRids: reasoningReclaimRids, truncatedRids: egressTruncationRids(foldState) });
    assert.ok(postView.some((r) => r.type === "acp_summary"), "the carrier lands");
    for (const deletedId of gapDelta.deletedIds) {
        const serverRid = /^r(\d+)$/.exec(deletedId)?.[1];
        if (serverRid) assert.ok(!postView.some((r) => r.rid === Number(serverRid)), `rid ${serverRid} retired (the D-retirement #9362 lost)`);
    }
});

test("#9362 negative: the complete reasoning declaration does NOT exempt non-reasoning drift — the fold U-gate stays armed", { timeout: 60_000 }, () => {
    const { st, sid, SYSTEM, config, foldSrc, foldState } = setup("reasoning");
    const delta = kernel.computeFoldDelta({ messages: structuredClone(foldSrc) as never, state: structuredClone(foldState) as never, config, tokenCount: 800, renderTags: "none" });
    const reasoningRids = foldReasoningReclaimRids(delta.reasoningBlankRefs, delta.updated);
    assert.ok(reasoningRids.size > 0, "the delta carries a reasoning rid to declare");
    // Simulate non-reasoning drift: a surviving TEXT row whose content genuinely
    // changed. The #9619 kernel fix declares only genuinely-changed survivors, so an
    // unchanged text row is no longer in `updated` — inject a real drift onto one.
    const deletedIds = new Set(delta.deletedIds);
    const textSurvivor = (foldSrc ?? []).find((m) => m.contentType !== "reasoning" && !deletedIds.has(m.id));
    assert.ok(textSurvivor, "the fold has a non-reasoning survivor to drift");
    const drifted = {
        ...delta,
        updated: [...delta.updated, { id: textSurvivor.id, message: { ...textSurvivor, text: `${textSurvivor.text ?? ""} DRIFT` } }],
    };
    // The reasoning U is exempt, but the TEXT drift U is not → still faults. The
    // declaration is provenance-scoped to reasoning rows, not a blanket exemption.
    assert.throws(
        () => recordEgressFoldDelta({ store: st, sessionId: sid, foldSrc, deletedIds: drifted.deletedIds, inserted: drifted.inserted, updated: drifted.updated, systemText: SYSTEM, nowMs: 2_000, reasoningBlankRids: reasoningRids, truncatedRids: egressTruncationRids(foldState) }),
        EgressInvariantFaultError,
        "non-reasoning drift faults even with the complete reasoning declaration",
    );
    assert.equal(uRows(st, sid).length, 0, "the fault is atomic — nothing was written");
});

test("#9619: a fold that only retires + inserts declares NO survivor update — unchanged rows stay frozen (the issue's all-survivors false-U → armed 500)", { timeout: 60_000 }, () => {
    const { st, sid, config, foldSrc, foldState, prevView } = setup("plain");
    const delta = kernel.computeFoldDelta({ messages: structuredClone(foldSrc) as never, state: structuredClone(foldState) as never, config, tokenCount: 800, renderTags: "none" });
    // computeFoldDelta retires the covered rows (D) and inserts the summary block (I);
    // it does NOT touch the surviving rows. Pre-#9619 it declared EVERY survivor
    // `updated` (a full re-render with zero content comparison), so the host emitted a
    // false U per survivor. On an armed lane a non-exempt U is a permanent 500 — the
    // issue's report. The fix declares a survivor `updated` only when its content truly
    // changed (timestamp decoration `ts` excluded from the comparison).
    const deleted = new Set(delta.deletedIds);
    const survivors = (foldSrc ?? []).filter((m) => !deleted.has(m.id));
    assert.ok(survivors.length >= 2, "the scenario keeps surviving rows to protect");
    const updatedIds = new Set(delta.updated.map((u) => u.id));
    for (const s of survivors) {
        assert.ok(!updatedIds.has(s.id), `#9619: unchanged survivor ${s.id} must NOT be declared updated`);
    }
    assert.equal(delta.updated.length, 0, "#9619: retire + insert only ⇒ no survivor is declared updated");
    // The booked delta therefore carries no U — the false-500 is gone — and never leaks
    // the ledger write-nonce `_wn` (#9612) into fresh bytes (replaying it back through the
    // write seam would trip the read-back corruption guard).
    const opsB = buildFoldDeltaOps({
        sessionId: sid,
        prev: prevView,
        foldSrc,
        deletedIds: delta.deletedIds,
        inserted: delta.inserted,
        updated: delta.updated,
        ridHighWater: st.egressStateMaxRid?.(sid) ?? 0,
    });
    assert.equal(opsB.filter((op) => op.type === "U").length, 0, "#9619: zero U ops — unchanged rows stay frozen");
    assert.ok(opsB.some((op) => op.type === "D"), "the covered rows still retire");
    for (const op of opsB) {
        // Narrow to the bytes-carrying ops (I/U): DeleteOp is {start,end} and has
        // neither rid nor bytes. Every booked I/U byte string must be nonce-free.
        if (op.type === "I" || op.type === "U") {
            assert.ok(!op.bytes.includes(EGRESS_WRITE_NONCE_KEY), `#9619: op rid ${op.rid} leaked the write nonce "${EGRESS_WRITE_NONCE_KEY}"`);
        }
    }
});

test("#9619 (timestamps on): the ts decoration alone never declares a survivor updated — ledger bytes carry no ts, the re-render stamps it, and the old host byte-compare mistook that for content (false U → armed 500)", { timeout: 60_000 }, () => {
    // kernelTs (timestamps ON) re-renders survivors with a `ts` stamp the ledger
    // (booked from `stamped`, which has no `ts`) never carried. Pre-#9619 the kernel
    // declared EVERY survivor updated and the host byte-compared ledger-vs-render: the
    // `ts` mismatch looked like content change → a false U per survivor → armed 500.
    // The kernel now excludes `ts` from the changed-or-not judgment, so the decoration
    // declares nothing and no false U is ever emitted.
    const { st, sid, config, foldSrc, foldState, prevView } = setup("plain", kernelTs);
    const delta = kernelTs.computeFoldDelta({ messages: structuredClone(foldSrc) as never, state: structuredClone(foldState) as never, config, tokenCount: 800, renderTags: "none" });
    // Prove the scenario really carries the ts mismatch: the fold re-render stamps `ts`
    // on survivors while the ledger-derived foldSrc rows have none. Without this the test
    // would be vacuous (a harness where ts never appears could not catch the bug).
    const render = kernelTs.processTurn({ messages: structuredClone(foldSrc) as never, state: structuredClone(foldState) as never, config, tokenCount: 800, renderTags: "none" }).messages;
    const renderById = new Map(render.map((m) => [m.id, m]));
    const deleted = new Set(delta.deletedIds);
    const survivors = (foldSrc ?? []).filter((m) => !deleted.has(m.id));
    assert.ok(survivors.length >= 2, "the scenario keeps surviving rows to protect");
    let tsMismatch = 0;
    for (const s of survivors) {
        const r = renderById.get(s.id);
        if (r !== undefined && (s as { ts?: unknown }).ts === undefined && (r as { ts?: unknown }).ts !== undefined) tsMismatch++;
    }
    assert.ok(tsMismatch > 0, "#9619 (ts on): the re-render stamps ts on survivors the ledger never carried — the mismatch the old code misread as content");
    // The fix: ts excluded ⇒ no survivor declared updated ⇒ no false U.
    const updatedIds = new Set(delta.updated.map((u) => u.id));
    for (const s of survivors) {
        assert.ok(!updatedIds.has(s.id), `#9619 (ts on): unchanged survivor ${s.id} must NOT be declared updated despite its ts stamp`);
    }
    assert.equal(delta.updated.length, 0, "#9619 (ts on): ts decoration alone declares nothing updated");
    const opsB = buildFoldDeltaOps({ sessionId: sid, prev: prevView, foldSrc, deletedIds: delta.deletedIds, inserted: delta.inserted, updated: delta.updated, ridHighWater: st.egressStateMaxRid?.(sid) ?? 0 });
    assert.equal(opsB.filter((op) => op.type === "U").length, 0, "#9619 (ts on): zero U ops — the ts decoration no longer produces a false update");
    assert.ok(opsB.some((op) => op.type === "D"), "the covered rows still retire");
    for (const op of opsB) {
        // Narrow to the bytes-carrying ops (I/U): DeleteOp is {start,end} and has
        // neither rid nor bytes. Every booked I/U byte string must be nonce-free.
        if (op.type === "I" || op.type === "U") {
            assert.ok(!op.bytes.includes(EGRESS_WRITE_NONCE_KEY), `#9619 (ts on): op rid ${op.rid} leaked the write nonce "${EGRESS_WRITE_NONCE_KEY}"`);
        }
    }
});
