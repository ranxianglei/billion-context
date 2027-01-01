import test from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";

process.env.NODE_ENV = "test";
// Hermetic config: point at a per-process absent file so these tests never read
// a developer machine's real billion-context.json (which could disable resign).
process.env.BILI_CONFIG_FILE = path.join(tmpdir(), "issue3226-absent-" + process.pid + ".json");
// Fail fast on rejected summaries so the 401 surfaces immediately (no budget burn).
process.env.BILI_REPLAY_RETRY_MAX = "1";
process.env.BILI_REPLAY_RETRY_BASE_MS = "0";

import {
    APIG_RESIGN_CREDENTIAL_HEADER,
    APIG_RESIGN_HEADER,
    APIG_RESIGN_SCHEME,
    encodeApigCredential,
    type ApigCredential,
} from "../src/apig-resign.ts";
import { isPreflightFailFast } from "../src/server.ts";
import { asciiConversation, installFoldTeardown, makeFoldHarness } from "./helpers/preflight-fold.ts";

// #3226 (CodeArts/Huawei-APIG SDK-HMAC-SHA256): the #1884 re-sign arm covers the
// MAIN forward, but the preflight SUMMARIZATION egress was the one body-covering
// lane that still forwarded the inbound signature verbatim. That signature
// covers the ORIGINAL request body, while the summary call ships a body bili
// built itself — so the gateway recomputed the body hash, saw a mismatch, and
// answered 401, which bili treats as a non-retryable auth rejection → the whole
// turn fail-fasted 502 preflight_compress_failed. Compression was therefore dead
// on signed lanes the moment a session crossed the window. These tests pin the
// fix: every summarization egress is re-signed over its OWN bytes, so the
// gateway accepts it and the turn compresses + forwards instead of dying.

const CRED: ApigCredential = { ak: "AKTEST123", sk: "SKTEST456", token: "tok-789" };
const MODEL = "deepseek-v4.1-flash";

// A reply long enough to clear MIN_SUMMARY_CHARS (50) so a summarized range is
// accepted as a real fold rather than diagnosed as an empty/short completion.
const MODEL_REPLY =
    "PREFLIGHT-3226 SUMMARY: the folded segment held a deterministic load-growth payload across several turns; every raw marker is derivable from the seed, so the compressed view loses nothing of value.";

function sha256Hex(data: Uint8Array | string): string {
    return createHash("sha256").update(data).digest("hex");
}

/** Independent verifier: recompute the SDK-HMAC-SHA256 signature from what a
 * server ACTUALLY received (method / full URL / lowercased headers / raw body).
 * Written from the wire format on purpose — it shares no code with the signer.
 * Crucially it fails with "declared payload hash != sha256(body)" when the
 * x-sdk-content-sha256 header does not match sha256(the real body) — the exact
 * #3226 failure mode (a signature computed over one body sent with another). */
function verifySdkHmac(req: {
    method: string;
    url: string;
    headers: Record<string, string | string[] | undefined>;
    body: Buffer;
    sk: string;
}): { ok: boolean; reason?: string } {
    const auth = String(req.headers["authorization"] ?? "");
    const m = /^SDK-HMAC-SHA256 Access=([^,]+),SignedHeaders=([^,]+),Signature=([0-9a-f]{64})$/.exec(auth);
    if (m === null) return { ok: false, reason: `authorization shape: ${auth}` };
    const [, , signedHeaders, sig] = m;
    const names = signedHeaders.split(";");
    if (names.length === 0 || new Set(names).size !== names.length) return { ok: false, reason: "duplicate/empty signed headers" };
    if ([...names].sort().join(";") !== signedHeaders) return { ok: false, reason: "signed headers not sorted" };
    const u = new URL(req.url);
    let uri = u.pathname;
    if (!uri.endsWith("/")) uri += "/";
    const headerVal = (n: string): string => {
        const v = req.headers[n];
        return Array.isArray(v) ? v.join(",") : String(v ?? "");
    };
    const payloadHash = sha256Hex(req.body);
    if (headerVal("x-sdk-content-sha256") !== payloadHash) return { ok: false, reason: "declared payload hash != sha256(body)" };
    const canonical = [
        req.method.toUpperCase(),
        uri,
        u.search.slice(1),
        names.map((n) => `${n}:${headerVal(n)}`).join("\n"),
        "",
        names.join(";"),
        payloadHash,
    ].join("\n");
    const stringToSign = `SDK-HMAC-SHA256\n${headerVal("x-sdk-date")}\n${sha256Hex(canonical)}`;
    const expect = createHmac("sha256", req.sk).update(stringToSign).digest("hex");
    if (expect !== sig) return { ok: false, reason: "signature mismatch" };
    return { ok: true };
}

installFoldTeardown();

// #9437 migration: the e2e form of this test latched the session under
// egress-plane ON, so the preflight fold gate was skipped by design (#9103) and
// the summary egress was never exercised (the old assertion passed vacuously on
// a payload that never crossed the window). The harness drives
// preflightCompressIfNeeded directly on a NON-LATCHED session with a wire body
// that genuinely crosses the 10k window, so the summarization egress actually
// fires — and every summary request is re-signed over its OWN bytes by
// preflightDeps.resign (#3226). The verifying upstream below is the independent
// SDK-HMAC-SHA256 gateway: it recomputes the signature from what it ACTUALLY
// received and 401s on any body/signature disagreement (the exact #3226 failure
// mode: a signature computed over one body sent with another).
test("#3226 signed lane: preflight summarization egress is re-signed over its own body (no 401 body-hash-mismatch)", async () => {
    const calls: Array<{ status: number; rejectReason?: string; headers: Record<string, string | string[] | undefined> }> = [];
    const h = await makeFoldHarness({
        messages: asciiConversation(250, 12),
        mode: "overflow",
        protocol: "openai",
        model: MODEL,
        summaryText: MODEL_REPLY,
        fixedWindow: 10_000,
        configWindow: 10_000,
        // Arm the #1884 re-sign tunnel with the credential marker (the loopback
        // client never puts a usable signature on the wire; bili re-signs every
        // self-built egress from the tunneled credential).
        reqHeaders: {
            [APIG_RESIGN_HEADER]: APIG_RESIGN_SCHEME,
            [APIG_RESIGN_CREDENTIAL_HEADER]: encodeApigCredential(CRED),
        },
        upstreamHandler: (raw, req) => {
            const verdict = verifySdkHmac({
                method: req.method ?? "POST",
                url: "http://" + String(req.headers["host"]) + (req.url ?? "/"),
                headers: req.headers as Record<string, string | string[] | undefined>,
                body: Buffer.from(raw, "utf8"),
                sk: CRED.sk,
            });
            const headers = req.headers as Record<string, string | string[] | undefined>;
            calls.push({ status: verdict.ok ? 200 : 401, rejectReason: verdict.reason, headers });
            if (verdict.ok) {
                return {
                    status: 200,
                    contentType: "application/json",
                    body: JSON.stringify({ id: "cmpl-3226", choices: [{ index: 0, message: { role: "assistant", content: MODEL_REPLY }, finish_reason: "stop" }], usage: { prompt_tokens: 12, completion_tokens: 3 } }),
                };
            }
            return {
                status: 401,
                contentType: "application/json",
                body: JSON.stringify({ error: { code: "APIG.0301", message: "signature verification failed: " + verdict.reason } }),
            };
        },
    });
    try {
        const outcome = await h.run();
        // Preflight genuinely ran AND spent at least one summarization call —
        // otherwise the test would pass trivially on a payload that never
        // crossed the window.
        assert.ok(calls.length >= 1, "expected at least one summarization call, got " + calls.length);
        assert.ok(h.activeBlocks().length > 0, "the re-signed summary must commit a fold block, not just be dispatched");
        assert.equal(isPreflightFailFast(outcome), false, "the signed lane must compress+forward, not fail-fast (pre-fix: 502 preflight_compress_failed on a stale-signature 401)");
        // NO upstream call may have failed signature verification. Pre-fix, the
        // summary call specifically failed with the body-hash mismatch.
        const rejected = calls.filter((c) => c.status === 401);
        assert.equal(rejected.length, 0, "every egress must carry a valid signature over its own body; 401s: " + JSON.stringify(rejected.map((c) => ({ status: c.status, reason: c.rejectReason }))));
        assert.ok(!calls.some((c) => c.rejectReason?.includes("payload hash")), "no body-hash-mismatch may reach the gateway");
        // The loopback arm markers never leak past the proxy onto the wire.
        for (const c of calls) {
            assert.equal(c.headers[APIG_RESIGN_HEADER], undefined, "arm marker stripped before egress");
            assert.equal(c.headers[APIG_RESIGN_CREDENTIAL_HEADER], undefined, "credential NEVER reaches the wire");
        }
        // Every accepted call was re-signed with the tunneled credential (not the
        // stale inbound Access key the client put on the original body).
        assert.ok(calls.every((c) => String(c.headers["authorization"] ?? "").includes("Access=AKTEST123")), "egress re-signed with the tunneled credential");
    } finally {
        await h.teardown();
    }
});
