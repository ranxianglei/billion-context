import { test } from "node:test";
import assert from "node:assert/strict";
import {
    deriveCanonicalMessageId,
    ClusterCounter,
    FLOW_PLACEHOLDER_RE,
    anthropicToCore,
    openaiToCore,
    responsesToCore,
    googleToCore,
} from "acp-kernel/wire";
import { assignRefs, emptyRefMap, type CoreMessage } from "acp-kernel";
import { stampEgressRids } from "../src/server/egress-lane-io.ts";
import {
    reconcileFoldCoverage,
    normalizedIdentity,
    normalizedIdentityWorkCount,
    resetNormalizedIdentityWork,
    type FoldAnchor,
} from "../src/fold-reconcile.ts";
import type { Session } from "../src/session.ts";

const CONTENT_HASH_RE = /^h_[0-9a-f]{16}(?:_\d+)?$/;

// #8949: retire the kernel's `acp_flow` transport placeholder. The four wire
// codecs now mint NO id on the egress plane ("") instead of the transient
// positional placeholder; the host's ingress leg stamps every row `r<rid>`
// before the kernel sees it, and the kernel's #8797 tripwire keeps only the
// h_ arm. The failure mode when the stamp leg cannot run (storage unavailable)
// changes from "the whole turn dies on a placeholder violation" to "the row
// carries no identity this turn" — pinned below.

test("#8949 deriveCanonicalMessageId: egressPlaneOn mints NO id (\"\", not h_, not a placeholder)", () => {
    // Off-plane: unchanged content-addressed h_ behaviour.
    const off = deriveCanonicalMessageId("user", "text", "hello");
    assert.match(off, CONTENT_HASH_RE, `off-plane id must be an h_ content hash, got ${off}`);

    // On-plane: no identity yet — the host ingress leg assigns it.
    const on = deriveCanonicalMessageId("user", "text", "hello", { egressPlaneOn: true });
    assert.equal(on, "", "on-plane id must be the empty marker");
    assert.equal(CONTENT_HASH_RE.test(on), false, "the empty marker must not look like an h_ hash");

    // The flag is what switches it — same inputs, different flag.
    assert.notEqual(on, off);
    assert.equal(deriveCanonicalMessageId("user", "text", "hello", { egressPlaneOn: false }), off);

    // FLOW_PLACEHOLDER_RE survives as a LEGACY data-shape detector (pre-#8949
    // builds wrote `acp_flow*` into stored bytes; the host's migration
    // backstop and withServerRowId data-repair arms still read it) — it must
    // match the legacy shapes and nothing else.
    assert.equal(FLOW_PLACEHOLDER_RE.test("acp_flow"), true);
    assert.equal(FLOW_PLACEHOLDER_RE.test("acp_flow_1"), true);
    assert.equal(FLOW_PLACEHOLDER_RE.test("acp_flow_42"), true);
    assert.equal(FLOW_PLACEHOLDER_RE.test("acp_flowish"), false);
    assert.equal(FLOW_PLACEHOLDER_RE.test(off), false);
    assert.equal(FLOW_PLACEHOLDER_RE.test("r12"), false);
    assert.equal(FLOW_PLACEHOLDER_RE.test("client-1"), false);
    assert.equal(FLOW_PLACEHOLDER_RE.test(""), false);
});

test("#8949 ClusterCounter: the empty base passes through — no fabricated ordinal ids", () => {
    // Every id-less message on the plane shares the "" base; the counter must
    // hand out "" for all of them (an ordinal suffix like \"_1\" would
    // fabricate a positional id the host could never map back onto the right
    // row). Non-empty bases keep their _N disambiguation.
    const counter = new ClusterCounter();
    assert.equal(counter.next(""), "");
    assert.equal(counter.next(""), "");
    assert.equal(counter.next(""), "");

    const plain = new ClusterCounter();
    assert.equal(plain.next("client-1"), "client-1");
    assert.equal(plain.next("client-1"), "client-1_1");
    assert.equal(plain.next("client-1"), "client-1_2");
    // A legacy placeholder base (if one ever reaches the counter) disambiguates
    // exactly as it did pre-retirement.
    const legacy = new ClusterCounter();
    assert.equal(legacy.next("acp_flow"), "acp_flow");
    assert.equal(legacy.next("acp_flow"), "acp_flow_1");
});

test("#8949 all four codecs mint NO id on the egress plane, h_ off-plane", () => {
    const onOpts = { egressPlaneOn: true };

    const anthropic = anthropicToCore({
        model: "claude-test",
        max_tokens: 64,
        messages: [
            { role: "user", content: [{ type: "text", text: "first" }] },
            { role: "assistant", content: [{ type: "text", text: "second" }] },
            { role: "user", content: [{ type: "text", text: "third" }] },
        ],
    } as never, onOpts);
    assert.ok(anthropic.msgs.length >= 3);
    for (const m of anthropic.msgs) {
        assert.equal(m.id, "", `anthropic on-plane id must be \"\", got ${m.id}`);
        assert.equal(CONTENT_HASH_RE.test(m.id), false);
    }
    // cacheControls (when present) are keyed by the minted id — the "" marker
    // is the only key a id-less body can produce.
    for (const key of anthropic.cacheControls.keys()) assert.equal(key, "");

    const openai = openaiToCore({
        model: "glm-test",
        messages: [
            { role: "system", content: "you are helpful" },
            { role: "user", content: "read the file" },
            { role: "assistant", content: "all done" },
        ],
    } as never, onOpts);
    assert.ok(openai.msgs.length >= 2);
    for (const m of openai.msgs) {
        assert.equal(m.id, "", `openai on-plane id must be \"\", got ${m.id}`);
    }

    const responses = responsesToCore({
        model: "gpt-test",
        input: [
            { role: "user", content: "first" },
            { role: "assistant", content: "second" },
        ],
    } as never, onOpts);
    assert.ok(responses.msgs.length >= 2);
    for (const m of responses.msgs) {
        assert.equal(m.id, "", `responses on-plane id must be \"\", got ${m.id}`);
    }

    const google = googleToCore({
        contents: [
            { role: "user", parts: [{ text: "first" }] },
            { role: "model", parts: [{ text: "second" }] },
        ],
    } as never, onOpts);
    assert.ok(google.msgs.length >= 2);
    for (const m of google.msgs) {
        assert.equal(m.id, "", `google on-plane id must be \"\", got ${m.id}`);
    }

    // Off-plane everything is unchanged: content-addressed h_ ids.
    const offAnthropic = anthropicToCore({
        model: "claude-test",
        max_tokens: 64,
        messages: [{ role: "user", content: [{ type: "text", text: "first" }] }],
    } as never);
    for (const m of offAnthropic.msgs) {
        assert.equal(CONTENT_HASH_RE.test(m.id), true, `off-plane id must be an h_ hash, got ${m.id}`);
    }
});

test("#8949 kernel refs: unstamped \"\" rows carry no ref; legacy placeholder ids are ordinary ids again (the rid channel still needs a ledgerSeq — #9029)", () => {
    // The #8797 tripwire on the plane keeps ONLY the h_ arm. An unstamped ""
    // row (the codec's no-identity marker — reachable only when the stamp leg
    // could not run) simply carries no ref this turn instead of being a
    // violation; a legacy acp_flow id (pre-#8949 stored bytes) is an ordinary
    // id now — the placeholder arm is retired, not re-armed. #9029 (the rid
    // channel as the SOLE numbering authority) adds the other gate: a
    // non-empty id with no usable ledgerSeq on the plane faults regardless of
    // its id shape — the missing stamp, not the placeholder, is the violation.
    const msgs: CoreMessage[] = [
        { id: "", role: "user", contentType: "text", text: "no identity" },
        { id: "acp_flow", role: "assistant", contentType: "text", text: "legacy placeholder", ledgerSeq: 7 },
    ];
    assert.doesNotThrow(() => {
        const res = assignRefs(msgs, { existing: emptyRefMap(), nextIndex: 1, egressPlaneOn: true });
        // The "" row gets no ref (assignRefs skips id-less messages); the
        // legacy row takes its ledger stamp as the ref — the id shape itself
        // no longer trips anything.
        assert.equal(res.newlyAssigned, 1);
    });
    // #9029: the same legacy id WITHOUT a usable ledgerSeq is a fault — on the
    // plane the flow-table rid is the sole numbering authority.
    assert.throws(
        () => assignRefs(
            [{ id: "acp_flow", role: "assistant", contentType: "text", text: "legacy placeholder" }] as CoreMessage[],
            { existing: emptyRefMap(), nextIndex: 1, egressPlaneOn: true },
        ),
        /rid-channel identity violation.*without a usable ledgerSeq/,
    );

    // The h_ arm stands: a content hash on the plane is still a hard violation.
    assert.throws(
        () => assignRefs(
            [{ id: "h_0123456789abcdef", role: "user", contentType: "text", text: "x" }] as CoreMessage[],
            { existing: emptyRefMap(), nextIndex: 1, egressPlaneOn: true },
        ),
        /rid-channel identity violation.*content hash on the egress plane/,
    );
    // …and ONLY when the plane is on — off-plane h_ + ledgerSeq is the normal
    // incremental-lane state (#8797 gate).
    assert.doesNotThrow(() => {
        assignRefs(
            [{ id: "h_0123456789abcdef", role: "user", contentType: "text", text: "x" }] as CoreMessage[],
            { existing: emptyRefMap(), nextIndex: 1, egressPlaneOn: false },
        );
    });
});

test("#8949 degraded turn: storage unavailable no longer kills the whole conversation", () => {
    // The #8949 symptom: with the store unavailable the stamp leg returns the
    // conversation untouched — the kernel's "" ids reach assignRefs directly.
    // Pre-retirement the codec minted acp_flow and the kernel's placeholder
    // tripwire turned this into "rid-channel identity violation" → the whole
    // turn failed. Post-retirement the rows simply carry no identity this turn.
    const msgs: CoreMessage[] = [
        { id: "", role: "user", contentType: "text", text: "hello" },
        { id: "", role: "assistant", contentType: "text", text: "world" },
    ];
    const passed = stampEgressRids(null, "sess-degraded", msgs as never, undefined);
    assert.equal(passed.length, 2, "the stamp leg must pass the conversation through untouched");
    for (const m of passed) assert.equal(m.id, "", "no id may be fabricated without a store");
    assert.doesNotThrow(() => {
        assignRefs(passed as CoreMessage[], { existing: emptyRefMap(), nextIndex: 1, egressPlaneOn: true });
    }, "an unstamped \"\" conversation must not fault the kernel on the egress plane");
});

test("#8949 fold-reconcile: a persisted \"\" anchor is never reused — changed bytes re-normalize from the live row, real ids reuse verbatim", () => {
    // The anchor-reuse fast path (#1930-2/#2334) keys on the row id. "" is a
    // SHARED key (every id-less row carries it) and its meaning shifts when a
    // degraded round rewrites the bytes — a persisted "" anchor is stale by
    // construction (same reason the legacy acp_flow anchors are skipped,
    // #8781). Real ids with unchanged bytes must keep the zero-work verbatim
    // reuse — the skip is for "" only, not a blanket re-normalization.
    const ids = Array.from({ length: 11 }, (_, i) => `x${i + 1}`);
    const mkMsgs = (birthText: string): CoreMessage[] => [
        { id: "", role: "user", contentType: "text", text: birthText },
        ...ids.map((id, i): CoreMessage => ({ id, role: "user", contentType: "text", text: `covered payload ${i}` })),
    ];
    // #9062: block coverage is the rid interval [startSeq, endSeq] resolved
    // through the kernel ref map (byRaw: id -> "mNNNNN"), not a msgid list —
    // the block covers every row of this conversation, "" included.
    const allIds = ["", ...ids];
    const byRaw: Record<string, string> = {};
    allIds.forEach((id, i) => { byRaw[id] = `m${String(i + 1).padStart(5, "0")}`; });
    const session = {
        state: { blocks: [{ active: true, startSeq: 1, endSeq: allIds.length }], messageRefs: { byRaw, byRef: {} } },
        metadata: {},
    } as unknown as Session;
    const opts = { mode: "repair" as const, sessionId: "s-8949-anchor", log: () => {} };

    // Round 1 (cold): the "" row anchors from its live bytes like any covered
    // id; every covered id pays exactly one normalization.
    resetNormalizedIdentityWork();
    const first = reconcileFoldCoverage(session, mkMsgs("OLD birth bytes"), opts);
    assert.equal(first.kind, "resend", "a cold full pass is a resend");
    const anchors1 = (session.metadata as Record<string, unknown>).foldAnchors as Record<string, FoldAnchor>;
    assert.ok(anchors1[""] !== undefined, "the \"\" row gets an anchor like any covered id");
    const oldBirth = normalizedIdentity({ id: "", role: "user", contentType: "text", text: "OLD birth bytes" } as CoreMessage);
    assert.equal(anchors1[""].n, oldBirth);

    // Round 2: same wire, the "" row's bytes changed (a degraded round
    // rewrote them). The stale "" anchor must NOT be reused — it re-normalizes
    // from the live bytes; the 11 real-id anchors reuse verbatim.
    resetNormalizedIdentityWork();
    reconcileFoldCoverage(session, mkMsgs("NEW birth bytes"), opts);
    const anchors2 = (session.metadata as Record<string, unknown>).foldAnchors as Record<string, FoldAnchor>;
    const newBirth = normalizedIdentity({ id: "", role: "user", contentType: "text", text: "NEW birth bytes" } as CoreMessage);
    assert.equal(anchors2[""].n, newBirth, "the \"\" anchor must be rebuilt from the live bytes, never reused stale");
    assert.notEqual(anchors2[""].n, oldBirth);
    for (const id of ids) {
        assert.deepEqual(anchors2[id], anchors1[id], `real id ${id} must reuse its anchor verbatim (zero-work contract)`);
    }
    assert.ok(normalizedIdentityWorkCount() >= 1, "the changed \"\" row pays at least one normalization");
});
