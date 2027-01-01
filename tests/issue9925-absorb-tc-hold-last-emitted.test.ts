// #9925: under the [ACP absorb] whole-field hold (tcHold), the branch that
// released a decided field forgot to update lastEmitted. lastEmitted is the
// lookbehind source for cross-chunk adjudication ([\\w>] orphan-unit gate and
// the dead ref-close gate), so a ref/tag unit arriving at the next buffer head
// was adjudicated against a stale "" and dropped — chunked streaming lost the
// tail while the whole-push run kept it.
//
// Gate discipline #3617: both directions — the absorbed branch now agrees with
// whole push on every split, absorb=false behavior is unchanged, and genuine
// orphans still die.
import test from "node:test";
import assert from "node:assert/strict";
import { createTagEchoFilter } from "../src/loop/tag-echo-filter.ts";

const LT = "\x3c";

function run(chunks: string[], absorb: boolean): string {
    const f = createTagEchoFilter(undefined, undefined, absorb);
    let out = "";
    for (const c of chunks) out += f.push(c);
    return out + f.flush();
}

/** Every two-way split point (plus the whole push) must byte-match the whole-push run. */
function assertAllSplitsMatch(text: string, absorb: boolean, label: string): string {
    const reference = run([text], absorb);
    for (let k = 0; k <= text.length; k++) {
        const out = run([text.slice(0, k), text.slice(k)].filter((s) => s.length > 0), absorb);
        assert.equal(out, reference, `${label} (absorb=${absorb}): split at ${k} diverges from whole-push`);
    }
    return reference;
}

test("#9925 positive: absorb=true chunked push keeps the ref-close tail (issue repro)", () => {
    const text = `xm00001${LT}/acp>`;
    const reference = assertAllSplitsMatch(text, true, "issue repro");
    assert.equal(reference, "xm00001");
    assert.equal(run(["x", `m00001${LT}/acp>`], true), reference, "explicit two-chunk repro");
});

test("#9925 positive: absorb=true char-by-char streaming equals whole push", () => {
    for (const text of [
        `xm00001${LT}/acp>`,
        `foo>m00001${LT}/acp>`,
        "hello world",
        `hello ${LT}acp tokens="1" type="text">m00001${LT}/acp>x`,
    ]) {
        assert.equal(run([...text], true), run([text], true), `char-by-char parity for ${JSON.stringify(text)}`);
        assertAllSplitsMatch(text, true, `absorbed sample ${JSON.stringify(text)}`);
    }
});

test("#9925 positive: lastEmitted word-char lookbehind survives the absorbed branch (orphan gate)", () => {
    // Field 1 is decided in the tcHold branch and emits "...x"; the next push
    // starts with a ref-close run word-glued to that `x` — it must survive as
    // content and chunked must match whole push (lastEmitted lookbehind).
    const head = `hello ${LT}acp tokens="1" type="text">m00001${LT}/acp>x`;
    const tail = `m00002${LT}/ap>`;
    const whole = run([head + tail], true);
    assert.equal(run([head, tail], true), whole, "chunked must match whole-push");
    assert.ok(whole.includes(`m00002${LT}/ap>`), "the glued ref-close unit survives as content");
});

test("#9925 positive: lastEmitted '>' residue lookbehind survives the absorbed branch (orphan gate)", () => {
    const head = "foo>";
    const tail = `m00001${LT}/acp>`;
    const whole = run([head + tail], true);
    assert.equal(run([head, tail], true), whole, "chunked must match whole-push");
    assert.ok(whole.includes("m00001"), "the residue-adjacent ref survives");
});

test("#9925 negative: absorb=false chunking behavior is unchanged in both directions", () => {
    for (const text of [
        `xm00001${LT}/acp>`,
        `foo>m00001${LT}/acp>`,
        `hello ${LT}acp tokens="1" type="text">m00001${LT}/acp>x`,
    ]) {
        assertAllSplitsMatch(text, false, `absorb=false sample ${JSON.stringify(text)}`);
    }
    // A true orphan (nothing emitted before it) still dies with absorb off.
    assert.equal(run([`m00001${LT}/acp>`], false), "");
});

test("#9925 negative: a true orphan still dies with absorb=true", () => {
    // No preceding emitted char (field head decides off immediately), so the
    // ref-close unit is not word-glued and must still be dropped.
    assert.equal(run([`m00001${LT}/acp>`], true), "");
    assertAllSplitsMatch(`m00001${LT}/acp>`, true, "orphan under absorb");
});

test("#9925 negative: plain prose under absorb=true is released verbatim", () => {
    assert.equal(run(["hello", " world"], true), "hello world");
    assert.equal(run(["hello world"], true), "hello world");
});
