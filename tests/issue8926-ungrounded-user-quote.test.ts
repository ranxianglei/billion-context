// #8926: a summary/topic attributing a direct quote to a user message
// must be grounded in that message's verbatim text. The incident range
// was [tool 100%] — no user message at all — yet its auto description
// carried a fabricated `用户 mNNNNN "..."` quote the model then repeated
// as the user's own words. findUngroundedUserQuotes is the host-side
// grounding check applyRanges enforces before any fold commits.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { CoreMessage } from "acp-kernel";
import { assignRefs, createInitialState, emptyRefMap } from "acp-kernel";
import { findUngroundedUserQuotes, type RewriteCtx } from "../src/stream.ts";

function makeCtx(messages: CoreMessage[]): RewriteCtx {
    const state = createInitialState();
    state.messageRefs = assignRefs(messages, { existing: emptyRefMap(), nextIndex: 0 }).map;
    return {
        messages,
        session: { state },
    } as unknown as RewriteCtx;
}

function refOf(ctx: RewriteCtx, id: string): string {
    return ctx.session.state.messageRefs.byRaw[id]!;
}

test("#8926 tool-only range: fabricated user quote is ungrounded", () => {
    const messages: CoreMessage[] = [
        { id: "u1", role: "user", contentType: "text", text: "please fix the ACL on this machine" },
        { id: "t1", role: "tool", contentType: "tool-result", text: "installed Firefox, ACL fixed" },
        { id: "t2", role: "tool", contentType: "tool-result", text: "checks passed" },
    ];
    const ctx = makeCtx(messages);
    const toolRef = refOf(ctx, "t1");
    const hits = findUngroundedUserQuotes(ctx, [{
        startRef: toolRef,
        endRef: refOf(ctx, "t2"),
        summary: `用户 ${toolRef} "我主要用这个电脑做淘宝客服，还需要配置什么吗" 及其后检查`,
    }]);
    assert.equal(hits.length, 1);
    assert.equal(hits[0]!.citedRef, toolRef);
});

test("#8926 verbatim user quote passes; paraphrase and unattributed quotes untouched", () => {
    const messages: CoreMessage[] = [
        { id: "u1", role: "user", contentType: "text", text: "please fix the ACL on this machine tonight" },
        { id: "a1", role: "assistant", contentType: "text", text: "done" },
    ];
    const ctx = makeCtx(messages);
    const userRef = refOf(ctx, "u1");
    assert.deepEqual(findUngroundedUserQuotes(ctx, [{
        startRef: userRef,
        endRef: refOf(ctx, "a1"),
        summary: `User said (${userRef}): "please fix the ACL on this machine" and it was fixed.`,
    }]), []);
    assert.deepEqual(findUngroundedUserQuotes(ctx, [{
        startRef: userRef,
        endRef: refOf(ctx, "a1"),
        summary: `user previously asked (paraphrased): fix the ACL. The tool printed "ACL fixed ok".`,
    }]), []);
});

test("#8926 quote grounded in a different user message than cited is still ungrounded", () => {
    const messages: CoreMessage[] = [
        { id: "u1", role: "user", contentType: "text", text: "first request about printers" },
        { id: "u2", role: "user", contentType: "text", text: "second request about shipping labels" },
    ];
    const ctx = makeCtx(messages);
    const hits = findUngroundedUserQuotes(ctx, [{
        startRef: refOf(ctx, "u1"),
        endRef: refOf(ctx, "u2"),
        summary: `User said (${refOf(ctx, "u1")}): "second request about shipping labels"`,
    }]);
    assert.equal(hits.length, 1);
});
