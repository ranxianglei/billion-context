// #8394: a compress receipt that REFUSED or folded NOTHING (no-op) must be
// classified as non-success, or the loop's failed-only brake never fires and a
// compress-only round spins to MAX_LOOP_ROUNDS with finishReason "length".
//
// Two surfaces are pinned here:
//  1. proxyToolResultFailed — the loop's failure classifier. #5383 made the
//     structured outcome authoritative (compress failed iff "refused"); #8394
//     extends that to the no-op class (outcome "applied" but blocksCreated 0 —
//     the kernel folded nothing because every range was already covered).
//  2. buildVisibilityMarker — the client-visible icon. It scanned for FAILED /
//     "not found" / "is required" but ignored REFUSED/refused, so a refusal
//     receipt rendered with the 📦 success icon.
import { test } from "node:test";
import assert from "node:assert/strict";
import { proxyToolResultFailed, buildVisibilityMarker } from "../src/loop/core.ts";

const REFUSED_RECEIPT =
    "[Compression REFUSED: unprompted compression is disabled on this route (compress.requireNudge) — you may only call compress while a nudge credit is live. Continue the task without folding.]";
const REFUSED_LOWER_RECEIPT =
    "[Compression refused: this call carried no usable ranges and the compress circuit breaker is still armed (3 consecutive failures). Continue your task without compressing.]";
const NOOP_RECEIPT =
    "[Compression no-op: nothing was folded and nothing failed — every requested range was already folded or protected. Continue your current task.]";
const SUCCESS_RECEIPT =
    "[Compressed m00001–m00002 → 1 block(s), ~500 tokens saved. Summary: did the task setup.]";

test("#8394 proxyToolResultFailed: a REFUSED compress is failed", () => {
    assert.equal(
        proxyToolResultFailed({ name: "compress", outcome: "refused", blocksCreated: 0, result: REFUSED_RECEIPT }),
        true,
        "outcome refused → failed (the #5383 contract, unchanged)",
    );
});

test("#8394 proxyToolResultFailed: a no-op compress (applied, 0 blocks) is failed", () => {
    // The #8394 extension: outcome "applied" alone is NOT enough — a no-op fold
    // created zero blocks, so it achieved nothing and must not count as success.
    assert.equal(
        proxyToolResultFailed({ name: "compress", outcome: "applied", blocksCreated: 0, result: NOOP_RECEIPT }),
        true,
        "applied + blocksCreated 0 → failed (no-op folded nothing)",
    );
});

test("#8394 proxyToolResultFailed: a genuine fold (applied, >0 blocks) is NOT failed", () => {
    assert.equal(
        proxyToolResultFailed({ name: "compress", outcome: "applied", blocksCreated: 2, result: SUCCESS_RECEIPT }),
        false,
        "applied + blocksCreated > 0 → success (a real fold)",
    );
});

test("#5383 contract preserved: a partial fold (>0 blocks) is NOT failed", () => {
    assert.equal(
        proxyToolResultFailed({ name: "compress", outcome: "partial", blocksCreated: 1, result: "[Compressed …] some ranges failed" }),
        false,
        "partial + blocksCreated > 0 → not failed (some ranges folded)",
    );
});

test("#8394 proxyToolResultFailed: non-compress tools fail on outcome failure only", () => {
    assert.equal(
        proxyToolResultFailed({ name: "decompress", outcome: "failure", result: "[Decompress FAILED] block not found" }),
        true,
        "decompress failure → failed",
    );
    assert.equal(
        proxyToolResultFailed({ name: "decompress", outcome: "success", result: "[Decompressed] block restored" }),
        false,
        "decompress success → not failed",
    );
    // A decompress that reports applied/success with 0 blocks is NOT caught by
    // the no-op rule — that rule is compress-only.
    assert.equal(
        proxyToolResultFailed({ name: "decompress", outcome: "success", blocksCreated: 0, result: "[Decompressed]" }),
        false,
        "the blocksCreated===0 rule is compress-only",
    );
});

test("#5383 fallback preserved: no outcome → first-line FAILED keyword", () => {
    assert.equal(
        proxyToolResultFailed({ name: "compress", result: "[Compression FAILED: bad range]\nmore detail" }),
        true,
        "first line FAILED → failed (legacy envelope without outcome)",
    );
    assert.equal(
        proxyToolResultFailed({ name: "compress", result: "[Compressed m00001 → 1 block]\nsummary quoting an earlier FAILED result" }),
        false,
        "FAILED only in a later summary line → not failed (first line is authoritative)",
    );
});

test("#8394 buildVisibilityMarker: a REFUSED receipt renders the ❌ icon", () => {
    const marker = buildVisibilityMarker("compress", REFUSED_RECEIPT);
    assert.ok(marker.includes("❌"), `REFUSED receipt must show ❌, got: ${marker}`);
    assert.ok(!marker.includes("📦"), `REFUSED receipt must not show the 📦 success icon, got: ${marker}`);
});

test("#8394 buildVisibilityMarker: a lowercase refused receipt renders the ❌ icon", () => {
    const marker = buildVisibilityMarker("compress", REFUSED_LOWER_RECEIPT);
    assert.ok(marker.includes("❌"), `refused receipt must show ❌, got: ${marker}`);
});

test("#8394 buildVisibilityMarker: a no-op receipt keeps the 📦 icon (nothing failed)", () => {
    // The no-op receipt says "nothing failed" — 📦 is honest for it; only the
    // internal classification treats it as non-success to stop the spin.
    const marker = buildVisibilityMarker("compress", NOOP_RECEIPT);
    assert.ok(marker.includes("📦"), `no-op receipt keeps 📦, got: ${marker}`);
    assert.ok(!marker.includes("❌"), `no-op receipt must not show ❌, got: ${marker}`);
});

test("#8394 buildVisibilityMarker: a genuine success keeps the 📦 icon", () => {
    const marker = buildVisibilityMarker("compress", SUCCESS_RECEIPT);
    assert.ok(marker.includes("📦"), `success receipt keeps 📦, got: ${marker}`);
    assert.ok(!marker.includes("❌"), `success receipt must not show ❌, got: ${marker}`);
});