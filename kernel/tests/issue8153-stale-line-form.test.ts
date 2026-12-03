import { test } from "node:test";
import assert from "node:assert/strict";
import { hideConsumedCompressCalls } from "../src/hide-consumed.js";
import { createInitialState } from "../src/state.js";
import type {
    CompressionBlock,
    CompressionState,
    CoreMessage,
} from "../src/types.js";

// #8153: the LINE FORM is the current compress contract ("m00001–m00010
// topic\n<summary>" as one content string). A successful line-form pair is
// the fold's summary carrier, and after the fold lands the summary lives in
// the block ledger — yet every legacy path in hide-consumed.ts only sees the
// JSON array form, so the full-args pair ratchets into the cached prefix for
// the life of the session (measured: 44 pairs, 172KB args + 49KB receipts
// standing in one session's every outgoing request). Aged successful
// line-form pairs must retire to a recall pointer; the LATEST successful
// pair stays intact (its receipt is how the model confirms its own compress
// worked).

function block(overrides: Partial<CompressionBlock>): CompressionBlock {
    return {
        blockId: "b0",
        runId: "r0",
        tier: 1,
        summary: "summary",
        directMessageIds: [],
        effectiveMessageIds: [],
        directBlockIds: [],
        createdAt: Date.now(),
        survivedCount: 0,
        generation: "young",
        active: true,
        ...overrides,
    };
}

function lineCall(
    callId: string,
    startRef: string,
    endRef: string,
    topic: string,
    summary: string,
): CoreMessage {
    return {
        id: `call-${callId}`,
        role: "assistant",
        contentType: "tool-call",
        toolName: "compress",
        toolCallId: callId,
        text: JSON.stringify({
            content: `${startRef}–${endRef} ${topic}\n${summary}`,
        }),
    };
}

function receipt(callId: string, blockId: string, detail: string): CoreMessage {
    return {
        id: `result-${callId}`,
        role: "tool",
        contentType: "tool-result",
        toolName: "compress",
        toolCallId: callId,
        text: `[Compressed ${detail}\n · ${blockId} full summary 200ch "…"]`,
    };
}

function textMsg(id: string, content: string): CoreMessage {
    return { id, role: "user", contentType: "text", text: content };
}

function twoFoldState(): CompressionState {
    const state = createInitialState();
    state.blocks.push(
        block({
            blockId: "b1",
            compressCallId: "callA",
            startRef: "m00001",
            endRef: "m00010",
        }),
        block({
            blockId: "b2",
            compressCallId: "callB",
            startRef: "m00011",
            endRef: "m00020",
        }),
    );
    return state;
}

function twoFolds(): CoreMessage[] {
    const long = "s".repeat(4_000);
    return [
        textMsg("u1", "work"),
        lineCall("callA", "m00001", "m00010", "setup", long),
        receipt("callA", "b1", "m00001–m00010 setup → 1 block(s), ~1000 tokens saved."),
        textMsg("u2", "more work"),
        lineCall("callB", "m00011", "m00020", "second", "y".repeat(4_000)),
        receipt("callB", "b2", "m00011–m00020 second → 1 block(s), ~1000 tokens saved."),
    ];
}

test("#8153 C: aged successful line-form pairs retire to a recall pointer", () => {
    const { messages } = hideConsumedCompressCalls(twoFoldState(), twoFolds());
    assert.equal(messages.length, 6, "nothing is dropped, only rewritten");

    const staleCall = messages.find((m) => m.toolCallId === "callA")!;
    assert.ok(staleCall.text!.includes("[stale compress"), staleCall.text);
    assert.ok(staleCall.text!.includes("b1"), "the pointer names the block");
    assert.ok(
        staleCall.text!.includes("decompress"),
        "the pointer tells the model how to restore",
    );
    assert.ok(staleCall.text!.length < 400, "the 4K summary is gone from the args");

    const staleResult = messages.find(
        (m) => m.contentType === "tool-result" && m.toolCallId === "callA",
    )!;
    assert.ok(
        staleResult.text!.startsWith("[Compressed "),
        `the success prefix must survive the rewrite, got: ${staleResult.text}`,
    );
    assert.ok(staleResult.text!.includes("stale"), staleResult.text);

    // The LATEST successful pair stays intact — its receipt confirms the
    // model's own last compress worked.
    const freshCall = messages.find((m) => m.toolCallId === "callB")!;
    assert.ok(
        freshCall.text!.includes("m00011–m00020 second"),
        "fresh call args untouched",
    );
    const freshResult = messages.find(
        (m) => m.contentType === "tool-result" && m.toolCallId === "callB",
    )!;
    assert.ok(
        freshResult.text!.includes("full summary"),
        "fresh receipt keeps its full record",
    );
});

test("#8153 C: a single successful pair is the latest one — nothing retires", () => {
    const state = twoFoldState();
    state.blocks = state.blocks.filter((b) => b.blockId === "b2");
    const msgs = [
        textMsg("u1", "work"),
        lineCall("callB", "m00011", "m00020", "second", "y".repeat(4_000)),
        receipt("callB", "b2", "m00011–m00020 second → 1 block(s), ~1000 tokens saved."),
    ];
    const { messages } = hideConsumedCompressCalls(state, msgs);
    const call = messages.find((m) => m.toolCallId === "callB")!;
    assert.ok(
        call.text!.includes("m00011–m00020 second"),
        "the only pair stays intact",
    );
});

test("#8153 C: failed receipts never retire their pair", () => {
    const state = twoFoldState();
    const msgs = [
        textMsg("u1", "work"),
        lineCall("callA", "m00001", "m00010", "setup", "s".repeat(4_000)),
        {
            id: "result-b1",
            role: "tool",
            contentType: "tool-result" as const,
            toolName: "compress" as const,
            toolCallId: "callA",
            text: "[Compression refused — no valid ranges]",
        },
        textMsg("u2", "more work"),
        lineCall("callB", "m00011", "m00020", "second", "y".repeat(4_000)),
        receipt("callB", "b2", "m00011–m00020 second → 1 block(s), ~1000 tokens saved."),
    ];
    const { messages } = hideConsumedCompressCalls(state, msgs);
    const stale = messages.find((m) => m.toolCallId === "callA")!;
    assert.ok(
        !stale.text!.includes("[stale compress"),
        `a failed attempt keeps its args (observable, re-issuable), got: ${stale.text}`,
    );
});

test("#8153 C: a pending call (no result yet) never retires", () => {
    const state = twoFoldState();
    const msgs = [
        textMsg("u1", "work"),
        lineCall("callA", "m00001", "m00010", "setup", "s".repeat(4_000)),
        // no result — the model's in-flight call.
    ];
    const { messages } = hideConsumedCompressCalls(state, msgs);
    const call = messages.find((m) => m.toolCallId === "callA")!;
    assert.ok(
        !call.text!.includes("[stale compress"),
        "no result, no retirement",
    );
});

test("#8153 C: the JSON array form keeps its legacy handling (no stale stub)", () => {
    const state: CompressionState = createInitialState();
    state.blocks.push(
        block({
            blockId: "b1",
            compressCallId: "callA",
            startRef: "m00001",
            endRef: "m00010",
        }),
        block({
            blockId: "b2",
            compressCallId: "callB",
            startRef: "m00011",
            endRef: "m00020",
        }),
    );
    const arrayCallA = {
        id: "call-callA",
        role: "assistant",
        contentType: "tool-call" as const,
        toolName: "compress" as const,
        toolCallId: "callA",
        text: JSON.stringify({
            content: [
                { startId: "m00001", endId: "m00010", topic: "setup", summary: "a".repeat(5_000) },
            ],
        }),
    };
    const arrayCallB = {
        id: "call-callB",
        role: "assistant",
        contentType: "tool-call" as const,
        toolName: "compress" as const,
        toolCallId: "callB",
        text: JSON.stringify({
            content: [
                { startId: "m00011", endId: "m00020", topic: "second", summary: "b".repeat(5_000) },
            ],
        }),
    };
    const msgs = [
        textMsg("u1", "work"),
        arrayCallA,
        receipt("callA", "b1", "m00001–m00010 setup → 1 block(s), ~1000 tokens saved."),
        textMsg("u2", "more work"),
        arrayCallB,
        receipt("callB", "b2", "m00011–m00020 second → 1 block(s), ~1000 tokens saved."),
    ];
    const { messages } = hideConsumedCompressCalls(state, msgs);
    const staleA = messages.find((m) => m.toolCallId === "callA")!;
    assert.ok(
        !staleA.text!.includes("[stale compress"),
        "array form is #6965's lane — untouched by the line-form stub",
    );
    assert.equal(
        (JSON.parse(staleA.text!) as { content: { summary: string }[] }).content[0]!
            .summary.length,
        200,
        "array form keeps the legacy 200-char compaction",
    );
});

test("#8153 C: the rewrite is byte-stable (idempotent on the output)", () => {
    const state = twoFoldState();
    const first = hideConsumedCompressCalls(state, twoFolds());
    const second = hideConsumedCompressCalls(state, first.messages);
    assert.deepEqual(second.messages, first.messages, "pass 2 changes nothing");
});

test("#8153 C: tag-prefixed line-form calls are recognized too", () => {
    const state = twoFoldState();
    state.messageRefs.byRaw["call-callA"] = "m00030";
    state.messageRefs.byRef["m00030"] = "call-callA";
    state.messageRefs.byRaw["call-callB"] = "m00031";
    state.messageRefs.byRef["m00031"] = "call-callB";
    // Tag the tool-calls only (receipts stay clean — that is how the
    // receipt's success prefix is read).
    const msgs: CoreMessage[] = twoFolds().map((m) =>
        m.contentType === "tool-call"
            ? { ...m, text: `<acp ref="m00${m.id.endsWith("callA") ? "030" : "031"}">${m.text}` }
            : m,
    );
    const { messages } = hideConsumedCompressCalls(state, msgs);
    const staleCall = messages.find((m) => m.toolCallId === "callA")!;
    assert.ok(staleCall.text!.includes("[stale compress"), staleCall.text);
    assert.ok(staleCall.text!.startsWith("<acp "), "the ref tag prefix survives");
});

test("#8153 C × #8082: two calls quoting the same range → nothing is guessed, both left alone", () => {
    // A legacy fold the host resends twice: the ledger may attribute the
    // block to the FIRST resent call by id, while a CLONE quoting the same
    // range is also visible. The #8082 invariant forbids guessing which one
    // is the carrier — so NEITHER pair may be retired, even the one the
    // ledger names.
    const state = createInitialState();
    state.blocks.push(
        block({
            blockId: "b1",
            compressCallId: "call_legacy_8082",
            startRef: "m00001",
            endRef: "m00003",
        }),
    );
    const msgs = [
        textMsg("u1", "work"),
        lineCall("call_legacy_8082", "m00001", "m00003", "setup questions", "S".repeat(50)),
        receipt("call_legacy_8082", "b1", "m00001–m00003 setup questions → 1 block(s), ~7215 tokens saved."),
        lineCall("call_clone_8082", "m00001", "m00003", "setup questions", "S".repeat(50)),
        receipt("call_clone_8082", "b1", "m00001–m00003 setup questions → 1 block(s), ~7215 tokens saved."),
    ];
    const { messages } = hideConsumedCompressCalls(state, msgs);
    for (const callId of ["call_legacy_8082", "call_clone_8082"]) {
        const call = messages.find(
            (m) => m.toolCallId === callId && m.contentType === "tool-call",
        )!;
        assert.ok(
            !call.text!.includes("[stale compress"),
            `${callId} must stay untouched in the ambiguous case, got: ${call.text}`,
        );
        assert.ok(call.text!.includes("setup questions"), `${callId} args intact`);
    }
});

test("#8153 C × review: a b-ref (distill) call is not a line-form carrier", () => {
    // A TIER-DISTILL call quotes BLOCK refs ("b1–b2 …"), not message refs.
    // It must NOT advance the newest boundary (so the raw-range fold before
    // it can still retire) and must NOT itself be retired.
    const state = createInitialState();
    state.blocks.push(
        block({ blockId: "b1", compressCallId: "callA", startRef: "m00001", endRef: "m00010" }),
        block({ blockId: "b2", compressCallId: "callB", startRef: "m00011", endRef: "m00020" }),
    );
    const distill: CoreMessage = {
        id: "call-callD",
        role: "assistant",
        contentType: "tool-call",
        toolName: "compress",
        toolCallId: "callD",
        text: JSON.stringify({ content: `b1–b2 distill topic\n${"d".repeat(4_000)}` }),
    };
    const msgs: CoreMessage[] = [
        textMsg("u1", "work"),
        lineCall("callA", "m00001", "m00010", "setup", "s".repeat(4_000)),
        receipt("callA", "b1", "m00001–m00010 setup → 1 block(s), ~1000 tokens saved."),
        distill,
        receipt("callD", "b2", "b1–b2 distill topic → 1 block(s), ~800 tokens saved."),
        lineCall("callB", "m00011", "m00020", "second", "y".repeat(4_000)),
        receipt("callB", "b2", "m00011–m00020 second → 1 block(s), ~1000 tokens saved."),
    ];
    const { messages } = hideConsumedCompressCalls(state, msgs);

    // The distill call advances nothing: the older raw-range pair still retires.
    const staleCall = messages.find((m) => m.toolCallId === "callA")!;
    assert.ok(staleCall.text!.includes("[stale compress"), `b-ref call must not shield an older fold, got: ${staleCall.text}`);

    // …and it is never itself a carrier.
    const distillOut = messages.find((m) => m.toolCallId === "callD")!;
    assert.ok(distillOut.text!.includes("distill topic"), "distill args intact");
    assert.ok(!distillOut.text!.includes("[stale compress"), distillOut.text);
    const distillResult = messages.find(
        (m) => m.contentType === "tool-result" && m.toolCallId === "callD",
    )!;
    assert.ok(distillResult.text!.includes("full summary"), "distill receipt intact");
});

test("#8153 C × review: the recall pointer prefers the live (active) block", () => {
    // A rewrite chain can leave the same range claimed by a dead block (b1)
    // and its live successor (b2) under one call id. The pointer must lead
    // with the block decompress can actually restore — b2, not the dead row.
    const state = createInitialState();
    state.blocks.push(
        block({ blockId: "b1", compressCallId: "callA", startRef: "m00001", endRef: "m00010", active: false }),
        block({ blockId: "b2", compressCallId: "callA", startRef: "m00001", endRef: "m00010" }),
        block({ blockId: "b3", compressCallId: "callB", startRef: "m00011", endRef: "m00020" }),
    );
    const msgs = [
        textMsg("u1", "work"),
        lineCall("callA", "m00001", "m00010", "setup", "s".repeat(4_000)),
        receipt("callA", "b2", "m00001–m00010 setup → 1 block(s), ~1000 tokens saved."),
        lineCall("callB", "m00011", "m00020", "second", "y".repeat(4_000)),
        receipt("callB", "b3", "m00011–m00020 second → 1 block(s), ~1000 tokens saved."),
    ];
    const { messages } = hideConsumedCompressCalls(state, msgs);
    const staleCall = messages.find((m) => m.toolCallId === "callA")!;
    // The stub is a JSON args envelope; assert on the parsed content so the
    // block id is read with plain quotes (the raw text carries JSON-escaped
    // quotes that would make a naive substring check fail).
    const staleContent = (JSON.parse(staleCall.text!) as { content: string }).content;
    assert.ok(staleContent.includes("[stale compress"), staleCall.text);
    assert.ok(staleContent.includes('decompress({ blockId: "b2" })'), `pointer leads with the live block, got: ${staleCall.text}`);
    assert.ok(!staleContent.includes("b1, "), `dead block must not lead the pointer, got: ${staleCall.text}`);
});

test("#8153 C × #8122: a signed aged line-form call is never stubbed (KDD#10)", () => {
    // Gemini verifies the turn's thought signature on the first functionCall
    // part of a model turn. Whether it also binds the argument bytes is
    // unknown, so the conservative rule: a call carrying a thought signature
    // keeps its full args even when it is aged (the cache cost of ONE signed
    // pair is not worth a 400 risk on every following native-Gemini request).
    // Three folds: A = signed + oldest, B = unsigned + aged, C = newest.
    // Expected: A full (guard), B stubbed (normal), C full (keep-latest).
    const state = createInitialState();
    state.blocks.push(
        block({ blockId: "b1", compressCallId: "callA", startRef: "m00001", endRef: "m00010" }),
        block({ blockId: "b2", compressCallId: "callB", startRef: "m00011", endRef: "m00020" }),
        block({ blockId: "b3", compressCallId: "callC", startRef: "m00021", endRef: "m00030" }),
    );
    const long = "s".repeat(4_000);
    const signedCallA = {
        ...lineCall("callA", "m00001", "m00010", "setup", long),
        googleThoughtSignature: "sig-anchor-abc",
    } as CoreMessage;
    const msgs = [
        textMsg("u1", "work"),
        signedCallA,
        receipt("callA", "b1", "m00001–m00010 setup → 1 block(s), ~1000 tokens saved."),
        textMsg("u2", "more work"),
        lineCall("callB", "m00011", "m00020", "second", "y".repeat(4_000)),
        receipt("callB", "b2", "m00011–m00020 second → 1 block(s), ~1000 tokens saved."),
        textMsg("u3", "even more"),
        lineCall("callC", "m00021", "m00030", "third", "z".repeat(4_000)),
        receipt("callC", "b3", "m00021–m00030 third → 1 block(s), ~1000 tokens saved."),
    ];
    const { messages } = hideConsumedCompressCalls(state, msgs);
    const kept = messages.find((m) => m.toolCallId === "callA")!;
    assert.ok(kept, "the signed call must stay visible (never hidden, never stubbed away)");
    assert.ok(
        kept.text!.includes(long.slice(0, 64)),
        "the signed call keeps its FULL args, got: " + kept.text!.slice(0, 200),
    );
    // The unsigned aged sibling still retires normally — the guard is per-call.
    const stubbedB = messages.find((m) => m.toolCallId === "callB")!;
    assert.ok(!stubbedB.text!.includes("y".repeat(64)), "unsigned aged pair still stubs");
    assert.ok(stubbedB.text!.includes("[stale compress"), stubbedB.text);
    // The newest pair stays intact (keep-latest boundary).
    const newest = messages.find((m) => m.toolCallId === "callC")!;
    assert.ok(newest.text!.includes("z".repeat(64)), "newest pair intact");
});
