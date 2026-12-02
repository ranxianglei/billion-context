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
import { generationScope, visitGeneration } from "../src/dsh-generation-reuse.js";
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
