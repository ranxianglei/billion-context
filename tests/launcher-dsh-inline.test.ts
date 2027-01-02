import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { rmrf } from "./tmp-rm.ts";
import { acquireDistFixtureLock } from "./dist-fixture-lock.ts";
import { applyPosturePins, runLaunch } from "../src/launcher.js";
import { parseArgs } from "../src/cli.ts";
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

// `bili dsh-inline` happy path (#9179/#8957): the launcher must start NO proxy,
// hand the child BILI_DSH_INLINE=1 with the inherited proxy/MITM env stripped
// (planNativeDsh would otherwise ATTACH instead of arming the in-process
// engine), mount the bili plugin through the resolvable shim + NODE_PATH + the
// --patch overlay, and do zero fetch/health traffic. Mirrors the happy-path
// half of tests/launcher-opencode-inline.test.ts for the dsh lane.
test("runLaunch dsh-inline: no proxy spawned, BILI_DSH_INLINE=1, attach/proxy env stripped, plugin rides shim + --patch", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "bili-dshinline-"));
    const prevDshHome = process.env.DSH_HOME;
    const prevClientBin = process.env.BILI_CLIENT_BIN;
    const prevBcp = process.env.BILLION_CONTEXT_PROXY;
    const prevHttpsProxy = process.env.HTTPS_PROXY;
    const prevMitmHosts = process.env.BILI_MITM_HOSTS;
    const prevNativeCompaction = process.env.BILI_DSH_NATIVE_COMPACTION;
    // Isolated DSH_HOME: a fresh profile with nothing persistently installed.
    const dshHome = path.join(home, ".dsh");
    process.env.DSH_HOME = dshHome;
    // Hostile inherited posture — these would flip planNativeDsh to ATTACH (or
    // MITM-shape routing) if the launcher failed to strip them.
    process.env.BILLION_CONTEXT_PROXY = "http://127.0.0.1:9";
    process.env.HTTPS_PROXY = "http://127.0.0.1:9";
    process.env.BILI_MITM_HOSTS = "example.com";
    // Pin native compaction OFF so the overlay's command-compact row is
    // deterministic: #9181+ makes writeDshAcpPatch drop that row when
    // BILI_DSH_NATIVE_COMPACTION is truthy, and this test is inherited by
    // those branches via rebase. Without pinning, a CI shard with the var
    // set would fail the command-compact assertion below.
    process.env.BILI_DSH_NATIVE_COMPACTION = "";
    // Fake dsh binary; the spawn itself is faked.
    const fakeDsh = path.join(home, process.platform === "win32" ? "fake-dsh.cmd" : "fake-dsh");
    fs.writeFileSync(fakeDsh, process.platform === "win32" ? "@echo dsh 0.0.0\n" : '#!/bin/sh\necho "dsh 0.0.0"\n');
    if (process.platform !== "win32") fs.chmodSync(fakeDsh, 0o755);
    process.env.BILI_CLIENT_BIN = fakeDsh;

    // runLaunch needs the plugin entry on disk; stub it when running from a
    // checkout without a prior build (same seam as the refuse test below,
    // serialized by the same dist fixture lock so the two never race the file).
    const root = selfPackageRoot();
    const distAgent = path.join(root, "dist", "agent", "dsh-native.js");
    const releaseFixture = await acquireDistFixtureLock(distAgent);
    const distExisted = fs.existsSync(distAgent);
    if (!distExisted) {
        fs.mkdirSync(path.dirname(distAgent), { recursive: true });
        fs.writeFileSync(distAgent, "");
    }

    const spawns: SpawnRecord[] = [];
    const spawnImpl: SpawnFn = (cmd, args, options) => {
        spawns.push({ command: cmd, args: [...args], env: options?.env });
        const child = makeFakeChild(0);
        const orig = child.on!.bind(child);
        (child as { on: SpawnChild["on"] }).on = (event, listener) => {
            orig(event, listener);
            if (event === "exit") setTimeout(() => listener(0, null), 0);
            return child;
        };
        return child;
    };
    // No proxy is started on this lane — any health probe or fetch is a bug.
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
        assert.equal(spawns.length, 1, "exactly one child (dsh itself) — no proxy spawn");
        const cap = spawns[0];
        const env = cap.env!;
        // Core parity invariants (platform-independent): the inline env is set,
        // the inherited attach/proxy/MITM env is gone, and nothing was fetched.
        assert.equal(env.BILI_DSH_INLINE, "1");
        assert.equal(env.BILLION_CONTEXT_PROXY, undefined, "inherited BILLION_CONTEXT_PROXY must be stripped (attach would win)");
        assert.equal(env.HTTPS_PROXY, undefined, "inherited HTTPS_PROXY must be stripped (no MITM lane)");
        assert.equal(env.BILI_MITM_HOSTS, undefined);
        assert.deepEqual(fetched, [], "no proxy health/fetch traffic on the inline lane");
        assert.deepEqual(exitCalls, [0]);
        // NODE_PATH points the child's CJS scanner at the seeded shim dir.
        const dshNm = path.join(dshHome, "node_modules");
        assert.ok((env.NODE_PATH ?? "").split(path.delimiter).includes(dshNm), "NODE_PATH seeded with the shim dir");
        // The plugin rides the --patch overlay: a fresh DSH_HOME is not
        // persistently installed, so the launcher writes the overlay and splices
        // --patch. The overlay file lives at a deterministic path; match --patch
        // on the joined command line (win32 rides one comspec /c line, #679).
        assert.match(cap.args.join(" "), /--patch/, "--patch overlay spliced into the dsh invocation");
        const patchFile = path.join(dshHome + "-bili", ".bili-acp.patch.yml");
        assert.ok(fs.existsSync(patchFile), "launcher wrote the --patch overlay file");
        const patchText = fs.readFileSync(patchFile, "utf8");
        assert.match(patchText, /- id: bili-native\b/, "overlay mounts bili-native");
        assert.match(patchText, /- id: bili-compaction-gate\b/, "overlay mounts the always-on compaction gate (#3662)");
        assert.match(patchText, /- id: command-compact\b[\s\S]*?disabled: true/, "command-compact stays disabled (#7154)");
    } finally {
        process.exit = prevExit;
        if (prevDshHome === undefined) delete process.env.DSH_HOME;
        else process.env.DSH_HOME = prevDshHome;
        if (prevClientBin === undefined) delete process.env.BILI_CLIENT_BIN;
        else process.env.BILI_CLIENT_BIN = prevClientBin;
        if (prevBcp === undefined) delete process.env.BILLION_CONTEXT_PROXY;
        else process.env.BILLION_CONTEXT_PROXY = prevBcp;
        if (prevHttpsProxy === undefined) delete process.env.HTTPS_PROXY;
        else process.env.HTTPS_PROXY = prevHttpsProxy;
        if (prevMitmHosts === undefined) delete process.env.BILI_MITM_HOSTS;
        else process.env.BILI_MITM_HOSTS = prevMitmHosts;
        if (prevNativeCompaction === undefined) delete process.env.BILI_DSH_NATIVE_COMPACTION;
        else process.env.BILI_DSH_NATIVE_COMPACTION = prevNativeCompaction;
        if (!distExisted) fs.rmSync(distAgent, { force: true });
        releaseFixture();
        rmrf(home);
    }
});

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

// #9855: `bili -s dsh` pins BILI_DSH_INLINE=0 through parseArgs overrides, and
// applyPosturePins must merge that pin into process.env so the spawned proxy /
// dsh child inherits it instead of an ambient BILI_DSH_INLINE=1 (which would
// flip planNativeDsh to the inline/attach lane). Both directions: the pin sets
// the env, and a launch with no pin leaves the ambient value untouched.
test("applyPosturePins: -s dsh pins BILI_DSH_INLINE=0 over an ambient BILI_DSH_INLINE=1 (#9855)", () => {
    const prev = process.env.BILI_DSH_INLINE;
    try {
        process.env.BILI_DSH_INLINE = "1";
        const parsed = parseArgs(["-s", "dsh"]);
        assert.equal(parsed.client, "dsh");
        assert.equal(parsed.overrides.BILI_DSH_INLINE, "0");
        applyPosturePins(parsed.overrides);
        assert.equal(process.env.BILI_DSH_INLINE, "0", "the -s pin must override the ambient value");
        process.env.BILI_DSH_INLINE = "1";
        applyPosturePins(parseArgs(["dsh"]).overrides);
        assert.equal(process.env.BILI_DSH_INLINE, "1", "no -s → no pin → ambient env untouched");
    } finally {
        if (prev === undefined) delete process.env.BILI_DSH_INLINE;
        else process.env.BILI_DSH_INLINE = prev;
    }
});
