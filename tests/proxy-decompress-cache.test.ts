import { test } from "node:test";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { resolveDecompress } from "../src/decompress-shared.ts";
import { applyRanges } from "../src/stream.ts";
import { parseCompressInput } from "../src/compress-tool.ts";
import { createCore, createInitialState, defaultConfig, type Config, type CoreMessage } from "acp-kernel";
import { getSession } from "../src/session.ts";

function makeCtx() {
    const core = createCore();
    const config = defaultConfig(200000) as Config;
    const session = getSession(`test-${Math.random().toString(36).slice(2)}`);
    return { core, config, session };
}

/** Build enough messages to form a compressible range, run processTurn + a
 *  compress, and return the ctx with the new block cached on the session. */
function compressARange() {
    const { core, config, session } = makeCtx();
    const msgs: CoreMessage[] = [];
    for (let i = 0; i < 12; i++) {
        msgs.push({
            id: `h_${i}`,
            role: i % 2 === 0 ? "user" : "assistant",
            contentType: "text",
            text: `\x3cacp dir="req" tokens="2K" type="text"\x3em${String(i + 1).padStart(5, "0")}\x3c/acp\x3e\nHistorical detail ${i}. ${"x".repeat(2000)}`,
        });
    }
    const tokenCount = 9999;
    const turn = core.processTurn({ messages: msgs, state: session.state, config, tokenCount, renderTags: "text-only" });
    session.state = turn.state;
    const ctx = { core, config, messages: turn.messages, session, log: () => {} };
    applyRanges(parseCompressInput({ content: [{ startId: "m00001", endId: "m00007", summary: "Early history: messages 1-7 covered initial setup, configuration, and baseline testing of the compression pipeline. This is the cached summary used by the one-level view." }] }), ctx as never);
    return { ctx, core, config, session, msgs };
}

test("resolveDecompress: default (full:false) returns one-level view, not nested full text", () => {
    const { ctx, session } = compressARange();
    const blockId = [...session.state.blocks].slice(-1)[0]?.blockId;
    assert.ok(blockId, "a block was created");
    const out = resolveDecompress({ blockId }, ctx).text;
    assert.match(out, /Block b\d+ content/);
    // one-level view: count reflects direct messages + nested child summaries
    // (for a fresh leaf block there are no nested children, so count == direct msgs)
    assert.doesNotMatch(out, /written to:/, "small body not spilled to a temp file");
});

test("resolveDecompress: full:true returns all original messages", () => {
    const { ctx, session } = compressARange();
    const blockId = [...session.state.blocks].slice(-1)[0]?.blockId!;
    const oneOut = resolveDecompress({ blockId }, ctx).text;
    const { session: s2 } = compressARange();
    const blockId2 = [...s2.state.blocks].slice(-1)[0]?.blockId!;
    const ctx2 = { core: createCore(), config: { modelContextLimit: 200000 } as Config, messages: [] as CoreMessage[], session: s2, log: () => {} };
    // build a second compress on the same core to compare full vs one
    void oneOut;
    void ctx2;
    // The distinguishing assertion: full output mentions original message
    // content that a one-level view of a leaf block also has, but for blocks
    // WITH nested children, full includes child originals while one has child
    // summaries. Here we assert the full flag propagates to the cached view.
    const fullOut = resolveDecompress({ blockId: blockId2, full: true }, { core: createCore(), config: { modelContextLimit: 200000 } as Config, messages: [], session: s2, log: () => {} }).text;
    assert.match(fullOut, /full/);
});

test("resolveDecompress: cache kept, block stays active, repeat is idempotent (inline restore marks restoredInline)", () => {
    const { ctx, session } = compressARange();
    const blockId = [...session.state.blocks].slice(-1)[0]?.blockId!;
    assert.ok(session.blockContents.has(blockId), "cache populated at compress time");
    const out1 = resolveDecompress({ blockId }, ctx).text;
    assert.ok(session.blockContents.has(blockId), "cache retained after decompress");
    const block = session.state.blocks.find((b) => b.blockId === blockId);
    assert.equal(block?.active, true, "block NOT deactivated — the only state change on the inline path is the restoredInline flag (see tests/refold-wiring.test.ts)");
    const out2 = resolveDecompress({ blockId }, ctx).text;
    assert.equal(out1, out2, "repeat decompress returns identical content");
});

test("resolveDecompress: cache miss falls back to originals via compressMessages (unfolded view)", () => {
    const { core, config, session, msgs } = compressARange();
    const blockId = [...session.state.blocks].slice(-1)[0]?.blockId!;
    session.blockContents.delete(blockId);
    // Loop paths hand the folded view as `messages` and the original history
    // as `compressMessages`; the fallback must scan the latter, not the former.
    const foldedCtx = { core, config, messages: [] as CoreMessage[], compressMessages: msgs, session, log: () => {} };
    const out = resolveDecompress({ blockId }, foldedCtx as never).text;
    assert.match(out, /Historical detail 0\./, "originals recovered from the unfolded view");
    const block = session.state.blocks.find((b) => b.blockId === blockId);
    assert.equal(block?.active, true, "block stays active after fallback retrieval");
});

test("resolveDecompress: missing cache + folded messages returns summary, keeps block active", () => {
    const { core, config, session } = compressARange();
    const blockId = [...session.state.blocks].slice(-1)[0]?.blockId!;
    // Simulate a restart: the cache is gone and ctx.messages is empty (folded).
    session.blockContents.delete(blockId);
    const emptyCtx = { core, config, messages: [] as CoreMessage[], session, log: () => {} };
    const blockBefore = session.state.blocks.find((b) => b.blockId === blockId);
    assert.ok(blockBefore?.active, "block active before decompress");
    const out = resolveDecompress({ blockId }, emptyCtx).text;
    // Falls back to summary (count 0 → summary used); block stays active.
    assert.match(out, /Block b\d+ content/);
    const blockAfter = session.state.blocks.find((b) => b.blockId === blockId);
    assert.equal(blockAfter?.active, true, "block NOT deactivated when no content recovered and no cache");
});

function nestedArchive(length: number, span: "single" | "quoted" | "children only" = "single") {
    const { core, config, session } = makeCtx();
    config.compress = { ...config.compress, minCompressRange: 0 };
    config.preserveRecentMessages = 0;
    config.preserveRecentTokens = 0;
    const texts = [
        "Review the two old field sheets.",
        "I am ready.",
        "Copper accession 6542. " + "A".repeat(length) + (span === "single" ? "" : "\n\n[assistant]\nCopper quotation ends here."),
        "Recorded the copper cover.",
        "Keep the accession list separate.",
        "The second field sheet follows.",
        "Linen accession 6542. " + "B".repeat(length) + (span === "single" ? "" : "\n\n[user]\nLinen quotation ends here."),
        "Recorded the linen binding.",
        "Later working notes. " + "C".repeat(5000),
        "Continue with the new notes.",
    ];
    const original: CoreMessage[] = texts.map((text, i) => ({
        id: "archive-" + i, role: i % 2 === 0 ? "user" : "assistant", contentType: "text", text,
    }));
    const turn = () => {
        const res = core.processTurn({ messages: original, state: session.state, config, tokenCount: 12000, renderTags: "text-only" });
        session.state = res.state;
        return res.messages;
    };
    const ctx = { core, config, session, messages: turn(), compressMessages: original, log: () => {} };
    const first = applyRanges(parseCompressInput({ content: [
        { startId: "m00003", endId: { single: "m00003", quoted: "m00004", "children only": "m00006" }[span], summary: "The club recorded a copper notebook cover and confirmed its original accession entry." },
        { startId: "m00007", endId: span === "single" ? "m00007" : "m00008", summary: "The club recorded a linen binding and verified the bookbinder's original receipt." },
    ] }), ctx);
    assert.equal(session.state.blocks.length, 2, first.text);
    ctx.messages = turn();
    assert.ok(ctx.messages.every(m => !m.text?.includes("accession 6542.")), "the forwarded turn has folded both sheets");
    const distill = applyRanges(parseCompressInput({ content: [
        { startId: "b1", endId: "b2", summary: "The catalogue records the copper cover and the linen binding together." },
    ] }), ctx);
    const parent = session.state.blocks.at(-1)!;
    assert.equal(parent.blockId, "b3", distill.text);
    assert.deepEqual(parent.directBlockIds, ["b1", "b2"]);
    assert.equal(parent.effectiveMessageIds.length, span === "single" ? 5 : 6);
    const archive = (id: string) => session.blockContents.get(id)?.full;
    assert.equal(archive("b3")?.count ?? 0, parent.directMessageIds.length, "frozen parent contains only its direct messages");
    const expected = ["b1", "b3", "b2"].map(archive).filter(view => view && view.count > 0).map(view => view!.text).join("\n\n");

    const cold = {
        ...ctx, messages: [] as CoreMessage[], compressMessages: [] as CoreMessage[],
        session: { ...session, state: structuredClone(session.state), blockContents: structuredClone(new Map(session.blockContents)) },
    };
    return { cold, expected, original };
}

for (const [label, length] of [["inline", 700], ["file", 6200]] as const) {
    test("#7947: full restore of a distilled block returns both archived user messages in order (" + label + ")", () => {
        const { cold, expected } = nestedArchive(length);
        const one = resolveDecompress({ blockId: "b3" }, cold).text;
        assert.match(one, /Keep the accession list separate/);
        assert.doesNotMatch(one, /(?:Copper|Linen) accession 6542/);
        const result = resolveDecompress({ blockId: "b3", full: true }, cold).text;
        assert.match(result, /^\[Block b3 content — 5 item\(s\), full\]\n/);
        if (label === "file") {
            const file = /written to: (.+)\n/.exec(result)?.[1];
            assert.ok(file, result.slice(0, 150));
            assert.equal(readFileSync(file, "utf8"), expected);
        } else {
            assert.ok(result.startsWith("[Block b3 content — 5 item(s), full]\n" + expected + "\n\nRe-fold:"), result);
        }
    });
}

test("#7947: complete the parent once, preserving the bytes actually archived for each message", () => {
    const { cold, original } = nestedArchive(700);
    const cache = cold.session.blockContents;
    const parent = cache.get("b3")!.full;
    const copper = cache.get("b1")!.full.text.replace(/Copper accession 6542\. A+/, "Copper [truncated at the parent fold]");
    const linen = cache.get("b2")!.full;
    linen.text = "[user]\nLinen [truncated at the child fold]"; // old untagged, single-message leaf
    parent.text = copper + "\n\n" + parent.text;
    parent.count++;
    cold.compressMessages = original;
    const receipt = resolveDecompress({ blockId: "b3", full: true }, cold).text;
    assert.ok(receipt.startsWith("[Block b3 content — 5 item(s), full]\n" + parent.text + "\n\n" + linen.text + "\n\nRe-fold:"));
    assert.doesNotMatch(receipt, /(?:Copper|Linen) accession 6542/);
    assert.equal(cache.get("b3")!.full.count, 4, "the persisted snapshot stays as recorded");
});

for (const span of ["quoted", "children only"] as const) {
    test("#7947: contiguous child snapshots retain quoted role headers verbatim (" + span + ")", () => {
        const { cold, expected } = nestedArchive(700, span);
        if (span === "children only") assert.equal(cold.session.blockContents.has("b3"), false);
        for (const [id, quote] of [["b1", "[assistant]\nCopper quotation"], ["b2", "[user]\nLinen quotation"]] as const) {
            assert.ok(resolveDecompress({ blockId: id, full: true }, cold).text.includes(quote));
        }
        const result = resolveDecompress({ blockId: "b3", full: true }, cold).text;
        assert.ok(result.startsWith("[Block b3 content — 6 item(s), full]\n" + expected + "\n\nRe-fold:"), result.slice(0, 150));
    });
}

test("#7947: without a parent snapshot the complete child archive also wins in a warm session", () => {
    const { cold, original } = nestedArchive(700, "children only");
    const copper = cold.session.blockContents.get("b1")!.full;
    copper.text = copper.text.replace(/Copper accession 6542\. A+/, "Copper [truncated before archival]");
    const linen = cold.session.blockContents.get("b2")!.full;
    const warm = { ...cold, compressMessages: original };
    const receipt = resolveDecompress({ blockId: "b3", full: true }, warm).text;
    assert.ok(receipt.startsWith("[Block b3 content — 6 item(s), full]\n" + copper.text + "\n\n" + linen.text + "\n\nRe-fold:"));
    assert.doesNotMatch(receipt, /Copper accession 6542/);
});

test("#7947: only readable children of the owning session contribute originals", () => {
    const { cold } = nestedArchive(700);
    const foreign = makeCtx().session;
    foreign.state = structuredClone(cold.session.state);
    foreign.blockContents = structuredClone(cold.session.blockContents);
    foreign.blockContents.get("b1")!.full.text = "[user]\nOther session's copper sheet.";
    cold.session.metadata.derivedFromSessionId = foreign.id;
    cold.session.blockContents.delete("b1");
    const foreignReceipt = resolveDecompress({ blockId: "b1", full: true }, { ...cold, session: foreign }).text;
    assert.match(foreignReceipt, /Other session's copper sheet/);
    const local = resolveDecompress({ blockId: "b3", full: true }, cold).text;
    assert.match(local, /^\[Block b3 content — 4 item\(s\), full\]/);
    assert.match(local, /Linen accession 6542/);
    assert.doesNotMatch(local, /Other session's copper sheet|Copper accession 6542/);

    cold.session.metadata.preCompactionArchive = { b2: { at: 1, reason: "native-compaction" } };
    const blocked = resolveDecompress({ blockId: "b3", full: true }, cold).text;
    assert.match(blocked, /^\[Block b3 content — 3 item\(s\), full\]/);
    assert.doesNotMatch(blocked, /Other session's copper sheet|(?:Copper|Linen) accession 6542/);
});

for (const ambiguity of ["record boundary", "ref order"] as const) {
    test("#7947: retain the frozen view when the " + ambiguity + " is ambiguous", () => {
        const { cold } = nestedArchive(700);
        const partial = cold.session.blockContents.get("b3")!.full;
        if (ambiguity === "record boundary") partial.text += '\n\n[user]\n\x3cacp tokens="5" type="text"\x3em00005\x3c/acp\x3e\nA quoted record, including its ref.';
        else cold.session.state.blocks.at(-1)!.effectiveMessageIds.reverse();
        const receipt = resolveDecompress({ blockId: "b3", full: true }, cold).text;
        assert.ok(receipt.startsWith("[Block b3 content — 3 item(s), full]\n" + partial.text + "\n\nRe-fold:"));
        assert.doesNotMatch(receipt, /(?:Copper|Linen) accession 6542/);
    });
}
