import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Readable } from "node:stream";
import { gzipSync, brotliCompressSync } from "node:zlib";
import { acpTag, indexToRef } from "acp-kernel";
import type { BiliMessage } from "acp-kernel/wire";
import {
    streamReadBody,
    scanStreamed,
    probeStreamedBody,
    type StreamedBody,
} from "../src/server/body-stream.ts";
import {
    probeIncrResend,
    tryAssembleIncrView,
    DiscardedBodyError,
    IncrementalResendError,
    type IncrGate,
} from "../src/server/egress-incremental.ts";
import { renderAnchorTag } from "../src/server/egress-anchor.ts";
import { imageTokensInRawBody } from "../src/image-tokens.ts";
import { openSqliteDatabase } from "../src/storage/driver.ts";
import { migrateSchema } from "../src/storage/schema.ts";
import { egressAppendTurn, egressStateRead } from "../src/storage/egress-state.ts";
import { recordEgressTurnSafely } from "../src/server/egress-lane-io.ts";
import type { EgressOpLogStore } from "../src/storage/egress-record.ts";
import type { WireProtocol } from "../src/util.ts";

// Production default is ON (owner ruling 2026-12-09); the env var is read at
// CALL time (knobs.ts egressPlaneGateOn), so setting it here is enough. A bare
// local checkout may have the plane disabled in its config file (pre-existing:
// tests/body-stream-e2e.test.ts fails 5/6 locally for the same reason; CI is
// green there). node --test runs one process per file, so this cannot leak.
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";

const NL = String.fromCharCode(10);

const resContent = (rid: number, text: string, tokens = 1): string =>
    acpTag(indexToRef(rid), tokens, "assistant", undefined, "res") + NL + text + renderAnchorTag(rid);

const openaiBody = (messages: unknown[], extra: Record<string, unknown> = {}): string =>
    JSON.stringify({ model: "test-model", messages, ...extra });

const baseGate = (over: Partial<IncrGate> = {}): IncrGate => ({
    protocol: "openai",
    pfOwned: false, responsesCompact: false, ...over,
});

const IDENTITY_HEADERS = { "x-claude-code-session-id": "conv-1" };

// The discard engages only on the streamable codings (identity / gzip /
// x-gzip / br); deflate/zstd/multi stay whole-off-heap by operator ruling.
// Chunk size 64KiB so a 1MiB+ lead element actually spans many chunks — with
// the production 3-chunk shape nothing would be droppable at all.
const chunkedReq = (body: string | Buffer, headers: Record<string, string>): any => {
    const buf = typeof body === "string" ? Buffer.from(body, "utf8") : body;
    const chunks: Buffer[] = [];
    for (let i = 0; i < buf.length; i += 65536) chunks.push(buf.subarray(i, Math.min(i + 65536, buf.length)));
    const req = Readable.from(chunks) as any;
    req.headers = headers;
    req.method = "POST";
    req.url = "/v1/chat/completions";
    return req;
};

const streamOnceReq = async (req: any, protocol: WireProtocol = "openai"): Promise<StreamedBody> => {
    const ac = new AbortController();
    return await streamReadBody(protocol, req, { decodingSignal: ac.signal, admission: { observe: () => { /* noop */ } } });
};

// A body that MUST discard: 1MiB+ lead element, then an anchor deep inside.
//   [system, user pad(1MiB), assistant res(7), user third]
//   - chunk 0 pins (E0 system + top-level fields), E1 pad = chunks 1..16,
//   - the tag emits inside E2 (>= the 1MiB size floor) -> activate,
//   - slide target = E2 start -> chunks 1..15 drop (chunk 16 straddles E2,
//     kept whole — over-retention <= 1 chunk).
const discardBody = (): string => openaiBody([
    { role: "system", content: "SYS" },
    { role: "user", content: "x".repeat(1048576) },
    { role: "assistant", content: resContent(7, "world") },
    { role: "user", content: "third" },
]);

const quiet = () => {};

// Real sqlite ledger for the refold fresh-assemble test — fixture shape copied
// from tests/egress-incremental-authority.test.ts.
const openStore = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-discard-refold-"));
    const { db } = openSqliteDatabase(path.join(dir, "index.db"));
    migrateSchema(db);
    const store: EgressOpLogStore = {
        egressAppendTurn: (sid, ops, baseSeq, nowMs) => egressAppendTurn(db, sid, ops, nowMs, { baseSeq }),
        egressStateView: (sid) => egressStateRead(db, sid),
        egressStateMaxSeq: (sid) => (db.prepare("SELECT COALESCE(MAX(op_seq), 0) AS mx FROM egress_flow WHERE session_id = ?").get(sid) as { mx: number }).mx,
        egressStateMaxRid: (sid) => (db.prepare("SELECT COALESCE(MAX(rid), 0) AS mx FROM egress_flow WHERE session_id = ?").get(sid) as { mx: number }).mx,
    };
    return { db, store, dir };
};

const msg = (id: string, role: BiliMessage["role"], text: string, direction?: "req" | "res"): BiliMessage =>
    ({ id, role, contentType: "text", text, ...(direction ? { direction } : {}) } as BiliMessage);

test("openai streaming discard: probe equivalence + windowed reads + fail-closed full reads", async () => {
    const bodyStr = discardBody();
    const streamed = await streamOnceReq(chunkedReq(bodyStr, { ...IDENTITY_HEADERS }));
    assert.equal(streamed.decompressedBytes, Buffer.byteLength(bodyStr), "decSize is the true body size");
    // Discard ENGAGED and bounded: the 1MiB pad element is gone; the retained
    // window (pinned E0/fields + E2 element + crossing chunk + tail) is far
    // below the body.
    assert.ok(streamed.residentBytes < streamed.decompressedBytes / 2, "resident " + streamed.residentBytes + " < half of " + streamed.decompressedBytes);
    assert.equal(streamed.body.discardedBody, true);
    const scan = scanStreamed(streamed);
    assert.ok(scan.view !== null, "scan view");
    const gate = baseGate({  });
    const legacy = probeIncrResend({ gate, bodyText: bodyStr, gateOn: true });
    assert.ok(legacy !== null, "legacy probe arms on the same body");
    const probe = probeStreamedBody(scan, streamed, "openai", gate);
    assert.ok(probe !== null, "streaming probe arms");
    assert.equal(probe!.hit.anchorRid, legacy!.hit.anchorRid);
    assert.equal(probe!.hit.anchorIndex, legacy!.hit.anchorIndex);
    assert.equal(probe!.hit.total, legacy!.hit.total);
    assert.equal(probe!.hit.arrayKey, legacy!.hit.arrayKey);
    assert.equal(probe!.hit.bodySystemText, legacy!.hit.bodySystemText, "systemText survives the discard (pinned leading run)");
    assert.equal(probe!.hit.imageProbeHit, false);
    // Windowed reads: pinned system element, anchor element, tail element.
    const v = scan.view!;
    assert.equal(streamed.body.sliceText(v.messageSpans[0].start, v.messageSpans[0].end), bodyStr.slice(v.messageSpans[0].start, v.messageSpans[0].end), "pinned E0 readable");
    assert.equal(streamed.body.sliceText(v.messageSpans[2].start, v.messageSpans[2].end), bodyStr.slice(v.messageSpans[2].start, v.messageSpans[2].end), "anchor element readable");
    assert.equal(streamed.body.sliceText(v.messageSpans[3].start, v.messageSpans[3].end), bodyStr.slice(v.messageSpans[3].start, v.messageSpans[3].end), "tail element readable");
    // The discarded pad element is GONE: reads fail closed.
    assert.throws(() => streamed.body.sliceText(v.messageSpans[1].start, v.messageSpans[1].end), DiscardedBodyError);
    // Full reads are unavailable once discarded — documented fail-closed class.
    await assert.rejects(streamed.body.fullText(), DiscardedBodyError);
    await assert.rejects(streamed.body.materialize(), DiscardedBodyError);
    assert.equal(await streamed.body.imageReserveText("openai"), "", "no image hit -> empty reserve");
    streamed.dispose();
});

test("gzip streaming discard engages (streamable coding)", async () => {
    const bodyStr = discardBody();
    const raw = chunkedReq(gzipSync(Buffer.from(bodyStr, "utf8")), { ...IDENTITY_HEADERS, "content-encoding": "gzip" });
    const ac = new AbortController();
    const streamed = await streamReadBody("openai", raw as any, { decodingSignal: ac.signal, admission: { observe: () => { /* noop */ } } });
    assert.equal(streamed.decoded, true);
    assert.equal(streamed.decompressedBytes, Buffer.byteLength(bodyStr));
    assert.ok(streamed.residentBytes < streamed.decompressedBytes / 2, "gzip resident " + streamed.residentBytes + " bounded");
    assert.equal(streamed.body.discardedBody, true);
    const scan = scanStreamed(streamed);
    const probe = probeStreamedBody(scan, streamed, "openai", baseGate({  }));
    assert.ok(probe !== null);
    assert.equal(probe!.hit.anchorRid, 7);
    await assert.rejects(streamed.body.fullText(), DiscardedBodyError);
    streamed.dispose();
});

test("br streaming discard engages (streamable coding)", async () => {
    const bodyStr = discardBody();
    const raw = chunkedReq(brotliCompressSync(Buffer.from(bodyStr, "utf8")), { ...IDENTITY_HEADERS, "content-encoding": "br" });
    const ac = new AbortController();
    const streamed = await streamReadBody("openai", raw as any, { decodingSignal: ac.signal, admission: { observe: () => { /* noop */ } } });
    assert.equal(streamed.decoded, true);
    assert.ok(streamed.residentBytes < streamed.decompressedBytes / 2, "br resident " + streamed.residentBytes + " bounded");
    const scan = scanStreamed(streamed);
    const probe = probeStreamedBody(scan, streamed, "openai", baseGate({  }));
    assert.ok(probe !== null);
    assert.equal(probe!.hit.anchorRid, 7);
    streamed.dispose();
});

test("two anchors: anchor = last; earlier element retained via chunk granularity", async () => {
    const bodyStr = openaiBody([
        { role: "system", content: "SYS" },
        { role: "user", content: "x".repeat(1048576) },
        { role: "assistant", content: resContent(7, "first") },
        { role: "user", content: "mid" },
        { role: "assistant", content: resContent(9, "second") },
        { role: "user", content: "third" },
    ]);
    const streamed = await streamOnceReq(chunkedReq(bodyStr, { ...IDENTITY_HEADERS }));
    assert.ok(streamed.residentBytes < streamed.decompressedBytes / 2, "discard engages");
    const scan = scanStreamed(streamed);
    const probe = probeStreamedBody(scan, streamed, "openai", baseGate({  }));
    assert.ok(probe !== null);
    assert.equal(probe!.hit.anchorRid, 9, "anchor = last");
    assert.equal(probe!.hit.anchorIndex, 4);
    assert.equal(probe!.hit.total, 6);
    assert.equal(probe!.hit.bodySystemText, "SYS", "systemText with two tags");
    // The E2 element (containing the FIRST tag) closed before the second tag
    // emitted; the slide to E4-start dropped only whole chunks fully below it,
    // so E2 survives by chunk granularity (over-retention <= 1 chunk).
    const v = scan.view!;
    assert.equal(streamed.body.sliceText(v.messageSpans[2].start, v.messageSpans[2].end), bodyStr.slice(v.messageSpans[2].start, v.messageSpans[2].end), "earlier-tag element readable (chunk granularity)");
    assert.throws(() => streamed.body.sliceText(v.messageSpans[1].start, v.messageSpans[1].end), DiscardedBodyError, "pad discarded");
    streamed.dispose();
});

test("no anchor: never discards; full retention + BOOTSTRAP probe (#9633)", async () => {
    const bodyStr = openaiBody([
        { role: "system", content: "SYS" },
        { role: "user", content: "x".repeat(1048576) },
        { role: "user", content: "third" },
    ]);
    const streamed = await streamOnceReq(chunkedReq(bodyStr, { ...IDENTITY_HEADERS }));
    assert.equal(streamed.residentBytes, streamed.decompressedBytes, "no discard without tags");
    assert.equal(streamed.body.discardedBody, undefined);
    assert.equal(await streamed.body.fullText(), bodyStr, "fullText intact");
    const scan = scanStreamed(streamed);
    // #9633: a tagless body no longer returns null — it BOOTSTRAPS (no anchor,
    // no model reply: the whole conversation is the incremental tail).
    const probe = probeStreamedBody(scan, streamed, "openai", baseGate({}));
    assert.ok(probe !== null, "no tags -> bootstrap hit (the conversation is the tail)");
    assert.equal(probe.hit.bootstrap, true);
    streamed.dispose();
});

test("no identity: discard engages the same as with identity (#9633 retires the identity activation gate)", async () => {
    const bodyStr = discardBody();
    const streamed = await streamOnceReq(chunkedReq(bodyStr, {}));
    // #9633: activation is gated ONLY by the anchor slide — an anchored
    // server-reply element discards its prefix even with no identity headers.
    // Identity enforcement lives at the anonymous lane gate (handle.ts, #309
    // owner ruling), which 400s an anonymous body loudly downstream.
    assert.ok(streamed.residentBytes < streamed.decompressedBytes, "no identity => discard still engages (identity gate retired)");
    const scan = scanStreamed(streamed);
    const probe = probeStreamedBody(scan, streamed, "openai", baseGate({}));
    assert.ok(probe !== null, "the anchored body arms regardless of identity");
    assert.equal(probe.hit.anchorRid, 7);
    await assert.rejects(() => streamed.body.fullText(), "discarded prefix: fullText fails closed (#8991)");
    streamed.dispose();
});

test("small body (< size floor): never discards", async () => {
    const bodyStr = openaiBody([
        { role: "system", content: "SYS" },
        { role: "user", content: "hi" },
        { role: "assistant", content: resContent(7, "world") },
        { role: "user", content: "third" },
    ]);
    const streamed = await streamOnceReq(chunkedReq(bodyStr, { ...IDENTITY_HEADERS }));
    assert.equal(streamed.residentBytes, streamed.decompressedBytes, "no discard below the size floor");
    assert.equal(await streamed.body.fullText(), bodyStr);
    streamed.dispose();
});

test("early image latch (marker before activation): never discards; reserve = full text", async () => {
    // Marker sits ~600KiB in — before the 1MiB size floor is met, so the
    // probe latches early and the controller must never activate.
    const Q = String.fromCharCode(34);
    const padMarker = "x".repeat(600000) + Q + "image_url" + Q + "x".repeat(600000);
    const bodyStr = openaiBody([
        { role: "system", content: "SYS" },
        { role: "user", content: padMarker },
        { role: "assistant", content: resContent(7, "world") },
        { role: "user", content: "third" },
    ]);
    assert.ok(Buffer.byteLength(bodyStr) >= 1048576, "body is over the size floor");
    const streamed = await streamOnceReq(chunkedReq(bodyStr, { ...IDENTITY_HEADERS }));
    assert.equal(streamed.residentBytes, streamed.decompressedBytes, "marker before activation => no discard");
    const scan = scanStreamed(streamed);
    assert.equal(scan.imageProbeHit, true);
    const probe = probeStreamedBody(scan, streamed, "openai", baseGate({  }));
    assert.ok(probe !== null);
    assert.equal(probe!.hit.imageProbeHit, true);
    assert.equal(await probe!.hit.body.fullText(), bodyStr, "full retention: fullText intact");
    assert.equal(await probe!.hit.body.imageReserveText("openai"), bodyStr, "reserve = full text (legacy behavior)");
    streamed.dispose();
});

test("late image latch (marker after a slide): reserve assembles the retained window, count exact", async () => {
    // E2 closes in chunk ~17 -> slide to E2-start drops chunks 1..16; the
    // image marker lands in E4 (chunks ~20) -> latch AFTER slides stopped.
    const bodyStr = openaiBody([
        { role: "system", content: "SYS" },
        { role: "user", content: "x".repeat(1048576) },
        { role: "assistant", content: resContent(7, "w".repeat(70000)) },
        { role: "user", content: "f".repeat(130000) },
        { role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64," + "A".repeat(2000) } }] },
        { role: "user", content: "third" },
    ]);
    const streamed = await streamOnceReq(chunkedReq(bodyStr, { ...IDENTITY_HEADERS }));
    assert.ok(streamed.residentBytes < streamed.decompressedBytes / 2, "slides happened before the late latch");
    const scan = scanStreamed(streamed);
    assert.equal(scan.imageProbeHit, true, "late latch");
    const probe = probeStreamedBody(scan, streamed, "openai", baseGate({  }));
    assert.ok(probe !== null);
    assert.equal(probe!.hit.imageProbeHit, true);
    const reserve = await probe!.hit.body.imageReserveText("openai");
    const parsed = JSON.parse(reserve) as { messages: Array<Record<string, unknown>> };
    assert.ok(Array.isArray(parsed.messages) && parsed.messages.length >= 2, "reserve holds the retained window elements");
    // Billing equivalence: the reserve counts EXACTLY the whole-body count.
    // (pre-window region is marker-free: the first latch == the first marker,
    // and every marker sits at/after the last slide target)
    const whole = imageTokensInRawBody("openai", bodyStr, "bytes");
    const viaReserve = imageTokensInRawBody("openai", reserve, "bytes");
    assert.ok(whole > 0, "whole body has image cost");
    assert.equal(viaReserve, whole, "imageReserveText counts exactly the whole-body image tokens");
    streamed.dispose();
});

test("blocked tag after activation: scan view nulls, probe nulls, materialize fails closed", async () => {
    // Junk element: a "<bili-anchor rid=..." candidate with NO '>' inside
    // its 8KiB window and the body continuing past it -> window-limited
    // ambiguity -> fail closed (the legacy string scan would skip the junk).
    const Q = String.fromCharCode(34);
    const junk = "<bili-anchor rid=" + Q + "7" + Q + "y".repeat(9000);
    const bodyStr = openaiBody([
        { role: "system", content: "SYS" },
        { role: "user", content: "x".repeat(1048576) },
        { role: "assistant", content: resContent(7, "world") },
        { role: "user", content: junk },
        { role: "user", content: "third" },
    ]);
    const streamed = await streamOnceReq(chunkedReq(bodyStr, { ...IDENTITY_HEADERS }));
    assert.ok(streamed.residentBytes < streamed.decompressedBytes / 2, "slides happened before the blocked candidate");
    const scan = scanStreamed(streamed);
    assert.equal(scan.view, null, "blocked candidate nulls the view (armBlocked)");
    const probe = probeStreamedBody(scan, streamed, "openai", baseGate({  }));
    assert.equal(probe, null, "probe null (not armed)");
    await assert.rejects(streamed.body.materialize(), DiscardedBodyError, "not-armed path cannot materialize a discarded body -> documented 4xx class");
    // The LEGACY path on the same body arms fine (string scan skips the junk):
    // with the discard active this is the documented behavior change.
    const legacy = probeIncrResend({ gate: baseGate({  }), bodyText: bodyStr, gateOn: true });
    assert.ok(legacy !== null, "legacy string scan skips the incomplete junk and arms");
    streamed.dispose();
});

test("readable malformed anchor (close-tag mismatch) in a server-reply element: V_SKIP, never slides", async () => {
    // #9071 review (finding 2): verdictForAnchor's close-tag-mismatch V_SKIP
    // branch had no controller-level coverage - deleting the check kept the whole
    // suite green. A fully readable anchor whose close tag is NOT </bili-anchor>
    // must be skipped: it never becomes the slide target. The candidate sits in a
    // server-reply element (the only place a slide can trigger), so if the
    // close-tag check were removed the anchor would resolve V_TAG and the body
    // would slide - this asserts full retention, giving the check teeth.
    const Q = String.fromCharCode(34);
    const malformed = "<bili-anchor rid=" + Q + "8" + Q + "></not-the-close-tag>";
    // #9506: a genuine server-reply element carries the record-time res stamp;
    // the malformed anchor coexists in the same content (it is V_SKIP'd, never a
    // slide target). The anchor-lost fork arms from the reply's res stamp, NOT
    // from the element's role — a bare assistant turn with neither stamp nor
    // tool call is a CLIENT turn and must not fork (#9506).
    const replyContent = acpTag(indexToRef(7), 1, "assistant", undefined, "res") + NL + malformed;
    const bodyStr = openaiBody([
        { role: "system", content: "SYS" },
        { role: "user", content: "x".repeat(1048576) },
        { role: "assistant", content: replyContent },
        { role: "user", content: "third" },
    ]);
    const streamed = await streamOnceReq(chunkedReq(bodyStr, { ...IDENTITY_HEADERS }));
    assert.equal(streamed.residentBytes, streamed.decompressedBytes,
        "V_SKIP anchor never slides -> full retention");
    const scan = scanStreamed(streamed);
    // #9496 / #9506: the malformed close tag is still V_SKIP'd (never a slide
    // target -> full retention above is unchanged), but a GENUINE model-reply
    // element IS present (it carries the res stamp), so the probe arms an
    // ANCHOR-LOST fork at it instead of returning null. The fork comes from the
    // reply's res stamp (#9506: stamped text reply OR tool call), NOT the
    // malformed anchor and NOT the element's bare role; the ledger still rules
    // the end-to-end parse (no issued anchor -> tryAssembleIncrView returns
    // undefined -> caller full-parses), pinned in egress-anchor-9036.test.ts.
    const probe = probeStreamedBody(scan, streamed, "openai", baseGate({}));
    assert.ok(probe !== null, "#9506: a genuine (stamped) model-reply element arms an anchor-lost fork");
    assert.equal(probe!.hit.anchorLost, true);
    assert.equal(probe!.hit.anchorIndex, 2, "fork at the assistant (stamped + malformed-anchor) element");
    assert.equal(probe!.hit.anchorLostRid, 7, "the fork's res stamp names its ledger rid");
    const legacy = probeIncrResend({ gate: baseGate({}), bodyText: bodyStr, gateOn: true });
    assert.ok(legacy !== null, "legacy probe agrees (#9496 anchor-lost fork)");
    assert.equal(legacy!.hit.anchorLost, true);
    streamed.dispose();
});

test("prompt_cache_key activation: no conversation header, pck field arms the discard", async () => {
    const bodyStr = openaiBody([
        { role: "system", content: "SYS" },
        { role: "user", content: "x".repeat(1048576) },
        { role: "assistant", content: resContent(7, "world") },
        { role: "user", content: "third" },
    ], { prompt_cache_key: "sess-x" });
    const streamed = await streamOnceReq(chunkedReq(bodyStr, {}));
    assert.ok(streamed.residentBytes < streamed.decompressedBytes / 2, "pck completes before messages -> discard engages");
    const scan = scanStreamed(streamed);
    assert.ok(scan.view !== null);
    const gate = baseGate({});
    const probe = probeStreamedBody(scan, streamed, "openai", gate);
    assert.ok(probe !== null, "legacy arms via pck too");
    assert.equal(probe!.hit.anchorRid, 7);
    const legacy = probeIncrResend({ gate, bodyText: bodyStr, gateOn: true });
    assert.ok(legacy !== null);
    assert.equal(probe!.hit.bodySystemText, legacy!.hit.bodySystemText);
    streamed.dispose();
});

test("refold on a discarded body: fresh assemble from ledger + retained window", async () => {
    const { dir, store } = openStore();
    try {
        const sid = "discard-refold-1";
        const rec = recordEgressTurnSafely(store, sid, {
            prev: undefined, baseSeq: 0,
            conversation: [msg("u1", "user", "first"), msg("a1", "assistant", "res one", "res"), msg("u2", "user", "second"), msg("a2", "assistant", "res two", "res")],
            systemText: "sys", log: quiet, armed: true,
        });
        assert.ok(rec !== null, "baseline turn recorded");
        // Wire body: u1 (pre-anchor), a1 (tag rid 2), 1MiB pad (activation +
        // slide), a2 (tag rid 4 = anchor; ledger rid 4), tail.
        const bodyStr = openaiBody([
            { role: "user", content: "first" },
            { role: "assistant", content: resContent(2, "res one") },
            { role: "user", content: "x".repeat(1048576) },
            { role: "assistant", content: resContent(4, "res two") },
            { role: "user", content: "tail" },
        ]);
        const streamed = await streamOnceReq(chunkedReq(bodyStr, { ...IDENTITY_HEADERS }));
        assert.ok(streamed.residentBytes < streamed.decompressedBytes / 2, "discard engaged on the refold wire body");
        const scan = scanStreamed(streamed);
        const hit = probeStreamedBody(scan, streamed, "openai", baseGate({  }))!.hit;
        assert.equal(hit.anchorRid, 4);
        assert.equal(hit.body.discardedBody, true);
        // isReprepare + discarded body -> FRESH assemble (ledger + window).
        const view = tryAssembleIncrView({ incrHit: hit, isReprepare: true, internalFallback: false, st: store, sessionId: sid, log: quiet });
        assert.ok(view !== undefined, "discarded body re-prepares via fresh assemble");
        assert.equal(view!.tailCount, 1);
        assert.equal(view!.core.length, view!.seedCount + view!.tailCount);
        // internalFallback + discarded body -> fresh assemble too.
        const view2 = tryAssembleIncrView({ incrHit: hit, isReprepare: false, internalFallback: true, st: store, sessionId: sid, log: quiet });
        assert.ok(view2 !== undefined, "discarded body internal-fallback fresh-assembles");
        // #8994 rule 0: a NON-discarded normal-lane hit no longer skips to a full
        // parse on re-prepare — for a client-truncated [anchor+delta] body that
        // would silently drop every message before the anchor. It re-assembles from
        // the current ledger (loud on a stale anchor); it must NEVER return
        // undefined, which the lane reads as "not applicable" and silently
        // full-parses. (fakeBody carries no readable tail text, so the assemble may
        // throw on a malformed tail — either way it is NOT a silent undefined.)
        const fakeBody = { totalBytes: hit.body.totalBytes, sliceText: () => "", fullText: async () => "", materialize: async () => Buffer.alloc(0), imageReserveText: async () => "" };
        const legacyHit = { ...hit, body: fakeBody };
        let controlView;
        let controlThrew = false;
        try {
            controlView = tryAssembleIncrView({ incrHit: legacyHit, isReprepare: true, internalFallback: false, st: store, sessionId: sid, log: quiet });
        } catch {
            controlThrew = true;
        }
        assert.ok(controlThrew || controlView !== undefined, "normal-lane re-prepare never silently full-parses (assembles or throws, rule 0)");
        // #8991: an internalFallback lane carries a NON-session payload — its
        // full-parse skip is preserved (assembling a memory/degraded body from the
        // session ledger would be wrong).
        const viewFallback = tryAssembleIncrView({ incrHit: legacyHit, isReprepare: false, internalFallback: true, st: store, sessionId: sid, log: quiet });
        assert.equal(viewFallback, undefined, "internalFallback keeps the full-parse skip (non-session payload, #8991)");
        streamed.dispose();
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

// NIT-4: runner-level skip so a coverage gap is VISIBLE (console.log+return
// passes as "ok" and hides the gap from the CI summary).
const zlibForSkip = await import("node:zlib") as { zstdCompressSync?: (buf: Buffer) => Buffer };
const ZSTD_OK = typeof zlibForSkip.zstdCompressSync === "function";

test("zstd (non-streamable coding): never discards, full off-heap as today", { skip: ZSTD_OK ? false : "node build lacks zstdCompressSync" }, async () => {
    const zlibMod = zlibForSkip as { zstdCompressSync: (buf: Buffer) => Buffer };
    const bodyStr = discardBody();
    const compressed = zlibMod.zstdCompressSync(Buffer.from(bodyStr, "utf8"));
    // Binary-safe request: chunkedReq would round-trip through utf8 and corrupt.
    const chunks: Buffer[] = [];
    for (let i = 0; i < compressed.length; i += 65536) chunks.push(compressed.subarray(i, Math.min(i + 65536, compressed.length)));
    const req = Readable.from(chunks) as any;
    req.headers = { ...IDENTITY_HEADERS, "content-encoding": "zstd" };
    req.method = "POST";
    req.url = "/v1/chat/completions";
    const ac = new AbortController();
    const streamed = await streamReadBody("openai", req, { decodingSignal: ac.signal, admission: { observe: () => { /* noop */ } } });
    assert.equal(streamed.decoded, true);
    assert.equal(streamed.residentBytes, streamed.decompressedBytes, "zstd: whole retention, no discard");
    assert.equal(streamed.body.discardedBody, undefined);
    assert.equal(await streamed.body.fullText(), bodyStr);
    const scan = scanStreamed(streamed);
    const probe = probeStreamedBody(scan, streamed, "openai", baseGate({  }));
    assert.ok(probe !== null);
    assert.equal(probe!.hit.anchorRid, 7);
    streamed.dispose();
});

test("google + prompt_cache_key only: DISCARDS and arms (#9114: pck promotes google identity; probe accepts pck-alone)", async () => {
    const contents = [
        { role: "user", parts: [{ text: "x".repeat(1048576) }] },
        { role: "model", parts: [{ text: resContent(7, "world") }] },
        { role: "user", parts: [{ text: "third" }] },
    ];
    const bodyStr = JSON.stringify({ model: "test-model", prompt_cache_key: "sess-google", contents });
    const streamed = await streamOnceReq(chunkedReq(bodyStr, {}), "google");
    assert.equal(streamed.body.discardedBody, true, "google+pck activates the discard (#9114: identity via pck)");
    assert.ok(streamed.residentBytes < streamed.decompressedBytes / 2, "google+pck: resident " + streamed.residentBytes + " < half of " + streamed.decompressedBytes);
    const scan = scanStreamed(streamed);
    const probe = probeStreamedBody(scan, streamed, "google", baseGate({ protocol: "google" }));
    assert.ok(probe !== null, "google pck-alone probe arms (#9114: B3#F1 refusal retired)");
    assert.equal(probe!.hit.anchorRid, 7);
    streamed.dispose();
});

test("google + header: DISCARDS and arms (google lane under discard; incrArrayKey=contents)", async () => {
    const contents = [
        { role: "user", parts: [{ text: "x".repeat(1048576) }] },
        { role: "model", parts: [{ text: resContent(7, "world") }] },
        { role: "user", parts: [{ text: "third" }] },
    ];
    const bodyStr = JSON.stringify({ model: "test-model", contents });
    const streamed = await streamOnceReq(chunkedReq(bodyStr, { ...IDENTITY_HEADERS }), "google");
    assert.equal(streamed.body.discardedBody, true, "google+header activates the discard");
    assert.ok(streamed.residentBytes < streamed.decompressedBytes / 2, "google: resident " + streamed.residentBytes + " < half of " + streamed.decompressedBytes);
    const scan = scanStreamed(streamed);
    const probe = probeStreamedBody(scan, streamed, "google", baseGate({ protocol: "google" }));
    assert.ok(probe !== null, "google probe arms");
    assert.equal(probe!.hit.anchorRid, 7);
    streamed.dispose();
});

test("responses bare reasoning element: the discard role-gate mirror accepts it (#9470)", async () => {
    // The two accept-set mirrors (egress-incremental anchorElementIsServerReply
    // + body-stream DiscardController.elementIsServerReply) must stay in
    // lockstep: a bare {type:"reasoning"} input item has NO role — only the
    // type gate can accept it, on either side. This pins the body-stream side
    // (the probe side is pinned in issue9470-anchor-reasoning.test.ts).
    const input = [
        { role: "user", content: "SYS" },
        { role: "user", content: "x".repeat(1048576) },
        { type: "reasoning", summary: [{ type: "summary_text", text: resContent(7, "world") }] },
        { role: "user", content: "third" },
    ];
    const bodyStr = JSON.stringify({ model: "test-model", input });
    const streamed = await streamOnceReq(chunkedReq(bodyStr, { ...IDENTITY_HEADERS }), "responses");
    assert.equal(streamed.body.discardedBody, true, "responses+header: the reasoning element arms the discard (type-gate mirror)");
    assert.ok(streamed.residentBytes < streamed.decompressedBytes / 2, "resident " + streamed.residentBytes + " < half of " + streamed.decompressedBytes);
    const scan = scanStreamed(streamed);
    const probe = probeStreamedBody(scan, streamed, "responses", baseGate({ protocol: "responses" }));
    assert.ok(probe !== null, "responses probe arms on the reasoning-carried anchor");
    assert.equal(probe!.hit.anchorRid, 7);
    // The reasoning element itself survived the slide (readable at chunk
    // granularity); the 1MiB pad below it was discarded.
    const v = scan.view!;
    assert.equal(streamed.body.sliceText(v.messageSpans[2].start, v.messageSpans[2].end), bodyStr.slice(v.messageSpans[2].start, v.messageSpans[2].end), "reasoning element readable (chunk granularity)");
    assert.throws(() => streamed.body.sliceText(v.messageSpans[1].start, v.messageSpans[1].end), DiscardedBodyError, "pad discarded");
    streamed.dispose();
});

test("responses leading additional_tools survives the discard and reaches the probe hit (#5527 × #9633)", async () => {
    // The egress lane decision reads the wire's tool declaration channel out of
    // the probe (IncrProbeHit.preambleToolItems): the synth's conversation
    // array is null-marked, so a discarded preamble would read as "no tools"
    // and the nudge/standing prompt would never arm. The discard controller
    // pins the leading declaration run; this pins that contract end to end.
    const input = [
        { type: "additional_tools", role: "developer", tools: [{ type: "function", name: "compress", description: "d", parameters: { type: "object", properties: {} } }] },
        { role: "user", content: "SYS" },
        { role: "user", content: "x".repeat(1048576) },
        { type: "reasoning", summary: [{ type: "summary_text", text: resContent(7, "world") }] },
        { role: "user", content: "third" },
    ];
    // `input` is serialized FIRST so the leading chunk carries no pinned scalar
    // field either side of it: the pin below is what keeps the declarations.
    const bodyStr = JSON.stringify({ input, model: "test-model" });
    const streamed = await streamOnceReq(chunkedReq(bodyStr, { ...IDENTITY_HEADERS }), "responses");
    assert.equal(streamed.body.discardedBody, true, "the 1MiB pad arms the discard");
    const scan = scanStreamed(streamed);
    const probe = probeStreamedBody(scan, streamed, "responses", baseGate({ protocol: "responses" }));
    assert.ok(probe !== null, "probe arms");
    assert.equal(probe!.hit.anchorRid, 7);
    const items = probe!.hit.preambleToolItems;
    assert.equal(items?.length, 1, "the pinned leading declaration run reaches the hit");
    assert.equal((items![0]!["tools"] as Array<Record<string, unknown>>)[0]!["name"], "compress");
    // The pad below it was still discarded (the pin does not defeat the window).
    const v = scan.view!;
    assert.throws(() => streamed.body.sliceText(v.messageSpans[2].start, v.messageSpans[2].end), DiscardedBodyError, "pad discarded");
    streamed.dispose();
});

test("role-gate (class 4): anchor ONLY in a user element -> no slide, full retention, LOUD reject on the anchored body (#9072-H1)", async () => {
    const bodyStr = openaiBody([
        { role: "system", content: "SYS" },
        { role: "user", content: "x".repeat(1048576) },
        { role: "user", content: "quoted: " + resContent(7, "world") },
        { role: "user", content: "third" },
    ]);
    const streamed = await streamOnceReq(chunkedReq(bodyStr, { ...IDENTITY_HEADERS }));
    assert.equal(streamed.body.discardedBody, undefined, "role-gate: no discard when the only tag is in a user element");
    assert.equal(streamed.residentBytes, streamed.decompressedBytes, "role-gate: full retention");
    const scan = scanStreamed(streamed);
    // #9072-H1: the body carries an anchor on a non-server-reply element — the
    // fork point is unusable, so the probe LOUDLY rejects (throw -> 500) rather
    // than silently full-parsing a body that may carry a ledger-only prefix.
    assert.throws(
        () => probeStreamedBody(scan, streamed, "openai", baseGate({  })),
        /non-server-reply element/,
        "probe rejects loudly: anchor element is a user role (#9072-H1)");
    // The slide role-gate still holds: no discard, the body stayed fully
    // resident (fullText intact) — it is the PROBE that rejects, not the body.
    assert.equal(await streamed.body.fullText(), bodyStr, "full retention -> body bytes intact (the reject is the probe's, #9072-H1)");
    streamed.dispose();
});

test("st === null + discarded body: tryAssembleIncrView throws DiscardedBodyError (loud, not opaque fullText)", async () => {
    const bodyStr = discardBody();
    const streamed = await streamOnceReq(chunkedReq(bodyStr, { ...IDENTITY_HEADERS }));
    const scan = scanStreamed(streamed);
    const probe = probeStreamedBody(scan, streamed, "openai", baseGate({  }));
    assert.ok(probe !== null, "sanity: arms");
    assert.equal(probe!.hit.body.discardedBody, true);
    assert.throws(
        () => tryAssembleIncrView({ incrHit: probe!.hit, isReprepare: true, internalFallback: false, st: null, sessionId: "s-no-store", log: quiet }),
        DiscardedBodyError,
        "no store + discarded -> loud typed error (dispatch funnel maps it to a hard 400)",
    );
    streamed.dispose();
});

test("refold on a discarded body with a STALE anchor: fresh assemble throws IncrementalResendError (parity with first prepare)", async () => {
    const { dir, store } = openStore();
    try {
        const sid = "discard-stale-1";
        recordEgressTurnSafely(store, sid, {
            prev: undefined, baseSeq: 0,
            conversation: [msg("u1", "user", "first"), msg("a1", "assistant", "res one", "res"), msg("u2", "user", "second"), msg("a2", "assistant", "res two", "res")],
            systemText: "sys", log: quiet, armed: true,
        });
        const bodyStr = openaiBody([
            { role: "user", content: "first" },
            { role: "assistant", content: resContent(2, "res one") },
            { role: "user", content: "x".repeat(1048576) },
            { role: "assistant", content: resContent(4, "res two") },
            { role: "user", content: "tail" },
        ]);
        const streamed = await streamOnceReq(chunkedReq(bodyStr, { ...IDENTITY_HEADERS }));
        const scan = scanStreamed(streamed);
        const hit = probeStreamedBody(scan, streamed, "openai", baseGate({  }))!.hit;
        assert.equal(hit.anchorRid, 4);
        const staleHit = { ...hit, anchorRid: 2 };
        assert.throws(
            () => tryAssembleIncrView({ incrHit: staleHit, isReprepare: true, internalFallback: false, st: store, sessionId: sid, log: quiet }),
            IncrementalResendError,
            "stale anchor at refold -> IncrementalResendError (same as first prepare; #8966 doctrine)",
        );
        streamed.dispose();
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("anthropic: DISCARDS and arms (anthropic lane under discard; arrayKey=messages)", async () => {
    const bodyStr = JSON.stringify({
        model: "claude-test",
        messages: [
            { role: "user", content: [{ type: "text", text: "x".repeat(1048576) }] },
            { role: "assistant", content: [{ type: "text", text: resContent(7, "world") }] },
            { role: "user", content: [{ type: "text", text: "third" }] },
        ],
    });
    const streamed = await streamOnceReq(chunkedReq(bodyStr, { ...IDENTITY_HEADERS }), "anthropic");
    assert.equal(streamed.body.discardedBody, true, "anthropic activates the discard");
    assert.ok(streamed.residentBytes < streamed.decompressedBytes / 2, "anthropic: resident " + streamed.residentBytes + " < half of " + streamed.decompressedBytes);
    const scan = scanStreamed(streamed);
    const probe = probeStreamedBody(scan, streamed, "anthropic", baseGate({ protocol: "anthropic" }));
    assert.ok(probe !== null, "anthropic probe arms");
    assert.equal(probe!.hit.anchorRid, 7);
    streamed.dispose();
});
