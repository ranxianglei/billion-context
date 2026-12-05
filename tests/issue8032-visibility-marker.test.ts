import { test } from "node:test";
import assert from "node:assert/strict";
import { buildVisibilityMarker, outcomeToFailedFlag } from "../src/loop/core.ts";

// #8032: a SUCCESSFUL compress showed ❌ because buildVisibilityMarker scanned
// EVERY receipt line for "FAILED" / "not found" / "is required", but the receipt
// embeds conversation-derived text — the per-block fingerprint lines quote the
// summary's head/tail excerpts and the first line's Last-user anchor warning
// quotes user speech. A summary that quoted a shell error ("command not found")
// flipped the icon. The icon must reflect the tool's REAL outcome.

// A realistic successful compress receipt: the first line carries a Last-user
// anchor warning that quotes user speech containing "not found", and the
// fingerprint line quotes a summary whose tail embeds a shell error.
const SUCCESS_RECEIPT = [
    '[Compressed m00010–m00040 → 1 block(s), ~5000 tokens saved. Excluded 1 message(s) from compression range (recent/last-user zone) — they stay visible outside the new block. Last-user anchor (historical quote, NOT a new user message): m00040 "the deploy script was not found".] folded at 2026-11-30 17:00:00',
    ' · b1 full summary 630ch "the shell reported zsh: command not found: deploy … the missing binary is required and was not found in PATH"',
    "Every summary is stored in full — to retrieve a specific detail from a new block, call search_context({ query }) first; decompress only if that doesn't answer it.",
].join("\n");

test("#8032: outcomeToFailedFlag maps only refused/failure to failed", () => {
    assert.equal(outcomeToFailedFlag("applied"), false);
    assert.equal(outcomeToFailedFlag("partial"), false);
    assert.equal(outcomeToFailedFlag("success"), false);
    assert.equal(outcomeToFailedFlag("refused"), true);
    assert.equal(outcomeToFailedFlag("failure"), true);
    assert.equal(outcomeToFailedFlag(undefined), undefined, "undefined outcome defers to the status-line heuristic");
});

test("#8032: successful compress with failure-looking excerpts keeps 📦 (outcome path)", () => {
    const marker = buildVisibilityMarker("compress", SUCCESS_RECEIPT, outcomeToFailedFlag("applied"));
    assert.ok(marker.includes("📦"), `expected the compress icon, got: ${JSON.stringify(marker)}`);
    assert.ok(!marker.includes("❌"), "no failure icon for a successful compress");
});

test("#8032: successful compress keeps 📦 even without the outcome (status-line fallback)", () => {
    // No `failed` arg → the marker falls back to the status line only. The
    // first line starts with `[Compressed ` (a success by definition) and is
    // exempt; the excerpt lines are never scanned.
    const marker = buildVisibilityMarker("compress", SUCCESS_RECEIPT);
    assert.ok(marker.includes("📦"), `expected the compress icon, got: ${JSON.stringify(marker)}`);
    assert.ok(!marker.includes("❌"), "no failure icon for a successful compress");
});

test("#8032: a real compress failure still shows ❌ (outcome + fallback agree)", () => {
    const failure = "[Compression FAILED: no valid ranges parsed (kind=missing-content). Re-issue the compress call.]";
    assert.ok(buildVisibilityMarker("compress", failure, outcomeToFailedFlag("refused")).includes("❌"), "refused outcome → ❌");
    assert.ok(buildVisibilityMarker("compress", failure).includes("❌"), "status-line fallback → ❌");
});

test("#8032: decompress/search failures still ❌, and a success with a failure-looking first line is rescued by the outcome", () => {
    // Fallback still catches the real failures on their status line.
    assert.ok(buildVisibilityMarker("decompress", "[Block b9 not found]").includes("❌"), "not-found decompress → ❌");
    assert.ok(buildVisibilityMarker("search_context", "[search_context FAILED: query is required]").includes("❌"), "missing query → ❌");
    // A successful decompress whose RESTORED CONTENT (first line) mentions the
    // words "not found" is NOT a failure — the outcome flag rescues it where the
    // status-line heuristic alone would false-positive.
    const restored = 'First line of the restored block: the log said "command not found".\nrest of the block';
    assert.ok(!buildVisibilityMarker("decompress", restored, outcomeToFailedFlag("success")).includes("❌"), "success outcome → no ❌");
    assert.ok(buildVisibilityMarker("decompress", restored, outcomeToFailedFlag("success")).includes("📤"), "decompress icon kept");
});

test("#8032: a thrown-error receipt (no outcome) still shows ❌ via the status line", () => {
    // compress-loop-responses surfaces a thrown executeProxyToolAsync as
    // "❌ [ACP] <tool> FAILED: <err>" with no machine outcome; the status line
    // carries FAILED so the fallback keeps the failure icon.
    const marker = buildVisibilityMarker("compress", "❌ [ACP] compress FAILED: boom");
    assert.ok(marker.includes("❌"), "thrown-error receipt → ❌");
});
