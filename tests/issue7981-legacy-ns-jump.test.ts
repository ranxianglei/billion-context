/**
 * #7981 — the legacy (positional) incremental pin deadlocks on the NAMESPACE
 * JUMP: the wire id space moves from content hashes to host ids (the dsh
 * 0.1.217 client upgrade: every message gets a stable host uuid), the ledger
 * is write-once per position (INSERT OR IGNORE) and keeps its h_ rows, so
 * EVERY overlap row drifts (uuid vs h_) and the pin degrades to the full
 * signal forever. Each null turn re-mints the prefix as h_; fold blocks
 * recorded under the churn re-anchor onto "churned bytes" every turn → the
 * double cache cold per fold the issue reports. The legacy positional pin
 * answers the identical situation under a conservative fingerprint.
 *
 * #8804: the egress-plane pin (tryEgressPin) is removed — with the plane on,
 * row identity is the server-issued rid. The positional pin below is the
 * NON-eg mechanism (#8804 item 3: kept as-is), so this suite pins the plane
 * OFF (BILI_ROLLOUT_EGRESS_PLANE=0) to exercise it.
 *
 * Fix under test (src/snapshot/stage0.ts tryIncrementalPin): an overlap-row
 * drift is TOLERATED (jump) only when every drifted row is a content-hash
 * ledger row carrying a valid client id that is FOREIGN to the whole ledger.
 * Any other drift row = shared namespace = ordinary drift = the legacy null
 * degrade (the issue5874-2x2-p3 I2/I3 contract stays intact — that suite
 * must keep passing unmodified).
 *
 * Scenarios (J*):
 *   J1 the issue's shape — all-h_ ledger, host-uuid tail → pin (was null):
 *      prefix re-stamped from the ledger, the new core takes the declared id,
 *      one warn per session, signal "incremental".
 *   J2 post-sweep convergence — the ledger now ends in host ids; the
 *      ordinary positional path pins again WITHOUT the jump branch.
 *   J3 mixed-ledger transient (hit turns keep the sweep off) — a partial
 *      match pins on the ordinary path; a drift inside the mixed region
 *      still converges via the jump branch instead of nulling.
 *   J4 real drift over a HOST-ID ledger (shared namespace) → null, as before.
 *   J5 a "?" slot in the overlap proves no namespace → null.
 *   J6 a drifted client id that EXISTS elsewhere in the ledger → null
 *      (foreign-id check — the fingerprint is per-row, not list-wide).
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs, { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import type { BiliMessage } from "acp-kernel/wire";
import { openaiToCore } from "acp-kernel/wire";
import { UnifiedStore } from "../src/storage/store.ts";
import { runStage0 } from "../src/snapshot/stage0.ts";
import { _setStoreForTest } from "../src/persist.ts";
import type { DbLike } from "../src/storage/snap.ts";

process.env.BILI_PERSIST_ZSTD = "0";
// KDD #25: this suite exercises the LEGACY stage-0 machinery — force the
// full table set so a host rollout that enables the egress plane cannot make
// UnifiedStore.open skip the legacy group (the jump branch must be reached).
process.env.BILI_TEST_FORCE_FULL_DDL = "1";
const hermetic = fs.mkdtempSync(path.join(os.tmpdir(), "bili-7981-jump-"));
const configPath = path.join(hermetic, "config.json");
fs.writeFileSync(configPath, "{}");

// ---------------------------------------------------------------------------
// Fixtures (same scaffolding as tests/issue5874-2x2-p3.test.ts)
// ---------------------------------------------------------------------------

function harness(t: test.TestContext) {
    const dir = mkdtempSync(path.join(os.tmpdir(), "bili-7981-d23-"));
    const prevEnv: Record<string, string | undefined> = {};
    for (const k of ["BILI_STORAGE_UNIFIED", "BILI_ROLLOUT_PLUGIN_LANE_SERVER_HISTORY", "BILI_ROLLOUT_PLUGIN_MSG_ID_INCREMENTAL", "XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"]) {
        prevEnv[k] = process.env[k];
        process.env[k] = k.startsWith("XDG") ? dir : (k === "BILI_STORAGE_UNIFIED" ? "full" : "1");
    }
    // #8804: the positional pin is the NON-eg mechanism — the suite must run
    // with the egress plane off (plane-on no longer pins at all).
    prevEnv["BILI_ROLLOUT_EGRESS_PLANE"] = process.env["BILI_ROLLOUT_EGRESS_PLANE"];
    process.env["BILI_ROLLOUT_EGRESS_PLANE"] = "0";
    const store = UnifiedStore.open(path.join(dir, "index.db"));
    // runStage0 talks to the store through the SessionStore seam — give it
    // the snap delegates, delegating to the real UnifiedStore.
    _setStoreForTest({
        setSessionCommitListener() { /* the seam only needs the snap delegates */ },
        snapStage0: (sid: string, ids: string[], opts?: { seqs?: number[] | null }) => store.snapStage0(sid, ids, opts),
        snapConvBound: (sid: string) => store.snapConvBound(sid),
        snapMsgIdLiveIds: (sid: string) => store.snapMsgIdLiveIds(sid),
        snapPinLiveIds: (sid: string) => store.snapPinLiveIds(sid),
        snapR3Latched: (sid: string) => store.snapR3Latched(sid),
    } as unknown as Parameters<typeof _setStoreForTest>[0]);
    t.after(() => {
        for (const [k, v] of Object.entries(prevEnv)) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
    });
    return { dir, store };
}

function dMsgs(n: number): BiliMessage[] {
    const arr: { role: string, content: string }[] = [{ role: "system", content: "sys" }];
    for (let i = 1; i <= n; i++) arr.push({ role: i % 2 ? "user" : "assistant", content: `c${i}` });
    return (openaiToCore({ messages: arr } as never)).msgs;
}

function seedLedger(db: DbLike, sid: string, ids: string[]): void {
    ids.forEach((id, seq) => {
        const hash = `h-7981-${sid}-${seq}`;
        db.prepare("INSERT OR IGNORE INTO content (hash, byte_len, refcount, algo, bytes) VALUES (?, 1, 0, 'sha256', x'00')").run(hash);
        db.prepare("INSERT OR IGNORE INTO messages (session_id, seq, msg_id, ref, ref_num, role, kind, content_hash, identity, retired_at) VALUES (?, ?, ?, NULL, ?, 'user', 'message', ?, '', NULL)").run(sid, seq, id, seq + 1, hash);
    });
}

/** A kernel content-hash row (the mint shape MINTED_ROW_RE matches). */
const H = (i: number): string => `h_${i.toString(16).padStart(16, "0")}`;

type DLog = { level: string, msg: string };
function captureLog(): { logs: DLog[], log: (level: string, msg: string) => void } {
    const logs: DLog[] = [];
    return { logs, log: (level, msg) => logs.push({ level, msg }) };
}
const jumpWarns = (logs: DLog[]): DLog[] =>
    logs.filter((l) => l.level === "warn" && l.msg.includes("namespace jump"));

// ---------------------------------------------------------------------------
// J1 — the issue's shape: an all-h_ ledger meets the host-uuid tail.
// ---------------------------------------------------------------------------

test("#7981 J1: all-h_ ledger + host-uuid tail pins (was the null deadlock) — prefix from the ledger, new core from the declared ids, one warn", (t: test.TestContext) => {
    const { store } = harness(t);
    const db = (store as unknown as { db: DbLike }).db;
    const { logs, log } = captureLog();
    const sid = "j1-sid";
    // The poisoned ledger: every row is a server-minted content hash
    // (the pre-upgrade wire space), 5 live rows.
    const h5 = [H(1), H(2), H(3), H(4), H(5)];
    seedLedger(db, sid, h5);
    // Steady-state tail: anchor (the ledger frontier, NOW a host uuid — it
    // used to be h_<5>) + one new core.
    const r = runStage0({
        sessionId: sid, lane: "openai", msgs: dMsgs(6),
        incomingMsgIds: undefined, incomingSeqs: null,
        incomingTailIds: ["host-u05", "host-u06"], pluginMode: true, log,
    });
    assert.notEqual(r.pinned, null, "the jump is tolerated — the pin applies (pre-fix: null, full signal, forever)");
    assert.equal(r.pinMode, "incremental", "a successful pin ⇒ the client stays incremental (no full-resend churn)");
    assert.deepEqual(r.pinned!.map((m) => m.id).slice(0, 5), h5, "the prefix re-stamps from the LEDGER (its h_ rows are the canonical kernel reference space — write-once)");
    assert.equal(r.pinned![5].id, "host-u06", "the new core takes the declared host id");
    const warns = jumpWarns(logs);
    assert.equal(warns.length, 1, "exactly one namespace-jump warn for the session");
    // A second jump turn (the ledger not yet swept) re-fires the branch but
    // does NOT re-warn (once-per-session guard).
    const r2 = runStage0({
        sessionId: sid, lane: "openai", msgs: dMsgs(6),
        incomingMsgIds: undefined, incomingSeqs: null,
        incomingTailIds: ["host-u05", "host-u06b"], pluginMode: true, log,
    });
    assert.notEqual(r2.pinned, null, "idempotent — the jump branch is stable across turns");
    assert.equal(jumpWarns(logs).length, 1, "the warn stays once per session");
});

// ---------------------------------------------------------------------------
// J2 — after the first RAW (miss) turn the sweep has converged the ledger's
// tail to host ids; the ORDINARY positional path pins again, no jump.
// ---------------------------------------------------------------------------

test("#7981 J2: post-sweep converged ledger (h_ prefix + host-id tail) pins on the ordinary path — no jump branch, no warn", (t: test.TestContext) => {
    const { store } = harness(t);
    const db = (store as unknown as { db: DbLike }).db;
    const { logs, log } = captureLog();
    const sid = "j2-sid";
    // J1's ledger after the sweep retires nothing new and appends the
    // declared id: [h_1..h_5, host-u06].
    seedLedger(db, sid, [H(1), H(2), H(3), H(4), H(5), "host-u06"]);
    const r = runStage0({
        sessionId: sid, lane: "openai", msgs: dMsgs(7),
        incomingMsgIds: undefined, incomingSeqs: null,
        incomingTailIds: ["host-u06", "host-u07"], pluginMode: true, log,
    });
    assert.notEqual(r.pinned, null, "the anchor now MATCHES the ledger (host id) — ordinary positional pin");
    assert.equal(r.pinMode, "incremental");
    assert.equal(r.pinned![5].id, "host-u06", "the converged row keeps its host id");
    assert.equal(r.pinned![6].id, "host-u07", "the new core pins as before");
    assert.equal(jumpWarns(logs).length, 0, "no namespace jump — the fingerprint must not fire on a shared namespace");
});

// ---------------------------------------------------------------------------
// J3 — mixed-ledger transients (hit turns keep the sweep off, #7366).
// ---------------------------------------------------------------------------

test("#7981 J3a: a PARTIALLY converged ledger (anchor already a host id, rest h_) pins on the ordinary path", (t: test.TestContext) => {
    const { store } = harness(t);
    const db = (store as unknown as { db: DbLike }).db;
    const { logs, log } = captureLog();
    const sid = "j3a-sid";
    seedLedger(db, sid, [H(1), H(2), H(3), H(4), "host-u05"]);
    const r = runStage0({
        sessionId: sid, lane: "openai", msgs: dMsgs(6),
        incomingMsgIds: undefined, incomingSeqs: null,
        incomingTailIds: ["host-u05", "host-u06"], pluginMode: true, log,
    });
    assert.notEqual(r.pinned, null, "the single overlap row matches — the ordinary path handles it");
    assert.equal(jumpWarns(logs).length, 0, "a matching anchor is NOT a namespace jump");
});

test("#7981 J3b: a drift INSIDE a mixed ledger (h_ row under a host uuid, the rest converged) still converges — no null oscillation", (t: test.TestContext) => {
    const { store } = harness(t);
    const db = (store as unknown as { db: DbLike }).db;
    const { logs, log } = captureLog();
    const sid = "j3b-sid";
    // One straggler h_ row (the sweep was off on hit turns) with the rest
    // already converged: the overlap row drifts (host uuid vs h_) while a
    // later overlap row would match — per-row fingerprint, not list-wide.
    seedLedger(db, sid, [H(1), H(2), H(3), H(4), "host-u05"]);
    // Anchor at row 4 is host-u05 (matches); the drifted row is NOT
    // reachable in a 1-overlap steady tail, so use a longer (truncated-form)
    // list that reaches back to row 3, which still carries an h_.
    const r = runStage0({
        sessionId: sid, lane: "openai", msgs: dMsgs(6),
        incomingMsgIds: undefined, incomingSeqs: null,
        incomingTailIds: ["host-u04", "host-u05", "host-u06"], pluginMode: true, log,
    });
    assert.notEqual(r.pinned, null, "drift row (h_4 vs host-u04) is a jump row; match row (host-u05) is shared — the mixed case converges");
    assert.equal(r.pinned![3].id, H(4), "the straggler position keeps its ledger id (canonical, write-once)");
    assert.equal(r.pinned![4].id, "host-u05", "the converged row keeps its host id");
    assert.equal(r.pinned![5].id, "host-u06", "the new core takes the declared id");
    assert.equal(jumpWarns(logs).length, 1, "the jump branch fired exactly once");
});

// ---------------------------------------------------------------------------
// J4 — real drift over a HOST-ID ledger (a shared namespace) still nulls.
// ---------------------------------------------------------------------------

test("#7981 J4: drift over a host-id ledger (shared namespace, e.g. a rolled-back or rewritten history) keeps the legacy null degrade", (t: test.TestContext) => {
    const { store } = harness(t);
    const db = (store as unknown as { db: DbLike }).db;
    const { logs, log } = captureLog();
    const sid = "j4-sid";
    // Fully converged ledger: every row is a host id (no h_ mint anywhere).
    seedLedger(db, sid, ["host-a01", "host-a02", "host-a03", "host-a04", "host-a05"]);
    const r = runStage0({
        sessionId: sid, lane: "openai", msgs: dMsgs(6),
        incomingMsgIds: undefined, incomingSeqs: null,
        incomingTailIds: ["host-999", "host-a06"], pluginMode: true, log,
    });
    assert.equal(r.pinned, null, "the drifted ledger row is a HOST id — not a namespace jump, ordinary drift");
    assert.equal(r.pinMode, "full", "the full signal re-converges next turn (the legacy contract)");
    assert.equal(jumpWarns(logs).length, 0, "no jump warn for a shared-namespace drift");
});

// ---------------------------------------------------------------------------
// J5 — a "?" slot proves no namespace.
// ---------------------------------------------------------------------------

test("#7981 J5: a '?' slot in the overlap position degrades (a content-derived slot proves no namespace)", (t: test.TestContext) => {
    const { store } = harness(t);
    const db = (store as unknown as { db: DbLike }).db;
    const { logs, log } = captureLog();
    const sid = "j5-sid";
    seedLedger(db, sid, [H(1), H(2), H(3), H(4), H(5)]);
    const r = runStage0({
        sessionId: sid, lane: "openai", msgs: dMsgs(6),
        incomingMsgIds: undefined, incomingSeqs: null,
        incomingTailIds: ["?", "host-u06"], pluginMode: true, log,
    });
    assert.equal(r.pinned, null, "'?' at a drift row is NOT a jump row — conservative degrade");
    assert.equal(r.pinMode, "full");
    assert.equal(jumpWarns(logs).length, 0);
});

// ---------------------------------------------------------------------------
// J6 — the foreign-id check is per ROW: a drifted id that exists elsewhere
// in the ledger is shared-namespace drift, not a jump.
// ---------------------------------------------------------------------------

test("#7981 J6: a drifted client id that exists ELSEWHERE in the ledger degrades (the fingerprint is per-row, not list-wide)", (t: test.TestContext) => {
    const { store } = harness(t);
    const db = (store as unknown as { db: DbLike }).db;
    const { logs, log } = captureLog();
    const sid = "j6-sid";
    seedLedger(db, sid, [H(1), H(2), H(3), H(4), H(5)]);
    // H(2) is a ledger row — sending it at the anchor position means the
    // client's namespace SHARES ids with the ledger (reordered/rewritten
    // history), not a clean jump.
    const r = runStage0({
        sessionId: sid, lane: "openai", msgs: dMsgs(6),
        incomingMsgIds: undefined, incomingSeqs: null,
        incomingTailIds: [H(2), "host-u06"], pluginMode: true, log,
    });
    assert.equal(r.pinned, null, "a shared (non-foreign) id at a drift row keeps the legacy null degrade");
    assert.equal(r.pinMode, "full");
    assert.equal(jumpWarns(logs).length, 0);
});
