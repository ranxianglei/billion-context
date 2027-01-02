// #9976: a latest user turn whose whole text is a nudge echo was spliced out
// by stripRawStage on every wire, leaving the request ending on an
// assistant/model turn. The latest user turn is live input (#5812): bili's
// real nudge injection appends outbound in lane-converters AFTER this inbound
// pass, so an echo-shaped latest user turn can only be client-supplied bytes
// and must fail open. Historical echoes still splice.
import test from "node:test";
import assert from "node:assert/strict";
import { stripRawStage } from "../src/marker/engine.ts";
import { MARKER_INTEGRITY_NOTE, MARKER_SILENCE_CLAUSE } from "../src/marker/anchors.ts";

const NUDGE_ECHO = "This is an efficiency nudge to compress early." + MARKER_INTEGRITY_NOTE;
const NUDGE_ECHO_SILENCE = "This is an efficiency nudge to compress early." + MARKER_INTEGRITY_NOTE + MARKER_SILENCE_CLAUSE;

type Wire = "anthropic" | "openai" | "google" | "responses";
const WIRES: Wire[] = ["anthropic", "openai", "google", "responses"];

function bodyWithHistory(wire: Wire, history: { role: "user" | "assistant"; content: string }[], latest: string): Record<string, unknown> {
    if (wire === "google") {
        return {
            contents: [
                ...history.map((m) => ({
                    role: m.role === "assistant" ? "model" : "user",
                    parts: [{ text: m.content }],
                })),
                { role: "user", parts: [{ text: latest }] },
            ],
        };
    }
    if (wire === "responses") {
        return {
            input: [
                ...history.map((m) => ({
                    type: "message",
                    role: m.role,
                    content: m.role === "assistant" ? [{ type: "output_text", text: m.content }] : m.content,
                })),
                { type: "message", role: "user", content: latest },
            ],
        };
    }
    return {
        messages: [...history.map((m) => ({ role: m.role, content: m.content })), { role: "user", content: latest }],
    };
}

function conversation(wire: Wire, body: Record<string, unknown>): unknown[] {
    if (wire === "google") return body.contents as unknown[];
    if (wire === "responses") return body.input as unknown[];
    return body.messages as unknown[];
}

function tailRole(wire: Wire, body: Record<string, unknown>): unknown {
    const last = conversation(wire, body).at(-1) as Record<string, unknown> | undefined;
    return last?.role;
}

test("engine: latest user turn that is a whole nudge echo fails open on every wire (#9976)", () => {
    for (const wire of WIRES) {
        for (const echo of [NUDGE_ECHO, NUDGE_ECHO_SILENCE]) {
            const body = bodyWithHistory(wire, [{ role: "user", content: "earlier q" }, { role: "assistant", content: "earlier a" }], echo);
            const before = conversation(wire, body).length;
            const counts = stripRawStage(body, wire);
            assert.equal(conversation(wire, body).length, before, `${wire}: latest nudge echo must not be spliced`);
            assert.equal(counts.nudges, 0, `${wire}: latest echo not counted as stripped`);
            assert.equal(tailRole(wire, body), "user", `${wire}: request still ends on the user turn`);
            assert.ok(JSON.stringify(body).includes("efficiency nudge"), `${wire}: echo bytes preserved`);
        }
    }
});

test("engine: historical nudge echo is still spliced on every wire (#9976 boundary)", () => {
    for (const wire of WIRES) {
        const body = bodyWithHistory(
            wire,
            [{ role: "user", content: NUDGE_ECHO }, { role: "assistant", content: "earlier a" }],
            "latest real question",
        );
        const before = conversation(wire, body).length;
        const counts = stripRawStage(body, wire);
        assert.equal(conversation(wire, body).length, before - 1, `${wire}: historical echo spliced`);
        assert.equal(counts.nudges, 1, `${wire}: historical echo counted`);
        const json = JSON.stringify(body);
        assert.ok(!json.includes("efficiency nudge"), `${wire}: historical echo gone`);
        assert.ok(json.includes("latest real question"), `${wire}: latest user turn survives`);
    }
});

test("engine: empty and non-echo latest user turns are unchanged (#9976 negative rows)", () => {
    for (const wire of WIRES) {
        const emptyBody = bodyWithHistory(wire, [{ role: "user", content: "q" }], "");
        const emptyCounts = stripRawStage(emptyBody, wire);
        assert.equal(emptyCounts.nudges, 0, `${wire}: empty latest turn untouched`);
        assert.equal(conversation(wire, emptyBody).length, 2, `${wire}: empty latest turn not spliced`);

        const proseBody = bodyWithHistory(wire, [{ role: "user", content: "q" }], "This is an efficiency nudge to compress early.");
        const proseCounts = stripRawStage(proseBody, wire);
        assert.equal(proseCounts.nudges, 0, `${wire}: non-echo prose untouched`);
        assert.ok(JSON.stringify(proseBody).includes("efficiency nudge"), `${wire}: non-echo prose preserved`);
    }
});

test("engine: assistant nudge echo still degrades to a space on anthropic/openai (#9976 boundary)", () => {
    for (const wire of ["anthropic", "openai"] as const) {
        const body = {
            messages: [
                { role: "assistant", content: NUDGE_ECHO, tool_calls: [{ id: "t1", function: { name: "compress", arguments: "{}" } }] },
                { role: "user", content: "latest real question" },
            ],
        };
        stripRawStage(body, wire);
        assert.equal((body.messages[0] as { content: string }).content, " ", `${wire}: assistant echo degrades to space`);
        assert.ok(Array.isArray((body.messages[0] as { tool_calls?: unknown }).tool_calls), `${wire}: tool_calls survive`);
    }
});
