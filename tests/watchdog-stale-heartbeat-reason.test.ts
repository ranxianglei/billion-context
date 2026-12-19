import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

// The idle shutdown fires WATCHER_IDLE_GRACE_MS after the last owner was
// removed, so the reason it prints must still name a stale-heartbeat removal
// made several ticks earlier. Runs the real watchdog loop from startServer
// with only the clock, the pid probe and the timer stubbed.
const text = readFileSync(new URL("../src/server.ts", import.meta.url), "utf8");
const source = ts.createSourceFile("server.ts", text, ts.ScriptTarget.Latest, true);
const declarations = source.statements.filter((n) =>
    ts.isFunctionDeclaration(n) && ["tickWatchedPid", "watcherIsDead", "effectiveHeartbeatGrace"].includes(n.name!.text)
    || ts.isVariableStatement(n) && n.declarationList.declarations.some((d) => d.name.getText(source).startsWith("WATCHER_")),
).map((n) => n.getText(source).replace(/^export\s+/, "")).join("\n");
const start = source.statements.find((n) => ts.isFunctionDeclaration(n) && n.name?.text === "startServer") as ts.FunctionDeclaration;
const loop = start.body!.statements.find((n) => ts.isIfStatement(n) && n.expression.getText(source).replace(/\s/g, "") === "initialWatcherPid!==null")!;
const code = ts.transpileModule(declarations + "\n" + loop.getText(source), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
}).outputText;

function watchdog(alive: boolean) {
    let now = 0;
    let tick!: () => void;
    const owners = new Set([12]);
    const lastSeen = new Map([[12, 0]]);
    const shutdowns: string[] = [];
    vm.runInNewContext(code, {
        Date: { now: () => now }, process: { platform: "linux" },
        initialWatcherPid: 12, proxyWatchers: owners, watcherLastSeen: lastSeen,
        probePid: () => (alive ? { alive: true } : { alive: false, errCode: "ESRCH" }),
        setInterval: (f: () => void) => { tick = f; return { unref() {} }; },
        log() {}, log2() {}, shutdown: (reason: string) => shutdowns.push(reason),
    });
    return { owners, shutdowns, at: (time: number) => { now = time; tick(); } };
}

test("the idle shutdown still names a stale-heartbeat owner removed ticks earlier", () => {
    const w = watchdog(true);
    let t = 0;
    while (w.owners.has(12) && t < 120_000) w.at(t += 2000);
    assert(!w.owners.has(12), "the stale owner is removed");
    while (w.shutdowns.length === 0 && t < 240_000) w.at(t += 2000);
    assert.equal(w.shutdowns.length, 1);
    assert.match(w.shutdowns[0], /^parent-gone \(pid 12\) \[stale-heartbeat pids: 12\]$/);
});

test("a dead owner's shutdown reason carries no stale-heartbeat note", () => {
    const w = watchdog(false);
    let t = 0;
    while (w.shutdowns.length === 0 && t < 240_000) w.at(t += 2000);
    assert.equal(w.shutdowns[0], "parent-gone (pid 12)");
});
