/**
 * #8921 (SOURCE-based): the kernel's OWN emergency truncation is sanctioned
 * server-side rendering, not client drift — the armed U-gate (and the
 * chain-anchor guard) must exempt it, or the session 500-loops forever.
 *
 * The incident (issue #8921, dsh-IC-IC-S0-CB): turn 1 records a large tool
 * result (7916 chars) as ledger row rid 11; turn 2 the context crosses the
 * truncation threshold and kernel truncateLargeToolOutputs clips the row to
 * prefix + marker + suffix (4064 chars, marker "[truncated for context
 * space]"). The record path diffs the kernel OUTPUT against the frozen ledger
 * → a text-only U on rid 11 → the armed U-gate (ruling 2026-12-18: accepted
 * bytes are frozen; the only U is the system row) cannot tell server-side
 * truncation from client tampering → EgressInvariantFaultError 500. The
 * kernel's emergencyTruncateLatch re-clips identically every turn → the same U
 * re-mints → permanent, unrecoverable loop.
 *
 * The exemption keys on PROVENANCE, not on the bytes: the kernel records every
 * message it clipped into CompressionState.emergencyTruncateLatch
 * ({ref: m<ledgerSeq>, text}). On the egress plane a message's ref IS its rid
 * (m<rid>, #4316 layer 3). The server maps the latch refs to rids
 * (egressTruncationRids in src/server/egress-lane-io.ts) and passes them down
 * as `truncatedRids`. A non-system U on a declared rid is server-side
 * rendering — the record layer only ever sees kernel OUTPUT, so a declared rid
 * always carries the kernel's own clipped bytes. Bytes can be forged or
 * reshaped; the kernel's latch cannot. Fail-closed: a rid the kernel never
 * declared stays a fault, even if its bytes look exactly like a clip.
 *
 * Writing the exempt U lets the ledger row converge to the clipped bytes — the
 * next turn's re-clip diffs clean and the session self-heals.
 *
 * The booking site: the proxy lanes (prepare-anthropic/google/openai/responses)
 * pass truncatedRids at their recordEgressTurnSafely call. The compress fold
 * booking used to carry a truncation U too (#8921-6/-7), but #9689 goal 6
 * retired the fold U channel — the fold delta is now pure I+D, so truncation-U
 * convergence happens per-turn only.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { recordEgressTurnDelta, EgressInvariantFaultError, EgressChainAnchorError, type EgressOpLogStore, type EgressSourceMsg } from "../src/storage/egress-record.ts";
import { planEgressTurn } from "../src/server/egress-turn-planner.ts";
import { egressTruncationRids } from "../src/server/egress-lane-io.ts";
import { openSqliteDatabase } from "../src/storage/driver.ts";

process.env.BILI_PERSIST_ZSTD = "0";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-egress-8921-"));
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
const dbOf = (st: EgressOpLogStore) => (st as unknown as { db: ReturnType<typeof openSqliteDatabase>["db"] }).db;

const M = (id: string, text: string, role: "user" | "assistant" | "tool" = "user", contentType = "text") =>
    ({ id, role, contentType, text }) as EgressSourceMsg;
/** rid-only ruling (2026-12-18): a recorded row carries its rid as a leading
 *  acp tag (same shape as tests/egress-assertions-8098.test.ts). The tag is
 *  what BINDS a resend to its ledger row (without it the diff inserts a NEW
 *  row instead of updating), exactly like the real client flow. */
const TAG = (rid: number, tokens = 177) =>
    `\x3cacp tokens="${tokens}" type="text"\x3em${String(rid).padStart(5, "0")}\x3c/acp\x3e\n`;
let now = 1_000;
function turn(
    st: EgressOpLogStore,
    sid: string,
    msgs: EgressSourceMsg[],
    opts: { systemText?: string; armed?: boolean; reanchor?: boolean; chainDeclared?: boolean; truncatedRids?: ReadonlySet<number> } = {},
) {
    // #9232 (turn-delta): the helper records through the production seam's
    // delta contract (recordEgressTurnDelta) — same ops the seam lands; the
    // armed U-gate (provenance or fault) is the guard, not the view assertion.
    return recordEgressTurnDelta(planEgressTurn({
        store: st,
        sessionId: sid,
        prev: st.egressStateView(sid),
        baseSeq: st.egressStateMaxSeq(sid),
        conversation: msgs,
        systemText: opts.systemText ?? "SYS",
        nowMs: (now += 1_000),
        armed: opts.armed ?? true,
        reanchor: opts.reanchor ?? false,
        chainDeclared: opts.chainDeclared,
        truncatedRids: opts.truncatedRids,
    }));
}
const uRows = (db: ReturnType<typeof openSqliteDatabase>["db"], sid: string) =>
    (db.prepare("SELECT rid, msgid FROM egress_flow WHERE session_id = ? AND row_type = 'U' ORDER BY op_seq").all(sid) as Array<{ rid: number; msgid: string }>);

/** The kernel marker line shape (kernel/src/truncate-tools.ts TRUNCATION_MARKER
 *  — LOCKSTEP with the judge's TRUNCATION_LINE_RE). */
const MARKER = "\n\n...[truncated for context space] — original ~1234 tokens]...\n\n";
const LONG = "The quick brown fox jumps over the lazy dog. ".repeat(150);
/** The sanctioned clip: prefix + marker + suffix, strictly shorter. */
const clipOf = (s: string) => s.slice(0, 800) + MARKER + s.slice(-800);

test.after(() => {
    for (const s of stores) s.closeQuietly?.();
    fs.rmSync(dir, { recursive: true, force: true });
});

test("#8921-2: the SAME clip bytes with the rid NOT declared fault — exemption is provenance, not byte shape", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-trunc-nodecl";
    turn(st, sid, [M("a1", TAG(1) + LONG)], { armed: false });
    // Byte-identical clip to #8921-1, but the kernel never declared rid 1.
    // The old byte-shape gate would have exempted this by re-deriving the clip;
    // the source gate refuses: bytes can be forged, the kernel's latch cannot.
    assert.throws(
        () => turn(st, sid, [M("a1", TAG(1) + clipOf(LONG))], { armed: true }),
        EgressInvariantFaultError,
        "an undeclared rid faults even when its bytes look exactly like a kernel clip",
    );
    assert.equal(uRows(dbOf(st), sid).length, 0, "the fault is atomic — nothing was written");
});

test("#8921-3: ordinary content drift (no clip) on an undeclared rid still faults — the gate is not loosened", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-trunc-drift";
    turn(st, sid, [M("a1", TAG(1) + "alpha")], { armed: false });
    assert.throws(
        () => turn(st, sid, [M("a1", TAG(1) + "ALPHA rewritten by the client")], { armed: true }),
        EgressInvariantFaultError,
        "accepted bytes stay frozen for anything the kernel did not declare",
    );
    assert.equal(uRows(dbOf(st), sid).length, 0, "the fault is atomic — nothing was written");
});

test("#8921-4: chain guard — ordinary drift on a chain-declared turn still faults", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-trunc-chain";
    turn(st, sid, [M("a1", TAG(1) + LONG)], { armed: false });
    // #9648 cleanup: the declared-rid clip half of this test is retired. The
    // frozen full-duplicate-write assertion rejects ANY re-write of an accepted
    // rid (#9590/#9591), and eg-mode disables kernel truncation outright
    // (relay.ts emergencyTruncateDisabled), so the truncation exemption this
    // half exercised is unreachable. The chain-anchor guard half is live: client
    // drift on a chain-declared turn must still fault.
    // chain-declared + ordinary drift (undeclared rid) → still faults
    assert.throws(
        () => turn(st, sid, [M("a1", TAG(1) + LONG + " appended")], { armed: true, chainDeclared: true }),
        EgressChainAnchorError,
        "client drift on a chain-declared turn still faults at the chain guard",
    );
});

test("#8921-5: egressTruncationRids maps the kernel's truncation latch refs to rids (m<ledgerSeq> = m<rid> on the egress plane)", { timeout: 60_000 }, () => {
    const state = {
        emergencyTruncateLatch: [
            { ref: "m00001", text: "clipped-a" },
            { ref: "m00003", text: "clipped-b" },
            { ref: "m00011", text: "clipped-c" },
        ],
    } as unknown as Parameters<typeof egressTruncationRids>[0];
    const rids = egressTruncationRids(state);
    assert.deepEqual([...rids].sort((a, b) => a - b), [1, 3, 11], "latch refs map to their rids");
    // Empty latch / undefined state / no latch → empty set (fail-closed: nothing exempted).
    assert.equal(egressTruncationRids({ emergencyTruncateLatch: [] } as unknown as Parameters<typeof egressTruncationRids>[0]).size, 0);
    assert.equal(egressTruncationRids({} as unknown as Parameters<typeof egressTruncationRids>[0]).size, 0);
    assert.equal(egressTruncationRids(undefined).size, 0);
});

// #9689 goal 6: the fold U channel is retired (fold delta = pure I+D, no U).
// The fold-booking truncation-U cases (#8921-6/-7) pinned that wiring, which no
// longer exists; the truncation-U mechanism itself is covered per-turn above
// (#8921-2..-5: recordEgressTurn + U-gate provenance exemption).
