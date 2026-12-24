import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import os from "node:os";
import { once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { defaultConfig } from "acp-kernel";
import { adminGateDenial } from "../src/server/admin.ts";
import { startServer } from "../src/server.ts";
import { BILI_TUNNEL_HEADER } from "../src/tunnel-guard.ts";
import type { ProxyOptions } from "../src/config.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { rmrf } from "./tmp-rm.ts";

/** #8545: security.adminRemote — a config knob that opens the management
 *  gate's SOURCE-address check for a standalone LAN box with no embedding
 *  host. Default off keeps the loopback-only gate byte-identical to before;
 *  while on, the trusted Host set widens to the machine's own interface
 *  addresses + hostname, so the #115/#1537 DNS-rebinding defense survives.
 *  Both directions per Gate Test Discipline: off keeps rejecting remote
 *  sources; on admits them only under our own names, with the #409 tunnel
 *  and cross-site Origin checks intact. */

const REMOTE = "10.66.0.7"; // a non-loopback source address (unit tests)

function fakeReq(remoteAddress: string | undefined, headers: Record<string, string>): http.IncomingMessage {
    return { headers, socket: { remoteAddress } } as unknown as http.IncomingMessage;
}

function machineHostnames(): string[] {
    const names: string[] = [];
    for (const addrs of Object.values(os.networkInterfaces())) {
        for (const addr of addrs ?? []) {
            if (addr.family === "IPv4" && !addr.internal) names.push(addr.address);
        }
    }
    return names;
}

function withConfigFile(doc: string, run: () => void): void {
    const root = path.join(tmpdir(), `bili-admin-remote-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(root, { recursive: true });
    const file = path.join(root, "billion-context.json");
    writeFileSync(file, doc, "utf8");
    const prev = process.env.BILI_CONFIG_FILE;
    process.env.BILI_CONFIG_FILE = file;
    try {
        run();
    } finally {
        process.env.BILI_CONFIG_FILE = prev;
        try { rmrf(root); } catch { /* best-effort */ }
    }
}

test("#8545: knob absent keeps the loopback-only gate", () => {
    withConfigFile('{"providers":{}}', () => {
        const denial = adminGateDenial(fakeReq(REMOTE, { host: "localhost:18787" }), "0.0.0.0");
        assert.ok(denial !== undefined, "remote source must be denied while the knob is off");
        assert.match(denial, /loopback-only/);
    });
});

test("#8545: explicit false behaves like absent", () => {
    withConfigFile('{"security":{"adminRemote":false}}', () => {
        const denial = adminGateDenial(fakeReq(REMOTE, { host: "localhost:18787" }), "0.0.0.0");
        assert.ok(denial !== undefined, "explicit false must not open the gate");
        assert.match(denial, /loopback-only/);
    });
});

test("#8545: knob ON admits a remote source pinned to our own name", () => {
    const machineIp = machineHostnames()[0];
    assert.ok(machineIp, "test host must expose at least one non-internal IPv4");
    withConfigFile('{"security":{"adminRemote":true}}', () => {
        // Own interface address as Host — the standalone-LAN open path.
        assert.equal(adminGateDenial(fakeReq(REMOTE, { host: `${machineIp}:18787` }), "0.0.0.0"), undefined);
        // Same request but WITH a same-machine Origin (browser on the box).
        assert.equal(adminGateDenial(fakeReq(REMOTE, { host: `${machineIp}:18787`, origin: `http://${machineIp}:18787` }), "0.0.0.0"), undefined);
        // The machine's own hostname joins the trusted set too.
        assert.equal(adminGateDenial(fakeReq(REMOTE, { host: os.hostname() }), "0.0.0.0"), undefined);
        // Loopback access keeps working while the knob is on.
        assert.equal(adminGateDenial(fakeReq("127.0.0.1", { host: "localhost:18787" }), "127.0.0.1"), undefined);
    });
});

test("#8545: knob ON keeps the rebinding, cross-site and tunnel defenses", () => {
    const machineIp = machineHostnames()[0];
    withConfigFile('{"security":{"adminRemote":true}}', () => {
        // Rebinding: attacker domain as Host is never one of our names (#115).
        const rebinding = adminGateDenial(fakeReq(REMOTE, { host: "evil.com:18787" }), "0.0.0.0");
        assert.ok(rebinding !== undefined, "spoofed Host must stay rejected with the knob on");
        assert.match(rebinding, /origin does not match/);
        // Cross-site Origin on a trusted Host (another site's JS talking to us).
        const cross = adminGateDenial(fakeReq(REMOTE, { host: `${machineIp}:18787`, origin: "http://evil.com:8080" }), "0.0.0.0");
        assert.ok(cross !== undefined, "cross-site Origin must stay rejected");
        assert.match(cross, /origin does not match/);
        // The #409 tunnel block outranks everything, even on loopback.
        const tunnel = adminGateDenial(fakeReq("127.0.0.1", { host: "localhost:18787", [BILI_TUNNEL_HEADER]: "1" }), "127.0.0.1");
        assert.ok(tunnel !== undefined, "tunnel marker must stay rejected");
        assert.match(tunnel, /bili tunnel/);
    });
});

test("#8545 e2e: the live gate reads the knob without a restart", async () => {
    _setStoreForTest(new SessionStore({ enabled: false }));
    setRegistryForTest({});
    const root = path.join(tmpdir(), `bili-admin-remote-e2e-${process.pid}-${Date.now()}`);
    mkdirSync(root, { recursive: true });
    const biliConfig = path.join(root, "billion-context.json");
    writeFileSync(biliConfig, '{"providers":{}}\n', "utf8");
    const prevConfig = process.env.BILI_CONFIG_FILE;
    process.env.BILI_CONFIG_FILE = biliConfig;

    const machineIp = machineHostnames()[0];
    assert.ok(machineIp, "test host must expose at least one non-internal IPv4");

    const opts: ProxyOptions = {
        port: 0,
        host: "127.0.0.1",
        upstream: "http://127.0.0.1:1",
        routes: {},
        proxy: "",
        proxyMode: "direct",
        proxySource: "direct",
        modelContextLimit: 400_000,
        kernelConfig: defaultConfig(400_000),
        compress: { injectTool: true, injectNudge: true },
        promptCache: { routing: "auto" },
        sessionHeader: "x-acp-session",
        log: false,
        debug: false,
        passthrough: false,
        autoUpdate: false,
        compat: { roles: {} },
        streamErrorShape: "protocol",
        passthroughSource: null,
        autoRestartOnUpdate: false,
        updateTag: "latest",
        advisoryCheck: false,
        releaseNotesCheck: false,
        mitm: { enabled: false, domains: [] },
    };
    const proxy = await startServer(opts);
    if (!proxy.listening) await once(proxy, "listening");
    const actualPort = (proxy.address() as { port: number }).port;
    const request = (headers: Record<string, string>): Promise<number> =>
        new Promise((resolve, reject) => {
            const req = http.request(
                { host: "127.0.0.1", port: actualPort, path: "/__bili/config", headers },
                (res) => { res.resume(); resolve(res.statusCode ?? 0); },
            );
            req.once("error", reject);
            req.end();
        });
    try {
        // Knob OFF: our own machine address is not a trusted Host yet.
        assert.equal(await request({ host: `${machineIp}:${actualPort}` }), 403, "machine-IP Host must be rejected while the knob is off");
        // Flip the file — the gate re-reads the config per request (#3373 pattern).
        writeFileSync(biliConfig, '{"providers":{},"security":{"adminRemote":true}}\n', "utf8");
        assert.equal(await request({ host: `${machineIp}:${actualPort}` }), 200, "machine-IP Host must be admitted while the knob is on");
        // Defenses intact through the real pipeline.
        assert.equal(await request({ host: `evil.com:${actualPort}` }), 403, "rebinding Host stays rejected with the knob on");
        assert.equal(
            await request({ host: `localhost:${actualPort}`, origin: "http://evil.com:8080" }),
            403,
            "cross-site Origin stays rejected with the knob on",
        );
        // The loopback UI path is unchanged.
        assert.equal(await request({ host: `localhost:${actualPort}`, origin: `http://localhost:${actualPort}` }), 200);
    } finally {
        process.env.BILI_CONFIG_FILE = prevConfig;
        proxy.closeAllConnections?.();
        await new Promise<void>((resolve, reject) => proxy.close((error) => (error ? reject(error) : resolve())));
        try { rmrf(root); } catch { /* best-effort */ }
    }
});
