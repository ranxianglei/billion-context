import assert from "node:assert/strict";
import test from "node:test";
import {
    responsesToCoreWithToolImages as responsesToCore,
    patchResponsesInputWithToolImages as patchResponsesInput,
    coreToResponsesWithToolImages as coreToResponses,
    restampProjectionRids,
} from "../src/responses-tool-output.ts";
import type { BiliMessage, ResponseInputItem } from "acp-kernel/wire";

process.env.NODE_ENV = "test";

// #9493 — under the egress plane the codec mints every core row "" (#8949) and
// the host stamps r<rid> AFTER conversion. Everything that joins the projection
// back to kernel rows on core id (patchResponsesInput's sourceById/nextById,
// boundProjection's sources map) then misses on every row and the wire DUPLICATES
// every layout slot — the phantom copies. restampProjectionRids re-keys the
// projection's identity to the stamped space using the spine's 1:1 positional
// correspondence; these tests pin that contract (and that eg-off is untouched).

function multipartBody(): { input: ResponseInputItem[] } {
    return { input: [{ type: "message", role: "user", content: [
        { type: "input_text", text: "look" },
        { type: "input_image", image_url: "data:image/png;base64,AAAA", detail: "high" },
        { type: "input_image", image_url: "data:image/png;base64,BBBB", detail: "low" },
    ] }] };
}

// Simulate the host ingress stamp (ingressEgressRows): the kernel sees r<rid>.
function simulateStamp(proj: ReturnType<typeof responsesToCore>) {
    const view = proj.msgs;
    const stamped = view.map((m, i) => ({ ...m, id: `r${i + 1}`, ledgerSeq: i + 1 })) as BiliMessage[];
    return { view, stamped };
}

function imageParts(items: readonly (string | ResponseInputItem)[]) {
    return (Array.isArray(items) ? items : [items]).flatMap(it =>
        typeof it === "string" ? [] : (Array.isArray(it.content) ? it.content : []).filter((p: { type?: string }) => p.type === "input_image"));
}

test("#9493: eg-on multipart [text,img,img] reconstructs exactly once — no phantom copies", () => {
    const proj = responsesToCore(multipartBody(), { egressPlaneOn: true });
    // eg-on: the codec mints "" for every row (#8949).
    assert.deepEqual(proj.msgs.map(m => m.id), ["", "", ""]);
    assert.deepEqual(proj.layout.map(s => s.coreIds), [["", "", ""]]);

    const { view, stamped } = simulateStamp(proj);
    restampProjectionRids(proj, { originalCore: proj.msgs, swapped: null, view, stamped });
    assert.deepEqual(proj.msgs.map(m => m.id), ["r1", "r2", "r3"], "rows re-keyed to the stamped rid space");
    assert.deepEqual(proj.layout.map(s => s.coreIds), [["r1", "r2", "r3"]], "layout slots re-keyed positionally");

    const out = patchResponsesInput(proj, stamped) as ResponseInputItem[];
    const userItems = out.filter(it => it.role === "user");
    assert.equal(userItems.length, 1, "exactly one user item — the slot is echoed once, not duplicated");
    assert.deepEqual((userItems[0]!.content as any[]).map(p => p.type), ["input_text", "input_image", "input_image"]);
    assert.deepEqual(imageParts(out).map(p => p.image_url), [
        "data:image/png;base64,AAAA",
        "data:image/png;base64,BBBB",
    ], "each image keeps its own bytes — no phantom copies");
    assert.deepEqual(imageParts(out).map(p => (p as any).detail), ["high", "low"], "each image keeps its own detail");
});

test("#9493: duplicate images bind positionally, not by id (eg-on collapses ids)", () => {
    // Two byte-identical images in one multipart carrier: under eg-on both rows
    // mint "", so an id-keyed binding map would collapse them onto one row and
    // mis-attribute the carrier. Positional construction keeps each part bound.
    const body = { input: [{ type: "message", role: "user", content: [
        { type: "input_image", image_url: "data:image/png;base64,SAME", detail: "low" },
        { type: "input_text", text: "caption" },
        { type: "input_image", image_url: "data:image/png;base64,SAME", detail: "high" },
    ] }] };
    const proj = responsesToCore(body as any, { egressPlaneOn: true });
    const { view, stamped } = simulateStamp(proj);
    restampProjectionRids(proj, { originalCore: proj.msgs, swapped: null, view, stamped });
    const out = patchResponsesInput(proj, stamped) as ResponseInputItem[];
    const imgs = imageParts(out);
    assert.equal(imgs.length, 2, "both duplicate images survive");
    assert.deepEqual(imgs.map(p => (p as any).detail), ["low", "high"], "each duplicate keeps its own detail (positional binding)");
});

test("#9493: restamp is a no-op for eg-off projections (codec h_ ids preserved)", () => {
    const proj = responsesToCore(multipartBody());
    const idsBefore = proj.msgs.map(m => m.id);
    assert.ok(idsBefore.length === 3 && idsBefore.every(id => id.startsWith("h_")), `eg-off mints h_ ids, got ${JSON.stringify(idsBefore)}`);
    // eg-off: stampEgressRids returns the SAME array (no-op), so view===stamped===msgs.
    const view = proj.msgs;
    restampProjectionRids(proj, { originalCore: proj.msgs, swapped: null, view, stamped: view });
    assert.deepEqual(proj.msgs.map(m => m.id), idsBefore, "eg-off ids are untouched");
    // Round-trip still reconstructs once.
    const out = patchResponsesInput(proj, proj.msgs) as ResponseInputItem[];
    assert.equal(out.filter(it => it.role === "user").length, 1);
    assert.equal(imageParts(out).length, 2);
});

test("#9493: restamp follows the swap output positionally (egress-authority swap)", () => {
    const proj = responsesToCore(multipartBody(), { egressPlaneOn: true });
    const original = proj.msgs;
    // Swap reconciles against the egress log; the ledger rows carry their own rids.
    const ledgerRows = [
        { id: "r5", role: "user", contentType: "text", text: "look" } as BiliMessage,
        { id: "r6", role: "user", contentType: "text", text: "" } as BiliMessage,
        { id: "r7", role: "user", contentType: "text", text: "" } as BiliMessage,
    ];
    restampProjectionRids(proj, { originalCore: original, swapped: ledgerRows, view: ledgerRows, stamped: ledgerRows });
    assert.deepEqual(proj.msgs.map(m => m.id), ["r5", "r6", "r7"], "projection re-keyed to the ledger rids via swapped positions");
    assert.deepEqual(proj.layout.map(s => s.coreIds), [["r5", "r6", "r7"]]);
});

test("#9493: restamp re-keys the string-input single-row projection", () => {
    const proj = responsesToCore({ input: "hello" } as any, { egressPlaneOn: true });
    assert.equal(proj.msgs.length, 1);
    assert.equal(proj.layout.length, 0);
    assert.ok(proj.stringInput, "string input form");
    assert.equal(proj.stringInput!.coreId, "");
    const view = proj.msgs;
    const stamped = [{ ...view[0]!, id: "r1", ledgerSeq: 1 }] as BiliMessage[];
    restampProjectionRids(proj, { originalCore: proj.msgs, swapped: null, view, stamped });
    assert.equal(proj.msgs[0]!.id, "r1");
    assert.equal(proj.stringInput!.coreId, "r1", "stringInput.coreId follows the stamped row id");
});

test("#9493: restamp refuses a foreign originalCore (rule 0 — never re-key the wrong rows)", () => {
    const proj = responsesToCore(multipartBody(), { egressPlaneOn: true });
    const { view, stamped } = simulateStamp(proj);
    const foreign = proj.msgs.map((m, i) => ({ ...m, id: `x${i}` })) as BiliMessage[];
    assert.throws(() => restampProjectionRids(proj, { originalCore: foreign, swapped: null, view, stamped }),
        /originalCore is not the projection's own msgs array/);
});

test("#9493: restamp refuses a swap that broke 1:1 row correspondence", () => {
    const proj = responsesToCore(multipartBody(), { egressPlaneOn: true });
    const shortSwap = [proj.msgs[0]!] as BiliMessage[];
    assert.throws(() => restampProjectionRids(proj, { originalCore: proj.msgs, swapped: shortSwap, view: proj.msgs, stamped: proj.msgs }),
        /swap broke 1:1 row correspondence/);
});

test("#9493: restamp refuses a stamp that broke view/stamped length parity", () => {
    const proj = responsesToCore(multipartBody(), { egressPlaneOn: true });
    const view = proj.msgs;
    const shortStamped = view.slice(0, 2) as BiliMessage[];
    assert.throws(() => restampProjectionRids(proj, { originalCore: proj.msgs, swapped: null, view, stamped: shortStamped }),
        /stamp broke 1:1 row correspondence/);
});

test("#9493: restamp fails loud when the view replaced an egress-plane row (snapshot)", () => {
    const proj = responsesToCore(multipartBody(), { egressPlaneOn: true });
    // snapshot-render swapped the codec prefix for transcript rows that are NOT
    // the projection's own rows — the "" row's rid is unknowable; the join would
    // duplicate it, so fail loud rather than guess (rule 0).
    const transcriptRows = [
        { id: "r1", role: "user", contentType: "text", text: "transcript" } as BiliMessage,
        { id: "r2", role: "assistant", contentType: "text", text: "summary" } as BiliMessage,
    ];
    assert.throws(() => restampProjectionRids(proj, { originalCore: proj.msgs, swapped: null, view: transcriptRows, stamped: transcriptRows }),
        /lost its stamp correspondence/);
});

test("#9493: restamp skips already-stamped rows outside the identity space (eg-off)", () => {
    const proj = responsesToCore(multipartBody()); // eg-off, h_ ids
    // A view that does NOT contain the projection's own rows: eg-off rows carry
    // h_ ids (not ""), so they are skipped, not thrown — eg-off never needed a
    // re-key and must stay silent.
    const foreign = [{ id: "r9", role: "user", contentType: "text", text: "x" }] as BiliMessage[];
    assert.doesNotThrow(() => restampProjectionRids(proj, { originalCore: proj.msgs, swapped: null, view: foreign, stamped: foreign }));
    assert.ok(proj.msgs.every(m => m.id.startsWith("h_")), "eg-off ids untouched");
});

test("#9493: single-core eg-on slot re-keys coreId — the CI 502 shape (one text message)", () => {
    // A single text message in array form yields ONE core row and ONE layout
    // slot with coreId set but coreIds UNSET. eg-on mints coreId "" (falsy but
    // a valid id); the layout walk must test presence (!== undefined), not
    // truthiness, or the slot is skipped and restamp throws "layout consumed 0
    // of 1 core rows" — the exact 502 that hit every eg-on single-message
    // responses request in CI before the fix. function_call / function_call_output
    // slots are single-core too and share this shape.
    const body = { input: [{ type: "message", role: "user", content: "hello" }] };
    const proj = responsesToCore(body as any, { egressPlaneOn: true });
    assert.equal(proj.msgs.length, 1);
    assert.deepEqual(proj.msgs.map(m => m.id), [""]);
    assert.deepEqual(proj.layout.map(s => s.coreId), [""]);
    assert.equal(proj.layout[0]!.coreIds, undefined, "single-core slot carries coreId but no coreIds");

    const { view, stamped } = simulateStamp(proj);
    restampProjectionRids(proj, { originalCore: proj.msgs, swapped: null, view, stamped });
    assert.deepEqual(proj.msgs.map(m => m.id), ["r1"], "single-core row re-keyed to the stamped rid");
    assert.deepEqual(proj.layout.map(s => s.coreId), ["r1"], "single-core slot coreId re-keyed, not skipped");

    const out = patchResponsesInput(proj, stamped) as ResponseInputItem[];
    assert.equal(out.filter(it => it.role === "user").length, 1, "exactly one user item — no phantom duplicate");
});

test("#9493: function_call eg-on single-core slot re-keys (tool-call row)", () => {
    // function_call yields one assistant tool-call core — a single-core slot
    // (coreId "", coreIds unset). It must re-key, not be skipped (the same
    // falsy-"" trap as the text-message shape).
    const body = { input: [{ type: "function_call", call_id: "call_1", name: "do_thing", arguments: "{}" }] };
    const proj = responsesToCore(body as any, { egressPlaneOn: true });
    assert.equal(proj.msgs.length, 1, "one core row for the function_call");
    assert.deepEqual(proj.msgs.map(m => m.id), [""]);
    const { view, stamped } = simulateStamp(proj);
    restampProjectionRids(proj, { originalCore: proj.msgs, swapped: null, view, stamped });
    assert.deepEqual(proj.msgs.map(m => m.id), ["r1"], "tool-call row re-keyed");
    assert.deepEqual(proj.layout.map(s => s.coreId), ["r1"], "tool-call slot coreId re-keyed, not skipped");

    // Join assertion (not just re-key): the rebuilt wire must carry the call
    // exactly ONCE. Without the re-key the kernel join misses and duplicates.
    const out = patchResponsesInput(proj, stamped) as ResponseInputItem[];
    assert.equal(
        out.filter(it => it.type === "function_call").length,
        1,
        "exactly one function_call — no phantom duplicate",
    );
});

test("#9493: function_call_output eg-on single-core slot re-keys + joins once (tool-result row)", () => {
    // The function_call_output twin: a tool-result row is single-core too. It
    // had NO coverage anywhere before (review B, round 2); pin both the re-key
    // and the join so a missing/duplicated tool result is caught in-process.
    const body = { input: [{ type: "function_call_output", call_id: "call_1", output: "done" }] };
    const proj = responsesToCore(body as any, { egressPlaneOn: true });
    assert.equal(proj.msgs.length, 1, "one core row for the function_call_output");
    assert.deepEqual(proj.msgs.map(m => m.id), [""]);
    const { view, stamped } = simulateStamp(proj);
    restampProjectionRids(proj, { originalCore: proj.msgs, swapped: null, view, stamped });
    assert.deepEqual(proj.msgs.map(m => m.id), ["r1"], "tool-result row re-keyed");
    assert.deepEqual(proj.layout.map(s => s.coreId), ["r1"], "tool-result slot coreId re-keyed, not skipped");

    const out = patchResponsesInput(proj, stamped) as ResponseInputItem[];
    assert.equal(
        out.filter(it => it.type === "function_call_output").length,
        1,
        "exactly one function_call_output — no phantom duplicate",
    );
});

test("#9493: multi-item input re-keys EACH layout slot to its own contiguous rows (cross-slot order preserved)", () => {
    // Review B (round 3) flagged a coverage gap: every other case is a single
    // input item -> a single layout slot, so the cross-slot rowPtr contiguity
    // walk in restampProjectionRids was only ever exercised one slot at a time.
    // A real responses turn carries MULTIPLE input items; a slot-ordering bug
    // that preserved the total row count would slip past single-slot tests (the
    // terminal rowPtr === msgs.length check catches coverage drift, not order).
    // Pin it here: [multipart message (3 cores), function_call (1 core)] ->
    // slot 0 must take rows 0-2, slot 1 must take row 3, in order.
    const body = { input: [
        { type: "message", role: "user", content: [
            { type: "input_text", text: "look" },
            { type: "input_image", image_url: "data:image/png;base64,AAAA" },
            { type: "input_image", image_url: "data:image/png;base64,BBBB" },
        ] },
        { type: "function_call", call_id: "call_1", name: "do_thing", arguments: "{}" },
    ] };
    const proj = responsesToCore(body as any, { egressPlaneOn: true });
    assert.equal(proj.msgs.length, 4, "3 cores from the multipart message + 1 from the function_call");
    assert.equal(proj.layout.length, 2, "one layout slot per input item");
    assert.deepEqual(
        proj.layout.map(s => s.coreIds?.length ?? 1),
        [3, 1],
        "slot 0 carries 3 cores (coreIds), slot 1 carries 1 (coreId only)",
    );

    const { view, stamped } = simulateStamp(proj);
    restampProjectionRids(proj, { originalCore: proj.msgs, swapped: null, view, stamped });

    // Rows re-keyed positionally, and each slot bound to ITS OWN contiguous run
    // — not collapsed into one, not shifted across the slot boundary.
    assert.deepEqual(proj.msgs.map(m => m.id), ["r1", "r2", "r3", "r4"], "rows re-keyed positionally");
    assert.deepEqual(proj.layout[0]!.coreIds, ["r1", "r2", "r3"], "slot 0 (multipart) -> rows 0-2");
    assert.equal(proj.layout[1]!.coreId, "r4", "slot 1 (function_call) -> row 3");
    assert.equal(proj.layout[1]!.coreIds, undefined, "slot 1 stays single-core");

    // Join across both slots: the multipart reconstructs to ONE user item with
    // both images, and the function_call appears exactly once — no cross-slot
    // bleed, no duplication.
    const out = patchResponsesInput(proj, stamped) as ResponseInputItem[];
    assert.equal(out.filter(it => it.role === "user").length, 1, "multipart -> exactly one user item");
    assert.equal(out.filter(it => it.type === "function_call").length, 1, "function_call -> exactly once");
    const userItem = out.find(it => it.role === "user") as { content?: Array<{ type: string }> };
    assert.equal(
        (userItem.content ?? []).filter(p => p.type === "input_image").length,
        2,
        "both images survive in the single reconstructed user item",
    );
});
