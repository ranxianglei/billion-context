// #9942 regression pin: nudge-echo / panel stripping is role-aware on every
// wire, matching the anthropic/openai messages walk.
//   C6 — google contents walk spliced model-role echoes and counted them.
//   N1 — responses input walk handled only role=user nudge echoes.
//   N4 — splicing a model-role echo between two user turns left consecutive
//        user contents.
import test from "node:test";
import assert from "node:assert/strict";
import { stripRawStage } from "../src/marker/engine.ts";
import { MARKER_INTEGRITY_NOTE } from "../src/marker/anchors.ts";

const NUDGE_ECHO = "This is an efficiency nudge to compress early." + MARKER_INTEGRITY_NOTE;
const PANEL_MESSAGE = "[acp-cache] grand ledger: 4.8% hit rate over 9 requests\n[/acp-cache]";

test("C6: google user nudge echo is spliced and counted; model echo is blanked and not counted", () => {
    // positive: user-role echo is removed whole, counted once
    const userBody = {
        contents: [
            { role: "user", parts: [{ text: "old question" }] },
            { role: "model", parts: [{ text: "model answer" }] },
            { role: "user", parts: [{ text: NUDGE_ECHO }] },
        ],
    };
    const uc = stripRawStage(userBody, "google");
    assert.equal(uc.nudges, 1, "google user nudge echo counted");
    assert.equal(userBody.contents.length, 2, "google user nudge echo spliced");
    assert.ok(!JSON.stringify(userBody).includes("efficiency nudge"), "google user echo gone");

    // positive: model-role echo is NOT spliced — degrades to a single space
    // part and never increments nudges (anthropic/openai assistant parity)
    const modelBody = {
        contents: [
            { role: "user", parts: [{ text: "old question" }] },
            { role: "model", parts: [{ text: NUDGE_ECHO }] },
            { role: "user", parts: [{ text: "follow-up" }] },
        ],
    };
    const mc = stripRawStage(modelBody, "google");
    assert.equal(mc.nudges, 0, "google model nudge echo not counted");
    assert.equal(modelBody.contents.length, 3, "google model turn survives");
    assert.deepEqual(modelBody.contents[1], { role: "model", parts: [{ text: " " }] }, "google model echo degrades to space");
    assert.ok(JSON.stringify(modelBody).includes("follow-up"), "following user turn intact");

    // negative: non-echo model/user text rides byte-intact (no false blank)
    const plainBody = {
        contents: [
            { role: "user", parts: [{ text: "plain user text" }] },
            { role: "model", parts: [{ text: "plain model text" }] },
        ],
    };
    const pc = stripRawStage(plainBody, "google");
    assert.equal(pc.nudges, 0);
    assert.deepEqual(plainBody.contents, [
        { role: "user", parts: [{ text: "plain user text" }] },
        { role: "model", parts: [{ text: "plain model text" }] },
    ], "google non-echo contents byte-intact");
});

test("C6: google panel splice stays user-only (model panel is not removed)", () => {
    // positive: user panel spliced + counted
    const userBody = {
        contents: [
            { role: "user", parts: [{ text: PANEL_MESSAGE }] },
            { role: "user", parts: [{ text: "latest question" }] },
        ],
    };
    const uc = stripRawStage(userBody, "google");
    assert.equal(uc.panels, 1);
    assert.equal(userBody.contents.length, 1, "google user panel spliced");

    // negative: model-role panel is left in place (role-blind splice would drop it)
    const modelBody = {
        contents: [
            { role: "user", parts: [{ text: "q" }] },
            { role: "model", parts: [{ text: PANEL_MESSAGE }] },
            { role: "user", parts: [{ text: "q2" }] },
        ],
    };
    const mc = stripRawStage(modelBody, "google");
    assert.equal(mc.panels, 0, "google model panel not counted");
    assert.equal(modelBody.contents.length, 3, "google model panel turn survives");
    assert.deepEqual(modelBody.contents[1], { role: "model", parts: [{ text: PANEL_MESSAGE }] });
});

test("N1: responses assistant nudge echo degrades to space; user echo is spliced", () => {
    // positive: user echo spliced + counted
    const userBody = {
        input: [
            { type: "message", role: "user", content: "old question" },
            { type: "message", role: "assistant", content: "answer" },
            { type: "message", role: "user", content: NUDGE_ECHO },
        ],
    };
    const uc = stripRawStage(userBody, "responses");
    assert.equal(uc.nudges, 1, "responses user nudge echo counted");
    assert.equal(userBody.input.length, 2, "responses user nudge echo spliced");

    // positive: assistant echo is blanked to a space, NOT spliced, not counted
    const assistantBody = {
        input: [
            { type: "message", role: "user", content: "old question" },
            { type: "message", role: "assistant", content: NUDGE_ECHO },
            { type: "message", role: "user", content: "follow-up" },
        ],
    };
    const ac = stripRawStage(assistantBody, "responses");
    assert.equal(ac.nudges, 0, "responses assistant nudge echo not counted");
    assert.equal(assistantBody.input.length, 3, "responses assistant turn survives");
    assert.equal((assistantBody.input[1] as { content: string }).content, " ", "responses assistant echo degrades to space");
    assert.ok(JSON.stringify(assistantBody).includes("follow-up"), "following user turn intact");

    // negative: assistant text merely quoting the opening prose is untouched
    const partial = "This is an efficiency nudge to compress early. — quoted by the model";
    const quotedBody = {
        input: [{ type: "message", role: "assistant", content: partial }],
    };
    const qc = stripRawStage(quotedBody, "responses");
    assert.equal(qc.nudges, 0);
    assert.equal((quotedBody.input[0] as { content: string }).content, partial, "partial quote preserved byte-exact");
});

test("N4: google model echo between user turns never yields consecutive user contents", () => {
    const body = {
        contents: [
            { role: "user", parts: [{ text: "question one" }] },
            { role: "model", parts: [{ text: NUDGE_ECHO }] },
            { role: "user", parts: [{ text: "question two" }] },
        ],
    };
    const counts = stripRawStage(body, "google");
    assert.equal(counts.nudges, 0);
    const roles = body.contents.map((c) => (c as { role: string }).role);
    assert.deepEqual(roles, ["user", "model", "user"], "alternation preserved (no consecutive user turns)");
    assert.equal((body.contents[1] as { parts: { text: string }[] }).parts[0]!.text, " ");

    // user echo spliced between model and user still alternates
    const spliceBody = {
        contents: [
            { role: "user", parts: [{ text: "question one" }] },
            { role: "model", parts: [{ text: "answer one" }] },
            { role: "user", parts: [{ text: NUDGE_ECHO }] },
            { role: "user", parts: [{ text: "question two" }] },
        ],
    };
    const sc = stripRawStage(spliceBody, "google");
    assert.equal(sc.nudges, 1);
    assert.deepEqual(spliceBody.contents.map((c) => (c as { role: string }).role), ["user", "model", "user"]);
});
