// #8949 (test-side stopgap for the class-A chain; the durable retirement is tracked in the issue): when the egress plane gate is ON, every
// SessionStore must hand out a USABLE egress op-log store.
//
// Why: production always runs the egress plane with unified storage available
// (the plugin lane's shadow replica), so getStore().egressOpLogStore() is
// non-null there. The test corpus instead builds `new SessionStore({ enabled:
// false })` in hundreds of suites → egressOpLogStore() returns null →
// stampEgressRids/ingressEgressRows no-op → the codecs' `acp_flow` flow
// placeholders reach the ARMED kernel → the refs.ts tripwire throws
// "rid-channel identity violation" → the whole turn degrades to passthrough
// (messageRefs empty, compress refuses every range, nudge not injected,
// lastInputTokens 0). ~600 CI tests were red from this one chain.
//
// What this preload does: for every SessionStore whose real op-log store is
// unavailable, hand out a per-instance ephemeral SQLite-backed UnifiedStore —
// the same shape production's liveShadow().egressOpLogSync() returns — instead
// of null. Two guards keep it inert where it does not belong:
//   - the gate check is DYNAMIC (per call): suites pinning
//     BILI_ROLLOUT_EGRESS_PLANE=0 never see a store;
//   - a real store (enabled + replicas available) is never replaced.
//
// Product code is NOT touched: egressPlaneGateOn() semantics stay exactly as
// they are. This only removes the "gate on but store missing" state that
// production never produces and the test corpus produces everywhere.
//
// The store is a REAL temp file, not ":memory:", because UnifiedStore.open
// writes `${path}.lock` beside the db — ":memory:" would drop that lock file
// into the cwd of every test worker (repo root in CI). The exit hook removes
// the temp dirs.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { SessionStore } from "../src/persist.ts";
import { UnifiedStore } from "../src/storage/store.ts";
import { egressPlaneGateOn } from "../src/knobs.ts";

const tempDirs = [];
process.on("exit", () => {
    for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

const origEgressOpLogStore = SessionStore.prototype.egressOpLogStore;
SessionStore.prototype.egressOpLogStore = function () {
    const st = origEgressOpLogStore.call(this);
    if (st !== null && st !== undefined) return st;
    if (!egressPlaneGateOn()) return st;
    let mem = this.__egressTempStore;
    if (mem === undefined) {
        const dir = mkdtempSync(path.join(tmpdir(), "bili-egress-store-"));
        tempDirs.push(dir);
        mem = UnifiedStore.open(path.join(dir, "index.db"), undefined, { legacyTables: false });
        this.__egressTempStore = mem;
    }
    return mem;
};