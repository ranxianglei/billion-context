// #9400 wiring pin: the compactionTrigger/kernelOptions adapter hooks were
// introduced for the responses lane (#2372/#9174 codex local-compaction
// support) and then silently lost in a decoupling refactor — the gate read as
// wired while every lane left the hooks undefined, so a compaction turn was
// treated as an ordinary turn and the fold-warning suppression contract
// (#9397) had no carrier. #9419 restored the hooks; this file pins the wiring
// so a future refactor cannot drop it silently again:
//   1. the responses adapter reports the compaction trigger fact via
//      hasCompactionTrigger(parsed.input) — the SAME predicate the contract
//      (lane-decisions.ts compactionTrigger doc) names;
//   2. kernelOptions maps isCompactionTrigger → { compactionTrigger,
//      foldWarnSuppressed }, and foldWarnSuppressed stays UNDEFINED (not
//      false) on ordinary turns so the spine's ``?? isTitleGen`` fallback
//      survives (#9397 regression: the unconditional form turned title-gen's
//      fold-warning suppression off for every turn);
//   3. the other three adapters leave both hooks undefined — the spine's
//      ``inA.compactionTrigger?.(parsed) ?? false`` then yields false, exactly
//      the "responses: hasCompactionTrigger(parsed.input); others: false"
//      contract;
//   4. the registry covers all four wire protocols.
import assert from "node:assert";
import test from "node:test";
import { readFileSync } from "node:fs";

process.env.NODE_ENV = "test";

import { CONVERTERS } from "../src/server/lane-converters.ts";
import type { Session } from "../src/session.ts";

function fakeSession(id: string): Session {
    return { id, meta: {}, state: {}, stats: { requests: 0 }, metadata: {} } as unknown as Session;
}

// KernelOptionsArgs is not exported; the hook only destructures
// isCompactionTrigger, but the call must be type-clean, so build the full
// structural argument once.
const kernelArgs = (isCompactionTrigger: boolean) => ({
    dshRebased: false,
    isCompactionTrigger,
    model: undefined,
    resolvedModel: undefined,
    parsed: {},
    reasoning: undefined,
    renderMsgs: [],
    session: fakeSession("s9400"),
    upstreamOrigin: "http://127.0.0.1:0",
    isTitleGen: false,
});

// ---------------------------------------------------------------------------
// 1. responses adapter: compactionTrigger reports the trigger fact
// ---------------------------------------------------------------------------

test("#9400: responses adapter exposes compactionTrigger keyed on parsed.input", () => {
    const adapter = CONVERTERS.responses;
    assert.equal(typeof adapter.compactionTrigger, "function", "responses adapter must wire compactionTrigger (#9400)");
    const trigger = adapter.compactionTrigger!;
    // the codex local-compaction form: last input item carries the trigger type
    assert.equal(trigger({ input: [{ type: "message" }, { type: "compaction_trigger" }] }), true);
    assert.equal(trigger({ input: [{ type: "compaction_trigger" }] }), true);
    // ordinary turns do not trip it
    assert.equal(trigger({ input: [{ type: "message" }] }), false);
    assert.equal(trigger({ input: [] }), false);
    assert.equal(trigger({}), false);
    // order matters: hasCompactionTrigger keys ONLY on the LAST input item
    // (src/codex-compact.ts). A trigger that is not last must NOT trip it —
    // the negative that a regression to some()/includes() would silently
    // pass while changing the contract.
    assert.equal(trigger({ input: [{ type: "compaction_trigger" }, { type: "message" }] }), false,
        "a compaction_trigger that is not the LAST item must not trip the trigger");
});

// ---------------------------------------------------------------------------
// 2. responses adapter: kernelOptions mapping + #9397 foldWarnSuppressed shape
// ---------------------------------------------------------------------------

test("#9400: responses adapter kernelOptions maps isCompactionTrigger through", () => {
    const adapter = CONVERTERS.responses;
    assert.equal(typeof adapter.kernelOptions, "function", "responses adapter must wire kernelOptions (#9400)");
    const kernelOptions = adapter.kernelOptions!;

    const onCompaction = kernelOptions(kernelArgs(true));
    assert.equal(onCompaction.compactionTrigger, true);
    assert.equal(onCompaction.foldWarnSuppressed, true, "compaction turn suppresses the fold warning");

    const onOrdinary = kernelOptions(kernelArgs(false));
    assert.equal(onOrdinary.compactionTrigger, false);
    // #9397: foldWarnSuppressed must be UNDEFINED — not false — on ordinary
    // turns; the unconditional form turned the spine's ``?? isTitleGen``
    // fallback off for EVERY turn and title-gen lost its fold-warning
    // suppression.
    assert.strictEqual(onOrdinary.foldWarnSuppressed, undefined, "#9397: foldWarnSuppressed must stay undefined on ordinary turns");
});

// ---------------------------------------------------------------------------
// 3. other adapters: both hooks stay undefined (the "others: false" contract)
// ---------------------------------------------------------------------------

test("#9400: google/anthropic/openai adapters leave both hooks undefined", () => {
    for (const protocol of ["google", "anthropic", "openai"] as const) {
        const adapter = CONVERTERS[protocol];
        assert.strictEqual(adapter.compactionTrigger, undefined,
            `${protocol} adapter must NOT wire compactionTrigger — the spine's ?? false is the contract`);
        assert.strictEqual(adapter.kernelOptions, undefined,
            `${protocol} adapter must NOT wire kernelOptions — the spine's ?? false is the contract`);
    }
});

// ---------------------------------------------------------------------------
// 4. registry completeness + spine composition (the gate is not a no-op)
// ---------------------------------------------------------------------------

test("#9400: CONVERTERS covers all four wire protocols", () => {
    assert.deepStrictEqual(Object.keys(CONVERTERS).sort(), ["anthropic", "google", "openai", "responses"]);
});

test("#9400: spine composition — responses reports the trigger, others report false", () => {
    // the exact consumption shape from lane-run.ts:
    //   inA.compactionTrigger?.(parsed) ?? false
    const compactionBody = { input: [{ type: "message" }, { type: "compaction_trigger" }], model: "gpt-5" };
    assert.equal(CONVERTERS.responses.compactionTrigger?.(compactionBody) ?? false, true);
    for (const protocol of ["google", "anthropic", "openai"] as const) {
        assert.equal(CONVERTERS[protocol].compactionTrigger?.(compactionBody) ?? false, false,
            `${protocol} must fall through to false on a responses-shaped body`);
    }
});

// ---------------------------------------------------------------------------
// 5. spine consumption pin: the hooks must still be CONSUMED by lane-run.ts
// ---------------------------------------------------------------------------

test("#9400: lane-run.ts still consumes the adapter hooks (the gate is not a no-op)", () => {
    // The original #9400 failure was the inverse of an adapter dropping a hook:
    // the hooks existed but the spine never called them, so the gate read as
    // wired while every turn was ordinary. Pin the consumption so a spine
    // refactor cannot drop the call sites silently (precedent: regex-on-source
    // selftest, scripts/gate/ledger/selftest-rid-reconcile.mjs).
    const src = readFileSync(new URL("../src/server/lane-run.ts", import.meta.url), "utf8");
    // the spine calls the adapter hook and falls back to false (the contract)
    assert.match(src, /inA\.compactionTrigger\?\.\(parsed\)\s*\?\?\s*false/,
        "lane-run.ts must consume inA.compactionTrigger?.(parsed) ?? false");
    // kernelOptions is invoked, and its two outputs are forwarded with the
    // #9397 ``?? isTitleGen`` fallback intact
    assert.match(src, /inA\.kernelOptions\?\.\(/, "lane-run.ts must invoke inA.kernelOptions?.(...)");
    assert.match(src, /kopts\?\.compactionTrigger/, "lane-run.ts must forward kopts?.compactionTrigger to the kernel");
    assert.match(src, /kopts\?\.foldWarnSuppressed\s*\?\?\s*isTitleGen/,
        "lane-run.ts must consume kopts?.foldWarnSuppressed ?? isTitleGen (#9397 fallback)");
});
