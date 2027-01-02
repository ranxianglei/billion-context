// #9924: the latest-user-turn fail-open branch (#5812) in stripTextSlot
// returned the raw input `text`, discarding the #9036 anchor strip already
// performed above it. A `<bili-anchor>` riding in the latest user message
// (anchor + marker-only line, the slot then collapses to whitespace) survived
// outbound. The anchor is a bili wire artifact, not user data (#9036 "到不了
// 模型" is unconditional), while the pasted marker line itself stays protected
// by the #5812 fail-open.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { renderAnchorTag } from "../src/server/egress-anchor.ts";
import { stripRawStage } from "../src/marker/engine.ts";

const MARKER = "\u{1F4E6} [ACP] Compressed m1\u2013m2";

describe("#9924 latest-user anchor strip", () => {
    test("latest user turn: anchor + marker-only loses the anchor, marker line stays (#5812 fail-open)", () => {
        const body = {
            messages: [
                { role: "user", content: "old question" },
                { role: "assistant", content: "old answer" },
                { role: "user", content: `${renderAnchorTag(7)}\n${MARKER}` },
            ],
        };
        const counts = stripRawStage(body, "anthropic");
        const latest = body.messages[2].content;
        assert.equal(latest.includes("bili-anchor"), false, "anchor must not survive in the latest user message");
        assert.equal(latest, `\n${MARKER}`, "pasted marker-shaped line restored verbatim minus the anchor");
        assert.equal(counts.markerLines, 0, "fail-open slot counts nothing as stripped");
    });

    test("non-latest user turn: same content strips anchor AND marker line", () => {
        const body = {
            messages: [
                { role: "user", content: `${renderAnchorTag(7)}\n${MARKER}` },
                { role: "assistant", content: "reply" },
                { role: "user", content: "current live question" },
            ],
        };
        const counts = stripRawStage(body, "anthropic");
        const older = body.messages[0].content;
        assert.equal(older.includes("bili-anchor"), false, "anchor stripped");
        assert.equal(older.includes("[ACP]"), false, "marker line stripped from resent history");
        assert.equal(counts.markerLines, 1, "non-latest slot counted as stripped");
    });

    test("latest user turn with prose: anchor and marker line both stripped (no collapse)", () => {
        const body = {
            messages: [{ role: "user", content: `${renderAnchorTag(7)}\n${MARKER}\nplease fix the build` }],
        };
        const counts = stripRawStage(body, "anthropic");
        const latest = body.messages[0].content;
        assert.equal(latest.includes("bili-anchor"), false, "anchor stripped");
        assert.equal(latest.includes("[ACP]"), false, "marker line stripped when prose remains");
        assert.equal(latest.trim(), "please fix the build", "user prose preserved");
        assert.equal(counts.markerLines, 1);
    });

    test("latest user turn marker-only without anchor: original bytes restored (#5812 unchanged)", () => {
        const text = MARKER;
        const body = { messages: [{ role: "user", content: text }] };
        const counts = stripRawStage(body, "anthropic");
        assert.equal(body.messages[0].content, text, "pasted marker-shaped user content is not eaten");
        assert.equal(counts.markerLines, 0);
    });

    test("latest user turn plain prose untouched", () => {
        const body = { messages: [{ role: "user", content: "just a normal question" }] };
        stripRawStage(body, "anthropic");
        assert.equal(body.messages[0].content, "just a normal question");
    });

    test("latest user turn look-alike anchor stays byte-intact", () => {
        const look = `\x3cbili-anchor rid="7" extra="1"\x3e\x3c/bili-anchor\x3e`;
        const body = { messages: [{ role: "user", content: look }] };
        stripRawStage(body, "anthropic");
        assert.equal(body.messages[0].content, look, "non-rendered anchor look-alike is user data");
    });

    test("responses wire: latest user message anchor + marker-only also loses the anchor", () => {
        const body = {
            input: [
                { type: "message", role: "user", content: "old" },
                { type: "message", role: "assistant", content: "answer" },
                { type: "message", role: "user", content: `${renderAnchorTag(9)}\n${MARKER}` },
            ],
        };
        stripRawStage(body, "responses");
        const latest = body.input[2].content;
        assert.equal(latest.includes("bili-anchor"), false, "responses latest user anchor stripped");
        assert.equal(latest, `\n${MARKER}`, "responses marker line restored verbatim minus the anchor");
    });

    test("google wire: latest user part anchor + marker-only also loses the anchor", () => {
        const body = {
            contents: [
                { role: "user", parts: [{ text: "old" }] },
                { role: "model", parts: [{ text: "answer" }] },
                { role: "user", parts: [{ text: `${renderAnchorTag(9)}\n${MARKER}` }] },
            ],
        };
        stripRawStage(body, "google");
        const latest = body.contents[2].parts[0].text;
        assert.equal(latest.includes("bili-anchor"), false, "google latest user anchor stripped");
        assert.equal(latest, `\n${MARKER}`, "google marker line restored verbatim minus the anchor");
    });
});
