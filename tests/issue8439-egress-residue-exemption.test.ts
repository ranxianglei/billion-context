/**
 * #8439: the hidden-compress-exchange RESIDUE retirement is a designed D, not
 * a fault — and the exemption is tightly scoped (both directions asserted).
 *
 * The field incident (pi lane, session 01a25579, trace3): a SPLIT element
 * (reasoning head + `#p1` compress tool-call + receipt) was recorded; the
 * fold materialized and the kernel hid the exchange (hideConsumedCompressCalls
 * — the call + receipt D out via the #8098 (d) compress-exchange exemption).
 * But the element's non-tool HEAD survived as head-only residue: split→single
 * is a structural shape change (#8098-13/#8351), so the diff re-minted the
 * head under a fresh rid. When that residue later left the view (#651 drops
 * closed compress-turn reasoning; hosts trim volatile reasoning) it matched
 * no exemption — the exchange was not in THIS run, the element had no
 * surviving siblings, no fold block ever covered the CALLER (it sits outside
 * every folded range — verified: the msgid appeared in 0 of 607 block
 * payloads), and no carrier flanked it → EgressInvariantFaultError 500 →
 * the client retried the same turn → permanent brick.
 *
 * The fix: a D-gate residue exemption backed by a FLOW-HISTORY probe —
 * the element's compress tool-call row is in the append-only flow (recorded
 * in an earlier batch), which only the server can have written. A client
 * cannot fabricate the evidence; an element that never hosted a compress
 * call gets no exemption (the gate stays hard).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { recordEgressTurn, EgressInvariantFaultError, type EgressOpLogStore, type EgressSourceMsg } from "../src/storage/egress-record.ts";
import { setLogCapture } from "../src/logger.ts";

process.env.BILI_PERSIST_ZSTD = "0";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-egress-8439-"));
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

const M = (id: string, text: string, role: "user" | "assistant" | "tool" = "user", contentType = "text") =>
    ({ id, role, contentType, text }) as EgressSourceMsg;
let now = 1_000;
function turn(
    st: EgressOpLogStore,
    sid: string,
    msgs: EgressSourceMsg[],
    opts: { systemText?: string; armed?: boolean; reanchor?: boolean } = {},
): ReturnType<EgressOpLogStore["egressAppendTurn"]> {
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
    });
}

/** The compress call part of a split element, exactly as the kernel emits it
 *  (toolName/toolCallId ride the recorded bytes; EgressSourceMsg keeps them
 *  as undeclared runtime fields — the record IS the message object). */
const compressCall = (elementId: string, ordinal: number, toolCallId: string, toolName = "compress") =>
    ({
        id: `${elementId}#p${ordinal}`,
        role: "assistant",
        contentType: "tool-call",
        text: "compress the log",
        toolCallId,
        toolName,
    }) as unknown as EgressSourceMsg;
const compressReceipt = (id: string, toolCallId: string) =>
    ({
        id,
        role: "tool",
        contentType: "tool-result",
        toolCallId,
        text: "[Compressed m00001–m00010 → 1 block(s), ~100 tokens saved.]",
    }) as unknown as EgressSourceMsg;

/**
 * #8439 POSITIVE: the head-only residue of a hidden compress exchange leaves
 * the view in a LATER batch — the D-gate must exempt it (flow-history probe),
 * not fault. Mirrors the field sequence turn for turn.
 */
test("#8439: residue of a hidden compress exchange retiring later is a designed D, not a fault", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-residue";
    // T1: the split compress element (reasoning head + compress call + receipt)
    // plus a trailing user message so the element is NEVER a suffix run.
    turn(st, sid, [
        M("u1", "u"),
        M("cx000001", "thinking…"),
        compressCall("cx000001", 1, "call_cx"),
        compressReceipt("rcpt00001", "call_cx"),
        M("post01", "next request"),
    ]);
    assert.equal(st.egressStateView(sid).length, 6, "system + u1 + head + call + receipt + post01");
    // The probe's evidence exists from T1 on.
    assert.equal(st.egressCompressCallRecorded?.(sid, "cx000001"), true, "the compress call row is in the flow history");

    // T2: the fold materialized; the kernel hid the exchange — call + receipt
    // retire via the (d) compress-exchange exemption, but the element's head
    // SURVIVES head-only (split→single shape change → the diff re-mints it).
    // The trailing messages move up so the head is mid-view, not a suffix.
    const view2 = turn(st, sid, [
        M("u1", "u"),
        M("cx000001", "thinking…"),
        M("post01", "next request"),
        M("post02", "another request"),
    ]);
    assert.ok(view2.some((r) => r.msgid === "cx000001" && r.partNum === undefined), "the head survived as head-only residue");
    assert.ok(!view2.some((r) => r.msgid === "rcpt00001"), "the receipt retired with the exchange");
    assert.ok(!view2.some((r) => r.partNum === 1), "the call part retired with the exchange");

    // T3 (#8439 the brick): the residue leaves the view (#651 drops closed
    // compress-turn reasoning / the host trims volatile reasoning). The run is
    // mid-view, no fold covers the caller, no carrier flanks it, the exchange
    // is not in THIS run, no siblings survive → pre-fix this was a 500 that
    // every retry re-fired. The flow-history probe exempts it.
    const view3 = turn(st, sid, [M("u1", "u"), M("post01", "next request"), M("post02", "another request")]);
    assert.ok(!view3.some((r) => r.msgid === "cx000001"), "the residue retired");
    assert.ok(view3.some((r) => r.msgid === "post01") && view3.some((r) => r.msgid === "post02"), "the tail survived");
});

/**
 * #8439 NEGATIVE 1: an element that NEVER hosted a compress call gets no
 * exemption — its middle disappearance is still the hard 500 (the gate stays
 * hard; the exemption is not a session-wide amnesty).
 */
test("#8439-neg1: an element without a compress call still faults on middle disappearance", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-no-call";
    turn(st, sid, [M("u1", "u"), M("plain01", "plain reasoning"), M("post01", "next request")]);
    assert.equal(st.egressCompressCallRecorded?.(sid, "plain01"), false, "no compress call row for this element");
    assert.throws(
        () => turn(st, sid, [M("u1", "u"), M("post01", "next request")]),
        (err: unknown) => err instanceof EgressInvariantFaultError && /disappeared from the view/.test(err.message),
    );
});

/**
 * #8439 NEGATIVE 2: probe scoping — inside the RESIDUE session, a DIFFERENT
 * element (no compress call) disappearing from the middle still faults. The
 * exemption follows the element's own flow evidence, never the session's.
 */
test("#8439-neg2: the residue exemption does not leak to other elements of the same session", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-residue-scope";
    turn(st, sid, [
        M("u1", "u"),
        M("cx000001", "thinking…"),
        compressCall("cx000001", 1, "call_cx"),
        compressReceipt("rcpt00001", "call_cx"),
        M("post01", "next request"),
    ]);
    turn(st, sid, [M("u1", "u"), M("cx000001", "thinking…"), M("post01", "next request"), M("post02", "another request")]);
    // The residue retirement succeeds (the positive path)…
    turn(st, sid, [M("u1", "u"), M("post01", "next request"), M("post02", "another request")]);
    // …but now a plain element (post01) drops from the middle: no compress
    // call ever rode it → hard fault, even though this session hosts residue.
    assert.throws(
        () => turn(st, sid, [M("u1", "u"), M("post02", "another request")]),
        (err: unknown) => err instanceof EgressInvariantFaultError && /disappeared from the view/.test(err.message),
    );
});

/**
 * #8439 NEGATIVE 3: a store WITHOUT the probe keeps the pre-#8439 exemption
 * set — the residue retirement then faults LOUD (degradation is explicit,
 * never a silent skip of the invariant).
 */
test("#8439-neg3: a store without the flow probe degrades loud (residue still faults)", { timeout: 60_000 }, () => {
    const real = openStore();
    const sid = "s-residue-noprobe";
    turn(real, sid, [
        M("u1", "u"),
        M("cx000001", "thinking…"),
        compressCall("cx000001", 1, "call_cx"),
        compressReceipt("rcpt00001", "call_cx"),
        M("post01", "next request"),
    ]);
    turn(real, sid, [M("u1", "u"), M("cx000001", "thinking…"), M("post01", "next request"), M("post02", "another request")]);
    // An explicit delegation shim WITHOUT egressCompressCallRecorded (the
    // optional-method contract: a store that cannot answer keeps the old set).
    const shim: EgressOpLogStore = {
        egressAppendTurn: (s, ops, baseSeq, nowMs) => real.egressAppendTurn(s, ops, baseSeq, nowMs),
        egressStateView: (s) => real.egressStateView(s),
        egressStateViewAt: (s, q) => real.egressStateViewAt(s, q),
        egressStateMaxSeq: (s) => real.egressStateMaxSeq(s),
        egressStateMaxRid: (s) => real.egressStateMaxRid!(s),
        egressFlowWalkBack: (s) => real.egressFlowWalkBack(s),
        egressStateTruncateAfter: (s, q) => real.egressStateTruncateAfter(s, q),
    };
    assert.equal(shim.egressCompressCallRecorded, undefined, "the shim has no probe");
    assert.throws(
        () =>
            recordEgressTurn({
                store: shim,
                sessionId: sid,
                prev: shim.egressStateView(sid),
                baseSeq: shim.egressStateMaxSeq(sid),
                conversation: [M("u1", "u"), M("post01", "next request"), M("post02", "another request")],
                systemText: "SYS",
                nowMs: (now += 1_000),
                armed: true,
            }),
        (err: unknown) => err instanceof EgressInvariantFaultError && /disappeared from the view/.test(err.message),
    );
});

/**
 * #8439 UNIT: the flow probe itself — element-scoped, dialect-aware (bare
 * "compress" + the MCP lanes' mcp__<server>__compress), and blind to
 * non-compress tool calls.
 */
test("#8439-unit: egressCompressCallRecorded is element-scoped and dialect-aware", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-probe-unit";
    turn(st, sid, [
        M("u1", "u"),
        M("cx000002", "thinking…"),
        compressCall("cx000002", 1, "call_c2", "mcp__bili__compress"),
        compressReceipt("rcpt00002", "call_c2"),
        { id: "bash01", role: "assistant", contentType: "tool-call", text: "run it", toolCallId: "call_b1", toolName: "bash" } as unknown as EgressSourceMsg,
        M("post01", "next request"),
    ]);
    const probe = (msgid: string) => st.egressCompressCallRecorded!(sid, msgid);
    assert.equal(probe("cx000002"), true, "mcp__bili__compress counts (the MCP dialect)");
    assert.equal(probe("rcpt00002"), false, "the receipt's own element has no compress call row");
    assert.equal(probe("bash01"), false, "a plain bash call is not a compress exchange");
    assert.equal(probe("u1"), false, "a user message has no call row");
    assert.equal(probe("cx000001"), false, "an element from another session is invisible");
});

/**
 * #8439 DEDUP: the residue warn is once-per-element — a SECOND retirement of
 * the same element's residue (the client re-sends the head, then trims it
 * again; the #8402 re-insert shape) must NOT re-log the warn. The exemption
 * itself still fires both times (the probe is the gate, not the log); only the
 * log is deduplicated. A distinct element in the same session still warns.
 */
test("#8439-dedup: the residue warn is once-per-element across two retirements", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-dedup";
    // T1: the split compress element + a trailing user message (never a suffix).
    turn(st, sid, [
        M("u1", "u"),
        M("cx000003", "thinking…"),
        compressCall("cx000003", 1, "call_c3"),
        compressReceipt("rcpt00003", "call_c3"),
        M("post01", "next request"),
    ]);
    // T2: the fold materialized; call + receipt retire (compress-exchange
    // exemption), the head survives head-only.
    turn(st, sid, [
        M("u1", "u"),
        M("cx000003", "thinking…"),
        M("post01", "next request"),
        M("post02", "another request"),
    ]);
    // Capture from here: T3 = first residue retirement (the warn fires once),
    // T4 = the client re-sends the head (#8402 re-insert shape), T5 = the head
    // retires AGAIN (the warn must not re-log).
    const logs: string[] = [];
    setLogCapture((lvl, m) => { logs.push(m); });
    try {
        turn(st, sid, [M("u1", "u"), M("post01", "next request"), M("post02", "another request")]);
        turn(st, sid, [M("u1", "u"), M("cx000003", "thinking…"), M("post01", "next request"), M("post02", "another request")]);
        turn(st, sid, [M("u1", "u"), M("post01", "next request"), M("post02", "another request")]);
    } finally {
        setLogCapture(null);
    }
    const residueWarns = logs.filter((m) => /residue of a compress exchange the kernel hid earlier/.test(m));
    assert.equal(residueWarns.length, 1, "the residue warn fires exactly once across two retirements of the same element");
    // Both retirements were exempt (no turn threw): the exemption fired twice,
    // the log fired once.
});
