import assert from "node:assert";
import test from "node:test";

process.env.NODE_ENV = "test";

import { dropWhitespaceResponsesMessages, dropWhitespaceResponsesMessageIndices, shrinkParallelMsgIds, normalizeResponsesMessageItems } from "../src/loop/adapter-responses.ts";

function msg(role: string, text: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
    return { type: "message", role, content: [{ type: "output_text", text }], ...extra };
}

test("drops whitespace-only user/assistant message items, keeps everything else", () => {
    const input: unknown[] = [
        { type: "message", role: "developer", content: "system prompt" },
        { role: "user", content: "介绍" }, // omp omits the type field on user items
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "\n\n" }] },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "\n" }] },
        { type: "function_call", name: "read", call_id: "call_1", arguments: "{}" },
        { type: "function_call_output", call_id: "call_1", output: "ok" },
        { type: "reasoning", summary: [] },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "real answer" }] },
        { type: "message", role: "user", content: [{ type: "input_text", text: "  \n\t" }] },
    ];
    const dropped = dropWhitespaceResponsesMessages(input);
    assert.equal(dropped, 3);
    assert.equal(input.length, 6);
    assert.deepEqual(input.map((i) => (i as Record<string, unknown>).type), [
        "message",
        undefined,
        "function_call",
        "function_call_output",
        "reasoning",
        "message",
    ]);
    // the kept user item (no type field) survives with its content intact
    assert.equal((input[1] as Record<string, unknown>).content, "介绍");
});

test("keeps messages with any non-whitespace text, even mostly blank", () => {
    const tag = (tokens: string, ref: string): string => `\x3cacp dir="req" tokens="${tokens}" type="text"\x3e${ref}\x3c/acp\x3e`;
    const input: unknown[] = [
        msg("assistant", "\n\nx"),
        msg("assistant", `\n\n${tag("1", "m00004")}\n\n`), // tag over nothing: replayed empty
        msg("assistant", `  ${tag("1", "m00005")}  `), // self-closing form
        msg("assistant", `${tag("377", "m00002")}\n\n\nreal body text`), // tag over content: keep
        { type: "message", role: "assistant", content: "  " },
    ];
    const dropped = dropWhitespaceResponsesMessages(input);
    assert.equal(dropped, 3);
    assert.equal(input.length, 2);
    const kept = (input[1] as { content: Array<{ text: string }> }).content[0].text;
    assert.match(kept, /real body text/);
});

test("string content counts; empty string drops, developer/system roles never drop", () => {
    const input: unknown[] = [
        { type: "message", role: "user", content: "" },
        { type: "message", role: "developer", content: "   " },
        { type: "message", role: "system", content: "" },
    ];
    const dropped = dropWhitespaceResponsesMessages(input);
    assert.equal(dropped, 1);
    assert.equal(input.length, 2);
    assert.equal((input[0] as Record<string, unknown>).role, "developer");
});

test("non-array input tolerated; message with non-text parts kept", () => {
    assert.equal(dropWhitespaceResponsesMessages(undefined), 0);
    assert.equal(dropWhitespaceResponsesMessages("full text"), 0);
    const input: unknown[] = [
        { type: "message", role: "assistant", content: [{ type: "output_text", text: " " }, { type: "refusal", refusal: "no" }] },
    ];
    assert.equal(dropWhitespaceResponsesMessages(input), 0);
    assert.equal(input.length, 1);
});

test("dropWhitespaceResponsesMessages preserves items with malformed non-object content parts", () => {
    const input = [
        { role: "assistant", content: [{ type: "output_text", text: "\n\n" }, 42] },
        { role: "assistant", content: [{ type: "output_text", text: "real" }] },
    ];
    const dropped = dropWhitespaceResponsesMessages(input);
    assert.equal(dropped, 0, "malformed part makes emptiness unknowable — item preserved");
    assert.equal(input.length, 2, "nothing removed");
});

// #247 test companion: omp sends user items without the spec-required "type"
// field; the kernel projection switches on item.type and silently drops them.
test("normalizeResponsesMessageItems stamps type:message on type-less role items", () => {
    const input: any[] = [
        { role: "user", content: [{ type: "input_text", text: "hello" }] },
        { type: "message", role: "user", content: [{ type: "input_text", text: "typed" }] },
        { role: "assistant", content: [{ type: "output_text", text: "reply" }] },
        { role: "system", content: "no content field" },
        { type: "function_call", call_id: "c1", name: "f", arguments: "{}" },
        "plain string",
    ];
    const typed = normalizeResponsesMessageItems(input);
    assert.equal(typed, 2);
    assert.equal(input[0].type, "message");
    assert.equal(input[1].type, "message");
    assert.equal(input[2].type, "message");
    assert.equal(input[3].type, undefined);
    assert.equal(input[4].type, "function_call");
    assert.equal(typeof input[5], "string");
    // non-array tolerated
    assert.equal(normalizeResponsesMessageItems(null), 0);
});

// Gate 2026-12-07 (wire lane t4): a whitespace-only item dropped mid-input
// left the parallel msgid envelope one element LONGER than the wire items, so
// runStage0's FULL-form check (declaredIds.length === msgs.length) misread the
// request as a TAIL delta — every id after the hole mis-pinned and the fold
// anchor row lost its identity (the summary carrier then retired: 0 of 12
// markers in the outbound body). The indices variant + shrinkParallelMsgIds
// keep the two arrays in lockstep.
test("dropWhitespaceResponsesMessageIndices reports ascending dropped positions WITHOUT mutating", () => {
    const input: unknown[] = [
        msg("assistant", "echo markers"),
        msg("assistant", "12 markers, DONE."),
        msg("assistant", ""),
        msg("user", "  \n\t"),
        msg("user", "q3"),
    ];
    const snapshot = JSON.stringify(input);
    const dropped = dropWhitespaceResponsesMessageIndices(input);
    assert.deepEqual(dropped, [2, 3], "the two whitespace items, ascending");
    assert.equal(JSON.stringify(input), snapshot, "the caller's array is untouched — the shrink decision belongs to the caller");
    assert.deepEqual(dropWhitespaceResponsesMessageIndices(undefined), []);
    assert.deepEqual(dropWhitespaceResponsesMessageIndices("full text"), []);
});

test("shrinkParallelMsgIds removes exactly the dropped positions and keeps the rest positional", () => {
    assert.deepEqual(shrinkParallelMsgIds(["a", "b", "c", "d"], [1, 3]), ["a", "c"]);
    assert.deepEqual(shrinkParallelMsgIds(["a", "b", "c"], []), ["a", "b", "c"]);
    const ids = ["id-echo", "id-done", "id-empty", "id-blank", "id-q3"];
    const input: unknown[] = [
        msg("assistant", "echo markers"),
        msg("assistant", "12 markers, DONE."),
        msg("assistant", ""),
        msg("user", "\n"),
        msg("user", "q3"),
    ];
    const dropped = dropWhitespaceResponsesMessageIndices(input);
    for (let i = dropped.length - 1; i >= 0; i--) input.splice(dropped[i], 1);
    const filtered = shrinkParallelMsgIds(ids, dropped);
    // The FULL-form invariant: ids and items stay the same length, so
    // runStage0 keeps classifying the request FULL and applyMsgIdPin keeps
    // binding id↔item positionally — no drift past the hole.
    assert.equal(filtered.length, input.length, "the id envelope shrinks in lockstep with the items");
    assert.deepEqual(filtered, ["id-echo", "id-done", "id-q3"]);
});
