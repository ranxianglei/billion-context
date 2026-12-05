// #8177: dsh prime-memory recall injections ride user-role messages prefixed
// \x3crelevant-memories\x3e (source.kind=plugin:memory), PREPENDED before the
// real user message. When the real user message is already folded (covered),
// the backward lastUserAnchor scan lands on the prepended recall block and
// quotes an old topic the user never asked as the "Last-user anchor" — the
// model then answers a phantom question. The fix: classify the recall block as
// a one-shot carrier so the anchor scan skips it (virtualToolPathOf),
// consistent with the other twelve dsh injection families. This file pins the
// classifier units (#3617 positive + negative rows) and the end-to-end anchor
// geometry through the REAL dsh classifier.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { assignRefs, createCore, createInitialState, defaultConfig } from "acp-kernel";
import type { CoreMessage } from "acp-kernel";
import {
    dshMemoryRecallPath,
    durableMessageToolPaths,
    withDurableProtection,
} from "../src/durable-message-guards.ts";

function mk(id: string, role: CoreMessage["role"], text: string): CoreMessage {
    return { id, role, contentType: "text", text } as CoreMessage;
}

describe("#8177 dsh memory-recall classifier", () => {
    test("dshMemoryRecallPath: prefix positives, role/contentType negatives, near-misses", () => {
        // Positive: the recall block is a user-role text message prefixed
        // \x3crelevant-memories\x3e.
        assert.equal(
            dshMemoryRecallPath(mk("u1", "user", "\x3crelevant-memories\x3e recalled: user prefers terse diffs \x3c/relevant-memories\x3e")),
            "oneshot/memory-recall",
        );
        // Positive: leading whitespace is trimmed (the host may pad the block).
        assert.equal(
            dshMemoryRecallPath(mk("u2", "user", "  \x3crelevant-memories\x3e recalled: topic X \x3c/relevant-memories\x3e")),
            "oneshot/memory-recall",
        );
        // Negative: assistant echo must never classify (#2766).
        assert.equal(
            dshMemoryRecallPath(mk("u3", "assistant", "\x3crelevant-memories\x3e echo must never classify (#2766) \x3c/relevant-memories\x3e")),
            undefined,
            "assistant echo must never classify",
        );
        // Negative: marker mid-text is not a carrier (prefix match, not substring).
        assert.equal(
            dshMemoryRecallPath(mk("u4", "user", "we saw \x3crelevant-memories\x3e earlier in chat")),
            undefined,
            "marker mid-text is not a carrier",
        );
        // Negative: different tag (no closing-bracket-space boundary).
        assert.equal(
            dshMemoryRecallPath(mk("u5", "user", "\x3crelevant-memories-x\x3e different tag \x3c/relevant-memories-x\x3e")),
            undefined,
            "no closing-bracket boundary → different tag",
        );
        // Negative: tool channel is not a carrier surface.
        const tool = { id: "u6", role: "tool" as const, contentType: "tool-result" as const, text: "\x3crelevant-memories\x3e x \x3c/relevant-memories\x3e" } as CoreMessage;
        assert.equal(dshMemoryRecallPath(tool), undefined, "tool channel is not a carrier surface");
        // Negative: empty text.
        assert.equal(dshMemoryRecallPath(mk("u7", "user", "")), undefined);
        // Negative: case-sensitive tag match (a capitalized variant is not a
        // carrier — the XML-tag family convention, same as
        // \x3cavailable_skills\x3e / \x3cmcp_catalog\x3e).
        assert.equal(
            dshMemoryRecallPath(mk("u8", "user", "\x3cRelevant-Memories\x3e user pasted this")),
            undefined,
            "case-sensitive tag match (capitalized variant is not a carrier)",
        );
    });
});

describe("#8177 end-to-end anchor geometry", () => {
    test("recall block as newest user msg does not become the anchor (THE repro)", () => {
        // The recall block is prepended before the real user message. In the
        // steady state the real user message is the newest user msg, so the
        // anchor is the real user msg (the recall block is before it, never
        // reached). But when the recall block IS the newest user msg (the real
        // user msg is covered/folded), the anchor scan must skip the recall
        // block and land on the previous real user msg.
        //
        // Geometry: p1-p2 are old history, p3 is the previous real request,
        // p4 is the recall block (newest user msg, classified), p5 is an
        // assistant reply. The fold range m00001..m00004 covers p3 (the
        // anchor) and p4 (the recall block). Post-fix the anchor is p3, so
        // #3953 truncates at p3 and only p1-p2 fold. Pre-fix the anchor was
        // p4 (the recall block), so #3953 truncated at p4 and p1-p3 folded —
        // the previous real request (p3) was lost into the block.
        const PAD = "lorem ipsum dolor sit amet consectetur adipiscing elit ".repeat(30);
        const PREVIOUS = "previous real request: check the deployment logs";
        const RECALL = "\x3crelevant-memories\x3e recalled: old topic about a different task \x3c/relevant-memories\x3e";
        const all: CoreMessage[] = [
            mk("p1", "user", `old question ${PAD}`),
            mk("p2", "assistant", `old answer ${PAD}`),
            mk("p3", "user", PREVIOUS),
            mk("p4", "user", `${RECALL} ${PAD}`),
            mk("p5", "assistant", `working on the deployment ${PAD}`),
        ];
        const core = createCore();
        const state = createInitialState();
        state.messageRefs = assignRefs(all, { existing: state.messageRefs, nextIndex: 1 }).map;
        const config = withDurableProtection(
            defaultConfig(200000, { preserveRecentMessages: 1, preserveRecentTokens: 0 }),
            durableMessageToolPaths.dsh!,
        );
        const result = core.applyCompression({
            ranges: [{ startRef: "m00001", endRef: "m00004", summary: "A long enough summary body to satisfy the minimum summary length gate of fifty characters." }],
            messages: all,
            state,
            config,
        });
        assert.equal(result.result.blocksCreated, 1, `expected one block, got errors=${JSON.stringify(result.result.errors)} warnings=${JSON.stringify(result.result.warnings)}`);
        const block = result.state.blocks.find((b) => b.active)!;
        assert.deepEqual(
            [...block.effectiveMessageIds].sort(),
            ["p1", "p2"].sort(),
            "only pre-anchor content folds; the recall block does not become the anchor and the previous real request stays visible",
        );
        assert.ok(
            result.result.warnings.some((w) => w.startsWith("Excluded") && w.includes("Last-user anchor (historical quote, NOT a new user message): m00003")),
            `receipt names the anchor ref (m00003, the previous real request), got: ${JSON.stringify(result.result.warnings)}`,
        );
    });

    test("no-bloat: the recall block folds normally when it is ahead of the live request", () => {
        // Classification removes slot eligibility only, never foldability.
        // Once the recall block sits ahead of the live request (the normal
        // steady state on the next turn), it folds like any other history.
        // Without this pin, classifying the recall block would silently
        // accumulate context.
        const PAD = "lorem ipsum dolor sit amet consectetur adipiscing elit ".repeat(30);
        const LIVE = "current live request: run the migration now";
        const RECALL = "\x3crelevant-memories\x3e recalled: user prefers terse diffs \x3c/relevant-memories\x3e";
        const msgs: CoreMessage[] = [
            mk("q1", "user", `old question ${PAD}`),
            mk("a1", "assistant", `old answer ${PAD}`),
            mk("r1", "user", `${RECALL} ${PAD}`),
            mk("live", "user", LIVE),
        ];
        const core = createCore();
        const state = createInitialState();
        state.messageRefs = assignRefs(msgs, { existing: state.messageRefs, nextIndex: 1 }).map;
        const config = withDurableProtection(
            defaultConfig(200000, { preserveRecentMessages: 1, preserveRecentTokens: 0 }),
            durableMessageToolPaths.dsh!,
        );
        const result = core.applyCompression({
            ranges: [{ startRef: "m00001", endRef: "m00003", summary: "A long enough summary body to satisfy the minimum summary length gate of fifty characters." }],
            messages: msgs,
            state,
            config,
        });
        assert.equal(result.result.blocksCreated, 1, `expected one block, got errors=${JSON.stringify(result.result.errors)} warnings=${JSON.stringify(result.result.warnings)}`);
        const block = result.state.blocks.find((b) => b.active)!;
        assert.deepEqual(
            [...block.effectiveMessageIds].sort(),
            ["a1", "q1", "r1"].sort(),
            "the recall block folds normally when it is ahead of the live request",
        );
    });
});
