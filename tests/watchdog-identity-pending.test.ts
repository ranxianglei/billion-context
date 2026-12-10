import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

// Execute the real watchdog loop, with only the clock, process probe and identity lookup stubbed.
const text = readFileSync(new URL('../src/server.ts', import.meta.url), 'utf8');
const source = ts.createSourceFile('server.ts', text, ts.ScriptTarget.Latest, true);
const declarations = source.statements.filter(n =>
    ts.isFunctionDeclaration(n) && ['tickWatchedPid', 'watcherIsDead', 'effectiveHeartbeatGrace', 'confirmWatcherIdentity'].includes(n.name!.text)
    || ts.isVariableStatement(n) && n.declarationList.declarations.some(d => d.name.getText(source).startsWith('WATCHER_'))
).map(n => n.getText(source).replace(/^export\s+/, '')).join('\n');
const start = source.statements.find(n => ts.isFunctionDeclaration(n) && n.name?.text === 'startServer') as ts.FunctionDeclaration;
const loop = start.body!.statements.find(n => ts.isIfStatement(n) && n.expression.getText(source).replace(/\s/g, '') === 'initialWatcherPid!==null')!;
const code = ts.transpileModule(declarations + '\n' + loop.getText(source), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
}).outputText;

function watchdog() {
    let now = 0;
    let tick!: () => void;
    let resolve!: (value: string | undefined) => void;
    let calls = 0;
    const lookup = new Promise<string | undefined>(r => { resolve = r; });
    const owners = new Set([12]);
    const lastSeen = new Map([[12, 0]]);
    const births = new Map([[12, Promise.resolve('born-a')]]);
    const shutdowns: string[] = [];
    vm.runInNewContext(code, {
        Date: { now: () => now }, process: { platform: 'win32' },
        initialWatcherPid: 12, proxyWatchers: owners, watcherLastSeen: lastSeen, watcherBirths: births,
        probePid: () => ({ alive: true }),
        processBirthStamp: () => { calls++; return lookup; },
        watcherBirthLookup: () => { calls++; return lookup; },
        setInterval: (f: () => void) => { tick = f; return { unref() {} }; },
        log() {}, log2() {}, shutdown: (reason: string) => shutdowns.push(reason),
    });
    const settle = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
    return {
        owners, lastSeen, births, shutdowns, resolve, calls: () => calls,
        at: async (time: number) => { now = time; tick(); await settle(); },
        answer: async (time: number, value: string | undefined) => { now = time; resolve(value); await settle(); },
    };
}

test('Windows watchdog retains the owner while the 16s identity check resolves at 28s', async () => {
    const w = watchdog();
    for (let t = 2000; t <= 26000; t += 2000) await w.at(t);
    assert.equal(w.calls(), 1, 'one identity query per stale episode');
    assert(w.owners.has(12), 'owner must survive the stale threshold at 24s while identity is pending');
    await w.answer(28000, 'born-a');
    await w.at(28000);
    assert(w.owners.has(12), 'same creation identity retains the live owner');
    assert.equal(w.lastSeen.get(12), 28000);
    assert.equal(w.shutdowns.length, 0);
});

test('Windows watchdog removes an unresolved identity only after the total 30s deadline', async () => {
    const w = watchdog();
    for (let t = 2000; t <= 44000; t += 2000) await w.at(t);
    assert(w.owners.has(12), 'pending query still has time until 46s');
    assert.equal(w.calls(), 1);
    await w.at(46000);
    assert(!w.owners.has(12));
    assert.equal(w.shutdowns.length, 0, 'normal idle shutdown grace remains');
    await w.at(52000);
    assert.equal(w.shutdowns.length, 1);
    await w.answer(54000, 'born-a');
    assert(!w.lastSeen.has(12), 'late answer cannot resurrect a removed registration');
});

test('Windows watchdog removes a confirmed different process identity', async () => {
    const w = watchdog();
    for (let t = 2000; t <= 26000; t += 2000) await w.at(t);
    await w.answer(28000, 'born-b');
    await w.at(28000);
    assert(!w.owners.has(12));
});

test('an identity answer after the deadline cannot renew the heartbeat during a delayed tick', async () => {
    const w = watchdog();
    for (let t = 2000; t <= 44000; t += 2000) await w.at(t);
    await w.answer(48000, 'born-a');
    await w.at(48000);
    assert(!w.owners.has(12));
    assert(!w.lastSeen.has(12));
});

test('a real heartbeat supersedes an in-flight identity check', async () => {
    const w = watchdog();
    for (let t = 2000; t <= 18000; t += 2000) await w.at(t);
    w.lastSeen.set(12, 20000);
    await w.at(20000);
    await w.answer(28000, 'born-a');
    await w.at(28000);
    assert(w.owners.has(12));
    assert.equal(w.lastSeen.get(12), 20000, 'an obsolete lookup must not replace the real heartbeat');
});
