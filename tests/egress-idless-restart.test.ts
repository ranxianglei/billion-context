/**
 * Regression (#8781/#8832 follow-up) — a LEGACY idless (pure proxy / MCP /
 * hash-id) session must keep every citation number across a server restart.
 *
 * The h_→r<rid> rewrite (#8781 / PR #8832) made the LIVE kernel id of an
 * idless row the server-issued r<rid>: stampEgressRids rewrites the content
 * hash on every prepare lane, and rows born after the rewrite carry r<rid>
 * natively. But rebuildEgressKstateOverlay keyed the cold ref map by the
 * RECORDED bytes.id — and a row recorded BEFORE the rewrite still has
 * bytes.id = h_. The cold kernel then MISSED byRaw for the live r<rid>, fell
 * through assignRefs' ledgerSeq stamp (byRef[m<rid>] was already occupied by
 * the h_ wire id) to allocateFreeRef, and RE-TAGGED the row on every restart
 * (m00001 → m00003) — violating the 2026-11-29 owner ruling that the LIVE
 * numbering and the COLD rebuild are one space ("bytes and numbers never
 * move", pinned by egress-rid-restart-e2e — which only ever exercised
 * CLIENT-id rows, u1/a1, so the idless class was uncovered). It also pointed
 * byRef at the dead h_ fingerprint, breaking compress-detect's ref→id lookup
 * (findIndex(cm.id === byRef[ref])).
 *
 * The fix (src/storage/egress-block.ts): for idless rows, ALSO seed the
 * server-issued r<rid> key and point byRef at the LIVE id. The bytes.id
 * (h_) seed stays, so pre-rewrite fingerprints still resolve. A NEW session
 * (bytes.id already r<rid>) is a no-op.
 *
 * This runs the REAL kernel (assignRefs + renderVisibleRefs, dynamic import
 * exactly like egress-rid-restart-e2e) — the drift lives in the kernel's
 * in-memory ref map, not in the store, so a store-only assertion would miss
 * it (incident 3's lesson).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { recordEgressTurn, type EgressOpLogStore, type EgressSourceMsg } from "../src/storage/egress-record.ts";
import { planEgressTurn } from "../src/server/egress-turn-planner.ts";
import { buildEgressViewRows } from "../src/storage/egress-view.ts";;
import { EGRESS_SYSTEM_MSGID, type EgressOp } from "../src/storage/egress-state.ts";
import { stampEgressRids } from "../src/server/egress-lane-io.ts";
import { rebuildEgressKstateOverlay, egressBlockView } from "../src/storage/egress-block.ts";
import type { BiliMessage } from "acp-kernel/wire";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-egress-idless-restart-"));
process.env.BILI_CONFIG_FILE = path.join(dir, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_TEST_FORCE_FULL_DDL = "1";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
process.env.BILI_PERSIST_ZSTD = "0";

const { assignRefs, highestUsedIndex } = await import("../kernel/src/refs.js");
const { renderVisibleRefs } = await import("../kernel/src/render-refs.js");

const SID = "sess-idless-restart-8781";
// Idless lanes: the codec mints h_ content-hash ids (no client msgid). Two
// distinct 16-hex fingerprints, exactly the wire shape EGRESS_H_ROOT_RE keys.
const H1 = "h_0123456789abcdef";
const H2 = "h_fedcba9876543210";
const M = (id: string, text: string, role = "user", contentType?: string) =>
    ({ id, role, text, ...(contentType ? { contentType } : {}) }) as EgressSourceMsg;

/** The kernel's in-memory ref state between turns (what the production kernel
 *  process keeps: the ref map + the counter cursor). */
interface KernelSim {
    byRaw: Record<string, string>;
    byRef: Record<string, string>;
    nextIndex: number;
}
/** The COLD kernel after a server restart: the seed is EXACTLY what the store's
 *  cold load rebuilds (rebuildEgressKstateOverlay over the materialized view)
 *  — identical to egress-rid-restart-e2e's coldKernel. */
const coldKernel = (st: EgressOpLogStore): KernelSim => {
    const db = (st as unknown as { db: import("../src/storage/driver.js").SqliteDatabase }).db;
    // #9143: the load source — materialized blocks + bounded residual point query.
    const overlay = rebuildEgressKstateOverlay(egressBlockView(db, SID), st.egressStateView(SID)) as {
        messageRefs?: { byRaw: Record<string, string>; byRef: Record<string, string> };
    };
    return {
        byRaw: overlay.messageRefs?.byRaw ?? {},
        byRef: overlay.messageRefs?.byRef ?? {},
        nextIndex: highestUsedIndex(overlay.messageRefs ?? { byRaw: {}, byRef: {} }) + 1,
    };
};

test("LEGACY idless session: restart keeps every citation number (no re-tag)", { timeout: 60_000 }, () => {
    setRegistryForTest({});
    const openStores: SessionStore[] = [];
    const open = () => {
        const s = new SessionStore({ dir: path.join(dir, "sessions"), enabled: true, debounceMs: 15 });
        openStores.push(s);
        _setStoreForTest(s);
        return s;
    };
    try {
        // ===== phase 1 — seed a LEGACY ledger =====
        // Pre-#8781 the record lane stored the kernel output with h_ content-
        // hash ids (stampEgressRids did not rewrite back then). #8953 made
        // recordEgressTurn HARD-FAULT on an h_ id (the identity chain broke, no
        // fingerprint fallback), so a legacy h_ ledger can no longer be minted
        // through the record API — seed it directly with InsertOps, the exact
        // rows a pre-rewrite session's log carries: idless (msgid ""), bytes.id
        // = h_, rids dense from 1 (system row = sentinel rid 0).
        const store1 = open();
        const st1 = store1.egressOpLogStore();
        assert.ok(st1, "unified egress op-log store present");
        const legacy = [M(H1, "hello"), M(H2, "hi there", "assistant")];
        const built = buildEgressViewRows(legacy, "SYS");
        const seedOps: EgressOp[] = built.map((row, i) => {
            const op: EgressOp = {
                type: "I",
                rid: row.msgid === EGRESS_SYSTEM_MSGID ? 0 : i,
                msgid: row.msgid,
                after: i === 0 ? null : i - 1,
                tokens: row.tokens,
                typeTag: row.type,
                direction: row.direction ?? "req",
                bytes: row.bytes,
                ts: 1_000,
            };
            if (row.role !== undefined) op.role = row.role;
            if (row.msgid === EGRESS_SYSTEM_MSGID) op.sysIn = "SYS";
            return op;
        });
        const view = st1.egressAppendTurn(SID, seedOps, st1.egressStateMaxSeq(SID), 1_000);
        assert.deepEqual(
            view.map((r) => [r.msgid, r.rid]),
            [["egress-system", 0], ["", 1], ["", 2]],
            "legacy rows: idless (msgid ''), rids dense from 1",
        );
        assert.equal(JSON.parse(view[1].bytes).id, H1, "legacy row bytes.id = the h_ fingerprint");
        assert.equal(JSON.parse(view[2].bytes).id, H2, "legacy row 2 bytes.id = the h_ fingerprint");

        // ===== phase 2 — the SERVER restarts =====
        store1.closeQuietly();
        openStores.splice(openStores.indexOf(store1), 1);
        const store2 = open();
        const st2 = store2.egressOpLogStore();
        assert.ok(st2, "the restarted server exposes the egress op-log store");
        const k2 = coldKernel(st2);

        // The cold seed keys the bytes.id fingerprint (unchanged) AND — the fix
        // — the server-issued r<rid>, with byRef pointing at the LIVE id.
        assert.equal(k2.byRaw[H1], "m00001", "cold seed keeps the h_ fingerprint key (pre-rewrite citations resolve)");
        assert.equal(k2.byRaw["r1"], "m00001", "the fix seeds the server-issued r<rid> key");
        assert.equal(k2.byRaw["r2"], "m00002", "the fix seeds row 2's r<rid>");
        assert.equal(k2.byRef["m00001"], "r1", "byRef[m00001] = the LIVE id (not the dead h_ fingerprint)");

        // ===== phase 3 — a live turn after restart =====
        // Post-#8908 stampEgressRids binds a row by the rid it ALREADY carries
        // (the #8781 h_→r<rid> content-hash rewrite is gone), so a legacy
        // session's live kernel input is the server-issued r<rid> the client
        // saw in the ACP tag — stampEgressRids binds it to the seeded ledger
        // row (no re-mint), exactly like the NEW-session test below. The fix
        // under test (phase 2) seeds byRaw for BOTH the h_ fingerprint and the
        // r<rid>, so the cold kernel resolves the echoed r<rid> to m00001.
        const echoed = [M("r1", "hello"), M("r2", "hi there", "assistant")] as Array<BiliMessage & { ledgerSeq?: number }>;
        const stamped = stampEgressRids(st2, SID, echoed as unknown as BiliMessage[], undefined) as Array<BiliMessage & { ledgerSeq?: number }>;
        assert.deepEqual(stamped.map((m) => m.id), ["r1", "r2"], "stampEgressRids binds the echoed r<rid> (no re-mint)");
        assert.deepEqual(stamped.map((m) => m.ledgerSeq), [1, 2], "the bound rows carry the seeded ledger positions (rid 1,2), not fresh mints");

        // The real kernel, cold-seeded, must keep m00001/m00002 — mint NOTHING.
        // egressPlaneOn:true also pins that r<rid> never trips the #8797 tripwire
        // (only h_ content hashes do).
        const res = assignRefs(stamped as never, {
            existing: { byRaw: k2.byRaw, byRef: k2.byRef },
            nextIndex: k2.nextIndex,
            egressPlaneOn: true,
        }) as { map: { byRaw: Record<string, string>; byRef: Record<string, string> }; nextIndex: number };
        assert.equal(res.map.byRaw["r1"], "m00001", "legacy row 1 keeps m00001 across restart (no re-tag)");
        assert.equal(res.map.byRaw["r2"], "m00002", "legacy row 2 keeps m00002 across restart (no re-tag)");
        assert.equal(res.map.byRaw[H1], "m00001", "the h_ fingerprint key still resolves to m00001");
        assert.equal(res.map.byRef["m00001"], "r1", "byRef still points at the live r<rid>");

        // The rendered tags use the SAME numbers — compress-detect's ref→id
        // lookup (findIndex(cm.id === byRef[ref])) finds the row, not the dead hash.
        const rendered = renderVisibleRefs(
            stamped as never,
            { messageRefs: res.map } as never,
            (t: string) => Math.ceil(t.length / 4),
            "all",
            false,
        ) as EgressSourceMsg[];
        const renderedText = (m: EgressSourceMsg): string => (typeof m.text === "string" ? m.text : "");
        assert.match(renderedText(rendered[0]), /m00001/, "row 1 renders its ORIGINAL citation number m00001");
        assert.match(renderedText(rendered[1]), /m00002/, "row 2 renders its ORIGINAL citation number m00002");
    } finally {
        for (const s of openStores) s.closeQuietly();
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* keep on failure */ }
    }
});

test("NEW idless session (bytes.id already r<rid>): restart stays stable; r<rid> never trips the tripwire", { timeout: 60_000 }, () => {
    setRegistryForTest({});
    const openStores: SessionStore[] = [];
    const open = () => {
        const s = new SessionStore({ dir: path.join(dir, "sessions"), enabled: true, debounceMs: 15 });
        openStores.push(s);
        _setStoreForTest(s);
        return s;
    };
    try {
        // A session born AFTER #8781 records the kernel output directly: its
        // idless rows already carry bytes.id = r<rid> (msgid demoted to "").
        const store1 = open();
        const st1 = store1.egressOpLogStore();
        assert.ok(st1, "unified egress op-log store present");
        const born = [M("r1", "hello"), M("r2", "hi there", "assistant")];
        const view = recordEgressTurn(planEgressTurn({
            store: st1, sessionId: SID, prev: undefined,
            conversation: born, systemText: "SYS", nowMs: 1_000,
        }));
        assert.deepEqual(
            view.map((r) => [r.msgid, r.rid]),
            [["egress-system", 0], ["", 1], ["", 2]],
            "new rows: idless (msgid ''), rids dense from 1",
        );
        assert.equal(JSON.parse(view[1].bytes).id, "r1", "new row bytes.id = the server-issued r<rid>");

        store1.closeQuietly();
        openStores.splice(openStores.indexOf(store1), 1);
        const store2 = open();
        const st2 = store2.egressOpLogStore();
        assert.ok(st2, "the restarted server exposes the egress op-log store");
        const k2 = coldKernel(st2);
        assert.equal(k2.byRaw["r1"], "m00001", "cold seed keys the r<rid> (the fix is a no-op for new sessions)");
        assert.equal(k2.byRef["m00001"], "r1", "byRef points at the live id");

        // The live resend: codec mints r<rid> natively; stampEgressRids leaves
        // it untouched (already r<rid>); the real kernel keeps m00001.
        const stamped = stampEgressRids(st2, SID, born as unknown as BiliMessage[], undefined) as Array<BiliMessage & { ledgerSeq?: number }>;
        assert.deepEqual(stamped.map((m) => m.id), ["r1", "r2"], "stampEgressRids leaves r<rid> untouched");
        const res = assignRefs(stamped as never, {
            existing: { byRaw: k2.byRaw, byRef: k2.byRef },
            nextIndex: k2.nextIndex,
            egressPlaneOn: true,
        }) as { map: { byRaw: Record<string, string>; byRef: Record<string, string> }; nextIndex: number };
        assert.equal(res.map.byRaw["r1"], "m00001", "new session keeps m00001 across restart (no re-tag)");
        assert.equal(res.map.byRaw["r2"], "m00002", "new session keeps m00002 across restart (no re-tag)");
    } finally {
        for (const s of openStores) s.closeQuietly();
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* keep on failure */ }
    }
});