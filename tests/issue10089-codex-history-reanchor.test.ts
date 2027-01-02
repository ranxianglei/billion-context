// #10089: codex history normalization (an echoed bili compaction item replaced
// or dropped by client-entry, or an incremental-bootstrap hit with forged
// summaries present) rewrites the client's history in place. The egress ledger
// must re-anchor instead of pairing the new history against pre-compaction
// rows:
//   - rewrite → historyReanchor set → resolveEgressAuthority serves this
//     turn's own core (no stale pairing) and records with reanchor=true
//     (old rows retired, this turn's rows enter fresh above the rid frontier);
//   - no rewrite → unchanged pairing/append behavior.

import { test } from "node:test";
import assert from "node:assert/strict";
import type { IncomingMessage } from "node:http";
import type { Config } from "acp-kernel";
import type { BiliMessage } from "acp-kernel/wire";
import type { Session } from "../src/session.ts";
import type { EgressOpLogStore } from "../src/storage/egress-record.ts";
import { egressReplay, type EgressOp, type EgressViewRow } from "../src/storage/egress-state.ts";
import { resolveEgressAuthority, recordEgressTurnSafely, type EgressAuthorityOutcome } from "../src/server/egress-lane-io.ts";
import { runClientEntry } from "../src/server/client-entry.ts";

process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";

class MemStore implements EgressOpLogStore {
    rows: EgressViewRow[] = [];
    seq = 0;
    egressAppendTurn(sessionId: string, ops: EgressOp[], _baseSeq: number): EgressViewRow[] {
        this.seq += ops.length;
        this.rows = egressReplay(this.rows, ops, sessionId);
        return this.rows;
    }
    egressStateView(): EgressViewRow[] {
        return this.rows;
    }
    egressStateViewAt(): EgressViewRow[] {
        return this.rows;
    }
    egressFlowWalkBack(): { seq: number; view: EgressViewRow[] } | null {
        return { seq: this.seq, view: this.rows };
    }
    egressStateMaxSeq(): number {
        return this.seq;
    }
    egressStateTruncateAfter(): number {
        return 0;
    }
}

const CODEX_UA = "codex_cli_rs/0.1.0 (linux x86_64)";

const userMsg = (id: string, text: string): BiliMessage => ({ id, role: "user", contentType: "text", text });

function codexEntryArgs(input: unknown[], session: Session, incrementalBootstrap?: boolean, onHistoryReanchor?: (v: boolean) => void) {
    const parsed = { model: "gpt-resp", input };
    const bodyBuffer = Buffer.from(JSON.stringify(parsed));
    return {
        protocol: "responses",
        responsesCompact: false,
        parsed,
        bodyBuffer,
        req: { headers: { "user-agent": CODEX_UA } } as unknown as IncomingMessage,
        session,
        config: { modelContextLimit: 128000 } as unknown as Config,
        log: () => undefined,
        runPrepare: async () => {
            throw new Error("runPrepare must not run on a non-trigger turn");
        },
        onPrepared: () => undefined,
        onForm: () => undefined,
        onHistoryReanchor: onHistoryReanchor ?? (() => undefined),
        incrementalBootstrap,
    };
}

const normalInput = () => [{ type: "message", role: "user", content: [{ type: "input_text", text: "continue" }] }];
const echoInput = () => [
    { type: "compaction", id: "fc_bili_local", encrypted_content: "bili:acp:summary retained" },
    { type: "message", role: "user", content: [{ type: "input_text", text: "continue" }] },
];
const dropOnlyInput = () => [
    { type: "compaction", id: "fc_bili_legacy-no-blob" },
    { type: "message", role: "user", content: [{ type: "input_text", text: "continue" }] },
];

test("client-entry: echoed compaction rewrite and incrementalBootstrap+forged summaries set historyReanchor", async () => {
    for (const make of [echoInput, dropOnlyInput]) {
        const session = { id: "s-entry", metadata: {} } as unknown as Session;
        const args = codexEntryArgs(make(), session);
        const out = await runClientEntry(args);
        assert.equal(out.kind, "continue");
        assert.equal(out.form, undefined);
        assert.equal(out.historyReanchor, true, "rewritten history must request a ledger re-anchor");
        assert.ok(!JSON.stringify((args.parsed as { input: unknown[] }).input).includes("fc_bili_"), "the echoed item was normalized in place");
    }

    const bootSession = { id: "s-entry-boot", metadata: { codexForgedSummaries: ["summary"] } } as unknown as Session;
    const bootOut = await runClientEntry(codexEntryArgs(normalInput(), bootSession, true));
    assert.equal(bootOut.kind, "continue");
    assert.equal(bootOut.historyReanchor, true, "bootstrap hit on a forged-summary session re-anchors");

    const noSummarySession = { id: "s-entry-boot2", metadata: {} } as unknown as Session;
    const noSummaryOut = await runClientEntry(codexEntryArgs(normalInput(), noSummarySession, true));
    assert.equal(noSummaryOut.kind, "continue");
    assert.equal(noSummaryOut.historyReanchor, false);

    const noBootOut = await runClientEntry(codexEntryArgs(normalInput(), bootSession, false));
    assert.equal(noBootOut.kind, "continue");
    assert.equal(noBootOut.historyReanchor, false);

    const normalSession = { id: "s-entry-normal", metadata: { codexForgedSummaries: ["summary"] } } as unknown as Session;
    const normalOut = await runClientEntry(codexEntryArgs(normalInput(), normalSession));
    assert.equal(normalOut.kind, "continue");
    assert.equal(normalOut.historyReanchor, false, "an ordinary turn leaves the ledger pairing alone");
});

function recordOutcome(
    st: EgressOpLogStore,
    sessionId: string,
    outcome: EgressAuthorityOutcome,
    log: (level: string, msg: string) => void,
    flags: { armed?: boolean; reanchor?: boolean } = {},
): EgressViewRow[] | null {
    if (outcome.recordCore === null) return null;
    return recordEgressTurnSafely(st, sessionId, {
        prev: outcome.base.length > 0 ? outcome.base : undefined,
        baseSeq: outcome.baseSeq,
        conversation: outcome.recordCore,
        systemText: "sys",
        log,
        ...flags,
    });
}

test("history rewrite re-anchors the egress ledger: no stale pairing, old rows retired, this turn rows enter fresh", () => {
    const st = new MemStore();
    const session = { metadata: {} } as Session;
    const lines: string[] = [];
    const log = (_lvl: string, msg: string) => { lines.push(msg); };
    const sessionId = "s-reanchor";

    const oldCore = [userMsg("a", "old question"), userMsg("b", "old answer")];
    const seed = resolveEgressAuthority({ session, st, sessionId, core: oldCore, log, armed: true });
    assert.equal(seed.bootstrapping, true);
    const seeded = recordOutcome(st, sessionId, seed, log, { armed: true });
    assert.ok(seeded);
    const oldRids = new Map(seeded.filter((r) => r.msgid !== "egress-system").map((r) => [r.msgid, r.rid]));
    assert.deepEqual([...oldRids.keys()], ["a", "b"]);
    const oldMaxRid = Math.max(...seeded.map((r) => r.rid ?? 0));

    const rewrittenCore = [userMsg("h", "compacted handoff summary"), userMsg("n", "new request")];
    const out = resolveEgressAuthority({ session, st, sessionId, core: rewrittenCore, log, armed: true, historyReanchor: true });
    assert.equal(out.swappedCore, null, "no stale pairing: the lane serves this turn's rewritten core");
    assert.equal(out.recordCore, rewrittenCore);
    assert.equal(out.bootstrapping, false);
    assert.ok(lines.some((l) => l.includes("history re-anchor")), "the re-anchor is logged");

    const rows = recordOutcome(st, sessionId, out, log, { armed: true, reanchor: true });
    assert.ok(rows);
    assert.deepEqual(rows.map((r) => r.msgid), ["egress-system", "h", "n"], "old rows retired, this turn's rows entered");
    const newRids = new Map(rows.filter((r) => r.msgid !== "egress-system").map((r) => [r.msgid, r.rid ?? 0]));
    assert.ok((newRids.get("h") ?? 0) > oldMaxRid && (newRids.get("n") ?? 0) > oldMaxRid, "fresh rows mint rids above the old frontier");
    for (const oldRid of oldRids.values()) {
        assert.ok(!rows.some((r) => r.rid === oldRid), `retired rid ${oldRid} is no longer live`);
    }
});

test("no history rewrite keeps pairing and appends without retiring existing rows", () => {
    const st = new MemStore();
    const session = { metadata: {} } as Session;
    const lines: string[] = [];
    const log = (_lvl: string, msg: string) => { lines.push(msg); };
    const sessionId = "s-no-reanchor";

    const seedCore = [userMsg("u1", "question"), userMsg("u2", "answer")];
    const seed = resolveEgressAuthority({ session, st, sessionId, core: seedCore, log, armed: true });
    const seeded = recordOutcome(st, sessionId, seed, log, { armed: true });
    assert.ok(seeded);
    const oldRids = seeded.filter((r) => r.msgid !== "egress-system").map((r) => r.rid ?? 0);
    assert.deepEqual(oldRids, [1, 2]);
    const oldMaxRid = Math.max(...oldRids);

    const appendedCore = [userMsg("u1", "question"), userMsg("u2", "answer"), userMsg("u3", "next")];
    const out = resolveEgressAuthority({ session, st, sessionId, core: appendedCore, log, armed: true, historyReanchor: false });
    assert.ok(out.swappedCore !== null, "known rows pair from the ledger, only the tail is fresh");
    assert.equal(out.tailFrom, 2, "the fresh tail starts at the new row");
    assert.ok(!lines.some((l) => l.includes("history re-anchor")), "no re-anchor on an ordinary turn");

    const rows = recordOutcome(st, sessionId, out, log, { armed: false, reanchor: false });
    assert.ok(rows);
    const live = rows.filter((r) => r.msgid !== "egress-system");
    assert.equal(live.length, 3, "existing rows stay live and the new tail row enters");
    assert.equal(live[0]?.rid, oldRids[0], "paired row keeps its rid");
    assert.equal(live[1]?.rid, oldRids[1], "paired row keeps its rid");
    assert.ok((live[2]?.rid ?? 0) > oldMaxRid, "new tail row enters above the frontier");
});

test("trigger-form echo rewrite publishes historyReanchor before the nested runPrepare", async () => {
    const session = {
        id: "s-entry-trigger",
        metadata: {},
        state: { blocks: [{ active: true }] },
        stats: { lastInputTokensSource: "estimate", lastInputTokens: 0, lastUsageGradeTokens: 0 },
    } as unknown as Session;
    const input = [
        { type: "compaction", id: "fc_bili_local", encrypted_content: "bili:acp:summary retained" },
        { type: "message", role: "user", content: [{ type: "input_text", text: "continue" }] },
        { type: "compaction_trigger" },
    ];
    let published: boolean | undefined;
    let publishedAtPrepare: boolean | undefined;
    const sentinel = new Error("stop inside runPrepare");
    const args = codexEntryArgs(input, session, false, (v) => { published = v; });
    args.runPrepare = async () => {
        publishedAtPrepare = published;
        throw sentinel;
    };
    await assert.rejects(() => runClientEntry(args), (err: unknown) => err === sentinel);
    assert.equal(published, true, "the echo rewrite publishes historyReanchor");
    assert.equal(publishedAtPrepare, true, "historyReanchor is published before the nested runPrepare runs the lane");
    assert.ok(!JSON.stringify((args.parsed as { input: unknown[] }).input).includes("fc_bili_"), "the echoed item was normalized in place");
});
