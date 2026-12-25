/**
 * `bili restart`: move a running shared proxy onto the build that runs the
 * command, on the same port.
 *
 * The replacement takes the port the moment the old listener closes and HOLDS
 * every connection it accepts until the old process has finished its running
 * requests and exited. Clients wait instead of being refused — a refused
 * connection reads as a dead proxy and sends the native lanes direct,
 * uncompressed — and the session store never has two writers (#7156).
 *
 * The old side needs nothing new: /__bili/health and /__bili/shutdown (#3544)
 * are enough, so this also replaces builds that predate the command.
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import type http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { resolveRecordedPassthrough } from "./config.js";
import { claimStartingMarker, clearStartingMarker, discoverLiveInstances, entryScriptFingerprint, isPidAlive, listInstances, readStartingMarker, removeStartingMarker } from "./instance.js";
import { fetchHealthInfoDefault, isStartingMarkerActive, proxyChildEnv, proxyStartArgs, requestInstanceShutdown, rotatePortLogIfNeeded } from "./launcher.js";
import { isPortBusyError } from "./listen-policy.js";
import { log } from "./logger.js";
import { BUILD_COMMIT, VERSION } from "./version.js";

/** Spawn channel written by restartProxy: origin of the proxy this process replaces. */
export const RESTART_PREDECESSOR_ENV = "BILI_RESTART_PREDECESSOR";

const POLL_MS = 100;
/** Connections are refused between the old listener closing and our bind. */
const BIND_RETRY_MS = 1;
/** Generous: a proxy busy in one long synchronous fold answers the shutdown late. */
const PORT_RELEASE_WAIT_MS = 60_000;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function findRunningProxy(port: number | undefined) {
    const running = [];
    for (const inst of discoverLiveInstances()) {
        if (port !== undefined && inst.port !== port) continue;
        const health = await fetchHealthInfoDefault(inst.origin, { noKeepAlive: true });
        if (health?.pid === inst.pid && health.instanceId === inst.instanceId) running.push({ inst, health });
    }
    const [only] = running;
    if (only === undefined) throw new Error(port === undefined ? "no running proxy found" : `no running proxy answers on port ${port}`);
    if (running.length > 1) {
        throw new Error(`several proxies are running, pick one with --port: ${running.map(({ inst }) => `${inst.port} (${inst.lane ?? "no lane"}, pid ${inst.pid})`).join(", ")}`);
    }
    if (only.health.watchdog?.armed !== true) {
        throw new Error(`the proxy at ${only.inst.origin} (pid ${only.inst.pid}) was started by hand or by a service manager — restart it there`);
    }
    if (only.inst.passthrough && process.env.ACP_PASSTHROUGH === undefined && !resolveRecordedPassthrough(false)) {
        throw new Error(`the proxy at ${only.inst.origin} runs with compression off, which the current config does not ask for — say which you want: --passthrough or --no-passthrough`);
    }
    return only;
}

/** Command side: start the replacement and wait until it serves the port. */
export async function restartProxy(port?: number): Promise<void> {
    const script = process.argv[1];
    if (!script) throw new Error("cannot resolve the bili entry script");
    const { inst, health } = await findRunningProxy(port);
    // A client launched meanwhile waits for this marker to go and then attaches
    // (#707) instead of judging the held port to be a wedged proxy.
    const token = randomUUID();
    const starter = readStartingMarker();
    if (starter !== undefined && !isStartingMarkerActive(starter, Date.now())) removeStartingMarker();
    if (!claimStartingMarker({ token, pid: process.pid, host: inst.host, port: inst.port, startedAt: Date.now(), lane: inst.lane })) {
        throw new Error("another bili launch or restart is bringing up a proxy — try again when it has finished");
    }
    const opts = {
        host: inst.host,
        port: inst.port,
        passthrough: false,
        debug: false,
        lane: inst.lane,
        mitmDomains: inst.mitmDomains,
        modelWindows: inst.modelWindows,
        modelMaxOutputs: inst.modelMaxOutputs,
        strictPort: true,
    };
    const logPath = path.join(os.tmpdir(), `bili-proxy-${inst.port}.log`);
    rotatePortLogIfNeeded(logPath);
    const logFd = fs.openSync(logPath, "a");
    const startedAt = Date.now();
    const child = spawn(process.execPath, [script, ...proxyStartArgs(opts)], {
        detached: true,
        windowsHide: true,
        stdio: ["ignore", logFd, logFd],
        // The old proxy's owners join at takeover, when their list is final.
        env: { ...proxyChildEnv(opts, token, [process.pid], entryScriptFingerprint(script)), [RESTART_PREDECESSOR_ENV]: inst.origin },
    });
    fs.closeSync(logFd);
    let failure: string | undefined;
    child.once("error", (err) => { failure = `could not start (${err.message})`; });
    child.once("exit", (code, signal) => { failure = signal === null ? `exited with code ${code}` : `was killed by ${signal}`; });
    console.log(`bili: replacing ${inst.origin} (pid ${inst.pid}, ${health.version ?? "?"} ${health.commit ?? "?"}) with ${VERSION} ${BUILD_COMMIT}; new requests wait until its running ones have finished`);
    try {
        while (!discoverLiveInstances().some((entry) => entry.pid === child.pid && entry.port === inst.port)) {
            if (failure !== undefined) {
                const answering = await fetchHealthInfoDefault(inst.origin, { noKeepAlive: true });
                throw new Error(`the replacement ${failure}; ${answering?.pid === inst.pid ? `pid ${inst.pid} keeps serving` : `nothing serves ${inst.origin} now, the next client launch starts a proxy`} — see ${logPath}`);
            }
            await sleep(POLL_MS);
        }
    } finally {
        clearStartingMarker(token);
    }
    child.unref();
    console.log(`bili: ${inst.origin} is served by pid ${child.pid} after ${((Date.now() - startedAt) / 1000).toFixed(1)}s`);
}

interface PortTakeover {
    /** Already listening on the lane's port; startServer adopts it. */
    listener: net.Server;
    /** Serve the connections that waited. */
    release(server: http.Server): void;
}

async function listenWhenFree(server: net.Server, host: string, port: number): Promise<void> {
    const deadline = Date.now() + PORT_RELEASE_WAIT_MS;
    for (;;) {
        server.listen(port, host);
        try {
            await once(server, "listening"); // rejects on "error"
            return;
        } catch (err) {
            if (!isPortBusyError((err as NodeJS.ErrnoException).code, port) || Date.now() >= deadline) throw err;
        }
        await sleep(BIND_RETRY_MS);
    }
}

/** Replacement side: stop the old proxy, hold its port, and return once it is
 *  gone and the session store is free to open. */
export async function takeOverPort(origin: string, host: string, port: number): Promise<PortTakeover> {
    const old = await fetchHealthInfoDefault(origin, { noKeepAlive: true });
    if (old?.pid === undefined || old.instanceId === undefined) throw new Error(`${origin} does not answer as a running bili proxy`);
    const { pid, instanceId } = old;
    process.env.BILI_PARENT_PID = [process.env.BILI_PARENT_PID, ...(old.watchdog?.watchers ?? [])].join(",");
    const held: net.Socket[] = [];
    // Same socket options as http.Server, which adopts these sockets in release().
    const listener = net.createServer({ allowHalfOpen: true, noDelay: true, pauseOnConnect: true }, (socket) => { held.push(socket); });
    // Side by side: the port is free before the answer arrives, and a free port
    // is also the only proof the request got through to a busy proxy.
    await Promise.all([requestInstanceShutdown(origin), listenWhenFree(listener, host, port)]);
    log("info", `[restart] holding port ${port} until pid ${pid} has finished its running requests`);
    const heldSince = Date.now();
    // The registry marker goes last, after the final flush: it also ends the wait
    // where an exited process stays visible as a zombie.
    while (isPidAlive(pid) && listInstances().some((entry) => entry.instanceId === instanceId)) await sleep(POLL_MS);
    return {
        listener,
        release(server) {
            log("info", `[restart] pid ${pid} finished after ${Date.now() - heldSince}ms; serving ${held.length} connection(s) that waited`);
            for (const socket of held) {
                server.emit("connection", socket);
                socket.resume();
            }
        },
    };
}
