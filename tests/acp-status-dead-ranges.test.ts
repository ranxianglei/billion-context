import { test } from "node:test";
import assert from "node:assert/strict";
import type { Config, CoreMessage } from "acp-kernel";
import { createCore, createInitialState, assignRefs, emptyRefMap, defaultConfig } from "acp-kernel";
import type { Session } from "../src/session.ts";
import { handleAcpStatus, liveCompressionRanges } from "../src/acp-status.ts";
import { recordDeadRange } from "../src/dead-ranges.ts";

function textMsg(id: string, role: "user" | "assistant", text: string): CoreMessage {
    return { id, role, contentType: "text", text };
}

interface Ctx {
    core: ReturnType<typeof createCore>;
    config: Config;
    messages: CoreMessage[];
    session: Session;
}

function makeCtxWithRefs(): Ctx {
    const msgs: CoreMessage[] = [];
    for (let i = 1; i <= 12; i++) {
        msgs.push(textMsg(`raw_${i}`, i % 2 === 1 ? "user" : "assistant", "x".repeat(5000)));
    }
    const session = {
        id: "acp-status-dead-ranges-test",
        meta: {},
        stats: { requests: 0, tokensSaved: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, cacheSamples: 0, lastInputTokens: 15000, compressCreditTokens: 0, contextTokens: 0 },
        metadata: {},
        state: createInitialState(),
        createdAt: Date.now(),
        lastSeen: Date.now(),
        blockContents: new Map(),
        inFlight: 0,
        persisted: false,
    } as unknown as Session;
    const res = assignRefs(msgs, { existing: emptyRefMap(), nextIndex: 0 });
    session.state.messageRefs = res.map;
    return { core: createCore(), config: defaultConfig(200000), messages: msgs, session };
}

function rangeLines(report: string): string[] {
    const idx = report.indexOf("Compressible ranges");
    if (idx === -1) return [];
    return report.slice(idx).split("\n").filter((l) => /^\s{2}m\d{5}–/.test(l));
}

test("#9847: a range recorded structurally dead is no longer advertised; live ranges stay (control)", () => {
    const ctx = makeCtxWithRefs();
    const before = liveCompressionRanges(ctx);
    assert.ok(before && before.ranges.length === 3, `fixture sanity: 3 compressible ranges offered (got ${before?.ranges.length ?? "undefined"})`);
    const dead = before.ranges[1]!;
    const liveOld = before.ranges[0]!;
    const liveNew = before.ranges[2]!;
    const beforeLines = rangeLines(handleAcpStatus({}, ctx).text);
    assert.equal(beforeLines.length, 1, `fixture sanity: adjacent ranges merge into one report line (got ${beforeLines.join(" | ")})`);
    assert.ok(beforeLines[0]!.includes("m00001–m00012"), `fixture sanity: report lists the full span before the record (got ${beforeLines[0]})`);

    recordDeadRange(ctx.session, dead.startRef, dead.endRef, []);

    const after = liveCompressionRanges(ctx);
    assert.ok(after, "nudge stays armed");
    assert.ok(
        !after.ranges.some((r) => r.startRef === dead.startRef && r.endRef === dead.endRef),
        `recorded-dead range ${dead.startRef}:${dead.endRef} must not be advertised`,
    );
    assert.ok(
        after.ranges.some((r) => r.startRef === liveOld.startRef && r.endRef === liveOld.endRef),
        `live control range ${liveOld.startRef}:${liveOld.endRef} must still be advertised`,
    );
    assert.ok(
        after.ranges.some((r) => r.startRef === liveNew.startRef && r.endRef === liveNew.endRef),
        `live control range ${liveNew.startRef}:${liveNew.endRef} must still be advertised`,
    );

    const afterLines = rangeLines(handleAcpStatus({}, ctx).text);
    assert.ok(!afterLines.some((l) => l.includes(dead.startRef) || l.includes(dead.endRef)), `report must not list the dead span ${dead.startRef}–${dead.endRef}: ${afterLines.join(" | ")}`);
    assert.ok(afterLines.some((l) => l.includes("m00001–m00004")), `report still lists the earlier live range (control): ${afterLines.join(" | ")}`);
    assert.ok(afterLines.some((l) => l.includes("m00009–m00012")), `report still lists the later live range (control): ${afterLines.join(" | ")}`);
});
