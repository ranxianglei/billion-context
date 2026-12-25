import test from "node:test";
import assert from "node:assert/strict";
import { parseArgs } from "../src/cli.ts";
import { applyPosturePins } from "../src/launcher.ts";

// #346: the gost-style `-F <url>` (forward) flag sets bili's upstream proxy.
// bili flags must precede the client name; everything after the client name is
// forwarded to the client.

test("parseArgs: -F before the client sets BILI_UPSTREAM_PROXY (#346)", () => {
    const r = parseArgs(["-F", "http://127.0.0.1:7897", "codex"]);
    assert.equal(r.client, "codex");
    assert.equal(r.overrides.BILI_UPSTREAM_PROXY, "http://127.0.0.1:7897");
    assert.deepEqual(r.clientArgs, []);
});

test("parseArgs: -F after the client is forwarded to the client, not bili (#346)", () => {
    const r = parseArgs(["codex", "-F", "http://127.0.0.1:7897"]);
    assert.equal(r.client, "codex");
    assert.equal(r.overrides.BILI_UPSTREAM_PROXY, undefined);
    assert.deepEqual(r.clientArgs, ["-F", "http://127.0.0.1:7897"]);
});

test("parseArgs: -F works for the start command too (#346)", () => {
    const r = parseArgs(["-F", "http://127.0.0.1:7897", "start"]);
    assert.equal(r.command, "start");
    assert.equal(r.overrides.BILI_UPSTREAM_PROXY, "http://127.0.0.1:7897");
});

test("parseArgs: restart takes --port on either side of the verb", () => {
    assert.equal(parseArgs(["restart"]).command, "restart");
    assert.equal(parseArgs(["restart"]).overrides.ACP_PORT, undefined);
    for (const argv of [["restart", "--port", "9000"], ["--port=9000", "restart"]]) {
        const r = parseArgs(argv);
        assert.equal(r.command, "restart");
        assert.equal(r.overrides.ACP_PORT, "9000");
    }
});

test("parseArgs: -F composes with other bili flags before the client (#346)", () => {
    const r = parseArgs(["--port", "9000", "-F", "http://127.0.0.1:7897", "pi"]);
    assert.equal(r.client, "pi");
    assert.equal(r.overrides.ACP_PORT, "9000");
    assert.equal(r.overrides.BILI_UPSTREAM_PROXY, "http://127.0.0.1:7897");
    assert.deepEqual(r.clientArgs, []);
});

test("parseArgs: acp-cache diff takes dump-dir and its flags (#1266)", () => {
    const r = parseArgs(["acp-cache", "diff", "/some/dir", "--json", "--log", "/x/log", "--session", "abc"]);
    assert.equal(r.command, "acp-cache");
    assert.equal(r.acpCacheDir, "/some/dir");
    assert.equal(r.jsonOutput, true);
    assert.equal(r.acpCacheLog, "/x/log");
    assert.equal(r.acpCacheSession, "abc");
});

test("parseArgs: acp-cache diff --no-log (#1266)", () => {
    const r = parseArgs(["acp-cache", "diff", "/some/dir", "--no-log"]);
    assert.equal(r.command, "acp-cache");
    assert.equal(r.acpCacheDir, "/some/dir");
    assert.equal(r.acpCacheNoLog, true);
});

// #1235: `bili doctor` is a first-class command; --json selects the
// machine-readable report.
test("parseArgs: doctor is a command and --json sets doctorJson (#1235)", () => {
    const r = parseArgs(["doctor"]);
    assert.equal(r.command, "doctor");
    assert.equal(r.doctorJson, false);
    assert.equal(r.doctorFix, false, "#3496: --fix off by default — plain doctor stays read-only");
    const j = parseArgs(["--json", "doctor"]);
    assert.equal(j.command, "doctor");
    assert.equal(j.doctorJson, true);
    const f = parseArgs(["doctor", "--fix"]);
    assert.equal(f.command, "doctor");
    assert.equal(f.doctorFix, true);
});

// #5428: -i/--inline and -s/--server posture flags precede the client name.
// `-i pi` IS `bili pi-inline` (same lane remap); `-s pi` pins the proxy
// posture on the child so an inherited inline env can't flip it.
test("parseArgs: -i/--inline remaps pi/opencode/dsh onto their inline lanes (#5428)", () => {
    assert.equal(parseArgs(["-i", "pi"]).client, "pi-inline");
    assert.equal(parseArgs(["--inline", "pi"]).client, "pi-inline");
    assert.equal(parseArgs(["-i", "opencode"]).client, "opencode-inline");
    assert.equal(parseArgs(["-i", "dsh"]).client, "dsh-inline");
    assert.equal(parseArgs(["-i", "dsh-inline"]).client, "dsh-inline", "-i on the inline lane is a no-op");
    assert.equal(parseArgs(["-i", "pi-inline"]).client, "pi-inline", "-i on the inline lane is a no-op");
    // client args after the client token stay verbatim
    const r = parseArgs(["-i", "pi", "--foo", "bar"]);
    assert.equal(r.client, "pi-inline");
    assert.deepEqual(r.clientArgs, ["--foo", "bar"]);
});

test("parseArgs: -s/--server pins BILI_PI_INLINE=0 / BILI_OPENCODE_INLINE=0 / BILI_DSH_INLINE=0 on the child (#5428)", () => {
    const pi = parseArgs(["-s", "pi"]);
    assert.equal(pi.client, "pi");
    assert.equal(pi.overrides.BILI_PI_INLINE, "0");
    const oc = parseArgs(["--server", "opencode"]);
    assert.equal(oc.client, "opencode");
    assert.equal(oc.overrides.BILI_OPENCODE_INLINE, "0");
    const dsh = parseArgs(["-s", "dsh"]);
    assert.equal(dsh.client, "dsh");
    assert.equal(dsh.overrides.BILI_DSH_INLINE, "0");
});

test("parseArgs: -i/-s misuse exits 2 with a pointed message (#5428)", () => {
    const cases: Array<[string[], RegExp]> = [
        [["-i", "codex"], /only apply to the pi, opencode and dsh lanes/],
        [["-s", "codex"], /only apply to the pi, opencode and dsh lanes/],
        [["-s", "pi-inline"], /pi-inline IS the inline lane/],
        [["-i", "-s", "pi"], /mutually exclusive/],
        [["-s", "-i", "pi"], /mutually exclusive/],
        [["-i", "start"], /needs a client lane/],
    ];
    for (const [argv, re] of cases) {
        const origExit = process.exit;
        const origError = console.error;
        let code: string | number | undefined;
        let printed = "";
        // biome-ignore lint/suspicious/noExplicitAny: test stub
        (process as any).exit = ((c: number) => { code = c; throw new Error(`exit ${c}`); }) as any;
        console.error = ((...args: unknown[]) => { printed += args.join(" ") + "\n"; }) as typeof console.error;
        try {
            parseArgs(argv);
            assert.fail(`expected ${argv.join(" ")} to exit 2`);
        } catch (err) {
            assert.match(String(err), /exit 2/);
            assert.equal(code, 2);
            assert.match(printed, re);
        } finally {
            // biome-ignore lint/suspicious/noExplicitAny: test stub
            (process as any).exit = origExit;
            console.error = origError;
        }
    }
});

// #6804: `bili update [version]` (exact install), `bili pin [duration]`,
// `bili unpin`, and the pin-only --clear flag.
test("parseArgs: update takes an exact version; pin/unpin take a duration (#6804)", () => {
    const upd = parseArgs(["update"]);
    assert.equal(upd.command, "update");
    assert.equal(upd.updateVersion, undefined, "bare update = the check + auto-install path");
    const upv = parseArgs(["update", "0.1.215-pr.202.1"]);
    assert.equal(upv.command, "update");
    assert.equal(upv.updateVersion, "0.1.215-pr.202.1");
    const pin = parseArgs(["pin", "1h"]);
    assert.equal(pin.command, "pin");
    assert.equal(pin.pinDuration, "1h");
    const pinStatus = parseArgs(["pin"]);
    assert.equal(pinStatus.command, "pin");
    assert.equal(pinStatus.pinDuration, undefined, "no arg = show pin status");
    const unpin = parseArgs(["unpin"]);
    assert.equal(unpin.command, "unpin");
    assert.equal(unpin.pinClear, false);
    const pinClear = parseArgs(["pin", "--clear"]);
    assert.equal(pinClear.command, "pin");
    assert.equal(pinClear.pinClear, true);
});

test("parseArgs: install takes <ref> [duration]; install status = show state (#7806)", () => {
    const bare = parseArgs(["install"]);
    assert.equal(bare.command, "install");
    assert.equal(bare.installRef, undefined, "no ref = usage error at the handler");
    const pr = parseArgs(["install", "7738"]);
    assert.equal(pr.command, "install");
    assert.equal(pr.installRef, "7738");
    assert.equal(pr.installDuration, undefined);
    const prDur = parseArgs(["install", "master", "7d"]);
    assert.equal(prDur.installRef, "master");
    assert.equal(prDur.installDuration, "7d");
    const st = parseArgs(["install", "status"]);
    assert.equal(st.command, "install");
    assert.equal(st.installStatusCmd, true);
    assert.equal(st.installRef, undefined);
});

test("parseArgs: --force attaches to update and install (#7806)", () => {
    // Leading flag position.
    const u1 = parseArgs(["--force", "update", "0.1.216"]);
    assert.equal(u1.command, "update");
    assert.equal(u1.updateVersion, "0.1.216");
    assert.equal(u1.updateForce, true);
    // Trailing flag position.
    const u2 = parseArgs(["update", "0.1.216", "--force"]);
    assert.equal(u2.updateVersion, "0.1.216");
    assert.equal(u2.updateForce, true);
    // update --force without a version = bare forced update.
    const u3 = parseArgs(["update", "--force"]);
    assert.equal(u3.updateVersion, undefined);
    assert.equal(u3.updateForce, true);
    // install: both positions.
    const i1 = parseArgs(["install", "--force", "7738"]);
    assert.equal(i1.installRef, "7738");
    assert.equal(i1.installForce, true);
    const i2 = parseArgs(["install", "master", "7d", "--force"]);
    assert.equal(i2.installRef, "master");
    assert.equal(i2.installDuration, "7d");
    assert.equal(i2.installForce, true);
    // pack install: --force must reach packForce — a duplicate
    // `case "--force"` made this dead code (first match wins) and silently
    // disabled the flag (#6805 review).
    const pk1 = parseArgs(["pack", "install", "spec", "--force"]);
    assert.equal(pk1.packAction, "install");
    assert.equal(pk1.packSpec, "spec");
    assert.equal(pk1.packForce, true);
    const pk2 = parseArgs(["--force", "pack", "install", "spec"]);
    assert.equal(pk2.packForce, true);
    // --force does not leak across commands.
    const p = parseArgs(["pin", "1d"]);
    assert.equal(p.pinDuration, "1d");
    assert.equal(p.updateForce, false);
    assert.equal(p.installForce, false);
    assert.equal(p.packForce, false);
});

test("parseArgs: --clear outside pin/unpin exits 2 (#6804)", () => {
    const origExit = process.exit;
    const origError = console.error;
    let code: string | number | undefined;
    let printed = "";
    // biome-ignore lint/suspicious/noExplicitAny: test stub
    (process as any).exit = ((c: number) => { code = c; throw new Error(`exit ${c}`); }) as any;
    console.error = ((...args: unknown[]) => { printed += args.join(" ") + "\n"; }) as typeof console.error;
    try {
        parseArgs(["start", "--clear"]);
        assert.fail("expected start --clear to exit 2");
    } catch (err) {
        assert.match(String(err), /exit 2/);
        assert.equal(code, 2);
        assert.match(printed, /--clear only applies to `bili pin`/);
    } finally {
        // biome-ignore lint/suspicious/noExplicitAny: test stub
        (process as any).exit = origExit;
        console.error = origError;
    }
});

test("parseArgs+applyPosturePins: -s pins reach the launcher env the child inherits (#5491)", () => {
    const origPi = process.env.BILI_PI_INLINE;
    const origOc = process.env.BILI_OPENCODE_INLINE;
    try {
        delete process.env.BILI_PI_INLINE;
        delete process.env.BILI_OPENCODE_INLINE;
        applyPosturePins(parseArgs(["-s", "pi"]).overrides);
        assert.equal(process.env.BILI_PI_INLINE, "0");
        assert.equal(process.env.BILI_OPENCODE_INLINE, undefined, "only the pinned lane's key is set");
        delete process.env.BILI_PI_INLINE;
        applyPosturePins(parseArgs(["pi"]).overrides);
        assert.equal(process.env.BILI_PI_INLINE, undefined, "no -s → no pin → env untouched");
    } finally {
        if (origPi === undefined) delete process.env.BILI_PI_INLINE; else process.env.BILI_PI_INLINE = origPi;
        if (origOc === undefined) delete process.env.BILI_OPENCODE_INLINE; else process.env.BILI_OPENCODE_INLINE = origOc;
    }
});

test("parseArgs: informational flags take precedence over subcommand dispatch (#5606)", () => {
    const commands = [
        ["start"], ["update"], ["doctor"], ["export"], ["plugin-register", "example"],
        ["mcp"], ["plugin", "list"], ["plugin", "remove", "codex"], ["test", "codex"],
        ["acp-cache", "diff", "/some/dir"], ["sessions", "ls"], ["sessions", "rm", "example"],
        ["storage", "gc"],
    ];
    for (const [flag, expected] of [["--help", "help"], ["-h", "help"], ["--version", "version"], ["-V", "version"]] as const) {
        for (const args of commands) {
            for (const argv of [[flag, ...args], [...args, flag]]) {
                assert.equal(parseArgs(argv).command, expected, argv.join(" "));
            }
        }
    }
});

test("parseArgs: informational flags bypass incomplete subcommand validation (#5606)", () => {
    for (const args of [["plugin"], ["plugin", "remove"], ["test"], ["acp-cache"], ["acp-cache", "diff"], ["sessions"], ["sessions", "rm"], ["storage"]]) {
        for (const [flag, expected] of [["--help", "help"], ["--version", "version"]] as const) {
            assert.equal(parseArgs([...args, flag]).command, expected, [...args, flag].join(" "));
        }
    }
});

test("parseArgs: launcher flags stay with the client, bili flags stay before it (#5606)", () => {
    for (const flag of ["--help", "-h", "--version", "-V"]) {
        const forwarded = parseArgs(["codex", flag]);
        assert.equal(forwarded.command, "launch");
        assert.deepEqual(forwarded.clientArgs, [flag]);
        assert.equal(parseArgs([flag, "codex"]).command, flag === "--help" || flag === "-h" ? "help" : "version");
    }
    assert.equal(parseArgs(["export", "--output", "--help"]).command, "export");
    assert.equal(parseArgs(["export", "--output", "--help"]).exportOutput, "--help");
});
