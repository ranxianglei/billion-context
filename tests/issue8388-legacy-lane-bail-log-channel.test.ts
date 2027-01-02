// #8388 — the pi legacy id-lane bail warning must NOT write to console.error.
// In pi inline mode stderr IS the interactive TUI: a console.* write lands on
// the physical screen (appended to the input-box draft) bypassing the host
// renderer — the exact anti-pattern src/agent/host-log.ts documents. The bail
// now routes through logHostEvent: the same durable record in bili.log
// (masked), zero terminal traffic. This test pins BOTH directions:
//   (a) a REAL bail still writes the warning to bili.log (durable record);
//   (b) console.error is NOT called with the bail text (no TUI traffic).
// Plus the per-(sid,reason) dedup cadence is preserved, and the envelope-bail
// sibling (#8388 drive-by, same mechanism) routes the same way.
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { createBiliPlugin, _attachEnvelopeForTest } from "../src/agent/pi.js";

process.env.NODE_ENV = "test";

type Handler = (event: unknown, ctx: unknown) => unknown;

function makeFakePi() {
    const handlers = new Map<string, Handler[]>();
    return {
        handlers,
        on: (event: string, handler: Handler) => {
            const list = handlers.get(event) ?? [];
            list.push(handler);
            handlers.set(event, list);
        },
        registerTool: () => {},
        registerCommand: () => {},
        registerProvider: () => {},
        getSessionName: () => "test",
    };
}

async function fireBeforeProviderRequest(pi: ReturnType<typeof makeFakePi>, event: unknown, ctx: unknown): Promise<unknown> {
    const list = pi.handlers.get("before_provider_request") ?? [];
    let last: unknown;
    for (const h of list) last = await h(event, ctx);
    return last;
}

// logHostEvent writes to defaultLogFile() = stateDir()/bili.log, and stateDir()
// reads process.env.XDG_STATE_HOME at CALL time — so pointing it at a scratch
// dir isolates the log. node --test runs each FILE in its own process; within a
// file the module-level dedup Sets persist, so every test uses a FRESH sid.
function withScratchStateDir(fn: (logFile: string) => Promise<void>): Promise<void> {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-8388-"));
    const prev = process.env.XDG_STATE_HOME;
    process.env.XDG_STATE_HOME = dir;
    return fn(path.join(dir, "billion-context", "bili.log")).finally(() => {
        if (prev === undefined) delete process.env.XDG_STATE_HOME;
        else process.env.XDG_STATE_HOME = prev;
        rmSync(dir, { recursive: true, force: true });
    });
}

function makeCtx(sid: string, branch: unknown) {
    return {
        sessionManager: { getSessionId: () => sid, getBranch: () => branch },
        model: { id: "deepseek-flash", contextWindow: 100000, api: "openai", baseUrl: "http://127.0.0.1:9/v1" },
        cwd: process.cwd(),
    };
}

function readLogOrEmpty(logFile: string): string {
    try {
        return readFileSync(logFile, "utf8");
    } catch {
        return "";
    }
}

const linesContaining = (text: string, needle: string) => text.split("\n").filter((l) => l.includes(needle));

// Capture console.error for the duration of fn; return everything it received.
async function captureConsoleError(fn: () => unknown): Promise<string[]> {
    const orig = console.error;
    const lines: string[] = [];
    console.error = (...args: unknown[]) => {
        lines.push(args.map((a) => String(a)).join(" "));
    };
    try {
        await fn();
    } finally {
        console.error = orig;
    }
    return lines;
}

const bailPayload = { model: "deepseek-flash", messages: [{ role: "user", content: "hi" }] };

// --- legacy id-lane bail (the #8388 subject) ------------------------------

test("#8388: a real legacy-lane bail writes to bili.log and NOT to console.error", async () => {
    await withScratchStateDir(async (logFile) => {
        const pi = makeFakePi();
        createBiliPlugin("pi")(pi as never);
        // branch = undefined forces the lane walker to bail (branchCandidates
        // returns undefined for a non-array branch), which is the genuine
        // "unsupported shape / drift / leftover branch entries" case.
        const consoleLines = await captureConsoleError(() =>
            fireBeforeProviderRequest(pi, { payload: bailPayload }, makeCtx("sid-8388-primary", undefined)),
        );
        const logText = readLogOrEmpty(logFile);
        const bails = linesContaining(logText, "legacy id lane bail");
        assert.equal(bails.length, 1, `expected exactly one bail line in bili.log, got: ${JSON.stringify(bails)}`);
        assert.match(bails[0]!, /sid=sid-8388-primary/);
        assert.match(bails[0]!, /\[warn\]/);
        assert.match(bails[0]!, /\[native-client\]/);
        // (b) no TUI traffic: console.error never carried the bail text.
        assert.equal(
            linesContaining(consoleLines.join("\n"), "legacy id lane bail").length,
            0,
            `console.error must not carry the bail text, got: ${JSON.stringify(consoleLines)}`,
        );
    });
});

test("#8388: legacy-lane bail dedup is per-(sid,reason) — same sid logs once, a new sid logs again", async () => {
    await withScratchStateDir(async (logFile) => {
        const pi = makeFakePi();
        createBiliPlugin("pi")(pi as never);
        const fire = (sid: string) => fireBeforeProviderRequest(pi, { payload: bailPayload }, makeCtx(sid, undefined));
        await captureConsoleError(async () => {
            await fire("sid-8388-dedup");
            await fire("sid-8388-dedup"); // same (sid,reason) → deduped
        });
        let bails = linesContaining(readLogOrEmpty(logFile), "legacy id lane bail");
        assert.equal(bails.length, 1, `same (sid,reason) must log exactly once, got ${bails.length}: ${JSON.stringify(bails)}`);
        await captureConsoleError(async () => {
            await fire("sid-8388-dedup-2"); // a different sid → logs again
        });
        bails = linesContaining(readLogOrEmpty(logFile), "legacy id lane bail");
        assert.equal(bails.length, 2, `a new sid must log again, got ${bails.length}: ${JSON.stringify(bails)}`);
    });
});

// --- envelope bail sibling (#8388 drive-by, same TUI-stderr mechanism) ----

test("#8388: the envelope bail routes to bili.log and NOT to console.error", async () => {
    // The envelope plane gate must be ON for a "should have stamped" bail to
    // be recorded at all (gate-off returns silently with an empty lastBail).
    const prevEgress = process.env.BILI_ROLLOUT_EGRESS_PLANE;
    const prevEnvelope = process.env.BILI_ROLLOUT_PLUGIN_ENVELOPE;
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
    process.env.BILI_ROLLOUT_PLUGIN_ENVELOPE = "1";
    try {
        await withScratchStateDir(async (logFile) => {
            // branch = undefined → the host id seam bails → attach returns
            // undefined with a non-empty lastBail → logEnvelopeBail fires.
            const consoleLines = await captureConsoleError(async () => {
                _attachEnvelopeForTest(bailPayload as Record<string, unknown>, makeCtx("sid-8388-envelope", undefined));
            });
            const logText = readLogOrEmpty(logFile);
            const bails = linesContaining(logText, "envelope bail");
            assert.equal(bails.length, 1, `expected exactly one envelope bail line in bili.log, got: ${JSON.stringify(bails)}`);
            assert.match(bails[0]!, /\[warn\]/);
            assert.match(bails[0]!, /\[native-client\]/);
            assert.equal(
                linesContaining(consoleLines.join("\n"), "envelope bail").length,
                0,
                `console.error must not carry the envelope bail text, got: ${JSON.stringify(consoleLines)}`,
            );
        });
    } finally {
        if (prevEgress === undefined) delete process.env.BILI_ROLLOUT_EGRESS_PLANE;
        else process.env.BILI_ROLLOUT_EGRESS_PLANE = prevEgress;
        if (prevEnvelope === undefined) delete process.env.BILI_ROLLOUT_PLUGIN_ENVELOPE;
        else process.env.BILI_ROLLOUT_PLUGIN_ENVELOPE = prevEnvelope;
    }
});