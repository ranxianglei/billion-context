import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { rmrf } from "./tmp-rm.ts";
import { acquireDistFixtureLock } from "./dist-fixture-lock.ts";
import { runLaunch } from "../src/launcher.js";
import type { SpawnChild, SpawnFn } from "../src/launcher.js";
import { selfPackageRoot } from "../src/plugin-install.js";

function makeFakeChild(pid: number): SpawnChild {
    const handlers = new Map<string, ((...args: unknown[]) => void)[]>();
    return {
        pid,
        unref() {},
        kill() {
            return true;
        },
        on(event, listener) {
            const list = handlers.get(event) ?? [];
            list.push(listener);
            handlers.set(event, list);
        },
    };
}

interface SpawnRecord {
    command: string;
    args: string[];
    env: NodeJS.ProcessEnv | undefined;
}

// `bili dsh-inline` (#9179/#8957): with no proxy there is NO wire-mode
// fallback, so a missing plugin entry must be refused BEFORE anything spawns —
// a silent pass-through would run the whole session uncompressed. The guard
// reads only selfDistFile("agent/dsh-native.js"), so this needs no DSH_HOME.
test("runLaunch dsh-inline: refuses (exit 2) when the bili dsh plugin entry cannot load", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "bili-dshinlineref-"));
    const prevHome = process.env.HOME;
    const prevUserProfile = process.env.USERPROFILE;
    const prevDshHome = process.env.DSH_HOME;
    process.env.HOME = home;
    if (prevUserProfile !== undefined) process.env.USERPROFILE = home;
    process.env.DSH_HOME = path.join(home, ".dsh");

    const root = selfPackageRoot();
    const distAgent = path.join(root, "dist", "agent", "dsh-native.js");
    const releaseFixture = await acquireDistFixtureLock(distAgent);
    const distBackup = `${distAgent}.bak-test`;
    const distExisted = fs.existsSync(distAgent);
    if (distExisted) fs.renameSync(distAgent, distBackup);
    else fs.rmSync(distAgent, { force: true });

    const spawns: SpawnRecord[] = [];
    const spawnImpl: SpawnFn = (cmd, args, options) => {
        spawns.push({ command: cmd, args: [...args], env: options?.env });
        return makeFakeChild(42422);
    };
    const fetched: string[] = [];
    const fetchImpl = async (url: string) => {
        fetched.push(String(url));
        return { ok: true };
    };

    const prevExit = process.exit;
    const exitCalls: number[] = [];
    process.exit = ((code?: number) => {
        exitCalls.push(code ?? 0);
        return undefined as never;
    }) as typeof process.exit;

    try {
        await runLaunch(
            { client: "dsh-inline", clientArgs: [], overrides: {} },
            { fetchImpl, spawnImpl, sleep: () => Promise.resolve() },
        );
        assert.equal(exitCalls.length, 1);
        assert.equal(exitCalls[0], 2, "must refuse with exit code 2");
        assert.equal(spawns.length, 0, "nothing may be spawned — not even dsh");
        assert.deepEqual(fetched, [], "no proxy health/fetch traffic on a refused inline lane");
    } finally {
        process.exit = prevExit;
        process.env.HOME = prevHome;
        if (prevUserProfile === undefined) delete process.env.USERPROFILE;
        else process.env.USERPROFILE = prevUserProfile;
        if (prevDshHome === undefined) delete process.env.DSH_HOME;
        else process.env.DSH_HOME = prevDshHome;
        if (distExisted) fs.renameSync(distBackup, distAgent);
        releaseFixture();
        rmrf(home);
    }
});
