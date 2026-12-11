// #8574: a state dir the host took away (field: ~/.local/state left root-owned
// by an unrelated `sudo gem install`) must not turn the respawn retry into an
// endless proxy-per-70s loop. stateDir() repairs the DEFAULT root by falling
// back to the data dir; an explicitly configured XDG_STATE_HOME is honoured.
//
// The unwritable case is simulated with a regular FILE at ~/.local/state
// (mkdir → ENOTDIR), so it reproduces no matter which uid the suite runs as.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { _resetStateDirCacheForTest, stateDir } from "../src/paths.ts";

const ENV_KEYS = ["HOME", "USERPROFILE", "XDG_STATE_HOME", "XDG_DATA_HOME"] as const;
type EnvKey = (typeof ENV_KEYS)[number];

function withHome(fn: (home: string) => void): void {
    const home = mkdtempSync(path.join(tmpdir(), "bili-home-"));
    const saved = new Map<EnvKey, string | undefined>(ENV_KEYS.map((k) => [k, process.env[k]]));
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    delete process.env.XDG_STATE_HOME;
    delete process.env.XDG_DATA_HOME;
    _resetStateDirCacheForTest();
    try {
        fn(home);
    } finally {
        _resetStateDirCacheForTest();
        for (const [key, value] of saved) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
        rmSync(home, { recursive: true, force: true });
    }
}

test("#8574 writable default state root is used as-is", () => {
    withHome((home) => {
        mkdirSync(path.join(home, ".local", "state"), { recursive: true });
        const dir = stateDir();
        assert.equal(dir, path.join(home, ".local", "state", "billion-context"));
        assert.ok(existsSync(dir), "state dir must exist after resolution");
    });
});

test("#8574 unwritable default state root falls back to the data dir", () => {
    withHome((home) => {
        mkdirSync(path.join(home, ".local"), { recursive: true });
        writeFileSync(path.join(home, ".local", "state"), "not a directory");
        const dir = stateDir();
        assert.equal(dir, path.join(home, ".local", "share", "billion-context", "state"));
        assert.ok(existsSync(dir), "fallback state dir must exist after resolution");
        // The default root is left alone — the fallback does not hide it.
        assert.ok(!existsSync(path.join(home, ".local", "state", "billion-context")));
    });
});

test("#8574 explicit XDG_STATE_HOME is honoured even when unwritable", () => {
    withHome((home) => {
        const stateRoot = path.join(home, "custom-state");
        writeFileSync(stateRoot, "blocked");
        process.env.XDG_STATE_HOME = stateRoot;
        _resetStateDirCacheForTest();
        assert.equal(stateDir(), path.join(path.resolve(stateRoot), "billion-context"));
    });
});

test("#8574 resolution follows a changed home (cache is keyed)", () => {
    withHome((home) => {
        mkdirSync(path.join(home, ".local", "state"), { recursive: true });
        assert.equal(stateDir(), path.join(home, ".local", "state", "billion-context"));
        const other = mkdtempSync(path.join(tmpdir(), "bili-home2-"));
        try {
            process.env.HOME = other;
            process.env.USERPROFILE = other;
            mkdirSync(path.join(other, ".local", "state"), { recursive: true });
            assert.equal(stateDir(), path.join(other, ".local", "state", "billion-context"));
        } finally {
            rmSync(other, { recursive: true, force: true });
        }
    });
});
