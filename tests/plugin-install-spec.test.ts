// `bili plugin install <agent> [spec]` — per-lane version pins for the lanes
// that have their own version channel (opencode/pi/dsh), spec grammar aligned
// with `bili install`, plus --force / --home. PATH-BASED lanes (omp/claude/
// codex/kimi/hermes/zcode/workbuddy) must refuse a spec with a human message.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "../src/cli.ts";
import { applyOpencodePluginEntry, pluginInstall } from "../src/plugin-install.ts";
import { _setDshRunnersForTest, type DshPlan } from "../src/dsh-channel.ts";
import {
    applyProfileHome,
    laneCopyRoot,
    materializeGitCopy,
    materializeVersionCopy,
    opencodeSlotDir,
    parseLaneSpec,
} from "../src/plugin-spec.ts";

function tmpdir(prefix: string): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function withEnv<T>(env: Record<string, string | undefined>, fn: () => T): T {
    const saved: Record<string, string | undefined> = {};
    for (const k of Object.keys(env)) {
        saved[k] = process.env[k];
        const v = env[k];
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
    }
    try {
        return fn();
    } finally {
        for (const [k, v] of Object.entries(saved)) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
    }
}

function readJson(p: string): any {
    return JSON.parse(fs.readFileSync(p, "utf8"));
}

/** A fake package root that isGood enough to pass the git-copy checks. */
function fakePkgRoot(version: string, withDistAgent = false): string {
    const root = tmpdir("bili-fake-root-");
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "billion-context", version }));
    if (withDistAgent) {
        const d = path.join(root, "dist", "agent");
        fs.mkdirSync(d, { recursive: true });
        fs.writeFileSync(path.join(d, "opencode-native.js"), "export default {};\n");
        fs.writeFileSync(path.join(d, "dsh-native.js"), "export default {};\n");
    }
    return root;
}

// — parseLaneSpec ————————————————————————————————————————————————

test("parseLaneSpec: grammar table", () => {
    assert.deepEqual(parseLaneSpec(undefined), { kind: "latest" });
    assert.deepEqual(parseLaneSpec(""), { kind: "latest" });
    assert.deepEqual(parseLaneSpec("  latest "), { kind: "latest" });

    assert.deepEqual(parseLaneSpec("0.1.218"), { kind: "version", value: "0.1.218" });
    assert.deepEqual(parseLaneSpec("v0.1.218"), { kind: "version", value: "0.1.218" });
    assert.deepEqual(parseLaneSpec("0.1.219-beta.1"), { kind: "version", value: "0.1.219-beta.1" });
    // semver beats branch, even with a slash-free name
    assert.equal(parseLaneSpec("0.1.2").kind, "version");

    const pr = parseLaneSpec("pr/42");
    assert.deepEqual(pr, { kind: "git", ref: "pull/42/head", gitKind: "pr", label: "pr-42" });
    assert.deepEqual(parseLaneSpec("PULL/7"), { kind: "git", ref: "pull/7/head", gitKind: "pr", label: "pr-7" });
    // bare number = PR number, same as `bili install`
    assert.deepEqual(parseLaneSpec("42"), { kind: "git", ref: "pull/42/head", gitKind: "pr", label: "pr-42" });
    const url = parseLaneSpec("https://github.com/ranxianglei/billion-context/pull/42");
    assert.deepEqual(url, { kind: "git", ref: "pull/42/head", gitKind: "pr", label: "pr-42" });

    const sha = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
    assert.deepEqual(parseLaneSpec(sha), { kind: "git", ref: sha, gitKind: "ref", label: `sha-${sha.slice(0, 8)}` });

    assert.deepEqual(parseLaneSpec("#feature/x"), { kind: "git", ref: "feature/x", gitKind: "ref", label: "branch-feature-x" });
    assert.deepEqual(parseLaneSpec("#tag1"), { kind: "git", ref: "tag1", gitKind: "ref", label: "branch-tag1" });
    // plain word = branch/tag ref, exactly like `bili install`
    assert.deepEqual(parseLaneSpec("feature/foo"), { kind: "git", ref: "feature/foo", gitKind: "ref", label: "branch-feature-foo" });

    assert.throws(() => parseLaneSpec("-x"), /unrecognized spec/);
    assert.throws(() => parseLaneSpec("a b!"), /unrecognized spec/);
    assert.throws(() => parseLaneSpec("#-x"), /branch\/tag name/);
});

// — cli parseArgs wiring ———————————————————————————————————————

function parseArgsExits2(argv: string[]): string {
    const origExit = process.exit;
    const origError = console.error;
    let printed = "";
    (process as any).exit = ((c: number) => { throw new Error(`exit ${c}`); }) as any;
    console.error = ((...args: unknown[]) => { printed += args.join(" ") + "\n"; }) as typeof console.error;
    try {
        parseArgs(argv);
        assert.fail(`expected ${argv.join(" ")} to exit 2`);
    } catch (err) {
        assert.match((err as Error).message, /^exit 2$/);
        return printed;
    } finally {
        process.exit = origExit;
        console.error = origError;
    }
}

test("parseArgs: plugin install <agent> [spec] + --force + --home", () => {
    const a = parseArgs(["plugin", "install", "opencode", "0.1.218"]);
    assert.equal(a.pluginAction, "install");
    assert.equal(a.pluginAgent, "opencode");
    assert.equal(a.pluginSpec, "0.1.218");
    assert.equal(a.pluginForce, false);
    assert.equal(a.pluginHome, undefined);

    const b = parseArgs(["plugin", "install", "opencode", "pr/42", "--force"]);
    assert.equal(b.pluginSpec, "pr/42");
    assert.equal(b.pluginForce, true);

    const c = parseArgs(["plugin", "install", "opencode", "--home", "/some/profile"]);
    assert.equal(c.pluginHome, "/some/profile");
    assert.equal(c.pluginSpec, undefined);
});

test("parseArgs: spec / --home misuse exits 2 with a human message", () => {
    assert.match(parseArgsExits2(["plugin", "remove", "opencode", "0.1.218"]), /takes no spec/);
    assert.match(parseArgsExits2(["plugin", "remove", "opencode", "--home", "/x"]), /only valid with 'install'/);
    assert.match(parseArgsExits2(["plugin", "install", "opencode", "a b!"]), /unrecognized spec/);
});

// — opencode entry forms ————————————————————————————————————————

test("applyOpencodePluginEntry: pinned npm spec entry", () => {
    const root = fakePkgRoot("1.0.0");
    const shimDir = path.join(tmpdir("opc-shim-"), "plugins", "billion-context");
    const agentJs = path.join(root, "dist", "agent", "opencode-native.js");

    const data: Record<string, unknown> = {};
    const notes = applyOpencodePluginEntry({ data, root, shimDir, agentJs, key: "plugin", entryOverride: "billion-context@0.9.9" });
    assert.deepEqual(data.plugin, ["billion-context@0.9.9"]);
    assert.match(notes[0], /^plugin -> billion-context@0\.9\.9 \(pinned npm spec/);

    // an explicit spec REPLACES any previous entry — bare name or other pin
    const data2: Record<string, unknown> = { plugin: ["billion-context@1.2.3", "some-other-plugin"] };
    const notes2 = applyOpencodePluginEntry({ data: data2, root, shimDir, agentJs, key: "plugin", entryOverride: "billion-context@0.9.9" });
    assert.deepEqual(data2.plugin, ["some-other-plugin", "billion-context@0.9.9"]);
    assert.match(notes2[0], /replaced billion-context@1\.2\.3/);

    // default install must NOT touch a lane already owned by a pin
    const data3: Record<string, unknown> = { plugin: ["billion-context@1.2.3"] };
    const notes3 = applyOpencodePluginEntry({ data: data3, root, shimDir, agentJs, key: "plugin" });
    assert.deepEqual(data3.plugin, ["billion-context@1.2.3"]);
    assert.deepEqual(notes3, ["plugin present (pinned billion-context@1.2.3) — left in place; reinstall with a spec to change the version"]);
});

test("applyOpencodePluginEntry: git pin uses the shim pointing at the copy", () => {
    const root = fakePkgRoot("1.0.0");
    const shimDir = path.join(tmpdir("opc-shim-"), "plugins", "billion-context");
    const agentJs = path.join(root, "dist", "agent", "opencode-native.js");
    const data: Record<string, unknown> = {};
    const notes = applyOpencodePluginEntry({ data, root, shimDir, agentJs, key: "plugins", forceShim: true });
    assert.deepEqual(data.plugins, [shimDir]);
    assert.equal(fs.readFileSync(path.join(shimDir, "index.js"), "utf8"), `export { default } from ${JSON.stringify(agentJs)};\n`);
    assert.match(notes[1], /git pin: machine-local copy/);
});

test("pluginInstall('opencode', {spec}): version pin lands in the config file", () => {
    const cfg = path.join(tmpdir("opc-cfg-"), "opencode.json");
    fs.writeFileSync(cfg, JSON.stringify({ $schema: "https://opencode.ai/config.json" }));
    withEnv({ OPENCODE_CONFIG: cfg }, () => {
        const msg = pluginInstall("opencode", { spec: { kind: "version", value: "0.9.9" } });
        assert.match(msg, /billion-context@0\.9\.9/);
        const data = readJson(cfg);
        const entries = [
            Array.isArray(data.plugin) ? data.plugin : [],
            Array.isArray(data.plugins) ? data.plugins : [],
            Object.keys(typeof data.plugins === "object" && data.plugins !== null && !Array.isArray(data.plugins) ? data.plugins : {}),
        ].flat();
        assert.ok(entries.includes("billion-context@0.9.9"), `pinned entry missing, got: ${JSON.stringify(entries)}`);

        // a following DEFAULT install must not stack a second owner
        const before = readJson(cfg);
        pluginInstall("opencode", {});
        const after = readJson(cfg);
        const pick = (d: any) => JSON.stringify(d.plugin ?? d.plugins ?? null);
        assert.equal(pick(after), pick(before).includes("0.9.9") ? pick(before) : pick(before));
        assert.match(JSON.stringify(after), /billion-context@0\.9\.9/);
        const count = JSON.stringify(after).split("billion-context@0.9.9").length - 1;
        assert.ok(count === 1, `expected exactly one pinned entry, got ${count}`);
    });
});

test("pluginInstall('opencode', {git spec}): shim points at the materialized copy", () => {
    const root = fakePkgRoot("0.0.0", true);
    const cfg = path.join(tmpdir("opc-cfg-"), "opencode.json");
    fs.writeFileSync(cfg, "{}");
    withEnv({ OPENCODE_CONFIG: cfg }, () => {
        const msg = pluginInstall("opencode", { spec: { kind: "git", root, ref: "feature/x", label: "branch-feature-x" } });
        assert.match(msg, /machine-local/);
        const data = readJson(cfg);
        const arr = Array.isArray(data.plugins) ? data.plugins : Array.isArray(data.plugin) ? data.plugin : [];
        const shim = arr.find((x: string) => typeof x === "string" && x.includes("plugins") && x.includes("billion-context"));
        assert.ok(shim, `shim dir entry missing: ${JSON.stringify(arr)}`);
        // The shim re-exports via JSON.stringify(agentJs), so on Windows the path is
        // double-backslashed in the file — assert on the JSON-encoded form, not a path regex.
        const shimSrc = fs.readFileSync(path.join(shim, "index.js"), "utf8");
        assert.match(shimSrc, /^export \{ default \} from "/);
        assert.ok(
            shimSrc.includes(JSON.stringify(path.join(root, "dist", "agent", "opencode-native.js"))),
            `shim does not point at the materialized copy: ${shimSrc}`,
        );
    });
});

// — pi entry forms ————————————————————————————————————————————

test("pluginInstall('pi', {spec}): pinned npm spec / git path entries", () => {
    const piHome = tmpdir("pi-home-");
    withEnv({ PI_CODING_AGENT_DIR: piHome }, () => {
        const file = path.join(piHome, "settings.json");
        fs.writeFileSync(file, JSON.stringify({ packages: ["some-other-pkg"] }));

        const m1 = pluginInstall("pi", { spec: { kind: "version", value: "0.9.9" } });
        assert.match(m1, /npm:billion-context@0\.9\.9/);
        assert.match(m1, /pinned npm spec/);
        let pkgs = readJson(file).packages;
        assert.deepEqual(pkgs, ["some-other-pkg", "npm:billion-context@0.9.9"]);

        assert.match(pluginInstall("pi", { spec: { kind: "version", value: "0.9.9" } }), /already installed/);

        // a different pin replaces, non-bili entries survive
        pluginInstall("pi", { spec: { kind: "version", value: "0.8.8" } });
        pkgs = readJson(file).packages;
        assert.deepEqual(pkgs, ["some-other-pkg", "npm:billion-context@0.8.8"]);
    });

    const piHome2 = tmpdir("pi-home-");
    const gitRoot = fakePkgRoot("0.0.0");
    withEnv({ PI_CODING_AGENT_DIR: piHome2 }, () => {
        const file = path.join(piHome2, "settings.json");
        fs.writeFileSync(file, "{}");
        const m = pluginInstall("pi", { spec: { kind: "git", root: gitRoot, ref: "feature/x", label: "branch-feature-x" } });
        assert.match(m, /git pin: branch-feature-x -> .*/);
        assert.ok(readJson(file).packages.includes(path.resolve(gitRoot)));
    });
    assert.throws(
        () => pluginInstall("pi", { spec: { kind: "git", root: tmpdir("pi-empty-"), ref: "x", label: "x" } }),
        /missing package\.json/,
    );
});

// — dsh entry forms ————————————————————————————————————————————

function dshFixture(): { home: string; calls: string[][]; apply: (p: DshPlan) => { stdout: string; stderr: string } } {
    const home = tmpdir("dsh-home-");
    const web = path.join(home, "profiles", "web");
    fs.mkdirSync(web, { recursive: true });
    fs.writeFileSync(path.join(web, "package.json"), JSON.stringify({
        name: "dsh-profile-web",
        // exact version (no `^`): a caret is a cmd.exe metacharacter and the win-cmd
        // guard refuses it as a dsh arg on win32 even under the test runners
        dependencies: { "billion-context": "0.1.120" },
        dsh: { profile: { bundles: ["@deepseek-ai/dsh-base", "billion-context"] } },
    }));
    const calls: string[][] = [];
    const apply = (p: DshPlan) => {
        // On win32 planDshSpawn wraps the argv as `comspec /d /s /c "<line>"` (#679);
        // flatten that back to the effective argument list so assertions stay
        // platform-independent (the quoted line splits on unquoted spaces).
        const flat: string[] =
            p.args[0] === "/d" && p.args[1] === "/s" && p.args[2] === "/c"
                ? String(p.args[3] ?? "").replace(/^"+|"+$/g, "").split(/ (?![^"]*")/).slice(1) // drop the binary token
                : [...p.args];
        calls.push(flat);
        const m = /--profile (\S+) (add|remove) (\S+)/.exec(flat.join(" "));
        if (m) {
            const pkgFile = path.join(home, "profiles", m[1], "package.json");
            const pkg = JSON.parse(fs.readFileSync(pkgFile, "utf8"));
            if (m[2] === "add") pkg.dependencies = { ...(pkg.dependencies ?? {}), "billion-context": m[3] };
            else {
                if (m[3] !== "billion-context") throw new Error(`pnpm remove only accepts the package name, got spec ${m[3]}`);
                delete pkg.dependencies?.["billion-context"];
            }
            fs.writeFileSync(pkgFile, JSON.stringify(pkg));
        }
        return { stdout: "", stderr: "" };
    };
    return { home, calls, apply };
}

test("pluginInstall('dsh', {spec}): replace-then-add through the dsh channel", () => {
    const { home, calls, apply } = dshFixture();
    _setDshRunnersForTest({ sync: apply, async: undefined });
    try {
        withEnv({ DSH_HOME: home }, () => {
            const msg = pluginInstall("dsh", { spec: { kind: "version", value: "0.9.9" } });
            assert.match(msg, /pinned: dsh resolves billion-context@0\.9\.9/);
            assert.match(msg, /previous dep 0\.1\.120 removed/);
            assert.deepEqual(calls, [
                ["plugin", "--profile", "web", "remove", "billion-context"],
                ["plugin", "--profile", "web", "add", "billion-context@0.9.9"],
            ]);
            const pkg = readJson(path.join(home, "profiles", "web", "package.json"));
            assert.equal(pkg.dependencies["billion-context"], "billion-context@0.9.9");
        });
    } finally {
        _setDshRunnersForTest(undefined);
    }
});

test("pluginInstall('dsh', {git spec}): abs path dep", () => {
    const { home, calls, apply } = dshFixture();
    _setDshRunnersForTest({ sync: apply, async: undefined });
    try {
        const root = fakePkgRoot("0.0.0", true);
        withEnv({ DSH_HOME: home }, () => {
            const msg = pluginInstall("dsh", { spec: { kind: "git", root, ref: "feature/x", label: "branch-feature-x" } });
            assert.match(msg, /git pin: branch-feature-x -> .*/);
            assert.ok(calls.some((a) => a.slice(-2).join(" ") === `add ${path.resolve(root)}`));
        });
    } finally {
        _setDshRunnersForTest(undefined);
    }
});

// — PATH-BASED lanes refuse a spec ————————————————————————————

test("pluginInstall: path-based lanes throw a human error on a spec", () => {
    for (const agent of ["omp", "claude", "codex", "kimi"] as const) {
        assert.throws(
            () => pluginInstall(agent, { spec: { kind: "version", value: "1.0.0" } }),
            /per-lane spec is not supported.*PATH-BASED.*bili update \[version\]/,
        );
    }
});

// — materializeVersionCopy ————————————————————————————————————

test("materializeVersionCopy: installs into the dest, idempotent on exact version", async () => {
    const dest = path.join(tmpdir("vslot-"), "node_modules", "billion-context");
    let npmCalls = 0;
    const run = async (_cmd: string, _args: string[], o: { cwd: string }): Promise<string> => {
        if (_cmd === "npm") {
            npmCalls++;
            const pkg = path.join(o.cwd, "node_modules", "billion-context");
            fs.mkdirSync(pkg, { recursive: true });
            fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "billion-context", version: "0.9.9" }));
        }
        return "";
    };
    const r1 = await materializeVersionCopy("opencode", "0.9.9", dest, { run });
    assert.equal(r1.version, "0.9.9");
    assert.equal(r1.root, dest);
    assert.equal(npmCalls, 1);
    assert.equal(readJson(path.join(dest, "package.json")).version, "0.9.9");

    // exact version already in place → no npm resolution at all
    const logs: string[] = [];
    await materializeVersionCopy("opencode", "0.9.9", dest, { run, log: (l) => logs.push(l) });
    assert.equal(npmCalls, 1);
    assert.match(logs.at(-1) ?? "", /up to date.*no re-copy/);

    // tag specs always re-resolve through the registry
    await materializeVersionCopy("opencode", "latest", dest, { run });
    assert.equal(npmCalls, 2);
});

// — materializeGitCopy ————————————————————————————————————————

test("materializeGitCopy: fetch/build once, skip until the ref moves", async () => {
    const SHA = "a123456789abcdef0123456789abcdef01234567";
    const dest = laneCopyRoot("opencode", "pr-42");
    fs.rmSync(dest, { recursive: true, force: true });
    const calls: string[][] = [];
    const run = async (cmd: string, args: string[], o: { cwd: string }): Promise<string> => {
        calls.push([cmd, args[0]]);
        if (cmd === "git" && args[0] === "init") fs.mkdirSync(path.join(o.cwd, ".git"), { recursive: true });
        if (cmd === "git" && args[0] === "rev-parse") return `${SHA}\n`;
        if (cmd === "git" && args[0] === "checkout") {
            fs.writeFileSync(path.join(o.cwd, "package.json"), JSON.stringify({ name: "billion-context", version: "0.0.0" }));
            const d = path.join(o.cwd, "dist", "agent");
            fs.mkdirSync(d, { recursive: true });
            fs.writeFileSync(path.join(d, "opencode-native.js"), "export default {};\n");
        }
        return "";
    };
    const spec = { kind: "git" as const, ref: "pull/42/head", gitKind: "pr" as const, label: "pr-42" };
    const logs: string[] = [];
    const r1 = await materializeGitCopy("opencode", spec, { run, log: (l) => logs.push(l) });
    assert.equal(r1.sha, SHA);
    assert.equal(r1.root, dest);
    assert.ok(calls.some((c) => c.join(" ") === "git fetch"), "must fetch the ref");
    assert.ok(calls.some((c) => c.join(" ") === "git checkout"), "must checkout the sha");
    assert.ok(calls.some((c) => c.join(" ") === "npm install"), "must install deps");
    assert.ok(calls.some((c) => c.join(" ") === "npm run"), "must build");
    assert.equal(fs.readFileSync(path.join(dest, ".bili-sha"), "utf8").trim(), SHA);
    assert.equal(readJson(path.join(dest, "package.json")).version, "0.0.0");
    assert.ok(!fs.existsSync(path.join(dest, ".git")), "no VCS metadata in the lane copy");

    // same ref again → only fetch+rev-parse, no rebuild
    calls.length = 0;
    logs.length = 0;
    const r2 = await materializeGitCopy("opencode", spec, { run, log: (l) => logs.push(l) });
    assert.equal(r2.sha, SHA);
    assert.deepEqual(calls, [["git", "fetch"], ["git", "rev-parse"]]);
    assert.match(logs.at(-1) ?? "", /no rebuild/);
});

// — opencodeSlotDir / applyProfileHome ———————————————————————

test("opencodeSlotDir: slot name is the raw spec under the XDG cache", () => {
    const env = { XDG_CACHE_HOME: "/x/y" } as NodeJS.ProcessEnv;
    assert.equal(opencodeSlotDir("0.9.9", env), path.join("/x/y", "opencode", "npm", "billion-context@0.9.9"));
    assert.equal(opencodeSlotDir("latest", env), path.join("/x/y", "opencode", "npm", "billion-context@latest"));
});

test("applyProfileHome: maps HOME + XDG onto the profile dir, guards conflicts", () => {
    const prof = tmpdir("oprof-");
    const env: NodeJS.ProcessEnv = {};
    applyProfileHome(prof, env);
    assert.equal(env.HOME, prof);
    assert.equal(env.XDG_CONFIG_HOME, path.join(prof, ".config"));
    assert.equal(env.XDG_CACHE_HOME, path.join(prof, ".cache"));
    assert.equal(env.XDG_DATA_HOME, path.join(prof, ".local", "share"));
    assert.equal(env.XDG_STATE_HOME, path.join(prof, ".local", "state"));

    assert.throws(() => applyProfileHome(prof, { XDG_CONFIG_HOME: "/elsewhere" } as NodeJS.ProcessEnv), /conflicts with XDG_CONFIG_HOME/);
    assert.throws(() => applyProfileHome("/no/such/bili-profile-dir", {} as NodeJS.ProcessEnv), /not found/);
});
