// #9036 egress-plane wire anchor — the regression suite.
//
// The incremental probe's fork anchor used to be the LAST value-start
// dir="res" ACP tag, and res tags are minted for TEXT rows only. A reply that
// ends on a tool-call / reasoning part left the anchor stuck on the last TEXT
// row while the ledger carried newer rows — every resend 500'd on the
// stale-anchor guard (or degraded to a full re-parse with no text at all).
// The wire anchor rides at the END of every booked reply and names the row
// save() JUST booked (ANY content type), so the probe forks at the ledger's
// real last row.
//
// Covers: the anchor codec (render/scan/resolve, strict forms, fail-closed),
// the probe's anchor-only fork point (the res-tag fallback is retired — rule 0;
// an un-anchored res tag is ignored), the JSON non-streaming append, the handoff-reply anchorTag
// (last booked row, ANY content type), and the kernel loop's wire order
// (anchor between the reply body and the upstream's terminal [DONE]).

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { acpTag, indexToRef } from "acp-kernel";
import type { Config, CoreMessage } from "acp-kernel";
import { createCore, createInitialState } from "acp-kernel";
import {
    ANCHOR_CLOSE,
    ANCHOR_OPEN,
    renderAnchorTag,
    scanAnchorTags,
} from "../src/server/egress-anchor.ts";
import { resolveLastAnchor } from "../src/server/body-stream.ts";
import { stripRawStage } from "../src/marker/engine.ts";
import {
    probeIncrResend,
    tryAssembleIncrView,
    type IncrGate,
} from "../src/server/egress-incremental.ts";
import { appendAnchorToWire } from "../src/server/acp-tag-wire.ts";
import { createHandoffReply } from "../src/server/handoff-response.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { recordEgressTurn, type EgressOpLogStore, type EgressSourceMsg } from "../src/storage/egress-record.ts";
import { planEgressTurn } from "../src/server/egress-turn-planner.ts";;
import { registerEgressPending, type EgressPendingTurn } from "../src/server/egress-pending.ts";
import { runCompressLoop, createOpenaiAdapter } from "../src/loop/index.ts";
import { buildCompressSystemPrompt } from "../src/compress-tool.ts";
import type { Session } from "../src/session.ts";
import type { HandoffReply } from "../src/server/handoff-response.ts";

// hermetic env — same contract as tests/egress-deferred-booking-8970.test.ts
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-egress-anchor-9036-"));
process.env.BILI_CONFIG_FILE = path.join(dir, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_TEST_FORCE_FULL_DDL = "1";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
process.env.BILI_PERSIST_ZSTD = "0";

type Proto = "openai" | "anthropic" | "google" | "responses";

// --- body builders (same shapes as tests/egress-incremental.test.ts) --------

function resContent(rid: number, text: string, tokens = 1): string {
    return acpTag(indexToRef(rid), tokens, "assistant", undefined, "res") + "\n" + text;
}
function openaiBody(messages: unknown[], extra: Record<string, unknown> = {}): string {
    return JSON.stringify({ model: "test-model", messages, ...extra });
}
const baseGate = (over: Partial<IncrGate> = {}): IncrGate => ({
    protocol: "openai",
    hasIdentity: true,
    pfOwned: false,
    responsesCompact: false,
    ...over,
});

// ─── A. the anchor codec ────────────────────────────────────────────────────

test("anchor: render/scan round-trip, strict rendered form only", () => {
    const tag = renderAnchorTag(7);
    assert.equal(tag, '<bili-anchor rid="7"></bili-anchor>');
    assert.equal(ANCHOR_OPEN, "<bili-anchor");
    assert.equal(ANCHOR_CLOSE, "</bili-anchor>");
    const found = scanAnchorTags('prefix ' + tag + ' suffix');
    assert.deepEqual(found, [{ rid: 7, pos: 7 }]);
    // multiple anchors, in body order
    const two = scanAnchorTags(tag + ' mid ' + renderAnchorTag(9));
    assert.deepEqual(two.map((a) => a.rid), [7, 9]);
    // foreign / malformed forms are plain text — never anchors
    assert.deepEqual(scanAnchorTags('<bili-anchor rid="abc"></bili-anchor>'), [], "non-numeric rid");
    assert.deepEqual(scanAnchorTags('<bili-anchor rid="0"></bili-anchor>'), [], "rid 0 is not a ledger row");
    assert.deepEqual(scanAnchorTags('<bili-anchor rid="-1"></bili-anchor>'), [], "negative rid");
    assert.deepEqual(scanAnchorTags('<bili-anchor></bili-anchor>'), [], "no attrs");
    assert.deepEqual(scanAnchorTags('<bili-anchor rid="7" extra="1"></bili-anchor>'), [], "extra attrs");
    assert.deepEqual(scanAnchorTags('<bili-anchor rid="7"> body </bili-anchor>'), [], "close tag must be adjacent");
    assert.deepEqual(scanAnchorTags('<bili-anchor rid="7">'), [], "no close tag at all");
    assert.deepEqual(scanAnchorTags('<bili-anchor rid="7" >' + ANCHOR_CLOSE), [], "whitespace before '>' is not the rendered form");
    // a 64+-byte attrs run is a foreign fragment
    assert.deepEqual(scanAnchorTags('<bili-anchor ' + 'x'.repeat(70) + '></bili-anchor>'), [], "oversized attrs");
});

test("anchor: JSON-escaped quotes inside a string value scan like the wire form", () => {
    // Inside a JSON string value the quotes are escaped (wire form).
    // scanAnchorTags accepts both the wire-escaped and raw quote forms.
    const escaped = '<bili-anchor rid=\\"12\\"></bili-anchor>';
    const found = scanAnchorTags(escaped);
    assert.deepEqual(found.map((a) => a.rid), [12]);
});

// ─── B. the streaming resolver (fail-closed) ────────────────────────────────

test("resolveLastAnchor: only the LAST candidate is inspected; malformed/short reads fail closed", () => {
    const tag = renderAnchorTag(5);
    const bytes = Buffer.from('x'.repeat(10) + tag);
    const read = (off: number, len: number) => bytes.subarray(off, Math.min(off + len, bytes.length));
    // no candidates => no anchors (the probe returns null -> full parse; the res-tag fork is retired)
    assert.deepEqual(resolveLastAnchor([], bytes.length, read), []);
    // well-formed single anchor
    assert.deepEqual(resolveLastAnchor([10], bytes.length, read), [{ rid: 5, pos: 10 }]);
    // only the LAST candidate matters: an earlier well-formed anchor plus a
    // malformed last one => the malformed one wins the inspection => []
    {
        const b = Buffer.from(renderAnchorTag(3) + '<bili-anchor rid="x"></bili-anchor>');
        const read2 = (off: number, len: number) => b.subarray(off, Math.min(off + len, b.length));
        assert.deepEqual(resolveLastAnchor([0, renderAnchorTag(3).length], b.length, read2), [],
            "the malformed LAST candidate decides — the earlier well-formed one is never inspected");
        assert.deepEqual(resolveLastAnchor([0], b.length, read2), [{ rid: 3, pos: 0 }],
            "with only the well-formed candidate, it resolves");
    }
    // discarded window (readWindow null) => fail closed => null
    assert.equal(resolveLastAnchor([10], bytes.length, () => null), null);
    // short read => fail closed
    assert.equal(resolveLastAnchor([10], bytes.length, (off, len) => bytes.subarray(off, Math.min(off + 3, bytes.length))), null);
    // window-limited with no '>' inside the window => null (attrs may extend past)
    const big = Buffer.concat([Buffer.from('<bili-anchor rid="1"'), Buffer.alloc(9000, 0x20), Buffer.from('"></bili-anchor>')]);
    const bigRead = (off: number, len: number) => big.subarray(off, Math.min(off + len, big.length));
    assert.equal(resolveLastAnchor([0], big.length, bigRead), null, "no '>' within the 8KiB window => cannot prove");
    // whole-remainder read with no '>' => definitively not the anchor form => []
    const short = Buffer.from('<bili-anchor rid="1" tail text without gt');
    assert.deepEqual(resolveLastAnchor([0], short.length, (off, len) => short.subarray(off, Math.min(off + len, short.length))), []);
    // rid 0 => not a ledger row => []
    const zero = Buffer.from(renderAnchorTag(0));
    assert.deepEqual(resolveLastAnchor([0], zero.length, (off, len) => zero.subarray(off, Math.min(off + len, zero.length))), []);
});

// ─── C. the probe: anchor vs res-tag candidate choice ───────────────────────

test("probe: a tool-call ending anchors on the wire anchor, not the stale text res tag (#9036 core)", () => {
    // The previous turn replied text + a REAL tool call. The ledger booked two
    // res rows (text rid 2, tool-call rid 5) but only the TEXT row ever got a
    // value-start res wire tag. The client echoes the reply with the anchor
    // (rid 5, minted at save()) appended to the assistant text.
    const body = openaiBody([
        { role: "user", content: "hello" },
        { role: "assistant", content: resContent(2, "let me look") + renderAnchorTag(5) },
        { role: "user", content: "tool result" },
    ]);
    const r = probeIncrResend({ gate: baseGate(), bodyText: body, gateOn: true });
    assert.ok(r !== null, "hit expected");
    assert.equal(r.hit.anchorRid, 5, "the anchor (the ledger's real last row) wins over the stale text res tag (rid 2)");
    assert.equal(r.hit.anchorIndex, 1);
    assert.equal(r.hit.total, 3);
});

test("probe: a pure anchor body (no res tag anywhere) arms on the anchor", () => {
    // A reply that carried NO text at all (tool-call only) never minted a res
    // tag — master degraded these to a full re-parse. The anchor alone arms.
    const body = openaiBody([
        { role: "user", content: "hello" },
        { role: "assistant", content: renderAnchorTag(5) },
        { role: "user", content: "tool result" },
    ]);
    const r = probeIncrResend({ gate: baseGate(), bodyText: body, gateOn: true });
    assert.ok(r !== null);
    assert.equal(r.hit.anchorRid, 5);
    assert.equal(r.hit.anchorIndex, 1);
});

test("probe: a LATER un-anchored res tag is IGNORED — the probe forks at the anchor (rule 0: the interrupted-partial edge is discarded, the client re-sends)", () => {
    // An interrupted turn's partial row was NEVER booked (deferred booking failed
    // => the row is discarded and the client re-sends on the next request). Its
    // wire res tag carries NO anchor; the probe ignores it and forks at the last
    // real anchor. The res-tag fallback that used to fork here is retired — rule 0
    // (no fallback for a fallback: it buries deep, hard-to-surface bugs).
    const body = openaiBody([
        { role: "user", content: "hello" },
        { role: "assistant", content: "older reply" + renderAnchorTag(3) },
        { role: "user", content: "again" },
        { role: "assistant", content: resContent(7, "partial") },
    ]);
    const r = probeIncrResend({ gate: baseGate(), bodyText: body, gateOn: true });
    assert.ok(r !== null);
    assert.equal(r.hit.anchorRid, 3, "the probe forks at the anchor; an un-anchored res tag is ignored");
    assert.equal(r.hit.anchorIndex, 1);
});

test("probe(#9496): a res tag with NO anchor anywhere -> an anchor-lost fork hit; the ledger rules the full parse (#9496 supersedes the retired res-tag fallback)", () => {
    // #9496 requirement 2: a no-anchor request must NOT be read at the probe as
    // "fresh session -> full parse". The probe now forks on the last model-reply
    // element (an anchor-lost hit) and the LEDGER decides: an issued anchor
    // (lastAnchorRid) makes it a true anchor-loss (assemble the delta); no issued
    // anchor (undefined) is a bootstrap / fresh / id-reused session -> the caller
    // full-parses (the first-booking ruling). This preserves the END-TO-END
    // outcome the old "probe -> null" guard pinned for the first-turn /
    // interrupted case (a partial row that booked its res tag but never minted
    // an anchor) -- the decision just moved from the probe (which has no ledger
    // access) to tryAssembleIncrView (which does). The discarded partial row is
    // NEVER wrongly assembled: with no issued anchor the ledger returns undefined.
    const body = openaiBody([
        { role: "user", content: "hello" },
        { role: "assistant", content: resContent(7, "partial") },
        { role: "user", content: "third" },
    ]);
    const r = probeIncrResend({ gate: baseGate(), bodyText: body, gateOn: true });
    assert.ok(r !== null, "#9496: the probe forks on the last model reply (anchor-lost)");
    assert.equal(r.hit.anchorLost, true);
    assert.equal(r.hit.anchorLostRid, 7, "the fork element's res tag names its rid");
    // The regression guard's INTENT is preserved end-to-end: with no issued
    // anchor for the session, the ledger rules this a bootstrap -> full parse,
    // never a wrong assemble of the discarded partial row.
    const v = tryAssembleIncrView({
        incrHit: r.hit, isReprepare: false, internalFallback: false,
        st: { egressStateView: () => [] } as unknown as EgressOpLogStore,
        sessionId: "s", log: () => {}, lastAnchorRid: undefined,
    });
    assert.equal(v, undefined, "no issued anchor -> full parse (the first-turn / interrupted ruling is preserved)");
});

test("probe: anchor quotes are LOUDLY rejected by the same uniqueness + role gates as res tags (#9072-H1)", () => {
    // (a) the model quoted the anchor verbatim into a later USER message —
    //     two anchors with the same rid => ambiguous => reject.
    const dup = openaiBody([
        { role: "user", content: "hello" },
        { role: "assistant", content: "reply" + renderAnchorTag(5) },
        { role: "user", content: "quoting " + renderAnchorTag(5) + " verbatim" },
        { role: "user", content: "third" },
    ]);
    // #9072-H1: ambiguous cut point = throw (loud 500), never a silent full
    // parse of a body that may carry a ledger-only prefix.
    assert.throws(() => probeIncrResend({ gate: baseGate(), bodyText: dup, gateOn: true }),
        /ambiguous cut point/,
        "a duplicated anchor rid (the real reply + a quote) is ambiguous -> loud reject (#9072-H1)");
    // (b) the LAST anchor sits on a non-assistant element => reject.
    const roleBad = openaiBody([
        { role: "user", content: "hello" },
        { role: "user", content: "a tool result quoting " + renderAnchorTag(5) },
        { role: "user", content: "third" },
    ]);
    // #9072-H1: an unusable fork point is a loud reject, not a silent degrade.
    assert.throws(() => probeIncrResend({ gate: baseGate(), bodyText: roleBad, gateOn: true }),
        /non-server-reply element/,
        "the anchored element must BE the server reply (assistant), not a user quote (#9072-H1)");
});

test("probe: no anchor AND no res tag -> null (legacy full parse, unchanged)", () => {
    const body = openaiBody([
        { role: "user", content: "hello" },
        { role: "user", content: "third" },
    ]);
    assert.equal(probeIncrResend({ gate: baseGate(), bodyText: body, gateOn: true }), null);
});

test("probe: the anchor works on every wire protocol (google model role / anthropic+responses assistant)", () => {
    const google = JSON.stringify({ model: "test-model", contents: [
        { role: "user", parts: [{ text: "hello" }] },
        { role: "model", parts: [{ text: "reply" + renderAnchorTag(5) }] },
        { role: "user", parts: [{ text: "tool result" }] },
    ] });
    const rg = probeIncrResend({ gate: baseGate({ protocol: "google" }), bodyText: google, gateOn: true });
    assert.ok(rg !== null);
    assert.equal(rg.hit.anchorRid, 5);
    const anthropic = JSON.stringify({ model: "test-model", max_tokens: 64, messages: [
        { role: "user", content: [{ type: "text", text: "hello" }] },
        { role: "assistant", content: [{ type: "text", text: "reply" + renderAnchorTag(5) }] },
        { role: "user", content: [{ type: "text", text: "tool result" }] },
    ] });
    const ra = probeIncrResend({ gate: baseGate({ protocol: "anthropic" }), bodyText: anthropic, gateOn: true });
    assert.ok(ra !== null);
    assert.equal(ra.hit.anchorRid, 5);
    const responses = JSON.stringify({ model: "test-model", input: [
        { role: "user", content: "hello" },
        { role: "assistant", content: "reply" + renderAnchorTag(5) },
        { role: "user", content: "tool result" },
    ] });
    const rr = probeIncrResend({ gate: baseGate({ protocol: "responses" }), bodyText: responses, gateOn: true });
    assert.ok(rr !== null);
    assert.equal(rr.hit.anchorRid, 5);
});

// ─── D. the JSON non-streaming append ───────────────────────────────────────

test("appendAnchorToWire: openai — the anchor rides reasoning_content (#9470), never the text content", () => {
    const anchor = renderAnchorTag(5);
    const strJson = { choices: [{ message: { role: "assistant", content: "hi" } }] };
    assert.equal(appendAnchorToWire(strJson, "openai", anchor), true);
    assert.equal((strJson.choices[0] as any).message.content, "hi", "text content untouched");
    assert.equal((strJson.choices[0] as any).message.reasoning_content, anchor);
    // A tool-call-only reply carries content:null — the anchor must still
    // ride, or the next turn's probe has no fork point and 500s on the
    // stale-anchor guard (the exact #9036 failure). #9470: it rides
    // reasoning_content (null/absent -> string is valid on the wire).
    const nullJson = { choices: [{ message: { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "f", arguments: "{}" } }] } }] };
    assert.equal(appendAnchorToWire(nullJson, "openai", anchor), true);
    assert.equal((nullJson.choices[0] as any).message.content, null, "content stays null");
    assert.equal((nullJson.choices[0] as any).message.reasoning_content, anchor);
    // An existing reasoning_content accumulates.
    const rcJson = { choices: [{ message: { role: "assistant", content: "hi", reasoning_content: "think" } }] };
    assert.equal(appendAnchorToWire(rcJson, "openai", anchor), true);
    assert.equal((rcJson.choices[0] as any).message.reasoning_content, "think" + anchor);
    const arrJson = { choices: [{ message: { role: "assistant", content: [{ type: "text", text: "hi" }] } }] };
    assert.equal(appendAnchorToWire(arrJson, "openai", anchor), true);
    assert.deepEqual((arrJson.choices[0] as any).message.content, [{ type: "text", text: "hi" }], "content array untouched");
    assert.equal((arrJson.choices[0] as any).message.reasoning_content, anchor);
    assert.equal(appendAnchorToWire({}, "openai", anchor), false, "no choices => no-op");
});

test("appendAnchorToWire: anthropic / responses / google / unknown — reasoning carriers (#9470)", () => {
    const anchor = renderAnchorTag(5);
    const anth = { content: [{ type: "text", text: "hi" }] };
    assert.equal(appendAnchorToWire(anth, "anthropic", anchor), true);
    assert.deepEqual(anth.content, [{ type: "text", text: "hi" }, { type: "thinking", thinking: anchor }], "unsigned thinking block");
    assert.equal(appendAnchorToWire({ role: "assistant" }, "anthropic", anchor), false, "no content array => no-op");
    const resp = { output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "hi" }] }] };
    assert.equal(appendAnchorToWire(resp, "responses", anchor), true);
    const item = (resp.output as any[])[1];
    assert.equal(item.type, "reasoning");
    assert.match(item.id, /^rs_bili-anchor_\d+$/, "provider-shaped rs_ id prefix");
    assert.deepEqual(item.summary, [{ type: "summary_text", text: anchor }]);
    const google = { candidates: [{ content: { role: "model", parts: [{ text: "hi" }] } }] };
    assert.equal(appendAnchorToWire(google, "google", anchor), true);
    assert.deepEqual((google.candidates[0] as any).content.parts, [{ text: "hi" }, { text: anchor, thought: true }], "unsigned thought part");
    assert.equal(appendAnchorToWire({ model: "x" }, "google", anchor), false, "no candidates => no-op");
    assert.equal(appendAnchorToWire({}, "unknown-protocol", anchor), false);
});

// ─── E. the handoff reply's anchorTag (last booked row, ANY content type) ───

function makeSession(sid: string): Session {
    return {
        id: sid,
        stats: { requests: 1 },
        metadata: {},
        blockContents: new Map(),
    } as unknown as Session;
}

const M = (id: string, text: string, role = "user"): EgressSourceMsg =>
    ({ id, role, contentType: "text", text }) as EgressSourceMsg;

/** One prepare-phase turn: recordEgressTurn with deferTo — the req batch is
 *  buffered, NOTHING lands in the flow; save() flushes it atomically with the
 *  res rows (the #8970 deferred contract, same harness as
 *  tests/egress-deferred-booking-8970.test.ts). The immediate path books
 *  nothing on an empty store (the capture loop is guarded by a non-empty
 *  view), so the anchor tests must go through a real pending turn. */
function prepareTurn(
    st: EgressOpLogStore,
    sid: string,
    conversation: EgressSourceMsg[],
    tailKey: string,
    nowMs: number,
): EgressPendingTurn {
    let handle: EgressPendingTurn | undefined;
    recordEgressTurn(planEgressTurn({
        store: st,
        sessionId: sid,
        prev: undefined,
        conversation,
        systemText: "SYS",
        nowMs,
        deferTo: (batch) => {
            handle = registerEgressPending(sid, batch, tailKey);
        },
    }));
    assert.ok(handle !== undefined, "deferTo fired — the batch is buffered as pending");
    return handle!;
}

test("anchorTag: a text reply anchors on the text row; a tool-call ending anchors on the TOOL-CALL row", { timeout: 60_000 }, () => {
    const store = new SessionStore({ dir: path.join(dir, "s1"), enabled: true, debounceMs: 15 });
    _setStoreForTest(store);
    const st = store.egressOpLogStore()!;
    assert.ok(st, "unified egress op-log store present");

    // text-only reply: one booked row, the anchor names it
    const sessionA = makeSession("sess-anchor-9036-text");
    const handleA = prepareTurn(st, sessionA.id, [M("m1", "hi")], "tail-a", 1000);
    const replyA = createHandoffReply(sessionA, () => true, "openai", handleA);
    assert.equal(replyA.anchorTag(), null, "nothing booked yet => no anchor");
    replyA.append("0", "text", "hello world");
    const captureRidA = replyA.save();
    assert.ok(captureRidA !== null);
    assert.equal(replyA.anchorTag(), renderAnchorTag(captureRidA!), "the anchor names the booked res row");
    // and the booked row really is the ledger's last res row
    const viewA = st.egressStateView(sessionA.id);
    const lastResA = viewA.filter((r) => r.direction === "res").at(-1)!;
    // the row's rid field is what the probe compares against (bytes.id is the
    // row's identity form — rN for text/reasoning rows, a canonical h_ hash
    // for tool rows; the anchor names the NUMERIC rid, uniformly).
    assert.equal(replyA.anchorTag(), renderAnchorTag(lastResA.rid!));

    // tool-call ending (the #9036 shape): text + a tool-call part. The ledger
    // books TWO rows; the anchor must name the LAST one (the tool-call row),
    // which no res wire tag ever covered.
    const sessionB = makeSession("sess-anchor-9036-tool");
    const handleB = prepareTurn(st, sessionB.id, [M("m2", "look")], "tail-b", 1000);
    const replyB = createHandoffReply(sessionB, () => true, "openai", handleB);
    replyB.append("0", "text", "let me look");
    replyB.tool("1", "my_tool", "call_1", "{}");
    replyB.save();
    const viewB = st.egressStateView(sessionB.id);
    const resRowsB = viewB.filter((r) => r.direction === "res");
    assert.ok(resRowsB.length >= 2, "text + tool-call booked two res rows");
    const lastB = resRowsB.at(-1)!;
    const lastRidB = lastB.rid!;
    assert.equal(replyB.anchorTag(), renderAnchorTag(lastRidB), "the anchor names the LAST booked row — the tool-call row, not the text row");
    assert.notEqual(lastRidB, captureRidA);

    store.closeQuietly();
});

test("anchorTag: a reasoning ending anchors on the REASONING row — no res tag ever covered it", { timeout: 60_000 }, () => {
    const store = new SessionStore({ dir: path.join(dir, "s3"), enabled: true, debounceMs: 15 });
    _setStoreForTest(store);
    const st = store.egressOpLogStore()!;
    assert.ok(st, "unified egress op-log store present");

    // The issue title says the reply ends on a tool-call OR thinking part. A
    // reasoning-only ending books a res row like any other part, but no res
    // wire tag ever covered reasoning (only text gets value-start res tags) —
    // the anchor is the only thing that can name it.
    const session = makeSession("sess-anchor-9036-reasoning");
    const handle = prepareTurn(st, session.id, [M("m3", "think")], "tail-c", 1000);
    const reply = createHandoffReply(session, () => true, "openai", handle);
    reply.append("0", "reasoning", "the user wants X — let me weigh the tradeoffs");
    const captureRid = reply.save();
    assert.ok(captureRid !== null, "a reasoning-only reply books a row");
    const view = st.egressStateView(session.id);
    const resRows = view.filter((r) => r.direction === "res");
    assert.ok(resRows.length >= 1, "reasoning part booked a res row");
    const last = resRows.at(-1)!;
    const lastRid = last.rid!;
    assert.equal(reply.anchorTag(), renderAnchorTag(lastRid), "the anchor names the reasoning row — the last booked row");
    assert.equal(reply.anchorTag(), renderAnchorTag(captureRid!), "and it equals the save() capture rid");

    store.closeQuietly();
});

test("anchorTag: a [reasoning, text] deferred reply anchors on the LEDGER-LAST row (the early text row), not the last booked (review B-1)", { timeout: 60_000 }, () => {
    const store = new SessionStore({ dir: path.join(dir, "s4"), enabled: true, debounceMs: 15 });
    _setStoreForTest(store);
    const st = store.egressOpLogStore()!;
    assert.ok(st, "unified egress op-log store present");

    // The thinking model's standard shape: reasoning streams first, text after.
    // The first TEXT chunk mints the early (cited) row. The capture loop books
    // the early text row FIRST (speculative rid) and the reasoning part AFTER
    // (beforeRid=earlyRid re-inserts it before the early row: higher rid, lower
    // pos). The ledger's last res row BY POSITION is therefore the early text
    // row — the anchor must name it, or the next turn's probe 500s forever on
    // a stale anchor (review B-1's reproduction).
    const session = makeSession("sess-anchor-9036-rt");
    const handle = prepareTurn(st, session.id, [M("m1", "hi")], "tail-rt", 1000);
    const reply = createHandoffReply(session, () => true, "openai", handle);
    reply.append("0", "reasoning", "weigh the tradeoffs");
    reply.append("1", "text", "the answer");
    const wireTag = reply.mintEarly("1");
    assert.ok(wireTag !== null, "the first text chunk mints the res wire tag");
    reply.save();
    const view = st.egressStateView(session.id);
    const resRows = view.filter((r) => r.direction === "res");
    assert.ok(resRows.length >= 2, "reasoning + text booked two res rows");
    const lastByPos = resRows.at(-1)!;
    assert.equal(reply.anchorTag(), renderAnchorTag(lastByPos.rid!), "the anchor names the ledger's last row by position — the early text row, not the last booked reasoning row");
    // the shape really lands the two rows on distinct rids (otherwise vacuous)
    const reasoningRow = resRows.find((r) => JSON.parse(r.bytes).contentType === "reasoning");
    assert.ok(reasoningRow !== undefined, "the reasoning row is in the ledger");
    assert.notEqual(reasoningRow!.rid, lastByPos.rid!, "reasoning and text landed on distinct rids");
    store.closeQuietly();
});

test("anchorTag: nothing booked (no capture) => no anchor — 有锚 ⟺ 已入账", { timeout: 60_000 }, () => {
    const store = new SessionStore({ dir: path.join(dir, "s2"), enabled: true, debounceMs: 15 });
    _setStoreForTest(store);
    const st = store.egressOpLogStore()!;
    assert.ok(st, "unified egress op-log store present");
    const session = makeSession("sess-anchor-9036-empty");
    const handle = prepareTurn(st, session.id, [M("m4", "hi")], "tail-d", 1000);
    const reply = createHandoffReply(session, () => true, "openai", handle);
    reply.save(); // nothing appended
    assert.equal(reply.anchorTag(), null, "an empty reply books no row => no anchor");
    store.closeQuietly();
});

// ─── F. the kernel loop's wire order (anchor before the terminal frame) ─────

function makeCtx(id: string, reply: HandoffReply): Parameters<typeof runCompressLoop>[1] {
    return {
        core: createCore(),
        config: { modelContextLimit: 200000 } as Config,
        messages: [] as CoreMessage[],
        session: {
            id,
            meta: {},
            stats: { requests: 0, tokensSaved: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, cacheSamples: 0, lastInputTokens: 0, contextTokens: 0, compressCreditTokens: 0},

            metadata: {},
            state: createInitialState(),
            createdAt: Date.now(),
            lastSeen: Date.now(),
            blockContents: new Map(),
            inFlight: 0,
            persisted: false,
        },
        reply,
        log: () => {},
    };
}

function sseFromStrings(parts: string[]): ReadableStream<Uint8Array> {
    const encoder = new TextEncoder();
    let i = 0;
    return new ReadableStream<Uint8Array>({
        pull(controller) {
            if (i >= parts.length) { controller.close(); return; }
            controller.enqueue(encoder.encode(parts[i++]));
        },
    });
}

function mockReply(anchorRid: number | null, calls: { save: number; tool: string[] }): HandoffReply {
    return {
        get discarded() { return false; },
        append() {},
        tool(key: string, toolName: string) { calls.tool.push(toolName); },
        setText() {},
        replace() {},
        discard() {},
        mintEarly: () => null,
        citation: () => null,
        anchorTag: () => (anchorRid === null ? null : renderAnchorTag(anchorRid)),
        foldEarly() {},
        finalizeStream() {},
        save() { calls.save++; },
    } as unknown as HandoffReply;
}

async function drainLoop(ctx: Parameters<typeof runCompressLoop>[1], parts: string[]): Promise<string> {
    const chunks: Buffer[] = [];
    for await (const chunk of runCompressLoop(sseFromStrings(parts), ctx, {}, { url: "http://mock", headers: {} }, createOpenaiAdapter({ model: "gpt" }))) {
        chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString("utf8");
}

const sseChunk = (delta: Record<string, unknown>, finish: string | null): string =>
    "data: " + JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: "gpt", choices: [{ index: 0, delta, finish_reason: finish }] }) + "\n\n";

test("loop wire order: a passthrough tool round books, anchors, THEN replays the upstream's finish + [DONE)", async () => {
    // The upstream round carries a REAL tool call (client-executed): the
    // adapter replays the tool chunks verbatim, yields done{suppressCompletion}
    // BEFORE the finish chunk, and the [DONE] frame after it. The core holds
    // both terminal frames, runs save(), mints the anchor, and replays — so
    // the wire order is: tool chunks … ANCHOR … finish … [DONE]. A frame
    // after [DONE] would never be echoed by the client (the #9036死结).
    const calls = { save: 0, tool: [] as string[] };
    const ctx = makeCtx("loop-anchor-9036-tool", mockReply(5, calls));
    const out = await drainLoop(ctx, [
        sseChunk({ role: "assistant" }, null),
        sseChunk({ content: "let me look" }, null),
        sseChunk({ tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "my_tool", arguments: "" } }] }, null),
        sseChunk({ tool_calls: [{ index: 0, function: { arguments: "{}" } }] }, "tool_calls"),
        "data: [DONE]\n\n",
    ]);
    assert.equal(calls.save, 1, "the clean round saved exactly once");
    assert.deepEqual(calls.tool, ["my_tool"], "the real tool call was captured for the ledger");
    const anchorPos = out.indexOf("bili-anchor");
    const toolPos = out.indexOf("my_tool");
    // The anchor frame (buildContent) carries "finish_reason":null like every
    // content chunk — target the TERMINAL frame's actual value instead.
    const finishPos = out.indexOf('"finish_reason":"tool_calls"');
    const donePos = out.indexOf("[DONE]");
    assert.ok(anchorPos > 0, "the anchor frame is on the wire");
    assert.ok(toolPos < anchorPos, "the upstream's tool chunks ride verbatim BEFORE the anchor");
    assert.ok(anchorPos < finishPos, "the anchor precedes the upstream's finish chunk");
    assert.ok(finishPos < donePos, "the finish chunk precedes [DONE] — the anchor never lands after it");
    // Each frame carries the opening tag once (the closing tag is
    // "</bili-anchor>" — the '<' is followed by '/', so it never matches).
    assert.equal(out.split("<bili-anchor").length - 1, 1, "exactly one anchor frame per booked round");
});

test("loop wire order: a text-only round anchors before the synthesized completion", async () => {
    const calls = { save: 0, tool: [] as string[] };
    const ctx = makeCtx("loop-anchor-9036-text", mockReply(2, calls));
    const out = await drainLoop(ctx, [
        sseChunk({ role: "assistant" }, null),
        sseChunk({ content: "hello" }, null),
        sseChunk({}, "stop"),
        "data: [DONE]\n\n",
    ]);
    assert.equal(calls.save, 1);
    const anchorPos = out.indexOf("bili-anchor");
    const finishPos = out.indexOf('"finish_reason":"stop"');
    const donePos = out.indexOf("[DONE]");
    assert.ok(anchorPos > 0);
    assert.ok(anchorPos < finishPos, "the anchor precedes the completion frame");
    assert.ok(finishPos < donePos);
});

test("loop wire channel: the anchor frame rides delta.reasoning_content — never a text delta (#9470)", async () => {
    // #9470: the anchor moved from the text channel to the reasoning channel
    // (OpenCode folds reasoning, so the anchor no longer interleaves with the
    // tool-call grouping). The wire-order invariants are unchanged: after
    // save(), before the terminal frame.
    const calls = { save: 0, tool: [] as string[] };
    const ctx = makeCtx("loop-anchor-9470-channel", mockReply(5, calls));
    const out = await drainLoop(ctx, [
        sseChunk({ role: "assistant" }, null),
        sseChunk({ content: "hello" }, null),
        sseChunk({}, "stop"),
        "data: [DONE]\n\n",
    ]);
    assert.equal(calls.save, 1);
    let anchorFrames = 0;
    for (const line of out.split("\n")) {
        if (!line.startsWith("data: ") || !line.includes("bili-anchor")) continue;
        const parsed = JSON.parse(line.slice(6));
        const c0 = parsed.choices?.[0];
        assert.ok(c0, "the anchor rides a chat.completion.chunk");
        assert.equal(c0.delta?.reasoning_content, renderAnchorTag(5), "the anchor rides delta.reasoning_content (#9470)");
        assert.equal(c0.delta?.content, undefined, "no text delta carries the anchor");
        anchorFrames++;
    }
    assert.equal(anchorFrames, 1, "exactly one anchor frame per booked round");
    const anchorPos = out.indexOf("bili-anchor");
    const donePos = out.indexOf("[DONE]");
    assert.ok(anchorPos > 0 && anchorPos < donePos, "the anchor still precedes [DONE]");
});

test("loop wire order: an anchor-less reply (nothing booked) streams exactly as master", async () => {
    const calls = { save: 0, tool: [] as string[] };
    const ctx = makeCtx("loop-anchor-9036-none", mockReply(null, calls));
    const out = await drainLoop(ctx, [
        sseChunk({ role: "assistant" }, null),
        sseChunk({ content: "hello" }, null),
        sseChunk({}, "stop"),
        "data: [DONE]\n\n",
    ]);
    assert.equal(out.includes("bili-anchor"), false, "no booked row => no anchor frame");
    const finishPos = out.indexOf('"finish_reason":"stop"');
    assert.ok(finishPos > 0, "the completion still rides");
});

test("full-parse ingress: stripRawStage removes a booked anchor and leaves look-alikes byte-intact (#9036)", () => {
    // The anchor rides at the END of a booked reply, so the NEXT turn echoes it
    // back inside the request body. On the full-parse path that body is decoded
    // and handed to the model, so the anchor must be stripped before it rides
    // (issue #9036: the anchor must 到不了模型 -- unconditionally). The incremental
    // path never decodes the anchor (it sits in the pre-anchor prefix), so only
    // this path needs the strip. Look-alikes (extra attrs / broken / unclosed)
    // ride byte-intact: the stripper is strict by design, and the probe's
    // role+uniqueness gates fail-closed on anything the stripper does not eat.
    {
        const body = { messages: [{ role: "assistant", content: `hello world${renderAnchorTag(7)}` }] };
        stripRawStage(body, "anthropic");
        assert.equal(body.messages[0].content, "hello world", "booked anchor stripped from assistant content");
    }
    {
        const look = `<bili-anchor rid="7" extra="1"></bili-anchor>`;
        const broken = `<bili-anchor rid=7>`;
        const unclosed = `<bili-anchor rid="8">`;
        const body = { messages: [{ role: "assistant", content: `${look} ${broken} ${unclosed}` }] };
        stripRawStage(body, "anthropic");
        assert.equal(body.messages[0].content, `${look} ${broken} ${unclosed}`, "look-alike anchors ride byte-intact");
    }
});
