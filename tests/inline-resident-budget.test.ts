import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import * as knobs from "../src/knobs.ts";
import { _resetInlineEngineForTest } from "../src/inline-engine.ts";
import {
    _resetSessionsForTest,
    applyInlineResidentBudget,
    memoryReport,
} from "../src/session.ts";
import { rmrf } from "./tmp-rm.ts";

const FOUR_GIB = 4 * 1024 * 1024 * 1024;
const MIB = 1024 * 1024;

function withIsolatedConfig(fn: (setConfig: (obj: Record<string, unknown>) => void) => void): void {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-inline-budget-"));
    const cfgPath = path.join(dir, "config.json");
    const prevCfg = process.env.BILI_CONFIG_FILE;
    const prevSoft = process.env.BILI_SESSION_RESIDENT_MAX_BYTES;
    const prevHard = process.env.BILI_SESSION_RESIDENT_HARD_MAX_BYTES;
    delete process.env.BILI_SESSION_RESIDENT_MAX_BYTES;
    delete process.env.BILI_SESSION_RESIDENT_HARD_MAX_BYTES;
    process.env.BILI_CONFIG_FILE = cfgPath;
    writeFileSync(cfgPath, "{}");
    try {
        fn((obj) => writeFileSync(cfgPath, JSON.stringify(obj)));
    } finally {
        knobs.configureInlineResidentDefaultCap(false);
        _resetSessionsForTest();
        if (prevCfg === undefined) delete process.env.BILI_CONFIG_FILE;
        else process.env.BILI_CONFIG_FILE = prevCfg;
        if (prevSoft === undefined) delete process.env.BILI_SESSION_RESIDENT_MAX_BYTES;
        else process.env.BILI_SESSION_RESIDENT_MAX_BYTES = prevSoft;
        if (prevHard === undefined) delete process.env.BILI_SESSION_RESIDENT_HARD_MAX_BYTES;
        else process.env.BILI_SESSION_RESIDENT_HARD_MAX_BYTES = prevHard;
        rmrf(dir);
    }
}

test("computeInlineResidentDefaultBytes scales to 25% of V8 heap_size_limit within [64 MiB, 4 GiB]", () => {
    assert.equal(knobs.computeInlineResidentDefaultBytes(2144 * MIB), 536 * MIB);
    assert.equal(knobs.computeInlineResidentDefaultBytes(128 * MIB), 64 * MIB);
    assert.equal(knobs.computeInlineResidentDefaultBytes(32 * 1024 * MIB), FOUR_GIB);
    assert.equal(knobs.computeInlineResidentDefaultBytes(0), FOUR_GIB);
});

test("inline resident cap lowers unconfigured soft/hard defaults and live session pool budget", () => {
    withIsolatedConfig(() => {
        const applied = applyInlineResidentBudget(2144 * MIB);
        assert.equal(applied, 536 * MIB);
        assert.equal(knobs.sessionResidentMaxBytes(), 536 * MIB);
        assert.equal(knobs.sessionResidentHardMaxBytes(), 536 * MIB);
        assert.equal(memoryReport().pool.budgetBytes, 536 * MIB);
    });
});

test("non-inline standalone mode keeps 4 GiB default and explicit config/env override inline cap", () => {
    withIsolatedConfig((setConfig) => {
        assert.equal(knobs.sessionResidentMaxBytes(), FOUR_GIB);
        assert.equal(knobs.sessionResidentHardMaxBytes(), FOUR_GIB);

        applyInlineResidentBudget(2144 * MIB);
        assert.equal(knobs.sessionResidentMaxBytes(), 536 * MIB);

        setConfig({ sessions: { residentMaxBytes: 1024 * MIB } });
        assert.equal(knobs.sessionResidentMaxBytes(), 1024 * MIB);
        assert.equal(knobs.sessionResidentHardMaxBytes(), 1024 * MIB);

        process.env.BILI_SESSION_RESIDENT_MAX_BYTES = String(768 * MIB);
        assert.equal(knobs.sessionResidentMaxBytes(), 768 * MIB);

        process.env.BILI_SESSION_RESIDENT_HARD_MAX_BYTES = String(256 * MIB);
        assert.equal(knobs.sessionResidentHardMaxBytes(), 256 * MIB);
    });
});

test("_resetInlineEngineForTest clears inline cap and server wires opts.inlineLane before initSessions", () => {
    withIsolatedConfig(() => {
        applyInlineResidentBudget(2144 * MIB);
        assert.equal(knobs.sessionResidentMaxBytes(), 536 * MIB);

        _resetInlineEngineForTest();
        assert.equal(knobs.sessionResidentMaxBytes(), FOUR_GIB);

        const inlineSrc = readFileSync(new URL("../src/inline-engine.ts", import.meta.url), "utf8");
        const serverSrc = readFileSync(new URL("../src/server.ts", import.meta.url), "utf8");
        assert.match(inlineSrc, /opts\.inlineLane\s*=\s*true;[\s\S]*?createEngineContext\(opts\)/);
        assert.match(serverSrc, /if\s*\(opts\.inlineLane === true\)\s*\{[\s\S]*?applyInlineResidentBudget\(\);[\s\S]*?await initSessions\(\);/);
    });
});
