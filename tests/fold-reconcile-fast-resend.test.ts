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
    // #9062: coverage is the rid interval resolved through the live ref map —
    // seed byRaw sequentially (the way host ingest does) and key the block on
    // [1, coveredIds.length]. A covered id may legitimately be off the wire
    // ("gone") — it still holds its ref.
    const byRaw: Record<string, string> = {};
    const byRef: Record<string, string> = {};
    opts.coveredIds.forEach((id, i) => {
        const ref = `m${String(i + 1).padStart(5, "0")}`;
        byRaw[id] = ref;
        byRef[ref] = id;
    });
    return {
        id: "s1",
        state: {
            blocks: [{
                active: true,
                blockId: "b1",
                startSeq: 1,
                endSeq: opts.coveredIds.length,
            }],
            messageRefs: { byRaw, byRef },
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
        const stateBefore = JSON.stringify(session.state);

        let result!: ReturnType<typeof reconcileFoldCoverage>;
        const work = fingerprintWork(() => { result = reconcileFoldCoverage(session, extended, opts()); });

        assert.equal(result.kind, "resend");
        assert.equal(work, 2, "the fast path fingerprints only the appended tail");
        assert.equal(session.metadata.foldCoverageByBlock, undefined, "the fast path records no coverage evidence");
        const positions = session.metadata.foldPositions as { ids: string[]; canon: string[] };
        assert.deepEqual(positions.ids, extended.slice(2).map((m) => m.id));
        assert.equal(positions.canon.length, positions.ids.length);
        assert.deepEqual(session.metadata.foldAnchorOrder, positions.ids);
        // #9062: coverage lives in the block's rid interval + the live ref
        // map — the fast path must leave BOTH byte-identical.
        assert.equal(JSON.stringify(session.state), stateBefore, "the fast path must not touch coverage");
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
