/**
 * Egress serve-from-log byte identity (seg 4a, proposal discussions/7398,
 * #6785 perf work): rebuildOutboundFromLog must produce EXACTLY the bytes
 * the legacy chain (systemToUser → coreToOpenai → hardenOpenaiAssistantContent)
 * produces for the same messages — that is the claim the shadow comparison
 * in prepare-openai measures, and the precondition for any future swap.
 * Also pins the degrade directions (#3617): corrupted/empty row bytes →
 * null (caller keeps the legacy path), never a partial rebuild.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { isRenderedSummaryMessage } from "acp-kernel";
import { coreToOpenai, type BiliMessage } from "acp-kernel/wire";
import { hardenOpenaiAssistantContent, systemToUser } from "../src/util.ts";
import { egressAppendTurn, egressStateRead, egressStateView } from "../src/storage/egress-state.ts";
import { recordEgressTurn, EgressInvariantFaultError, type EgressOpLogStore } from "../src/storage/egress-record.ts";
import { serveFromLedger } from "../src/server/core-pipeline.ts";
import { rebuildCoreFromLog } from "../src/storage/egress-serve.ts";
import { serveOpenaiOutbound } from "../src/server/prepare-openai.ts";
import { openSqliteDatabase } from "../src/storage/driver.ts";
import { migrateSchema } from "../src/storage/schema.ts";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

process.env.BILI_PERSIST_ZSTD = "0";
const hermetic = fs.mkdtempSync(path.join(os.tmpdir(), "bili-egress-serve-hermetic-"));
process.env.BILI_CONFIG_FILE = path.join(hermetic, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "legacy";

interface Harness {
    db: ReturnType<typeof openSqliteDatabase>["db"];
    store: EgressOpLogStore;
    dir: string;
}

function open(): Harness {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-egress-serve-"));
    const { db } = openSqliteDatabase(path.join(dir, "index.db"));
    migrateSchema(db);
    const store = {
        egressAppendTurn: (sid: string, ops: Parameters<typeof egressAppendTurn>[2], baseSeq: number, nowMs: number) => egressAppendTurn(db, sid, ops, nowMs, { baseSeq }),
        egressStateView: (sid: string) => egressStateRead(db, sid),
 
        egressStateMaxSeq: (sid: string) => (db.prepare(`SELECT COALESCE(MAX(op_seq), 0) AS mx FROM egress_flow WHERE session_id = ?`).get(sid) as { mx: number }).mx,
    };
    return { db, store, dir };
}

function close(H: Harness): void {
    H.db.close();
    fs.rmSync(H.dir, { recursive: true, force: true });
}

const M = (id: string, text: string, role: "user" | "assistant" = "user"): BiliMessage =>
    ({ id, role, contentType: "text", text } as BiliMessage);

function legacyChain(msgs: BiliMessage[]): unknown {
    return hardenOpenaiAssistantContent(coreToOpenai(systemToUser(msgs, (m) => isRenderedSummaryMessage(m))));
}

// #8856: recorded bytes now carry the record-time citation tag (every
// addressable, non-tool-call row), so the rebuilt elements show
// `<tag>\n<text>` where the legacy chain shows `<text>`. This file's claim is
// the REBUILD pipeline's identity (re-voicing, hardening, ordering) — the tag
// layer itself is pinned in tests/egress-acp-tag-8856.test.ts and the B-P1-1
// proxy-surgery test. Strip the leading tag run off the rebuilt side; the
// legacy fixtures carry no tags, so the comparison stays honest.
function stripLeadingTags(x: unknown): unknown {
    const TAG = /^\x3cacp\b[^>]*>[^\x3c]*\x3c\/acp>\n?/;
    if (typeof x === "string") {
        let s = x;
        for (;;) {
            const m = TAG.exec(s);
            if (m === null) return s;
            s = s.slice(m[0].length);
        }
    }
    if (Array.isArray(x)) return x.map(stripLeadingTags);
    if (x !== null && typeof x === "object") {
        return Object.fromEntries(Object.entries(x as Record<string, unknown>).map(([k, v]) => [k, stripLeadingTags(v)]));
    }
    return x;
}

test("byte identity: plain text conversation rebuilds EXACTLY the legacy elements", () => {
    const H = open();
    try {
        const S = "sess-s1";
        const msgs: BiliMessage[] = [M("a", "hello"), M("b", "world", "assistant"), M("c", "third")];
        let view = recordEgressTurn({ store: H.store, sessionId: S, prev: undefined, conversation: msgs, systemText: "SYS", nowMs: 1000 });
        const reb = serveOpenaiOutbound(view);
        assert.ok(reb !== null);
        assert.equal(JSON.stringify(stripLeadingTags(reb!)), JSON.stringify(legacyChain(msgs)), "rebuilt elements are byte-identical to the legacy chain (modulo the record-time tag layer, #8856)");
        // steady turn: tail append keeps identity on the replayed (table) view.
        // #8908: the record leg's conversation is the requestCore REBUILT from the
        // log (rebuildCoreFromLog) plus the new reply — exactly what the production
        // reply-record path feeds (egress-lane-io.ts recordEgressReply). Those rows
        // carry the record-time rid tag, so the re-sent rows bind by rid. Bare
        // client-id rows carry no rid signal and would re-enter fresh under rid-only
        // binding (the idless case #8908 defers), so this test rebuilds from the log
        // instead of re-sending the original client-id messages.
        const requestCore = rebuildCoreFromLog(view);
        assert.ok(requestCore !== null);
        view = recordEgressTurn({ store: H.store, sessionId: S, prev: view, conversation: [...requestCore, M("d", "fourth", "assistant")], systemText: "SYS", nowMs: 2000 });
        const fromTable = egressStateView(H.db, S);
        const reb2 = serveOpenaiOutbound(fromTable);
        assert.ok(reb2 !== null);
        assert.equal(JSON.stringify(stripLeadingTags(reb2!)), JSON.stringify(legacyChain([...msgs, M("d", "fourth", "assistant")])), "table-replayed view stays byte-identical");
    } finally {
        close(H);
    }
});

test("byte identity: acp_summary rows re-voice to user exactly like the legacy chain", () => {
    const H = open();
    try {
        const S = "sess-s2";
        const msgs: BiliMessage[] = [M("a", "hello"), { id: "acp_summary_1", role: "system", contentType: "text", text: "<summary>...</summary>" } as BiliMessage, M("c", "third")];
        const view = recordEgressTurn({ store: H.store, sessionId: S, prev: undefined, conversation: msgs, systemText: undefined, nowMs: 1000 });
        const reb = serveOpenaiOutbound(view);
        assert.ok(reb !== null);
        assert.equal(JSON.stringify(stripLeadingTags(reb!)), JSON.stringify(legacyChain(msgs)), "summary re-voicing is byte-identical");
    } finally {
        close(H);
    }
});

test("degrade #1: corrupted row bytes → null (whole turn stays legacy)", () => {
    const H = open();
    try {
        const S = "sess-s3";
        const msgs: BiliMessage[] = [M("a", "hello"), M("b", "world", "assistant")];
        const view = recordEgressTurn({ store: H.store, sessionId: S, prev: undefined, conversation: msgs, systemText: undefined, nowMs: 1000 });
        const corrupted = view.map((r) => r.msgid === "a" ? { ...r, bytes: "not-json{{" } : r);
        assert.equal(serveOpenaiOutbound(corrupted), null, "any corrupt row nulls the whole rebuild");
    } finally {
        close(H);
    }
});

test("degrade #2: empty row bytes / bad role → null", () => {
    const H = open();
    try {
        const S = "sess-s4";
        const msgs: BiliMessage[] = [M("a", "hello")];
        const view = recordEgressTurn({ store: H.store, sessionId: S, prev: undefined, conversation: msgs, systemText: undefined, nowMs: 1000 });
        const empty = view.map((r) => r.msgid === "a" ? { ...r, bytes: "" } : r);
        assert.equal(serveOpenaiOutbound(empty), null, "an empty-bytes row is unrebuildable");
        const badRole = view.map((r) => r.msgid === "a" ? { ...r, bytes: JSON.stringify({ id: "a", role: "weird", contentType: "text", text: "x" }) } : r);
        assert.equal(rebuildCoreFromLog(badRole), null, "a role outside the core whitelist is unrebuildable");
        void S;
    } finally {
        close(H);
    }
});

test("byte identity: tool rows rebuild (the CAS body carries the sidecars)", () => {
    const H = open();
    try {
        const S = "sess-s5";
        const callMsg = { id: "t0", role: "assistant", contentType: "tool-call", text: "\"{\\\"q\\\":1}\"", toolCallId: "call_1", toolName: "bash" } as BiliMessage;
        const toolMsg = { id: "t1", role: "tool", contentType: "text", text: "result", toolCallId: "call_1", toolName: "bash" } as BiliMessage;
        const msgs: BiliMessage[] = [M("a", "hello"), callMsg, toolMsg, M("b", "after", "assistant")];
        const view = recordEgressTurn({ store: H.store, sessionId: S, prev: undefined, conversation: msgs, systemText: undefined, nowMs: 1000 });
        const reb = serveOpenaiOutbound(view);
        assert.ok(reb !== null, "tool rows rebuild — the recorded CAS bytes are the full core message (toolCallId/toolName included)");
        assert.equal(JSON.stringify(stripLeadingTags(reb!)), JSON.stringify(legacyChain(msgs)), "tool-heavy conversation is byte-identical to the legacy chain");
    } finally {
        close(H);
    }
});

test("byte identity survives compaction: fold shape → base row → still identical", () => {
    const H = open();
    try {
        const S = "sess-s6";
        const five: BiliMessage[] = [M("a", "1"), M("b", "2", "assistant"), M("c", "3"), M("d", "4", "assistant"), M("e", "5")];
        let view = recordEgressTurn({ store: H.store, sessionId: S, prev: undefined, conversation: five, systemText: undefined, nowMs: 1000 });
        const folded: BiliMessage[] = [M("a", "1"), { id: "acp_summary_9", role: "system", contentType: "text", text: "<summary>2..4</summary>" } as BiliMessage, M("e", "5")];
        view = recordEgressTurn({ store: H.store, sessionId: S, prev: view, conversation: folded, systemText: undefined, nowMs: 2000, fold: true });
        const fromTable = egressStateView(H.db, S);
        assert.equal(fromTable.length, 3, "view is the folded shape (a + summary + e)");
        const reb = serveOpenaiOutbound(fromTable);
        assert.ok(reb !== null);
        assert.equal(JSON.stringify(stripLeadingTags(reb!)), JSON.stringify(legacyChain(folded)), "post-compaction rebuild is byte-identical");
    } finally {
        close(H);
    }
});

// --- serveFromLedger (#9176): the READ half's loud contract ---
// With the host-side splice gone, an authoritative turn's served wire IS the
// ledger view. A null rebuild (log gap / out-of-scope row) must fail loud —
// serving kernel output (or a tail-only view) beside the ledger is the exact
// desync #9176 removes.
test("serveFromLedger: authoritative turn with a corrupt row fails loud, never serves beside the ledger", () => {
    const H = open();
    try {
        const S = "sess-sfl-corrupt";
        const msgs: BiliMessage[] = [M("a", "hello"), M("b", "world", "assistant")];
        const view = recordEgressTurn({ store: H.store, sessionId: S, prev: undefined, conversation: msgs, systemText: undefined, nowMs: 1000 });
        assert.ok(view !== null);
        // Corrupt one content row (index >= 1 is never the system row).
        const corrupt = view.map((r, i) => (i === 1 ? { ...r, bytes: "{not json" } : r));
        let called = 0;
        assert.throws(
            () => serveFromLedger(corrupt, true, () => { called++; }),
            (err: unknown) => err instanceof EgressInvariantFaultError,
        );
        assert.equal(called, 0, "onRebuilt must not run on a null rebuild");
    } finally { close(H); }
});

test("serveFromLedger: healthy authoritative turn replays the ledger view into onRebuilt", () => {
    const H = open();
    try {
        const S = "sess-sfl-healthy";
        const msgs: BiliMessage[] = [M("a", "hello"), M("b", "world", "assistant"), M("c", "third")];
        const view = recordEgressTurn({ store: H.store, sessionId: S, prev: undefined, conversation: msgs, systemText: undefined, nowMs: 1000 });
        assert.ok(view !== null);
        const seen: BiliMessage[][] = [];
        serveFromLedger(view, true, (r) => { seen.push(r); });
        assert.equal(seen.length, 1, "onRebuilt ran exactly once");
        assert.deepEqual(seen[0].map((m) => m.id), ["a", "b", "c"]);
        assert.equal(stripLeadingTags(seen[0][0].text ?? "") as string, "hello", "record-time citation tag stripped for comparison");
    } finally { close(H); }
});

test("serveFromLedger: non-authoritative (no swap) or unrecorded turn is a no-op", () => {
    const H = open();
    try {
        const S = "sess-sfl-noop";
        const msgs: BiliMessage[] = [M("a", "hello")];
        const view = recordEgressTurn({ store: H.store, sessionId: S, prev: undefined, conversation: msgs, systemText: undefined, nowMs: 1000 });
        assert.ok(view !== null);
        let called = 0;
        serveFromLedger(view, false, () => { called++; });
        serveFromLedger(null, true, () => { called++; });
        assert.equal(called, 0);
    } finally { close(H); }
});
