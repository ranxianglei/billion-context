/**
 * #9413 — integration: the proxy-state snapshot survives the eg restart,
 * and a zero-output round never earns "ignored nudge" credit.
 *
 * The incident: 8 process generations of one dsh session, every cold load
 * reading "baseline 0 tok" while the live usage anchor sat at 454K — the eg
 * sessions row is frozen identity-only (KDD #25), so stats_json /
 * metadata_json never carried runtime state. The bili:state snapshot row
 * (session_ext) now carries the usage anchor + the self-heal record across
 * generations; this file pins the wiring end to end.
 *
 * Coverage:
 *   A. eg cold load restores anchor + selfHeal (since preserved for the
 *      #3004 cap) and the cold-load log prints the RESTORED baseline;
 *   B. a non-eg session never restores (the snapshot is eg-plane plumbing);
 *   C. a live anchor in the loaded record wins — restore never overwrites;
 *   D. a corrupt snapshot row degrades to "no restore" with a warn, never a
 *      failed load;
 *   E. self-heal: the 5-round idle baseline still arms; a zero-output stamp
 *      holds the streak (no credit, one consumed per stamp); the zombie
 *      (lane-liveness) credit is untouched by stamps;
 *   F. settleUsageReport emits the snapshot through the sink; a session with
 *      nothing to snapshot emits nothing (no empty-row warn spam).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { CompressionBlock } from "acp-kernel";
import { settleUsageReport } from "../src/cache-ledger.ts";
import type { Session } from "../src/session.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { UnifiedStore } from "../src/storage/store.ts";
import { PROXY_STATE_KEY, type ProxyStateValue } from "../src/storage/proxy-state.ts";
import { emitProxyState, setProxyStateSink } from "../src/proxy-state.ts";
import {
    SELF_HEAL_WINDOW,
    clearZeroOutputTurn,
    evaluateSelfHealRound,
    noteZeroOutputTurn,
    selfHealOf,
} from "../src/session-self-heal.ts";
import { setLogCapture } from "../src/logger.ts";

process.env.NODE_ENV = "test";
process.env.BILI_PERSIST_ZSTD = "0";
process.env.BILI_STORAGE_UNIFIED = "full";
const testRoot = mkdtempSync(join(tmpdir(), "bili-9413-"));
test.after(() => {
    try { rmSync(testRoot, { recursive: true, force: true }); } catch { /* leaked temp dir is harmless */ }
});

const T0 = Date.parse("2026-12-25T19:00:00Z");

function openEgStore(dir: string): UnifiedStore {
    const saved = process.env.BILI_ROLLOUT_EGRESS_PLANE;
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
    let store: UnifiedStore;
    try {
        store = UnifiedStore.open(join(dir, "index.db"));
    } finally {
        if (saved === undefined) delete process.env.BILI_ROLLOUT_EGRESS_PLANE; else process.env.BILI_ROLLOUT_EGRESS_PLANE = saved;
    }
    return store;
}

function identityInput(sid: string, over: Partial<Parameters<UnifiedStore["ensureEgressIdentity"]>[0]> = {}) {
    return {
        sessionId: sid,
        parentSessionId: null,
        protocol: "openai",
        label: "host-" + sid,
        title: "first title",
        hostTitle: null,
        namespace: "dsh",
        origin: "http://127.0.0.1:8199",
        createdAt: 1000,
        updatedAt: 2000,
        metaJson: JSON.stringify({ protocol: "openai" }),
        metadataJson: JSON.stringify({ egressAuthority: true }),
        ...over,
    };
}

async function driveLoad(
    sid: string,
    opts: {
        metadataJson?: string;
        proxyState?: ProxyStateValue | null;
        rawRow?: string;
    } = {},
): Promise<Session | null> {
    const dir = mkdtempSync(join(testRoot, "d-"));
    const sdir = join(dir, "sessions");
    const savedPlane = process.env.BILI_ROLLOUT_EGRESS_PLANE;
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
    const store = openEgStore(sdir);
    try {
        store.ensureEgressIdentity(identityInput(sid, opts.metadataJson !== undefined ? { metadataJson: opts.metadataJson } : {}));
        if (opts.proxyState !== undefined && opts.proxyState !== null) store.writeProxyState(sid, opts.proxyState);
        if (opts.rawRow !== undefined) {
            (store as unknown as { db: { prepare(sql: string): { run(...args: unknown[]): unknown } } }).db
                .prepare("INSERT INTO session_ext (session_id, key, value_json, updated_at) VALUES (?, ?, ?, ?)")
                .run(sid, PROXY_STATE_KEY, opts.rawRow, Date.now());
        }
        const sess = new SessionStore({ dir: sdir, enabled: true, debounceMs: 15 });
        _setStoreForTest(sess);
        try {
            return await sess.loadAsync(sid);
        } finally {
            sess.cancelAll();
        }
    } finally {
        if (savedPlane === undefined) delete process.env.BILI_ROLLOUT_EGRESS_PLANE; else process.env.BILI_ROLLOUT_EGRESS_PLANE = savedPlane;
    }
}

// ---------------------------------------------------------------------------
// A/B/C/D: the snapshot rides the cold load
// ---------------------------------------------------------------------------

test("A: an eg session cold-loads with the snapshot anchor + selfHeal restored, and the cold-load log shows the restored baseline", async () => {
    const logs: string[] = [];
    setLogCapture((level, msg) => logs.push(level + ":" + msg));
    try {
        const s = await driveLoad("i9413-a", {
            proxyState: {
                anchor: { tok: 454278, src: "usage" },
                selfHeal: { detected: "nudge-idle", action: "suppress-nudge", since: T0 },
            },
        });
        assert.ok(s, "the identity row loads");
        assert.equal(s.stats.lastInputTokens, 454278);
        assert.equal(s.stats.lastInputTokensSource, "usage");
        // the original since survives — the #3004 wall-clock cap measures
        // across generations, not per generation
        assert.deepEqual(selfHealOf(s), { detected: "nudge-idle", action: "suppress-nudge", since: T0 });
        assert.ok(logs.some((l) => l.includes("restored proxy state for i9413-a")), "the restore is logged");
        assert.ok(
            logs.some((l) => l.includes("baseline 454278 tok")),
            "the cold-load log prints the RESTORED baseline (the reorder: restore before logColdLoad)",
        );
    } finally {
        setLogCapture(null);
    }
});

test("B: a non-eg session never restores — the snapshot row is eg-plane plumbing", async () => {
    const s = await driveLoad("i9413-b", {
        metadataJson: JSON.stringify({}),
        proxyState: { anchor: { tok: 454278, src: "usage" } },
    });
    assert.ok(s);
    assert.equal(s.stats.lastInputTokens, 0, "no restore without egressAuthority");
    assert.equal(s.stats.lastInputTokensSource, undefined);
});

test("C: a live anchor in the loaded record wins — restore fills gaps, never overwrites", async () => {
    // The envelope path can hand buildSession a record that already carries an
    // anchor (stats_json with real values); the snapshot must stay subordinate.
    const dir = mkdtempSync(join(testRoot, "d-c-"));
    const sdir = join(dir, "sessions");
    const savedPlane = process.env.BILI_ROLLOUT_EGRESS_PLANE;
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
    const store = openEgStore(sdir);
    try {
        store.ensureEgressIdentity(identityInput("i9413-c"));
        type Db = { prepare(sql: string): { run(...args: unknown[]): unknown } };
        (store as unknown as { db: Db }).db
            .prepare("UPDATE sessions SET stats_json = ? WHERE session_id = ?")
            .run(JSON.stringify({ lastInputTokens: 99999, lastInputTokensSource: "usage" }), "i9413-c");
        store.writeProxyState("i9413-c", { anchor: { tok: 1, src: "estimate" } });
        const sess = new SessionStore({ dir: sdir, enabled: true, debounceMs: 15 });
        _setStoreForTest(sess);
        try {
            const s = await sess.loadAsync("i9413-c");
            assert.ok(s);
            assert.equal(s.stats.lastInputTokens, 99999, "the live anchor wins");
            assert.equal(s.stats.lastInputTokensSource, "usage");
        } finally {
            sess.cancelAll();
        }
    } finally {
        if (savedPlane === undefined) delete process.env.BILI_ROLLOUT_EGRESS_PLANE; else process.env.BILI_ROLLOUT_EGRESS_PLANE = savedPlane;
    }
});

test("D: a corrupt snapshot row degrades to no-restore with a warn — the load itself never fails", async () => {
    const logs: string[] = [];
    setLogCapture((level, msg) => logs.push(level + ":" + msg));
    try {
        const s = await driveLoad("i9413-d", { rawRow: "not json {" });
        assert.ok(s, "the session still loads");
        assert.equal(s.stats.lastInputTokens, 0);
        assert.equal(s.stats.lastInputTokensSource, undefined);
        assert.ok(
            logs.some((l) => l.includes("proxy-state row for i9413-d unreadable")),
            "the degradation is loud (rule 0: no silent fallback)",
        );
    } finally {
        setLogCapture(null);
    }
});

// ---------------------------------------------------------------------------
// E: the zero-output stamp — "ignored" credit requires a chance to act
// ---------------------------------------------------------------------------

function mkSession(id = "sh"): Session {
    return { id, metadata: {}, state: { nextBlockId: 1 }, lastCompress: undefined } as unknown as Session;
}

const NUDGED = { pluginHeaderPresent: true, biliToolsDeclared: true, nudgeActive: true, biliToolUses: 0, degradeAvailable: true };
const logSink = (): void => {};

test("E1: baseline (#4578/#2155) — 5 ignored nudged rounds arm suppress-nudge", () => {
    const s = mkSession("e1");
    for (let i = 0; i < SELF_HEAL_WINDOW; i++) evaluateSelfHealRound(s, NUDGED, logSink);
    const heal = selfHealOf(s);
    assert.ok(heal, "armed after the window");
    assert.equal(heal.action, "suppress-nudge");
    assert.equal(heal.detected, "nudge-idle");
});

test("E2: a zero-output previous round never earns idle credit — the streak holds, never arms", () => {
    const s = mkSession("e2");
    // the #9413 incident shape: every round ends degenerate (the output
    // budget burned on thinking, zero tool calls — the model never got the
    // chance to act on the injected nudge)
    for (let i = 0; i < SELF_HEAL_WINDOW * 3; i++) {
        noteZeroOutputTurn(s);
        evaluateSelfHealRound(s, NUDGED, logSink);
    }
    assert.equal(selfHealOf(s), undefined, "15 zero-output rounds earn nothing — no arm, no suppression");
});

test("E3: mixed rounds — one consumed stamp costs exactly one credit", () => {
    const s = mkSession("e3");
    noteZeroOutputTurn(s);
    evaluateSelfHealRound(s, NUDGED, logSink); // round 1: stamped — no credit
    for (let i = 0; i < SELF_HEAL_WINDOW - 1; i++) evaluateSelfHealRound(s, NUDGED, logSink); // rounds 2-5: credits 1..4
    assert.equal(selfHealOf(s), undefined, "4 credits after the stamped round — not yet armed");
    evaluateSelfHealRound(s, NUDGED, logSink); // round 6: the 5th credit arms
    assert.ok(selfHealOf(s), "armed exactly at the window when clean rounds outnumber stamps by the window");
});

test("E4: a healthy final turn clears the mark — the retry-success path (recovered rounds earn credit again)", () => {
    const s = mkSession("e4");
    noteZeroOutputTurn(s);
    clearZeroOutputTurn(s); // the retry recovered: the terminal turn had output after all
    for (let i = 0; i < SELF_HEAL_WINDOW; i++) evaluateSelfHealRound(s, NUDGED, logSink);
    assert.ok(selfHealOf(s), "cleared mark = ordinary rounds — the window arms as before");
});

test("E5: the zombie (lane-liveness) credit is untouched by zero-output stamps", () => {
    const s = mkSession("e5");
    s.metadata["pluginAgent"] = "dsh"; // plugin-bound: the zombie path is live
    const zombieInputs = { pluginHeaderPresent: false, biliToolsDeclared: false, nudgeActive: true, biliToolUses: 0, degradeAvailable: true };
    for (let i = 0; i < SELF_HEAL_WINDOW; i++) {
        noteZeroOutputTurn(s); // dead lane surviving on zero-output rounds
        evaluateSelfHealRound(s, zombieInputs, logSink);
    }
    const heal = selfHealOf(s);
    assert.ok(heal, "the zombie streak is marker-based — output quality cannot inform it");
    assert.equal(heal.detected, "plugin-lane-gone");
    assert.equal(heal.action, "degrade-to-proxy");
});

test("E6: a stamp survives a nudge-gated round and is consumed by the next nudge-active round (residual semantics)", () => {
    const s = mkSession("e6");
    noteZeroOutputTurn(s); // the stamp of an earlier zero-output terminal
    // Gated rounds: the stamp must survive (consumption lives in the
    // nudge-active branch) and no credit can accrue while the gate is off.
    const gated = { ...NUDGED, nudgeActive: false };
    for (let i = 0; i < 3; i++) evaluateSelfHealRound(s, gated, logSink);
    // First nudge-active round: consumes the residual stamp — no credit.
    evaluateSelfHealRound(s, NUDGED, logSink);
    assert.ok(selfHealOf(s) === undefined, "residual stamp consumed — no credit this round");
    // 4 clean nudge rounds: credits 1..4, below the window. Had the gated
    // rounds (wrongly) consumed the stamp, this would be credit 5 and the
    // arm would land one round early — that is exactly what this pins.
    for (let i = 0; i < 4; i++) evaluateSelfHealRound(s, NUDGED, logSink);
    assert.ok(selfHealOf(s) === undefined, "4 clean credits < window — the residual delayed the arm by exactly one round");
    // The 5th credit arms.
    evaluateSelfHealRound(s, NUDGED, logSink);
    assert.ok(selfHealOf(s), "the 5th credit arms");
});

// ---------------------------------------------------------------------------
// F: the settlement beat emits the snapshot
// ---------------------------------------------------------------------------

let seq = 0;
function makeSettleSession(): Session {
    seq += 1;
    const s = {
        id: "i9413-f-" + seq,
        metadata: { egressAuthority: true },
        stats: {},
        state: { blocks: [], messageRefs: { byRaw: {}, byRef: {} }, tokenSnapshot: {} },
    } as unknown as Session;
    const st = s.state as { messageRefs: { byRaw: Record<string, string>; byRef: Record<string, string> }; tokenSnapshot: Record<string, number>; blocks: CompressionBlock[] };
    for (let i = 1; i <= 20; i++) {
        const ref = "m" + String(i).padStart(5, "0");
        st.messageRefs.byRef[ref] = "raw" + i;
        st.messageRefs.byRaw["raw" + i] = ref;
        st.tokenSnapshot[ref] = 500;
    }
    return s;
}

test("F1: settleUsageReport emits the anchor through the sink; empty snapshot signals a delete; non-eg is silent", () => {
    const captured: Array<[string, ProxyStateValue | null]> = [];
    setProxyStateSink((sessionId, value) => captured.push([sessionId, value]));
    try {
        const s = makeSettleSession();
        settleUsageReport(s, { total: 10000, reportedCached: 9000, output: 7, protocol: "openai" });
        assert.deepEqual(captured, [[s.id, { anchor: { tok: 10000, src: "usage" } }]]);
        // a second settle overwrites with the fresh anchor (one row, never a stream)
        captured.length = 0;
        settleUsageReport(s, { total: 12000, reportedCached: 9000, protocol: "openai" });
        assert.deepEqual(captured, [[s.id, { anchor: { tok: 12000, src: "usage" } }]]);
        // a zero-total placeholder carries no information; the session has
        // nothing to snapshot, so the seam signals the row DELETE (the
        // derived row must not outlive the state it mirrors — a cleared
        // self-heal record must never be restored), never an empty-value write
        captured.length = 0;
        const fresh = makeSettleSession();
        settleUsageReport(fresh, { total: 0, reportedCached: null, protocol: "openai" });
        assert.deepEqual(captured, [[fresh.id, null]], "empty snapshot = delete signal at the seam");
        // direct emit of an empty session signals a delete too
        captured.length = 0;
        const fresh2 = makeSettleSession();
        emitProxyState(fresh2);
        assert.deepEqual(captured, [[fresh2.id, null]]);
        // a non-eg session never touches the row: its stats/metadata ride the
        // sessions row itself, so the seam stays completely silent
        captured.length = 0;
        const nonEg = makeSettleSession();
        delete (nonEg.metadata as Record<string, unknown>)["egressAuthority"];
        settleUsageReport(nonEg, { total: 10000, reportedCached: 9000, protocol: "openai" });
        emitProxyState(nonEg);
        assert.deepEqual(captured, [], "non-eg session: no snapshot traffic at all");
    } finally {
        setProxyStateSink(null);
    }
});

test("F2: a selfHeal transition rides the NEXT settlement's snapshot (arm + emit)", () => {
    const captured: Array<[string, ProxyStateValue | null]> = [];
    setProxyStateSink((sessionId, value) => captured.push([sessionId, value]));
    try {
        const s = makeSettleSession();
        for (let i = 0; i < SELF_HEAL_WINDOW; i++) {
            evaluateSelfHealRound(s, NUDGED, logSink);
            settleUsageReport(s, { total: 10000 + i, reportedCached: 9000, protocol: "openai" });
        }
        const last = captured[captured.length - 1];
        assert.ok(last, "the armed round settled");
        const value = last[1];
        assert.ok(value, "the armed round emitted a snapshot value, not a delete");
        assert.equal(value.selfHeal?.action, "suppress-nudge");
        assert.equal(value.selfHeal?.detected, "nudge-idle");
        assert.ok(typeof value.selfHeal?.since === "number");
        assert.deepEqual(value.anchor?.src, "usage");
    } finally {
        setProxyStateSink(null);
    }
});
