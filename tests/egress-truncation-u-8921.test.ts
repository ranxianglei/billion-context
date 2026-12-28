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
 * The booking sites: the proxy lanes (prepare-anthropic/google/openai/responses)
 * pass truncatedRids at their recordEgressTurnSafely call, AND the compress fold
 * booking (src/plugin.ts — the issue's own reproduction path: armed:true,
 * fold:true) passes egressTruncationRids(session.state). Cases #8921-6/-7 pin
 * the fold booking's call shape and its fail-closed half.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { recordEgressTurnDelta, recordEgressFoldDelta, EgressInvariantFaultError, EgressChainAnchorError, type EgressOpLogStore, type EgressSourceMsg } from "../src/storage/egress-record.ts";
import { planEgressTurn } from "../src/server/egress-turn-planner.ts";;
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

test("#8921-1: a genuine kernel truncation clip U is exempt when the kernel declared the rid — recorded, and the next identical re-render diffs clean (self-heal)", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-trunc-clip";
    // Turn 1: the large tool result records (the context is still roomy).
    turn(st, sid, [M("a1", TAG(1) + LONG)], { armed: false });
    // Turn 2: the context crossed the truncation threshold — the kernel clips
    // the old row AND declares rid 1 in its emergencyTruncateLatch. The record
    // path sees the kernel OUTPUT (the clip). Pre-#8921 this U faulted 500 on
    // every turn. The resent citation tag carries DIFFERENT tokens than the
    // recorded one (the client's own re-tag asymmetry) — irrelevant now: the
    // gate keys on the rid declaration, not the bytes.
    const view = turn(st, sid, [M("a1", TAG(1, 999) + clipOf(LONG))], { armed: true, truncatedRids: new Set([1]) });
    const row = view.find((r) => r.msgid === "a1");
    assert.ok(row, "the row is in the view");
    assert.ok(row!.bytes.includes("[truncated for context space]"), `the U wrote the clipped bytes into the ledger (got: ${row!.bytes.slice(0, 120)})`);
    assert.equal(uRows(dbOf(st), sid).length, 1, "exactly one U — the kernel truncation clip");
    // Self-heal: the next turn re-renders the same clip (the kernel's
    // emergencyTruncateLatch re-clips identically). The ledger now carries the
    // clipped bytes, so no second U fires — no permanent loop.
    turn(st, sid, [M("a1", TAG(1) + clipOf(LONG))], { armed: true, truncatedRids: new Set([1]) });
    assert.equal(uRows(dbOf(st), sid).length, 1, "the re-clip diffs clean — the session self-heals");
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

test("#8921-4: chain guard — a chain-declared turn with a declared-rid clip records (exempt); ordinary drift on a chain turn still faults", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-trunc-chain";
    turn(st, sid, [M("a1", TAG(1) + LONG)], { armed: false });
    // chain-declared + declared-rid clip → exempt from the chain-anchor guard
    // (#8921): server-side rendering is not the client-driven rewrite the guard
    // exists for; blocking it would 500-loop chain sessions with an
    // unactionable recovery (the latch re-clips next turn regardless).
    turn(st, sid, [M("a1", TAG(1) + clipOf(LONG))], { armed: true, chainDeclared: true, truncatedRids: new Set([1]) });
    assert.equal(uRows(dbOf(st), sid).length, 1, "the clip U recorded on a chain-declared turn");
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

// — The issue's OWN reproduction path: the COMPRESS FOLD BOOKING (src/plugin.ts)
// lands the kernel fold's DELTA (#9232 — no full-view re-render): the kernel's
// fold clips old large tool outputs (the latch), so the delta carries a
// truncation U on a live row. plugin.ts must pass the latch rids down
// (egressTruncationRids(session.state)); these two cases pin the wiring's
// call shape AND the fail-closed half (no declaration → still a fault).
// Pre-#9232 this was a recordEgressTurn(fold:true) full re-record — the full-
// duplicate view assertion made the shape impossible (the issue's 500).
const foldBooking = (st: EgressOpLogStore, sid: string, msgs: EgressSourceMsg[], truncatedRids?: ReadonlySet<number>) =>
    recordEgressFoldDelta({
        store: st,
        sessionId: sid,
        // the ledger's current bytes for the row (what the fold started from)
        foldSrc: [M("a1", TAG(1) + LONG)],
        deletedIds: [],
        inserted: [],
        updated: msgs.map((m) => ({ id: m.id, message: m })),
        systemText: "SYS",
        nowMs: (now += 1_000),
        truncatedRids,
    });

test("#8921-6: the fold booking (plugin.ts shape) with the latch rids is exempt — the issue's reproduction path records and converges", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-trunc-fold";
    // Turn 1 (roomy context): the large tool result records full bytes.
    turn(st, sid, [M("a1", TAG(1) + LONG)], { armed: false });
    // Turn 2 (S0 shrink window): the kernel clips rid 1 (its latch declares it)
    // and the fold booking re-renders + books. Pre-fix (no truncatedRids at the
    // booking) this U faulted 500 — the issue's dsh-IC-IC-S0-CB reproduction.
    const view = foldBooking(st, sid, [M("a1", TAG(1) + clipOf(LONG))], new Set([1]));
    const row = view.find((r) => r.msgid === "a1");
    assert.ok(row, "the row is in the view");
    assert.ok(row!.bytes.includes("[truncated for context space]"), "the ledger converged to the clipped bytes");
    assert.equal(uRows(dbOf(st), sid).length, 1, "exactly one U — the kernel truncation clip on the fold booking");
    // Self-heal: the next booking re-renders the same clip → clean diff.
    foldBooking(st, sid, [M("a1", TAG(1) + clipOf(LONG))], new Set([1]));
    assert.equal(uRows(dbOf(st), sid).length, 1, "the re-clip diffs clean — no permanent loop");
});

test("#8921-7: the SAME fold booking WITHOUT the latch rids still faults — fail-closed, and the wiring is what fixes the reproduction", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-trunc-fold-nodecl";
    turn(st, sid, [M("a1", TAG(1) + LONG)], { armed: false });
    // Byte-identical clip to #8921-6, but no truncatedRids at the booking (the
    // pre-fix plugin.ts shape). The gate must refuse: exemption is provenance.
    assert.throws(
        () => foldBooking(st, sid, [M("a1", TAG(1) + clipOf(LONG))]),
        EgressInvariantFaultError,
        "an undeclared truncation U on the fold booking faults — the booking wiring is the fix",
    );
    assert.equal(uRows(dbOf(st), sid).length, 0, "the fault is atomic — nothing was written");
});
