import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { _resetSessionGateCacheForTest, gateAllowsSession, readSessionGate, sessionGateFile, writeSessionGate } from "../src/agent/dsh-session-gate.ts";

/** Run fn with the runner marker removed so the PRODUCTION default is read. */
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

test("production default is per-session OFF (no file => nothing compressed)", async () => {
    await inTempState(async () => {
        await asProduction(() => {
            assert.deepEqual(readSessionGate(), { mode: "sessions", enabled: [] });
            assert.equal(gateAllowsSession("s1"), false);
            assert.equal(gateAllowsSession(undefined), false);
        });
    });
});

test("writeSessionGate pins sessions mode and records one id at a time", async () => {
    await inTempState(async () => {
        await asProduction(() => {
            assert.deepEqual(writeSessionGate("s1", true), { mode: "sessions", enabled: ["s1"] });
            assert.equal(gateAllowsSession("s1"), true);
            assert.equal(gateAllowsSession("s2"), false);
            assert.deepEqual(writeSessionGate("s2", true), { mode: "sessions", enabled: ["s1", "s2"] });
            assert.deepEqual(writeSessionGate("s1", false), { mode: "sessions", enabled: ["s2"] });
            assert.equal(gateAllowsSession("s1"), false);
            const doc = JSON.parse(fs.readFileSync(sessionGateFile(), "utf8"));
            assert.equal(doc.version, 1);
            assert.equal(doc.mode, "sessions");
            assert.deepEqual(doc.enabled, ["s2"]);
            assert.equal(typeof doc.updatedAt, "number");
        });
    });
});

test("corrupt or unknown-version state fails to the production default (off)", async () => {
    await inTempState(async () => {
        await asProduction(() => {
            fs.mkdirSync(path.dirname(sessionGateFile()), { recursive: true });
            for (const broken of ["{not json", JSON.stringify({ version: 99, mode: "sessions", enabled: ["s1"] }), JSON.stringify({ version: 1, mode: "nope" })]) {
                fs.writeFileSync(sessionGateFile(), broken);
                _resetSessionGateCacheForTest();
                assert.deepEqual(readSessionGate(), { mode: "sessions", enabled: [] }, `broken state ${broken}`);
                assert.equal(gateAllowsSession("s1"), false);
            }
        });
    });
});

test("explicit mode all in the file allows every session", async () => {
    await inTempState(async () => {
        await asProduction(() => {
            fs.mkdirSync(path.dirname(sessionGateFile()), { recursive: true });
            fs.writeFileSync(sessionGateFile(), JSON.stringify({ version: 1, mode: "all", enabled: [], updatedAt: 1 }));
            _resetSessionGateCacheForTest();
            assert.equal(gateAllowsSession("anything"), true);
            // a write from mode all keeps the enabled-list semantics, not all
            assert.deepEqual(writeSessionGate("s1", true), { mode: "sessions", enabled: ["s1"] });
            assert.equal(gateAllowsSession("other"), false);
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
