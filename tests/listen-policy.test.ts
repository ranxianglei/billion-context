import { test } from "node:test";
import assert from "node:assert/strict";
import { decideEaddrinuse, formatListenFailureLine, isPortBusyError, postBindCanLadder, UPGRADE_REPLACEMENT_ENV, type EaddrinuseContext } from "../src/listen-policy.ts";

const base: EaddrinuseContext = {
    upgradeReplacement: false,
    twinHolds: false,
    newerHolderHolds: false,
    launchToken: true,
    strictPort: false,
    attempts: 0,
    maxAttempts: 17,
    predecessorTicksLeft: 10,
    predecessorHolds: false,
    lastTriedPort: 18787,
};

test("decideEaddrinuse: upgrade replacement never ladders (#3044)", () => {
    // No predecessor recognized (foreign squatter, same-code peer, or no lane):
    // fail fast on the first hit — the +1 ladder is exactly what stranded the
    // orphan processes of #3044.
    assert.deepEqual(
        decideEaddrinuse({ ...base, upgradeReplacement: true }),
        { kind: "fail-fast", reason: "upgrade-replacement" },
    );
    // A same-lane DIFFERENT-code holder gets the bounded same-port wait
    // (#1723 overlap: the prior instance may still be releasing)...
    assert.deepEqual(
        decideEaddrinuse({ ...base, upgradeReplacement: true, predecessorHolds: true }),
        { kind: "wait-predecessor", port: 18787 },
    );
    // ...but once the budget is spent it still fails fast instead of laddering.
    assert.deepEqual(
        decideEaddrinuse({ ...base, upgradeReplacement: true, predecessorHolds: true, predecessorTicksLeft: 0 }),
        { kind: "fail-fast", reason: "upgrade-replacement" },
    );
    // The replacement contract does not depend on launch token or attempt count.
    assert.deepEqual(
        decideEaddrinuse({ ...base, upgradeReplacement: true, launchToken: false, attempts: 5 }),
        { kind: "fail-fast", reason: "upgrade-replacement" },
    );
});

test("decideEaddrinuse: legacy launcher-child behavior is unchanged", () => {
    // Predecessor overlap still waits out the draining old build on the SAME port.
    assert.deepEqual(
        decideEaddrinuse({ ...base, predecessorHolds: true }),
        { kind: "wait-predecessor", port: 18787 },
    );
    // Plain contention ladders +1...
    assert.deepEqual(decideEaddrinuse(base), { kind: "ladder", nextPort: 18788 });
    // ...and the final attempt asks for an ephemeral port.
    assert.deepEqual(
        decideEaddrinuse({ ...base, attempts: 16 }),
        { kind: "ladder", nextPort: 0 },
    );
    // Exhausted attempts fall through to fail-fast.
    assert.deepEqual(
        decideEaddrinuse({ ...base, attempts: 17 }),
        { kind: "fail-fast", reason: "port-busy" },
    );
});

test("decideEaddrinuse: strict-port and manual launches keep their fail-fast reasons", () => {
    assert.deepEqual(
        decideEaddrinuse({ ...base, strictPort: true }),
        { kind: "fail-fast", reason: "strict-port" },
    );
    // A manual launch (no launch token) was always fail-fast; unchanged.
    assert.deepEqual(
        decideEaddrinuse({ ...base, launchToken: false }),
        { kind: "fail-fast", reason: "port-busy" },
    );
});

test("decideEaddrinuse: env marker name is stable (#3044)", () => {
    assert.equal(UPGRADE_REPLACEMENT_ENV, "BILI_UPGRADE_REPLACEMENT");
});

test("decideEaddrinuse: a proven strictly-newer same-lane holder gets the adopt signal (#4125)", () => {
    // Nothing over there is draining: no wait variant may touch the port...
    assert.deepEqual(
        decideEaddrinuse({ ...base, newerHolderHolds: true }),
        { kind: "fail-fast", reason: "twin-collision" },
    );
    // ...not even a recognized draining predecessor may delay the verdict...
    assert.deepEqual(
        decideEaddrinuse({ ...base, newerHolderHolds: true, predecessorHolds: true }),
        { kind: "fail-fast", reason: "twin-collision" },
    );
    // ...and the upgrade-replacement overlap wait stays out too (the replacement's
    // spawner drives that flow separately — an adoption signal would mislead it).
    assert.deepEqual(
        decideEaddrinuse({ ...base, newerHolderHolds: true, upgradeReplacement: true }),
        { kind: "fail-fast", reason: "twin-collision" },
    );
});

test("postBindCanLadder: a marked upgrade replacement never gains post-bind ladder rights (#3044/#2941)", () => {
    // Launcher child on a contested just-bound port keeps today's move-off
    // right (#2941).
    assert.equal(postBindCanLadder(true, false, false), true);
    // Strict-port and manual launches never laddered; unchanged.
    assert.equal(postBindCanLadder(true, true, false), false);
    assert.equal(postBindCanLadder(false, false, false), false);
    // #3044: the replacement inherits its parent's launch token but must die
    // on a contested port instead of hopping — the orphan shape, via the
    // second hop path.
    assert.equal(postBindCanLadder(true, false, true), false);
});

test("isPortBusyError: Windows cross-family collisions count as busy, real privilege errors do not", () => {
    // Stock contention on every platform.
    assert.equal(isPortBusyError("EADDRINUSE", 18787, "linux"), true);
    assert.equal(isPortBusyError("EADDRINUSE", 18787, "win32"), true);
    // Windows reports a bind collision with a listener held on ANOTHER address
    // family (IPv6 wildcard vs IPv4) as EACCES although the port is not
    // privileged — that must ladder like EADDRINUSE instead of dying with the
    // misleading "requires privileges" hint.
    assert.equal(isPortBusyError("EACCES", 18787, "win32"), true);
    // A genuinely privileged port stays a permission error even on Windows.
    assert.equal(isPortBusyError("EACCES", 443, "win32"), false);
    // POSIX EACCES above 1024 is a real permission error (SELinux/caps), not a collision.
    assert.equal(isPortBusyError("EACCES", 18787, "linux"), false);
    // Unrelated codes never ladder.
    assert.equal(isPortBusyError("EAFNOSUPPORT", 18787, "win32"), false);
    assert.equal(isPortBusyError(undefined, 18787, "win32"), false);
});

test("formatListenFailureLine: Windows EACCES uses possibility wording instead of definite busy/privilege hints", () => {
    const message = "listen EACCES: permission denied 127.0.0.1:8787";
    const legacyBusyHint = " — port 8787 is already in use. Stop the other process or use --port <N>.";
    const line = formatListenFailureLine("EACCES", message, 8787, "127.0.0.1", "port-busy", legacyBusyHint, "win32");
    assert.match(line, /^listen failed: EACCES listen EACCES: permission denied 127\.0\.0\.1:8787/);
    assert.match(line, /8787/);
    assert.match(line, /may be in use/i);
    assert.match(line, /permissions/i);
    assert.match(line, /excluded port range/i);
    assert.match(line, /netsh int ipv4 show excludedportrange protocol=tcp/);
    assert.doesNotMatch(line, /is already in use/i);
    assert.doesNotMatch(line, /requires privileges/i);
    // IPv6 literals (including the wildcard) get the ipv6 netsh command.
    assert.match(formatListenFailureLine("EACCES", message, 8787, "::1", "port-busy", legacyBusyHint, "win32"), /netsh int ipv6 show excludedportrange protocol=tcp/);
    assert.match(formatListenFailureLine("EACCES", message, 8787, "::", "port-busy", legacyBusyHint, "win32"), /netsh int ipv6 show excludedportrange protocol=tcp/);
    // strict-port / upgrade contexts survive without claiming definite occupancy.
    const strict = formatListenFailureLine("EACCES", message, 8787, "127.0.0.1", "strict-port", " — port 8787 is pinned (strict-port mode) but already in use. Free it or point the client at another port (e.g. BILI_CLAUDE_NATIVE_PORT for the claude native posture).", "win32");
    assert.match(strict, /pinned \(strict-port mode\)/);
    assert.doesNotMatch(strict, /already in use/i);
    assert.doesNotMatch(strict, /requires privileges/i);
    const replacement = formatListenFailureLine("EACCES", message, 8787, "127.0.0.1", "upgrade-replacement", " — this process is an upgrade-restart replacement", "win32");
    assert.match(replacement, /upgrade-restart replacement/);
    assert.doesNotMatch(replacement, /already in use/i);
    // Verified twin evidence keeps its existing hint.
    const twin = formatListenFailureLine("EACCES", message, 8787, "127.0.0.1", "twin-collision", " — port 8787 holds a STRICTLY NEWER bili build", "win32");
    assert.match(twin, /STRICTLY NEWER bili build/);
});

test("formatListenFailureLine: Windows EACCES with a resolved hostname uses the error's bound address", () => {
    const busyHint = " — port 8033 is already in use. Stop the other process or use --port <N>.";
    // Node resolves a hostname before binding and reports the resolved literal in
    // err.address (e.g. opts.host "localhost" -> "::1" on Windows). The netsh hint
    // must follow that address, not the unresolved hostname.
    const v6 = formatListenFailureLine("EACCES", "listen EACCES: permission denied ::1:8033", 8033, "localhost", "port-busy", busyHint, "win32", "::1");
    assert.match(v6, /^listen failed: EACCES listen EACCES: permission denied ::1:8033/);
    assert.match(v6, /netsh int ipv6 show excludedportrange protocol=tcp/);
    assert.doesNotMatch(v6, /netsh int ipv4/);
    const v4 = formatListenFailureLine("EACCES", "listen EACCES: permission denied 127.0.0.1:8033", 8033, "my-alias", "port-busy", busyHint, "win32", "127.0.0.1");
    assert.match(v4, /netsh int ipv4 show excludedportrange protocol=tcp/);
    assert.doesNotMatch(v4, /netsh int ipv6/);
    // Without a resolved address a bare hostname has no known family: show both.
    const both = formatListenFailureLine("EACCES", "listen EACCES: permission denied my-alias:8033", 8033, "my-alias", "port-busy", busyHint, "win32");
    assert.match(both, /netsh int ipv4 show excludedportrange protocol=tcp and netsh int ipv6 show excludedportrange protocol=tcp/);
});

test("formatListenFailureLine: EADDRINUSE and non-Windows EACCES keep their original hints", () => {
    const busyHint = " — port 8787 is already in use. Stop the other process or use --port <N>.";
    assert.equal(
        formatListenFailureLine("EADDRINUSE", "listen EADDRINUSE: address already in use 127.0.0.1:8787", 8787, "127.0.0.1", "port-busy", busyHint, "win32"),
        "listen failed: EADDRINUSE listen EADDRINUSE: address already in use 127.0.0.1:8787" + busyHint,
    );
    const privHint = " — port 443 requires privileges. Use a port >= 1024.";
    assert.equal(
        formatListenFailureLine("EACCES", "listen EACCES: permission denied 127.0.0.1:443", 443, "127.0.0.1", undefined, privHint, "linux"),
        "listen failed: EACCES listen EACCES: permission denied 127.0.0.1:443" + privHint,
    );
    // Windows EACCES below 1024 also avoids the affirmative privilege claim.
    const winLow = formatListenFailureLine("EACCES", "listen EACCES: permission denied 127.0.0.1:443", 443, "127.0.0.1", undefined, privHint, "win32");
    assert.match(winLow, /excluded port range/i);
    assert.doesNotMatch(winLow, /requires privileges/i);
    assert.doesNotMatch(winLow, /is already in use/i);
});
