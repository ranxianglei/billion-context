// #8006: after an in-place upgrade the OLD bili process keeps its port and
// serves traffic while the NEW process runs beside it (the client's base URL
// still points at the old port). The user has no fast way to tell (a) which
// build is actually serving their traffic, or (b) how the running process's
// egress 429 governor is configured. This suite pins both diagnostic surfaces:
//   1. the attach-discovery path warns ONCE (visible channel, not per-poll
//      info) when a different-build (older/unknown) instance is still serving,
//      naming pid + old version + new version + the remedy — a STRICTLY NEWER
//      different-build instance is NOT warned (it is adopted, not stale, #4125);
//   2. /__bili/status exposes the effective throttle429 governor state AND its
//      provenance (env > file > default), matching the value the governor uses.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { Readable } from "node:stream";
import { rmrf } from "./tmp-rm.ts";
import {
    findLiveAttachableInstance,
} from "../src/launcher.ts";
import type { ProxyInstanceFile as InstanceFile } from "../src/instance.ts";
import { VERSION } from "../src/version.ts";
import { throttle429Enabled, throttle429Source } from "../src/knobs.ts";
import { handleAdminRoute } from "../src/server/admin.ts";

// ---------- fixtures ----------

const FP_SCRIPT = path.join(os.tmpdir(), `bili-8006-fp-${process.pid}.js`);
fs.writeFileSync(FP_SCRIPT, "// #8006 fingerprint fixture\n");
const FP_HASH = createHash("sha256").update(fs.readFileSync(FP_SCRIPT)).digest("hex");

const FOREIGN_FP = "cafebab".repeat(8); // any digest ≠ ours
assert.notEqual(FOREIGN_FP, FP_HASH);

// strictly newer than whatever version this checkout reports (bump minor)
const [VER_MAJ, VER_MIN] = VERSION.split(".").map((p) => Number(p));
const NEWER_VERSION = `${VER_MAJ}.${VER_MIN + 1}.0`;
const OLDER_VERSION = "0.0.1";

const ORIGIN = "http://127.0.0.1:8787";
const PORT = 8787;

function rec(over: Partial<InstanceFile> = {}): InstanceFile {
    return {
        origin: ORIGIN,
        instanceId: "inst-1",
        pid: process.pid, // alive — a dead pid is dropped before compatibility
        startedAt: Date.now(),
        host: "127.0.0.1",
        port: PORT,
        passthrough: false,
        mitmDomains: [],
        modelWindows: {},
        codeFingerprint: FOREIGN_FP,
        ...over,
    };
}

// sandbox HOME/XDG so the registry view never sees THIS machine's live peers
const sandboxes: string[] = [];
after(async () => {
    await Promise.all(sandboxes.map((d) => rmrf(d)));
});
function sandboxHome(prefix: string): Map<string, string | undefined> {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    sandboxes.push(home);
    const prev = new Map<string, string | undefined>();
    const keys = ["HOME", "USERPROFILE", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME"] as const;
    for (const key of keys) prev.set(key, process.env[key]);
    process.env.HOME = home;
    if (process.env.USERPROFILE !== undefined) process.env.USERPROFILE = home;
    process.env.XDG_CONFIG_HOME = path.join(home, ".config");
    process.env.XDG_DATA_HOME = path.join(home, ".local", "share");
    process.env.XDG_STATE_HOME = path.join(home, ".local", "state");
    return prev;
}
function restoreHome(prev: Map<string, string | undefined>): void {
    for (const [key, value] of prev) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
}

// ---------- fix 1: one-shot stale-instance warn on the discovery path ----------

/** Discover a single different-build (foreign-fingerprint) candidate whose
 *  live health reports `healthVersion` (or nothing). Captures the visible
 *  channel (console.error) and the durable diag separately. */
async function discover(healthVersion: string | undefined, over: Partial<InstanceFile> = {}) {
    const diag: string[] = [];
    const stderrLines: string[] = [];
    const realError = console.error.bind(console);
    console.error = (...args: unknown[]) => { stderrLines.push(args.join(" ")); };
    let inst: InstanceFile | undefined;
    try {
        inst = await findLiveAttachableInstance(
            { host: "127.0.0.1", port: 0, passthrough: false, debug: false, lane: "pi" },
            {
                fetchHealthInfo: async () => ({
                    ok: true,
                    instanceId: "inst-1",
                    pid: process.pid,
                    ...(healthVersion !== undefined ? { version: healthVersion } : {}),
                    watchdog: { armed: true },
                }),
                readInstanceFile: () => rec({ lane: "pi", ...over }),
                attachDiag: (m) => diag.push(m),
                scriptPath: FP_SCRIPT,
            },
        );
    } finally {
        console.error = realError;
    }
    return { inst, diag, stderrLines };
}

test("#8006: older-build different-fingerprint instance still serving → visible warn names pid + versions + remedy", async () => {
    const prev = sandboxHome("bili-8006-a-");
    try {
        const { inst, stderrLines, diag } = await discover(OLDER_VERSION);
        assert.equal(inst, undefined, "the older foreign-bytes holder must NOT be attached");
        const warn = stderrLines.find((l) => l.includes("different-build bili instance is still serving"));
        assert.ok(warn, "the visible channel must name the stale instance; stderr was: " + JSON.stringify(stderrLines));
        assert.ok(warn!.includes(`pid ${process.pid}`), warn);
        assert.ok(warn!.includes(`v${OLDER_VERSION}`), "warn must name the OLD build; " + warn);
        assert.ok(warn!.includes(`v${VERSION}`), "warn must name the NEW build; " + warn);
        assert.ok(warn!.includes("kill"), "warn must carry the kill remedy; " + warn);
        // the durable log gets the same actionable line (grep continuity)
        assert.ok(diag.some((d) => d.includes("different-build bili instance is still serving")), "durable diag carries the warn");
    } finally {
        restoreHome(prev);
    }
});

test("#8006: same-version different-fingerprint instance → warn fires (same is not newer)", async () => {
    const prev = sandboxHome("bili-8006-b-");
    try {
        const { inst, stderrLines } = await discover(VERSION);
        assert.equal(inst, undefined, "a same-build foreign-fingerprint holder is not adoptable");
        assert.ok(stderrLines.some((l) => l.includes("different-build bili instance is still serving")), "same version is still a different build — warn");
    } finally {
        restoreHome(prev);
    }
});

test("#8006: no-version (pre-#3544) different-fingerprint instance → warn says it does not report a version", async () => {
    const prev = sandboxHome("bili-8006-c-");
    try {
        const { inst, stderrLines } = await discover(undefined);
        assert.equal(inst, undefined, "a silent holder proves nothing — not adoptable");
        const warn = stderrLines.find((l) => l.includes("different-build bili instance is still serving"));
        assert.ok(warn, "a versionless stale instance must still be warned");
        assert.ok(warn!.includes("does not report a version"), warn);
    } finally {
        restoreHome(prev);
    }
});

test("#8006: strictly-newer different-fingerprint instance → NO stale warn (adopted, not stale)", async () => {
    const prev = sandboxHome("bili-8006-d-");
    try {
        const { inst, stderrLines } = await discover(NEWER_VERSION);
        assert.ok(inst, "the strictly-newer same-lane holder must be attached (upward adoption, #4125)");
        assert.ok(!stderrLines.some((l) => l.includes("different-build bili instance is still serving")),
            "a strictly-newer holder is not stale — no warn; stderr was: " + JSON.stringify(stderrLines));
    } finally {
        restoreHome(prev);
    }
});

// ---------- fix 2: effective throttle429 governor state + provenance ----------

const KNOB_ENV = "BILI_THROTTLE_429";
const CFG_ENV = "BILI_CONFIG_FILE";

/** Run `fn` with BILI_THROTTLE_429 and BILI_CONFIG_FILE pinned so the daemon's
 *  own env/config can never leak into a row. `config` is written to a fresh
 *  file (or left absent) so the file tier is exactly what the row states. */
function withKnobRow(env: string | undefined, config: string | undefined, fn: () => void): void {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-8006-knob-"));
    sandboxes.push(dir);
    const savedEnv = process.env[KNOB_ENV];
    const savedCfg = process.env[CFG_ENV];
    const cfgPath = path.join(dir, "config.json");
    try {
        if (env === undefined) delete process.env[KNOB_ENV];
        else process.env[KNOB_ENV] = env;
        if (config === undefined) {
            process.env[CFG_ENV] = path.join(dir, "absent.json"); // ENOENT → empty file tier
        } else {
            fs.writeFileSync(cfgPath, config);
            process.env[CFG_ENV] = cfgPath;
        }
        fn();
    } finally {
        if (savedEnv === undefined) delete process.env[KNOB_ENV];
        else process.env[KNOB_ENV] = savedEnv;
        if (savedCfg === undefined) delete process.env[CFG_ENV];
        else process.env[CFG_ENV] = savedCfg;
    }
}

test("#8006: throttle429 provenance — env beats file beats default", () => {
    // env set (on) → source env, enabled true
    withKnobRow("1", JSON.stringify({ network: { throttle429Enabled: false } }), () => {
        assert.equal(throttle429Source(), "env");
        assert.equal(throttle429Enabled(), true, "env=1 wins over file=false");
    });
    // env set (off) → source env, enabled false
    withKnobRow("0", JSON.stringify({ network: { throttle429Enabled: true } }), () => {
        assert.equal(throttle429Source(), "env");
        assert.equal(throttle429Enabled(), false, "env=0 wins over file=true");
    });
    // env "false" → off
    withKnobRow("false", undefined, () => {
        assert.equal(throttle429Source(), "env");
        assert.equal(throttle429Enabled(), false);
    });
    // env unset, file false → source file, enabled false
    withKnobRow(undefined, JSON.stringify({ network: { throttle429Enabled: false } }), () => {
        assert.equal(throttle429Source(), "file");
        assert.equal(throttle429Enabled(), false);
    });
    // env unset, file true → source file, enabled true
    withKnobRow(undefined, JSON.stringify({ network: { throttle429Enabled: true } }), () => {
        assert.equal(throttle429Source(), "file");
        assert.equal(throttle429Enabled(), true);
    });
    // env unset, file absent → source default, enabled false (governor off by default, #6639/#5853)
    withKnobRow(undefined, undefined, () => {
        assert.equal(throttle429Source(), "default");
        assert.equal(throttle429Enabled(), false, "default is OFF (#6639/#5853)");
    });
});

// ---------- fix 2: the /__bili/status wire carries the field ----------

type AdminCtxForTest = Parameters<typeof handleAdminRoute>[2];
function makeCtx(): AdminCtxForTest {
    return {
        opts: { host: "127.0.0.1" },
        core: {},
        config: {},
        log: (): void => {},
        instanceId: "test-instance",
        instanceStartedAt: Date.now(),
        proxyWatchers: new Set<number>(),
        initialWatcherPid: null,
        bootReady: (): boolean => true,
        requestShutdown: (): void => {},
    } as unknown as AdminCtxForTest;
}
function mkReq(url: string): http.IncomingMessage {
    return Object.assign(new Readable({ read(): void {} }), {
        method: "GET",
        url,
        headers: { host: "127.0.0.1" },
        socket: { remoteAddress: "127.0.0.1" },
    }) as unknown as http.IncomingMessage;
}
function mkRes(): { res: http.ServerResponse; out: { code?: number; body?: string } } {
    const out: { code?: number; body?: string } = {};
    const res = {
        writeHead(code: number, _headers?: Record<string, string>): void { out.code = code; },
        end(body?: string): void { out.body = body ?? ""; },
    };
    return { res: res as unknown as http.ServerResponse, out };
}

test("#8006: GET /__bili/status exposes throttle429 { enabled, source } matching the effective knob", async () => {
    const prev = sandboxHome("bili-8006-status-");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-8006-statuscfg-"));
    sandboxes.push(dir);
    const savedEnv = process.env[KNOB_ENV];
    const savedCfg = process.env[CFG_ENV];
    try {
        // env=0 (off) with a file that says on — env must win. The knob is read
        // live inside sendStatus, so the env stays pinned until the route returns.
        process.env[KNOB_ENV] = "0";
        process.env[CFG_ENV] = path.join(dir, "absent.json"); // ENOENT → empty file tier
        const { res, out } = mkRes();
        await handleAdminRoute(mkReq("/__bili/status"), res, makeCtx());
        assert.equal(out.code, 200);
        const doc = JSON.parse(out.body ?? "") as { throttle429?: { enabled: boolean; source: string } };
        assert.ok(doc.throttle429, "the status payload must carry the throttle429 field");
        assert.equal(doc.throttle429!.enabled, false, "env=0 → governor off");
        assert.equal(doc.throttle429!.source, "env", "env beats file");
    } finally {
        if (savedEnv === undefined) delete process.env[KNOB_ENV];
        else process.env[KNOB_ENV] = savedEnv;
        if (savedCfg === undefined) delete process.env[CFG_ENV];
        else process.env[CFG_ENV] = savedCfg;
        restoreHome(prev);
    }
});
