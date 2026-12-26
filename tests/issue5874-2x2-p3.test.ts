/**
 * #5874 2×2 — stage-0 identity enrollment (M1/M2 inbound) acceptance items
 * (brief comment 19544722, tracking #6181), pure-incremental v2 shape:
 *
 *   M1 full-inbound + snapshot egress   (the #5901 behavior)
 *   M2 incremental-inbound + snapshot   (matchAppend + seqs carrier)
 *
 * The OUTBOUND axis (snapshot/delta egress) is a separate follow-up — the
 * stored plane it built on is retired in the v2 redesign; what remains
 * here is the INBOUND identity engine (l1_world + stage-0 six verdicts +
 * the R3 gate) with its paired ± pins.
 *
 * Unit scope:
 *   W*  the world verdicts — echo/extend/shrink/reanchor/issue/resync ± pairs
 *       (acceptance 5, #7064 D1: NO verdict diverges), matchAppendWindow.
 *   A*  store seam — M2 seqs-carrier gating (±), #7 reanchor one-round
 *       convergence (acceptance 7), M4 codec-level pin.
 *   R*  red gates — R3 identity fault (400 + zero side effects + breaker),
 *       reanchor one cheap UPDATE (no reject).
 *   S*  the stage-0 store seam — M1 seed → M2 append → M1 echo round trip
 *       through SQLite.
 *   B*  HTTP e2e — R3 400 funnel, pure-continuation passthrough.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs, { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import type { BiliMessage } from "acp-kernel/wire";
import { openaiToCore } from "acp-kernel/wire";
import { planIngest, type LegacySessionLike } from "../src/storage/ingest.ts";
import { UnifiedStore } from "../src/storage/store.ts";
import {
    matchAppendWindow,
    matchWindow,
    windowOf,
    WORLD_HEAD_K,
    WORLD_TAIL_K,
} from "../src/snapshot/identity.ts";
import type { WorldWindow } from "../src/snapshot/types.ts";
import {
    FoundationRejectError,
    stage0Decide,
} from "../src/snapshot/plane.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { snapL1Lookup, snapL1WindowRead, snapL1Record, type DbLike } from "../src/storage/snap.ts";

process.env.BILI_PERSIST_ZSTD = "0";
// #8804: the stage-0 pin is an egress-plane mechanism — with the egress plane
// on, row identity is the server-issued rid and the pin lanes never run. This
// suite runs the LEGACY (non-eg) pin, which now only runs egress-off, so pin
// the egress plane off (the KDD #25 host-config note below still applies).
process.env.BILI_ROLLOUT_EGRESS_PLANE = "0";
// KDD #25: this suite exercises the LEGACY stage-0 machinery (l1 world,
// conversations bindings) end to end — force the full table set so a host
// config with rollout.features.egressPlane forced on (which this file does
// not otherwise isolate) cannot make UnifiedStore.open skip the legacy
// group under the egress-mode creation gate.
process.env.BILI_TEST_FORCE_FULL_DDL = "1";
const hermetic = fs.mkdtempSync(path.join(os.tmpdir(), "bili-5874-p3-"));
const configPath = path.join(hermetic, "config.json");
fs.writeFileSync(configPath, "{}");

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

type StoredWorld = {
    ledgerId: string;
    window: WorldWindow;
    issuedAt: number;
    armedAt?: number;
};

interface WorldMatchInputLocal {
    stored: WorldWindow | null;
    issuedAt: number;
    incoming: string[];
    sessRaw: string;
    ledgerId: string;
    now: number;
    resync?: boolean;
}

const now0 = 1_700_000_000_000;

/** A stored world cursor (windows) for ids 0..n-1 (1-based ids m1.., 1-based
 *  pos, the issue/resync shape). */
function world(n: number): StoredWorld {
    const ids = Array.from({ length: n }, (_, i) => `m${i + 1}`);
    return {
        ledgerId: "sid-t",
        window: windowOf(ids, n),
        issuedAt: now0,
    };
}

function matchInput(stored: StoredWorld | null, incoming: string[], extra: Partial<WorldMatchInputLocal> = {}): WorldMatchInputLocal {
    return {
        stored: stored === null ? null : stored.window,
        issuedAt: stored === null ? 0 : stored.issuedAt,
        incoming,
        sessRaw: "sess-t",
        ledgerId: "sid-t",
        now: now0 + 1,
        ...extra,
    };
}

function openPlane(p: string): UnifiedStore {
    return UnifiedStore.open(p);
}

/** A plain (untagged) core message — the lane's converted form. */
function core(i: number, id?: string): BiliMessage {
    return {
        id: id ?? `m${i}`,
        role: (i % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
        contentType: "text",
        text: `message ${i}`,
    } as BiliMessage;
}

function plainSession(id: string, n: number): LegacySessionLike {
    const msgs = Array.from({ length: n }, (_, i) => ({
        id: `m${i + 1}`,
        role: (i % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
        contentType: "text" as const,
        text: `message ${i + 1}`,
    }));
    const byRaw: Record<string, string> = {};
    const byRef: Record<string, string> = {};
    msgs.forEach((m, i) => {
        byRaw[m.id] = `m${String(i + 1).padStart(5, "0")}`;
        byRef[`m${String(i + 1).padStart(5, "0")}`] = m.id;
    });
    return {
        id,
        createdAt: 1_000,
        lastSeen: 2_000,
        meta: { protocol: "openai" },
        stats: { requests: 1 },
        metadata: {},
        state: { blocks: [], nextBlockId: 1, nextRunId: 1, messageRefs: { byRaw, byRef } },
        blockContents: new Map(),
        lastMessages: msgs,
        lastMessagesFolded: true,
        pluginSnapshot: undefined,

    };
}

// ---------------------------------------------------------------------------
// W — the world verdicts (acceptance 5: each verdict with paired +/- tests)
// ---------------------------------------------------------------------------

test("W1 echo: the same window state → echo, cursor untouched, B1 origin frozen", () => {
    const stored = world(4);
    const d = matchWindow(matchInput(stored, ["m1", "m2", "m3", "m4"]));
    assert.equal(d.mode, "echo");
    assert.equal(d.window, stored.window, "the stored cursor is returned VERBATIM (B1: origin ids never re-minted)");
    assert.deepEqual(d.newIdPos, []);
});

test("W2 echo +/- : one id changed → NOT echo (a middle rewrite is a reanchor, D1: never a reject)", () => {
    const stored = world(4);
    const d = matchWindow(matchInput(stored, ["m1", "m2", "X", "m4"]));
    assert.notEqual(d.mode, "echo");
    assert.equal(d.mode, "reanchor");
});

test("W3 extend: a tail extension → extend, fresh pos at maxPos+1", () => {
    const stored = world(4);
    const d = matchWindow(matchInput(stored, ["m1", "m2", "m3", "m4", "m5"]));
    assert.equal(d.mode, "extend");
    assert.deepEqual(d.newIdPos, [{ id: "m5", pos: 5 }]);
});

test("W4 extend +/- : the extension with a GAP in the middle → reanchor (D1: no scatter reject)", () => {
    const stored = world(4);
    const d = matchWindow(matchInput(stored, ["m1", "m3", "m5"]));
    assert.equal(d.mode, "reanchor");
});

test("W5 issue: no stored cursor → issue, fresh pos 0.., issued now", () => {
    const d = matchWindow(matchInput(null, ["a", "b"]));
    assert.equal(d.mode, "issue");
    assert.deepEqual(d.newIdPos, [{ id: "a", pos: 1 }, { id: "b", pos: 2 }]);
    assert.equal(d.issuedAt, now0 + 1);
});

test("W6 issue +/- : resync with a stored cursor → re-issue pos 1.. from the client array", () => {
    const stored = world(4);
    const d = matchWindow(matchInput(stored, ["X", "Y", "Z"], { resync: true }));
    assert.equal(d.mode, "resync");
    assert.deepEqual(d.newIdPos, [{ id: "X", pos: 1 }, { id: "Y", pos: 2 }, { id: "Z", pos: 3 }]);
});

test("W7 head swap → reanchor (D1: NEVER diverge — the cursor re-issues, nothing is rejected)", () => {
    const stored = world(4);
    const d = matchWindow(matchInput(stored, ["OTHER", "m1", "m2", "m3"]));
    assert.equal(d.mode, "reanchor");
});

test("W8 survivor order broken → reanchor (D1: never diverge)", () => {
    const stored = world(4);
    const d = matchWindow(matchInput(stored, ["m1", "m3", "m2", "m4"]));
    assert.equal(d.mode, "reanchor");
});

test("W9 fold-explained head drop → shrink (legal, no new ids)", () => {
    const stored = world(4);
    // m1 vanished (covered by a live fold); the rest are intact — the whole
    // incoming is a suffix of the stored tail.
    const d = matchWindow(matchInput(stored, ["m2", "m3", "m4"]));
    assert.equal(d.mode, "shrink");
    assert.deepEqual(d.newIdPos, []);
    assert.deepEqual(d.goneIds, ["m1"], "the windowed gone-set sees the dropped head anchor");
});

test("W10 matchAppendWindow: pure M2 addition — head unchanged, tail extended", () => {
    const stored = world(4);
    const d = matchAppendWindow(stored.window, ["m5", "m6"]);
    assert.equal(d.mode, "extend");
    assert.deepEqual(d.newIdPos, [{ id: "m5", pos: 5 }, { id: "m6", pos: 6 }]);
    assert.deepEqual(
        d.window.tailIds,
        ["m1", "m2", "m3", "m4", "m5", "m6"],
        "the stored order is preserved, new ids appended",
    );
    assert.equal(d.window.count, 6);
});

test("W11 matchAppendWindow +/- : the next M1 full resend echoes (the round-trip)", () => {
    const stored = world(4);
    const app = matchAppendWindow(stored.window, ["m5"]);
    const re = matchWindow({ ...matchInput(stored, ["m1", "m2", "m3", "m4", "m5"]), stored: app.window });
    assert.equal(re.mode, "echo");
    assert.deepEqual(re.newIdPos, []);
});

test("W10b matchAppendWindow: >WORLD_TAIL_K stored — the head stays the TRUE head (PR#6785 review)", () => {
    // count 600 > WORLD_TAIL_K(512): stored.tailIds holds only m89..m600, so
    // `[...tailIds, ...new].slice(0, WORLD_HEAD_K)` is a MIDDLE slice. The
    // pre-fix code stored it as headIds, breaking the echo gate
    // (matchWindow's sameArr(s.headIds, incoming[0..K-1])) for every later
    // full-resend turn of a >512-element session: perpetual re-anchor +
    // window upsert (the steady-state no-write contract).
    const n = WORLD_TAIL_K + 88; // 600
    const stored = world(n);
    assert.equal(stored.window.tailIds.length, WORLD_TAIL_K);
    assert.equal(stored.window.tailIds[0], `m${n - WORLD_TAIL_K + 1}`); // m89
    const d = matchAppendWindow(stored.window, [`m${n + 1}`, `m${n + 2}`]);
    assert.equal(d.mode, "extend");
    assert.equal(d.window.count, n + 2);
    assert.equal(d.window.headIds.length, WORLD_HEAD_K);
    assert.equal(d.window.headIds[0], "m1", "head is UNCHANGED by an append");
    assert.deepEqual(d.window.headIds, stored.window.headIds);
    // and the head check the echo gate performs really passes now:
    const full = Array.from({ length: n + 2 }, (_, i) => `m${i + 1}`);
    assert.deepEqual(d.window.headIds, full.slice(0, WORLD_HEAD_K));
});

// ---------------------------------------------------------------------------
// A — the stage-0 store seam (M2 gating, resync convergence, codec pin)
// ---------------------------------------------------------------------------

function storeWithRows(n: number, sid: string): UnifiedStore {
    const store = openPlane(path.join(hermetic, `a-${sid}-${n}`, "index.db"));
    store.ingestSession(planIngest(plainSession(sid, n)));
    return store;
}

test("A1b #2 +/- : the M2 branch REQUIRES the seqs carrier (no seqs → matchWindow path)", () => {
    const sid = "a1b";
    const store = storeWithRows(10, sid);
    store.snapStage0(sid, Array.from({ length: 10 }, (_, i) => `m${i + 1}`));
    // All-unknown WITHOUT seqs: a full (re-minted) array → matchWindow →
    // no anchor overlap → reanchor (D1: the cursor re-issues, never rejects).
    const d = store.snapStage0(sid, ["m11"]);
    assert.equal(d.decision.mode, "reanchor");
});

test("A1c #2 +/- : a non-contiguous seqs run falls back to matchWindow", () => {
    const sid = "a1c";
    const store = storeWithRows(10, sid);
    store.snapStage0(sid, Array.from({ length: 10 }, (_, i) => `m${i + 1}`));
    const d = store.snapStage0(sid, ["m11"], { seqs: [15] });
    assert.notEqual(d.decision.mode, "extend", "seqs[0]=15 != frontier+1=11 → not the M2 append");
});

test("A4 #7 reanchor: a structural change re-issues the cursor, one-round convergence (D1: no reject)", () => {
    const sid = "a4";
    const store = storeWithRows(10, sid);
    const ten = Array.from({ length: 10 }, (_, i) => `m${i + 1}`);
    const seed = store.snapStage0(sid, ten);
    assert.equal(seed.decision.mode, "issue");
    const db = (store as unknown as { db: DbLike }).db;
    const sessRaw = sid; // plainSession id == conversation id
    const before = snapL1WindowRead(db, sessRaw);
    assert.ok(before && before.window, "the seed cursor is persisted");

    const d = store.snapStage0(sid, ["OTHER", "m1", "m2"]);
    assert.equal(d.decision.mode, "reanchor", "D1: a head swap re-anchors — it never rejects");
    assert.deepEqual(d.decision.window.tailIds, ["OTHER", "m1", "m2"], "the new cursor follows the incoming");

    // The next turn with the same array converges to echo (one-round).
    const re = store.snapStage0(sid, ["OTHER", "m1", "m2"]);
    assert.equal(re.decision.mode, "echo");

    // An explicit re-baseline still re-issues from the client array.
    const rs = store.snapStage0(sid, ["OTHER", "m1", "m2"], { resync: true });
    assert.equal(rs.decision.mode, "resync");
    assert.deepEqual(rs.decision.window.tailIds, ["OTHER", "m1", "m2"]);
});

test("A4b #7 +/- : a plain issue is the NORMAL seed (not a resync)", () => {
    const sid = "a4b";
    const store = openPlane(path.join(hermetic, "a4b", "index.db"));
    const d = store.snapStage0(sid, ["a", "b", "c"]);
    assert.equal(d.decision.mode, "issue");
    assert.notEqual(d.decision.mode, "resync", "seed must not loop the reset");
});

test("A1d M4: the codec-level pin — parsing the new element ALONE (M2 wire) yields the same core as parsing it inside the full array (M1 wire), wireIndex aside", () => {
    const contents = Array.from({ length: 11 }, (_, i) => `codec content ${i + 1}`);
    const fullBody = { model: "gpt-m4", messages: contents.map((c) => ({ role: "user", content: c })) };
    const full = openaiToCore(fullBody as never);
    assert.equal(full.msgs.length, 11);
    // M2 wire: the client sends ONLY the 11th element — a fresh parse with a
    // fresh ClusterCounter. The canonical id derives from (role, contentType,
    // text), so the counter state cannot change the id for an element whose
    // content appears once.
    const inc = openaiToCore({ model: "gpt-m4", messages: [fullBody.messages[10]!] } as never);
    assert.equal(inc.msgs.length, 1);
    const strip = (m: BiliMessage): Record<string, unknown> => {
        const c = { ...(m as unknown as Record<string, unknown>) };
        delete c.wireIndex; // position on the wire — legitimately differs (10 vs 0)
        return c;
    };
    assert.equal(
        JSON.stringify(strip(full.msgs[10]!)),
        JSON.stringify(strip(inc.msgs[0]!)),
        "the new element's core is byte-identical between the full-array parse (M1) and the standalone parse (M2) — the M2 parse of ONLY the new span is assembly-equivalent by construction, not by luck",
    );
});

// ---------------------------------------------------------------------------
// R — red gates
// ---------------------------------------------------------------------------


test("R2 R3: FoundationRejectError is the 400 control channel (zero side effects are the caller's, the error is the signal)", () => {
    const err = new FoundationRejectError("envelope fault");
    assert.ok(err instanceof Error);
    assert.equal(err.status, 400);
    assert.match(err.message, /R3 identity fault/);
});



test("R5 R2: reanchor = one cheap cursor re-issue (stage0Decide NEVER rejects a structural disagreement)", () => {
    const dir = path.join(hermetic, "r5");
    fs.mkdirSync(dir, { recursive: true });
    const db = (openPlane(path.join(dir, "index.db")) as unknown as { db: DbLike }).db;
    // The l1 row is recorded by the store facade before stage0 (the lane
    // path) — do it here so the pure function has its world to match.
    snapL1Record(db, "s5", "s5", "witness", now0);
    // Seed the world: issue a 3-id cursor.
    const seed = stage0Decide({ db, sessRaw: "s5", ledgerId: "s5", incoming: ["a", "b", "c"], maxSeq: 0, explainedGone: new Set(), now: now0 });
    assert.equal(seed.decision.mode, "issue");
    // A structural disagreement (head swap): the verdict is reanchor — the
    // cursor re-issues (D1: no reject, no lane reset; middle-tamper is the
    // ledger probes' job, not the cursor's).
    const d = stage0Decide({ db, sessRaw: "s5", ledgerId: "s5", incoming: ["OTHER", "a", "b"], maxSeq: 0, explainedGone: new Set(), now: now0 + 1 });
    assert.equal(d.decision.mode, "reanchor");
    const l1 = snapL1Lookup(db, "s5");
    assert.ok(l1, "the seed l1 row exists");
    const env = snapL1WindowRead(db, "s5");
    assert.ok(env && env.window, "the reanchor persisted the new cursor");
    assert.deepEqual(env!.window!.tailIds, ["OTHER", "a", "b"], "the re-issued cursor follows the incoming");
});

// ---------------------------------------------------------------------------
// S — the stage-0 store seam (M1 seed → M2 append round trip through SQLite)
// ---------------------------------------------------------------------------

test("S1 the full M1→M2 round trip: seed (issue) → M1 probe → M2 append → M1 echo", () => {
    const dir = path.join(hermetic, "s1");
    fs.mkdirSync(dir, { recursive: true });
    const store = openPlane(path.join(dir, "index.db"));
    const sid = "s1";
    store.ingestSession(planIngest(plainSession(sid, 3)));

    // Seed: the client's first full array (3 ids).
    const seed = store.snapStage0(sid, ["m1", "m2", "m3"]);
    assert.equal(seed.decision.mode, "issue");

    // M1 tail extension: full resend + one new id (1-based pos: seed is 1..3
    // → m4 lands at pos 4).
    const m1 = store.snapStage0(sid, ["m1", "m2", "m3", "m4"]);
    assert.equal(m1.decision.mode, "extend");
    assert.deepEqual(m1.decision.newIdPos, [{ id: "m4", pos: 4 }]);

    // M2: ONLY the new id + the seqs carrier (3 live rows seq 1..3 →
    // frontier 3, the next seq is 4).
    store.ingestSession(planIngest(plainSession(sid, 4)));
    const m2 = store.snapStage0(sid, ["m5"], { seqs: [4] });
    assert.equal(m2.decision.mode, "extend", "the M2 append");
    assert.deepEqual(m2.decision.newIdPos, [{ id: "m5", pos: 5 }]);
    assert.deepEqual(m2.decision.window.tailIds, ["m1", "m2", "m3", "m4", "m5"]);

    // The next M1 full resend must ECHO the matchAppend canon.
    const echo = store.snapStage0(sid, ["m1", "m2", "m3", "m4", "m5"]);
    assert.equal(echo.decision.mode, "echo", "M1 full resend echoes the M2-persisted canon");
    assert.deepEqual(echo.decision.newIdPos, []);
});

// ---------------------------------------------------------------------------
// M3 — the R3 latch persistence seam
// ---------------------------------------------------------------------------

test("M3: the R3 latch persists across store instances — a latched session degrades forever, never 400s again", () => {
    const p = path.join(hermetic, "m3", "index.db");
    const a = openPlane(p);
    assert.equal(a.snapR3Latched("sid-m3"), false);
    a.snapR3Latch("sid-m3");
    // A FRESH instance over the same file — the process restart case: the
    // in-memory breaker is cold, the persisted latch must carry the state.
    const b = openPlane(p);
    assert.equal(b.snapR3Latched("sid-m3"), true, "the latch survives a new store instance (process restart)");
    assert.equal(b.snapR3Latched("other-sid"), false, "other sessions are unaffected");
});

// #6785 review: the operator escape hatch — the latch must be VISIBLE
// (roster) and CLEARABLE (persisted), or a mislatched session is bricked to
// the legacy path with no remedy.
test("M3.1: the latch roster lists the stuck sids and the clear PERSISTS (survives a restart)", () => {
    const p = path.join(hermetic, "m3-unlatch", "index.db");
    const a = openPlane(p);
    a.snapR3Latch("sid-u");
    a.snapR3Latch("sid-v");
    const roster = a.snapR3LatchedList();
    assert.deepEqual(roster.map((r) => r.sessRaw).sort(), ["sid-u", "sid-v"], "both latched sids visible in the roster");
    for (const r of roster) {
        assert.equal(r.ledgerId, r.sessRaw, "no conversation binding → the bound ledger id is the raw id itself");
        assert.ok(r.latchedAt > 0, "the latch carries its timestamp (the operator sees how old the stick is)");
    }
    const ledger = a.snapR3LatchClear("sid-u");
    assert.equal(ledger, "sid-u", "the clear returns the bound ledger id (the in-memory breaker key)");
    assert.equal(a.snapR3Latched("sid-u"), false, "cleared in the same instance");
    assert.equal(a.snapR3Latched("sid-v"), true, "the other latch is untouched");
    // The process-restart case: the clear must have persisted.
    const b = openPlane(p);
    assert.equal(b.snapR3Latched("sid-u"), false, "the clear survives a new store instance");
    assert.deepEqual(b.snapR3LatchedList().map((r) => r.sessRaw), ["sid-v"]);
    assert.equal(b.snapR3LatchClear("no-such-sid"), null, "no row → null (the route reports persistedRowCleared=false)");
});

// #6785 review (fix): the unlatch PLACEHOLDER trap. snapR3LatchWrite can run
// BEFORE the first stage-0 round — the placeholder row carries
// ledger_id = sessRaw and witness_probe "" (legitimate rows always carry a
// hashed probe). For a conversation-bound session the raw id ≠ the ledger
// sid, so without a self-heal the placeholder would map sessRaw → a
// DIFFERENT ledger forever and 400 every turn after the operator unlatched.
test("M3.2: the R3 latch placeholder is RETIRED (discussions/7591) — new latches land on the sessions row, and PRE-UPGRADE placeholders still self-heal", () => {
    const p = path.join(hermetic, "m3.2", "index.db");
    const a = openPlane(p);
    // Conversation binding: ledger sid "sid-cb" → raw conversation id "conv-cb".
    const db = (a as unknown as { db: DbLike }).db;
    db.exec("INSERT INTO conversations (namespace, conversation_id, session_id, claimed_at) VALUES ('default', 'conv-cb', 'sid-cb', 0)");
    // NEW CONTRACT (2026-11-23 identity-tables-consolidate; owner ruling
    // 2026-11-24 GATES the sessions-row latch carrier on egressPlane): with
    // the switch on, the latch fires on the sessions row — no l1 placeholder
    // is ever created, so the raw→wrong-ledger trap is structurally
    // impossible for new latches.
    const _prevEgress = process.env.BILI_ROLLOUT_EGRESS_PLANE;
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
    try {
        a.snapR3Latch("sid-cb");
        assert.equal(db.prepare("SELECT sess_raw FROM l1_world WHERE sess_raw = ?").get("conv-cb"), undefined, "no l1 placeholder row is created anymore");
        assert.equal(a.snapR3Latched("sid-cb"), true, "the latch is readable via the sessions row");
        // The operator unlatches (POST /__bili/snapshot/r3-unlatch {sessRaw}).
        assert.equal(a.snapR3LatchClear("conv-cb"), null, "no l1 row, no sessions row for the RAW id → nothing persisted to clear");
        assert.equal(a.snapR3LatchClear("sid-cb"), "sid-cb", "clearing by the ledger sid hits the sessions row");
    } finally {
        if (_prevEgress === undefined) delete process.env.BILI_ROLLOUT_EGRESS_PLANE; else process.env.BILI_ROLLOUT_EGRESS_PLANE = _prevEgress;
    }
    // The next turn: conv-bound bookkeeping — an empty stored set anchors
    // (no red, no rebind needed). Flag-independent (sid-cb is not egress-on).
    assert.equal(a.snapStage0("sid-cb", ["m1"]).decision.mode, "anchor");
    // LEGACY GUARD: a PRE-UPGRADE placeholder (written by the old code path,
    // ledger_id = sessRaw, witness_probe "") must STILL self-heal — old
    // databases carry these rows, and the rebind path is kept for them.
    db.exec("INSERT INTO l1_world (sess_raw, ledger_id, witness_probe, issued_at, r3_latched_at) VALUES ('conv-old', 'conv-old', '', 1, 2)");
    db.exec("INSERT INTO conversations (namespace, conversation_id, session_id, claimed_at) VALUES ('default', 'conv-old', 'sid-old', 0)");
    assert.equal(a.snapR3Latched("sid-old"), true, "the pre-upgrade placeholder is still read as latched (l1 fallback)");
    // Unlatch the legacy row — the clear returns the bound ledger id (raw).
    assert.equal(a.snapR3LatchClear("conv-old"), "conv-old");
    // BEFORE the #6785 fix this threw FoundationRejectError (red) forever.
    // The placeholder is rebindable — stage-0 succeeds and anchors the REAL
    // ledger.
    const d = a.snapStage0("sid-old", ["m1"]);
    assert.ok(d, "stage-0 completed — no R3 400 after unlatch");
    const row = db.prepare("SELECT ledger_id, witness_probe FROM l1_world WHERE sess_raw = ?").get("conv-old") as { ledger_id: string; witness_probe: string };
    assert.equal(row.ledger_id, "sid-old", "the legacy placeholder was rebound to the real ledger sid");
    assert.notEqual(row.witness_probe, "", "the rebased row carries a real witness probe");
    // And the FOLLOWING round is a clean echo (the mapping is stable now).
    assert.doesNotThrow(() => a.snapStage0("sid-old", ["m1"]));
});

// #6785 review (regression guard for the self-heal): a REAL ledger row
// (hashed witness probe) under a different sid must STILL hard-400 — the
// placeholder marker (probe "") is the ONLY rebindable shape.
test("M3.2b: a REAL ledger mapping still red 400s after unlatch (the self-heal never masks a genuine R3 conflict)", () => {
    const p = path.join(hermetic, "m3.2b", "index.db");
    const a = openPlane(p);
    const db = (a as unknown as { db: DbLike }).db;
    // Real ledger "s1" (no conversation binding → raw = ledger) issues its
    // l1 row with a hashed witness probe.
    assert.equal(a.snapStage0("s1", ["a", "b"]).decision.mode, "issue");
    // A conversation-bound session whose raw id collides with that ledger.
    db.exec("INSERT INTO conversations (namespace, conversation_id, session_id, claimed_at) VALUES ('default', 's1', 's2', 0)");
    a.snapR3Latch("s2"); // latch write is a no-op on the ledger fields (COALESCE keeps "s1")
    a.snapR3LatchClear("s1");
    assert.throws(
        () => a.snapStage0("s2", ["a", "b"]),
        (e: unknown) => e instanceof FoundationRejectError && /l1 ledger conflict/.test(String(e)),
        "genuine conflict (real probe, different ledger) still hard-rejects",
    );
});

// ── HTTP e2e (real proxy + fake upstream) ───────────────────────────────────

import http from "node:http";
import { once } from "node:events";
import { defaultConfig } from "acp-kernel";
import { startServer } from "../src/server.ts";
import type { ProxyOptions } from "../src/config.ts";

function listenT(server: http.Server): Promise<void> {
    if (server.listening) return Promise.resolve();
    return once(server, "listening").then(() => undefined);
}
function closeT(server: http.Server): Promise<void> {
    return new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
}
function sseDone(id = "resp_done"): string {
    const sse = (type: string, data: unknown): string => `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
    return [
        sse("response.output_item.done", { item: { type: "message", id: "msg_1", role: "assistant", content: [{ type: "output_text", text: "ok" }] }, output_index: 0 }),
        sse("response.completed", { response: { id, status: "completed", output: [], usage: { input_tokens: 100, output_tokens: 5, total_tokens: 105 } } }),
    ].join("");
}

type UpstreamBehavior = (n: number, body: string) => { status: number; payload: string };

async function withProxyT(
    behavior: UpstreamBehavior,
    fn: (url: string, bodies: string[]) => Promise<void>,
    opts: { env?: Record<string, string> } = {},
): Promise<void> {
    const bodies: string[] = [];
    let reqN = 0;
    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
            const body = Buffer.concat(chunks).toString("utf8");
            bodies.push(body);
            const { status, payload } = behavior(++reqN, body);
            const streaming = payload.startsWith("event: ");
            res.writeHead(status, streaming ? { "content-type": "text/event-stream", "cache-control": "no-cache" } : { "content-type": "application/json" });
            res.write(payload);
            res.end();
        });
    });
    upstream.listen(0, "127.0.0.1");
    await listenT(upstream);
    const upstreamPort = (upstream.address() as { port: number }).port;

    const savedEnv: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(opts.env ?? {})) { savedEnv[k] = process.env[k]; process.env[k] = v; }
    try {
        _setStoreForTest(new SessionStore({ enabled: false }));
        const proxyOpts: ProxyOptions = {
            port: 0,
            host: "127.0.0.1",
            upstream: "http://127.0.0.1",
            routes: { [`http://127.0.0.1:${upstreamPort}`]: { models: { "gpt-e2e": { context: 400_000 } } } },
            modelContextLimit: 400_000,
            kernelConfig: defaultConfig(400_000),
            compress: { injectTool: true, injectNudge: true },
            promptCache: { routing: "auto" },
            sessionHeader: "x-acp-session",
            log: true,
            logFile: "off",
            debug: false,
            passthrough: false,
            autoUpdate: false,
            compat: { roles: {} },
            streamErrorShape: "protocol",
            passthroughSource: null,
            autoRestartOnUpdate: false,
            updateTag: "latest",
            advisoryCheck: false,
            releaseNotesCheck: false,
            mitm: { enabled: false, domains: [] },
        };
        const proxy = await startServer(proxyOpts);
        await listenT(proxy);
        const proxyPort = (proxy.address() as { port: number }).port;
        try {
            await fn(`http://127.0.0.1:${proxyPort}/bili/http://127.0.0.1:${upstreamPort}/v1/responses`, bodies);
        } finally {
            await closeT(proxy);
        }
    } finally {
        await closeT(upstream);
        for (const [k, v] of Object.entries(savedEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
        delete process.env.BILI_STORAGE_UNIFIED;
        _setStoreForTest(new SessionStore({ enabled: false }));
    }
}

const PLUGIN_HEADERS = { "content-type": "application/json", "x-bili-plugin": "e2e-agent", "x-acp-session": "e2e-sess" } as Record<string, string>;

test("B1: an empty msgid entry is tolerated (the section-14 idless sentinel) — the turn is served and forwarded; #9212 retired the 400 identity-fault channel", async () => {
    await withProxyT(
        () => ({ status: 200, payload: sseDone() }),
        async (url, bodies) => {
            const res = await fetch(url, {
                method: "POST",
                headers: PLUGIN_HEADERS,
                body: JSON.stringify({
                    model: "gpt-e2e",
                    stream: true,
                    input: [
                        { type: "message", role: "user", content: "first" },
                        { type: "message", role: "user", content: "second" },
                        { type: "message", role: "user", content: "third" },
                    ],
                    // a short array (the tail form) whose entries are broken:
                    // an empty id is never something a real client sends —
                    // this is the collection fault the B1 channel is for
                    biliMsgIds: ["b1m1", ""],
                }),
            });
            // #9212 removed the B1 identity-fault channel (stage0 / checkR3Identity /
            // R3FaultTracker). An empty msgid entry is now the section-14 idless
            // sentinel: tolerated, the pin is skipped for that entry, the turn is
            // served and forwarded. This pins the tolerated behavior (probed: 200,
            // no snapshot header, upstream contacted) instead of the retired 400.
            assert.equal(res.status, 200, "the turn is served (the retired 400 identity-fault channel no longer fires)");
            assert.equal(res.headers.get("x-bili-snapshot"), null, "no identity-fault snapshot header");
            assert.equal(bodies.length, 1, "the upstream was contacted — the turn was forwarded, not refused");
            const body = await res.text();
            assert.ok(!body.includes("snapshot_identity_fault"), "no identity-fault error body");
        },
        { env: { BILI_ROLLOUT_PLUGIN_LANE_SERVER_HISTORY: "1" } },
    );
});

test("#7574: a well-formed short id array on an empty ledger no longer fails the turn — it is served and the response asks for the full list", async () => {
    // Before #7574 this was the B1 "count mismatch" case: a short array on a
    // session the server has no ledger for was answered with 400 (three of
    // them latched the session to the unpinned path). With the incremental
    // form on by default, this is simply an incremental client on its first
    // turn after the server lost the ledger (restored / recreated database,
    // removed session) — nothing is broken, nothing can be anchored, so the
    // turn runs without the pin and the client rebuilds the ledger next turn.
    await withProxyT(
        () => ({ status: 200, payload: sseDone() }),
        async (url, bodies) => {
            const res = await fetch(url, {
                method: "POST",
                headers: PLUGIN_HEADERS,
                body: JSON.stringify({
                    model: "gpt-e2e",
                    stream: true,
                    input: [
                        { type: "message", role: "user", content: "first" },
                        { type: "message", role: "user", content: "second" },
                    ],
                    biliMsgIds: ["tail-anchor"], // 1 well-formed id for 2 elements = the tail form
                }),
            });
            assert.equal(res.status, 200, "the turn is served");
            await res.text();
            assert.equal(bodies.length, 1, "the upstream was contacted");
            // #9444: the x-bili-msgid-mode:full header lived in the stage0 pin path
            // that #9212 deleted; the served-turn coverage above is the live contract.
        },
        { env: { BILI_ROLLOUT_PLUGIN_LANE_SERVER_HISTORY: "1" } },
    );
});

test("M3.2: the admin unlatch routes exist and are gated (501 in legacy mode, 400 on a malformed body)", async () => {
    await withProxyT(
        () => ({ status: 200, payload: sseDone() }),
        async (url) => {
            const base = url.slice(0, url.indexOf("/bili/"));
            const listRes = await fetch(`${base}/__bili/snapshot/r3-latches`);
            assert.equal(listRes.status, 501, "legacy mode → 501 (the knob, not the URL, is missing)");
            const badRes = await fetch(`${base}/__bili/snapshot/r3-unlatch`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({}) });
            assert.equal(badRes.status, 400, "a body without sessRaw is rejected before touching the store");
            const unlatchRes = await fetch(`${base}/__bili/snapshot/r3-unlatch`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessRaw: "e2e-sess" }) });
            assert.equal(unlatchRes.status, 501, "a well-formed body still 501s in legacy mode (unified store required)");
        },
        {},
    );
});

// NOTE: the #6181 B3 chain-continuation protocol (verbatim passthrough for plugin-lane
// previous_response_id rounds) was removed; such requests now flow through prepareResponses
// (strip previous_response_id + full-history replay). Covered by
// tests/responses-previous-response-id.test.ts.
