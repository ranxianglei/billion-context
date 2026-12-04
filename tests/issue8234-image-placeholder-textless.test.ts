import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
    reconcileFoldCoverage,
    METADATA_EXPECTED_REBASE,
} from "../src/fold-reconcile.ts";
import type { CoreMessage } from "acp-kernel";
import type { Session } from "../src/session.ts";

// #8234 — image-carrying messages must NOT mint word channels (sh/wh) in
// anchorFrom. The codec's "[image]" placeholder is contentType:"text" with
// identical canonicalText for every image, so the word bag says "same words"
// for any two different images. Before the fix, an image residual was
// classified as nearDupResidual (MUTATION) — the word channel matched a
// different image on the wire — instead of proof-less absence
// (absentEverywhere). The fix makes image anchors textless so the
// classification is accurate.
const FILLER = "lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor ";

let seq = 0;
function makeMsg(role: CoreMessage["role"], text: string): CoreMessage {
    seq += 1;
    return { id: `m${seq}`, role, contentType: "text", text } as CoreMessage;
}

function baseHistory(n: number): CoreMessage[] {
    const out: CoreMessage[] = [];
    for (let i = 0; i < n; i++) {
        out.push(makeMsg(i % 2 === 0 ? "user" : "assistant", `${i}: ${FILLER.repeat(2)}`));
    }
    return out;
}

interface Harness {
    session: Session;
    block: { active: boolean; effectiveMessageIds: string[] };
    logs: Array<[string, string]>;
    opts: { mode: "repair"; sessionId: string; log: (lvl: string, m: string) => void };
}

function harness(lane?: string): Harness {
    const block: { active: boolean; effectiveMessageIds: string[] } = { active: true, effectiveMessageIds: [] };
    const session = { state: { blocks: [block] }, metadata: lane === undefined ? {} : { pluginAgent: lane } } as unknown as Session;
    const logs: Array<[string, string]> = [];
    const opts = { mode: "repair" as const, sessionId: "t8234", log: (lvl: string, m: string) => { logs.push([lvl, m]); } };
    return { session, block, logs, opts };
}

function recordOf(session: Session): Record<string, string> | undefined {
    return (session.metadata as Record<string, unknown>)[METADATA_EXPECTED_REBASE] as Record<string, string> | undefined;
}

describe("issue8234 image placeholder textless anchor", () => {
    test("image residual (removed image, different image elsewhere on wire) classifies as absentEverywhere, not nearDupResidual", () => {
        const { session, block, logs, opts } = harness("dsh");
        const img = makeMsg("user", "[image]");
        const rest = baseHistory(20);
        const history = [img, ...rest];
        block.effectiveMessageIds.push(...history.map((m) => m.id!));
        const storeRows: Record<string, Array<{ seq: number; msgId: string; content: string }>> = {};
        storeRows[img.id!] = [{
            seq: 1,
            msgId: img.id!,
            content: JSON.stringify({
                id: img.id!, role: "user", contentType: "text", text: "[image]",
                rawAnthropicBlock: { type: "image", source: { type: "base64", media_type: "image/png", data: "QUJDREVG" } },
            }),
        }];
        const storedRowLookup = (ids: readonly string[]) => ids.flatMap((id) => storeRows[id] ?? []);
        const fullOpts = { ...opts, storedRowLookup };
        // Head run: establish the anchor for the image.
        reconcileFoldCoverage(session, history, fullOpts);
        // Remove the image from position 0 and add a DIFFERENT image at position 5.
        const imgCell2 = { id: "rep-img2", role: "user" as const, contentType: "text" as const, text: "[image]", rawAnthropicBlock: { type: "image", source: { type: "base64", media_type: "image/png", data: "WFg=" } } } as CoreMessage;
        const wire2 = [
            rest[0], rest[1], rest[2], rest[3], rest[4],
            imgCell2,
            ...rest.slice(5),
        ];
        reconcileFoldCoverage(session, wire2, fullOpts);
        // The image anchor is textless (no sh/wh), so the classification is
        // absentEverywhere (proof-less absence), not nearDupResidual (MUTATION).
        // The verdict should NOT be "churned shape" (which would indicate
        // nearDupResidual).
        assert.ok(
            !logs.some(([, m]) => m.includes("churned shape")),
            "image residual should NOT classify as nearDupResidual (churned shape)",
        );
        // The image id must not be classified as offload (it's a genuine image change).
        assert.equal(recordOf(session)?.[img.id!], undefined, "image residual must not classify as offload");
    });
});
