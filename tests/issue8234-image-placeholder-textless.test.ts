import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
    reconcileFoldCoverage,
    METADATA_ANCHORS,
    METADATA_EXPECTED_REBASE,
} from "../src/fold-reconcile.ts";
import type { FoldAnchor } from "../src/fold-reconcile.ts";
import type { CoreMessage } from "acp-kernel";
import type { Session } from "../src/session.ts";

// #8234 — image-carrying messages must NOT mint word channels (sh/wh) in
// anchorFrom. The codec's "[image]" placeholder is contentType:"text" with
// identical canonicalText for every image, so the word bag says "same words"
// for any two different images — fake evidence that could corroborate a
// cross-image claim (gap simhash, shape prose, near-dup census). The fix
// mints the word channel only for real text, keeping image anchors textless
// (consistent with the #3588 textless discipline).
//
// Note on the replacement scenario below: the old image id is claimed by the
// normalized-identity channel (every "[image]" placeholder normalizes to the
// same n), so no residual is produced at all and the census never runs — the
// classification the issue described (nearDupResidual) is not the observable
// behavior of this scenario. What this suite pins is the anchor state the
// fix actually changes: image anchors carry no sh/wh, neither at mint time
// nor after a re-anchor.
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

function anchorsOf(session: Session): Record<string, FoldAnchor> {
    return (session.metadata as Record<string, unknown>)[METADATA_ANCHORS] as Record<string, FoldAnchor>;
}

function recordOf(session: Session): Record<string, string> | undefined {
    return (session.metadata as Record<string, unknown>)[METADATA_EXPECTED_REBASE] as Record<string, string> | undefined;
}

describe("issue8234 image placeholder textless anchor", () => {
    test("image-carrying message mints a textless anchor (no sh/wh)", () => {
        const { session, block, opts } = harness("dsh");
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
        reconcileFoldCoverage(session, history, { ...opts, storedRowLookup });
        const anchor = anchorsOf(session)[img.id!];
        assert.ok(anchor, "image id must be anchored");
        assert.equal(anchor.sh, undefined, "image anchor must not carry a simhash channel");
        assert.equal(anchor.wh, undefined, "image anchor must not carry a word-bag digest");
    });

    test("image replacement (removed image, different image elsewhere) keeps anchors textless and offload-free", () => {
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
        const anchors = anchorsOf(session);
        assert.equal(anchors[img.id!]?.sh, undefined, "original image anchor must stay textless");
        assert.equal(anchors[img.id!]?.wh, undefined, "original image anchor must stay textless");
        const reanchored = anchors["rep-img2"];
        assert.ok(reanchored, "the replacement image cell must be re-anchored");
        assert.equal(reanchored.sh, undefined, "re-anchored image anchor must not carry a simhash channel");
        assert.equal(reanchored.wh, undefined, "re-anchored image anchor must not carry a word-bag digest");
        // No word-evidence verdict for the image churn, and the image id must
        // not be classified as offload (it's a genuine image change).
        assert.ok(
            !logs.some(([, m]) => m.includes("churned shape")),
            "image churn should NOT classify as nearDupResidual (churned shape)",
        );
        assert.equal(recordOf(session)?.[img.id!], undefined, "image residual must not classify as offload");
    });
});
