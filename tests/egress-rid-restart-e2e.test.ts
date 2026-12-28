/**
 * E2E — server restart + client restart, before AND after compression:
 * the numbering never moves and the 2026-11-28/29/29b incident classes are
 * structurally impossible (2026-11-28 owner ruling, discussions/7903,
 * PR #7910; 2026-11-29 live rid stamp; 2026-11-29b part flag; 2026-12-02 part_num INT (#8098)).
 *
 * Incident 1 (2026-11-28, session 01a2222a, owner's box): a turn with a
 * MULTI-PART assistant message (reasoning + text → two rows under one
 * element msgid) was recorded; the client restarted (in-memory pf state
 * died) and resent the FULL conversation; the first diff turn after the
 * restart stamped a kernel citation number onto a live row that already
 * owned it → the batch was refused → and because the identical diff
 * repeats every turn, the egress record FROZE for the rest of the
 * session. Root cause: two number issuers (live kernel counter vs
 * cold-rebuilt m+rid) disagreed by one.
 *
 * Incident 2 (2026-11-29, owner's box): even after the #7910 fix, a
 * first-ever restart re-stamped EVERY message's tag (+1, old foreign tag
 * left inside the new one) because the live counter and the cold rebuild
 * still used different spaces. Fixed by the sentinel rid 0 (system row)
 * + stampEgressRids — live and cold are ONE space by construction.
 *
 * Incident 3 (2026-11-29, session 01a225a7, owner's box): after #7943,
 * a restart STILL rewrote one message — the text PART of a multi-part
 * assistant reply (wire id "92673bc1#p1"): a U op prepended a FRESH tag
 * (m00005) before the old one (m00003). Root cause: the cold-load refs
 * overlay keyed the map by the ELEMENT msgid ("92673bc1"), but the
 * kernel looks up by the WIRE id ("92673bc1#p1") → miss; the stamped
 * number then failed the kernel's collision check (byRef was seeded by
 * the overlay) and the counter re-minted it. Fixed by the explicit
 * part_num column (owner ruling: "clearly flagged p1 p2"; INT since 2026-12-02, #8098) — the overlay
 * keys BOTH ids. THIS TEST MISSED INCIDENT 3 ON PURPOSE-BUILD: the old
 * version drove only the proxy-side record+stamp and never ran the
 * kernel's assignRefs — the drift happens in the kernel's in-memory
 * map. This revision runs the REAL kernel code (assignRefs +
 * renderVisibleRefs, dynamic import like the other kernel-loop tests) in
 * every phase, and records what the KERNEL RENDERS (tagged bytes),
 * exactly like production's record lane sees.
 *
 * Owner acceptance (2026-11-29, all three pinned here):
 *   - the model-visible numbers are IDENTICAL before and after every
 *     restart — before compression, after compression, a byte is never
 *     changed;
 *   - NO U op ever occurs in this whole test (nothing is edited and a
 *     fold emits D+I, never U) — "除非压缩或者故意调用了U 否则U永远不应该发生";
 *   - new rows take fresh rids strictly above the frontier (numbering
 *     continues auto-incrementing across server AND client restarts,
 *     before AND after compression);
 *   - a fold's summary takes a FRESH rid; retired rids stay spent forever;
 *   - nothing throws: no cited-number collision, no "already live".
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { recordEgressTurn, type EgressOpLogStore, type EgressSourceMsg } from "../src/storage/egress-record.ts";
import { planEgressTurn } from "../src/server/egress-turn-planner.ts";;
import { openSqliteDatabase } from "../src/storage/driver.ts";
import { stampEgressRids } from "../src/server/egress-lane-io.ts";
import { rebuildEgressKstateOverlay, egressBlockView } from "../src/storage/egress-block.ts";
import type { BiliMessage } from "acp-kernel/wire";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-egress-rid-restart-"));
process.env.BILI_CONFIG_FILE = path.join(dir, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_TEST_FORCE_FULL_DDL = "1";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
process.env.BILI_PERSIST_ZSTD = "0";

// The REAL kernel code (same dynamic-import pattern as
// tests/cache-theorem.test.ts): assignRefs is where the ref map lives in
// production, renderVisibleRefs is where the tags enter the bytes.
const { assignRefs, highestUsedIndex } = await import("../kernel/src/refs.js");
const { renderVisibleRefs } = await import("../kernel/src/render-refs.js");

const SID = "sess-rid-restart";
const M = (id: string, text: string, role = "user", contentType?: string) =>
    ({ id, role, text, ...(contentType ? { contentType } : {}) }) as EgressSourceMsg;

/** the live stamp: what the record lane stamps for this exact conversation
 *  on this exact store. #8908: rows bind BY RID ALONE — the conversation
 *  passed here is the LOG-REBUILT (acp-tagged) core, exactly what
 *  production's steady turns stamp (the swapped core is rebuildCoreFromLog,
 *  egress-lane-io.ts requestCore): tagged rows keep their numbers, an
 *  untagged fresh tail takes the next number above the frontier. Stamping
 *  the RAW client bytes instead would (correctly) re-issue fresh rids —
 *  production never stamps raw untagged bytes on a steady turn. */
const stamps = (st: EgressOpLogStore, msgs: EgressSourceMsg[]): (number | undefined)[] =>
    (stampEgressRids(st, SID, msgs as unknown as BiliMessage[], undefined) as Array<{ ledgerSeq?: number }>).map((m) => m.ledgerSeq);

/** The kernel's in-memory ref state between turns (exactly what the
 *  production kernel process keeps: the ref map + the counter cursor). */
interface KernelSim {
    byRaw: Record<string, string>;
    byRef: Record<string, string>;
    nextIndex: number;
}
const freshKernel = (): KernelSim => ({ byRaw: {}, byRef: {}, nextIndex: highestUsedIndex({ byRaw: {}, byRef: {} }) + 1 });
/** The COLD kernel after a server restart: the seed is EXACTLY what the
 *  store's cold load rebuilds (shadow load → rebuildEgressKstateOverlay
 *  over the materialized view). No persisted cursor exists — nextIndex
 *  resets, and allocateFreeRef skips the seeded refs (production shape). */
const coldKernel = (st: EgressOpLogStore): KernelSim => {
    // the concrete store (UnifiedStore) carries the raw db handle; the
    // minimal EgressOpLogStore interface does not.
    const db = (st as unknown as { db: import("../src/storage/driver.js").SqliteDatabase }).db;
    // #9143: the load source — materialized blocks + bounded residual point query.
    const overlay = rebuildEgressKstateOverlay(egressBlockView(db, SID), st.egressStateView(SID)) as {
        messageRefs?: { byRaw: Record<string, string>; byRef: Record<string, string> };
    };
    // The kernel never persists its cursor: every turn derives
    // nextIndex = highestUsedIndex(live map) + 1 (compress.ts:1353 /
    // rebuild.ts:38). The cold seed must reproduce that derivation —
    // otherwise a post-fold restart would start the counter at 1 and
    // re-mint RETIRED numbers (the ids-never-reused contract).
    return {
        byRaw: overlay.messageRefs?.byRaw ?? {},
        byRef: overlay.messageRefs?.byRef ?? {},
        nextIndex: highestUsedIndex(overlay.messageRefs ?? { byRaw: {}, byRef: {} }) + 1,
    };
};
/** ONE production turn: stamp → real assignRefs → real render (tags into
 *  the bytes) → record what the kernel rendered. Returns the rendered
 *  bytes (what the record lane actually stored) and the live ref map. */
const kernelTurn = (st: EgressOpLogStore, k: KernelSim, msgs: EgressSourceMsg[]) => {
    const stamped = stampEgressRids(st, SID, msgs as unknown as BiliMessage[], undefined) as Array<BiliMessage & { ledgerSeq?: number }>;
    const res = assignRefs(stamped as never, {
        existing: { byRaw: k.byRaw, byRef: k.byRef },
        nextIndex: k.nextIndex,
    }) as { map: { byRaw: Record<string, string>; byRef: Record<string, string> }; nextIndex: number };
    k.byRaw = res.map.byRaw;
    k.byRef = res.map.byRef;
    k.nextIndex = res.nextIndex;
    const rendered = renderVisibleRefs(
        stamped as never,
        { messageRefs: res.map } as never,
        (t: string) => Math.ceil(t.length / 4),
        "all",
        false,
    ) as EgressSourceMsg[];
    return { rendered, refs: res.map };
};

test("restart both endpoints (before AND after compression): bytes and numbers never move", { timeout: 90_000 }, () => {
    setRegistryForTest({});
    const openStores: SessionStore[] = [];
    const open = () => {
        const s = new SessionStore({ dir: path.join(dir, "sessions"), enabled: true, debounceMs: 15 });
        openStores.push(s);
        _setStoreForTest(s);
        return s;
    };
    let db: ReturnType<typeof openSqliteDatabase>["db"] | null = null;
    const vd = (): ReturnType<typeof openSqliteDatabase>["db"] => {
        if (db === null) db = openSqliteDatabase(path.join(dir, "sessions", "index.db")).db;
        return db;
    };
    /** Owner acceptance (2026-12-16 no-U ruling): a U row in egress_flow is
     *  an ERROR — the only designed exception is the armed system cache-anchor
     *  refresh. This test does no armed system updates per-turn, so the flow
     *  must stay U-free at every checkpoint. */
    const assertNoU = (label: string) => {
        const u = (vd().prepare("SELECT op_seq FROM egress_flow WHERE session_id = ? AND row_type = 'U'").all(SID) as Array<{ op_seq: number }>).map((r) => r.op_seq);
        assert.equal(u.length, 0, `${label}: NO U ops (nothing was edited; folds emit D+I, never U) — got U at op_seq ${u.join(",")}`);
    };
    try {
        // ================= phase 1 — the live session =================
        const store1 = open();
        const st1 = store1.egressOpLogStore();
        assert.ok(st1, "unified egress op-log store present");
        const k1 = freshKernel();

        // turn 1: a user message + a MULTI-PART assistant reply (the
        // incident shape: reasoning head + text part under one element
        // msgid "a1" — the WIRE ids are "a1" and "a1#p1", exactly like
        // production's "92673bc1"/"92673bc1#p1").
        const t1 = [
            M("u1", "hello"),
            M("a1", "reasoning…", "assistant"),
            M("a1#p1", "the answer", "assistant"),
        ];
        let { rendered: r1, refs: m1 } = kernelTurn(st1, k1, t1);
        let view = recordEgressTurn(planEgressTurn({ store: st1, sessionId: SID, prev: undefined, conversation: r1, systemText: "SYS", nowMs: 1_000 }));
        assert.deepEqual(view.map((r) => [r.msgid, r.rid]), [
            ["egress-system", 0], ["u1", 1], ["a1", 2], ["a1", 3],
        ], "turn 1: system sentinel 0, user + two parts of the assistant element (shared element msgid, Path A), rids dense from 1");
        // the state rows carry the explicit part flag (owner ruling
        // "clearly flagged p1 p2"; INT ordinal since 2026-12-02, #8098):
        // the text part's ordinal is stored, the head part
        // (wire id == element id) is NULL.
        const partRows = vd().prepare("SELECT rid, msgid, part_num FROM egress_state WHERE session_id = ? ORDER BY pos").all(SID) as Array<{ rid: number; msgid: string; part_num: number | null }>;
        assert.deepEqual(
            partRows.map((r) => [r.rid, r.msgid, r.part_num]),
            [[0, "egress-system", null], [1, "u1", null], [2, "a1", null], [3, "a1", 1]],
            "part_num: only the #pN part is flagged (NULL for the head row — wire id == element id)",
        );
        // the LIVE numbers: u1=m00001, a1=m00002, a1#p1=m00003 — exactly
        // the fresh-session kernel values (the stamp IS the kernel space).
        assert.deepEqual(stamps(st1, r1), [1, 2, 3], "live stamp turn 1 (log-rebuilt bytes): first real message is m00001");
        assert.deepEqual([m1.byRaw["u1"], m1.byRaw["a1"], m1.byRaw["a1#p1"]], ["m00001", "m00002", "m00003"], "kernel refs turn 1");
        assertNoU("turn 1");

        // turn 2: the tail grows (the client is still alive here). The
        // conversation the lane stamps is the SWAPPED core: the existing
        // rows are the log-rebuilt (acp-tagged) bytes r1 — they keep their
        // numbers — and only the genuinely fresh tail (u2) is raw. Stamping
        // the raw client bytes instead would re-issue fresh rids for the
        // whole conversation, which production never does on a steady turn.
        const t2 = [...r1, M("u2", "more")];
        let { rendered: r2 } = kernelTurn(st1, k1, t2);
        view = recordEgressTurn(planEgressTurn({ store: st1, sessionId: SID, prev: view, baseSeq: st1.egressStateMaxSeq(SID), conversation: r2, systemText: "SYS", nowMs: 2_000 }));
        assert.deepEqual(view.map((r) => r.rid!), [0, 1, 2, 3, 4], "turn 2: u2 takes rid 4");
        assert.equal(k1.byRaw["u2"], "m00004", "kernel refs turn 2: u2 = m00004");
        assert.deepEqual(stamps(st1, r2), [1, 2, 3, 4], "live stamp turn 2 (log-rebuilt bytes): existing rows keep their numbers, u2 = m00004");
        assertNoU("turn 2");
        const renderedBytesBefore = view.map((r) => [r.rid, r.bytes] as const);

        // ============ phase 2 — the SERVER restarts ====================
        // The process dies: every in-memory view, cursor and ledger is
        // gone; only the on-disk tables survive. A new process opens the
        // SAME directory (cold load). The kernel gets a COLD seed from
        // the egress kstate overlay (the production cold-load path).
        store1.closeQuietly();
        openStores.splice(openStores.indexOf(store1), 1);
        const store2 = open();
        const st2 = store2.egressOpLogStore();
        assert.ok(st2, "the restarted server exposes the egress op-log store");
        const k2 = coldKernel(st2);

        // THE INCIDENT-3 REGRESSION PIN: the cold seed must key the
        // PART-SUFFIXED wire id too — not just the element msgid.
        assert.deepEqual(
            [k2.byRaw["u1"], k2.byRaw["a1"], k2.byRaw["a1#p1"], k2.byRef["m00003"]],
            ["m00001", "m00002", "m00003", "a1#p1"],
            "cold kernel seed keys BOTH the element id and the part id (incident 3: the #p1 id missed and re-minted on restart); byRef is the WIRE id, exactly like the kernel's live map",
        );

        // the cold-loaded view is byte-identical to the pre-restart one —
        // nothing was renumbered, nothing was re-issued
        assert.deepEqual(
            st2.egressStateView(SID).map((r) => [r.rid, r.bytes] as const),
            renderedBytesBefore,
            "server restart: the view comes back from disk, rows keep their rids and bytes",
        );
        // the full production loop on the restarted server: resend the
        // same conversation. The lane's swapped core is the log-rebuilt
        // TAGGED bytes (r2) — every row, u2 included, is now existing — so
        // the cold-seeded kernel must mint NOTHING and render byte-identical
        // tags (a byte never changes).
        let { rendered: r2b, refs: m2 } = kernelTurn(st2, k2, r2);
        assert.deepEqual(m2.byRaw, k1.byRaw, "server restart: the real kernel keeps every live number (no re-mint)");
        assert.deepEqual(r2b.map((m) => m.text), r2.map((m) => m.text), "server restart: the rendered bytes are byte-identical");
        assert.deepEqual(stamps(st2, r2b), [1, 2, 3, 4], "server restart: the LIVE stamp is byte-identical (m00001..m00004 both sides)");
        view = recordEgressTurn(planEgressTurn({ store: st2, sessionId: SID, prev: st2.egressStateView(SID), baseSeq: st2.egressStateMaxSeq(SID), conversation: r2b, systemText: "SYS", nowMs: 2_500 }));
        assert.deepEqual(view.map((r) => [r.rid, r.bytes] as const), renderedBytesBefore, "server restart: the record wrote ZERO changes");
        assertNoU("server restart");

        // ============ phase 3 — the CLIENT restarts ====================
        // The client lost its in-memory state and resends the FULL
        // conversation (no pf headers), now with a fresh message at the
        // tail. The prepare layer reads `prev` from the store — exactly
        // like the lane's record call does.
        // The client resends with a fresh tail (u3). The lane stamps the
        // swapped core r2 (tagged, existing) + the raw fresh tail u3.
        const t3 = [...r2, M("u3", "after the client restarted")];
        let { rendered: r3 } = kernelTurn(st2, k2, t3);
        view = recordEgressTurn(planEgressTurn({
            store: st2, sessionId: SID, prev: st2.egressStateView(SID), baseSeq: st2.egressStateMaxSeq(SID),
            conversation: r3, systemText: "SYS", nowMs: 3_000,
        }));
        assert.deepEqual(view.map((r) => r.rid!), [0, 1, 2, 3, 4, 5], "client restart: u3 takes rid 5 — numbering CONTINUED across both restarts");
        assert.equal(k2.byRaw["u3"], "m00005", "client restart: u3 = m00005 in the real kernel");
        assert.ok(view.filter((r) => r.rid! <= 4).every((r) => renderedBytesBefore.find((p) => p[0] === r.rid)![1] === r.bytes), "pre-restart rows are byte-identical (no renumber, no rewrite)");
        assertNoU("client restart");

        // ============ phase 4 — a FOLD (compression) ==================
        // The incident's fatal combo: fold + restarted endpoints. The
        // summary takes a FRESH rid above the frontier; the retired range
        // (2..4) stays spent forever; survivors keep bytes AND numbers.
        // The fold conversation: survivors (u1, u3) keep their RECORDED
        // (tagged) bytes — r3[0] and r3[4] — so they bind to their existing
        // rids; only the summary is a fresh row. #9298: a plain upsert never
        // retires a range — the compress-fold booking (fold:true) is the ONE
        // view-path writer that emits D for the covered cells.
        const t4 = [r3[0]!, M("sum", "Folded the early exchange", "assistant", "acp_summary"), r3[4]!];
        let { rendered: r4 } = kernelTurn(st2, k2, t4);
        view = recordEgressTurn(planEgressTurn({ store: st2, sessionId: SID, prev: view, baseSeq: st2.egressStateMaxSeq(SID), conversation: r4, systemText: "SYS", nowMs: 4_000, fold: true }));
        const sumRow = view.find((r) => r.msgid === "sum");
        assert.ok(sumRow, "the fold recorded its summary row");
        assert.equal(sumRow!.rid!, 6, "the summary takes the next FRESH rid (frontier was 5)");
        assert.equal(k2.byRaw["sum"], "m00006", "the real kernel numbers the summary m00006");
        assert.deepEqual(view.map((r) => r.msgid), ["egress-system", "u1", "sum", "u3"], "the folded range is gone from the live view; its rids are retired");
        assert.deepEqual(view.map((r) => r.rid!), [0, 1, 6, 5], "survivors keep their rids across the fold");
        assertNoU("fold");

        // ============ phase 5 — restart AGAIN, now post-compression ====
        // The acceptance runs on BOTH sides of a fold: the compressed
        // view must also come back from disk byte-identical, and the
        // numbering must keep auto-incrementing past the fold.
        store2.closeQuietly();
        openStores.splice(openStores.indexOf(store2), 1);
        const store3 = open();
        const st3 = store3.egressOpLogStore();
        assert.ok(st3, "second server restart exposes the egress op-log store");
        const postFoldBytes = view.map((r) => [r.rid, r.bytes] as const);
        assert.deepEqual(
            st3.egressStateView(SID).map((r) => [r.rid, r.bytes] as const),
            postFoldBytes,
            "restart AFTER compression: the folded view comes back from disk, one byte for the change",
        );
        assert.deepEqual(stamps(st3, r4), [1, 6, 5], "post-compression stamp: u1=m00001, summary=m00006, u3=m00005 — nothing moved");

        // the post-fold production loop with a COLD kernel: the retired
        // part (a1#p1) is gone from the seed; nothing re-mints.
        const k3 = coldKernel(st3);
        assert.equal(k3.byRaw["sum"], "m00006", "post-fold cold seed keeps the summary's number");
        assert.equal(k3.byRaw["a1#p1"], undefined, "post-fold cold seed: the folded part is not addressable any more");

        // and the numbering still auto-increments past the fold. The swapped
        // core is the folded tagged conversation r4 (u1/sum/u3 all existing);
        // only the fresh tail u4 is raw, taking rid 7 above the post-fold
        // frontier 6.
        const t5 = [...r4, M("u4", "one more")];
        let { rendered: r5 } = kernelTurn(st3, k3, t5);
        view = recordEgressTurn(planEgressTurn({ store: st3, sessionId: SID, prev: st3.egressStateView(SID), baseSeq: st3.egressStateMaxSeq(SID), conversation: r5, systemText: "SYS", nowMs: 5_000 }));
        assert.deepEqual(view.map((r) => r.rid!), [0, 1, 6, 5, 7], "post-fold: u4 takes rid 7 — the retired 2/3/4 are never re-issued");
        assert.equal(k3.byRaw["u4"], "m00007", "post-fold: the real kernel numbers u4 m00007");
        assert.deepEqual(stamps(st3, r5), [1, 6, 5, 7], "post-fold stamp: the fresh row is m00007, the survivors are untouched");
        assert.ok(r5.every((m) => typeof m.text === "string" && m.text.length > 0), "post-fold render: every message carried its rendered bytes");
        const last = r5[r5.length - 1].text as string;
        assert.ok(last.startsWith("<acp ") && last.includes("m00007") && last.endsWith("one more"), `post-fold render: the fresh message carries its m00007 tag (got ${JSON.stringify(last)})`);
        assertNoU("post-fold turn");

        // the model-visible tag is derived from the rid at render time —
        // the kernel and the egress plane share ONE number by
        // construction (this is what the dead cited-number path could
        // never guarantee).
        const tag = (r: { rid?: number }) => "m" + String(r.rid).padStart(5, "0");
        assert.equal(tag(sumRow!), "m00006", "the model would see the summary as m00006");

        // the state rows point at their producing flow op (the owner's
        // checkpoint-table seam: the pointer may later target historical
        // ops, which is why it is called op_seq and not last_op_seq).
        const rows = vd().prepare("SELECT rid, op_seq FROM egress_state WHERE session_id = ? ORDER BY rid").all(SID) as Array<{ rid: number; op_seq: number }>;
        assert.ok(rows.every((r) => Number.isInteger(r.op_seq) && r.op_seq >= 1), `every state row points at its producing op (rows: ${JSON.stringify(rows)})`);
        const sysRow = rows.find((r) => r.rid === 0)!;
        assert.equal(sysRow.op_seq, 1, "the system row's op_seq is its own first op");

        // FINAL: across the whole session — 5 turns, 2 server restarts,
        // 1 client restart, 1 fold — the flow contains NO U op at all.
        const allU = (vd().prepare("SELECT COUNT(*) AS c FROM egress_flow WHERE session_id = ? AND row_type = 'U'").get(SID) as { c: number }).c;
        assert.equal(allU, 0, "whole session: zero U ops (2026-12-16 no-U ruling: accepted rows are frozen in every mode — folds emit D+I, edits are dropped, never updated in place)");
    } finally {
        for (const s of openStores) s.closeQuietly();
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* keep on failure */ }
    }
});
