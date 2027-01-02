import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runTestPi } from "../src/launcher.js";
import type { SpawnChild, SpawnFn } from "../src/launcher.js";

// #9990: runTestPi creates a per-run session dir (os.tmpdir()/bili-pi-test-<ts>)
// and never removed it, leaking a directory on every `bili test pi`. Cleanup of
// THIS run's dir must happen on both success and failure paths, and pre-existing
// legacy `bili-pi-test-*` dirs from older versions must stay untouched.

function makeFakeChild(pid: number): SpawnChild {
    return {
        pid,
        unref() {},
        kill() {
            return true;
        },
        on() {
            return this;
        },
    };
}

function exitingChild(pid: number, code: number | null, error?: Error): SpawnChild {
    const child = makeFakeChild(pid);
    const handlers = new Map<string, ((...args: unknown[]) => void)[]>();
    child.on = (event, listener) => {
        const list = handlers.get(event) ?? [];
        list.push(listener);
        handlers.set(event, list);
        if (event === "exit" && error === undefined) setTimeout(() => listener(code, null), 0);
        if (event === "error" && error !== undefined) setTimeout(() => listener(error), 0);
        return child;
    };
    return child;
}

interface CaseResult {
    sessionDir: string | undefined;
    exitCalls: number[];
}

interface CaseOptions {
    code: number | null;
    error?: Error;
    fixedNow?: number;
    collidingDir?: string;
}

async function runTestPiCase(clientOutcome: CaseOptions): Promise<CaseResult> {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "bili-9990-"));
    const prevHome = process.env.HOME;
    const prevUserProfile = process.env.USERPROFILE;
    const prevPiBin = process.env.PI_BIN;
    const prevPiDir = process.env.PI_CODING_AGENT_DIR;
    const prevAcPort = process.env.ACP_PORT;
    process.env.HOME = home;
    if (prevUserProfile !== undefined) process.env.USERPROFILE = home;
    delete process.env.PI_CODING_AGENT_DIR;
    delete process.env.ACP_PORT;
    const fakePi = path.join(home, process.platform === "win32" ? "fake-pi.exe" : "fake-pi");
    fs.writeFileSync(fakePi, "");
    process.env.PI_BIN = fakePi;
    const piHome = path.join(home, ".pi/agent");
    fs.mkdirSync(piHome, { recursive: true });
    fs.writeFileSync(path.join(piHome, "models.json"), JSON.stringify({ providers: {} }));
    const scriptPath = path.join(home, "proxy-fixture.js");
    fs.writeFileSync(scriptPath, "// fixture\n");

    // A legacy leftover directory from an older (leaking) version must survive.
    const legacyDir = path.join(os.tmpdir(), `bili-pi-test-legacy-${process.pid}-${Date.now()}`);
    fs.mkdirSync(legacyDir, { recursive: true });
    const legacyFile = path.join(legacyDir, "stale.jsonl");
    fs.writeFileSync(legacyFile, "{}\n");
    if (clientOutcome.fixedNow !== undefined) Date.now = () => clientOutcome.fixedNow!;

    const prevDateNow = Date.now;
    const prevExit = process.exit;
    const exitCalls: number[] = [];
    process.exit = ((code?: number) => {
        exitCalls.push(code ?? 0);
        return undefined as never;
    }) as typeof process.exit;

    let sessionDir: string | undefined;
    try {
        const spawnImpl: SpawnFn = (cmd, args, options) => {
            if (cmd === fakePi) {
                const idx = args.indexOf("--session-dir");
                if (idx >= 0) {
                    sessionDir = args[idx + 1];
                    assert.ok(sessionDir, "client must receive a --session-dir");
                    assert.ok(fs.existsSync(sessionDir), "session dir must exist while the client runs");
                }
                return exitingChild(0, clientOutcome.code, clientOutcome.error);
            }
            // Proxy child: health is stubbed by fetchHealthInfo, so no real process needed.
            void options;
            return makeFakeChild(42505);
        };
        await runTestPi(
            { overrides: {} },
            {
                fetchImpl: async () => ({ ok: true }),
                fetchHealthInfo: async () => ({ ok: true, pid: 42505 }),
                spawnImpl,
                sleep: () => Promise.resolve(),
                scriptPath,
            },
        );
        assert.ok(fs.existsSync(legacyDir), "legacy bili-pi-test-* dir from older versions must not be deleted");
        assert.ok(fs.existsSync(legacyFile), "legacy dir contents must remain intact");
        if (clientOutcome.collidingDir) {
            assert.ok(fs.existsSync(clientOutcome.collidingDir), "pre-existing bili-pi-test-<ts> dir must not be deleted");
            assert.ok(
                fs.existsSync(path.join(clientOutcome.collidingDir, "owner.txt")),
                "pre-existing bili-pi-test-<ts> dir contents must remain intact",
            );
        }
        return { sessionDir, exitCalls };
    } finally {
        process.exit = prevExit;
        process.env.HOME = prevHome;
        if (prevUserProfile === undefined) delete process.env.USERPROFILE;
        else process.env.USERPROFILE = prevUserProfile;
        if (prevPiBin === undefined) delete process.env.PI_BIN;
        else process.env.PI_BIN = prevPiBin;
        if (prevPiDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
        else process.env.PI_CODING_AGENT_DIR = prevPiDir;
        if (prevAcPort === undefined) delete process.env.ACP_PORT;
        else process.env.ACP_PORT = prevAcPort;
        Date.now = prevDateNow;
        fs.rmSync(home, { recursive: true, force: true });
        fs.rmSync(legacyDir, { recursive: true, force: true });
    }
}

test("runTestPi: cleans up its bili-pi-test session dir on success (#9990)", async () => {
    const result = await runTestPiCase({ code: 0 });
    assert.ok(result.sessionDir, "expected a session dir to be created");
    assert.equal(fs.existsSync(result.sessionDir!), false, "session dir must be removed after a successful run");
    assert.deepEqual(result.exitCalls, [0]);
});

test("runTestPi: cleans up its bili-pi-test session dir on client failure (#9990)", async () => {
    const result = await runTestPiCase({ code: 7 });
    assert.ok(result.sessionDir, "expected a session dir to be created");
    assert.equal(fs.existsSync(result.sessionDir!), false, "session dir must be removed after a non-zero client exit");
    assert.deepEqual(result.exitCalls, [7]);
});

test("runTestPi: cleans up its bili-pi-test session dir when client spawn fails (#9990)", async () => {
    const result = await runTestPiCase({ code: null, error: new Error("spawn failed") });
    assert.ok(result.sessionDir, "expected a session dir to be created");
    assert.equal(fs.existsSync(result.sessionDir!), false, "session dir must be removed when the client fails to start");
    assert.deepEqual(result.exitCalls, [1]);
});

test("runTestPi: never reuses or deletes a pre-existing bili-pi-test-<Date.now()> dir (#9990)", async () => {
    const fixedNow = Date.now();
    const collidingDir = path.join(os.tmpdir(), `bili-pi-test-${fixedNow}`);
    fs.rmSync(collidingDir, { recursive: true, force: true });
    fs.mkdirSync(collidingDir, { recursive: true });
    fs.writeFileSync(path.join(collidingDir, "owner.txt"), "keep\n");
    try {
        const result = await runTestPiCase({ code: 0, fixedNow, collidingDir });
        assert.ok(result.sessionDir, "expected a session dir to be created");
        assert.notEqual(path.resolve(result.sessionDir!), path.resolve(collidingDir), "session dir must not reuse the timestamp path");
        assert.ok(fs.existsSync(path.join(collidingDir, "owner.txt")), "colliding dir must survive the run");
    } finally {
        fs.rmSync(collidingDir, { recursive: true, force: true });
    }
});

test("runTestPi: session dir name is not a fixed timestamp form and gets cleaned (#9990)", async () => {
    const fixedNow = Date.now();
    const result = await runTestPiCase({ code: 0, fixedNow });
    assert.ok(result.sessionDir, "expected a session dir to be created");
    const base = path.basename(result.sessionDir!);
    assert.ok(base.startsWith("bili-pi-test-"), "session dir keeps the bili-pi-test- prefix");
    assert.ok(!/^bili-pi-test-\d+$/.test(base), `session dir name must not be a fixed timestamp: ${base}`);
    assert.equal(fs.existsSync(result.sessionDir!), false, "session dir must be removed after the run");
});
