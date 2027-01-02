// #8712 — pi's openai-completions converter appends a synthetic user message
// carrying the images of a tool result (`Attached image(s) from tool result:`)
// on vision models. It has no journal entry; the walker used to bail the whole
// turn to no-ids (host msgids lost, prefix cache re-mint).
import assert from "node:assert/strict";
import { test } from "node:test";

import { laneMsgIdsForOpenAiWire } from "../src/agent/pi-msgids.js";

const mUser = (id: string, text: string) => ({ type: "message", id, message: { role: "user", content: text } });
const mAsst = (id: string, blocks: unknown[]) => ({ type: "message", id, message: { role: "assistant", content: blocks } });
const mToolImage = (id: string, callId: string) => ({
    type: "message",
    id,
    message: {
        role: "toolResult",
        toolCallId: callId,
        content: [
            { type: "text", text: "ok" },
            { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" },
        ],
    },
});
const carrier = {
    role: "user",
    content: [
        { type: "text", text: "Attached image(s) from tool result:" },
        { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } },
    ],
};

test("#8712 openai: synthetic image carrier after a tool element stamps a stable derived id", () => {
    const branch = [
        mUser("u1", "q"),
        mAsst("a2", [{ type: "toolCall", id: "c1", name: "read", arguments: {} }]),
        mToolImage("t3", "c1"),
    ];
    const wire = [
        { role: "user", content: "q" },
        { role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "c1", content: "(see attached image)" },
        carrier,
    ];
    const ids = laneMsgIdsForOpenAiWire(wire, branch);
    assert.ok(ids !== undefined);
    assert.deepEqual(ids.slice(0, 3), ["u1", "a2", "t3"]);
    assert.match(ids[3], /^bilisrv-[0-9a-f]{24}$/);
    assert.deepEqual(laneMsgIdsForOpenAiWire(wire, branch), ids);
});
