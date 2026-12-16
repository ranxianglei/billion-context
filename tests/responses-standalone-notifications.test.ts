import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import test from "node:test";
import { defaultConfig } from "acp-kernel";
import { startServer, type ProxyOptions } from "../src/server.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { listSessions, _resetSessionsForTest } from "../src/session.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { VALIDATORS } from "./wire-contract-fakes.ts";

test("WC-027 distinguishes an absent notification ID from an invalid empty ID", () => {
    const notification = { type: "function_call_output", name: "shell_completion", output: "done" };
    assert.deepEqual(VALIDATORS.responses({ input: [notification] }), []);
    assert.deepEqual(VALIDATORS.responses({ input: [{ ...notification, call_id: "call_valid" }] }), []);
    for (const call_id of ["", null, 0]) {
        assert.ok(VALIDATORS.responses({ input: [{ ...notification, call_id }] })
            .some(violation => violation.startsWith("WC-027")));
    }
});

for (const pluginMode of [false, true]) {
    test(`#8003: truncated notifications reach a strict upstream without call_id (plugin=${pluginMode})`, async () => {
        _setStoreForTest(new SessionStore({ enabled: false }));
        _resetSessionsForTest();
        setRegistryForTest({});
        const forwarded: Array<Record<string, unknown>> = [];
        const upstream = http.createServer((request, response) => {
            const chunks: Buffer[] = [];
            request.on("data", chunk => chunks.push(chunk));
            request.on("end", () => {
                const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
                const violations = VALIDATORS.responses(body);
                response.writeHead(violations.length ? 400 : 200, { "content-type": "application/json" });
                if (violations.length) {
                    response.end(JSON.stringify({ error: { message: violations.join("; ") } }));
                    return;
                }
                forwarded.push(body);
                response.end(JSON.stringify({ id: "resp_notification", output: [],
                    usage: { input_tokens: 6000, output_tokens: 0, total_tokens: 6000 } }));
            });
        });
        upstream.listen(0, "127.0.0.1");
        await once(upstream, "listening");
        const address = upstream.address();
        assert.ok(address && typeof address !== "string");
        const origin = `http://127.0.0.1:${address.port}`;
        const window = 100_000;
        const options: ProxyOptions = {
            port: 0, host: "127.0.0.1", upstream: origin,
            routes: { [origin]: { models: { fixture: { context: window } } } },
            modelContextLimit: window,
            kernelConfig: defaultConfig(window, {
                preserveRecentMessages: 3,
                truncate: { threshold: 0.01 },
            }),
            compress: { injectTool: false, injectNudge: false },
            promptCache: { routing: "auto" }, sessionHeader: "x-acp-session",
            log: false, debug: false, passthrough: false, passthroughSource: null,
            autoUpdate: false, autoRestartOnUpdate: false, updateTag: "latest",
            advisoryCheck: false, releaseNotesCheck: false, compat: { roles: {} },
            streamErrorShape: "protocol", mitm: { enabled: false, domains: [] },
        };
        const proxy = await startServer(options);
        await once(proxy, "listening");
        const proxyAddress = proxy.address();
        assert.ok(proxyAddress && typeof proxyAddress !== "string");
        const label = `notification-${pluginMode}`;
        const post = async (input: unknown[]) => {
            const response = await fetch(`http://127.0.0.1:${proxyAddress.port}/bili/${origin}/responses`, {
                method: "POST",
                headers: { "content-type": "application/json", "x-acp-session": label,
                    ...(pluginMode ? { "x-bili-plugin": "1" } : {}) },
                body: JSON.stringify({ model: "fixture", stream: false, input }),
            });
            return { status: response.status, text: await response.text() };
        };
        try {
            const seed = { type: "message", role: "user", content: "Begin." };
            assert.equal((await post([seed])).status, 200);
            const session = listSessions().find(value => value.meta.label === label);
            assert.ok(session);
            session.stats.lastInputTokens = 6000;
            session.stats.lastInputTokensSource = "usage";
            session.stats.lastUsageGradeTokens = 6000;
            session.stats.lastInputTokensOrigin = origin;
            session.stats.contextTokens = 6000;
            session.stats.contextTokensSource = "usage";
            const notifications = ["shell_completion", "worker_completion"].map(name => ({
                type: "function_call_output", id: `fco_${name}`, name, namespace: "notifications",
                output: `${name}: ` + "background evidence ".repeat(600),
            }));
            const result = await post([seed, ...notifications,
                { type: "function_call", call_id: "call_existing", name: "run", arguments: "{}" },
                { type: "function_call_output", call_id: "call_existing", output: "done" },
                { type: "message", role: "user", content: "Continue." },
            ]);
            assert.equal(result.status, 200, result.text);
            assert.equal(forwarded.length, 2);
            const input = forwarded[1]!.input as Array<Record<string, unknown>>;
            for (const notification of notifications) {
                const output = input.find(item => item.id === notification.id);
                assert.ok(output, `${notification.name} must survive`);
                assert.equal(output.name, notification.name);
                assert.equal(output.namespace, notification.namespace);
                assert.equal(Object.hasOwn(output, "call_id"), false);
                assert.ok(String(output.output).includes("[truncated for context space]"),
                    `${notification.name}: output length ${String(output.output).length}, original ${notification.output.length}`);
                assert.ok(String(output.output).length < notification.output.length);
            }
            assert.ok(input.some(item => item.type === "function_call_output" && item.call_id === "call_existing"));
        } finally {
            proxy.close();
            proxy.closeAllConnections();
            upstream.close();
            upstream.closeAllConnections();
        }
    });
}
