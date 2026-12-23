/**
 * #8267: the CLI `bili sessions` / `bili storage` commands bulk-load every
 * session, so the per-session tail-pointer gap warning (#4390) flooded the log
 * — one warn per gapped session, dozens of sessions = dozens of lines (one
 * session showed 5,109 gaps in a single load).
 *
 * The fix routes the warning through a swappable sink: the DEFAULT sink logs
 * one warn per gapped session (the running-proxy behavior, unchanged); a bulk
 * CLI call installs a COLLECTING sink via withTailGapSummary so the same N
 * observations collapse into ONE summary line. These tests pin BOTH directions
 * (gate-test discipline: it aggregates when it should AND keeps the per-session
 * warn when it should not).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { setLogCapture } from "../src/logger.ts";
import { withTailGapSummary, reportTailGapsForTests } from "../src/storage/shadow.ts";

// The two line shapes are mutually exclusive by construction: the per-session
// line reads "… tail pointer(s) for <id> reference missing rows …" while the
// summary reads "… session(s) with <n> tail pointer(s) referencing missing
// rows …" — so each regex matches exactly one shape.
const PER_SESSION = /tail pointer\(s\) for .* reference missing rows/;
const SUMMARY = /session\(s\) with \d+ tail pointer\(s\) referencing missing rows/;

function capture(): { lines: string[]; stop: () => void } {
    const lines: string[] = [];
    setLogCapture((_level, msg) => { lines.push(msg); });
    return { lines, stop: () => setLogCapture(null) };
}

test("#8267: default sink logs one warn per gapped session (proxy behavior unchanged)", () => {
    const { lines, stop } = capture();
    try {
        reportTailGapsForTests("sess-a", 5);
        reportTailGapsForTests("sess-b", 3);
    } finally {
        stop();
    }
    const perSession = lines.filter((l) => PER_SESSION.test(l));
    assert.equal(perSession.length, 2, `expected 2 per-session warns, got: ${JSON.stringify(lines)}`);
    assert.ok(lines.some((l) => l.includes("5 tail pointer(s) for sess-a reference missing rows")), "sess-a line must carry its own count");
    assert.ok(lines.some((l) => l.includes("3 tail pointer(s) for sess-b reference missing rows")), "sess-b line must carry its own count");
    assert.equal(lines.filter((l) => SUMMARY.test(l)).length, 0, "no summary line outside the aggregate scope");
});

test("#8267: withTailGapSummary collapses N gapped sessions into ONE summary line", async () => {
    const { lines, stop } = capture();
    try {
        await withTailGapSummary(async () => {
            reportTailGapsForTests("sess-a", 5);
            reportTailGapsForTests("sess-b", 3);
            reportTailGapsForTests("sess-c", 7);
        });
    } finally {
        stop();
    }
    const perSession = lines.filter((l) => PER_SESSION.test(l));
    const summary = lines.filter((l) => SUMMARY.test(l));
    assert.equal(perSession.length, 0, `no per-session lines may leak into the aggregate scope: ${JSON.stringify(lines)}`);
    assert.equal(summary.length, 1, `exactly ONE summary line, got: ${JSON.stringify(lines)}`);
    assert.ok(summary[0].includes("3 session(s) with 15 tail pointer(s)"), `summary must carry session count + total gaps, got: ${summary[0]}`);
    assert.ok(summary[0].includes("#4390"), "summary must cite the data-integrity issue");
});

test("#8267: the same session reported twice accumulates into the summary total", async () => {
    const { lines, stop } = capture();
    try {
        await withTailGapSummary(async () => {
            reportTailGapsForTests("sess-a", 5);
            reportTailGapsForTests("sess-a", 10);
        });
    } finally {
        stop();
    }
    const summary = lines.filter((l) => SUMMARY.test(l));
    assert.equal(summary.length, 1, `one summary line, got: ${JSON.stringify(lines)}`);
    assert.ok(summary[0].includes("1 session(s) with 15 tail pointer(s)"), `same-session gaps must SUM (5+10=15), got: ${summary[0]}`);
});

test("#8267: the sink is restored after the scope (post-scope reports log per-session again)", async () => {
    const { lines, stop } = capture();
    try {
        await withTailGapSummary(async () => {
            reportTailGapsForTests("in-scope", 4);
        });
        reportTailGapsForTests("out-of-scope", 6);
    } finally {
        stop();
    }
    const summary = lines.filter((l) => SUMMARY.test(l));
    const perSession = lines.filter((l) => PER_SESSION.test(l));
    assert.equal(summary.length, 1, `one summary line for the in-scope report, got: ${JSON.stringify(lines)}`);
    assert.ok(summary[0].includes("1 session(s) with 4 tail pointer(s)"), "summary covers only the in-scope report");
    assert.equal(perSession.length, 1, "the out-of-scope report must log a per-session line again");
    assert.ok(lines.some((l) => l.includes("6 tail pointer(s) for out-of-scope reference missing rows")), "out-of-scope line must carry its own count");
});

test("#8267: a throwing scope still restores the sink and logs the summary", async () => {
    const { lines, stop } = capture();
    try {
        await assert.rejects(
            withTailGapSummary(async () => {
                reportTailGapsForTests("sess-a", 2);
                throw new Error("boom");
            }),
            /boom/,
        );
        reportTailGapsForTests("after-throw", 3);
    } finally {
        stop();
    }
    const summary = lines.filter((l) => SUMMARY.test(l));
    const perSession = lines.filter((l) => PER_SESSION.test(l));
    assert.equal(summary.length, 1, `summary must still be logged on throw, got: ${JSON.stringify(lines)}`);
    assert.ok(summary[0].includes("1 session(s) with 2 tail pointer(s)"), "summary covers the pre-throw report");
    assert.equal(perSession.length, 1, "post-throw report must log per-session (sink restored)");
    assert.ok(lines.some((l) => l.includes("3 tail pointer(s) for after-throw reference missing rows")), "post-throw line must be per-session");
});

test("#8267: an empty aggregate scope logs nothing (no spurious summary)", async () => {
    const { lines, stop } = capture();
    try {
        await withTailGapSummary(async () => {
            // no reports
        });
    } finally {
        stop();
    }
    assert.equal(lines.filter((l) => SUMMARY.test(l)).length, 0, `no summary line when nothing was collected, got: ${JSON.stringify(lines)}`);
    assert.equal(lines.filter((l) => PER_SESSION.test(l)).length, 0, "no per-session lines either");
});
