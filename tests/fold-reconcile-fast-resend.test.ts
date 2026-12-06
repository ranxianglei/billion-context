// Clean-resend fast path of `reconcileFoldCoverage`.
//
// The steady state of a long session is a verbatim resend of the previous
// history plus the newest turn. The general claim ladder still walks the whole
// wire on such a pass (positional align + resync runs + content passes), which
// measured 3.2 s of a 7.5 s local turn at 78k resent messages, while nothing
// can drift. The fast path proves that from three facts — an exact
// tail-anchored run of the stored order backbone, an unchanged set of covered
// ids absent from the wire, and a clean previous pass — and then only rolls
// the backbone forward.
//
// These tests pin the gate: a clean extension takes the resend path and
// fingerprints ONLY the appended tail, and every shape the path cannot prove
// (mutated window, changed absent set, dirty previous pass, oversized tail,
// rewritten shorter wire) falls back to the ladder instead of being mistaken
// for a clean resend.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
    positionalFingerprint,
    positionalFingerprintWorkCount,
    reconcileFoldCoverage,
    resetPositionalFingerprintWork,
} from "../src/fold-reconcile.ts";
import type { CoreMessage } from "acp-kernel";
import type { Session } from "../src/session.ts";

function msg(id: string, role: string, text: string): CoreMessage {
    return { id, role, contentType: "text", text } as CoreMessage;
}

function wire(prefix: string, count: number): CoreMessage[] {
    const out: CoreMessage[] = [];
    for (let i = 0; i < count; i++) {
        out.push(msg(`${prefix}${i}`, i % 2 === 0 ? "user" : "assistant", `${prefix} text ${i}`));
    }
    return out;
}

/** A session whose fold substrate covers `coveredIds` with one active block
 *  and whose backbone/positions describe the previous wire (`order`). */
function sessionOf(opts: {
    order: CoreMessage[];
    coveredIds: string[];
    absent?: string[];
    clean?: boolean;
}): Session {
    const ids = opts.order.map((m) => m.id as string);
    return {
        id: "s1",
        state: {
            blocks: [{
                active: true,
                blockId: "b1",
                effectiveMessageIds: [...opts.coveredIds],
                directMessageIds: [...opts.coveredIds],
            }],
        },
        metadata: {
            foldAnchorOrder: ids,
            foldPositions: { ids, canon: opts.order.map((m) => positionalFingerprint(m)) },
            foldAnchors: {},
            foldAbsentCovered: opts.absent ?? [],
            foldCleanPass: opts.clean ?? true,
        },
    } as unknown as Session;
}

const opts = () => ({ mode: "repair" as const, sessionId: "s1", log: () => {} });

/** Fingerprints computed by one pass: the fast path hashes only the appended
 *  tail, the ladder hashes (at least) the whole alignment window. */
function fingerprintWork(run: () => void): number {
    resetPositionalFingerprintWork();
    run();
    return positionalFingerprintWorkCount();
}

describe("fold-reconcile clean-resend fast path", () => {
    test("a verbatim resend plus a new tail rolls the backbone forward", () => {
        const previous = wire("m", 12);
        const covered = ["m0", "m1", "m4"];
        const session = sessionOf({ order: previous, coveredIds: covered });
        const extended = [...previous, ...wire("n", 2)];

        let result!: ReturnType<typeof reconcileFoldCoverage>;
        const work = fingerprintWork(() => { result = reconcileFoldCoverage(session, extended, opts()); });

        assert.equal(result.kind, "resend");
        assert.equal(work, 2, "the fast path fingerprints only the appended tail");
        assert.equal(session.metadata.foldCoverageByBlock, undefined, "the fast path records no coverage evidence");
        const positions = session.metadata.foldPositions as { ids: string[]; canon: string[] };
        assert.deepEqual(positions.ids, extended.slice(2).map((m) => m.id));
        assert.equal(positions.canon.length, positions.ids.length);
        assert.deepEqual(session.metadata.foldAnchorOrder, positions.ids);
        assert.deepEqual(
            (session.state.blocks as { effectiveMessageIds: string[] }[])[0]!.effectiveMessageIds,
            covered,
            "the fast path must not touch coverage",
        );
    });

    test("a deleted absent-memo is the empty set — a clean resend still takes the fast path", () => {
        // The arm below deletes the memo when the absent set is empty (it
        // persists a non-empty memo, never an empty one), so a MISSING memo
        // is the encoded empty set. The gate must read it that way or a clean
        // absent-empty session never matches its own memo and the fast path is
        // dead for it — the exact state the arm leaves after a clean pass.
        const previous = wire("m", 12);
        const covered = ["m0", "m1"];
        const session = sessionOf({ order: previous, coveredIds: covered });
        delete (session.metadata as Record<string, unknown>).foldAbsentCovered;
        const extended = [...previous, ...wire("n", 2)];

        let result!: ReturnType<typeof reconcileFoldCoverage>;
        const work = fingerprintWork(() => { result = reconcileFoldCoverage(session, extended, opts()); });

        assert.equal(result.kind, "resend",
            "a deleted (empty) absent-memo must not read as a dirty previous state");
        assert.equal(work, 2, "the fast path fingerprints only the appended tail");
        assert.equal(session.metadata.foldCoverageByBlock, undefined,
            "the fast path records no coverage evidence");
    });

    test("the arm deletes the absent-memo when the recomputed set is empty", () => {
        // The gate fix above relies on this writer contract: a pass whose wire
        // brings every covered id back recomputes absent=∅, and the arm
        // DELETES the memo (it persists a non-empty memo, never an empty
        // one). That is why a missing memo must read as the empty set.
        const previous = wire("m", 12);
        const session = sessionOf({ order: previous, coveredIds: ["m0", "m1"], absent: ["m5"] });
        const extended = [...previous, ...wire("n", 2)];

        fingerprintWork(() => { reconcileFoldCoverage(session, extended, opts()); });

        assert.equal("foldAbsentCovered" in (session.metadata as object), false,
            "the arm deletes the memo when the recomputed absent set is empty");
    });

    test("an id that changes inside the window falls back to the claim ladder", () => {
        const previous = wire("m", 12);
        const session = sessionOf({ order: previous, coveredIds: ["m0", "m1", "m5"] });
        const rewritten = [...previous];
        // Same bytes under a new id: only the general ladder can prove the
        // covered core moved to the new slot.
        rewritten[5] = msg("x5", "assistant", previous[5]!.text as string);
        rewritten.push(...wire("n", 2));

        let result!: ReturnType<typeof reconcileFoldCoverage>;
        fingerprintWork(() => { result = reconcileFoldCoverage(session, rewritten, opts()); });

        assert.equal(result.kind, "reanchored");
        assert.equal(result.claims, 1);
        assert.notEqual(session.metadata.foldCoverageByBlock, undefined, "the ladder persisted coverage evidence");
    });

    test("a changed absent-set falls back to the claim ladder", () => {
        const previous = wire("m", 12);
        const session = sessionOf({ order: previous, coveredIds: ["m0", "m1", "gone"], absent: [] });

        let result!: ReturnType<typeof reconcileFoldCoverage>;
        fingerprintWork(() => { result = reconcileFoldCoverage(session, [...previous, ...wire("n", 2)], opts()); });

        assert.notEqual(result.kind, "resend", "a newly absent covered id must not read as a clean resend");
        assert.notEqual(session.metadata.foldCoverageByBlock, undefined, "the ladder persisted coverage evidence");
        assert.deepEqual(session.metadata.foldAbsentCovered, ["gone"]);
    });

    test("a dirty previous pass falls back to the claim ladder", () => {
        const previous = wire("m", 12);
        const session = sessionOf({ order: previous, coveredIds: ["m0", "m1"], clean: false });

        fingerprintWork(() => {
            reconcileFoldCoverage(session, [...previous, ...wire("n", 2)], opts());
        });

        assert.notEqual(session.metadata.foldCoverageByBlock, undefined,
            "a pass with claims/reaps must be re-judged by the ladder, not trusted as a resend");
    });

    test("an oversized appended tail falls back to the claim ladder", () => {
        const previous = wire("m", 12);
        const session = sessionOf({ order: previous, coveredIds: ["m0", "m1"] });
        const extended = [...previous, ...wire("n", 600)];

        let result!: ReturnType<typeof reconcileFoldCoverage>;
        fingerprintWork(() => { result = reconcileFoldCoverage(session, extended, opts()); });

        assert.equal(result.kind, "resend");
        assert.notEqual(session.metadata.foldCoverageByBlock, undefined,
            "beyond the delta cap the ladder, not the fast path, judges the wire");
        const positions = session.metadata.foldPositions as { ids: string[] };
        assert.equal(positions.ids.length, Math.min(extended.length, 32768));
    });

    test("a rewritten shorter wire never takes the fast path", () => {
        const previous = wire("m", 12);
        const session = sessionOf({ order: previous, coveredIds: ["m0", "m1"] });

        let result!: ReturnType<typeof reconcileFoldCoverage>;
        fingerprintWork(() => { result = reconcileFoldCoverage(session, previous.slice(0, 8), opts()); });

        assert.notEqual(result.kind, "resend", "compaction is not an extension");
        assert.equal(session.metadata.foldCoverageByBlock, undefined);
    });
});
