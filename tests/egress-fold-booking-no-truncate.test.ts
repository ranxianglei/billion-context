/**
 * #9235: the fold booking's kernel re-render never emergency-truncates.
 *
 * The fold-time re-render (src/plugin.ts handlePluginTool — the armed fold
 * booking) runs the kernel over foldSrc: the egress op log rebuilt by
 * egressOpLogSource + stampFlowNumbers. Before #9235 that render carried no
 * egressPlaneOn, so the emergency-truncate node could clip mid-history bytes
 * there (the #9235 cache-breaker class) and book a latch the record layer's
 * #8921 U-gate then had to exempt. The fix declares the plane SESSION-derived
 * (the branch only runs for egressAuthority sessions — the stamp is set once
 * at first record and never re-evaluated).
 *
 * This pin drives the REAL foldSrc chain (recorded rows → egressOpLogSource →
 * stampFlowNumbers) through processTurn at 96% usage:
 *  1. armed (egressPlaneOn: true) — the #9029/#8797 tripwires pass by
 *     construction (every row carries ledgerSeq + an r<rid> id); nothing
 *     clips, no latch is created;
 *  2. the ungated contrast (no flag) — the same input DOES clip, proving the
 *     gate is what protects the fold re-render and that the fixture is
 *     actually clip-able (the big row sits mid-history, outside the
 *     protectRecentMessages tail).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createCore, createInitialState, defaultConfig, type CoreMessage } from "acp-kernel";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { recordEgressTurn, type EgressOpLogStore, type EgressSourceMsg } from "../src/storage/egress-record.ts";
import { planEgressTurn } from "../src/server/egress-turn-planner.ts";;
import { egressOpLogSource } from "../src/plugin.ts";
import type { Session } from "../src/session.ts";

process.env.BILI_PERSIST_ZSTD = "0";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-egress-9235-fold-"));
process.env.BILI_CONFIG_FILE = path.join(dir, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_TEST_FORCE_FULL_DDL = "1";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";

setRegistryForTest({});
const stores: SessionStore[] = [];
function openStore(): EgressOpLogStore {
    const s = new SessionStore({ dir: path.join(dir, "sessions"), enabled: true, debounceMs: 15 });
    stores.push(s);
    _setStoreForTest(s);
    const st = s.egressOpLogStore();
    assert.ok(st, "unified egress op-log store present");
    return st;
}

const M = (id: string, text: string, role: "user" | "assistant" = "user") =>
    ({ id, role, contentType: "text", text }) as EgressSourceMsg;
/** rid-only ruling (2026-12-18): a recorded row carries its rid as a leading
 *  acp tag — same shape as tests/egress-truncation-u-8921.test.ts. */
const TAG = (rid: number, tokens = 177) =>
    `\x3cacp tokens="${tokens}" type="text"\x3em${String(rid).padStart(5, "0")}\x3c/acp\x3e\n`;
const MARKER = "[truncated for context space]";
const LONG = "The quick brown fox jumps over the lazy dog. ".repeat(150);

test.after(() => {
    for (const s of stores) s.closeQuietly?.();
    fs.rmSync(dir, { recursive: true, force: true });
});

test("#9235: the fold booking's armed re-render passes the tripwires and never clips (ungated contrast clips)", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-fold-9235";
    // Record a realistic conversation: the big row sits mid-history (outside
    // the protectRecentMessages tail), as the #8921 incident's oversized row did.
    recordEgressTurn(planEgressTurn({
        store: st,
        sessionId: sid,
        prev: st.egressStateView(sid),
        baseSeq: st.egressStateMaxSeq(sid),
        conversation: [
            M("a1", TAG(1) + "warm up"),
            M("a2", TAG(2) + "ok", "assistant"),
            M("a3", TAG(3) + LONG),
            M("a4", TAG(4) + "tail one"),
            M("a5", TAG(5) + "ok", "assistant"),
            M("a6", TAG(6) + "tail two"),
        ],
        systemText: "SYS",
        nowMs: 1_000,
        armed: false,
    }));
    // The kernel render that populates session.state.messageRefs — the main
    // lane shape: stamped rows (r<rid> id + ledgerSeq), plane declared.
    const core = createCore();
    const stamped = [
        { id: "r1", role: "user", contentType: "text", text: TAG(1) + "warm up", ledgerSeq: 1 },
        { id: "r2", role: "assistant", contentType: "text", text: TAG(2) + "ok", ledgerSeq: 2 },
        { id: "r3", role: "user", contentType: "text", text: TAG(3) + LONG, ledgerSeq: 3 },
        { id: "r4", role: "user", contentType: "text", text: TAG(4) + "tail one", ledgerSeq: 4 },
        { id: "r5", role: "assistant", contentType: "text", text: TAG(5) + "ok", ledgerSeq: 5 },
        { id: "r6", role: "user", contentType: "text", text: TAG(6) + "tail two", ledgerSeq: 6 },
    ] as CoreMessage[];
    const seed = core.processTurn({
        messages: stamped,
        state: createInitialState(),
        config: { ...defaultConfig(100_000), egressPlaneOn: true },
        tokenCount: 1_000,
        renderTags: "none",
    });
    const session = { id: sid, metadata: { egressAuthority: true }, state: seed.state } as unknown as Session;

    // The REAL foldSrc: recorded rows rebuilt from the store + stamped.
    const foldSrc = egressOpLogSource(session);
    assert.ok(foldSrc, "the op log rebuilds");
    assert.equal(foldSrc.length, 6, "every recorded row survives the filter");
    for (const m of foldSrc) {
        assert.ok(m.id?.startsWith("r"), `stampFlowNumbers re-keys rows to r<rid> (got ${m.id})`);
        assert.ok(typeof m.ledgerSeq === "number", "every row carries its ledgerSeq stamp");
    }

    // 1. ARMED (the fix's shape): the tripwires pass by construction and the
    //    node is gated — nothing clips, no latch is created.
    const armed = core.processTurn({
        messages: foldSrc,
        state: session.state,
        config: { ...defaultConfig(100_000), egressPlaneOn: true },
        tokenCount: 96_000,
        renderTags: "none",
    });
    const armedBig = armed.messages.find((m) => m.id === "r3");
    assert.ok(armedBig, "the big row is in the render");
    assert.ok(armedBig.text!.includes(LONG), "the armed fold re-render never clips");
    assert.ok(!armedBig.text!.includes(MARKER), "no truncation marker on the plane");
    assert.ok(!armed.state.emergencyTruncateLatch?.length, "no latch is ever created on the plane");

    // 2. UNGATED contrast: same input, no plane declaration → the node runs
    //    and clips the mid-history row.
    const ungated = core.processTurn({
        messages: foldSrc,
        state: session.state,
        config: defaultConfig(100_000),
        tokenCount: 96_000,
        renderTags: "none",
    });
    const ungatedBig = ungated.messages.find((m) => m.id === "r3");
    assert.ok(
        ungatedBig!.text!.includes(MARKER),
        "the ungated contrast clips — the gate is what protects the fold re-render",
    );
});
