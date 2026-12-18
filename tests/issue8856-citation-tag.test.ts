/**
 * #8856: the egress-plane acp citation tag must (1) be present on every
 * citable recorded row, (2) carry EXACTLY the row's own rid, (3) cover the
 * server-generated (res/orphan) reply, and (4) never corrupt a tool-call's
 * argument JSON or the turn separator.
 *
 * Before this fix the ledger had three defects:
 *   - res/orphan rows were never tagged at all (#8759 retired the serve-time
 *     stamp and the record path never replaced it);
 *   - stampEgressCitations' idless exemption made conversation-level stamping a
 *     total no-op once #8804 moved row identity to r<rid>;
 *   - the prospective stamp in stampEgressRids minted from a PREDICTED rid that
 *     drifted by the turn separator inserted after it (off-by-one: tag m00028
 *     on row rid 29).
 * The record-time re-stamp (stampCitationsOnOps) mints from the ACTUAL rid the
 * diff assigned and asserts tag==rid, so all four hold by construction.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { UnifiedStore } from "../src/storage/store.ts";
import {
    recordEgressTurn,
    recordEgressGenerationOrphan,
    EgressCitationInvariantError,
    EgressInvariantFaultError,
    type EgressSourceMsg,
} from "../src/storage/egress-record.ts";
import { EgressIdentityFaultError, EgressChainAnchorError } from "../src/storage/egress-state.ts";
import type { EgressViewRow } from "../src/storage/egress-state.ts";

process.env.NODE_ENV = "test";
process.env.BILI_PERSIST_ZSTD = "0";
process.env.BILI_STORAGE_UNIFIED = "full";

function openStore(dir: string): UnifiedStore {
    const saved = process.env.BILI_ROLLOUT_EGRESS_PLANE;
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
    try {
        return UnifiedStore.open(join(dir, "index.db"));
    } finally {
        if (saved === undefined) delete process.env.BILI_ROLLOUT_EGRESS_PLANE;
        else process.env.BILI_ROLLOUT_EGRESS_PLANE = saved;
    }
}

/** The leading acp citation tag shape the kernel mints (render-refs.ts) and the
 *  record-time stamper must reproduce: <acp ...>mNNNNN</acp>\n<text>. */
const TAG_RE = /^\x3cacp\b[^>]*>([^\x3c]*)\x3c\/acp\x3e/;
const refFor = (rid: number) => "m" + String(rid).padStart(5, "0");

type RowInfo = {
    rid: number;
    msgid: string;
    system: boolean;
    contentType?: string;
    text?: string;
    /** the ref in the leading acp tag, or null when untagged / non-JSON. */
    ref: string | null;
};

function rowInfo(r: EgressViewRow): RowInfo {
    if (r.rid === 0 || r.msgid === "egress-system") {
        return { rid: r.rid ?? 0, msgid: r.msgid, system: true, ref: null };
    }
    let core: { contentType?: unknown; text?: unknown };
    try {
        core = JSON.parse(r.bytes) as typeof core;
    } catch {
        return { rid: r.rid ?? -1, msgid: r.msgid, system: false, ref: null };
    }
    const text = typeof core.text === "string" ? core.text : "";
    const m = TAG_RE.exec(text);
    return {
        rid: r.rid ?? -1,
        msgid: r.msgid,
        system: false,
        contentType: typeof core.contentType === "string" ? core.contentType : undefined,
        text,
        ref: m === null ? null : m[1],
    };
}

const msg = (
    id: string,
    contentType: string,
    text: string,
    extra: Partial<EgressSourceMsg> = {},
): EgressSourceMsg => ({ id, role: contentType === "user" ? "user" : "assistant", contentType, text, ...extra } as EgressSourceMsg);

let now = 1_000;
function record(store: UnifiedStore, sid: string, msgs: EgressSourceMsg[], systemText = "SYS") {
    return recordEgressTurn({
        store,
        sessionId: sid,
        prev: store.egressStateView(sid),
        baseSeq: store.egressStateMaxSeq(sid),
        conversation: msgs,
        systemText,
        nowMs: (now += 1_000),
        armed: false,
    } as Parameters<typeof recordEgressTurn>[0]);
}

const RESPONSES_TURN_SEPARATOR = "[The exchange between these two assistant turns was compressed.]";

test("#8856 text / reasoning / tool-result rows carry a tag whose ref == the row's own rid", () => {
    const dir = mkdtempSync(join(tmpdir(), "bili-8856-tag-"));
    const store = openStore(dir);
    const sid = "s8856-tag";
    record(store, sid, [
        msg("u1", "text", "hello"),
        msg("a1", "reasoning", "thinking about it"),
        msg("a2", "tool-result", "the tool output", { toolName: "read" } as Partial<EgressSourceMsg>),
        msg("a3", "text", "the answer"),
    ]);
    const rows = store.egressStateView(sid).map(rowInfo).filter((r) => !r.system);
    assert.equal(rows.length, 4, `expected 4 message rows, got ${rows.length}`);
    for (const r of rows) {
        assert.ok(r.ref !== null, `row rid=${r.rid} (${r.contentType}) must carry a leading acp tag, text=${JSON.stringify(r.text)}`);
        assert.equal(r.ref, refFor(r.rid), `row rid=${r.rid} tag ref ${r.ref} != its own rid ${refFor(r.rid)}`);
    }
    store.close();
    rmSync(dir, { recursive: true, force: true });
});

test("#8856 tool-call rows are NEVER tagged — their text IS the function_call wire args (kernel wire/openai.ts:463), a citation prefix would corrupt the tool call into invalid JSON", () => {
    const dir = mkdtempSync(join(tmpdir(), "bili-8856-call-"));
    const store = openStore(dir);
    const sid = "s8856-call";
    const args = '{"path":"/gate/repo/src/x.ts"}';
    record(store, sid, [
        msg("u1", "text", "read the file"),
        msg("a1", "tool-call", args, { toolName: "read" } as Partial<EgressSourceMsg>),
    ]);
    const rows = store.egressStateView(sid).map(rowInfo).filter((r) => !r.system);
    const call = rows.find((r) => r.contentType === "tool-call");
    assert.ok(call, "tool-call row present");
    assert.equal(call.ref, null, `tool-call args must stay byte-identical (no citation tag), got ref=${call.ref}`);
    assert.equal(call.text, args, "tool-call text is the wire args, byte-intact");
    assert.doesNotThrow(() => JSON.parse(call.text as string), "tool-call args stay valid JSON (the wire renders arguments: m.text)");
    store.close();
    rmSync(dir, { recursive: true, force: true });
});

test("#8856 the turn separator and the system row are NOT tagged", () => {
    const dir = mkdtempSync(join(tmpdir(), "bili-8856-sep-"));
    const store = openStore(dir);
    const sid = "s8856-sep";
    record(store, sid, [
        msg("u1", "text", "before"),
        msg("acp_turn_sep_1", "text", RESPONSES_TURN_SEPARATOR),
        msg("u2", "text", "after"),
    ]);
    const rows = store.egressStateView(sid).map(rowInfo);
    const sys = rows.find((r) => r.system);
    assert.ok(sys, "system row present");
    assert.equal(sys.ref, null, "system row (rid 0) must not be tagged");
    const sep = rows.find((r) => r.msgid.startsWith("acp_turn_sep_"));
    assert.ok(sep, "separator row present");
    assert.equal(sep.ref, null, `separator must not be tagged (exact-shape ownership), got ref=${sep.ref}`);
    assert.equal(sep.text, RESPONSES_TURN_SEPARATOR, "separator text byte-intact");
    store.close();
    rmSync(dir, { recursive: true, force: true });
});

test("#8856 OFF-BY-ONE: a row after a separator carries ITS OWN rid, not the predicted one", () => {
    const dir = mkdtempSync(join(tmpdir(), "bili-8856-offby1-"));
    const store = openStore(dir);
    const sid = "s8856-offby1";
    // u1 → rid 1, separator → rid 2, u2 → rid 3. The prospective stamp would
    // predict u2 as m00002 (separator not yet in the ledger at stamp time);
    // the record-time stamp must use the ACTUAL rid 3 → m00003.
    record(store, sid, [
        msg("u1", "text", "before"),
        msg("acp_turn_sep_1", "text", RESPONSES_TURN_SEPARATOR),
        msg("u2", "text", "after"),
    ]);
    const rows = store.egressStateView(sid).map(rowInfo).filter((r) => !r.system && !r.msgid.startsWith("acp_turn_sep_"));
    // the tagged u2 text is "<acp ...>mNNNNN</acp>\nafter" — match on the suffix, not the raw text
    const u2 = rows.find((r) => (r.text ?? "").endsWith("after"));
    assert.ok(u2, "u2 row present");
    assert.equal(u2.ref, refFor(u2.rid), `u2 tag ${u2.ref} must equal its own rid ${refFor(u2.rid)} (off-by-one fixed)`);
    assert.notEqual(u2.ref, refFor((u2.rid ?? 0) - 1), "u2 must NOT carry the predicted (rid-1) tag");
    store.close();
    rmSync(dir, { recursive: true, force: true });
});

test("#8856 the tag uses the row's ASSIGNED rid, ignoring a stale/foreign ledgerSeq", () => {
    const dir = mkdtempSync(join(tmpdir(), "bili-8856-ledger-"));
    const store = openStore(dir);
    const sid = "s8856-ledger";
    // ledgerSeq 999 is a foreign/predicted claim; the diff assigns rid 1 by
    // position, so the tag must be m00001, never m00999.
    record(store, sid, [msg("u1", "text", "hello", { ledgerSeq: 999 })]);
    const rows = store.egressStateView(sid).map(rowInfo).filter((r) => !r.system);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].ref, refFor(rows[0].rid), `tag ${rows[0].ref} must equal assigned rid ${refFor(rows[0].rid)}, not the stale ledgerSeq`);
    assert.notEqual(rows[0].ref, "m00999", "tag must not follow a foreign ledgerSeq");
    store.close();
    rmSync(dir, { recursive: true, force: true });
});

test("#8856 the server-generated (res/orphan) reply IS tagged with its own rid (#8759 restoration)", () => {
    const dir = mkdtempSync(join(tmpdir(), "bili-8856-res-"));
    const store = openStore(dir);
    const sid = "s8856-res";
    // a request turn first, so the orphan capture lands at rid > 0
    record(store, sid, [msg("u1", "text", "question")]);
    const captureRid = recordEgressGenerationOrphan({
        store,
        sessionId: sid,
        message: msg("gen1", "text", "the answer", { role: "assistant" } as Partial<EgressSourceMsg>),
        nowMs: (now += 1_000),
    });
    assert.ok(captureRid != null && captureRid > 0, `orphan capture rid expected, got ${captureRid}`);
    const rows = store.egressStateView(sid).map(rowInfo);
    const orphan = rows.find((r) => r.rid === captureRid);
    assert.ok(orphan, "orphan row present at the capture rid");
    assert.ok(orphan.ref !== null, `res/orphan reply row must be tagged (#8759 restoration), got ref=${orphan.ref}`);
    assert.equal(orphan.ref, refFor(captureRid), `orphan tag ${orphan.ref} != its rid ${refFor(captureRid)}`);
    assert.ok((orphan.text ?? "").endsWith("the answer"), "tagged orphan preserves the reply content");
    store.close();
    rmSync(dir, { recursive: true, force: true });
});

test("#8856 an orphan tool-call reply is NEVER tagged (its text is the wire args, byte-intact)", () => {
    const dir = mkdtempSync(join(tmpdir(), "bili-8856-rescall-"));
    const store = openStore(dir);
    const sid = "s8856-rescall";
    record(store, sid, [msg("u1", "text", "question")]);
    const args = '{"path":"/x"}';
    const captureRid = recordEgressGenerationOrphan({
        store,
        sessionId: sid,
        message: msg("gen1", "tool-call", args, { toolName: "read", role: "assistant" } as Partial<EgressSourceMsg>),
        nowMs: (now += 1_000),
    });
    assert.ok(captureRid != null && captureRid > 0);
    const orphan = store.egressStateView(sid).map(rowInfo).find((r) => r.rid === captureRid);
    assert.ok(orphan);
    assert.equal(orphan.ref, null, `orphan tool-call args stay byte-identical (no citation tag), got ref=${orphan.ref}`);
    assert.equal(orphan.text, args, "orphan tool-call text is the wire args, byte-intact");
    assert.doesNotThrow(() => JSON.parse(orphan.text as string), "orphan tool-call args stay valid JSON");
    store.close();
    rmSync(dir, { recursive: true, force: true });
});

test("#8856 the assertion error class is exported and shaped (safety net contract)", () => {
    const err = new EgressCitationInvariantError("ses_x", 29, "msgid_29", "minted tag ref m00028 != row rid 29");
    assert.equal(err.name, "EgressCitationInvariantError");
    assert.ok(err instanceof Error);
    assert.match(err.message, /egress citation invariant violated/);
    assert.match(err.message, /ses_x/);
    assert.match(err.message, /rid=29/);
});

test("#8856 MAJOR#1 (review): the citation error is an EgressInvariantFaultError, so the record dispatch RETHROWS it as a loud 500 — it is never swallowed into the warn+skip catch-all that silently stalled the ledger", () => {
    // THE BUG: EgressCitationInvariantError extended Error (NOT EgressInvariantFaultError).
    // recordEgressTurnSafely's catch (egress-lane-io.ts:621-653) dispatches on the class:
    //   EgressIdentityFaultError → 400; EgressChainAnchorError → 400;
    //   EgressInvariantFaultError → `throw err` (loud 500, :644);
    //   else → warn + return null (catch-all, :649-650).
    // A plain Error fell into the catch-all: the turn "succeeded" but recorded NOTHING —
    // the ledger silently stalled and the next turn re-recorded with a fresh rid (rid
    // churn), so the owner's hard assertion (#8856 "any violation → report directly") was
    // swallowed. THE FIX: extend EgressInvariantFaultError so :644 re-throws it.
    const err = new EgressCitationInvariantError("ses_x", 29, "", "minted tag ref m00028 != row rid 29");
    // (1) It IS an EgressInvariantFaultError → the dispatch's loud-500 branch (:644) catches it.
    assert.ok(
        err instanceof EgressInvariantFaultError,
        "must subclass EgressInvariantFaultError so recordEgressTurnSafely re-throws it (was: swallowed by the catch-all)",
    );
    assert.ok(err instanceof Error);
    // (2) Identity/chain faults are SIBLINGS (each extends Error directly, egress-state.ts:176/200),
    //     NOT parents — so the citation error is NOT misrouted to a 400 (:627/:641). It reaches
    //     the re-throw branch and fails the turn as a server-side 500.
    assert.ok(!(err instanceof EgressIdentityFaultError), "not an identity fault — must not be misrouted to the 400 path");
    assert.ok(!(err instanceof EgressChainAnchorError), "not a chain-anchor fault — must not be misrouted to the 400 path");
    // (3) Because it is an EgressInvariantFaultError, the dispatch NEVER reaches the `else`
    //     catch-all (warn + return null). The throw happens in stampCitationsOnOps BEFORE
    //     egressAppendTurn, so a violation records NOTHING (zero writes) and fails the turn.
    assert.equal(err.name, "EgressCitationInvariantError");
});