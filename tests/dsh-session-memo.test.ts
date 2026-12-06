import { test } from "node:test";
import assert from "node:assert/strict";
import { TITLE_MEMO_MAX, forgetSessionForkNotes, forgetSessionTitles, rememberTitle } from "../src/agent/dsh-native.ts";

test("rememberTitle caps the table, evicting the oldest insertion first", () => {
    const memo = new Map<string, string>();
    for (let i = 0; i < TITLE_MEMO_MAX + 8; i++) rememberTitle(memo, `b\u0000s${i}`, `t${i}`);
    assert.equal(memo.size, TITLE_MEMO_MAX);
    assert.equal(memo.has("b\u0000s0"), false);
    assert.equal(memo.has(`b\u0000s${TITLE_MEMO_MAX + 7}`), true);
});

test("rememberTitle honours an explicit cap and a re-report moves to the tail", () => {
    const memo = new Map<string, string>();
    rememberTitle(memo, "b\u0000a", "A", 2);
    rememberTitle(memo, "b\u0000b", "B", 2);
    rememberTitle(memo, "b\u0000a", "A2", 2);
    rememberTitle(memo, "b\u0000c", "C", 2);
    assert.deepEqual([...memo.keys()], ["b\u0000a", "b\u0000c"]);
    assert.equal(memo.get("b\u0000a"), "A2");
});

test("forgetSessionTitles drops one session across proxy bases and nothing else", () => {
    const memo = new Map<string, string>([
        ["p1\u0000s1", "one"],
        ["p2\u0000s1", "one"],
        ["p1\u0000s2", "two"],
        ["no-separator", "foreign"],
    ]);
    assert.equal(forgetSessionTitles(memo, "s1"), 2);
    assert.deepEqual([...memo.keys()], ["p1\u0000s2", "no-separator"]);
    assert.equal(forgetSessionTitles(memo, ""), 0);
});

test("forgetSessionForkNotes drops lineage + gate notes for one session only", () => {
    const noted = new Set(["lineage:s1", "gate:tools-ready:s1", "gate:body-parse:s1", "lineage:s2", "gate:tools-ready:s2", "lineage:s10"]);
    assert.equal(forgetSessionForkNotes(noted, "s1"), 3);
    assert.deepEqual([...noted], ["lineage:s2", "gate:tools-ready:s2", "lineage:s10"]);
    assert.equal(forgetSessionForkNotes(noted, ""), 0);
});
