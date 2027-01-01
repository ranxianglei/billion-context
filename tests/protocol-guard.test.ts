/**
 * Egress-plane protocol guard (#8530 follow-up): when the egress plane is on,
 * a plugin-lane request must speak the x-bili-env envelope protocol and carry
 * nothing but allowlisted headers. This suite pins both directions (#3617):
 *
 *   - a request carrying a legacy x-bili-* transport carrier (x-bili-msg-ids,
 *     x-bili-plugin-turn, ...) or a truly unknown header is flagged for
 *     rejection, with the offending names surfaced;
 *   - a request whose headers are all on-protocol — including the client-runtime
 *     families (sec-fetch-*, x-stainless-*, anthropic-*, x-goog-*), the codex /
 *     OpenAI wire headers, bili's own hop/tunnel markers, the pf watermark +
 *     zcode memory-attribution families, and the third-party tracing / opencode
 *     metadata that real clients cannot drop — is NOT flagged;
 *   - the guard does not apply at all when the egress plane is off or the
 *     request is not on the plugin lane (no x-bili-plugin).
 *
 * The header fixture below is the real opencode title-sidecar request the owner
 * pasted when asking for the guard. Its b3 / traceparent / x-opencode-client /
 * x-opencode-project names were the original strict-baseline rejections; they
 * are unavoidable third-party client metadata, so they were walked back into
 * the allowlist (the guard's documented "re-add as proven to belong" process)
 * and the whole request now passes — rejecting them 400'd every real opencode
 * request (the e2e-opencode-native lane proved it).
 */
import { strict as assert } from "node:assert";
import test from "node:test";

import { _headersForTest, ompIncrementalBeforeSend } from "../src/agent/omp-native.ts";
import { opencodeV1EnvelopeBeforeSend } from "../src/agent/opencode-native.ts";
import {
    PROTOCOL_HEADER_ALLOWLIST,
    inspectProtocolHeaders,
    protocolGuardApplies,
} from "../src/server/protocol-guard.ts";

const EG_ON = "1";
const EG_OFF = "0";

/** The exact header set of the owner's real opencode title-sidecar request.
 *  Every header here is now on-protocol or tolerated (b3 / traceparent /
 *  x-opencode-client / x-opencode-project are unavoidable third-party client
 *  metadata, walked back into the allowlist), so the whole request passes. */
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

test("inspectProtocolHeaders passes the owner's real opencode request", () => {
    // The owner's real request must pass: its b3 / traceparent / x-opencode-*
    // names are unavoidable third-party client metadata, walked back into the
    // allowlist (the guard's documented "re-add as proven to belong" process).
    // Rejecting them 400'd every real opencode request — the e2e-opencode-native
    // lane proved it: "Non-protocol header(s) rejected: b3, traceparent,
    // x-opencode-client, x-opencode-project."
    assert.deepEqual(inspectProtocolHeaders(OWNER_DUMP_HEADERS), []);
});

test("inspectProtocolHeaders rejects every legacy x-bili transport carrier", () => {
    // Each of these is a superseded transport / id channel, not the envelope.
    // (The x-bili-pf-* watermark family was re-allowlisted — it is a live
    // feature-gated path consumed by src/server/fastpath.ts, see the pf/zcode
    // tolerance test below — so it is no longer a rejected carrier. Same for
    // x-bili-turn-id, deliberately walked INTO the prefix allowlist in
    // 7c8cc0e36 — pinned by the flip assertion below.)
    const carriers = [
        "x-bili-msg-ids",
        "x-bili-plugin-turn",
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
    // 7c8cc0e36 pinned the flip: x-bili-turn-id (the #5658 incremental-lane
    // turn correlation id, stripped at egress) is tolerated, not rejected.
    assert.deepEqual(inspectProtocolHeaders({ "x-bili-turn-id": "5" }), []);
});

test("inspectProtocolHeaders is case-insensitive and surfaces every offender", () => {
    // Header names are case-insensitive on the wire; the guard lowercases them.
    // A legacy carrier in any casing is still flagged under its lowercased name.
    assert.deepEqual(
        inspectProtocolHeaders({ "X-Bili-Msg-Ids": "a", Accept: "*/*", "X-Bili-Turn-Id": "b" }),
        ["x-bili-msg-ids"],
    );
});

test("inspectProtocolHeaders returns a sorted list of offenders", () => {
    const rejected = inspectProtocolHeaders({
        "x-bili-plugin-turn": "t",
        "x-bili-msg-ids": "m",
        "x-zzz-unknown": "u",
    });
    assert.deepEqual(rejected, ["x-bili-msg-ids", "x-bili-plugin-turn", "x-zzz-unknown"]);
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
        "x-bili-host-recovery-owner",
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

test("inspectProtocolHeaders tolerates the dsh llm-adapter declaration headers", () => {
    // The real header surface of a dsh compaction call through bili's native
    // relay: the adapter's own x-deepseek-harness-* declarations ride under the
    // bili plugin stamps. Rejecting them 400'd EVERY dsh request under
    // egress-on (the dsh e2e lanes run egress OFF, so CI never saw it).
    const rejected = inspectProtocolHeaders({
        "content-type": "application/json",
        "x-bili-plugin": "dsh",
        "x-bili-plugin-conversation": "ses_dsh1",
        "x-bili-plugin-purpose": "compaction",
        "x-deepseek-harness-session-id": "session-3",
        "x-deepseek-harness-compact": "1",
    });
    assert.deepEqual(rejected, [], "a real dsh compaction call's header surface is on-protocol");
});

test("allowlist keeps the dsh llm-adapter declaration headers", () => {
    assert.ok(PROTOCOL_HEADER_ALLOWLIST.has("x-deepseek-harness-compact"), "the declared-compaction signal");
    assert.ok(PROTOCOL_HEADER_ALLOWLIST.has("x-deepseek-harness-session-id"), "stamped on every dsh call (not consumed for identity, audit #8310)");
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
    // Negative direction of #3617: the prefix tolerance is exactly the runtime
    // families — an unrelated unknown header, and a header that merely CONTAINS
    // a family name but does not START with it, still fail loudly.
    // (x-bili-turn-id itself was deliberately allowlisted in 7c8cc0e36 — the
    // carrier test above pins that flip; it is no longer a rejected name.)
    assert.deepEqual(
        inspectProtocolHeaders({
            "sec-fetch-mode": "cors",
            "x-stainless-arch": "arm64",
            "xsec-fetch-mode": "evil",
            "x-random-thing": "r",
        }),
        ["x-random-thing", "xsec-fetch-mode"],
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

test("inspectProtocolHeaders tolerates bili hop/tunnel + tracing + opencode metadata + content-encoding", () => {
    // Positive direction of #3617: x-bili-hop / x-bili-tunnel are bili's OWN
    // protocol markers (#300 per-server hop chain, src/tunnel-guard.ts tunnel
    // guard); b3 / traceparent / tracestate are W3C/B3 tracing and
    // x-opencode-client / -project are opencode metadata; content-encoding rides
    // the WS→HTTP egress fallback. All are unavoidable on real clients — the
    // e2e-opencode-native and e2e-pi-codex-ws lanes proved rejecting them 400'd
    // every real request ("rejected: x-bili-hop, x-bili-tunnel" / "rejected:
    // content-encoding" / "rejected: b3, traceparent, x-opencode-client,
    // x-opencode-project"). These MUST pass.
    const tolerated: Record<string, string> = {
        "x-bili-hop": "instance-1",
        "x-bili-tunnel": "1",
        b3: "trace-id-span-id-1",
        traceparent: "00-d9c7ebec3c92d36d75db4779e5ef7337-419dec9e582bc0b4-01",
        tracestate: "es=1",
        "x-opencode-client": "cli",
        "x-opencode-project": "proj-123",
        "content-encoding": "gzip",
    };
    assert.deepEqual(inspectProtocolHeaders(tolerated), []);
});

test("allowlist keeps the hop/tunnel + tracing + opencode metadata headers", () => {
    // Regression guard: if any of these is dropped, real opencode / codex WS
    // traffic 400s under egress-on.
    const mustKeep = [
        "x-bili-hop",
        "x-bili-tunnel",
        "b3",
        "traceparent",
        "tracestate",
        "x-opencode-client",
        "x-opencode-project",
        "content-encoding",
    ];
    for (const h of mustKeep) {
        assert.ok(PROTOCOL_HEADER_ALLOWLIST.has(h), `${h} must stay allowlisted`);
    }
});

test("inspectProtocolHeaders tolerates the opencode subagent parent-session headers", () => {
    // Positive direction of #3617 for the subagent lane: whenever the session
    // carries a parentID (subagent / fork sessions), opencode attaches
    // x-opencode-parent-session-id AND x-parent-session-id together — the main
    // session sends neither, so no e2e lane had ever proven them. The guard
    // 400'd every opencode subagent request under egress-on (repro 2027-01-01,
    // opencode 2.4.3: the child's first model call died with "rejecting
    // plugin-lane request, non-protocol header(s): x-opencode-parent-session-id,
    // x-parent-session-id" → envelope FAULT; #9822). The surface below is the
    // owner's pinned request (the main-session shape) plus the two parent
    // stamps — exactly what the subagent request adds. They MUST pass: they are
    // opencode client metadata the guard cannot ask opencode to drop.
    const subagentHeaders: Record<string, string> = {
        ...OWNER_DUMP_HEADERS,
        "x-opencode-parent-session-id": "ses_d330b1371ffeNoFPeIvBg94JbM",
        "x-parent-session-id": "ses_d330b1371ffeNoFPeIvBg94JbM",
    };
    assert.deepEqual(
        inspectProtocolHeaders(subagentHeaders),
        [],
        "a real opencode subagent request's header surface is on-protocol",
    );
});

test("allowlist keeps the opencode subagent parent-session headers", () => {
    // Regression guard: if either is dropped, every opencode subagent / fork
    // request 400s under egress-on. Only the subagent lane carries them, so
    // dropping them is invisible to every other lane's tests (#9822).
    const mustKeep = ["x-opencode-parent-session-id", "x-parent-session-id"];
    for (const h of mustKeep) {
        assert.ok(PROTOCOL_HEADER_ALLOWLIST.has(h), `${h} must stay allowlisted`);
    }
});

test("inspectProtocolHeaders tolerates pf watermark + zcode memory-attribution families", () => {
    // Positive direction of #3617: two bili-native protocol families the #8551
    // strict baseline parked as "legacy" but that are live, consumed paths:
    //   - x-bili-pf-* : the full-resend watermark handshake RESIDUE — the
    //     server engine was retired in #9435 (its callers were already gone
    //     with #9174), but shipped clients (src/agent/pf-channel.ts) may
    //     still send these headers, so the guard keeps tolerating the family
    //     instead of 400'ing it.
    //   - x-zcode-* + x-query-id : zcode memory attribution (src/session-id.ts
    //     zcodeMemoryConversation). tests/zcode-memory-isolation.test.ts sends
    //     them; the guard 400'd x-query-id / x-zcode-session-type.
    const tolerated: Record<string, string> = {
        "x-bili-pf-count": "4",
        "x-bili-pf-delta": "2",
        "x-bili-pf-tail-ids": "id1,id2",
        "x-zcode-query-source": "project_memory_extract",
        "x-zcode-session-type": "other",
        "x-query-id": "q-abc123",
    };
    assert.deepEqual(inspectProtocolHeaders(tolerated), []);
});

test("allowlist keeps the pf watermark + zcode memory-attribution headers", () => {
    // Regression guard: if any of these is dropped, pf / zcode memory traffic
    // 400s under egress-on. Checked via tolerance (x-bili-pf- / x-zcode- are
    // PREFIXES; x-query-id is an exact entry).
    const mustKeep = [
        "x-bili-pf-count",
        "x-bili-pf-delta",
        "x-bili-pf-tail-ids",
        "x-bili-pf-seq",
        "x-zcode-query-source",
        "x-zcode-session-type",
        "x-query-id",
    ];
    for (const h of mustKeep) {
        assert.deepEqual(
            inspectProtocolHeaders({ [h]: "v" }),
            [],
            `${h} must stay tolerated (allowlist or prefix)`,
        );
    }
});

test("inspectProtocolHeaders pf/zcode prefix tolerance does not over-widen", () => {
    // Negative direction of #3617: a header that merely CONTAINS a family name
    // but does not START with it (or is not the exact x-query-id entry) is still
    // rejected — the new families are as tight as the vendor ones.
    assert.deepEqual(
        inspectProtocolHeaders({
            "x-bili-pf-count": "4", // tolerated (prefix)
            "x-zcode-session-type": "other", // tolerated (prefix)
            "x-bili-pfl-count": "x", // rejected (no dash after pf)
            "x-zcodely-thing": "y", // rejected (contains zcode, not a prefix)
            "x-query-ids": "z", // rejected (x-query-id is exact, not a prefix)
        }),
        ["x-bili-pfl-count", "x-query-ids", "x-zcodely-thing"],
    );
});

test("the bundled omp and opencode V1 lanes pass with the headers they really send", async () => {
    // Taken from the lanes instead of listed here: a header a lane starts to
    // stamp without a matching allowlist entry has to fail this test.
    const url = "http://127.0.0.1:1/bili/https://api.example.com/v1/chat/completions";
    const lanes = [
        { beforeSend: ompIncrementalBeforeSend, headers: _headersForTest(url), identity: { prompt_cache_key: "sess-omp" } },
        { beforeSend: opencodeV1EnvelopeBeforeSend, headers: { "x-bili-plugin": "opencode", "x-bili-plugin-conversation": "sess-opencode" }, identity: {} },
    ];
    for (const lane of lanes) {
        const init: RequestInit = {
            method: "POST",
            headers: { "content-type": "application/json", ...lane.headers },
            body: JSON.stringify({ model: "test-model", messages: [{ role: "user", content: "hi" }], ...lane.identity }),
        };
        await lane.beforeSend(url, init);
        const sent = Object.fromEntries(new Headers(init.headers));
        assert.ok(sent["x-bili-turn-id"], "the lane converted the turn");
        delete sent["x-bili-plugin-turn"]; // the marker divert in handle() consumes it before the guard runs
        assert.deepEqual(inspectProtocolHeaders(sent), [], `${sent["x-bili-plugin"]} lane`);
    }
});
