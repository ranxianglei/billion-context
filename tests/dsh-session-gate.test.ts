import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { _resetSessionGateCacheForTest, gateAllowsSession, readSessionGate, sessionGateFile, writeSessionGate } from "../src/agent/dsh-session-gate.ts";

/** Run fn with the runner marker removed so the SHIPPED default is read (the
 *  default is identical under the test runner since the no-default-flip fix,
 *  but the guard keeps that honest if a fork ever comes back). */
async function asProduction<T>(fn: () => T | Promise<T>): Promise<T> {
    const saved = process.env.NODE_TEST_CONTEXT;
    delete process.env.NODE_TEST_CONTEXT;
    _resetSessionGateCacheForTest();
    try {
        return await fn();
    } finally {
        if (saved !== undefined) process.env.NODE_TEST_CONTEXT = saved;
        _resetSessionGateCacheForTest();
    }
}

async function inTempState<T>(fn: () => T | Promise<T>): Promise<T> {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "bili-gate-"));
    const saved = process.env.XDG_STATE_HOME;
    process.env.XDG_STATE_HOME = home;
    _resetSessionGateCacheForTest();
    try {
        return await fn();
    } finally {
        if (saved === undefined) delete process.env.XDG_STATE_HOME;
        else process.env.XDG_STATE_HOME = saved;
        _resetSessionGateCacheForTest();
        fs.rmSync(home, { recursive: true, force: true });
    }
}

test("production default is OPEN (no file => claim-everything, the historical behavior)", async () => {
    await inTempState(async () => {
        await asProduction(() => {
            assert.deepEqual(readSessionGate(), { mode: "all", enabled: [], excluded: [] });
            assert.equal(gateAllowsSession("s1"), true);
            assert.equal(gateAllowsSession(undefined), true);
        });
    });
});

test("writeSessionGate excludes one session WITHOUT collapsing the global mode", async () => {
    await inTempState(async () => {
        await asProduction(() => {
            assert.deepEqual(writeSessionGate("s1", false), { mode: "all", enabled: [], excluded: ["s1"] });
            assert.equal(gateAllowsSession("s1"), false);
            assert.equal(gateAllowsSession("s2"), true, "one session off must not disable the others");
            assert.deepEqual(writeSessionGate("s2", false), { mode: "all", enabled: [], excluded: ["s1", "s2"] });
            assert.deepEqual(writeSessionGate("s1", true), { mode: "all", enabled: [], excluded: ["s2"] });
            assert.equal(gateAllowsSession("s1"), true);
            const doc = JSON.parse(fs.readFileSync(sessionGateFile(), "utf8"));
            assert.equal(doc.version, 1);
            assert.equal(doc.mode, "all", "the mode must survive a UI write");
            assert.deepEqual(doc.excluded, ["s2"]);
            assert.equal(typeof doc.updatedAt, "number");
        });
    });
});

test("corrupt or unknown-version state fails to the open default", async () => {
    await inTempState(async () => {
        await asProduction(() => {
            fs.mkdirSync(path.dirname(sessionGateFile()), { recursive: true });
            for (const broken of ["{not json", JSON.stringify({ version: 99, mode: "sessions", enabled: ["s1"] }), JSON.stringify({ version: 1, mode: "nope" })]) {
                fs.writeFileSync(sessionGateFile(), broken);
                _resetSessionGateCacheForTest();
                assert.deepEqual(readSessionGate(), { mode: "all", enabled: [], excluded: [] }, `broken state ${broken}`);
                assert.equal(gateAllowsSession("s1"), true);
            }
        });
    });
});

test("mode all honors an excluded list and a write keeps the mode (no collapse)", async () => {
    await inTempState(async () => {
        await asProduction(() => {
            fs.mkdirSync(path.dirname(sessionGateFile()), { recursive: true });
            fs.writeFileSync(sessionGateFile(), JSON.stringify({ version: 1, mode: "all", enabled: [], excluded: ["blocked"], updatedAt: 1 }));
            _resetSessionGateCacheForTest();
            assert.equal(gateAllowsSession("anything"), true);
            assert.equal(gateAllowsSession("blocked"), false);
            // a write from mode all toggles the excluded list, never pins "sessions"
            assert.deepEqual(writeSessionGate("new-one", false), { mode: "all", enabled: [], excluded: ["blocked", "new-one"] });
            assert.equal(gateAllowsSession("blocked"), false);
            assert.equal(gateAllowsSession("new-one"), false);
            assert.equal(gateAllowsSession("third"), true);
        });
    });
});

test("explicit mode sessions is a strict allow-list", async () => {
    await inTempState(async () => {
        await asProduction(() => {
            fs.mkdirSync(path.dirname(sessionGateFile()), { recursive: true });
            fs.writeFileSync(sessionGateFile(), JSON.stringify({ version: 1, mode: "sessions", enabled: ["s1"], updatedAt: 1 }));
            _resetSessionGateCacheForTest();
            assert.equal(gateAllowsSession("s1"), true);
            assert.equal(gateAllowsSession("s2"), false);
            assert.equal(gateAllowsSession(undefined), false);
            assert.deepEqual(writeSessionGate("s2", true), { mode: "sessions", enabled: ["s1", "s2"], excluded: [] });
            assert.deepEqual(writeSessionGate("s1", false), { mode: "sessions", enabled: ["s2"], excluded: [] });
        });
    });
});

test("blank session ids are rejected", async () => {
    await inTempState(async () => {
        await asProduction(() => {
            assert.throws(() => writeSessionGate("   ", true), /sessionId is required/);
        });
    });
});
