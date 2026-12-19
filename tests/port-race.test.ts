import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { canConnect, assertPortDead, allocDeadPort, withDeadPortRetry } from "./port-race.ts";

function listen(): Promise<{ server: net.Server; port: number }> {
    return new Promise((resolve) => {
        const server = net.createServer();
        server.listen(0, "127.0.0.1", () => {
            const port = (server.address() as { port: number }).port;
            resolve({ server, port });
        });
    });
}

function close(server: net.Server): Promise<void> {
    return new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
}

test("canConnect: true on a live listener, false on a dead port", async () => {
    const { server, port } = await listen();
    try {
        assert.equal(await canConnect(port), true);
    } finally {
        await close(server);
    }
    assert.equal(await canConnect(port), false);
});

test("assertPortDead: resolves once a squatter releases the port", async () => {
    const { server, port } = await listen();
    const probing = assertPortDead(port, { timeoutMs: 5_000 });
    await new Promise((r) => setTimeout(r, 150));
    await close(server);
    await probing;
});

test("assertPortDead: throws the squat diagnostic when the port stays held", async () => {
    const { server, port } = await listen();
    try {
        await assert.rejects(
            assertPortDead(port, { timeoutMs: 400, intervalMs: 50, label: "squatted-port" }),
            (err: unknown) => err instanceof Error && /still accepting connections after 400ms/.test(err.message) && /squatted-port/.test(err.message),
        );
    } finally {
        await close(server);
    }
});

test("assertPortDead: resolves fast on an already-dead port", async () => {
    const { server, port } = await listen();
    await close(server);
    const started = Date.now();
    await assertPortDead(port, { timeoutMs: 5_000 });
    assert.ok(Date.now() - started < 1_000);
});

test("withDeadPortRetry: recovers when a live squatter holds the first port", async () => {
    const squatter = await listen();
    let verifyDeadCalls = 0;
    try {
        let calls = 0;
        const res = await withDeadPortRetry(
            async (port) => {
                calls++;
                // Attempt 1 hits the squatter (non-502), attempt 2 gets a real dead port (502).
                return { ok: calls > 1 && !(await canConnect(port)), value: calls === 1 ? 404 : 502 };
            },
            {
                maxAttempts: 3,
                allocPort: async () => (calls === 0 ? squatter.port : await allocDeadPort()),
                verifyDead: async () => { verifyDeadCalls++; },
            },
        );
        assert.equal(res.ok, true);
        assert.equal(res.value, 502);
        assert.equal(res.attempts, 2);
        assert.notEqual(res.port, squatter.port);
        assert.equal(verifyDeadCalls, 0, "live squatter detected via probePort skips waiting on the held port");
    } finally {
        await close(squatter.server);
    }
});

test("withDeadPortRetry: re-verifies dead port and recovers after a transient squatter", async () => {
    let verifyDeadCalls = 0;
    let calls = 0;
    const res = await withDeadPortRetry(
        async (_port, idx) => {
            calls++;
            return { ok: idx === 2, value: idx === 2 ? 502 : 404 };
        },
        {
            maxAttempts: 3,
            verifyDead: async (port) => {
                verifyDeadCalls++;
                await assertPortDead(port, { timeoutMs: 1_000 });
            },
        },
    );
    assert.equal(res.ok, true);
    assert.equal(res.value, 502);
    assert.equal(res.attempts, 2);
    assert.equal(calls, 2);
    assert.equal(verifyDeadCalls, 1);
});

test("withDeadPortRetry: does not mask deterministic failures on proven-dead ports", async () => {
    let verifyDeadCalls = 0;
    const res = await withDeadPortRetry(
        async () => ({ ok: false, value: 404 }),
        {
            maxAttempts: 3,
            verifyDead: async (port) => {
                verifyDeadCalls++;
                await assertPortDead(port, { timeoutMs: 1_000 });
            },
        },
    );
    assert.equal(res.ok, false);
    assert.equal(res.value, 404);
    assert.equal(res.attempts, 3);
    assert.equal(verifyDeadCalls, 2);
});
