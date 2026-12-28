/**
 * #9176 (fold-time reasoning reclamation): the kernel's reasoning-blank node
 * reclaims the oversized reasoning of CLOSED compress rounds AT FOLD time
 * (the one moment it sees the full view — seed + tail — so the cross-boundary
 * rounds the incremental arm never sees get reclaimed here). The per-turn pass
 * no longer blanks (that was review MAJOR-1: the incremental arm runs every
 * turn and blanking there was both wrong and useless).
 *
 * The reclamation changes an already-booked reasoning row's bytes (text -> ""),
 * which the fold booking's diff turns into a U on a declared rid. The armed
 * U-gate (ruling 2026-12-18: accepted bytes are frozen; the only U is the
 * system row) would 500 on it — so the gate exempts exactly the rids the
 * kernel DECLARED it blanked (reasoningBlankRids, mapped from the kernel's
 * reasoningBlankRefs via reasoningBlankRidsFromRefs). Provenance, not bytes:
 * a rid the kernel never declared stays a fault even if its bytes look exactly
 * like a reclaim. Mirrors the #8921 truncation exemption.
 *
 * The fold booking (src/plugin.ts) reads session.metadata.reasoningBlank (the
 * lane stashes the resolved config), enables the node for the compress-time
 * render, and passes reasoningBlankRidsFromRefs(turn.reasoningBlankRefs).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { recordEgressTurn, EgressInvariantFaultError, EgressChainAnchorError, type EgressOpLogStore, type EgressSourceMsg } from "../src/storage/egress-record.ts";
import { planEgressTurn } from "../src/server/egress-turn-planner.ts";;
import { reasoningBlankRidsFromRefs } from "../src/server/egress-lane-io.ts";
import { openSqliteDatabase } from "../src/storage/driver.ts";
import { createCore, createInitialState, defaultConfig, type CoreMessage } from "acp-kernel";

process.env.BILI_PERSIST_ZSTD = "0";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-egress-9176-"));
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

const M = (id: string, text: string, role: "user" | "assistant" | "tool" = "assistant", contentType = "reasoning") =>
    ({ id, role, contentType, text }) as EgressSourceMsg;
/** rid-only ruling (2026-12-18): a recorded row carries its rid as a leading
 *  acp tag; the record leg binds a resend to its ledger row by that tag (or, on
 *  the egress plane, by the r<rid> element id — both give the same rid here). */
const TAG = (rid: number, tokens = 177) =>
    `\x3cacp tokens="${tokens}" type="text">m${String(rid).padStart(5, "0")}</acp>\n`;
let now = 1_000;
function turn(
    st: EgressOpLogStore,
    sid: string,
    msgs: EgressSourceMsg[],
    opts: { systemText?: string; armed?: boolean; reanchor?: boolean; chainDeclared?: boolean; reasoningBlankRids?: ReadonlySet<number> } = {},
) {
    return recordEgressTurn(planEgressTurn({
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
        reasoningBlankRids: opts.reasoningBlankRids,
    }));
}
const uRows = (db: ReturnType<typeof openSqliteDatabase>["db"], sid: string) =>
    (db.prepare("SELECT rid, msgid FROM egress_flow WHERE session_id = ? AND row_type = 'U' ORDER BY op_seq").all(sid) as Array<{ rid: number; msgid: string }>);

/** A reasoning run long enough to clear the default 2048-char reclaim threshold. */
const LONG_REASONING = "reasoning about the compress round, step by step. ".repeat(60);

test.after(() => {
    for (const s of stores) s.closeQuietly?.();
    fs.rmSync(dir, { recursive: true, force: true });
});

test("#9176-1: a reasoning-blank U is exempt when the kernel declared the rid — recorded, and the re-render diffs clean (self-heal)", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-rblank-clip";
    // Turn 1: the oversized reasoning of a closed compress round records (the
    // row carries rid 1 by its r<rid> element id, exactly like the egress plane).
    turn(st, sid, [M("r1", TAG(1) + LONG_REASONING)], { armed: false });
    // Turn 2 (the fold): the kernel reclaimed the reasoning (text -> "") and
    // declared rid 1. The record path sees the kernel OUTPUT (the blank). The
    // diff is a U on rid 1; the armed U-gate exempts it by provenance. Pre-#9176
    // this U faulted 500 on the fold's own booking.
    const view = turn(st, sid, [M("r1", "")], { armed: true, reasoningBlankRids: new Set([1]) });
    const row = view.find((r) => r.msgid === "" || r.rid === 1);
    assert.ok(row, "the blanked row is in the view");
    assert.equal(uRows(dbOf(st), sid).length, 1, "exactly one U — the reasoning reclaim");
    // Self-heal: the ledger now carries the blanked bytes, so a re-render of the
    // same blank diffs clean — no second U, no permanent loop.
    turn(st, sid, [M("r1", "")], { armed: true, reasoningBlankRids: new Set([1]) });
    assert.equal(uRows(dbOf(st), sid).length, 1, "the re-render diffs clean — self-heal");
});

test("#9176-2: the SAME blank with the rid NOT declared faults — exemption is provenance, not byte shape", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-rblank-nodecl";
    turn(st, sid, [M("r1", TAG(1) + LONG_REASONING)], { armed: false });
    // Byte-identical blank to #9176-1, but the kernel never declared rid 1. The
    // gate refuses: bytes can be forged, the kernel's declaration cannot.
    assert.throws(
        () => turn(st, sid, [M("r1", "")], { armed: true }),
        EgressInvariantFaultError,
        "an undeclared rid faults even when its bytes look exactly like a reclaim",
    );
    assert.equal(uRows(dbOf(st), sid).length, 0, "the fault is atomic — nothing was written");
});

test("#9176-3: ordinary content drift on an undeclared rid still faults — the gate is not loosened", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-rblank-drift";
    turn(st, sid, [M("r1", TAG(1) + "alpha reasoning")], { armed: false });
    assert.throws(
        () => turn(st, sid, [M("r1", TAG(1) + "ALPHA rewritten by the client")], { armed: true }),
        EgressInvariantFaultError,
        "accepted bytes stay frozen for anything the kernel did not declare",
    );
    assert.equal(uRows(dbOf(st), sid).length, 0, "the fault is atomic — nothing was written");
});

test("#9176-4: chain guard — a chain-declared turn with a declared-rid reclaim records (exempt); ordinary drift on a chain turn still faults", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-rblank-chain";
    turn(st, sid, [M("r1", TAG(1) + LONG_REASONING)], { armed: false });
    // chain-declared + declared-rid reclaim → exempt from the chain-anchor guard
    // (server-side reclaim is not the client-driven rewrite the guard exists for).
    turn(st, sid, [M("r1", "")], { armed: true, chainDeclared: true, reasoningBlankRids: new Set([1]) });
    assert.equal(uRows(dbOf(st), sid).length, 1, "the reclaim U recorded on a chain-declared turn");
    // chain-declared + ordinary drift (undeclared rid) → still faults. On a
    // chain turn the chain-anchor guard runs BEFORE the armed U-gate, so the
    // fault surfaces as EgressChainAnchorError (the guard's "resend without
    // previous_response_id" recovery), not the U-gate's invariant fault.
    assert.throws(
        () => turn(st, sid, [M("r1", TAG(1) + LONG_REASONING + " appended")], { armed: true, chainDeclared: true }),
        EgressChainAnchorError,
    );
});

test("#9176-5: reasoningBlankRidsFromRefs maps the kernel's declared refs to ledger rids (m<ledgerSeq> = m<rid>)", { timeout: 30_000 }, () => {
    const rids = reasoningBlankRidsFromRefs(["m00001", "m00003", "not-a-ref"]);
    assert.ok(rids.has(1), "m00001 -> rid 1");
    assert.ok(rids.has(3), "m00003 -> rid 3");
    assert.equal(rids.size, 2, "the unparseable ref is skipped");
    assert.equal(reasoningBlankRidsFromRefs(undefined).size, 0, "undefined -> empty set");
    assert.equal(reasoningBlankRidsFromRefs([]).size, 0, "empty -> empty set");
});

// The integration the gate + node tests each cover in isolation cannot: the fold
// booking runs processTurn over the FULL ledger view (foldSrc = egressOpLogSource,
// ledgerSeq baked so m<ledgerSeq> = m<rid>), collects the declared refs, and hands
// reasoningBlankRidsFromRefs(those refs) to recordEgressTurn. This test drives that
// chain on a real cross-boundary round — the case the whole fix exists for.
test("#9176-e2e: the fold reclaims the cross-boundary round the tail-only incremental arm never sees, and the declared rid blanks the booked row", { timeout: 60_000 }, () => {
    // A foldSrc-shaped view: a CLOSED compress round whose reasoning + call sit in the
    // SEED (ledgerSeq 1-2) and whose result lands in the TAIL (ledgerSeq 3). ledgerSeq is
    // baked exactly like stampFlowNumbers, so the kernel's refs are m<ledgerSeq> = m<rid>.
    const view = [
        { id: "r1", role: "assistant", contentType: "reasoning", text: LONG_REASONING, ledgerSeq: 1 },
        { id: "c1", role: "assistant", contentType: "tool-call", toolName: "compress", toolCallId: "t1", text: "{}", ledgerSeq: 2 },
        { id: "res1", role: "user", contentType: "tool-result", toolName: "compress", toolCallId: "t1", text: "ok", ledgerSeq: 3 },
        { id: "u1", role: "user", contentType: "text", text: "next", ledgerSeq: 4 },
    ] as CoreMessage[];
    const core = createCore();
    const cfg = { ...defaultConfig(100000), egressPlaneOn: true, reasoningBlank: { enabled: true, threshold: 2048 } };
    // The fold sees the FULL view (seed reasoning + tail result) -> the round is closed -> reclaimed.
    const full = core.processTurn({ messages: view, state: createInitialState(), config: cfg, tokenCount: 100, renderTags: "none" });
    assert.deepEqual(full.reasoningBlankRefs, ["m00001"], "the fold reclaims the seed reasoning (full view)");
    assert.equal((full.messages.find((m) => m.id === "r1")?.text ?? "x").length, 0, "blanked, not deleted");
    assert.ok(full.messages.some((m) => m.contentType === "tool-call" && m.toolName === "compress"), "the compress call survives");
    // The incremental arm only ever sees the TAIL -> the seed reasoning is invisible -> no reclaim.
    const tail = core.processTurn({ messages: view.slice(2), state: createInitialState(), config: cfg, tokenCount: 100, renderTags: "none" });
    assert.equal(tail.reasoningBlankRefs?.length ?? 0, 0, "the tail-only arm never sees the seed reasoning");
    // The fold booking's exact handoff: kernel refs -> ledger rids -> the booked row blanks.
    const rids = reasoningBlankRidsFromRefs(full.reasoningBlankRefs);
    assert.ok(rids.has(1), "m00001 -> rid 1");
    const st = openStore();
    const sid = "s-e2e-9176";
    turn(st, sid, [M("r1", TAG(1) + LONG_REASONING)], { armed: false });
    turn(st, sid, [M("r1", "")], { armed: true, reasoningBlankRids: rids });
    assert.equal(uRows(dbOf(st), sid).length, 1, "the kernel-declared rid blanks the booked reasoning row");
    const uBytes = (dbOf(st).prepare("SELECT bytes FROM egress_flow WHERE session_id = ? AND rid = 1 AND row_type = 'U'").get(sid) as { bytes: string }).bytes;
    assert.ok(!uBytes.includes("step by step"), "the U op carries the blanked bytes into the ledger");
});
