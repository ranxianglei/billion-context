// #9076 — anchor persistence plumbing. The incremental-resend anchor check now
// compares the client anchor against the LAST anchor the server ISSUED, persisted
// in session_ext under EGRESS_LAST_ANCHOR_KEY by save() (handoff-response.ts),
// instead of "the ledger's last res row" — an interrupted turn's early-minted res
// row advances the latter WITHOUT reaching save() (no anchor), which is the
// permanent stale-anchor 500 this fix removes.
//
// These tests cover the persistence layer the fix rides on: readLastAnchorRid's
// validation, the setSessionExt→readLastAnchorRid round-trip (the exact call
// save() makes), and the two failure paths the dual review flagged — an
// interrupted turn must NOT advance the persisted anchor, and a storage read
// failure must degrade LOUDLY (rule 0), never silently. The end-to-end assemble
// path (lastAnchorRid fed into assembleIncrementalView) is covered in
// egress-incremental.test.ts.

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { _setStoreForTest, _resetStoreForTest, getStore, type SessionStore } from "../src/persist.ts";
import { setLogCapture } from "../src/logger.ts";
import { readLastAnchorRid, EGRESS_LAST_ANCHOR_KEY } from "../src/server/egress-incremental.ts";

process.env.BILI_PERSIST_ZSTD = "0";
const hermetic = fs.mkdtempSync(path.join(os.tmpdir(), "bili-egress-9076-hermetic-"));
process.env.BILI_CONFIG_FILE = path.join(hermetic, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "legacy";

/** Inject a mock SessionStore whose session_ext rides a Map with the SAME JSON
 *  round-trip the real store uses (serializeExtValue = JSON.stringify, read =
 *  JSON.parse — src/storage/store.ts). Runs `fn` with the mock installed, then
 *  resets the singleton so no state leaks between tests. */
function withMockStore(fn: (sid: string) => void): void {
    const ext = new Map<string, unknown>();
    _setStoreForTest({
        closeQuietly: (): void => {},
        replicasAvailable: (): boolean => true,
        getSessionExt: (sid: string, k: string): unknown => ext.get(`${sid}\u0000${k}`),
        setSessionExt: (sid: string, k: string, v: unknown): void => {
            ext.set(`${sid}\u0000${k}`, JSON.parse(JSON.stringify(v)));
        },
    } as unknown as SessionStore);
    try {
        fn("sess-9076");
    } finally {
        _resetStoreForTest();
    }
}

test("readLastAnchorRid: returns the persisted integer rid", () => {
    withMockStore((sid) => {
        getStore().setSessionExt(sid, EGRESS_LAST_ANCHOR_KEY, 5);
        assert.equal(readLastAnchorRid(sid), 5);
    });
});

test("readLastAnchorRid: rejects non-integer / negative / non-number / absent values", () => {
    withMockStore((sid) => {
        // absent key — a pre-fix session never wrote it; the check falls back to
        // the ledger's last res rid (the migration shim).
        assert.equal(readLastAnchorRid(sid), undefined);
        // non-integer
        getStore().setSessionExt(sid, EGRESS_LAST_ANCHOR_KEY, 3.5);
        assert.equal(readLastAnchorRid(sid), undefined);
        // negative
        getStore().setSessionExt(sid, EGRESS_LAST_ANCHOR_KEY, -1);
        assert.equal(readLastAnchorRid(sid), undefined);
        // non-number (a string JSON round-trips to a string)
        getStore().setSessionExt(sid, EGRESS_LAST_ANCHOR_KEY, "7");
        assert.equal(readLastAnchorRid(sid), undefined);
        // 0 is accepted (v >= 0): rids are >= 1, so a persisted 0 never matches an
        // anchor and the anchorRowIdx check fails loud — harmless (review-verified),
        // documented here so the boundary is intentional, not accidental.
        getStore().setSessionExt(sid, EGRESS_LAST_ANCHOR_KEY, 0);
        assert.equal(readLastAnchorRid(sid), 0);
    });
});

test("readLastAnchorRid: write-site round-trip — the exact call save() makes persists + reads back", () => {
    withMockStore((sid) => {
        // save() persists with: getStore().setSessionExt(session.id, EGRESS_LAST_ANCHOR_KEY, lastBookedRid)
        const lastBookedRid = 42;
        getStore().setSessionExt(sid, EGRESS_LAST_ANCHOR_KEY, lastBookedRid);
        assert.equal(readLastAnchorRid(sid), lastBookedRid);
    });
});

test("readLastAnchorRid: an interrupted turn (never reaches save) does NOT advance the persisted anchor", () => {
    withMockStore((sid) => {
        // Turn 1 completes cleanly: save() persists the issued anchor.
        getStore().setSessionExt(sid, EGRESS_LAST_ANCHOR_KEY, 2);
        assert.equal(readLastAnchorRid(sid), 2);
        // Turn 2 is interrupted: it mints a res row (the ledger's last res rid
        // advances to 4) but never reaches save(), so it never writes ext. The
        // persisted anchor stays 2 — the next probe compares the client anchor
        // against 2, not the ledger's 4, so the stale-anchor deadlock stays broken.
        // Simulated by NOT calling setSessionExt for turn 2 (save() is the only writer).
        assert.equal(readLastAnchorRid(sid), 2, "interrupted turn leaves the persisted anchor unchanged");
    });
});

test("readLastAnchorRid: a storage read failure degrades to undefined AND logs loudly (rule 0)", () => {
    const captured: Array<{ level: string; msg: string }> = [];
    setLogCapture((level, msg) => { captured.push({ level, msg }); });
    _setStoreForTest({
        closeQuietly: (): void => {},
        replicasAvailable: (): boolean => true,
        getSessionExt: (): unknown => { throw new Error("SQLite BUSY"); },
        setSessionExt: (): void => {},
    } as unknown as SessionStore);
    try {
        // A transient session_ext read fault must not crash the reply path:
        // readLastAnchorRid returns undefined so the check falls back to the old
        // behavior (the old check still 500s loudly downstream if the anchor truly
        // is stale). But it must NOT be silent — rule 0 forbids swallowing a fault
        // that quietly disables the fix.
        assert.equal(readLastAnchorRid("sess-9076"), undefined);
        const err = captured.find((c) => c.level === "error" && c.msg.includes(EGRESS_LAST_ANCHOR_KEY));
        assert.ok(err !== undefined, "the read failure is logged at error level naming the key");
    } finally {
        setLogCapture(null);
        _resetStoreForTest();
    }
});
