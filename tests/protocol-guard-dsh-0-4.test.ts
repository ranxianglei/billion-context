// DSH 0.4.0-rc.1 plugin-lane requests carry account identity headers
// (x-client-platform, x-client-version, x-dsh-auth-token from
// dsh-deepseek-account clientIdentityHeaders / ACCOUNT_TOKEN_HEADER) and the
// harness family (x-deepseek-harness-user-id stamped by dsh-llm-deepseek, plus
// extension headers). The egress-plane protocol guard must pass them through
// while still rejecting genuinely unknown headers.
import test from "node:test";
import assert from "node:assert/strict";

import { inspectProtocolHeaders } from "../src/server/protocol-guard.js";

test("protocol guard: dsh 0.4 account request headers are on-protocol", () => {
    const headers: Record<string, string> = {
        "content-type": "application/json",
        accept: "text/event-stream",
        "x-bili-plugin": "1",
        "x-bili-plugin-model": "deepseek-flash",
        "anthropic-version": "2023-06-01",
        "anthropic-beta": "files-api-2025-04-14",
        "x-deepseek-harness-user-id": "anon-user",
        "x-deepseek-harness-session-id": "42",
        "x-deepseek-harness-compact": "1",
        "x-deepseek-harness-extension-field": "extension-value",
        "x-client-platform": "desktop-win",
        "x-client-version": "0.4.0-rc.1",
        "x-dsh-auth-token": "account-token",
    };
    assert.deepEqual(inspectProtocolHeaders(headers), []);
});

test("protocol guard: unknown headers are still rejected", () => {
    assert.deepEqual(inspectProtocolHeaders({
        "x-bili-plugin": "1",
        "x-deepseek-harness-user-id": "anon-user",
        "x-legacy-unknown-carrier": "1",
    }), ["x-legacy-unknown-carrier"]);
});