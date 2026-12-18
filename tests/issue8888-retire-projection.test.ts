/**
 * #8888 regression judge: the responses wire input is rebuilt DIRECTLY from
 * the server-side kernel view — the client "draft" (projection patch layer,
 * h_ vs r<rid> id split #8847, swap-regression surface #8858) is retired.
 *
 * These pins cover the fidelity the rebuild must keep now that
 * coreToResponses is the ONLY outbound path on this lane (the other three
 * protocols already rebuilt this way):
 *   T1  textIntact guard — a rewritten text (citation tag #8856, re-voicing,
 *       kernel edit) must not be overwritten by the stale raw sidecar.
 *   T2  distinct-items branch — a rewritten item rebases with its new text,
 *       identity kept; untouched siblings ride verbatim.
 *   T3  single-core image filter keeps the client's item identity.
 *   T4  custom_tool_call_output spread keeps id/status (raw-first discipline).
 *   T5  preamble (opaque protocol declarations) re-prepends at input[0..].
 *   T6  string input stays a string (#8354 contract).
 *   T7  plain structured tool outputs ride raw-first; the injected citation
 *       tag never leaks into a JSON payload.
 *   T8  single-core text edit keeps the client's item identity.
 *   T9  the sidecar survives the op-log JSON round-trip (swap turns are
 *       served from the record table — rebuildCoreFromLog).
 *   T10 the wrapper batches consecutive unbound cores as ONE run, so split
 *       multipart items re-merge into a single wire item (the flattening the
 *       one-at-a-time decode caused); bound carriers still ride by source.
 *   T11 distinct-items pairing keys on each item's FIRST core (an all-image
 *       item spans several cores): positional pairing re-laid user text over
 *       the "[image]" placeholder — silent text destruction (review P0-A).
 *   T12 compaction_trigger stays the FINAL input item (upstream 400, #280);
 *       head declarations lead, the trigger is re-appended, never prepended
 *       (review P0-B).
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
    responsesToCore,
    coreToResponses,
    type ResponseInputItem,
} from "../kernel/src/wire/responses.js";
import type { BiliMessage } from "../kernel/src/wire/bili-message.js";
import {
    rebuildResponsesInput,
    responsesToCoreWithToolImages,
    coreToResponsesWithToolImages,
} from "../src/responses-tool-output.js";
import { acpTag } from "../kernel/src/render-refs.js";

type Item = Record<string, unknown>;

describe("#8888: the kernel view is the one wire source (draft retired)", () => {
    it("T1 textIntact guard: a rewritten text is not overwritten by the stale raw item", () => {
        const body = {
            model: "gpt-5",
            input: [
                {
                    type: "message",
                    role: "user",
                    content: [
                        { type: "input_text", text: "hello world" },
                        { type: "input_image", image_url: "data:image/png;base64,AAAA" },
                    ],
                },
            ],
        };
        const p = responsesToCore(body);
        assert.equal(p.msgs.length, 2, "multipart item must split into text+image cores (#3642)");
        // record-time citation-tag stamping (#8856) rewrites the text view:
        const tagged = p.msgs.map((m) =>
            m.text === "hello world" ? { ...m, text: `${acpTag("m1", 12, "text")}\nhello world` } : m,
        );
        const out = coreToResponses(tagged);
        assert.equal(out.length, 1);
        const content = (out[0] as Item).content as { type: string; text?: string }[];
        assert.equal(content.length, 2);
        assert.equal(content[0]!.type, "input_text");
        // the kernel's text wins — the stale raw text must NOT resurrect:
        assert.equal(content[0]!.text, `${acpTag("m1", 12, "text")}\nhello world`);
        assert.equal(content[1]!.type, "input_image");
    });

    it("T2 distinct items: a rewritten item rebases, untouched siblings ride verbatim", () => {
        const body = {
            model: "gpt-5",
            input: [
                { type: "message", role: "user", content: "first" },
                { type: "message", role: "user", content: "second" },
            ],
        };
        const p = responsesToCore(body);
        assert.equal(p.msgs.length, 2);
        const rewritten = p.msgs.map((m) => (m.text === "first" ? { ...m, text: "FIRST (edited)" } : m));
        const out = coreToResponses(rewritten);
        assert.equal(out.length, 2);
        assert.equal((out[0] as Item).content, "FIRST (edited)");
        assert.deepEqual(out[1], body.input[1]);
    });

    it("T3 single-core image filter keeps the client's item identity", () => {
        const body = {
            model: "gpt-5",
            input: [
                {
                    type: "message",
                    role: "user",
                    id: "msg_keep",
                    status: "completed",
                    content: [
                        { type: "input_text", text: "fold me" },
                        { type: "input_image", image_url: "data:image/png;base64,AAAA" },
                    ],
                },
            ],
        };
        const p = responsesToCore(body);
        const [textCore, imageCore] = p.msgs;
        assert.ok(textCore && imageCore);
        const out = coreToResponses([imageCore!]);
        assert.equal(out.length, 1);
        assert.equal((out[0] as Item).id, "msg_keep");
        assert.equal((out[0] as Item).status, "completed");
        const content = (out[0] as Item).content as { type: string }[];
        assert.equal(content.length, 1, "folded text part resurrected?");
        assert.equal(content[0]!.type, "input_image");
    });

    it("T4 custom_tool_call_output spread keeps id/status", () => {
        const body = {
            model: "gpt-5",
            input: [
                { type: "custom_tool_call", call_id: "ctc_1", name: "shell", input: "ls" },
                { type: "custom_tool_call_output", call_id: "ctc_1", output: "done", id: "ctco_keep", status: "completed" },
            ],
        };
        const p = responsesToCore(body);
        const out = coreToResponses(p.msgs, p.customToolCallIds);
        assert.deepEqual(out[0], body.input[0], "custom_tool_call sidecar rides verbatim");
        assert.equal((out[1] as Item).id, "ctco_keep");
        assert.equal((out[1] as Item).status, "completed");
        assert.equal((out[1] as Item).output, "done");
    });

    it("T5 preamble re-prepends at input[0..]", () => {
        const body = {
            model: "gpt-5",
            input: [
                { type: "additional_tools", tools: [{ type: "search" }] } as unknown as ResponseInputItem,
                { type: "message", role: "user", content: "hi" },
            ],
        };
        const p = responsesToCore(body);
        assert.equal(p.preamble.length, 1);
        const rebuilt = rebuildResponsesInput(p, p.msgs) as ResponseInputItem[];
        assert.equal(rebuilt.length, 2);
        // the protocol declaration rides first, by reference (verbatim):
        assert.equal(rebuilt[0], body.input[0]);
        assert.deepEqual(rebuilt[1], body.input[1]);
    });

    it("T6 string input stays a string (#8354)", () => {
        const body = { model: "gpt-5", input: "plain string question" };
        const p = responsesToCore(body);
        assert.ok(p.stringInput, "string input must keep its #8354 contract");
        const unchanged = rebuildResponsesInput(p, p.msgs);
        assert.equal(unchanged, "plain string question", "untouched string must ride as the original");
        const edited = p.msgs.map((m) => ({ ...m, text: "edited question" }));
        assert.equal(rebuildResponsesInput(p, edited), "edited question");
    });

    it("T7 plain structured tool outputs ride raw-first; the tag never leaks into JSON", () => {
        const output = { content: [{ type: "input_text", text: "structured" }] };
        const body = {
            model: "gpt-5",
            input: [
                { type: "function_call", call_id: "c1", name: "get", arguments: "{}" },
                { type: "function_call_output", call_id: "c1", output, id: "fco_keep" },
            ],
        };
        const p = responsesToCore(body);
        // untouched: the original bytes ride (the JSON text view round-trips):
        assert.deepEqual(rebuildResponsesInput(p, p.msgs), body.input);
        // tag-injected view (#8523 text-plus-tool-result): the tag must not
        // leak into the wire payload — a JSON body with a tag line is invalid:
        const tagged = p.msgs.map((m) =>
            m.role === "tool" ? { ...m, text: `${acpTag("m2", 8, "text")}\n${m.text}` } : m,
        );
        assert.deepEqual(rebuildResponsesInput(p, tagged), body.input);
        // genuinely changed text: the new text rides, raw identity kept:
        const changed = p.msgs.map((m) => (m.role === "tool" ? { ...m, text: "replacement" } : m));
        const out = rebuildResponsesInput(p, changed) as ResponseInputItem[];
        assert.equal((out[1] as Item).id, "fco_keep");
        assert.equal((out[1] as Item).output, "replacement");
    });

    it("T8 single-core text edit keeps the client's item identity", () => {
        const body = {
            model: "gpt-5",
            input: [{ type: "message", role: "user", id: "u_keep", status: "completed", content: "hello" }],
        };
        const p = responsesToCore(body);
        const edited = p.msgs.map((m) => ({ ...m, text: "hello (edited)" }));
        const out = coreToResponses(edited);
        assert.equal(out.length, 1);
        assert.equal((out[0] as Item).id, "u_keep");
        assert.equal((out[0] as Item).status, "completed");
        assert.equal((out[0] as Item).content, "hello (edited)");
    });

    it("T9 the sidecar survives the op-log JSON round-trip (swap turns served from the record table)", () => {
        const body = {
            model: "gpt-5",
            input: [
                {
                    type: "message",
                    role: "user",
                    content: [
                        { type: "input_text", text: "see" },
                        { type: "input_image", image_url: "data:image/png;base64,AAAA" },
                    ],
                },
                { type: "function_call", call_id: "c9", name: "f", arguments: "{}" },
                { type: "function_call_output", call_id: "c9", output: "out" },
            ],
        };
        const p = responsesToCore(body);
        // the record path serializes the core view to JSON (egress-record.ts)
        // and rebuildCoreFromLog parses it back on swap turns:
        const roundTripped = JSON.parse(JSON.stringify(p.msgs)) as BiliMessage[];
        assert.deepEqual(coreToResponses(roundTripped), coreToResponses(p.msgs));
        assert.ok(
            JSON.stringify(coreToResponses(roundTripped)).includes("input_image"),
            "image lost across the op-log round-trip",
        );
    });

    it("T10 the wrapper batches consecutive cores: split items re-merge, bound carriers ride by source", () => {
        const body = {
            model: "gpt-5",
            input: [
                {
                    type: "message",
                    role: "user",
                    content: [
                        { type: "input_text", text: "a" },
                        { type: "input_image", image_url: "data:image/png;base64,AAAA" },
                    ],
                },
                { type: "message", role: "assistant", content: "mid" },
                { type: "message", role: "user", content: "tail" },
            ],
        };
        // plain kernel decode (no part bindings): consecutive unbound cores
        // must be handed to the codec AS ONE RUN — the split item re-merges:
        const p = responsesToCore(body);
        const out = coreToResponsesWithToolImages(p.msgs, p.customToolCallIds);
        assert.equal(out.length, 3, "split item must re-merge into ONE wire item, not flatten");
        const first = (out[0] as Item).content as { type: string }[];
        assert.ok(Array.isArray(first), "merged item lost its parts array");
        assert.equal(first.length, 2);
        assert.equal(first[0]!.type, "input_text");
        assert.equal(first[1]!.type, "input_image");
        // bound decode (part bindings): the untouched carrier rides by source:
        const bound = responsesToCoreWithToolImages(body);
        const out2 = rebuildResponsesInput(bound, bound.msgs) as ResponseInputItem[];
        assert.equal(out2.length, 3);
        assert.equal(out2[0], body.input[0], "untouched bound carrier must ride the source by reference");
    });

    it("T11 distinct-items pairing keys on each item's FIRST core, not run position (review P0-A)", () => {
        // An all-image multipart item spans several cores but contributes ONE
        // distinct item. Positional pairing matched the NEXT item's rewrite
        // check against this item's "[image]" placeholder core and re-laid
        // the user's question over the placeholder — silent text destruction.
        const png = "data:image/png;base64,AAAA";
        const body = {
            model: "gpt-5",
            input: [
                {
                    type: "message",
                    role: "user",
                    content: [
                        { type: "input_image", image_url: png },
                        { type: "input_image", image_url: png },
                    ],
                },
                { type: "message", role: "user", content: "what do you see?" },
                { type: "message", role: "assistant", content: "two pngs" },
                { type: "message", role: "user", content: "thanks" },
            ],
        };
        const p = responsesToCore(body);
        const rebuilt = rebuildResponsesInput(p, p.msgs) as ResponseInputItem[];
        const serialized = JSON.stringify(rebuilt);
        assert.ok(serialized.includes("what do you see?"), "the user's question must survive the rebuild");
        assert.ok(serialized.includes("thanks"), "the trailing user turn must survive");
        for (const item of rebuilt) {
            assert.notEqual((item as Item).content, "[image]", "no item may be re-laid over the image placeholder");
        }
    });

    it("T12 compaction_trigger stays the FINAL input item; head declarations lead (review P0-B)", () => {
        // The upstream rejects a forwarded body whose trigger is not last
        // (400 "The 'compaction_trigger' item must be the final input item.",
        // #280 — tests/compaction-trigger-finality.test.ts). The rebuild must
        // append it after the history, never prepend it with the head
        // declarations. Reachable on the codex-compact pass mode and on the
        // intercept gate's low-water path (the body is forwarded, not forged).
        const body = {
            model: "gpt-5",
            input: [
                { type: "additional_tools", tools: [{ type: "search" }] } as unknown as ResponseInputItem,
                { type: "message", role: "user", content: "compact me" },
                { type: "compaction_trigger" } as unknown as ResponseInputItem,
            ],
        };
        const p = responsesToCore(body);
        assert.equal(p.preamble.length, 2, "declaration + trigger both land in the preamble bucket");
        const rebuilt = rebuildResponsesInput(p, p.msgs) as ResponseInputItem[];
        assert.equal(rebuilt[0]!.type, "additional_tools", "head declarations lead");
        assert.equal(rebuilt[rebuilt.length - 1]!.type, "compaction_trigger", "the trigger must be the final input item");
        assert.ok(
            rebuilt.some((item) => (item as Item).content === "compact me"),
            "history survives between them",
        );
    });
});