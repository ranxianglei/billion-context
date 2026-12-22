/**
 * Storage-engine proofs (#2690 coverage audit, #2671).
 *
 * The parity core shipped with corpus digests (storage-unified.test.ts) —
 * STATE-level equality between the legacy files and the unified index. This
 * suite pins the seams that audit found unproven:
 *
 *   WIRE PARITY      — BILI_STORAGE_UNIFIED=full must be invisible on the
 *                      wire: per-turn outbound digests, fold landmarks and
 *                      the final state digest equal the COMMITTED storage
 *                      render goldens, both with a mid-conversation restart
 *                      and with the legacy file DELETED at the restart (the
 *                      index alone carries the session — the migration's
 *                      end-state promise). #4316 PR3/3 (380ef4dac): a
 *                      full-mode cold load additionally re-homes citation
 *                      numbers once (one-time ledger alignment) — comparisons
 *                      run modulo that renumbering (citation-normalized
 *                      digests), which is the ONLY permitted delta.
 *   STALE REJECT     — a multi-instance stale write that the guarded build
 *                      rejects must never reach index.db; the converged disk
 *                      record is what gets ingested.
 *   IMPORT GUARD     — a hand-aged legacy file (older savedAt than the
 *                      index watermark) must not re-import over newer index
 *                      state on load.
 *   ROLLBACK         — explicitly select legacy after persisting the full
 *                      load's migration → the file loads the exact digest.
 *   NO SELF-DISABLE  — a failing sidecar NEVER self-disables: every save
 *                      keeps retrying the real index write (reads stay
 *                      unified) — the old 3-strike breaker is gone.
 *   CORRUPT INDEX    — a provably-corrupt index.db does NOT block startup:
 *                      construction proceeds WITHOUT the index (envelope-
 *                      served), loud wire alarm, file set left in place
 *                      byte-identical, no automatic rename/copy/rebuild and
 *                      no legacy fallback (#4626 → final owner chain
 *                      2026-10-30; supersedes both #2771's survive-degraded
 *                      and the interim refuse-to-start pin for corruption).
 *   CAS REFCOUNT     — shared content blobs survive deleteSession of one
 *                      session and are collected only at refcount 0.
 *
 * The corrupt-index test was the regression for #2771 (construction
 * survival) — re-pinned for the FINAL #4626-era policy chain: nothing moved/
 * copied/rebuilt, boot proceeds envelope-served under a loud alarm; the rest
 * are
 * contract pins
 * (proof-only, no product change).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SessionStore } from "../src/persist.ts";
import type { Session } from "../src/session.ts";
import { UnifiedStore } from "../src/storage/store.ts";
import { UnifiedShadow } from "../src/storage/shadow.ts";
import { setSqliteEnginesUnavailableForTests } from "../src/storage/driver.ts";
import { planIngest, loadLegacyView, toLegacyLike, type LegacySessionLike } from "../src/storage/ingest.ts";
import { canonicalize, sha256 } from "./golden-canonical.ts";
import { driveWire, WIRES, type Wire } from "./golden-storage-drive.ts";
import { rmrf } from "./tmp-rm.ts";
import { ENGPROOF_CHECKS, spawnCorruptIndexChild, stripOneTimeAlignment, viewDigest, viewStateDigest } from "./corrupt-index-child.ts";

process.env.BILI_PERSIST_ZSTD = "0";
// #3400: pin the legacy wire shape. This suite proves STORAGE restart
// invisibility against committed reference digests; the new default egress
// image rescale (#3400) changes those digests by design and is covered by its
// own suite (tests/issue3400-image-rescale.test.ts) — keep the two concerns apart.
process.env.BILI_IMAGE_RESCALE = "0";
// #3756 follow-up: the shadow observability lane writes a snapshotShadow blob
// into session.metadata on armed turns; goldens pin wire+state bytes for the
// RENDER/STORAGE shape, not observability — keep them free of the new field
// (the shadow lane has its own suite, tests/snapshot-shadow.test.ts).
process.env.BILI_SNAPSHOT_SHADOW = "0";
// #4313 follow-up: message timestamps are ON by default now; the committed
// render goldens this suite compares against were produced with the display
// gate OFF (CI preload chain) — pin it here too so bare local runs stay
// hermetic (#5402).
process.env.BILI_MESSAGE_TIMESTAMPS = "0";


// Same hermeticity contract as the corpus suites: a developer machine with
// storage.unified in its real config must not leak a tier into these tests.
process.env.BILI_CONFIG_FILE = path.join(
    fs.mkdtempSync(path.join(os.tmpdir(), "bili-engproof-hermetic-")),
    "no-config.json",
);
// Absent everywhere now resolves to the shadow DEFAULT (#2815 rollout flip);
// this suite needs the explicit legacy baseline — per-test legs override it.
process.env.BILI_STORAGE_UNIFIED = "legacy";
// ci:full branch (egress family default 100): scope this suite off the egress
// PLANE — but note what the plane ON actually breaks here (measured 2026-11-25
// after the renumber): with the plane on, BOTH legs record to the op log, and
// the FULL leg serves the outbound conversation from the log verbatim
// (egress-serve.ts seg 4b) — so a folded summary carrier KEEPS the <acp> tag
// it was served under, while the legacy leg re-renders the same carrier
// untagged. The tags themselves now AGREE (renumber, docs/egress-plane.md §10:
// the op log's number IS the kernel citation number, system = 0 — the earlier
// "op log mints m00001 = egress-system, shifts every citation" corruption is
// fixed and pinned by tests/egress-load-refs-overlay.test.ts); the remaining
// turn-13 delta is the tag carrier, i.e. egress-serve's "logged bytes are the
// transcript" semantics — pinned by the egress suites, not by this one, whose
// contract is storage-TIER invisibility (its goldens pre-date the plane).
process.env.BILI_ROLLOUT_EGRESS_PLANE = "0";

const CORPUS_ROOT = path.resolve(import.meta.dirname, "golden/storage-corpus");
const RENDER_ROOT = path.resolve(import.meta.dirname, "golden/storage-render");

function tmpdir(prefix: string): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** Loads the "folded" corpus case into a live Session object. */
function loadFolded(dir: string): Session {
    fs.cpSync(path.join(CORPUS_ROOT, "folded"), dir, { recursive: true });
    const store = new SessionStore({ dir, debounceMs: 1, enabled: true });
    const session = store.loadSync("corpus-folded", { protocol: "anthropic", upstreamOrigin: "http://127.0.0.1:8199" });
    // closeQuietly, not cancelAll: callers run under BILI_STORAGE_UNIFIED=shadow|full,
    // so this store holds an index.db handle — Windows rmrf(dir) EBUSY otherwise.
    store.closeQuietly();
    assert.ok(session, "folded corpus case failed to load");
    return session;
}

function recordDigest(record: Record<string, unknown>): string {
    return sha256(JSON.stringify(canonicalize({
        id: record["id"],
        meta: record["meta"],
        stats: record["stats"],
        metadata: record["metadata"],
        state: record["state"],
        blockContents: Object.entries((record["blockContents"] ?? {}) as Record<string, unknown>),
        lastMessages: record["messages"],
        lastMessagesFolded: record["messagesFolded"] === true,
        pluginSnapshot: record["pluginSnapshot"],
        contentStore: record["forkContentStore"],
    })));
}

/** #2960 ⑤ viewStateDigest and its viewDigest sibling moved to
 *  ./corrupt-index-child.ts (#4338) — the corrupt-index scenario runs in a
 *  spawned child that needs the exact same digest definitions, so there is
 *  one copy, imported by both sides. */

/** Finds the persisted envelope payload for `id` under `root`. */
function findWrittenRecord(root: string, id: string): Record<string, unknown> | null {
    const hits: string[] = [];
    const walk = (d: string): void => {
        for (const f of fs.readdirSync(d, { withFileTypes: true })) {
            const fp = path.join(d, f.name);
            if (f.isDirectory()) walk(fp);
            else if (f.name.endsWith(".json") && f.name !== "index.db") hits.push(fp);
        }
    };
    walk(root);
    for (const hit of hits) {
        const envelope = JSON.parse(fs.readFileSync(hit, "utf8")) as Record<string, unknown>;
        const payload = (envelope["payload"] ?? envelope) as Record<string, unknown>;
        if (payload["id"] === id) return payload;
    }
    return null;
}

function unifiedRows(store: UnifiedStore, id: string): ReturnType<typeof loadLegacyView> {
    const rows = {
        session: store.getSessionRow(id)!,
        messages: store.getMessages(id),
        blocks: store.getBlocks(id),
        deadRefs: store.getDeadRefs(id),
        refs: store.getRefs(id),
    };
    assert.ok(rows.session, `session row missing: ${id}`);
    return loadLegacyView(rows, undefined, store.getStateFields(id), store.getOrphanViews(id) ?? {});
}

// ---------------------------------------------------------------------------
// WIRE PARITY: full mode + mid-conversation restart == committed goldens.
// ---------------------------------------------------------------------------

for (const wire of WIRES) {
    test(`storage engine: full-mode restart is invisible on the ${wire} wire (== legacy restart / committed goldens, modulo the #4316 one-time citation renumbering)`, { timeout: 240_000 }, async () => {
        const golden = JSON.parse(fs.readFileSync(path.join(RENDER_ROOT, `${wire}.json`), "utf8")) as {
            turns: Array<{ i: number; sha: string; shaCiteNorm: string }>;
            foldAt: number; editedAt: number; summaryFrom: number;
            stateDigest: string;
            stateDigestAligned: string;
            stateShape: Record<string, unknown>;
        };
        // The restart oracle: a legacy-only process restart. One caveat is
        // restart-INHERENT and not a storage property: the body-stability seam
        // slots (cacheLedger line bs/bl/be pairing, #2131) live in memory, so
        // exactly the first post-restart ledger line loses its bs fields —
        // identically in both legs. Everything else must be byte-equal.
        const legacy = await driveWire(wire as Wire, `golden-${wire}`, { reloadAfterEdit: "keepFile" });
        for (const leg of ["keepFile", "dropFile"] as const) {
            const record = await driveWire(wire as Wire, `golden-${wire}`, { storageUnified: "full", reloadAfterEdit: leg });
            assert.equal(record.turns.length, legacy.turns.length, `${wire}/${leg}: body count drifted vs legacy restart`);
            for (let i = 0; i < legacy.turns.length; i++) {
                if (i <= record.editedAt) assert.equal(record.turns[i]!.sha, golden.turns[i]!.sha, `${wire}/${leg}: pre-migration body #${i} digest drift vs committed goldens`);
                // #4316 PR3/3 (380ef4dac): a full-mode cold load re-homes citation
                // numbers once (one-time ledger alignment) — the ONLY permitted
                // wire delta. Citation-normalized digests must match turn-for-turn.
                assert.equal(record.turns[i]!.shaCiteNorm, legacy.turns[i]!.shaCiteNorm, `${wire}/${leg}: outbound body #${i} drifts beyond citation renumbering vs legacy restart`);
                assert.equal(record.turns[i]!.shaCiteNorm, golden.turns[i]!.shaCiteNorm, `${wire}/${leg}: outbound body #${i} drifts beyond citation renumbering vs committed goldens (restart-inherent bs-field loss aside)`);
            }
            assert.equal(record.foldAt, legacy.foldAt, `${wire}/${leg}: fold landmark drifted`);
            assert.equal(record.editedAt, legacy.editedAt, `${wire}/${leg}: edit landmark drifted`);
            assert.equal(record.summaryFrom, legacy.summaryFrom, `${wire}/${leg}: summary carrier landmark drifted`);
            assert.equal(record.stateDigestAligned, legacy.stateDigestAligned, `${wire}/${leg}: persisted state drifts beyond the one-time ledger alignment vs legacy restart`);
            assert.equal(record.stateDigestAligned, golden.stateDigestAligned, `${wire}/${leg}: persisted state drifts beyond the one-time ledger alignment vs committed goldens`);
            assert.deepEqual(record.stateShape, legacy.stateShape, `${wire}/${leg}: state shape drift`);
        }
    });
}

// ---------------------------------------------------------------------------
// STALE REJECT: a rejected (stale) multi-writer build never reaches index.db.
// ---------------------------------------------------------------------------

test("storage engine: stale-rejected multi-writer build never ingests; the converged disk record does", async () => {
    const dir = tmpdir("bili-engproof-stale-");
    const prev = process.env.BILI_STORAGE_UNIFIED;
    process.env.BILI_STORAGE_UNIFIED = "shadow";
    try {
        const storeA = new SessionStore({ dir, debounceMs: 1, enabled: true });
        const session = loadFolded(path.join(dir, "seed"));
        const blocksAtWrite = session.state.blocks.length;

        // Instance A commits the newer lineage (requests bumped).
        session.stats.requests = 7;
        await storeA.writeNow(session);
        storeA.closeQuietly();

        // Instance B holds the OLDER in-memory lineage and tries to commit.
        const storeB = new SessionStore({ dir, debounceMs: 1, enabled: true });
        session.stats.requests = 4; // stale: disk already has 7
        session.state.blocks = session.state.blocks.slice(0, Math.max(0, blocksAtWrite - 1)); // older fold state
        await storeB.writeNow(session);
        storeB.closeQuietly();

        const probe = UnifiedStore.open(path.join(dir, "index.db"));
        try {
            const view = unifiedRows(probe, "corpus-folded");
            const stats = view.stats as { requests?: number };
            assert.equal(stats.requests, 7, "index ingested the STALE rejected build (must be the converged disk record)");
            assert.equal((view.state as { blocks: unknown[] }).blocks.length, blocksAtWrite, "index fold state regressed to the stale lineage");

            // The index view must equal the record on disk (the winner).
            const disk = findWrittenRecord(dir, "corpus-folded");
            assert.ok(disk, "disk record not found");
            assert.equal(viewDigest(view), recordDigest(disk), "index view digest != winning disk record");
        } finally {
            probe.close();
        }
    } finally {
        if (prev === undefined) delete process.env.BILI_STORAGE_UNIFIED;
        else process.env.BILI_STORAGE_UNIFIED = prev;
        rmrf(dir);
    }
});

// ---------------------------------------------------------------------------
// IMPORT GUARD: an older legacy file must not re-import over newer index state.
// ---------------------------------------------------------------------------

test("storage engine: load-side import guard skips a hand-aged legacy file (index watermark wins)", async () => {
    const dir = tmpdir("bili-engproof-guard-");
    const prev = process.env.BILI_STORAGE_UNIFIED;
    process.env.BILI_STORAGE_UNIFIED = "full";
    try {
        const session = loadFolded(path.join(dir, "seed"));
        const store = new SessionStore({ dir, debounceMs: 1, enabled: true });
        session.stats.requests = 9;
        await store.writeNow(session);
        store.closeQuietly();

        // Hand-age the LEGACY file: older savedAt, older fold state.
        const disk = findWrittenRecord(dir, "corpus-folded");
        assert.ok(disk, "disk record not found");
        const aged = JSON.parse(JSON.stringify(disk)) as Record<string, unknown>;
        const payload = (aged["payload"] ?? aged) as Record<string, unknown>;
        payload["savedAt"] = (payload["savedAt"] as number) - 60_000;
        (payload["state"] as Record<string, unknown>)["blocks"] = [];
        const target = path.join(dir, "anthropic");
        let wrote = false;
        for (const f of fs.readdirSync(target, { recursive: true, withFileTypes: false }) as unknown as string[]) {
            const fp = path.join(target, f);
            if (fs.statSync(fp).isFile() && f.endsWith(".json")) {
                const envelope = JSON.parse(fs.readFileSync(fp, "utf8")) as Record<string, unknown>;
                const inner = (envelope["payload"] ?? envelope) as Record<string, unknown>;
                if (inner["id"] === "corpus-folded") {
                    fs.writeFileSync(fp, JSON.stringify({ ...envelope, payload }));
                    wrote = true;
                }
            }
        }
        assert.ok(wrote, "aged legacy file not found to rewrite");

        // Reload in full mode: the index watermark is newer → no re-import.
        const store2 = new SessionStore({ dir, debounceMs: 1, enabled: true });
        const reloaded = store2.loadSync("corpus-folded", { protocol: "anthropic", upstreamOrigin: "http://127.0.0.1:8199" });
        store2.closeQuietly();
        assert.ok(reloaded, "full-mode reload returned null");
        const blocks = (toLegacyLike(reloaded).state as { blocks: unknown[] }).blocks;
        assert.ok(blocks.length > 0, "stale legacy file re-imported over the newer index state (import guard broken)");
    } finally {
        if (prev === undefined) delete process.env.BILI_STORAGE_UNIFIED;
        else process.env.BILI_STORAGE_UNIFIED = prev;
        rmrf(dir);
    }
});

// ---------------------------------------------------------------------------
// ROLLBACK: full → explicit legacy → legacy file authoritative, digest exact.
// ---------------------------------------------------------------------------

test("storage engine: rollback contract — explicit legacy mode serves the identical persisted state", async () => {
    const dir = tmpdir("bili-engproof-rollback-");
    const prev = process.env.BILI_STORAGE_UNIFIED;
    try {
        process.env.BILI_STORAGE_UNIFIED = "full";
        const session = loadFolded(path.join(dir, "seed"));
        const store = new SessionStore({ dir, debounceMs: 1, enabled: true });
        await store.writeNow(session);
        store.closeQuietly();
        assert.ok(fs.existsSync(path.join(dir, "index.db")), "full mode did not create index.db");

        // Read through BOTH paths post-write and require byte-equality of the
        // served state — rollback must change the read path, never the bytes.
        // (The load-path digest is the stable oracle: an in-memory session vs
        // a loaded one differs benignly by the storageMode stamp + one-time
        // tail normalization, identically under both paths.)
        // #3818 flip: absent now resolves to FULL, so the legacy read path has
        // to be spelled out explicitly (the knob's one-line escape hatch) —
        // merely deleting the env would read unified and vacate this leg.
        const storeFull = new SessionStore({ dir, debounceMs: 1, enabled: true });
        const viaFull = storeFull.loadSync("corpus-folded", { protocol: "anthropic", upstreamOrigin: "http://127.0.0.1:8199" });
        assert.ok(viaFull, "full-mode reload returned null");
        // Persist the one-time cold-load alignment before exercising rollback.
        await storeFull.writeNow(viaFull);
        storeFull.closeQuietly();
        const digestFull = viewDigest(toLegacyLike(viaFull));

        process.env.BILI_STORAGE_UNIFIED = "legacy";
        const store2 = new SessionStore({ dir, debounceMs: 1, enabled: true });
        const legacy = store2.loadSync("corpus-folded", { protocol: "anthropic", upstreamOrigin: "http://127.0.0.1:8199" });
        store2.closeQuietly();
        assert.ok(legacy, "legacy-only reload returned null after rollback");
        // #2960 ⑤: cross-mode equality is on the STATE proper — full mode
        // serves the raw table tail, legacy the envelope's folded view.
        // #4316 PR3/3: modulo the one-time ledger alignment (full-side cold
        // load re-homes citation numbers; legacy keeps counter numbers).
        assert.equal(viewStateDigest(stripOneTimeAlignment(toLegacyLike(legacy))), viewStateDigest(stripOneTimeAlignment(toLegacyLike(viaFull))), "rollback: legacy-only load state digest drift vs full-mode load");
        assert.ok(viaFull.lastMessages && viaFull.lastMessages.length > 0, "⑤: full-mode load serves the table tail");
        assert.ok(legacy.lastMessages && legacy.lastMessages.length > 0, "⑤: rollback keeps the envelope tail");
        const disk = findWrittenRecord(dir, "corpus-folded");
        assert.ok(disk, "disk record not found");
        assert.equal(viewDigest(toLegacyLike(legacy)), recordDigest(disk), "rollback: legacy load digest != disk record");
    } finally {
        if (prev === undefined) delete process.env.BILI_STORAGE_UNIFIED;
        else process.env.BILI_STORAGE_UNIFIED = prev;
        rmrf(dir);
    }
});

// ---------------------------------------------------------------------------
// NO SELF-DISABLE (2026-10-30 owner policy): a failing sidecar never
// self-disables — every save keeps retrying the real index write.
// ---------------------------------------------------------------------------

test("storage engine: a failing sidecar NEVER self-disables — writes keep retrying, reads stay unified", () => {
    const dir = tmpdir("bili-engproof-nodisable-");
    try {
        const shadow = UnifiedShadow.maybeOpen(dir, { BILI_STORAGE_UNIFIED: "full" }, () => {
            throw new Error("synthetic legacy-load failure");
        });
        assert.ok(shadow, "sidecar did not open");
        assert.equal(shadow.readsUnified, true, "fresh full sidecar must read unified");
        shadow.record({ some: "record" });
        shadow.record({ some: "record" });
        shadow.record({ some: "record" });
        assert.equal(shadow.stats.disabled, false, "no breaker any more — repeated failures must not disable the sidecar (2026-10-30 owner policy)");
        assert.equal(shadow.readsUnified, true, "a failing sidecar keeps reading unified — it never falls back on its own");
        assert.match(shadow.stats.lastError ?? "", /synthetic legacy-load failure/, "the failure stays VISIBLE (loud warn), just non-fatal");
        assert.equal(shadow.viewFor("anything"), null, "reads of a never-ingested id still miss — visibility, not mode");
        shadow.close();

        // The breaker machinery itself must be gone from the source.
        const src = fs.readFileSync(path.join(import.meta.dirname ?? ".", "..", "src", "storage", "shadow.ts"), "utf8");
        assert.doesNotMatch(src, /MAX_CONSECUTIVE_FAILURES/);
        assert.doesNotMatch(src, /REENABLE_PROBE_COOLDOWN_MS/);

        // The legacy file is unaffected through a plain SessionStore.
        const legacy = loadFolded(path.join(dir, "seed"));
        assert.ok(legacy, "legacy load broken while the sidecar is failing");
    } finally {
        rmrf(dir);
    }
});

// ---------------------------------------------------------------------------
// CORRUPT INDEX (#2771 → #4626 → final form): a provably-corrupt index does
// NOT block startup — the boot proceeds envelope-served; files untouched, no
// move/copy/rebuild, the loud alarm names the manual fix.
// ---------------------------------------------------------------------------

test("storage engine: corrupt index.db makes the boot PROCEED envelope-served — loud alarm, files untouched (#4626/#4816)", { timeout: 180_000 }, async () => {
    const dir = tmpdir("bili-engproof-corrupt-");
    const prev = process.env.BILI_STORAGE_UNIFIED;
    try {
        process.env.BILI_STORAGE_UNIFIED = "full";
        const session = loadFolded(path.join(dir, "seed"));
        const store = new SessionStore({ dir, debounceMs: 1, enabled: true });
        await store.writeNow(session);
        store.closeQuietly();

        // Both replicas must contain the migration before corrupting the index.
        const clean = new SessionStore({ dir, debounceMs: 1, enabled: true });
        const viaFull = clean.loadSync("corpus-folded", { protocol: "anthropic", upstreamOrigin: "http://127.0.0.1:8199" });
        assert.ok(viaFull, "full-mode read returned null");
        await clean.writeNow(viaFull);
        clean.closeQuietly();

        // #4338: everything past this point (corrupt the header → alarm-boot
        // → leak guards) runs in a spawned child. On Windows any
        // sqlite file the scenario touches can leave an OS handle with no JS
        // reference to release, and the resulting persistent EBUSY at rmrf
        // would outlive the whole tmp-rm retry ladder; the child exiting
        // RELEASES all its handles by OS guarantee, so this parent's rmrf
        // below cannot be blocked. The child prints a JSON verdict of named
        // checks; every one is re-asserted here, so assertion coverage is 1:1
        // with in-process execution (same asserts, run in the child, verified
        // in the parent).
        const childEnv: NodeJS.ProcessEnv = {
            ...process.env,
            BILI_STORAGE_UNIFIED: "full",
            BILI_PERSIST_ZSTD: "0",
        };
        const verdict = spawnCorruptIndexChild("engproof", [dir], childEnv);
        assert.equal(verdict.ok, true, verdict.failure ?? "corrupt-index child reported a failed check");
        for (const name of ENGPROOF_CHECKS) {
            const check = verdict.checks.find((c) => c.name === name);
            assert.ok(check?.ok, `corrupt-index child check failed/missing: ${name}${check?.detail ? ` — ${check.detail}` : ""}`);
        }
    } finally {
        if (prev === undefined) delete process.env.BILI_STORAGE_UNIFIED;
        else process.env.BILI_STORAGE_UNIFIED = prev;
        rmrf(dir);
    }
});

// ---------------------------------------------------------------------------
// CAS REFCOUNT: shared blobs survive one session's deletion.
// ---------------------------------------------------------------------------

test("storage engine: CAS refcounts conserve shared content across deleteSession", () => {
    const dir = tmpdir("bili-engproof-refcount-");
    try {
        const store = UnifiedStore.open(path.join(dir, "index.db"));
        try {
            const mkSession = (id: string): LegacySessionLike => ({
                id,
                createdAt: 1_000,
                lastSeen: 2_000,
                meta: { protocol: "openai" },
                stats: { requests: 1 },
                metadata: {},
                state: {
                    nextBlockId: 2,
                    nextRunId: 1,
                    blocks: [{
                        blockId: "b1",
                        runId: "r1",
                        tier: 1,
                        summary: "SHARED-SUMMARY-BODY",
                        // #9062: the msgid-list coverage fields are retired.
                        // This fixture only exercises CAS content interning
                        // (no ledger positions exist), so the block honestly
                        // carries NO interval — it covers nothing.
                        directBlockIds: [],
                        compressedTokens: 100,
                        createdAt: 1_500,
                        survivedCount: 2,
                        generation: "young",
                        active: true,
                    }],
                    messageRefs: { byRaw: {}, byRef: {} },
                },
                blockContents: new Map([["b1", { one: null, full: { text: "SHARED-SUMMARY-BODY", count: 2 } }]]),
                lastMessages: [],
                lastMessagesFolded: false,
                pluginSnapshot: undefined,
                contentStore: undefined,
            });
            store.ingestSession(planIngest(mkSession("sess-one")));
            store.ingestSession(planIngest(mkSession("sess-two")));
            let report = store.contentDedupReport();
            assert.equal(report.rows, 1, "identical summaries must intern to ONE CAS row");
            assert.equal(report.refcounted, 2, "two sessions must hold one refcount each");

            store.deleteSession("sess-one");
            report = store.contentDedupReport();
            assert.equal(report.rows, 1, "shared blob must survive one holder's deletion");
            assert.equal(report.refcounted, 1, "refcount must drop to the surviving holder");

            store.deleteSession("sess-two");
            report = store.contentDedupReport();
            assert.equal(report.rows, 0, "blob at refcount 0 must be collected");
            assert.equal(store.getSessionRow("sess-one"), null, "session rows must be gone");
        } finally {
            store.close();
        }
    } finally {
        rmrf(dir);
    }
});

// ---------------------------------------------------------------------------
// NO ENGINE AT ALL (#2823): neither better-sqlite3 nor node:sqlite available.
// The unified store must degrade to legacy-only and never brick construction —
// the contract that lets us ship without a native SQLite dependency at all.
// ---------------------------------------------------------------------------

test("storage engine: no SQLite engine -> maybeOpen REFUSES (throw), never silently degrades (#2823 re-pinned 2026-10-30)", () => {
    const dir = tmpdir("bili-engproof-noengine-open-");
    try {
        setSqliteEnginesUnavailableForTests(true);
        // No-degradation policy: the unified ask cannot be satisfied -> the
        // open must throw (proxy boot then refuses loudly), not return null.
        assert.throws(
            () => UnifiedShadow.maybeOpen(dir, { BILI_STORAGE_UNIFIED: "full" }, () => null),
            /no SQLite engine available/i,
            "maybeOpen must REFUSE when no SQLite engine is available",
        );
    } finally {
        setSqliteEnginesUnavailableForTests(false);
        rmrf(dir);
    }
});

test("storage engine: no SQLite engine -> construction REFUSES (no degradation in any case, 2026-10-30)", async () => {
    const dir = tmpdir("bili-engproof-noengine-e2e-");
    const prev = process.env.BILI_STORAGE_UNIFIED;
    try {
        process.env.BILI_STORAGE_UNIFIED = "full"; // ask for the unified store
        const session = loadFolded(path.join(dir, "seed")); // seed first (it constructs its own store)
        setSqliteEnginesUnavailableForTests(true); // ...now pretend no engine exists
        // #2823 re-pinned (2026-10-30 no-degradation policy): construction
        // must REFUSE loudly — no engine at all means the unified ask cannot
        // be served, and a silent legacy fallback was withdrawn.
        assert.throws(
            () => new SessionStore({ dir, debounceMs: 1, enabled: true }),
            /no SQLite engine available/i,
            "a unified/full ask with no engine must make construction refuse",
        );
        assert.ok(!fs.existsSync(path.join(dir, "index.db")), "refused construction must not leave an index.db behind");
    } finally {
        setSqliteEnginesUnavailableForTests(false);
        if (prev === undefined) delete process.env.BILI_STORAGE_UNIFIED;
        else process.env.BILI_STORAGE_UNIFIED = prev;
        rmrf(dir);
    }
});

// Engine note: these legs run on the process-default engine; the corpus
// suites (storage-unified.test.ts) cover BOTH engines at the state level,
// and the wire legs here assert citation-normalized equality against the same
// committed goldens the legacy baseline produced.
