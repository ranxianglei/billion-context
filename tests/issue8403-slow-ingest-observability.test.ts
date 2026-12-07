/**
 * #8403 observability: the slow-ingest warn line must NAME why the delta fast
 * path fell back, instead of the operator guessing from `path=full` alone.
 *
 * The mechanism: `planIngestDelta` gains an OPTIONAL out-param `refusal` that
 * records WHICH refusal fired when it returns null. `ingestDelta` maps that
 * (plus its own pre-plan refusals) onto a `fallback` reason, and `record()`
 * appends `H=` (record size) / `K=` (delta increment) / `fallback=` /
 * `origin=` to the warn line. This is log-only — no decision reads these.
 *
 * These tests pin the refusal-reason mapping in BOTH directions (gate
 * discipline): every refusal shape sets the exact reason, and a delta that
 * APPLIES leaves the reason unset. The warn line itself only fires above
 * SLOW_INGEST_WARN_MS (500ms), which a unit ingest never reaches, so the
 * testable unit is the out-param, not the formatted string.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { UnifiedStore } from "../src/storage/store.ts";
import { UnifiedShadow } from "../src/storage/shadow.ts";
import { planIngestDelta, type LegacySessionLike } from "../src/storage/ingest.ts";
import type { CoreMessage } from "acp-kernel";

process.env.BILI_PERSIST_ZSTD = "0";
const hermetic = fs.mkdtempSync(path.join(os.tmpdir(), "bili-8403-hermetic-"));
process.env.BILI_CONFIG_FILE = path.join(hermetic, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "legacy";

function tmpdir(prefix: string): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rmBestEffort(p: string): void {
    try {
        fs.rmSync(p, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {
        /* leaked temp dir on a Windows runner is harmless */
    }
}

function msg(i: number, text = `hello ${i}`): CoreMessage {
    return { id: `h_msg${i}`, role: i % 2 === 0 ? "user" : "assistant", contentType: "text", text } as CoreMessage;
}

function mkLegacy(id: string, lastMessages: LegacySessionLike["lastMessages"], pluginSnapshot?: LegacySessionLike["pluginSnapshot"]): LegacySessionLike {
    return {
        id,
        createdAt: 1_000,
        lastSeen: 2_000,
        meta: { protocol: "anthropic" },
        stats: { requests: 1 },
        metadata: {},
        state: {
            blocks: [],
            messageRefs: { byRaw: {}, byRef: {} },
            nextBlockId: 1,
            nextRunId: 1,
        },
        blockContents: new Map(),
        lastMessages,
        lastMessagesFolded: false,
        pluginSnapshot,
    };
}

function openShadow(dir: string): { shadow: UnifiedShadow; store: UnifiedStore } {
    const store = UnifiedStore.open(path.join(dir, "index.db"));
    const shadow = UnifiedShadow.maybeOpen(dir, { BILI_STORAGE_UNIFIED: "shadow" }, (r) => r as LegacySessionLike);
    assert.ok(shadow, "shadow mode sidecar must open");
    return { shadow, store };
}

const ANY_BOUNDARY = { msgId: "h_msg-any", contentHash: "h_any" };

test("planIngestDelta: each refusal shape sets the exact fallback reason", () => {
    // Table of (case name, build legacy, planIngestDelta args, expected reason).
    // Every row asserts the delta returns null AND the out-param names why.
    const cases: Array<{
        name: string;
        legacy: LegacySessionLike;
        watermark: number;
        trustedTailSeqs: number[];
        boundary: { msgId: string; contentHash: string };
        hasRawTail: boolean;
        head?: { msgId: string } | null;
        reason: string;
    }> = [
        {
            name: "plugin-snapshot",
            legacy: mkLegacy("obs-snap", [msg(0), msg(1)], [msg(0)]),
            watermark: 1,
            trustedTailSeqs: [0, 1],
            boundary: ANY_BOUNDARY,
            hasRawTail: true,
            reason: "plugin-snapshot",
        },
        {
            name: "decomposition-log",
            legacy: (() => {
                const l = mkLegacy("obs-decomp", [msg(0), msg(1)]);
                l.decompositionLog = [msg(0)];
                return l;
            })(),
            watermark: 1,
            trustedTailSeqs: [0, 1],
            boundary: ANY_BOUNDARY,
            hasRawTail: true,
            reason: "decomposition-log",
        },
        {
            name: "no-tail",
            legacy: mkLegacy("obs-notail", undefined),
            watermark: 1,
            trustedTailSeqs: [0],
            boundary: ANY_BOUNDARY,
            hasRawTail: true,
            reason: "no-tail",
        },
        {
            name: "empty-trusted-prefix",
            legacy: mkLegacy("obs-empty", [msg(0)]),
            watermark: 0,
            trustedTailSeqs: [],
            boundary: ANY_BOUNDARY,
            hasRawTail: true,
            reason: "empty-trusted-prefix",
        },
        {
            name: "invalid-watermark",
            legacy: mkLegacy("obs-badwm", [msg(0), msg(1)]),
            watermark: -1,
            trustedTailSeqs: [0, 1],
            boundary: ANY_BOUNDARY,
            hasRawTail: true,
            reason: "invalid-watermark",
        },
        {
            // The reporter's empty-delta-on-folded-session shape: an
            // envelope re-render with the SAME identities but no raw tail.
            name: "equal-length-envelope-render",
            legacy: mkLegacy("obs-eqrender", [msg(0), msg(1)]),
            watermark: 1,
            trustedTailSeqs: [0, 1],
            boundary: ANY_BOUNDARY,
            hasRawTail: false,
            reason: "equal-length-envelope-render",
        },
        {
            name: "tail-shorter-than-prefix",
            legacy: mkLegacy("obs-short", [msg(0)]),
            watermark: 1,
            trustedTailSeqs: [0, 1],
            boundary: ANY_BOUNDARY,
            hasRawTail: true,
            reason: "tail-shorter-than-prefix",
        },
        {
            name: "watermark-tailseq-mismatch",
            legacy: mkLegacy("obs-wmmismatch", [msg(0), msg(1), msg(2)]),
            watermark: 5,
            trustedTailSeqs: [0, 1],
            boundary: ANY_BOUNDARY,
            hasRawTail: true,
            reason: "watermark-tailseq-mismatch",
        },
        {
            name: "boundary-identity-mismatch",
            legacy: mkLegacy("obs-bndmismatch", [msg(0), msg(1), msg(2)]),
            watermark: 1,
            trustedTailSeqs: [0, 1],
            boundary: { msgId: "h_msg-WRONG", contentHash: "h_wrong" },
            hasRawTail: true,
            reason: "boundary-identity-mismatch",
        },
    ];

    for (const c of cases) {
        const refusal: { reason?: string } = {};
        const plan = planIngestDelta(c.legacy, c.watermark, c.trustedTailSeqs, c.boundary, c.hasRawTail, c.head ?? null, refusal);
        assert.equal(plan, null, `${c.name}: delta must refuse (return null)`);
        assert.equal(refusal.reason, c.reason, `${c.name}: refusal reason must be "${c.reason}", got "${refusal.reason}"`);
    }
});

test("planIngestDelta: a delta that applies leaves the refusal reason unset", () => {
    const dir = tmpdir("bili-8403-pos-");
    try {
        const { shadow, store } = openShadow(dir);
        try {
            // Full-ingest a 3-message base so a watermark + boundary exist.
            const base = [msg(0), msg(1), msg(2)];
            shadow.record(mkLegacy("obs-pos", base));
            const mark = store.ingestWatermark("obs-pos");
            assert.ok(mark, "watermark must exist after the base ingest");
            const boundary = store.probeIngestBoundary("obs-pos", mark.seq);
            assert.ok(boundary, "boundary probe must resolve");

            // Extend the tail by one message and plan a delta against it.
            const extended = [...base, msg(3)];
            const refusal: { reason?: string } = {};
            const plan = planIngestDelta(
                mkLegacy("obs-pos", extended),
                mark.seq,
                mark.tailSeqs,
                { msgId: boundary.msgId, contentHash: boundary.contentHash },
                true,
                null,
                refusal,
            );
            assert.ok(plan, "the extended tail must produce a delta plan");
            assert.equal(refusal.reason, undefined, "an applied delta must NOT set a refusal reason");
        } finally {
            shadow.close();
            store.close();
        }
    } finally {
        rmBestEffort(dir);
    }
});