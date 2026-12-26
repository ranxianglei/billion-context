import { test } from "node:test";
import assert from "node:assert/strict";
import {
    stripComments,
    scanSpine,
    checkFrozenAnchors,
    runChecks,
    FROZEN_ANCHORS,
} from "../scripts/lane-spine-guard.mjs";

const DQ = String.fromCharCode(34);
const NL = String.fromCharCode(10);

test("stripComments drops line and block comments, keeps code", () => {
    const src = "// header comment" + NL + "const a = 1; /* block */ const b = 2;" + NL;
    const out = stripComments(src);
    assert.ok(out.includes("const a = 1;"));
    assert.ok(out.includes("const b = 2;"));
    assert.ok(!out.includes("header comment"));
    assert.ok(!out.includes("block"));
});

test("stripComments keeps string literals verbatim", () => {
    const src = "const s = " + DQ + "openai" + DQ + "; // openai comment";
    const out = stripComments(src);
    assert.ok(out.includes(DQ + "openai" + DQ));
    assert.ok(!out.includes("// openai comment"));
});

test("planted protocol substring turns the spine red", () => {
    const planted = "if (outbound === " + DQ + "openai" + DQ + ") { doThing(); }";
    const v = scanSpine(planted);
    assert.ok(v.length > 0);
    assert.ok(v.some((x) => x.includes("openai")));
});

test("planted standalone protocol word turns the spine red", () => {
    const v = scanSpine("const mode = responses;");
    assert.ok(v.some((x) => x.includes("responses")));
});

test("planted header index read turns the spine red", () => {
    const planted = "const z = req.headers[" + DQ + "x-bili-zed-lane" + DQ + "];";
    const v = scanSpine(planted);
    assert.ok(v.length > 0);
});

test("camelCase load-bearing identifiers stay allowed", () => {
    const v = scanSpine("const r = rebase.dshRebased; const d = relay.responsesDelta;");
    assert.equal(v.length, 0);
});

test("frozen anchor change is detected", () => {
    const good = FROZEN_ANCHORS.join(NL);
    assert.equal(checkFrozenAnchors(good).length, 0);
    const bad = FROZEN_ANCHORS[0].replace("runLane", "runLaneRenamed");
    assert.ok(checkFrozenAnchors(bad).length > 0);
});

test("current tree: spine clean and anchors intact", () => {
    const { violations } = runChecks();
    assert.equal(violations.length, 0);
});
