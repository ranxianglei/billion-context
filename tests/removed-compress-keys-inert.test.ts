import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfigFile, parseCompressSettings } from "../src/config.ts";
import { setLogCapture } from "../src/logger.ts";
import { rmrf } from "./tmp-rm.ts";

type Captured = { level: string; msg: string };

function captureLogs(): { captured: Captured[]; stop: () => void } {
    const captured: Captured[] = [];
    setLogCapture((level, msg) => captured.push({ level, msg }));
    return { captured, stop: () => setLogCapture(null) };
}

function withConfigFile(body: string, fn: () => void): void {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-removed-keys-"));
    const file = path.join(dir, "billion-context.json");
    fs.writeFileSync(file, body);
    const prev = process.env.BILI_CONFIG_FILE;
    process.env.BILI_CONFIG_FILE = file;
    try {
        fn();
    } finally {
        if (prev === undefined) delete process.env.BILI_CONFIG_FILE;
        else process.env.BILI_CONFIG_FILE = prev;
        rmrf(dir);
    }
}

// Warnings for the removed-key family only (other INERT emitters exist too).
const familyWarns = (captured: Captured[]) =>
    captured.filter((e) => e.level === "warn" && e.msg.includes("is INERT") && /absorb|imageCompression|compressAtFoldPoint|ccr/.test(e.msg));

// `absorb` was removed by #3293 but REVIVED by #3402/#3422 — it parses again
// and is NOT inert; only imageCompression (#3266) stays in the removed family.
test("#3344: removed compress.imageCompression warns INERT once (root level) and is ignored; revived absorb parses", () => {
    const { captured, stop } = captureLogs();
    withConfigFile(
        `{"compress":{"absorb":{"enabled":true,"minToolTokens":500},"imageCompression":{"enabled":true,"quality":60}}}`,
        () => {
            const cfg = loadConfigFile();
            const cs = parseCompressSettings(cfg.compress ?? {});
            assert.deepEqual((cs as Record<string, unknown>).absorb, { enabled: true, minToolTokens: 500 });
            assert.equal((cs as Record<string, unknown>).imageCompression, undefined);
            const warns = familyWarns(captured);
            assert.equal(warns.length, 1, `expected exactly one family INERT warning, got: ${warns.map((w) => w.msg).join(" | ")}`);
            assert.doesNotMatch(warns[0]!.msg, /compress\.absorb/);
            assert.match(warns[0]!.msg, /compress\.imageCompression/);
            assert.match(warns[0]!.msg, /was removed/);
            // Second load of the SAME content: deduped (one notice per process).
            loadConfigFile();
            assert.equal(familyWarns(captured).length, 1);
        },
    );
    stop();
});

test("#3344: removed key at provider and model levels is named by full path; provider-level absorb does not warn", () => {
    const { captured, stop } = captureLogs();
    withConfigFile(
        `{"providers":{"https://u.example":{"compress":{"absorb":{"enabled":true}},"models":{"gpt-x":{"compress":{"imageCompression":{"enabled":true}}}}}}}`,
        () => {
            loadConfigFile();
            const warns = familyWarns(captured);
            assert.equal(warns.length, 1, `expected exactly one family INERT warning, got: ${warns.map((w) => w.msg).join(" | ")}`);
            assert.doesNotMatch(warns[0]!.msg, /compress\.absorb/);
            assert.match(warns[0]!.msg, /providers\["https:\/\/u\.example"\]\.models\["gpt-x"\]\.compress\.imageCompression/);
        },
    );
    stop();
});

test("#6132: removed fold-point keys warn INERT once at every level (top-level, root, provider, model) and are ignored", () => {
    const { captured, stop } = captureLogs();
    withConfigFile(
        `{"compressAtFoldPoint":true,"compress":{"compressAtFoldPoint":true,"compressAtFoldPointClearThinking":true},"providers":{"https://u.example":{"compress":{"compressAtFoldPoint":true},"models":{"gpt-x":{"compress":{"compressAtFoldPointClearThinking":true}}}}}}`,
        () => {
            const cfg = loadConfigFile();
            const cs = parseCompressSettings(cfg.compress ?? {});
            assert.equal((cs as Record<string, unknown>).compressAtFoldPoint, undefined);
            assert.equal((cs as Record<string, unknown>).compressAtFoldPointClearThinking, undefined);
            const warns = familyWarns(captured);
            assert.equal(warns.length, 1, `expected exactly one family INERT warning, got: ${warns.map((w) => w.msg).join(" | ")}`);
            const msg = warns[0]!.msg;
            assert.match(msg, /top-level compressAtFoldPoint/);
            assert.match(msg, /compress\.compressAtFoldPoint/);
            assert.match(msg, /compress\.compressAtFoldPointClearThinking/);
            assert.match(msg, /providers\[\"https:\/\/u\.example\"\]\.models\[\"gpt-x\"\]\.compress\.compressAtFoldPointClearThinking/);
            assert.match(msg, /#6132/);
            // Second load of the SAME content: deduped (one notice per process).
            loadConfigFile();
            assert.equal(familyWarns(captured).length, 1);
        },
    );
    stop();
});

test("#9228: removed compress.ccr warns INERT once and is ignored", () => {
    const { captured, stop } = captureLogs();
    withConfigFile(`{"compress":{"ccr":{"enabled":true,"toolName":"acp_retrieve"}}}`, () => {
        const cfg = loadConfigFile();
        const cs = parseCompressSettings(cfg.compress ?? {});
        assert.equal((cs as Record<string, unknown>).ccr, undefined, "ccr is dropped — inert, not parsed");
        const warns = familyWarns(captured);
        assert.equal(warns.length, 1, `expected exactly one family INERT warning, got: ${warns.map((w) => w.msg).join(" | ")}`);
        assert.match(warns[0]!.msg, /compress\.ccr/);
        assert.match(warns[0]!.msg, /#9228/);
        // Second load of the SAME content: deduped (one notice per process).
        loadConfigFile();
        assert.equal(familyWarns(captured).length, 1);
    });
    stop();
});

test("#3344: configs without the removed keys stay silent", () => {
    const { captured, stop } = captureLogs();
    withConfigFile(`{"compress":{"absorb":{"enabled":true}}}`, () => {
        loadConfigFile();
        assert.equal(familyWarns(captured).length, 0);
    });
    stop();
});

// The kernel crush tool-result rewriter was removed wholesale (owner decision
// 2026-11-29): a `crush` key at any config level is inert, warned once, ignored.
const crushWarns = (captured: Captured[]) =>
    captured.filter((e) => e.level === "warn" && e.msg.includes("is INERT") && /crush/.test(e.msg));

test("removed kernel crush key warns INERT once (top-level + providers levels) and is ignored", () => {
    const { captured, stop } = captureLogs();
    withConfigFile(
        `{"crush":{"enabled":true,"minReduction":0.1},"providers":{"https://u.example":{"crush":{"enabled":true},"models":{"gpt-x":{"crush":{"enabled":true}}}}}}`,
        () => {
            const cfg = loadConfigFile();
            assert.deepEqual((cfg as Record<string, unknown>).crush, { enabled: true, minReduction: 0.1 }, "key passes through untouched — inert, not deleted");
            const warns = crushWarns(captured);
            assert.equal(warns.length, 1, `expected exactly one crush INERT warning, got: ${warns.map((w) => w.msg).join(" | ")}`);
            const msg = warns[0]!.msg;
            assert.match(msg, /top-level crush/);
            assert.match(msg, /providers\["https:\/\/u\.example"\]\.crush/);
            assert.match(msg, /providers\["https:\/\/u\.example"\]\.models\["gpt-x"\]\.crush/);
            assert.match(msg, /was removed/);
            // Second load of the SAME content: deduped (one notice per process).
            loadConfigFile();
            assert.equal(crushWarns(captured).length, 1);
        },
    );
    stop();
});

test("config without a crush key stays silent about crush", () => {
    const { captured, stop } = captureLogs();
    withConfigFile(`{"compress":{"absorb":{"enabled":true}}}`, () => {
        loadConfigFile();
        assert.equal(crushWarns(captured).length, 0);
    });
    stop();
});

// #7693: the auto image-shed was removed wholesale — its pre-send byte budgets
// network.wsOutboundBytes / network.httpOutboundBytes parse nowhere now.
const networkWarns = (captured: Captured[]) =>
    captured.filter((e) => e.level === "warn" && e.msg.includes("is INERT") && /wsOutboundBytes|httpOutboundBytes/.test(e.msg));

test("#7693: removed network.outbound shed budgets warn INERT once and are ignored", () => {
    const { captured, stop } = captureLogs();
    withConfigFile(`{"network":{"wsOutboundBytes":10485760,"httpOutboundBytes":20971520}}`, () => {
        loadConfigFile();
        const warns = networkWarns(captured);
        assert.equal(warns.length, 1, `expected exactly one INERT warning, got: ${warns.map((w) => w.msg).join(" | ")}`);
        const msg = warns[0]!.msg;
        assert.match(msg, /network\.wsOutboundBytes\/network\.httpOutboundBytes/);
        assert.match(msg, /#7693/);
        assert.match(msg, /auto image-shed was removed/);
        // Second load of the SAME content: deduped (one notice per process).
        loadConfigFile();
        assert.equal(networkWarns(captured).length, 1);
    });
    stop();
});

test("#7693: configs without the removed network keys stay silent", () => {
    const { captured, stop } = captureLogs();
    withConfigFile(`{"network":{"receiveBodyBytes":5368709120}}`, () => {
        loadConfigFile();
        assert.equal(networkWarns(captured).length, 0);
    });
    stop();
});
