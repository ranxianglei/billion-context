/**
 * #8921: the kernel's OWN emergency truncation is sanctioned server-side
 * rendering, not client drift — the armed U-gate (and the chain-anchor
 * guard) must exempt it, or the session 500-loops forever.
 *
 * The incident (issue #8921, dsh-IC-IC-S0-CB): turn 1 records a large tool
 * result (7916 chars) as ledger row rid 11; turn 2 the context crosses the
 * truncation threshold and kernel truncateLargeToolOutputs clips the row to
 * prefix + marker + suffix (4064 chars, marker "[truncated for context
 * space]"). The record path diffs the kernel OUTPUT against the frozen
 * ledger → a text-only U on rid 11 → the armed U-gate (ruling 2026-12-18:
 * accepted bytes are frozen; the only U is the system row) cannot tell
 * server-side truncation from client tampering → EgressInvariantFaultError
 * 500. The kernel's emergencyTruncateLatch re-clips identically every turn
 * → the same U re-mints → permanent, unrecoverable loop.
 *
 * The exemption (isKernelTruncationU in storage/egress-record.ts) reuses
 * THE EXISTING sanctioned-clip proof: isTruncatedTwinText — the directional
 * structural check (#4186 G3) the invariant judge's I1 legal-diff list
 * already carries. It lives in the dependency-free leaf src/truncation-twin.ts
 * so both layers share ONE definition without storage/ importing the judge
 * (whose transitive closure loops back into storage/).
 *   - same rid row, same msgid;
 *   - every non-text field deep-equal (id, role, contentType, … untouched);
 *   - new text = old text with the kernel marker clip strictly INSIDE it
 *     (prefix+marker+suffix containment, tag layer stripped).
 * A forged marker, a rewritten body, a longer "clip", or any non-text field
 * change is NOT exempt and still faults. Writing the exempt U lets the
 * ledger row converge to the clipped bytes — the next turn's re-clip diffs
 * clean and the session self-heals.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import {
    recordEgressTurn,
    EgressInvariantFaultError,
    EgressChainAnchorError,
    type EgressOpLogStore,
    type EgressSourceMsg,
} from "../src/storage/egress-record.ts";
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
 *  acp tag (same shape as tests/egress-assertions-8098.test.ts). */
const TAG = (rid: number, tokens = 177) =>
    `\x3cacp tokens="${tokens}" type="text"\x3em${String(rid).padStart(5, "0")}\x3c/acp\x3e\n`;
let now = 1_000;
function turn(
    st: EgressOpLogStore,
    sid: string,
    msgs: EgressSourceMsg[],
    opts: { systemText?: string; armed?: boolean; reanchor?: boolean; chainDeclared?: boolean } = {},
) {
    return recordEgressTurn({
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
    });
}
const uRows = (db: ReturnType<typeof openSqliteDatabase>["db"], sid: string) =>
    (db.prepare("SELECT rid, msgid FROM egress_flow WHERE session_id = ? AND row_type = 'U' ORDER BY op_seq").all(sid) as Array<{ rid: number; msgid: string }>);

/** The kernel marker line shape (kernel/src/truncate-tools.ts TRUNCATION_MARKER
 *  — LOCKSTEP with TRUNCATION_LINE_RE in src/truncation-twin.ts). */
const MARKER = "\n\n...[truncated for context space] — original ~1234 tokens]...\n\n";
const LONG = "The quick brown fox jumps over the lazy dog. ".repeat(150);
/** The sanctioned clip: prefix + marker + suffix, strictly shorter. */
const clipOf = (s: string) => s.slice(0, 800) + MARKER + s.slice(-800);

test.after(() => {
    for (const s of stores) s.closeQuietly?.();
    fs.rmSync(dir, { recursive: true, force: true });
});

test("#8921-1: a genuine kernel truncation clip U is exempt on an armed lane — recorded, and the next identical re-render diffs clean (self-heal)", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-trunc-clip";
    // Turn 1: the large tool result records (the context is still roomy).
    turn(st, sid, [M("a1", TAG(1) + LONG)], { armed: false });
    // Turn 2: the context crossed the truncation threshold — the kernel clips
    // the old row. The client resends faithfully; the record path sees the
    // kernel OUTPUT (the clip). Pre-#8921 this U faulted 500 on every turn.
    // The resent citation tag carries DIFFERENT tokens than the recorded one
    // (the client's own re-tag asymmetry) — the proof strips the tag layer,
    // so the exemption must hold regardless.
    const view = turn(st, sid, [M("a1", TAG(1, 999) + clipOf(LONG))], { armed: true });
    const row = view.find((r) => r.msgid === "a1");
    assert.ok(row, "the row is in the view");
    assert.ok(row!.bytes.includes("[truncated for context space]"), `the U wrote the clipped bytes into the ledger (got: ${row!.bytes.slice(0, 120)})`);
    assert.equal(uRows(dbOf(st), sid).length, 1, "exactly one U — the kernel truncation clip");
    // Self-heal: the next turn re-renders the same clip (the kernel's
    // emergencyTruncateLatch re-clips identically). The ledger now carries
    // the clipped bytes, so no second U fires — no permanent loop.
    turn(st, sid, [M("a1", TAG(1) + clipOf(LONG))], { armed: true });
    assert.equal(uRows(dbOf(st), sid).length, 1, "the re-clip diffs clean — the session self-heals");
});

test("#8921-2: a forged marker — the body is not prefix+marker+suffix of the recorded text — still faults", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-trunc-forged";
    turn(st, sid, [M("a1", TAG(1) + LONG)], { armed: false });
    const forged = LONG.slice(0, 800) + MARKER + "a completely different body that is not the recorded text's suffix";
    assert.throws(
        () => turn(st, sid, [M("a1", TAG(1) + forged)], { armed: true }),
        EgressInvariantFaultError,
        "the containment check rejects a fabricated body carrying the marker",
    );
    assert.equal(uRows(dbOf(st), sid).length, 0, "the fault is atomic — nothing was written");
});

test("#8921-3: a 'clip' that is not strictly shorter (the marker body grew the text) still faults", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-trunc-longer";
    turn(st, sid, [M("a1", TAG(1) + "alpha")], { armed: false });
    assert.throws(
        () => turn(st, sid, [M("a1", TAG(1) + "alpha" + MARKER + "EXPANDED BODY")], { armed: true }),
        EgressInvariantFaultError,
        "the sanctioned clip must be strictly shorter than the recorded text",
    );
    assert.equal(uRows(dbOf(st), sid).length, 0, "the fault is atomic — nothing was written");
});

test("#8921-4: ordinary content drift (no marker) still faults on an armed lane — the gate is not loosened", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-trunc-drift";
    turn(st, sid, [M("a1", TAG(1) + "alpha")], { armed: false });
    assert.throws(
        () => turn(st, sid, [M("a1", TAG(1) + "ALPHA rewritten by the client")], { armed: true }),
        EgressInvariantFaultError,
        "accepted bytes stay frozen for anything that is not the kernel clip",
    );
    assert.equal(uRows(dbOf(st), sid).length, 0, "the fault is atomic — nothing was written");
});

test("#8921-5: chain guard — a chain-declared turn with the kernel clip records (exempt); ordinary drift on a chain turn still faults", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-trunc-chain";
    turn(st, sid, [M("a1", TAG(1) + LONG)], { armed: false });
    // chain-declared + kernel clip → exempt from the chain-anchor guard
    // (#8921): server-side rendering is not the client-driven rewrite the
    // guard exists for; blocking it would 500-loop chain sessions with an
    // unactionable recovery (the latch re-clips next turn regardless).
    turn(st, sid, [M("a1", TAG(1) + clipOf(LONG))], { armed: true, chainDeclared: true });
    assert.equal(uRows(dbOf(st), sid).length, 1, "the clip U recorded on a chain-declared turn");
    // chain-declared + ordinary drift → still faults (the guard is not loosened)
    assert.throws(
        () => turn(st, sid, [M("a1", TAG(1) + LONG + " appended")], { armed: true, chainDeclared: true }),
        EgressChainAnchorError,
        "client drift on a chain-declared turn still faults at the chain guard",
    );
});

test("#8921-6: a clip-shaped text change that ALSO changes a non-text field (toolName) is not exempt — the deep-equal arm holds", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-trunc-nontext";
    // The structural key is msgid + role-family + tc:<toolCallId> (toolName is
    // NOT in the key), so the changed row binds to the same rid → a U whose
    // bytes differ in toolName AND text. The text alone would pass the
    // clip proof; the exemption must still refuse (non-text fields frozen).
    // The resend carries the row's OWN stamped citation tag — the stamp is
    // what binds a resend to its row (without it the diff inserts a NEW row
    // instead of updating), exactly like the real client flow.
    const toolResult = (id: string, text: string, toolName: string) =>
        ({ id, role: "tool", contentType: "tool-result", text, toolCallId: "call-x1", toolName }) as EgressSourceMsg;
    const v1 = turn(st, sid, [toolResult("a1", LONG, "read")], { armed: false });
    const row = v1.find((r) => r.msgid === "a1");
    assert.ok(row, "the tool-result row recorded");
    const stamped = JSON.parse(row!.bytes).text as string;
    const tag = stamped.slice(0, stamped.indexOf("\n") + 1);
    assert.ok(tag.startsWith("\x3cacp "), `the row carries its stamped citation tag (got: ${tag.slice(0, 40)})`);
    assert.throws(
        () => turn(st, sid, [toolResult("a1", tag + clipOf(LONG), "write")], { armed: true }),
        EgressInvariantFaultError,
        "the text-only clip proof must not cover a row whose non-text fields also changed",
    );
    assert.equal(uRows(dbOf(st), sid).length, 0, "the fault is atomic — nothing was written");
    // Control: the SAME clip with toolName UNCHANGED is exempt (the proof +
    // deep-equal both hold) — the fault above is the non-text arm, not the
    // tool-row shape itself.
    const sid2 = "s-trunc-nontext-exempt";
    turn(st, sid2, [toolResult("a1", LONG, "read")], { armed: false });
    const v2 = turn(st, sid2, [toolResult("a1", tag + clipOf(LONG), "read")], { armed: true });
    assert.ok(v2.find((r) => r.msgid === "a1")!.bytes.includes("[truncated for context space]"), "the tool-row clip U recorded");
    assert.equal(uRows(dbOf(st), sid2).length, 1, "exactly one U — the exempt tool-row clip");
});