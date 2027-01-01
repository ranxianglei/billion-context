/**
 * #9605 — the D-lane snapshot render stands down when the egress plane is
 * authoritative, preserving a clean incremental cut point.
 *
 * The egress swap already yields a clean incremental boundary (egTailFrom) from
 * the op-log/ledger — the single content authority for egress-on sessions
 * (7439 ruling 5, as the pluginMode note in snapshot-render.ts), whose unified
 * transcript projection is frozen (#7474). A D-lane
 * render over that frozen projection would be a SECOND content authority, and
 * its synthetic anchor (snapshotRenderTailStart) forces the egress kernel pass
 * into a full rewrite (egressIncrementalPassEligible requires the marker to be
 * undefined). Standing down keeps the clean cut point intact so the delta
 * protocol handles the turn instead of rewriting the whole history.
 *
 * Gate discipline (#3617): the positive case (stand-down) has its negative twin
 * (render proceeds when the egress plane is off) below.
 */

process.env.NODE_ENV = "test";
process.env.BILI_PERSIST_ZSTD = "0";
process.env.BILI_STORAGE_UNIFIED = "shadow";

import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// Point the config resolver at a non-existent temp file so no real user
// config can leak into these cases. Force the D lane on for this process.
process.env.BILI_CONFIG_FILE = path.join(mkdtempSync(path.join(tmpdir(), "bili-snap-egress-")), "no-config.json");
process.env.BILI_ROLLOUT_SNAPSHOT_RENDER = "100";

import type { BiliMessage } from "acp-kernel/wire";
import type { CompressionCore, CompressionState, Config } from "acp-kernel";
import { maybeSnapshotView } from "../src/server/snapshot-render.ts";
import { egressKernelPass } from "../src/server/egress-lane-io.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import type { Session } from "../src/session.ts";

function msg(id: string, text: string, role: BiliMessage["role"] = "user"): BiliMessage {
    return { id, role, contentType: "text", text } as BiliMessage;
}

type BlockLike = { blockId: string; active: boolean; effectiveMessageIds: string[] };

let nextSessionId = 0;

/** Install a fabricated unified-store tail view and render `client` through it,
 *  optionally with the egress plane authoritative and a stale marker seeded. */
function render(
    blocks: BlockLike[],
    client: BiliMessage[],
    rows: BiliMessage[],
    egressPlaneActive: boolean,
    staleTailStart?: number,
    staleDegradeReason?: string,
): { session: Session; view: BiliMessage[] } {
    const rawRows = rows.map((m, i) => ({ seq: i + 1, msgId: m.id, content: JSON.stringify(m) }));
    const inWindow = (seq: number, intervals: readonly [number, number][]) => intervals.some(([a, b]) => seq >= a && seq <= b);
    const fake = {
        unifiedTailSeqs: () => rawRows.map((r) => r.seq),
        unifiedTailViewRows: () => rawRows,
        unifiedMessageIdRows: () => rawRows.map(({ seq, msgId }) => ({ seq, msgId })),
        unifiedUncoveredRows: (_id: string, intervals: readonly [number, number][]) => rawRows.filter((r) => !inWindow(r.seq, intervals)),
    };
    _setStoreForTest(fake as unknown as SessionStore);
    nextSessionId++;
    const metadata: Record<string, unknown> = {};
    if (staleTailStart !== undefined) metadata["snapshotRenderTailStart"] = staleTailStart;
    if (staleDegradeReason !== undefined) metadata["snapshotRenderDegradeReason"] = staleDegradeReason;
    const session = {
        id: `sess-snap-egress-${nextSessionId}`,
        state: { blocks },
        metadata,
    } as unknown as Session;
    const view = maybeSnapshotView(session, client, { sessionId: session.id, egressPlaneActive });
    return { session, view };
}

// #4052's positive-case fixture: a successful render with a covered row and a
// fresh tail message. Under a live rollout + active block this MUST set the
// marker — unless the egress plane stands the render down.
const rows = [msg("r1", ""), msg("r2", "D"), msg("r3", "")];
const client = [msg("r1", ""), msg("r2", "D"), msg("f-new", "D")];
const blocks = [{ blockId: "b1", active: true, effectiveMessageIds: ["r2"] }];

test("#9605: egress plane authoritative — D-lane render stands down, clean cut point preserved", () => {
    const { session, view } = render(blocks, client, rows, true);
    // Stand-down returns the client view untouched (same reference) — no
    // rendered prefix, no synthetic anchor.
    assert.equal(view, client, "stand-down must return the client view untouched (same reference)");
    // The marker is the very thing that forces the egress kernel pass into a
    // full rewrite; standing down must leave it unset so the incremental gate's
    // clean-boundary conjunct stays true.
    assert.equal(session.metadata["snapshotRenderTailStart"], undefined, "stand-down must NOT set snapshotRenderTailStart");
    // No render was observed (the counter stays untouched) and it is not a degrade.
    assert.equal(session.metadata["snapshotRenderTurns"], undefined, "stand-down must not count a render");
    assert.equal(session.metadata["snapshotRenderDegradeReason"], undefined, "stand-down is not a degrade");
});

test("#9605: stale markers from a prior non-egress turn are cleared on stand-down", () => {
    // If a previous turn (before the egress plane was armed) left markers,
    // stand-down must clear them — a lingering snapshotRenderTailStart would
    // force the egress kernel pass into a full rewrite even though this turn
    // rendered nothing, and a lingering degrade reason would misreport a
    // deliberate bypass as a render failure. Seed BOTH so the clears are pinned
    // in the "was set → now cleared" direction, not just "absent" (which would
    // also pass if the deletes were removed).
    const { session, view } = render(blocks, client, rows, true, 99, "stale-degrade");
    assert.equal(view, client, "stand-down must return the client view untouched");
    assert.equal(session.metadata["snapshotRenderTailStart"], undefined, "stale marker must be cleared on stand-down");
    assert.equal(session.metadata["snapshotRenderDegradeReason"], undefined, "stale degrade reason must be cleared on stand-down");
});

test("#9605 gate: egress plane off — the same fixture renders and sets the marker (twin intact)", () => {
    const { session, view } = render(blocks, client, rows, false);
    // Negative twin: with the plane off the render proceeds exactly as before.
    const turns = session.metadata["snapshotRenderTurns"];
    assert.ok(typeof turns === "number" && turns >= 1, `expected engine render, got degrade=${String(session.metadata["snapshotRenderDegradeReason"])}`);
    assert.notEqual(view, client, "render must produce a fresh view");
    assert.equal(typeof session.metadata["snapshotRenderTailStart"], "number", "render must set the marker");
    assert.deepEqual(view.map((m) => m.id), ["r1", "acp_summary_b1", "f-new"]);
});

// ── #9605 closure: the stand-down's WHOLE POINT is that the egress kernel pass
// keeps taking the INCREMENTAL entry with the clean tail slice. Pin that
// directly at the kernel-pass boundary (egressKernelPass): marker undefined
// (stand-down cleared it) + armed swap ⇒ processTurnIncremental sliced at
// egTailFrom; a SET marker (the pre-#9605 D-lane render) ⇒ full pass. This
// complements the gate-conjunct pins in egress-authority-ladder.test.ts with
// end-to-end evidence of the acceptance claim, not just the gate boolean.
type KernelCall = { entry: "incremental" | "full"; ids: string[] };

/** A CompressionCore stub that records WHICH kernel entry ran and the message
 *  ids it was fed — the two facts that pin the #9605 acceptance claim. */
function recordingCore(calls: KernelCall[]): CompressionCore {
    return {
        processTurnIncremental: (a: { messages: BiliMessage[] }) => { calls.push({ entry: "incremental", ids: a.messages.map((m) => m.id) }); return { messages: a.messages }; },
        processTurn: (a: { messages: BiliMessage[] }) => { calls.push({ entry: "full", ids: a.messages.map((m) => m.id) }); return { messages: a.messages }; },
    } as unknown as CompressionCore;
}

test("#9605 closure: marker undefined + armed swap ⇒ incremental pass slices renderMsgs at egTailFrom", () => {
    const calls: KernelCall[] = [];
    const renderMsgs = [msg("r1", ""), msg("r2", "D"), msg("r3", ""), msg("f-new", "D")];
    const { egIncremental } = egressKernelPass({
        core: recordingCore(calls),
        renderMsgs,
        egTailFrom: 2,
        egressArmed: true,
        egressSwapApplied: true,
        snapshotRenderTailStart: undefined, // stand-down cleared the marker
        state: {} as unknown as CompressionState,
        config: {} as unknown as Config,
        tokenCount: 100,
    });
    assert.equal(egIncremental, true, "stand-down keeps the incremental gate true");
    assert.equal(calls.length, 1, "exactly one kernel entry must run");
    assert.equal(calls[0].entry, "incremental", "the INCREMENTAL kernel entry must run, not the full pass");
    assert.deepEqual(calls[0].ids, ["r3", "f-new"], "incremental pass must feed only renderMsgs.slice(egTailFrom=2)");
});

test("#9605 closure twin: a SET marker (pre-fix D-lane render) forces the full pass", () => {
    const calls: KernelCall[] = [];
    const renderMsgs = [msg("r1", ""), msg("r2", "D"), msg("r3", ""), msg("f-new", "D")];
    const { egIncremental } = egressKernelPass({
        core: recordingCore(calls),
        renderMsgs,
        egTailFrom: 2,
        egressArmed: true,
        egressSwapApplied: true,
        snapshotRenderTailStart: 1, // marker SET — the old D-lane render rewrote the view
        state: {} as unknown as CompressionState,
        config: {} as unknown as Config,
        tokenCount: 100,
    });
    assert.equal(egIncremental, false, "a set marker disqualifies the incremental pass");
    assert.equal(calls.length, 1, "exactly one kernel entry must run");
    assert.equal(calls[0].entry, "full", "the FULL kernel entry must run");
    assert.deepEqual(calls[0].ids, ["r1", "r2", "r3", "f-new"], "the full pass sees the whole view");
});
