// #9941: ACP panel stripping must never act on the LATEST user turn.
//
// The raw stage used to splice panel-shaped user messages BEFORE computing
// lastUserIdx (src/marker/engine.ts messages/responses walks) and without a
// latest-turn gate on the google walk. Two failures followed:
//   - a single-message request whose only user message was a panel had the
//     whole body emptied;
//   - splicing the latest user turn shifted lastUserIdx onto an OLDER user
//     message, which then took the #5812 fail-open branch and kept its stale
//     [acp-status] report body.
//
// The gate mirrors #5812/#9036: the latest user turn is live input and is
// never emptied; history panels and history status bodies still strip.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { createInitialState } from "acp-kernel";
import { buildStatusPanel } from "acp-kernel/panel";
import { buildVisibilityMarker } from "../src/loop/core.ts";
import { stripRawStage } from "../src/marker/engine.ts";

function realPanel(): string {
    return buildStatusPanel({
        version: "billion-context@0.1.64",
        tokenCount: 100000,
        systemPromptTokens: 0,
        state: createInitialState(),
        nudge: undefined,
        modelContextLimit: 200000,
    });
}

const PANEL_CACHE = "[acp-cache] grand ledger: 4.8% hit rate over 9 requests\n[/acp-cache]";
const PANEL_FALLBACK = "\u{1f4ca} ACP status\n  context: 12.3K / 200.0K (6.2%)\n  requests: 7";
const STATUS_BODY = buildVisibilityMarker(
    "acp_status",
    "ACTIVE SURFACE: 61% of window\nCONTEXT BREAKDOWN\n  raw history 38,412 tok",
).trim();

type Turn = { role: "user" | "assistant"; text: string };
type Wire = "anthropic" | "openai" | "responses" | "google";

function buildBody(wire: Wire, turns: Turn[]): Record<string, unknown> {
    if (wire === "anthropic" || wire === "openai") {
        return { messages: turns.map((t) => ({ role: t.role, content: t.text })) };
    }
    if (wire === "responses") {
        return { input: turns.map((t) => ({ type: "message", role: t.role, content: t.text })) };
    }
    return {
        contents: turns.map((t) => ({
            role: t.role === "assistant" ? "model" : "user",
            parts: [{ text: t.text }],
        })),
    };
}

function arrayOf(wire: Wire, body: Record<string, unknown>): unknown[] {
    if (wire === "anthropic" || wire === "openai") return body.messages as unknown[];
    if (wire === "responses") return body.input as unknown[];
    return body.contents as unknown[];
}

function textOf(wire: Wire, item: unknown): string {
    const rec = item as Record<string, unknown>;
    if (wire === "google") {
        const parts = rec.parts as Array<{ text?: string }>;
        return parts.map((p) => p.text ?? "").join("");
    }
    return typeof rec.content === "string" ? rec.content : JSON.stringify(rec.content);
}

const WIRES: Wire[] = ["anthropic", "openai", "responses", "google"];

describe("#9941 panel stripping latest-turn guard", () => {
    for (const wire of WIRES) {
        test(`${wire}: single latest user message carrying a panel is not emptied`, () => {
            const panel = realPanel();
            const body = buildBody(wire, [{ role: "user", text: panel }]);
            const counts = stripRawStage(body, wire);
            const arr = arrayOf(wire, body);
            assert.equal(arr.length, 1, "latest user message must survive");
            assert.equal(textOf(wire, arr[0]), panel, "panel bytes preserved verbatim");
            assert.equal(counts.panels, 0, "latest-turn panel is not counted as stripped");
        });

        test(`${wire}: history panel still strips, latest-turn panel survives`, () => {
            const body = buildBody(wire, [
                { role: "user", text: PANEL_CACHE },
                { role: "assistant", text: "ack" },
                { role: "user", text: PANEL_FALLBACK },
            ]);
            const counts = stripRawStage(body, wire);
            const arr = arrayOf(wire, body);
            assert.equal(counts.panels, 1, "history panel counted and stripped");
            assert.equal(arr.length, 2, "history panel message spliced, latest panel kept");
            assert.equal(textOf(wire, arr[1]), PANEL_FALLBACK, "latest user panel survives");
            assert.ok(!JSON.stringify(body).includes("[acp-cache]"), "history panel gone");
        });

        test(`${wire}: old [acp-status] body does not survive when latest turn is a panel`, () => {
            const panel = realPanel();
            const body = buildBody(wire, [
                { role: "user", text: STATUS_BODY },
                { role: "assistant", text: "ack" },
                { role: "user", text: panel },
            ]);
            const counts = stripRawStage(body, wire);
            const arr = arrayOf(wire, body);
            assert.equal(arr.length, 3, "no message spliced (no history panel, latest panel kept)");
            assert.equal(textOf(wire, arr[2]), panel, "latest user panel survives");
            assert.ok(counts.statusBodies >= 1, "history acp_status body consumed");
            const json = JSON.stringify(body);
            assert.ok(!json.includes("acp_status result:"), "old status head gone");
            assert.ok(!json.includes("ACTIVE SURFACE"), "old status body lines gone");
            assert.ok(!json.includes("[acp-status]"), "old status wrapper gone");
        });
    }

    test("google: role-less latest content carrying a panel is not emptied", () => {
        const panel = realPanel();
        const body = { contents: [{ parts: [{ text: panel }] }] };
        const counts = stripRawStage(body, "google");
        assert.equal(body.contents.length, 1, "role-less latest content must survive");
        assert.equal(body.contents[0].parts[0].text, panel, "panel bytes preserved verbatim");
        assert.equal(counts.panels, 0, "latest-turn panel is not counted as stripped");
    });

    test("google: role-less history panel still strips", () => {
        const body = {
            contents: [
                { parts: [{ text: PANEL_CACHE }] },
                { role: "model", parts: [{ text: "ack" }] },
                { parts: [{ text: PANEL_FALLBACK }] },
            ],
        };
        const counts = stripRawStage(body, "google");
        assert.equal(counts.panels, 1, "role-less history panel counted and stripped");
        assert.equal(body.contents.length, 2, "role-less history panel spliced, latest kept");
        assert.equal(body.contents[1].parts[0].text, PANEL_FALLBACK, "role-less latest panel survives");
        assert.ok(!JSON.stringify(body).includes("[acp-cache]"), "role-less history panel gone");
    });

    test("google: role-less latest content after a history panel survives while the history panel strips", () => {
        const body = {
            contents: [
                { role: "user", parts: [{ text: PANEL_CACHE }] },
                { role: "model", parts: [{ text: "ack" }] },
                { parts: [{ text: PANEL_FALLBACK }] },
            ],
        };
        const counts = stripRawStage(body, "google");
        assert.equal(counts.panels, 1);
        assert.equal(body.contents.length, 2);
        assert.equal(body.contents[1].parts[0].text, PANEL_FALLBACK);
    });

    test("google: explicit user/model role behavior is unchanged", () => {
        const latest = realPanel();
        const modelReply = "model reply";
        const body = {
            contents: [
                { role: "user", parts: [{ text: PANEL_CACHE }] },
                { role: "model", parts: [{ text: modelReply }] },
                { role: "user", parts: [{ text: latest }] },
            ],
        };
        const counts = stripRawStage(body, "google");
        assert.equal(counts.panels, 1, "only the explicit history user panel strips");
        assert.equal(body.contents.length, 2, "history user panel spliced, model + latest user kept");
        assert.equal(body.contents[0].role, "model");
        assert.equal(body.contents[0].parts[0].text, modelReply, "model reply untouched");
        assert.equal(body.contents[1].role, "user");
        assert.equal(body.contents[1].parts[0].text, latest, "latest user panel survives");
    });

    test("responses: latest type-less user panel item also survives", () => {
        const panel = realPanel();
        const body = { input: [{ role: "user", content: panel }] };
        const counts = stripRawStage(body, "responses");
        assert.equal(body.input.length, 1);
        assert.equal(body.input[0].content, panel);
        assert.equal(counts.panels, 0);
    });
});
