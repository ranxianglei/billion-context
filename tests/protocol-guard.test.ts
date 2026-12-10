/**
 * Egress-plane protocol guard (#8530 follow-up): when the egress plane is on,
 * a plugin-lane request must speak the x-bili-env envelope protocol and carry
 * nothing but allowlisted headers. This suite pins both directions (#3617):
 *
 *   - a request carrying non-protocol headers (W3C/B3 tracing junk, opencode's
 *     x-opencode-client/-project, or a legacy x-bili-* transport carrier) is
 *     flagged for rejection, with the offending names surfaced;
 *   - a request whose headers are all on-protocol is NOT flagged;
 *   - the guard does not apply at all when the egress plane is off or the
 *     request is not on the plugin lane (no x-bili-plugin).
 *
 * The header fixture below is the real opencode title-sidecar request the owner
 * pasted when asking for the guard — the four rejected names are exactly the
 * injected junk; everything else on that request is legitimate protocol.
 */
import { strict as assert } from "node:assert";
import test from "node:test";

import {
    PROTOCOL_HEADER_ALLOWLIST,
    inspectProtocolHeaders,
    protocolGuardApplies,
} from "../src/server/protocol-guard.ts";

const EG_ON = "1";
const EG_OFF = "0";

/** The exact header set of the owner's real opencode title-sidecar request.
 *  b3 / traceparent / x-opencode-client / x-opencode-project are injected
 *  junk; the rest is the legitimate envelope-protocol surface. */
const OWNER_DUMP_HEADERS: Record<string, string> = {
    authorization: "Bearer x",
    "content-type": "application/json",
    "user-agent": "opencode/latest/2.4.3/cli",
    b3: "d9c7ebec3c92d36d75db4779e5ef7337-419dec9e582bc0b4-1-a67e349ba6daa433",
    traceparent: "00-d9c7ebec3c92d36d75db4779e5ef7337-419dec9e582bc0b4-01",
    "x-bili-plugin": "opencode",
    "x-bili-plugin-agent": "title",
    "x-bili-plugin-context-window": "262144",
    "x-bili-plugin-conversation": "ses_d9fab80fdffesttBd6FhACBfI1",
    "x-bili-plugin-instructions-mutable": "1",
    "x-bili-plugin-max-output": "49152",
    "x-bili-plugin-model": "qwen4-35b-a3b",
    "x-opencode-client": "cli",
    "x-opencode-project": "f3fe5465da6604131293d3953972c7cc7017baf6",
    "x-opencode-session": "ses_d9fab80fdffesttBd6FhACBfI1",
    "x-opencode-session-id": "ses_d9fab80fdffesttBd6FhACBfI1",
    "x-session-affinity": "ses_d9fab80fdffesttBd6FhACBfI1",
    "x-session-id": "ses_d9fab80fdffesttBd6FhACBfI1",
    connection: "keep-alive",
    accept: "*/*",
    host: "127.0.0.1:18788",
    "accept-encoding": "gzip, deflate, br, zstd",
    "content-length": "2225",
};

test("inspectProtocolHeaders flags the injected junk on the owner's real request", () => {
    const rejected = inspectProtocolHeaders(OWNER_DUMP_HEADERS);
    assert.deepEqual(rejected, ["b3", "traceparent", "x-opencode-client", "x-opencode-project"]);
});

test("inspectProtocolHeaders rejects every legacy x-bili transport carrier", () => {
    // Each of these is a superseded transport / id channel, not the envelope.
    const carriers = [
        "x-bili-msg-ids",
        "x-bili-pf-count",
        "x-bili-pf-seq",
        "x-bili-pf-tail-ids",
        "x-bili-pf-delta",
        "x-bili-plugin-turn",
        "x-bili-turn-id",
        "x-bili-msgid-mode",
    ];
    for (const carrier of carriers) {
        assert.ok(
            !PROTOCOL_HEADER_ALLOWLIST.has(carrier),
            `${carrier} must not be on the allowlist`,
        );
        assert.deepEqual(
            inspectProtocolHeaders({ [carrier]: "v" }),
            [carrier],
            `${carrier} alone must be flagged`,
        );
    }
});

test("inspectProtocolHeaders passes a fully on-protocol header set", () => {
    // The owner's dump minus the four junk headers is clean.
    const clean: Record<string, string> = { ...OWNER_DUMP_HEADERS };
    delete clean.b3;
    delete clean.traceparent;
    delete clean["x-opencode-client"];
    delete clean["x-opencode-project"];
    assert.deepEqual(inspectProtocolHeaders(clean), []);
});

test("inspectProtocolHeaders is case-insensitive and surfaces every offender", () => {
    // Header names are case-insensitive on the wire; the guard lowercases them.
    assert.deepEqual(
        inspectProtocolHeaders({ B3: "a", Traceparent: "b", Accept: "*/*" }),
        ["b3", "traceparent"],
    );
});

test("inspectProtocolHeaders returns a sorted, de-duplicated-by-name list", () => {
    const rejected = inspectProtocolHeaders({
        "x-opencode-project": "p",
        b3: "t",
        tracestate: "s",
        "x-opencode-client": "c",
    });
    assert.deepEqual(rejected, ["b3", "tracestate", "x-opencode-client", "x-opencode-project"]);
});

test("protocolGuardApplies: fires only for plugin-lane traffic with egress on", () => {
    const prev = process.env.BILI_ROLLOUT_EGRESS_PLANE;
    try {
        // Egress on + plugin lane → guard applies.
        process.env.BILI_ROLLOUT_EGRESS_PLANE = EG_ON;
        assert.equal(protocolGuardApplies({ "x-bili-plugin": "opencode" }), true);
        // Egress on + no plugin announcement → guard does NOT apply.
        assert.equal(protocolGuardApplies({ "x-session-id": "s" }), false);
        // Egress off + plugin lane → guard does NOT apply.
        process.env.BILI_ROLLOUT_EGRESS_PLANE = EG_OFF;
        assert.equal(protocolGuardApplies({ "x-bili-plugin": "opencode" }), false);
    } finally {
        if (prev === undefined) delete process.env.BILI_ROLLOUT_EGRESS_PLANE;
        else process.env.BILI_ROLLOUT_EGRESS_PLANE = prev;
    }
});

test("allowlist keeps the consumed identity + plugin surfaces", () => {
    // Regression guard: these are all genuinely consumed downstream; if one is
    // ever dropped from the allowlist, real plugin traffic would 400.
    const mustKeep = [
        "x-bili-plugin",
        "x-bili-plugin-conversation",
        "x-bili-plugin-agent",
        "x-session-id",
        "x-session-affinity",
        "x-opencode-session",
        "x-opencode-session-id",
        "x-acp-session",
        "x-claude-code-session-id",
        "anthropic-beta",
        "authorization",
        "user-agent",
    ];
    for (const h of mustKeep) {
        assert.ok(PROTOCOL_HEADER_ALLOWLIST.has(h), `${h} must stay allowlisted`);
    }
});

test("inspectProtocolHeaders tolerates auto-attached client-runtime families", () => {
    // undici `fetch` plumbing (`sec-fetch-mode`, what Node's fetch adds) and the
    // OpenAI (stainless) SDK telemetry (`x-stainless-*`) are emitted by the HTTP
    // client itself and cannot be stripped by the plugin author. Rejecting them
    // 400s every real plugin host under egress-on — the #8551 allowlist baseline
    // missed them (egress bench + gate-stub-cells dsh cell proved it). Positive
    // direction of #3617: these MUST pass.
    const runtimeNoise: Record<string, string> = {
        "sec-fetch-mode": "cors",
        "sec-fetch-site": "same-origin",
        "sec-fetch-dest": "empty",
        "x-stainless-arch": "arm64",
        "x-stainless-lang": "js",
        "x-stainless-runtime-version": "v22.1.0",
        "x-stainless-retry-count": "0",
    };
    assert.deepEqual(inspectProtocolHeaders(runtimeNoise), []);
});

test("inspectProtocolHeaders prefix tolerance does not widen the allowlist", () => {
    // Negative direction of #3617: the prefix tolerance is exactly the two
    // runtime families — unrelated headers (tracing junk, opencode sidecar
    // stamps, legacy pf carriers) still fail loudly, and a header that merely
    // CONTAINS the family name but does not start with it is still rejected.
    assert.deepEqual(
        inspectProtocolHeaders({
            "sec-fetch-mode": "cors",
            "x-stainless-arch": "arm64",
            b3: "t",
            "x-opencode-client": "cli",
            "x-bili-pf-count": "5",
            "xsec-fetch-mode": "evil",
        }),
        ["b3", "x-bili-pf-count", "x-opencode-client", "xsec-fetch-mode"],
    );
});

test("inspectProtocolHeaders tolerates the codex / OpenAI-compatible client wire headers", () => {
    // Positive direction of #3617: the real codex CLI stamps these on every
    // request to an OpenAI-compatible endpoint (the pi codex-responses WS lane).
    // They are API conventions / client metadata, not state-smuggling carriers,
    // so they MUST pass — the #8551 baseline missed them and 400'd every real
    // codex request (e2e-pi-codex-ws proved it). This is the EXACT rejected set
    // from that CI failure, plus the two sibling openai-* headers the codebase
    // already reads (src/codex-catalog-cache.ts).
    const codexHeaders: Record<string, string> = {
        "cache-control": "no-cache",
        "chatgpt-account-id": "acct-123",
        "openai-beta": "responses_websockets=2024-09-30",
        originator: "codex_cli_rs",
        pragma: "no-cache",
        "x-client-request-id": "req-abc",
        "openai-organization": "org-123",
        "openai-project": "proj-123",
    };
    assert.deepEqual(inspectProtocolHeaders(codexHeaders), []);
});

test("allowlist keeps the codex / OpenAI client wire headers", () => {
    // Regression guard: if any of these is dropped, real codex traffic 400s.
    const mustKeep = [
        "cache-control",
        "pragma",
        "originator",
        "openai-beta",
        "openai-organization",
        "openai-project",
        "chatgpt-account-id",
        "x-client-request-id",
    ];
    for (const h of mustKeep) {
        assert.ok(PROTOCOL_HEADER_ALLOWLIST.has(h), `${h} must stay allowlisted`);
    }
});

test("inspectProtocolHeaders tolerates the anthropic + google client SDK headers", () => {
    // Positive direction of #3617: the dsh-anthropic / dsh-google native lanes ride
    // the anthropic / google SDKs, which stamp their own auth + version headers on
    // every request. They are legitimate SDK surface, not state-smuggling carriers,
    // so they MUST pass — the #8551 baseline missed them and 400'd every real
    // anthropic / google request (the local gate dsh-anthropic / dsh-google lanes
    // proved it: x-api-key / anthropic-version / x-goog-api-key / ... rejected).
    const vendorHeaders: Record<string, string> = {
        "x-api-key": "sk-ant-xxx", // anthropic auth (exact-match allowlist)
        "anthropic-version": "2023-06-01", // anthropic- prefix
        "anthropic-dangerous-direct-browser-access": "true", // anthropic- prefix
        "x-goog-api-key": "goog-xxx", // x-goog- prefix
        "x-goog-api-client": "gl-node/18.17.0", // x-goog- prefix
    };
    assert.deepEqual(inspectProtocolHeaders(vendorHeaders), []);
});

test("allowlist keeps the anthropic + google client SDK headers", () => {
    // Regression guard: if any of these is dropped, real anthropic / google traffic
    // 400s under egress-on. Checked via tolerance (not exact membership) because
    // the vendor families are tolerated as PREFIXES, not exact entries.
    const mustKeep = [
        "x-api-key",
        "anthropic-version",
        "anthropic-dangerous-direct-browser-access",
        "x-goog-api-key",
        "x-goog-api-client",
    ];
    for (const h of mustKeep) {
        assert.deepEqual(
            inspectProtocolHeaders({ [h]: "v" }),
            [],
            `${h} must stay tolerated (allowlist or prefix)`,
        );
    }
});

test("inspectProtocolHeaders vendor prefix tolerance does not over-widen", () => {
    // Negative direction of #3617 for the new vendor prefixes: a header that
    // merely CONTAINS the family name but does not START with it is still
    // rejected (the prefixes are exact `-`-terminated family roots).
    assert.deepEqual(
        inspectProtocolHeaders({
            "anthropic-version": "2023-06-01", // tolerated (prefix)
            "x-goog-api-key": "goog-xxx", // tolerated (prefix)
            "anthropically-metadata": "x", // rejected (contains, not prefix)
            "x-googly-thing": "y", // rejected (contains, not prefix)
        }),
        ["anthropically-metadata", "x-googly-thing"],
    );
});