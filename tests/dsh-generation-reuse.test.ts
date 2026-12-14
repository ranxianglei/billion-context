import test from "node:test";
import assert from "node:assert/strict";
import {
    BLOCKED_REF,
    collectBlockContent,
    createContentStore,
    storeOriginal,
    defaultConfig,
    type CompressionBlock,
} from "acp-kernel";
import { anthropicToCore } from "acp-kernel/wire";
import { createSession } from "../src/session.js";
import { adoptContentStore } from "../src/store.js";
import { coreProof, generationScope, visitGeneration } from "../src/dsh-generation-reuse.js";
import { _setStoreForTest, SessionStore } from "../src/persist.js";
_setStoreForTest(new SessionStore({ enabled: false }));
const sid = "session-unit",
    childId = sid + "|dsh-generation:1",
    config = defaultConfig(1000000);
const messages = [
    { role: "user", content: "opening" },
    { role: "assistant", content: [{ type: "tool_use", id: "call-1", name: "read", input: { path: "a" } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "call-1", content: "tool original" }] },
    { role: "assistant", content: "unrelated independent material" },
    { role: "user", content: "tail" },
];
function fixture() {
    const source = createSession(sid),
        target = createSession(childId);
    for (const s of [source, target]) {
        s.metadata.pluginAgent = "dsh";
        s.contentStore = createContentStore();
    }
    const body = { messages: structuredClone(messages) };
    visitGeneration(source, generationScope(sid, sid)!, "anthropic", body, config, () => undefined);
    const rows = anthropicToCore(body as Parameters<typeof anthropicToCore>[0]).msgs;
    rows.forEach((m, i) => {
        const ref = "m" + String(i + 8).padStart(5, "0");
        source.state.messageRefs.byRef[ref] = m.id;
        source.state.messageRefs.byRaw[m.id] = ref;
    });
    adoptContentStore(
        source,
        storeOriginal(source.contentStore!, {
            ref: "m00010",
            rawId: rows[2]!.id,
            text: rows[2]!.text!,
            tokens: 3,
            kind: "tool result",
            head: "tool original",
        }),
    );
    const block = (bid: string, positions: number[]) => {
        const ids = positions.map((i) => rows[i]!.id);
        const b: CompressionBlock = {
            blockId: bid,
            runId: "r1",
            tier: 1,
            summary: "stable summary " + bid,
            directMessageIds: ids,
            directBlockIds: [],
            effectiveMessageIds: ids,
            compressedTokens: 20,
            createdAt: 1,
            survivedCount: 0,
            generation: "young",
            active: true,
        };
        source.state.blocks.push(b);
        source.blockContents.set(bid, { one: null, full: collectBlockContent(source.state, b, rows, { full: true }) });
        return b;
    };
    const b1 = block("b1", [1, 2]),
        b2 = block("b2", [3]);
    source.state.nextBlockId = 3;
    const run = (preview = false) =>
        visitGeneration(target, generationScope(sid, childId)!, "anthropic", body, config, () => source, preview);
    return { body, source, target, rows, b1, b2, run };
}
for (const [label, change, reason] of [
    ["missing result", (f: F) => f.body.messages.splice(2, 1), "missing-source"],
    [
        "lost CCR binding",
        (f: F) => {
            delete f.source.contentStore!.byRef.m00010;
        },
        "missing-original",
    ],
    [
        "changed tool id",
        (f: F) => {
            f.body.messages[1]!.content = [{ type: "tool_use", id: "another", name: "read", input: { path: "a" } }];
            f.body.messages[2]!.content = [{ type: "tool_result", tool_use_id: "another", content: "tool original" }];
        },
        "unproven-content",
    ],
    [
        "corrupt original",
        (f: F) => {
            f.source.blockContents.get("b1")!.full.text = "corrupt";
        },
        "missing-original",
    ],
    ["missing block cache", (f: F) => f.source.blockContents.delete("b1"), "missing-original"],
    [
        "blocked ref",
        (f: F) => {
            f.source.state.messageRefs.byRaw[f.rows[1]!.id] = BLOCKED_REF;
        },
        "protected",
    ],
    [
        "outside citation",
        (f: F) => {
            f.b1.summary += " see m00199";
        },
        "unresolved-citation",
    ],
    [
        "dependency unavailable",
        (f: F) => {
            f.b1.directBlockIds = ["b99"];
        },
        "dependency-conflict",
    ],
    [
        "incomplete CCR",
        (f: F) => {
            f.source.contentStore!.byRef.m00009 = { rawId: f.rows[1]!.id, hash: "no-object" } as never;
        },
        "missing-original",
    ],
] as const)
    test("generation rejects only the affected block: " + label, () => {
        const f = fixture();
        change(f);
        const report = f.run(true);
        assert.equal(f.target.state.blocks.length, 0);
        assert.equal(f.target.metadata.dshGenerationWitness, undefined);
        assert.deepEqual(report?.adopted, ["b2"]);
        assert.equal(report?.rejected.b1, reason);
        assert.deepEqual(f.run(), report);
        assert.deepEqual(
            f.target.state.blocks.map((b) => b.blockId),
            ["b2"],
        );
        f.target.state.blocks[0]!.summary = "changed in child";
        assert.notEqual(f.b2.summary, "changed in child");
    });
type F = ReturnType<typeof fixture>;
test("reorder, opaque part, partial tool unit, existing target and unrelated source fail closed", () => {
    for (const kind of ["reorder", "opaque", "split", "existing", "other", "busy", "expanded", "truncated"]) {
        const f = fixture();
        if (kind === "reorder") {
            f.b1.directMessageIds = f.b1.effectiveMessageIds = [f.rows[0]!.id, f.rows[1]!.id, f.rows[2]!.id];
            f.source.blockContents.get("b1")!.full = collectBlockContent(f.source.state, f.b1, f.rows, { full: true });
            f.body.messages.unshift(f.body.messages.splice(1, 1)[0]!);
        }
        if (kind === "opaque") Object.assign(f.body.messages[1]!, { thoughtSignature: "opaque" });
        if (kind === "split") {
            f.b1.directMessageIds = f.b1.effectiveMessageIds = [f.rows[1]!.id];
            f.source.blockContents.get("b1")!.full = collectBlockContent(f.source.state, f.b1, f.rows, { full: true });
        }
        if (kind === "existing") f.target.state.messageRefs.byRaw.other = "m00009";
        if (kind === "other") f.source.metadata.pluginAgent = "pi";
        if (kind === "busy") f.source.inFlight++;
        if (kind === "expanded") f.b1.expanded = true;
        if (kind === "truncated") f.body.messages.length = 3;
        assert.ok(!f.run()?.adopted.includes("b1"), kind);
    }
});
test("nested blocks retain child inactivity; missing nested original rejects parent", () => {
    for (const broken of [false, true]) {
        const f = fixture();
        f.b1.active = f.b2.active = false;
        const nested = {
            ...f.b2,
            blockId: "b3",
            tier: 2 as const,
            directMessageIds: [],
            directBlockIds: ["b1", "b2"],
            effectiveMessageIds: [...f.b1.effectiveMessageIds, ...f.b2.effectiveMessageIds],
            active: true,
            summary: "combined b1 b2",
        };
        f.source.state.blocks.push(nested);
        f.source.state.nextBlockId++;
        f.source.blockContents.set("b3", {
            one: null,
            full: collectBlockContent(f.source.state, nested, f.rows, { full: true }),
        });
        if (broken) f.source.blockContents.delete("b2");
        assert.deepEqual(f.run()?.adopted, broken ? [] : ["b3"]);
        assert.deepEqual(
            f.target.state.blocks.filter((b) => b.active).map((b) => b.blockId),
            broken ? [] : ["b3"],
        );
    }
});
test("unsupported wire, forged owner, legacy source, changed pair payload cannot seed", () => {
    const f = fixture();
    assert.equal(generationScope("session-other", childId), undefined);
    assert.equal(
        visitGeneration(f.target, generationScope(sid, childId)!, "google", {}, config, () => f.source),
        undefined,
    );
    delete f.source.metadata.dshGenerationWitness;
    assert.deepEqual(f.run()?.adopted, []);
});

const cid = (n: number) => sid + "|dsh-generation:" + n;
function generation(n: number) {
    const s = createSession(cid(n));
    s.metadata.pluginAgent = "dsh";
    s.contentStore = createContentStore();
    return s;
}

test("jump stops at first existing parent, even if busy or incompatible; search is bounded", () => {
    for (const mode of ["busy", "incompatible", "absent"]) {
        const parent = generation(19),
            child = generation(20),
            seen: string[] = [];
        if (mode === "busy") parent.inFlight++;
        const result = visitGeneration(
            child,
            generationScope(sid, child.id)!,
            "anthropic",
            { messages },
            config,
            (id) => {
                seen.push(id);
                return mode === "absent" ? undefined : parent;
            },
        );
        assert.deepEqual(result?.adopted, []);
        assert.equal(seen.length, mode === "absent" ? 8 : 1);
    }
});

function historicalPrefix(policy = config) {
    const source = generation(10);
    const image = { type: "base64", media_type: "image/png", data: "AAAA" };
    const text = "head" + "middle".repeat(100) + "tail";
    const result = {
        type: "tool_result",
        tool_use_id: "pic",
        is_error: false,
        content: [
            { type: "text", text: "caption" },
            { type: "image", source: image },
        ],
    };
    const opening = { role: "user", content: "opening" };
    const body = {
        messages: [
            opening,
            { role: "assistant", content: text },
            messages[1]!,
            messages[2]!,
            { role: "assistant", content: [{ type: "tool_use", id: "pic", name: "read", input: { path: "a" } }] },
            { role: "user", content: [result] },
            { role: "assistant", content: text },
            { role: "user", content: "MNEMON A" },
            { role: "assistant", content: "MNEMON B" },
        ],
    };
    const rows = anthropicToCore(body as Parameters<typeof anthropicToCore>[0]).msgs;
    const prefix = rows.map(coreProof);
    assert.ok(prefix.every(Boolean));
    assert.equal(rows[6]!.id, rows[1]!.id + "_1");
    rows.forEach((m, i) => {
        const ref = i === 2 || i === 3 ? BLOCKED_REF : "m0000" + (i + 1);
        source.state.messageRefs.byRaw[m.id] = ref;
        if (ref !== BLOCKED_REF) source.state.messageRefs.byRef[ref] = m.id;
    });
    source.metadata.dshGenerationWitness = {
        sid,
        generation: 10,
        wire: "anthropic",
        order: rows.map((m) => m.id),
        hashes: {},
        prefix,
        ccr: {},
    };
    const ids = rows.slice(1, 7).map((m) => m.id);
    const block = { ...fixture().b1, summary: "see m00001", directMessageIds: ids, effectiveMessageIds: ids };
    source.state.blocks.push(block);
    source.state.nextBlockId = 2;
    const full = collectBlockContent(source.state, block, rows, { full: true });
    full.text = full.text.replace(text, "head\n\n...[truncated for context space] — original ~200 tokens]...\n\ntail");
    source.blockContents.set("b1", { one: null, full });
    function next(n: number, parent = source) {
        const target = generation(n);
        body.messages.splice(
            7,
            2,
            { role: "user", content: "memory " + n },
            { role: "assistant", content: "snapshot " + n },
        );
        const report = visitGeneration(target, generationScope(sid, target.id)!, "anthropic", body, policy, (id) =>
            id === parent.id ? parent : undefined,
        );
        return { target, report };
    }
    return { body, next, source, rows, text, image, result, opening };
}

test("cold prefix survives 10→12→13, restoring clipped originals and leaving BLOCKED pairs visible", () => {
    const f = historicalPrefix();
    let parent = f.source;
    for (const n of [12, 13]) {
        const { target, report } = f.next(n, parent);
        assert.deepEqual(report?.adopted, ["b1"], JSON.stringify(report));
        assert.equal(target.metadata.dshGenerationParent, parent.id);
        assert.equal(target.state.messageRefs.byRef.m00001, f.rows[0]!.id);
        assert.equal(target.state.messageRefs.byRaw[f.rows[2]!.id], BLOCKED_REF);
        assert.deepEqual(
            target.state.blocks[0]!.effectiveMessageIds,
            [1, 4, 5, 6].map((i) => f.rows[i]!.id),
        );
        assert.equal(target.blockContents.get("b1")!.full.text.split(f.text).length, 3);
        parent = target;
    }
});

test("historical duplicates require entire unchanged prefix including inline bytes and error flag", () => {
    for (const mode of ["image", "pointer", "error", "earlier", "unseeded"]) {
        const f = historicalPrefix();
        if (mode === "image") f.image.data = "BBBB";
        if (mode === "pointer") f.image.type = "url";
        if (mode === "error") f.result.is_error = true;
        if (mode === "earlier") f.opening.content += " edited";
        if (mode === "unseeded") delete (f.source.metadata.dshGenerationWitness as { prefix?: string[] }).prefix;
        assert.deepEqual(f.next(12).report?.adopted, [], mode);
    }
});

test("numeric protected result leaves its whole pair visible without losing its ref", () => {
    const f = historicalPrefix({ ...config, isMessageProtected: (m) => m.toolCallId === "pic" && m.role === "tool" });
    const { target, report } = f.next(12);
    assert.deepEqual(report?.adopted, ["b1"]);
    assert.deepEqual(target.state.blocks[0]!.effectiveMessageIds, [f.rows[1]!.id, f.rows[6]!.id]);
    assert.equal(target.state.messageRefs.byRef.m00006, f.rows[5]!.id);
    assert.equal(target.blockContents.get("b1")!.full.count, 2);
    assert.deepEqual(f.next(13, target).report?.adopted, ["b1"]);
});

test("latest protected pair and inconsistent reverse binding still reject a mixed block", () => {
    const latest = historicalPrefix({ ...config, protectedTools: ["read"], protectedLatestTools: ["read"] });
    assert.equal(latest.next(12).report?.rejected.b1, "protected");
    const conflict = historicalPrefix();
    conflict.source.state.messageRefs.byRef.m00003 = conflict.rows[2]!.id;
    assert.equal(conflict.next(12).report?.rejected.b1, "protected");
});

test("only previously folded, intact aged or failed compress pairs stay absorbed", () => {
    for (const mode of ["aged", "failed", "recent", "latest", "split", "sibling", "other", "edited"]) {
        const source = generation(10),
            target = generation(12);
        const name = mode === "other" ? "acp_rule" : "compress";
        const opening = { role: "user", content: "original" };
        const exchanges = Array.from({ length: ["failed", "recent", "latest"].includes(mode) ? 1 : 4 }, (_, i) => [
            {
                role: "assistant",
                content: [
                    ...(mode === "sibling" && !i ? [{ type: "text", text: "outside range" }] : []),
                    { type: "tool_use", name, id: "call" + i, input: { i } },
                ],
            },
            {
                role: "user",
                content: [
                    {
                        type: "tool_result",
                        tool_use_id: "call" + i,
                        content:
                            mode === "failed" || mode === "latest"
                                ? "[Compression FAILED: invalid]"
                                : "[Compressed " + i + "]",
                    },
                ],
            },
        ]).flat();
        const body = {
            messages: [
                opening,
                { role: "assistant", content: "fold me" },
                ...exchanges,
                { role: "user", content: "tail" },
            ],
        };
        const rows = anthropicToCore(body as Parameters<typeof anthropicToCore>[0]).msgs;
        const policy = { ...config, protectedLatestTools: mode === "latest" ? ["compress"] : [] };
        visitGeneration(source, generationScope(sid, source.id)!, "anthropic", body, policy, () => undefined);
        rows.forEach((m, i) => {
            const ref = m.toolCallId ? BLOCKED_REF : "m" + String(i + 1).padStart(5, "0");
            source.state.messageRefs.byRaw[m.id] = ref;
            if (ref !== BLOCKED_REF) source.state.messageRefs.byRef[ref] = m.id;
        });
        const pair = rows.filter((m) => m.toolCallId === "call0");
        const ids = [rows[1]!.id, ...pair.slice(0, mode === "split" ? 1 : 2).map((m) => m.id)];
        const b = { ...fixture().b1, directMessageIds: ids, effectiveMessageIds: ids };
        source.state.blocks.push(b);
        source.blockContents.set("b1", { one: null, full: collectBlockContent(source.state, b, rows, { full: true }) });
        if (mode === "edited") opening.content = "changed";
        const report = visitGeneration(target, generationScope(sid, target.id)!, "anthropic", body, policy, (id) =>
            id === source.id ? source : undefined,
        );
        if (mode === "latest" || mode === "edited") assert.deepEqual(report?.adopted, [], mode);
        else {
            const expected = mode === "aged" || mode === "failed" ? ids : [rows[1]!.id];
            assert.deepEqual(target.state.blocks[0]?.effectiveMessageIds, expected, mode);
            assert.equal(target.blockContents.get("b1")!.full.count, expected.length);
        }
    }
});

test("full unified history repairs a failed child through a missing and a failed generation", async (t) => {
    const fs = await import("node:fs");
    const dir = fs.mkdtempSync((await import("node:os")).tmpdir() + "/dsh-repair-");
    const { detectGenerationBoundary } = await import("../src/generation-boundary.js");
    const { reconcileNativeCompactionBoundary } = await import("../src/session.js");
    const before = process.env.BILI_STORAGE_UNIFIED;
    // Raw-history recovery reads the SQLite transcript, not the egress op log.
    const plane = process.env.BILI_ROLLOUT_EGRESS_PLANE;
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "0";
    process.env.BILI_STORAGE_UNIFIED = "full";
    const store = new SessionStore({ dir, enabled: true });
    _setStoreForTest(store);
    t.after(async () => {
        await store.flushAll();
        _setStoreForTest(new SessionStore({ enabled: false }));
        if (before === undefined) delete process.env.BILI_STORAGE_UNIFIED;
        else process.env.BILI_STORAGE_UNIFIED = before;
        if (plane === undefined) delete process.env.BILI_ROLLOUT_EGRESS_PLANE;
        else process.env.BILI_ROLLOUT_EGRESS_PLANE = plane;
        fs.rmSync(dir, { recursive: true });
    });
    const f = historicalPrefix();
    const source = f.source,
        missed = generation(12),
        target = generation(13);
    delete source.metadata.dshGenerationWitness;
    const root = source.state.blocks[0]!;
    root.directBlockIds = ["bOld"];
    root.tier = 2;
    root.effectiveMessageIds.push("old-reasoning", "old-memory");
    target.stats.requests = missed.stats.requests = 2;
    target.state.messageRefs.byRef.m00100 = f.rows[1]!.id;
    target.state.messageRefs.byRaw[f.rows[1]!.id] = "m00100";
    target.metadata.nativeCompactionBoundary = { pendingRebase: true };
    for (const s of [source, missed, target]) {
        s.meta.protocol = "anthropic";
        s.lastMessages = [...f.rows];
        if (s === source)
            s.lastMessages.push(
                { id: "old-reasoning", role: "assistant", contentType: "reasoning", text: "thought" },
                { id: "old-memory", role: "user", contentType: "text", text: "MNEMON RUNTIME MEMORY SNAPSHOT\nold" },
            );
        assert.ok(store.flushSync(s));
        assert.equal(store.unifiedRawMessages(s.id)?.length, f.rows.length + (s === source ? 2 : 0));
    }
    const policy = {
        ...config,
        preserveRecentMessages: 0,
        preserveRecentTokens: 0,
        compress: { ...config.compress, minCompressRange: 0, minSummaryLength: 0 },
    };
    const run = (preview = false) =>
        visitGeneration(
            target,
            generationScope(sid, target.id)!,
            "anthropic",
            f.body,
            policy,
            (id) => [source, missed].find((s) => s.id === id),
            preview,
        );
    f.image.data = "BBBB";
    assert.deepEqual(run(true)?.adopted, []);
    f.image.data = "AAAA";
    f.body.messages.reverse();
    assert.deepEqual(run(true)?.adopted, []);
    f.body.messages.reverse();
    const report = run();
    assert.deepEqual(report?.adopted, ["b1"], JSON.stringify(report));
    assert.equal(target.state.blocks[0]!.tier, 1);
    assert.equal(target.state.blocks[0]!.summary, "see 历史消息#00001");
    assert.equal(target.state.messageRefs.byRef.m00100, f.rows[1]!.id);
    assert.equal(source.metadata.dshGenerationWitness, undefined);
    assert.equal(target.stats.requests, 2);
    assert.equal(reconcileNativeCompactionBoundary(target), false);
    const first = { ...target, stats: { ...target.stats, requests: 1 } };
    assert.equal(detectGenerationBoundary(first, [{ ...f.rows[0]!, text: "m80000 m90000" }]), true);
    assert.equal(reconcileNativeCompactionBoundary(target), false);
    assert.deepEqual(run()?.adopted, []);
    await t.test("re-ingested rows keep their logical position, not their newer SQLite seq", (t) => {
        const parent = generation(40), child = generation(41);
        parent.meta.protocol = "anthropic";
        const body = { messages: [
            { role: "user", content: "opening" },
            { role: "assistant", content: f.text },
            { role: "user", content: f.text + "next" },
            { role: "assistant", content: f.text + "last" },
            { role: "user", content: "current question" },
        ] };
        const rows = anthropicToCore(body as Parameters<typeof anthropicToCore>[0]).msgs;
        const ids = rows.slice(1, 4).map(m => m.id);
        parent.lastMessages = [...rows];
        parent.lastMessages[1] = { ...rows[1]!, id: "previous", text: "old" };
        assert.ok(store.flushSync(parent));
        parent.lastMessages = rows;
        assert.ok(store.flushSync(parent));
        parent.state.blocks.push({ ...root, effectiveMessageIds: ids, directMessageIds: ids });
        const order = store.unifiedTailSeqs(parent.id)!;
        assert.equal(order.length, rows.length);
        assert.ok(order[1]! > order[2]!, "fixture must exercise a physical inversion");
        const visit = () => visitGeneration(child, generationScope(sid, child.id)!, "anthropic", body, policy, () => parent, true);
        const recovered = visit();
        assert.deepEqual(recovered?.adopted, ["b1"], JSON.stringify(recovered));
        [body.messages[1], body.messages[3]] = [body.messages[3]!, body.messages[1]!];
        assert.deepEqual(visit()?.adopted, [], "real reorder must still fail closed");
        [body.messages[1], body.messages[3]] = [body.messages[3]!, body.messages[1]!];
        const read = store.unifiedGenerationEvidence.bind(store);
        let tail: number[] | null = null;
        let folded = false;
        t.mock.method(store, "unifiedGenerationEvidence", (id: string) => tail && ({ ...read(id)!, order: tail, folded }));
        assert.deepEqual(visit()?.adopted, [], "missing pointers cannot establish order");
        tail = [...order, order[1]!];
        assert.deepEqual(visit()?.adopted, [], "duplicate pointers");
        parent.metadata.dshGenerationWitness = {
            sid, generation: 40, wire: "anthropic", hashes: {}, order: rows.map(m => m.id),
        };
        tail = [order[0]!, order[4]!];
        assert.deepEqual(visit()?.adopted, [], "a truncated raw tail is not a folded view");
        folded = true;
        assert.deepEqual(visit()?.adopted, ["b1"], "the full witness can order the originals of a folded tail");
        tail.reverse();
        assert.deepEqual(visit()?.adopted, [], "contradictory witness and folded tail");
        tail = [...order].reverse();
        assert.deepEqual(visit()?.adopted, [], "contradictory witness and raw order");
    });
    await t.test("only proven retired reasoning may disappear from an inherited block", async (t) => {
        const { DatabaseSync } = await import("node:sqlite");
        const { join } = await import("node:path");
        const db = new DatabaseSync(join(dir, "index.db"));
        t.after(() => db.close());
        for (const [i, kind] of (["reasoning", "text"] as const).entries()) {
            const parent = generation(50 + i * 2), child = generation(51 + i * 2);
            parent.meta.protocol = "anthropic";
            parent.lastMessages = [...f.rows, { id: "removed", role: "assistant", contentType: kind, text: "retired" }];
            assert.ok(store.flushSync(parent));
            const tail = store.unifiedTailSeqs(parent.id)!;
            assert.equal(tail.length, f.rows.length + 1);
            const retired = db.prepare("UPDATE messages SET retired_at=1 WHERE session_id=? AND seq=? AND msg_id='removed'")
                .run(parent.id, tail.at(-1)!);
            assert.equal(retired.changes, 1);
            db.prepare("UPDATE sessions SET tail_json=json_remove(tail_json, '$.tailSeqs[#-1]') WHERE session_id=?").run(parent.id);
            parent.state.blocks.push({ ...root, effectiveMessageIds: [...f.rows.slice(1, 7).map(m => m.id), "removed"] });
            const result = visitGeneration(child, generationScope(sid, child.id)!, "anthropic", f.body, policy, () => parent);
            assert.deepEqual(result?.adopted, kind === "reasoning" ? ["b1"] : [], JSON.stringify(result));
            assert(!child.state.blocks.some(b => b.effectiveMessageIds.includes("removed")));
        }
    });
    await t.test("a protected middle range does not discard or mislabel the other folds", () => {
        const parent = generation(30), child = generation(31);
        parent.meta.protocol = "anthropic";
        const exchange = (id: string) => [
            { role: "assistant", content: [{ type: "tool_use", name: "bash", id, input: { id } }] },
            { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: f.text + id }] },
        ];
        const body = { messages: [
            { role: "user", content: "opening" },
            ...exchange("first"),
            { role: "assistant", content: f.text },
            ...exchange("last"),
            { role: "user", content: "tail" },
        ] };
        const rows = anthropicToCore(body as Parameters<typeof anthropicToCore>[0]).msgs;
        const ids = [[1, 2], [3], [4, 5]].map(group => group.map(i => rows[i]!.id));
        ids.forEach((effectiveMessageIds, i) => parent.state.blocks.push({
            ...root, blockId: "b" + (i + 1), summary: "summary " + i, effectiveMessageIds,
        }));
        parent.lastMessages = rows;
        assert.ok(store.flushSync(parent));
        const report = visitGeneration(child, generationScope(sid, child.id)!, "anthropic", body,
            { ...policy, preserveRecentMessages: 4, neverPreserveRecentTools: ["bash"] }, () => parent);
        assert.deepEqual(report?.adopted, ["b1", "b3"], JSON.stringify(report));
        assert.equal(report?.rejected.b2, "range-left-visible");
        assert.equal(child.metadata.dshPartialRecovery, true);
        assert.deepEqual(child.state.blocks.map(b => [b.summary, b.effectiveMessageIds]),
            [["summary 0", ids[0]], ["summary 2", ids[2]]]);
    });
    await t.test("mixed protected edge stays visible; verified aged receipts inside the range fold", () => {
        const parent = generation(20),
            child = generation(21);
        parent.meta.protocol = "anthropic";
        const call = (id: string, name: string) => ({ type: "tool_use", name, id, input: { id } });
        const result = (id: string, content: string) => ({ type: "tool_result", tool_use_id: id, content });
        const body = {
            messages: [
                { role: "user", content: "opening" },
                { role: "assistant", content: [call("blocked", "compress"), call("parallel", "bash")] },
                { role: "user", content: [result("blocked", "[Compressed]"), result("parallel", "stdout")] },
                { role: "assistant", content: f.text },
                { role: "assistant", content: [call("aged", "compress")] },
                { role: "user", content: [result("aged", "[Compressed old]")] },
                { role: "assistant", content: f.text + "end" },
                ...[1, 2, 3, 4].flatMap((n) => [
                    { role: "assistant", content: [call("later" + n, "compress")] },
                    { role: "user", content: [result("later" + n, "[Compressed " + n + "]")] },
                ]),
                { role: "user", content: "tail" },
            ],
        };
        const rows = anthropicToCore(body as Parameters<typeof anthropicToCore>[0]).msgs;
        const ids = [2, 4, 5, 8].map((i) => rows[i]!.id);
        parent.state.blocks.push({ ...root, effectiveMessageIds: ids, summary: "m1 `x = b2` b2" });
        parent.lastMessages = rows;
        assert.ok(store.flushSync(parent));
        const report = visitGeneration(
            child,
            generationScope(sid, child.id)!,
            "anthropic",
            body,
            { ...policy, protectedTools: ["compress"] },
            () => parent,
        );
        assert.deepEqual(report?.adopted, ["b1"], JSON.stringify(report));
        assert.equal(child.state.blocks[0]!.summary, "m1 `x = b2` 历史块#2");
        assert.equal(child.metadata.dshPartialRecovery, true, "a cropped range can leave ordinary rows visible");
        assert.deepEqual(
            child.state.blocks[0]!.effectiveMessageIds,
            rows.slice(5, 9).map((m) => m.id),
        );
    });
});
