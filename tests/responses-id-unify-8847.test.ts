import test from "node:test";
import assert from "node:assert/strict";

process.env.NODE_ENV = "test";

import { responsesToCoreWithToolImages as responsesToCore, patchResponsesInputWithToolImages as patchResponsesInput } from "../src/responses-tool-output.js";
import { remapProjectionToIdSpace } from "../src/server/prepare-responses.js";
import type { BiliMessage, ResponsesRequestBody } from "acp-kernel/wire";

// #8847: the responses lane splits the id space — the projection keeps the codec's h_
// content-hash ids while the kernel carries the stamped r<rid> ids (#8781/#8832).
// patchResponsesInput matches purely by core id, so the split makes every slot miss:
// items rebuild via coreToResponses (content arrays flatten, multipart cores split) and
// no-coreId slots (compaction_trigger) reorder. remapProjectionToIdSpace unifies the id
// space so the patch reuses the original wire items — the same matching path the plane-off
// lane uses. These tests pin that the remapped projection reproduces the plane-off output
// shape even when the kernel ids are r<rid>, and that the remap itself is exact + a no-op
// when the plane is off.

function forgedBody(): ResponsesRequestBody {
    return {
        model: "gpt-resp",
        stream: true,
        session_id: "shape-8847",
        instructions: "You are the test coding agent.",
        input: [
            { type: "message", role: "user", content: "Retained message 0" },
            { type: "message", role: "assistant", content: "Assistant reply 0" },
            { type: "message", role: "user", content: "Retained message 1" },
            { type: "compaction_trigger" },
        ],
    };
}

// Simulate stampEgressRids: the kernel input carries r<rid> ids instead of the codec's h_
// content hashes. Deterministic 1:1 map — the exact r number is irrelevant; what matters is
// that the projection and the kernel messages live in DIFFERENT id spaces (the #8847 split).
function stamped(msgs: BiliMessage[]): BiliMessage[] {
    return msgs.map((m, i) => ({ ...m, id: `r${i + 1}` }));
}

test("#8847: the remap reproduces the plane-off wire shape under r<rid> kernel ids", () => {
    const projection = responsesToCore(forgedBody());
    // Plane off: projection and kernel messages share h_ ids — the baseline shape.
    const baseline = patchResponsesInput(projection, projection.msgs);
    // The bug: projection (h_) vs stamped kernel messages (r<rid>) — every id misses.
    const stampedMsgs = stamped(projection.msgs);
    const mismatch = patchResponsesInput(projection, stampedMsgs);
    assert.notDeepEqual(mismatch, baseline, "the id-space split must change the forged shape (the #8847 bug)");
    // The fix: remap the projection onto the r<rid> ids, then patch.
    const remapped = remapProjectionToIdSpace(projection, stampedMsgs);
    const unified = patchResponsesInput(remapped, stampedMsgs);
    assert.deepEqual(unified, baseline, "the remapped projection reproduces the plane-off shape");
});

test("#8847: remapProjectionToIdSpace remaps layout coreId/coreIds and is a no-op when equal", () => {
    const projection = responsesToCore(forgedBody());
    const stampedMsgs = stamped(projection.msgs);
    const remapped = remapProjectionToIdSpace(projection, stampedMsgs);
    // Every message slot's coreId/coreIds now point at r<rid> ids.
    let remappedSlots = 0;
    for (const slot of remapped.layout) {
        if (slot.coreId !== undefined) {
            remappedSlots++;
            assert.match(slot.coreId, /^r\d+$/, "coreId remapped to r<rid>");
        }
        if (slot.coreIds) for (const id of slot.coreIds) assert.match(id, /^r\d+$/, "coreIds remapped to r<rid>");
    }
    assert.ok(remappedSlots >= 1, "at least one message slot remapped");
    // No-op when the stamped messages keep the original ids (plane off → stampEgressRids
    // returns the same h_ ids → idMap empty → the original projection is returned by reference).
    const same = remapProjectionToIdSpace(projection, projection.msgs);
    assert.equal(same, projection, "returns the original projection when no id changed");
});

test("#8847: the compaction_trigger (no-coreId) slot is preserved untouched by the remap", () => {
    const projection = responsesToCore(forgedBody());
    const stampedMsgs = stamped(projection.msgs);
    const remapped = remapProjectionToIdSpace(projection, stampedMsgs);
    const triggerSlots = remapped.layout.filter((s) => (s.original as { type?: string }).type === "compaction_trigger");
    assert.ok(triggerSlots.length >= 1, "compaction_trigger slot present in the layout");
    for (const s of triggerSlots) assert.equal(s.coreId, undefined, "trigger slot has no coreId — the remap cannot touch it");
});