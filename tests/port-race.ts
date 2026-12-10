// #1689: a port handed out by listen(0)+close can be rebound by any parallel
// process before the consumer acts. assertPortDead probes-connect until the
// OS refuses, so call it as LATE as possible — immediately before the spawn /
// request that consumes the port; an early probe shrinks nothing. Residual
// risk: a squatter can still land in the final gap (RFC5737 targets rejected
// per #1689: unroutable packets hang until connect-timeout).

import { once } from "node:events";
import net from "node:net";

interface DeadPortAttemptResult<T> {
    ok: boolean;
    value: T;
}

interface DeadPortRetryOptions {
    maxAttempts?: number;
    allocPort?: () => Promise<number>;
    probePort?: (port: number) => Promise<boolean>;
    verifyDead?: (port: number) => Promise<void>;
}

interface DeadPortRetryOutcome<T> {
    ok: boolean;
    port: number;
    value: T;
    attempts: number;
}

export function canConnect(port: number, host = "127.0.0.1", timeoutMs = 1_000): Promise<boolean> {
    return new Promise((resolve) => {
        const sock = net.connect({ port, host });
        const done = (ok: boolean): void => {
            if (!sock.destroyed) sock.destroy();
            resolve(ok);
        };
        sock.setTimeout(timeoutMs, () => done(false));
        sock.once("connect", () => done(true));
        sock.once("error", () => done(false));
    });
}

export async function assertPortDead(
    port: number,
    opts: { timeoutMs?: number; intervalMs?: number; label?: string } = {},
): Promise<void> {
    const timeoutMs = opts.timeoutMs ?? 5_000;
    const intervalMs = opts.intervalMs ?? 50;
    const label = opts.label ?? `port ${port}`;
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        if (!(await canConnect(port))) return;
        if (Date.now() >= deadline) {
            throw new Error(`assertPortDead: ${label} still accepting connections after ${timeoutMs}ms — squatted between freePort() and use (#1689)`);
        }
        await new Promise((r) => setTimeout(r, intervalMs));
    }
}

/** #8329: bind an ephemeral port, close the holder, and verify the OS refuses
 *  connections immediately before returning it to the caller. */
export async function allocDeadPort(host = "127.0.0.1"): Promise<number> {
    const holder = net.createServer();
    holder.listen(0, host);
    await once(holder, "listening");
    const addr = holder.address();
    if (!addr || typeof addr !== "object") {
        holder.close();
        throw new Error("allocDeadPort: expected IPv4/IPv6 address object");
    }
    const { port } = addr;
    await new Promise<void>((resolve, reject) => {
        holder.close((err) => (err ? reject(err) : resolve()));
    });
    await assertPortDead(port, { label: `allocated dead port ${port}` });
    return port;
}

/** #8329: bounded retry with fresh dead-port re-verification for tests that
 *  require connection-refused against an ephemeral loopback port. When a
 *  parallel process squats the port in the residual gap after assertPortDead,
 *  the attempt fails with a live response (e.g. 404/403/200 instead of 502);
 *  retrying on a freshly allocated proven-dead port up to maxAttempts recovers
 *  squatter flakes without masking deterministic regressions (all attempts
 *  returning ok:false still surface the failure on the final outcome). */
export async function withDeadPortRetry<T>(
    attempt: (deadPort: number, attemptIndex: number) => Promise<DeadPortAttemptResult<T>>,
    opts: DeadPortRetryOptions = {},
): Promise<DeadPortRetryOutcome<T>> {
    const maxAttempts = opts.maxAttempts ?? 3;
    const allocPort = opts.allocPort ?? (() => allocDeadPort());
    const probePort = opts.probePort ?? ((port: number) => canConnect(port));
    const verifyDead = opts.verifyDead ?? ((port: number) => assertPortDead(port, { label: `dead-port retry ${port}` }));

    let lastPort = -1;
    let lastValue!: T;
    for (let i = 1; i <= maxAttempts; i++) {
        const port = await allocPort();
        const res = await attempt(port, i);
        lastPort = port;
        lastValue = res.value;
        if (res.ok) {
            return { ok: true, port, value: res.value, attempts: i };
        }
        if (i < maxAttempts) {
            const squatted = await probePort(port);
            if (!squatted) {
                await verifyDead(port);
            }
        }
    }
    return { ok: false, port: lastPort, value: lastValue, attempts: maxAttempts };
}
