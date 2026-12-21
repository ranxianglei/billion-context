// #8362: the #2432/#2658 landing detector judged "framing + decimated fold
// coverage" as a landed dsh compaction and rebased (resetSessionCompression) —
// a destructive reset of the whole ACP state. Two field shapes proved the
// verdict insufficient: a checkpoint this session already consumed replayed
// under fresh ids (#8098 made the openai-chat resolver positional), and a
// history that never shrank (id churn re-sending the same messages). The
// landing judgment now lives in src/server/dsh-checkpoint-landing.ts with two
// conservative gates — a content-fingerprint consumed ledger (id-form immune)
// and a history-reduction gate that demotes churn to the #1921 reconcile
// ladder. Unit rows below pin each gate in BOTH directions; the e2e rows in
// issue2432-dsh-local-compaction.test.ts pin the lane wiring.

process.env.NODE_ENV = "test";
process.env.BILI_PERSIST = "0";

import assert from "node:assert/strict";
import test from "node:test";

import {
    DSH_CONSUMED_CHECKPOINT_MAX,
    consumedDshCheckpoints,
    dshCheckpointFingerprint,
    dshCheckpointLanding,
    dshHistoryShrank,
    knownRawIdCount,
    rememberConsumedDshCheckpoint,
    type DshCheckpointLanding,
} from "../src/server/dsh-checkpoint-landing.ts";
import { BILI_SNAPSHOT_TAG_PREFIX } from "../src/server/dsh-authored-compaction.ts";
import { createSession, REF_FLOOR_RAW_ID, type Session } from "../src/session.ts";

const PREAMBLE = "This is an automatically generated checkpoint condensing an earlier span of the conversation";

function checkpointText(rev = 0): string {
    return `${PREAMBLE} of the conversation so far, as context for continuing (rev ${rev}).\n\x3ccompacted-summary\x3e\n## Primary Request and Intent\n- keep the fold state`;
}

function freshSession(id = "u8362"): Session {
    return createSession(id);
}

function landingOf(judgment: DshCheckpointLanding | null): { kind: "landing"; fingerprint: string; authored: boolean } {
    assert.ok(judgment !== null, "expected a landing judgment, got null");
    assert.equal(judgment.kind, "landing");
    if (judgment.kind !== "landing") throw new Error("unreachable");
    return judgment;
}

test("#8362 unit: fingerprint is content-derived, stable, and bounded", () => {
    const a = dshCheckpointFingerprint(checkpointText());
    assert.equal(a, dshCheckpointFingerprint(checkpointText()), "same bytes → same fingerprint (id form is irrelevant)");
    assert.notEqual(a, dshCheckpointFingerprint(checkpointText(1)), "different bytes → different fingerprint");
    assert.match(a, /^[0-9a-f]{16}$/, "16 hex chars");
});

test("#8362 unit: consumed ledger dedupes, evicts oldest, and survives junk metadata", () => {
    const session = freshSession("u8362-ring");
    assert.deepEqual(consumedDshCheckpoints(session), [], "empty by default");

    rememberConsumedDshCheckpoint(session, "");
    assert.deepEqual(consumedDshCheckpoints(session), [], "empty fingerprint is never recorded");

    rememberConsumedDshCheckpoint(session, "aaaa");
    rememberConsumedDshCheckpoint(session, "aaaa");
    assert.equal(consumedDshCheckpoints(session).length, 1, "duplicate fingerprint collapses to one entry");

    for (let i = 0; i < DSH_CONSUMED_CHECKPOINT_MAX + 3; i++) rememberConsumedDshCheckpoint(session, `fp-${i}`);
    const entries = consumedDshCheckpoints(session);
    assert.equal(entries.length, DSH_CONSUMED_CHECKPOINT_MAX, "ring is bounded");
    assert.equal(entries[0].fp, "fp-3", "oldest fingerprints evicted first");
    assert.equal(entries[entries.length - 1].fp, `fp-${DSH_CONSUMED_CHECKPOINT_MAX + 2}`, "newest kept");

    session.metadata["dshConsumedCheckpoints"] = [null, { fp: 7 }, { fp: "", at: 1 }, { fp: "ok", at: 5 }];
    assert.deepEqual(consumedDshCheckpoints(session), [{ fp: "ok", at: 5 }], "malformed entries filtered, never thrown");
});

test("#8362 unit ①: a content-identical checkpoint is judged ONCE, however its id is minted", () => {
    const session = freshSession("u8362-once");
    const first = landingOf(dshCheckpointLanding(session, [{ role: "user", contentType: "text", id: "host-uuid-a", text: checkpointText() }]));
    assert.equal(first.authored, false);
    rememberConsumedDshCheckpoint(session, first.fingerprint);

    // Same bytes under a FRESH id (the #8098 positional re-mint): the novelty
    // gate alone would re-admit it — the ledger must not.
    const second = dshCheckpointLanding(session, [{ role: "user", contentType: "text", id: "host-uuid-b", text: checkpointText() }]);
    assert.equal(second?.kind, "already-judged", "same fingerprint → already-judged, no second rebase");

    // A NEW checkpoint (dsh compacted again) still lands.
    const third = dshCheckpointLanding(session, [{ role: "user", contentType: "text", id: "host-uuid-c", text: checkpointText(1) }]);
    assert.equal(landingOf(third).fingerprint, dshCheckpointFingerprint(checkpointText(1)), "a genuinely new checkpoint is not suppressed by the ledger");
});

test("#8362 unit ①: the ledger wins even when the resent history DID shrink", () => {
    const session = freshSession("u8362-once-shrunk");
    const judged = landingOf(dshCheckpointLanding(session, [{ role: "user", contentType: "text", id: "x1", text: checkpointText() }]));
    rememberConsumedDshCheckpoint(session, judged.fingerprint);
    // 2 incoming < 20 known would pass gate ② — the ledger must still win.
    const known = new Set(Array.from({ length: 20 }, (_, i) => `h_${i}`));
    const again = dshCheckpointLanding(session, [{ role: "user", contentType: "text", id: "x2", text: checkpointText() }], known);
    assert.equal(again?.kind, "already-judged", "already-consumed checkpoint never rebases twice");
});

test("#8362 unit: carrier/novelty gates still decide (no framing, wrong role, old id)", () => {
    const session = freshSession("u8362-carrier");
    assert.equal(dshCheckpointLanding(session, []), null, "empty history");
    assert.equal(dshCheckpointLanding(session, [{ role: "user", contentType: "text", text: "plain prose" }]), null, "no framing");
    assert.equal(dshCheckpointLanding(session, [{ role: "assistant", contentType: "text", text: checkpointText() }]), null, "carrier gate: assistant prose is never a landing");
    assert.equal(
        dshCheckpointLanding(session, [{ role: "user", contentType: "text", id: "old", text: checkpointText() }], new Set(["old"])),
        null,
        "#2621 novelty gate still holds when the framing id is already known",
    );
    assert.equal(session.metadata["dshConsumedCheckpoints"], undefined, "a miss never writes the ledger");
});

test("#8362 unit ①: authored <bili-snapshot> checkpoints take the authored branch", () => {
    const session = freshSession("u8362-authored");
    const authored = `${BILI_SNAPSHOT_TAG_PREFIX}conv="u8362-authored" seq="3" blocks="b1" />\n\nsummary body`;
    const landing = landingOf(dshCheckpointLanding(session, [{ role: "user", contentType: "text", id: "a1", text: authored }]));
    assert.equal(landing.authored, true, "reported as authored (#3733)");
    rememberConsumedDshCheckpoint(session, landing.fingerprint);
    const again = dshCheckpointLanding(session, [{ role: "user", contentType: "text", id: "a2", text: authored }]);
    assert.equal(again?.kind, "already-judged", "authored checkpoints obey the same ledger");
});

test("#8362 unit ②: known-history size ignores the ref-floor cursor", () => {
    assert.equal(knownRawIdCount(new Set(["h_a", "h_b", REF_FLOOR_RAW_ID])), 2, "ref floor is a cursor, not a message");
    assert.equal(knownRawIdCount(new Set()), 0);
    assert.equal(knownRawIdCount(new Set([REF_FLOOR_RAW_ID])), 0);
});

test("#8362 unit ②: only a SHORTER resent history counts as a landing; equal/longer is churn", () => {
    const known = new Set(Array.from({ length: 14 }, (_, i) => `h_${i}`));
    assert.equal(dshHistoryShrank(15, known), false, "full re-send under churned ids → churn");
    assert.equal(dshHistoryShrank(14, known), false, "same count → churn (the #8362 field shape)");
    assert.equal(dshHistoryShrank(6, known), true, "genuine landing replaces the shadowed region");
    assert.equal(dshHistoryShrank(1, new Set([REF_FLOOR_RAW_ID])), true, "floor-only history = no evidence, gate stays open");
    assert.equal(dshHistoryShrank(15, undefined), true, "no pre-turn map → legacy behavior kept");
    assert.equal(dshHistoryShrank(15, new Set()), true, "empty set → legacy behavior kept");
});
