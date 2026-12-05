// #8147: the unattributed byte-cap refusal (code bili_gate_oversize_refusal_unattributed_bytes
// at the time; unified to context_too_large by #7244) was hardcoded retryable:true even
// in the media-only-oversize case, where the remedy
// text already says the conversation cannot fit under the ceiling as-is ("the media
// alone already exceeds the ceiling ... Routing through a bili session will not remove
// the media"). The flag contradicted its own message, so a host that honors retryable
// treats a terminal refusal as a transient upstream error and burns a futile retry loop
// (the #8147 field shape: 5 byte-identical retries of a 9.29 MB inline-media body
// against the 8 MiB ceiling — none of them can ever succeed).
//
// Change under test (src/agent/native-intercept.ts): unattributedByteOversizeRefusal
// now derives retryable from the media split — false when the inline media alone
// already exceeds the ceiling (unrecoverable: folding acts on text, not media), true
// otherwise (attribution can return and the text can be folded under the cap).

import test from "node:test";
import assert from "node:assert/strict";
import { unattributedByteOversizeRefusal } from "../src/agent/native-intercept.ts";

const CAP = 8 * 1024 * 1024; // silentDirectBodyCapBytes() default

test("#8147: media-only-oversize (media >= cap) is retryable:false — openai shape", async () => {
    const res = unattributedByteOversizeRefusal("https://api.example.com/v1/chat/completions", {
        bytes: 9_630_000,
        cap: CAP,
        mediaBytes: 9_292_784,
    });
    assert.equal(res.status, 422);
    assert.equal(res.headers.get("x-bili-gate"), "oversize-refusal-unattributed-bytes");
    const j = (await res.json()) as { error: { code: string; retryable: boolean; message: string } };
    assert.equal(j.error.code, "context_too_large");
    assert.equal(j.error.retryable, false);
    assert.match(j.error.message, /media alone already exceeds the ceiling/);
});

test("#8147: media-only-oversize (media >= cap) is retryable:false — /messages shape", async () => {
    const res = unattributedByteOversizeRefusal("https://api.anthropic.com/v1/messages", {
        bytes: 9_630_000,
        cap: CAP,
        mediaBytes: 9_292_784,
    });
    assert.equal(res.status, 422);
    const j = (await res.json()) as { type: string; error: { type: string; retryable: boolean } };
    assert.equal(j.type, "error");
    assert.equal(j.error.type, "invalid_request_error");
    assert.equal(j.error.retryable, false);
});

test("#8147: media + text (media < cap) stays retryable:true — folding can bring it under", async () => {
    const res = unattributedByteOversizeRefusal("https://api.example.com/v1/chat/completions", {
        bytes: 9_630_000,
        cap: CAP,
        mediaBytes: 4_000_000,
    });
    const j = (await res.json()) as { error: { retryable: boolean; message: string } };
    assert.equal(j.error.retryable, true);
    assert.match(j.error.message, /the rest is text a bili-managed session can fold/);
});

test("#8147: text-only (no media split) stays retryable:true — attribution can return", async () => {
    const res = unattributedByteOversizeRefusal("https://api.example.com/v1/chat/completions", {
        bytes: 9_630_000,
        cap: CAP,
    });
    const j = (await res.json()) as { error: { retryable: boolean; message: string } };
    assert.equal(j.error.retryable, true);
    assert.match(j.error.message, /retry after the host re-establishes attribution/);
});
