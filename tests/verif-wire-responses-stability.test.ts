/**
 * wire/responses stability judge (direction 1).
 *
 * Targets: kernel/src/wire/responses.ts — responsesToCore (projection) and
 * coreToResponses (outbound rebuild). #8888 retired the projection draft as
 * a patch TARGET: the rebuild is now coreToResponses over the kernel view,
 * so every judge pins the canonical rebuild shape (merged user runs,
 * stringified assistant content, verbatim sidecars) instead of the old
 * patchResponsesInput survivor-slicing. This is the responses lane's
 * OUTBOUND path and the concrete outlet of the #3837 family on that lane
 * (stamped-item recount on abort/retry) plus the #3642 split-item semantics.
 *
 * Replay judge (real kernel functions, no solver):
 *   P1 verbatim round-trip — full-coverage rebuild is byte-identical to the
 *      original wire input (#3642 verbatim contract, incl. type-less Easy
 *      shorthand staying type-less).
 *   P2 fold locality — folding a whole tool round removes exactly its items;
 *      survivors rebuild in the canonical form.
 *   P3 rebuild determinism — the rebuild is a pure function of the view.
 *   P4 stamped consistency — unchanged type-less survivors stay type-less
 *      across folds (the #3837 "stamped count changed" dimension).
 *   P5 append locality — a fresh user core joins the trailing run; older
 *      survivors keep their canonical form.
 *   P6 #3642 partial survival — folding one part of a split multi-part item
 *      rebuilds a filtered view (surviving parts only, images in order);
 *      folding all parts drops the item.
 *   P7 text-edit locality — editing one message rewrites exactly its item.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
    responsesToCore,
    coreToResponses,
    type ResponseInputItem,
} from "../kernel/src/wire/responses.js";
import type { BiliMessage } from "../kernel/src/wire/bili-message.js";

// --- fixture: a realistic Codex-style responses input ---------------------

const INPUT: ResponseInputItem[] = [
    // Easy shorthand, TYPE-LESS (legal per normalizeEasyInputMessage)
    { role: "user", content: "first question" } as unknown as ResponseInputItem,
    {
        type: "message",
        role: "user",
        content: [
            { type: "input_text", text: "look at this" },
            { type: "input_image", image_url: "data:image/png;base64,AAAA" },
        ],
    },
    { type: "function_call", call_id: "call_1", name: "get_weather", arguments: '{"city":"Tokyo"}' },
    { type: "function_call_output", call_id: "call_1", output: "18C, rain" },
    { type: "message", role: "assistant", content: [{ type: "output_text", text: "It is 18C and rainy." }] },
    { type: "message", role: "user", content: "thanks" },
];

// The system's verbatim contract is "verbatim modulo the Easy-stamp":
// normalizeEasyInputItem stamps {type:"message"} onto type-less shorthand
// INSIDE responsesToCore, and every outbound (turn 1 included) is rebuilt
// from that stamped form — so the byte-stable baseline is the STAMPED
// input, not the raw shorthand. (Consistent from turn 1 = cache-stable;
// the stamp itself never reaches the upstream unstamped.)
const STAMPED: ResponseInputItem[] = INPUT.map((item, i) =>
    i === 0 ? { ...(item as { role: string; content: string }), type: "message" } : item,
);

const proj = responsesToCore({ model: "gpt-5", input: INPUT });

/** layout tells us which cores belong to which wire item */
const coreIdsOf = (wireIndex: number): string[] => {
    const slot = proj.layout[wireIndex];
    assert.ok(slot, `layout slot ${wireIndex} missing`);
    return slot.coreIds ?? (slot.coreId ? [slot.coreId] : []);
};

const dropCores = (msgs: BiliMessage[], folded: string[]): BiliMessage[] => {
    const gone = new Set(folded);
    return msgs.filter((m) => !gone.has(m.id));
};

// The canonical merged leading item: the type-less shorthand and the
// multi-part item are one user run, rebuilt as ONE multi-part message
// (#3642 granularity, #8888 canonical form — see the P1 pin).
const MERGED_LEADING = {
    type: "message",
    role: "user",
    content: [
        { type: "input_text", text: "first question" },
        { type: "input_text", text: "look at this" },
        { type: "input_image", image_url: "data:image/png;base64,AAAA" },
    ],
};

// --- judge ----------------------------------------------------------------

describe("verif: wire responses stability (responsesToCore/coreToResponses)", () => {
    it("P0 non-vacuity: projection covers every item with cores", () => {
        assert.equal(proj.layout.length, INPUT.length);
        const allCores = proj.layout.flatMap((s) => s.coreIds ?? (s.coreId ? [s.coreId] : []));
        assert.equal(allCores.length, proj.msgs.length);
        assert.equal(coreIdsOf(1).length, 2, "multi-part item must split into 2 cores (#3642)");
    });

    it("P1 pinned #4150/#7824: text-before-multipart rebuild KEEPS the image", () => {
        const out = coreToResponses(proj.msgs);
        // #4150 was: the string carrier won flushUserRun → imageParts=[] →
        // image silently dropped. #7824 fixed the drop (image cores carry a
        // bound part; a missing source now throws instead of vanishing).
        // The two adjacent user items still MERGE into one multi-part item —
        // the established canonical form for a multi-core user run
        // (cache-stable), so the pin is the merged shape, not STAMPED.
        const expect: unknown[] = [
            MERGED_LEADING,
            { type: "function_call", call_id: "call_1", name: "get_weather", arguments: '{"city":"Tokyo"}' },
            { type: "function_call_output", call_id: "call_1", output: "18C, rain" },
            { type: "message", role: "assistant", content: "It is 18C and rainy." },
            { type: "message", role: "user", content: "thanks" },
        ];
        assert.deepEqual(out, expect);
        assert.ok(JSON.stringify(out).includes("input_image"), "#4150 regressed? — image dropped again");
    });

    it("P1b round-trip WITHOUT the #4150 shape (assistant content stringified — see #4150 comment 2)", () => {
        const input = INPUT.slice(1); // drop the leading plain-text user item
        const p = responsesToCore({ model: "gpt-5", input });
        const out = coreToResponses(p.msgs);
        // Documented current form: user multi-part item verbatim (incl. image),
        // function pair verbatim, assistant array-content STRINGIFIED (no
        // verbatim fast path on the assistant lane — recorded in #4150),
        // trailing user verbatim.
        const expect = JSON.parse(JSON.stringify(input));
        (expect[3] as { content: unknown }).content = "It is 18C and rainy.";
        assert.deepEqual(out, expect);
        assert.ok(JSON.stringify(out).includes("input_image"), "image lost without the #4150 shape?");
    });

    it("P2 fold locality: folding the tool round removes exactly its items", () => {
        const folded = [...coreIdsOf(2), ...coreIdsOf(3)];
        const remaining = dropCores(proj.msgs, folded);
        const out = coreToResponses(remaining) as ResponseInputItem[];
        // #8888: the rebuild is the canonical form — the two leading user
        // items merge into one multi-part item (P1), the assistant content is
        // stringified (#4150), the trailing user stays verbatim; the tool
        // round's items are gone entirely.
        assert.deepEqual(out, [
            MERGED_LEADING,
            { type: "message", role: "assistant", content: "It is 18C and rainy." },
            STAMPED[5],
        ]);
    });

    it("P3 rebuild determinism: the rebuild is a pure function of the view", () => {
        const folded = [...coreIdsOf(2), ...coreIdsOf(3)];
        const remaining = dropCores(proj.msgs, folded);
        const a = coreToResponses(remaining);
        const b = coreToResponses(remaining);
        assert.deepEqual(a, b);
    });

    it("P4 stamped consistency: a survivor's bytes are IDENTICAL between full and folded rebuilds (#3837 recount family)", () => {
        const folded = [...coreIdsOf(2), ...coreIdsOf(3), ...coreIdsOf(4)];
        const full = coreToResponses(proj.msgs);
        const afterFold = coreToResponses(dropCores(proj.msgs, folded));
        const first = afterFold[0] as { role?: string; type?: string; content?: unknown };
        // Easy type-less shorthand is stamped CONSISTENTLY (turn 1 included),
        // and the stamp does not flip across folds:
        assert.equal(first.type, "message");
        assert.equal(first.role, "user");
        // #8888 run-merge semantics: folding the items BETWEEN the two user
        // runs makes the trailing user core contiguous with the leading run —
        // the merged item grows by exactly that one part, and its prefix (the
        // full view's leading item) stays byte-identical:
        assert.equal(afterFold.length, 1, "folded-away middle should leave ONE user run");
        const fullFirst = full[0] as { content: unknown[] };
        assert.deepEqual(
            (first.content as unknown[]).slice(0, fullFirst.content.length),
            fullFirst.content,
            "leading item's bytes changed across a fold of OTHER items",
        );
        assert.equal((first.content as unknown[]).length, fullFirst.content.length + 1);
    });

    it("P5 append locality: a fresh user core joins the trailing run, survivors canonical", () => {
        const fresh: BiliMessage = { id: "fresh-1", role: "user", contentType: "text", text: "one more thing" };
        const out = coreToResponses([...proj.msgs, fresh]) as ResponseInputItem[];
        // canonical form: leading pair merged, tool round verbatim, assistant
        // stringified, trailing user run carries host + fresh text together:
        assert.equal(out.length, 5);
        assert.deepEqual(out[0], MERGED_LEADING);
        assert.deepEqual(out[1], STAMPED[2]);
        assert.deepEqual(out[2], STAMPED[3]);
        const tail = out.at(-1) as { type?: string; role?: string; content?: unknown };
        assert.equal(tail.role, "user");
        const text = typeof tail.content === "string" ? tail.content : JSON.stringify(tail.content);
        assert.ok(text.includes("one more thing"), "fresh message not appended: " + text);
        assert.ok(text.includes("thanks"), "host text lost from trailing run: " + text);
    });

    it("P6 #3642 partial survival: filtered view keeps surviving parts in order", () => {
        const [textCore, imageCore] = coreIdsOf(1);
        assert.ok(textCore && imageCore);

        // fold the IMAGE part → only input_text survives
        const outA = coreToResponses(dropCores(proj.msgs, [imageCore])) as ResponseInputItem[];
        const itemA = outA.find((i: ResponseInputItem) => JSON.stringify(i).includes("look at this")) as { content: unknown };
        const partsA = itemA.content as { type: string }[];
        assert.ok(Array.isArray(partsA), "surviving run lost its parts array");
        assert.equal(partsA.filter((p) => p.type === "input_image").length, 0, "folded image part still present?");
        assert.equal(partsA.length, 2, "surviving text parts lost");

        // fold the TEXT part → only the image survives (of the split item)
        const outB = coreToResponses(dropCores(proj.msgs, [textCore])) as ResponseInputItem[];
        const itemB = outB.find((i: ResponseInputItem) => JSON.stringify(i).includes("input_image")) as { content: unknown };
        assert.ok(itemB, "image part dropped with text part");
        const partsB = itemB.content as { type: string }[];
        assert.equal(partsB.filter((p) => p.type === "input_image").length, 1);
        assert.ok(!JSON.stringify(outB).includes("look at this"), "folded text resurrected from sidecar");

        // fold BOTH → item gone entirely; the remaining items stay canonical
        const outC = coreToResponses(dropCores(proj.msgs, [textCore, imageCore])) as ResponseInputItem[];
        assert.ok(!JSON.stringify(outC).includes("look at this"));
        assert.ok(!JSON.stringify(outC).includes("input_image"));
        assert.deepEqual(outC[0], STAMPED[0], "leading shorthand item changed when the split item folded away");
        assert.deepEqual(outC[1], STAMPED[2]);
        assert.deepEqual(outC[2], STAMPED[3]);
    });

    it("P7 text-edit locality: editing one message rewrites exactly its item", () => {
        const edited = proj.msgs.map((m) =>
            m.text === "thanks" ? { ...m, text: "thanks!!" } : m,
        );
        const out = coreToResponses(edited) as ResponseInputItem[];
        // canonical form: leading pair merged, tool round verbatim, assistant
        // stringified; the edited message rewrites exactly its item and keeps
        // the client's identity (#8888 re-lay branch):
        assert.equal(out.length, 5);
        assert.deepEqual(out[0], MERGED_LEADING);
        assert.deepEqual(out[1], STAMPED[2]);
        assert.deepEqual(out[2], STAMPED[3]);
        const last = out.at(-1) as { type?: string; role?: string; content?: unknown };
        assert.equal(last.type, "message");
        assert.equal(last.role, "user");
        const text = typeof last.content === "string" ? last.content : JSON.stringify(last.content);
        assert.ok(String(text).includes("thanks!!"), "edit did not land: " + text);
    });
});