// `bili restart` (src/hot-restart.ts) with real processes: a running request
// finishes on the old proxy, requests sent meanwhile wait instead of failing
// and are answered by the replacement on the same port, and a proxy that must
// not or cannot be replaced keeps serving.
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { listInstances, ownerPidsFromEnv } from "../src/instance.ts";
import { canConnect } from "./port-race.ts";
import { rmrf } from "./tmp-rm.ts";

const ROOT = path.join(import.meta.dirname, "..");
const ENTRY = path.join(ROOT, "src", "index.ts");

interface Health {
    pid: number;
    watchdog: { armed: boolean; watchers: number[] };
}

async function waitUntil(label: string, condition: () => boolean | Promise<boolean>): Promise<void> {
    const deadline = Date.now() + 90_000;
    while (!(await condition())) {
        if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`);
        await new Promise((resolve) => setTimeout(resolve, 25));
    }
}

async function freePort(): Promise<number> {
    const server = net.createServer().listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    server.close();
    await once(server, "close");
    return port;
}

async function healthOf(port: number): Promise<Health | undefined> {
    try {
        const res = await fetch(`http://127.0.0.1:${port}/__bili/health`, { headers: { connection: "close" }, signal: AbortSignal.timeout(2_000) });
        return (await res.json()) as Health;
    } catch {
        return undefined;
    }
}

interface Chunk {
    choices?: { delta?: { content?: string } }[];
}

/** The streamed text, with the context tags bili adds around it. */
function replyText(sse: string): string {
    let text = "";
    for (const [, json] of sse.matchAll(/^data: (\{.*\})$/gm)) {
        const chunk: Chunk = JSON.parse(json!);
        text += chunk.choices?.[0]?.delta?.content ?? "";
    }
    return text;
}

const delta = (content: string): string => `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: "test-model", choices: [{ index: 0, delta: { content }, finish_reason: null }] })}\n\n`;

/** Streams the first half of a reply, then holds it until finish(name). */
async function startUpstream(t: TestContext) {
    const replies = new Map<string, http.ServerResponse>();
    const server = http.createServer((req, res) => {
        let body = "";
        req.setEncoding("utf8");
        req.on("data", (chunk: string) => { body += chunk; });
        req.on("end", () => {
            const name = /ask-(\w+)/.exec(body)?.[1];
            if (name === undefined) {
                res.writeHead(404).end();
                return;
            }
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.write(delta(`${name} begins, `));
            replies.set(name, res);
        });
    }).listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => {
        server.closeAllConnections();
        server.close();
    });
    return {
        origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        asked: (name: string): boolean => replies.has(name),
        finish(name: string): void {
            const res = replies.get(name);
            assert.ok(res, `upstream never received "${name}"`);
            replies.delete(name);
            res.write(delta(`${name} ends`));
            res.end("data: [DONE]\n\n");
        },
    };
}

/** A throwaway home with its own registry, store and temp dir. */
function setup(t: TestContext) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-hot-restart-"));
    const make = (name: string): string => {
        const made = path.join(dir, name);
        fs.mkdirSync(made);
        return made;
    };
    const tmp = make("tmp");
    const stateHome = make("state");
    const env: NodeJS.ProcessEnv = {
        ...process.env,
        // The replacement is spawned as plain `node <entry> start`.
        NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import tsx`.trim(),
        HOME: dir,
        XDG_STATE_HOME: stateHome,
        XDG_DATA_HOME: make("data"),
        XDG_CONFIG_HOME: make("config"),
        XDG_CACHE_HOME: make("cache"),
        BILI_SESSIONS_DIR: make("sessions"),
        TMPDIR: tmp,
        TEMP: tmp,
        TMP: tmp,
        BILI_MITM: "0",
        ACP_AUTO_UPDATE: "0",
        // The production default; the runner baseline is "shadow".
        BILI_STORAGE_UNIFIED: "sqlite",
    };
    delete env.NODE_TEST_CONTEXT;
    const ownStateHome = process.env.XDG_STATE_HOME;
    process.env.XDG_STATE_HOME = stateHome; // listInstances() below reads this home's registry
    const children: ChildProcess[] = [];
    t.after(() => {
        for (const pid of [...children.map((child) => child.pid), ...listInstances().map((entry) => entry.pid)]) {
            try {
                if (pid !== undefined && pid !== process.pid) process.kill(pid, "SIGKILL");
            } catch {
                // already gone
            }
        }
        if (ownStateHome === undefined) delete process.env.XDG_STATE_HOME;
        else process.env.XDG_STATE_HOME = ownStateHome;
        rmrf(dir);
    });
    const run = (args: string[], extra: NodeJS.ProcessEnv = {}) => {
        const child = spawn(process.execPath, args, { cwd: ROOT, env: { ...env, ...extra }, stdio: ["ignore", "pipe", "pipe"] });
        children.push(child);
        let out = "";
        for (const stream of [child.stdout, child.stderr]) stream.setEncoding("utf8").on("data", (chunk: string) => { out += chunk; });
        return { child, output: (): string => out, done: once(child, "close").then(([code]) => ({ code: code as number | null, out })) };
    };
    return {
        dir,
        stateHome,
        run,
        restart: (args: string[] = [], extra: NodeJS.ProcessEnv = {}) => run([ENTRY, "restart", ...args], extra),
        async start(entry: string, port: number, extra: NodeJS.ProcessEnv) {
            const proxy = run([entry, "start", "--host", "127.0.0.1", "--port", String(port)], extra);
            await waitUntil(`the proxy on port ${port}`, async () => {
                if (proxy.child.exitCode !== null) throw new Error(`proxy exited early:\n${proxy.output()}`);
                return (await healthOf(port))?.pid === proxy.child.pid;
            });
            return proxy;
        },
    };
}

const owned = (lane: string, ownerPid: number): NodeJS.ProcessEnv => ({ BILI_LAUNCH_TOKEN: `hot-restart-${lane}`, BILI_LAUNCHER_LANE: lane, BILI_PARENT_PID: String(ownerPid) });

test("bili restart: running requests finish, new ones wait, twice in a row", { timeout: 240_000 }, async (t) => {
    const home = setup(t);
    const upstream = await startUpstream(t);
    const port = await freePort();
    const newPool = (): http.Agent => {
        const agent = new http.Agent({ keepAlive: true });
        t.after(() => agent.destroy());
        return agent;
    };
    const chat = (name: string, agent = newPool(), previousReply?: string): Promise<string> =>
        new Promise((resolve, reject) => {
            const req = http.request(`http://127.0.0.1:${port}/bili/${upstream.origin}/v1/chat/completions`, { method: "POST", agent, headers: { "content-type": "application/json", "x-session-id": `hot-restart-${name}` } }, (res) => {
                let raw = "";
                res.setEncoding("utf8");
                res.on("data", (chunk: string) => { raw += chunk; });
                res.on("error", reject);
                res.on("end", () => resolve(`${res.statusCode} ${replyText(raw)}`));
            });
            req.on("error", reject);
            const messages = [{ role: "user", content: `ask-${name}` }];
            if (previousReply) messages.push({ role: "assistant", content: previousReply }, { role: "user", content: "continue" });
            req.end(JSON.stringify({ model: "test-model", stream: true, messages }));
        });
    const streaming = (name: string, reply: Promise<string>) => Promise.race([
        waitUntil(`"${name}" to stream`, () => upstream.asked(name)),
        reply.then((text) => assert.fail(`"${name}" was answered before it streamed: ${text}`)),
    ]);
    /** The old listener is closed and the replacement accepts connections. */
    const handedOver = (pid: number | undefined) => waitUntil(`the replacement of pid ${pid} to hold the port`, async () =>
        !listInstances().some((entry) => entry.pid === pid && entry.portReleasedAt === undefined) && (await canConnect(port)));

    // The running proxy comes from another build: same code behind another entry file.
    const oldEntry = path.join(home.dir, "old-build.mjs");
    fs.writeFileSync(oldEntry, `import { main } from ${JSON.stringify(pathToFileURL(path.join(ROOT, "src", "cli.ts")).href)};\nawait main();\n`);
    const old = await home.start(oldEntry, port, owned("pi", process.pid));
    const secondOwner = home.run(["-e", "setInterval(() => {}, 1000)"]).child.pid!;
    const registered = await fetch(`http://127.0.0.1:${port}/__bili/watcher`, { method: "POST", headers: { "content-type": "application/json", connection: "close" }, body: JSON.stringify({ pid: secondOwner }) });
    assert.equal(registered.status, 200);

    // A client reports its model's window once; the restarted proxies below never hear it again.
    const windowOf = async (name: string): Promise<unknown> =>
        ((await (await fetch(`http://127.0.0.1:${port}/__bili/plugin/status?conversationId=hot-restart-${name}`, { headers: { connection: "close" } })).json()) as { contextLimit?: unknown }).contextLimit;
    const reported = await fetch(`http://127.0.0.1:${port}/__bili/plugin/runtime-info`, { method: "POST", headers: { "content-type": "application/json", connection: "close" }, body: JSON.stringify({ agent: "omp", model: "test-model", contextWindow: 1_000_000, conversationId: "hot-restart-first" }) });
    assert.equal(reported.status, 200);

    const pool = newPool();
    const first = chat("first", pool);
    await streaming("first", first);
    assert.equal(await windowOf("first"), 1_000_000);
    const firstRestart = home.restart();
    await handedOver(old.child.pid);

    const second = chat("second");
    // What the opencode lanes ask before every request; any other answer sends it out uncompressed.
    const alive = fetch(`http://127.0.0.1:${port}/__bili/health`, { headers: { connection: "close" } });
    // Gone before it is served: the replacement must survive adopting it.
    const vanished = net.connect(port, "127.0.0.1");
    await once(vanished, "connect");
    vanished.write("GET /__bili/health HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n");
    vanished.resetAndDestroy();
    const clientScript = path.join(home.dir, "client.mjs");
    fs.writeFileSync(clientScript, [
        `import { ensureProxyRunning } from ${JSON.stringify(pathToFileURL(path.join(ROOT, "src", "launcher.ts")).href)};`,
        `const { origin, attached } = await ensureProxyRunning({ host: "127.0.0.1", port: ${port}, passthrough: false, debug: false, lane: "pi" }, { scriptPath: ${JSON.stringify(ENTRY)} });`,
        `console.log(JSON.stringify({ origin, attached }));`,
        `process.exit(0);`,
    ].join("\n"));
    const launched = home.run([clientScript]);
    await waitUntil("the launched client to wait for the restart", () => logText().includes("another bili launch is bringing up a proxy"));

    assert.equal(old.child.exitCode, null, "the old proxy is still finishing its request");
    assert.equal(upstream.asked("second"), false, "nothing is served while the old proxy still writes the store");
    upstream.finish("first");
    const firstResponse = await first;
    assert.match(firstResponse, /^200 .*first begins, first ends/);
    // The same client goes on at once, on its pooled socket if that still works.
    const next = chat("next", pool);
    const left = await Promise.race([old.done, streaming("next", next)]);
    assert.equal(left?.code, 0, "the old proxy leaves through its graceful path instead of taking further requests");
    const firstResult = await firstRestart.done;
    assert.equal(firstResult.code, 0, firstResult.out);
    assert.equal((await alive).status, 200, "a health check that waited is told the proxy is alive");
    const replacement = await healthOf(port);
    assert.ok(replacement && replacement.pid !== old.child.pid);
    assert.deepEqual(JSON.parse((await launched.done).out.trim().split("\n").at(-1)!), { origin: `http://127.0.0.1:${port}`, attached: true }, "a client launched meanwhile attaches instead of spawning a second proxy");

    // "second" streams over a connection the replacement adopted; the next restart has to wait for that one too.
    await streaming("next", next);
    upstream.finish("next");
    assert.match(await next, /^200 .*next begins, next ends/);
    await streaming("second", second);
    const secondRestart = home.restart();
    await handedOver(replacement.pid);
    const third = chat("third");
    upstream.finish("second");
    assert.match(await second, /^200 .*second begins, second ends/);
    const secondResult = await secondRestart.done;
    assert.equal(secondResult.code, 0, secondResult.out);
    await streaming("third", third);
    upstream.finish("third");
    assert.match(await third, /^200 .*third begins, third ends/);

    const firstAgain = chat("first", newPool(), firstResponse.slice("200 ".length));
    await streaming("first", firstAgain);
    upstream.finish("first");
    assert.match(await firstAgain, /^200 .*first begins, first ends/);
    assert.equal(await windowOf("first"), 1_000_000, "the chat is still judged on the window its client reported");

    const last = await healthOf(port);
    assert.ok(last && last.pid !== replacement.pid);
    assert.deepEqual(listInstances().map((entry) => ({ pid: entry.pid, port: entry.port, lane: entry.lane })), [{ pid: last.pid, port, lane: "pi" }], "one proxy, same port, same lane");
    for (const pid of [process.pid, secondOwner]) assert.ok(last.watchdog.watchers.includes(pid), `owner ${pid} carried over`);

    function logText(): string {
        try {
            return fs.readFileSync(path.join(home.stateHome, "billion-context", "bili.log"), "utf8");
        } catch {
            return "";
        }
    }
});

test("bili restart: a proxy it must not or cannot replace keeps serving", { timeout: 180_000 }, async (t) => {
    const home = setup(t);
    const none = await home.restart().done;
    assert.equal(none.code, 1);
    assert.match(none.out, /no running proxy found/);

    const manualPort = await freePort();
    const manual = await home.start(ENTRY, manualPort, {});
    const refused = await home.restart().done;
    assert.equal(refused.code, 1);
    assert.match(refused.out, /was started by hand or by a service manager/);
    assert.equal((await healthOf(manualPort))?.pid, manual.child.pid);

    const ownedPort = await freePort();
    const running = await home.start(ENTRY, ownedPort, owned("omp", process.pid));
    const ambiguous = await home.restart().done;
    assert.equal(ambiguous.code, 1);
    assert.match(ambiguous.out, /several proxies are running, pick one with --port/);

    const broken = await home.restart(["--port", String(ownedPort)], { NODE_OPTIONS: "--import tsx --import data:text/javascript,if(process.argv[2]==='start')process.exit(7)" }).done;
    assert.equal(broken.code, 1);
    assert.match(broken.out, new RegExp(`the replacement exited with code 7; pid ${running.child.pid} keeps serving`));
    assert.equal((await healthOf(ownedPort))?.pid, running.child.pid);
});

test("ownerPidsFromEnv: one pid, a list, and nothing usable", () => {
    assert.deepEqual(ownerPidsFromEnv({ BILI_PARENT_PID: "4242" }), [4242]);
    assert.deepEqual(ownerPidsFromEnv({ BILI_PARENT_PID: "4242,4343" }), [4242, 4343]);
    assert.deepEqual(ownerPidsFromEnv({ BILI_PARENT_PID: `,0,-1,x,${process.pid},4242` }), [4242], "never watch ourselves");
    assert.deepEqual(ownerPidsFromEnv({}), []);
});
