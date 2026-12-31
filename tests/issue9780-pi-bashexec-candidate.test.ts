// #9780 — pi's convertToLlm() renders a `bashExecution` entry as a USER
// message (core/messages.js → bashExecutionToText: "Ran `cmd`" + fenced
// output, plus the "(ctrl+o to expand)" marker), so the openai wire carries a
// user element the journal has no candidate for. The pool must emit one:
// otherwise every element after it shifts by one, the walk ends with a
// leftover candidate and the WHOLE turn rides without host msgids.
//
// Two halves matter, and both are mirrored from pi:
//   - excludeFromContext (`!!` prefix) → convertToLlm returns undefined →
//     no wire element → no candidate;
//   - a bashExecution is a user boundary → pi flushes orphaned tool calls
//     before it, exactly like a user message.
import assert from "node:assert/strict";
import { test } from "node:test";

import { laneMsgIdsForOpenAiWire } from "../src/agent/pi-msgids.js";

const mUser = (id: string, text: string) => ({ type: "message", id, message: { role: "user", content: text } });
const mAsst = (id: string, blocks: unknown[]) => ({ type: "message", id, message: { role: "assistant", content: blocks } });
const mBash = (id: string, command: string, extra: Record<string, unknown> = {}) => ({
    type: "message",
    id,
    message: {
        role: "bashExecution",
        command,
        output: "ok\n",
        exitCode: 0,
        cancelled: false,
        truncated: false,
        timestamp: 1798690000000,
        excludeFromContext: false,
        ...extra,
    },
});
const txt = (t: string) => ({ type: "text", text: t });
const call = (id: string) => ({ type: "toolCall", id, name: "bash", arguments: {} });
const bashWire = (command: string) => ({ role: "user", content: `Ran \`${command}\`\n\`\`\`\nok\n\`\`\`` });

test("#9780 openai: bashExecution gets a user candidate → ids align", () => {
    const branch = [mUser("u1", "q"), mBash("b2", "echo hi"), mUser("u3", "done")];
    const wire = [{ role: "user", content: "q" }, bashWire("echo hi"), { role: "user", content: "done" }];
    assert.deepEqual(laneMsgIdsForOpenAiWire(wire, branch), ["u1", "b2", "u3"]);
});

test("#9780 openai: excludeFromContext (`!!`) has no wire element → no candidate", () => {
    const branch = [mUser("u1", "q"), mBash("b2", "echo hidden", { excludeFromContext: true }), mUser("u3", "done")];
    const wire = [{ role: "user", content: "q" }, { role: "user", content: "done" }];
    assert.deepEqual(laneMsgIdsForOpenAiWire(wire, branch), ["u1", "u3"]);
});

test("#9780 openai: bashExecution is a user boundary — orphaned toolCall flushes before it", () => {
    // A turn killed while the tool call was in flight: pi synthesizes the
    // "No result provided" tool element, then renders the bash entry as user.
    const branch = [mUser("u1", "q"), mAsst("a2", [txt("running"), call("c1")]), mBash("b3", "echo hi"), mUser("u4", "done")];
    const wire = [
        { role: "user", content: "q" },
        { role: "assistant", content: "running", tool_calls: [{ id: "c1", type: "function", function: { name: "bash", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "c1", content: "No result provided" },
        bashWire("echo hi"),
        { role: "user", content: "done" },
    ];
    assert.deepEqual(laneMsgIdsForOpenAiWire(wire, branch), ["u1", "a2", "a2-sr0", "b3", "u4"]);
});
