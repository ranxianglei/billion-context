import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import * as net from "node:net";
import * as path from "node:path";
import * as fs from "node:fs";
import * as os from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { VERSION, BUILD_COMMIT, BUILD_INFO, versionWithCommit, PACKAGE_NAME, gitFallbackExecOptions, parseBuildSource, buildLine, describeChannel } from "../src/version.js";
import type { PinRecord } from "../src/update-pin.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const distEntry = path.join(root, "dist", "index.js");
const buildInfoPath = path.join(root, "dist", "build-info.json");
// ci.yml runs `npm test` BEFORE `npm run build` — the two end-to-end tests
// below need a built dist, so they skip when absent (same convention as
// writeDshClientShim's "tests running before a build" no-op). The unit-level
// BUILD_COMMIT tests still run everywhere. The --version test additionally
// requires dist/build-info.json: its "built …" line is stamped by
// scripts/write-build-info.mjs (part of `npm run build`). Sibling suites build
// dist on demand with tsup ONLY — no stamp — so gating on dist/index.js alone
// would run --version against an unstamped dist and fail on the missing line.

test("BUILD_COMMIT resolves to a short hash (dev checkout) or explicit unknown", () => {
    // In this repo's test environment the source tree IS a git checkout, so the
    // dev path must produce a real short hash. CI tarball builds exercise the
    // dist/build-info.json path instead.
    assert.match(BUILD_COMMIT, /^([0-9a-f]{7,12})(-dirty)?$|^unknown$/);
});

test("versionWithCommit renders the banner form", () => {
    assert.equal(versionWithCommit(), `${VERSION} (${BUILD_COMMIT})`);
    assert.match(versionWithCommit(), /^\d+\.\d+\.\d+ \(/);
});

// #2441: pin the git-fallback exec options so a future "simplification" cannot
// drop windowsHide (a console-less GUI host would flash a console per spawn).
// #2834: and cannot drop the explicit stdio either — without it Node forwards
// a failed probe's stderr onto the host terminal at every module load.
test("gitFallbackExecOptions: spawns hidden and keeps a failed probe's stderr off the terminal", () => {
    const opts = gitFallbackExecOptions();
    assert.equal(opts.windowsHide, true, "an unhidden console child makes Windows allocate a console window");
    assert.equal(opts.encoding, "utf8");
    assert.equal(opts.timeout, 10_000);
    assert.deepEqual([...opts.stdio], ["ignore", "pipe", "ignore"], "stdout must stay piped (carries the commit hash), stderr ignored");
});

// #2834: an npm install lives outside any git checkout, so the fallback probe
// fails there by design — and must fail silently. Run the real options through
// a real failing git in a child process and assert nothing reaches its stderr.
test("git fallback probe is silent when the dir is not a git checkout (#2834)", (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-nogit-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    // Some sandboxes point TMPDIR at a git worktree; there the probe cannot
    // fail, so the silence assertion would verify nothing — skip honestly
    // (same convention as the dist-gated skips above). The probe itself must
    // stay silent too: default stdio inherits the terminal, so a failing
    // probe prints a locale-localized "fatal: not a git repository…" line
    // into every test run.
    try {
        execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: dir, stdio: ["ignore", "pipe", "ignore"] });
        t.skip("tmpdir is inside a git checkout — the probe cannot fail there");
        return;
    } catch {}
    const versionUrl = pathToFileURL(path.join(root, "src", "version.ts")).href;
    const script = [
        'import { execFileSync } from "node:child_process";',
        `import { gitFallbackExecOptions } from ${JSON.stringify(versionUrl)};`,
        'try {',
        '  execFileSync("git", ["rev-parse", "--short", "HEAD"], { ...gitFallbackExecOptions(), cwd: process.argv[1] });',
        '} catch (e) {',
        '  if (typeof e?.status !== "number" || e.status === 0) console.error("PROBE-DID-NOT-FAIL");',
        "}",
    ].join("\n");
    const r = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script, dir], { encoding: "utf8" });
    assert.equal(r.status, 0, `probe child crashed: ${r.stderr}`);
    assert.equal(r.stderr, "", "a failing probe must not reach the host terminal");
});

test("--version prints semver plus commit, then build time and channel", { skip: (!fs.existsSync(distEntry) || !fs.existsSync(buildInfoPath)) && "dist not fully built yet (npm run build)" }, () => {
    const entry = distEntry;
    assert.ok(fs.existsSync(entry), "dist/index.js must exist (run npm run build first)");
    const r = spawnSync(process.execPath, [entry, "--version"], { encoding: "utf8", timeout: 60_000 });
    assert.equal(r.status, 0, `stderr: ${r.stderr}`);
    const lines = r.stdout.trim().split("\n");
    // Line 1 stays machine-parseable: first token a bare semver (existing
    // consumers match /x.y.z/), the parenthesised commit riding after it.
    assert.match(lines[0], /^\d+\.\d+\.\d+ \([0-9a-f]{7,12}(-dirty)?\)$|^unknown$/);
    assert.ok(lines[0].startsWith(`${VERSION} `), `line 1 must lead with ${VERSION}: ${r.stdout}`);
    // Line 2: build time, stamped by scripts/write-build-info.mjs at build.
    assert.ok(lines[1]?.startsWith("built "), `missing built line: ${r.stdout}`);
    // Line 3: where this copy came from (npm registry / git source / local).
    assert.ok(lines[2]?.startsWith("channel "), `missing channel line: ${r.stdout}`);
});

// Provenance display (#install-provenance): the stamp fields are optional —
// pre-timestamp stamps lack builtAt/source and must keep rendering.
test("BUILD_INFO shape (commit 8-hex or unknown, channel a string)", () => {
    assert.match(BUILD_INFO.commit, /^([0-9a-f]{7,12})(-dirty)?$|^unknown$/);
    assert.equal(typeof BUILD_INFO.channel, "string");
    assert.ok(BUILD_INFO.channel.length > 0);
});

test("parseBuildSource: accepts only well-formed git sources", () => {
    assert.deepEqual(parseBuildSource({ kind: "git", ref: "master" }), { kind: "git", ref: "master" });
    assert.deepEqual(parseBuildSource({ kind: "git", ref: "pull/7738/head" }), { kind: "git", ref: "pull/7738/head" });
    assert.equal(parseBuildSource({ kind: "git" }), undefined);
    assert.equal(parseBuildSource({ kind: "git", ref: "" }), undefined);
    assert.equal(parseBuildSource({ kind: "git", ref: "bad ref" }), undefined);
    assert.equal(parseBuildSource({ kind: "npm", ref: "latest" }), undefined);
    assert.equal(parseBuildSource("git:master"), undefined);
    assert.equal(parseBuildSource(null), undefined);
    assert.equal(parseBuildSource(undefined), undefined);
});

test("buildLine: build time plus source ref, undefined without a stamp", () => {
    assert.equal(buildLine({ commit: "deadbeef", channel: "dev" }), undefined);
    assert.equal(buildLine({ commit: "deadbeef", channel: "main", builtAt: "2026-12-04T09:00:00.000Z" }), "built 2026-12-04T09:00:00.000Z");
    assert.equal(
        buildLine({ commit: "deadbeef", channel: "dev", builtAt: "2026-12-04T09:00:00.000Z", source: { kind: "git", ref: "feat/x" } }),
        "built 2026-12-04T09:00:00.000Z from git feat/x",
    );
});

const pin = (over: Partial<PinRecord>): PinRecord => ({ v: 1, version: "9.9.9", setAt: 1_767_494_400_000, ...over });
const npmStamp = { commit: "deadbeef", channel: "main" as const };
const devStamp = { commit: "deadbeef", channel: "dev" as const };

test("describeChannel: pin source wins, then stamp, then channel", () => {
    const gitPin = pin({ source: { kind: "git", ref: "pull/7738/head", sha: "cafebabe1234567890abcdef1234567890abcdef" } });
    assert.equal(describeChannel("9.9.9", npmStamp, gitPin), "git source (bili install pull/7738/head @ cafebabe)");
    assert.equal(describeChannel("9.9.9", devStamp, gitPin), "git source (bili install pull/7738/head @ cafebabe)");
    // A pin for ANOTHER version describes a different install — ignored.
    assert.equal(describeChannel("8.8.8", npmStamp, gitPin), "npm registry (billion-context)");
    // Manual pin (no source) rides on top of the stamp's answer.
    assert.equal(describeChannel("9.9.9", devStamp, pin({})), "source build (not from npm) — manually pinned (bili pin)");
    assert.equal(describeChannel("9.9.9", npmStamp, pin({})), "npm registry (billion-context) — manually pinned (bili pin)");
    // Stamp only.
    assert.equal(describeChannel("9.9.9", npmStamp, undefined), "npm registry (billion-context)");
    assert.equal(describeChannel("9.9.9", { ...devStamp, source: { kind: "git", ref: "master" } }, null), "git source (built from git master)");
    assert.equal(describeChannel("9.9.9", devStamp, null), "source build (not from npm)");
    assert.equal(describeChannel("9.9.9", { commit: "deadbeef", channel: "pr-7738" }, null), 'channel "pr-7738" (unrecognized)');
});

test("package name unchanged (sanity)", () => {
    assert.equal(PACKAGE_NAME, "billion-context");
});

test("health and overview endpoints expose the commit", { timeout: 90_000, skip: !fs.existsSync(distEntry) && "dist not built yet (npm run build)" }, async (t) => {
    // Boot a real proxy on a pre-probed free port (repo pattern: isolated XDG,
    // parse the origin from the state-dir log, kill in after()). --port 0 is
    // rejected by loadOptions, so we reserve a port ourselves first.
    const port = await new Promise<number>((resolvePort) => {
        const probe = net.createServer();
        probe.listen(0, "127.0.0.1", () => {
            const p = (probe.address() as net.AddressInfo).port;
            probe.close(() => resolvePort(p));
        });
    });
    const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "bili-buildinfo-"));
    const child = spawn(
        process.execPath,
        [path.join(root, "dist", "index.js"), "start", "--port", String(port)],
        {
            env: {
                ...process.env,
                XDG_STATE_HOME: sandbox,
                XDG_CACHE_HOME: sandbox,
                XDG_DATA_HOME: sandbox,
                XDG_CONFIG_HOME: sandbox,
            },
            stdio: ["ignore", "pipe", "pipe"],
        },
    );
    t.after(() => {
        child.kill("SIGKILL");
        fs.rmSync(sandbox, { recursive: true, force: true });
    });
    const origin = `http://127.0.0.1:${port}`;
    const deadline = Date.now() + 30_000;
    let health: { ok?: boolean; version?: string; commit?: string } | undefined;
    while (Date.now() < deadline) {
        try {
            health = (await (await fetch(`${origin}/__bili/health`)).json()) as typeof health;
            if (health?.ok) break;
        } catch {
            /* not up yet */
        }
        await new Promise((r) => setTimeout(r, 250));
    }
    assert.ok(health?.ok, "proxy never became healthy");
    assert.match(String(health.version), /^\d+\.\d+\.\d+$/);
    assert.match(String(health.commit), /^([0-9a-f]{7,12})(-dirty)?$|^unknown$/);
    const overview = (await (await fetch(`${origin}/__bili/overview`)).json()) as { commit?: string };
    assert.match(String(overview.commit), /^([0-9a-f]{7,12})(-dirty)?$|^unknown$/);
});
