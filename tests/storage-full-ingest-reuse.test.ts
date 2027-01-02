import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { CoreMessage } from "../kernel/src/types.js";
import { FullIngestPlanner, ingestSerializations, planIngest, type LegacySessionLike } from "../src/storage/ingest.ts";
import { UnifiedShadow } from "../src/storage/shadow.ts";

// The default Egress plane skips the legacy messages projection for armed sessions.
process.env.BILI_ROLLOUT_EGRESS_PLANE = "0";
process.env.BILI_PERSIST_ZSTD = "0";

function message(i: number): CoreMessage {
    return { id: `h_replay${i}`, role: "user", contentType: "text", text: `plain message ${i}` };
}

function session(id: string, messages: CoreMessage[]): LegacySessionLike {
    return {
        id, createdAt: 1000, lastSeen: 2000, meta: {}, stats: {}, metadata: {},
        state: { blocks: [], messageRefs: { byRaw: {}, byRef: {} }, nextBlockId: 1, nextRunId: 1 },
        blockContents: new Map(),
        // A retained snapshot forces FULL even on an unchanged replay.
        pluginSnapshot: messages.slice(0, 1), lastMessages: messages.slice(1), lastMessagesFolded: false,
    };
}

// Count only synthetic message parses, restoring the intrinsic even if planning throws.
function messageParses(run: () => void): number {
    const parse = JSON.parse;
    let count = 0;
    try {
        JSON.parse = (text, reviver) => {
            if (typeof text === "string" && text.startsWith('{"id":"h_replay')) count++;
            return parse(text, reviver);
        };
        run();
    } finally {
        JSON.parse = parse;
    }
    return count;
}

test("FULL replay still serializes all 5,000 fresh messages, reuses plain metadata and restores after reopen", (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-full-replay-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const open = () => {
        const shadow = UnifiedShadow.maybeOpen(dir, { BILI_STORAGE_UNIFIED: "full" }, (r) => r as LegacySessionLike);
        assert.ok(shadow);
        return shadow;
    };
    const fresh = () => session("long", Array.from({ length: 5000 }, (_, i) => message(i)));
    const shadow = open();
    try {
        shadow.record(fresh());
        shadow.record(session("short", [message(0), message(1)]));
        const before = ingestSerializations.count;
        const parses = messageParses(() => shadow.record(fresh()));
        assert.equal(shadow.stats.ingests, 3);
        assert.equal(shadow.stats.deltaIngests, 0);
        assert.equal(shadow.stats.verifyDrift, 0);
        assert.equal(ingestSerializations.count - before, 5000);
        assert.equal(parses, 0, "unchanged full replay should need no plain message parses");
        const edited = session("short", [message(0), { ...message(1), text: "new bytes under the same id" }]);
        shadow.record(edited);
        assert.deepEqual(shadow.viewFor("short")?.lastMessages, edited.lastMessages);
        assert.equal(messageParses(() => shadow.record(edited)), 0);
        assert.equal(shadow.stats.ingests, 5);
    } finally {
        shadow.close();
    }
    const reopened = open();
    try {
        const view = reopened.viewFor("long");
        const expected = fresh();
        assert.deepEqual(view?.pluginSnapshot, expected.pluginSnapshot);
        assert.deepEqual(view?.lastMessages, expected.lastMessages);
        assert.equal(reopened.viewFor("short")?.lastMessages?.[0].text, "new bytes under the same id");
    } finally {
        reopened.close();
    }
});

test("FULL validates each slot, including in-place edits, and never reuses row or pointer state", () => {
    const planner = new FullIngestPlanner();
    const middle = { ...message(1), wireIndex: 1 };
    const input = session("edit", [message(0), middle, message(2)]);
    input.decompositionLog = [message(3), message(0)];
    const prior = planner.plan(input);
    const previousIdentity = prior.messages[2].identity;
    prior.messages[2].role = "tool";
    prior.messages[2].identity = "mutated";
    prior.messages[2].seq = 99;
    prior.tailSeqs!.reverse();
    input.state.messageRefs.byRaw[middle.id] = "m00003";
    middle.ts = 123;
    const check = () => {
        const expected = planIngest(input);
        return messageParses(() => assert.deepEqual(planner.plan(input), expected));
    };
    assert.equal(check(), 0, "ts and refs are live, outside stored content");
    middle.wireIndex++;
    assert.equal(planIngest(input).messages[2].identity, previousIdentity);
    assert.ok(check() > 0, "same logical identity, different stored bytes");
    middle.text = "edited in place";
    middle.role = "assistant";
    middle.contentType = "reasoning";
    assert.ok(check() > 0);
    assert.equal(check(), 0);
    input.lastMessages!.reverse();
    assert.deepEqual(planner.plan(input), planIngest(input));
    const shorter = session(input.id, [message(0)]);
    assert.deepEqual(planner.plan(shorter), planIngest(shorter));
    assert.deepEqual(planner.plan(input), planIngest(input));
    const invalid = { ...middle, toJSON: () => { throw new Error("bad serialization"); } };
    input.lastMessages![1] = invalid;
    assert.throws(() => planner.plan(input), /bad serialization/);
});

test("FULL bypasses split media and unrecognized metadata on every save", () => {
    const planner = new FullIngestPlanner();
    const image = { ...message(0), imageBase64: "abc" };
    const sidecar = { ...message(1), rawOpenaiContent: `data:image/png;base64,${"a".repeat(2048)}` };
    const unknownRole = { ...message(2), toJSON: () => ({ ...message(2), role: "arbitrary text" }) };
    const unknownKind = { ...message(3), toJSON: () => ({ ...message(3), contentType: { text: "private" } }) };
    for (const m of [image, sidecar, unknownRole, unknownKind]) {
        const input = session("media", [m]);
        const cold = messageParses(() => planner.plan(input));
        assert.ok(cold > 0);
        const expected = planIngest(input);
        assert.equal(messageParses(() => assert.deepEqual(planner.plan(input), expected)), cold);
    }
});

test("FULL bounds the prefix and evicts the least recently used session within one store", () => {
    const planner = new FullIngestPlanner();
    const save = (id: string) => messageParses(() => planner.plan(session(id, [message(0)])));
    const miss = save("a");
    assert.ok(miss > 0);
    for (const id of ["b", "c", "d"]) assert.equal(save(id), miss, "identical bytes in a different session are cold");
    assert.equal(save("a"), 0);
    assert.equal(save("e"), miss);
    assert.equal(save("a"), 0);
    assert.equal(save("b"), miss);
    assert.equal(messageParses(() => new FullIngestPlanner().plan(session("a", [message(0)]))), miss);
    planner.remove("a");
    assert.equal(save("a"), miss);
    planner.clear();
    assert.equal(save("a"), miss);
    const large = session("large", Array.from({ length: 8193 }, (_, i) => message(i)));
    const expected = planner.plan(large);
    assert.equal(messageParses(() => assert.deepEqual(planner.plan(large), expected)), miss, "slot beyond 8192 stays cold");
});
