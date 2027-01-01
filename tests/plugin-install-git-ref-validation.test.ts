// #9989: `bili plugin install <agent> <git-ref>` on a PATH-BASED lane used to
// materialize the git copy (clone + npm install + build, with a durable cache
// dir on disk) BEFORE pluginInstall refused the spec. The refusal must come
// first: same error, zero git calls, zero filesystem side effects.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { main } from "../src/cli.ts";
import { assertLaneSpecSupported } from "../src/plugin-install.ts";
import { rmrf } from "./tmp-rm.ts";

const PATH_BASED = ["omp", "claude", "codex", "kimi", "hermes", "zcode", "workbuddy"] as const;
const SUPPORTED = ["opencode", "pi", "dsh"] as const;
const LANE_REFUSAL = /per-lane spec is not supported.*PATH-BASED.*bili update \[version\]/;

/** A `git` that records every invocation into `sentinel` and fails fast. */
function installFakeGit(dir: string, sentinel: string): void {
    const sh = path.join(dir, "git");
    fs.writeFileSync(sh, `#!/bin/sh\necho "$@" >> ${JSON.stringify(sentinel)}\nexit 1\n`);
    fs.chmodSync(sh, 0o755);
    // Windows: execFile resolves `git` through PATHEXT (libuv wraps .cmd in cmd.exe).
    fs.writeFileSync(path.join(dir, "git.cmd"), `@echo off\r\necho %*>>"${sentinel}"\r\nexit /b 1\r\n`);
}

interface CliResult {
    code: number | null;
    stdout: string;
    stderr: string;
}

async function runCli(argv: string[], env: Record<string, string | undefined>): Promise<CliResult> {
    const savedArgv = process.argv;
    const savedExit = process.exit;
    const savedError = console.error;
    const savedLog = console.log;
    const savedEnv: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(env)) {
        savedEnv[k] = process.env[k];
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
    }
    let stdout = "";
    let stderr = "";
    let code: number | null = null;
    process.argv = [process.execPath, "bili", ...argv];
    process.exit = (c?: number): never => {
        code = c ?? 0;
        throw new Error(`__exit_${code}__`);
    };
    console.error = ((...args: unknown[]) => {
        stderr += args.join(" ") + "\n";
    }) as typeof console.error;
    console.log = ((...args: unknown[]) => {
        stdout += args.join(" ") + "\n";
    }) as typeof console.log;
    try {
        await main();
    } catch (err) {
        if (!(err instanceof Error && err.message.startsWith("__exit_"))) throw err;
    } finally {
        process.argv = savedArgv;
        process.exit = savedExit;
        console.error = savedError;
        console.log = savedLog;
        for (const [k, v] of Object.entries(savedEnv)) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
    }
    return { code, stdout, stderr };
}

function fixture(): { root: string; cache: string; shim: string; sentinel: string; env: Record<string, string | undefined> } {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "bili-gitref-"));
    const cache = path.join(root, "cache");
    const shim = path.join(root, "shim");
    fs.mkdirSync(shim, { recursive: true });
    const sentinel = path.join(root, "git-called");
    installFakeGit(shim, sentinel);
    return {
        root,
        cache,
        shim,
        sentinel,
        env: {
            XDG_CACHE_HOME: cache,
            XDG_CONFIG_HOME: path.join(root, "config"),
            XDG_STATE_HOME: path.join(root, "state"),
            XDG_DATA_HOME: path.join(root, "data"),
            BILI_CONFIG_FILE: undefined,
            PATH: shim + path.delimiter + (process.env.PATH ?? ""),
        },
    };
}

test("#9989: path-based lane + git-ref is refused before any clone/build or fs side effect", async () => {
    for (const agent of PATH_BASED) {
        const f = fixture();
        try {
            const r = await runCli(["plugin", "install", agent, "feature/x"], f.env);
            assert.equal(r.code, 1, `${agent}: must exit 1 (stderr=${r.stderr})`);
            assert.match(r.stderr, LANE_REFUSAL, `${agent}: same semantic error as pluginInstall`);
            assert.equal(fs.existsSync(f.sentinel), false, `${agent}: git must never be invoked`);
            assert.equal(fs.existsSync(f.cache), false, `${agent}: no cache/temp dir may be created`);
        } finally {
            rmrf(f.root);
        }
    }
});

test("#9989: supported lanes are untouched by the pre-validation (git path still materializes)", async () => {
    for (const agent of SUPPORTED) assertLaneSpecSupported(agent);

    const f = fixture();
    try {
        const r = await runCli(["plugin", "install", "opencode", "feature/x"], f.env);
        assert.equal(r.code, 1, "fake git fails the materialization → exit 1");
        assert.doesNotMatch(r.stderr, LANE_REFUSAL, "supported lane must NOT hit the PATH-BASED refusal");
        assert.match(r.stderr, /git init -q failed/, `materialization must still run git (stderr=${r.stderr})`);
        assert.equal(fs.existsSync(f.sentinel), true, "supported lane must reach the git materialization step");
    } finally {
        rmrf(f.root);
    }
});
