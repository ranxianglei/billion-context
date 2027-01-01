/**
 * #9725 regression: the fold booking is the fold's SOLE committer of
 * session.state. The caller-side pre-booking commit is gated off for egress
 * folds (stream.ts applyRanges), so the booking-side commit points are pinned
 * here directly:
 *  - the no-flow skip path is the ONE path that commits without booking — it
 *    commits the caller's post-fold state (the historical "fold lives in
 *    memory, warned UNBOOKED" behavior). A missing commit here would be a NEW
 *    divergence form (receipt claims folded, memory PRE-fold, ledger silent)
 *    with nothing but a warn to show for it;
 *  - a fault path commits NOTHING: session.state stays PRE-fold. The
 *    applyRanges-level fault tests (generic + CAS) live in
 *    tests/issue9501-fold-d-retire-wire-path.test.ts, which drives the real
 *    wire path.
 */
process.env.BILI_PERSIST_ZSTD = "0";
process.env.BILI_CONFIG_FILE = "/nonexistent-hermetic-9725.json";
process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_TEST_FORCE_FULL_DDL = "1";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "0";

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CoreMessage } from "acp-kernel";
import { createInitialState } from "acp-kernel";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { bookEgressCompressFold } from "../src/egress-fold-booking.ts";
import { setLogCapture } from "../src/logger.ts";

function makeSession(sid: string) {
    return {
        id: sid,
        meta: { protocol: "anthropic" },
        stats: { requests: 0, tokensSaved: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, cacheSamples: 0, lastInputTokens: 0, compressCreditTokens: 0, contextTokens: 0 },
        metadata: { egressAuthority: true } as Record<string, unknown>,
        state: createInitialState(),
        createdAt: Date.now(),
        lastSeen: Date.now(),
        blockContents: new Map(),
        inFlight: 0,
        persisted: false,
    };
}

/** Hermetic store for every test — getStore() must never fall back to the
 *  default (home-dir) store inside a test run. */
async function withStore(fn: () => void): Promise<void> {
    const dir = mkdtempSync(join(tmpdir(), "bili-9725-"));
    const store = new SessionStore({ enabled: true, dir, debounceMs: 60000 });
    _setStoreForTest(store);
    assert.ok(await store.waitForReplicas(5000), "store ready");
    try {
        fn();
    } finally {
        await store.closeQuietly();
    }
}

test("#9725: the no-flow skip path (foldSrc null) commits the caller's post-fold state and returns the receipt as-is", async () => {
    await withStore(() => {
        const session = makeSession("sess-9725-skip-null");
        const postFold = createInitialState();
        const out = bookEgressCompressFold({ session: session as never, foldSrc: null, receiptText: "RECEIPT", unbookedState: postFold });
        assert.equal(out, "RECEIPT", "the receipt returns unchanged");
        assert.equal(session.state, postFold, "the skip path commits the caller's post-fold state (reference identity)");
    });
});

test("#9725: the no-flow skip path (foldSrc empty) commits the caller's post-fold state too", async () => {
    await withStore(() => {
        const session = makeSession("sess-9725-skip-empty");
        const postFold = createInitialState();
        const out = bookEgressCompressFold({ session: session as never, foldSrc: [], receiptText: "RECEIPT", unbookedState: postFold });
        assert.equal(out, "RECEIPT");
        assert.equal(session.state, postFold);
    });
});

test("#9725: the skip path without unbookedState commits nothing (direct drivers manage their own commit)", async () => {
    await withStore(() => {
        const session = makeSession("sess-9725-skip-noarg");
        const original = session.state;
        const out = bookEgressCompressFold({ session: session as never, foldSrc: null, receiptText: "RECEIPT" });
        assert.equal(out, "RECEIPT");
        assert.equal(session.state, original, "no unbookedState → no commit");
    });
});

test("#9725: the skip path warns UNBOOKED — the one commit-without-booking path stays loud (rule 0)", async () => {
    await withStore(() => {
        const lines: Array<{ level: string; msg: string }> = [];
        setLogCapture((level, msg) => { lines.push({ level, msg }); });
        try {
            const session = makeSession("sess-9725-skip-warn");
            const postFold = createInitialState();
            bookEgressCompressFold({ session: session as never, foldSrc: null, receiptText: "RECEIPT", unbookedState: postFold });
            assert.ok(
                lines.some((l) => l.level === "warn" && l.msg.includes("NOT booked")),
                `the skip must warn UNBOOKED, captured: ${JSON.stringify(lines.slice(0, 5))}`,
            );
            assert.equal(session.state, postFold);
        } finally {
            setLogCapture(null);
        }
    });
});

// Declared LAST on purpose: it is the only test whose store reads matter
// (foldStore non-null) — the skip tests above short-circuit on `!foldSrc`
// regardless, and keep getStore() away from the default (home-dir) store.
test("#9725: a contract violation (valid foldSrc, no declaration) throws and commits nothing — memory stays PRE-fold", async () => {
    await withStore(() => {
        const session = makeSession("sess-9725-contract");
        const original = session.state;
        assert.throws(
            () => bookEgressCompressFold({
                session: session as never,
                foldSrc: [{ id: "r1", role: "user", text: "x" } as unknown as CoreMessage],
                receiptText: "RECEIPT",
            }),
            /contract violation/,
            "a valid foldSrc with no declaration must fail loudly (rule 0) — never silently skip",
        );
        assert.equal(session.state, original, "the fault commits nothing — session.state stays PRE-fold");
    });
});
