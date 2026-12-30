/**
 * #9332 (supersedes the #7577 (b) derivation contract): the load restores an
 * egress-on session's runtime state DIRECTLY from the frozen tables (egress_state
 * rows, egress_block_state snapshots, session_ext constants). It must NOT
 * re-derive the kernel's stamp map (tsStamps) from the ledger clock — row.ts is
 * the append's nowMs (#7577 D3), not the kernel's render clock frozen into the
 * row's bytes. A derived map disagrees with the bytes, so the kernel's stamp
 * node re-stamped every live row above the persisted high-water mark — a
 * byte-changing U on rows the gate freezes — bricking the first compress after
 * every restart. The kernel's carried branch re-fills each stamp from the
 * message's own frozen bytes.ts (byte-identical), so the load leaves the field
 * cleared and the kernel restores it.
 *
 * Pinned contract:
 *   - rebuildEgressKstateOverlay CLEARS tsStamps (the key present, the value
 *     undefined — a stale frozen-column value can never survive either);
 *   - messageRefs is still derived from the live rows (msgid/bytes.id keyed,
 *     ref = "m" + rid); folded rows drop out;
 *   - the ""-row server-id seeding is unchanged;
 *   - part rows (#pN) keep their wire-id keying but derive no stamps either.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { openSqliteDatabase } from "../src/storage/driver.ts";
import { migrateSchema } from "../src/storage/schema.ts";
import { UnifiedStore } from "../src/storage/store.ts";
import { rebuildEgressKstateOverlay } from "../src/storage/egress-block.ts";
import { egressStateView } from "../src/storage/egress-state.ts";

process.env.BILI_PERSIST_ZSTD = "0";
const hermetic = fs.mkdtempSync(path.join(os.tmpdir(), "bili-egress-kstate-hermetic-"));
process.env.BILI_CONFIG_FILE = path.join(hermetic, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "full";

function openStore() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-egress-kstate-"));
    const store = UnifiedStore.open(path.join(dir, "index.db"));
    const db = (store as unknown as { db: ReturnType<typeof openSqliteDatabase>["db"] }).db;
    migrateSchema(db);
    return { store, db, dir };
}

function closeH(h: { store: UnifiedStore; dir: string }): void {
    h.store.close();
    try {
        fs.rmSync(h.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch { /* leaked temp dir is harmless */ }
}

test("the overlay clears tsStamps — the ledger clock never becomes the stamp map (#9332)", () => {
    const h = openStore();
    try {
        const sid = "egress-on-session";
        h.store.egressAppendTurn(sid, [
            { type: "I", rid: 1, msgid: "rawA", after: null, tokens: 3, typeTag: "text", bytes: "hello", ts: 1_730_000_000_000 },
        ], 0, 1_730_000_000_000);
        h.store.egressAppendTurn(sid, [
            { type: "I", rid: 2, msgid: "rawB", after: 1, tokens: 4, typeTag: "text", bytes: "there", ts: 1_730_000_001_500 },
        ], 1, 1_730_000_001_500);
        const overlay = rebuildEgressKstateOverlay(new Map(), egressStateView(h.db, sid));
        // the key IS present: Object.assign must clear a stale frozen-column value
        assert.ok("tsStamps" in overlay, "the overlay clears tsStamps (the key is present)");
        assert.equal(overlay["tsStamps"], undefined, "no stamp map is derived from row.ts");
        // the reference space is still derived from the live rows
        assert.deepEqual(overlay["messageRefs"], {
            byRaw: { rawA: "m00001", rawB: "m00002" },
            byRef: { m00001: "rawA", m00002: "rawB" },
        });
    } finally { closeH(h); }
});

test('an ""-row keeps its bytes.id keying; neither clock is copied into stamps', () => {
    const h = openStore();
    try {
        const sid = "egress-on-empty-msgid";
        h.store.egressAppendTurn(sid, [
            { type: "I", rid: 1, msgid: "", after: null, tokens: 3, typeTag: "text",
              bytes: JSON.stringify({ id: "r7", role: "user", text: "x", ts: 999 }), ts: 5_000 },
        ], 0, 5_000);
        const overlay = rebuildEgressKstateOverlay(new Map(), egressStateView(h.db, sid));
        assert.ok("tsStamps" in overlay, "the key is present (cleared, not omitted)");
        assert.equal(overlay["tsStamps"], undefined, "neither row.ts nor bytes.ts becomes a stamp");
        // #9013 seeding: the server id r<rid> wins byRef; the bytes.id key
        // stays in byRaw alongside it.
        assert.deepEqual(overlay["messageRefs"], {
            byRaw: { r7: "m00001", r1: "m00001" },
            byRef: { m00001: "r1" },
        });
    } finally { closeH(h); }
});

test("folded rows drop out of the derived messageRefs; stamps stay cleared", () => {
    const h = openStore();
    try {
        const sid = "egress-on-fold";
        h.store.egressAppendTurn(sid, [
            { type: "I", rid: 1, msgid: "rawA", after: null, tokens: 3, typeTag: "text", bytes: "hello", ts: 1_730_000_000_000 },
            { type: "I", rid: 2, msgid: "rawB", after: 1, tokens: 4, typeTag: "text", bytes: "there", ts: 1_730_000_001_500 },
        ], 0, 1_730_000_001_500);
        // fold both away (compaction in the same write)
        h.store.egressAppendTurn(sid, [
            { type: "D", start: 1, end: 2 },
        ], 2, 1_730_000_010_000);
        // a message that survived the fold keeps its ref; the stamps stay cleared
        h.store.egressAppendTurn(sid, [
            { type: "I", rid: 3, msgid: "rawC", after: null, tokens: 5, typeTag: "text", bytes: "survivor", ts: 1_730_000_012_000 },
        ], 3, 1_730_000_012_000);
        const overlay = rebuildEgressKstateOverlay(new Map(), egressStateView(h.db, sid));
        assert.ok("tsStamps" in overlay, "the key is present (cleared, not omitted)");
        assert.equal(overlay["tsStamps"], undefined);
        assert.deepEqual(overlay["messageRefs"], {
            byRaw: { rawC: "m00003" },
            byRef: { m00003: "rawC" },
        });
    } finally { closeH(h); }
});

test("part rows (#pN) keep their wire-id keying but derive no stamps", () => {
    const h = openStore();
    try {
        const sid = "egress-on-parts";
        // one client message split in two parts: the head (ordinal 0, no
        // partNum field) and the second part (partNum 1 -> wire id "rawP#p1").
        h.store.egressAppendTurn(sid, [
            { type: "I", rid: 1, msgid: "rawP", after: null, tokens: 3, typeTag: "text", bytes: "head", ts: 1_730_000_000_000 },
            { type: "I", rid: 2, msgid: "rawP", after: 1, tokens: 4, typeTag: "text", bytes: "tail", ts: 1_730_000_001_500, partNum: 1 },
        ], 0, 1_730_000_001_500);
        const overlay = rebuildEgressKstateOverlay(new Map(), egressStateView(h.db, sid));
        // the removed #7577 (b) derivation stamped the part's wire id
        // (tsStamps["rawP#p1"] = row.ts) — parts must not resurrect the map.
        assert.ok("tsStamps" in overlay, "the key is present (cleared, not omitted)");
        assert.equal(overlay["tsStamps"], undefined, "part rows derive no stamps either");
        // the head key keeps the head row (first wins); each part keeps its
        // own wire-id key so the kernel's knownIds lookup resolves every part.
        assert.deepEqual(overlay["messageRefs"], {
            byRaw: { rawP: "m00001", "rawP#p1": "m00002" },
            byRef: { m00001: "rawP", m00002: "rawP#p1" },
        });
    } finally { closeH(h); }
});
