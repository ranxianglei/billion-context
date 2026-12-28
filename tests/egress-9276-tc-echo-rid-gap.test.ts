/**
 * #9276 — egress ledger rid gaps: echoed tool-call rows consumed fresh rids
 * at ingress but were never recorded.
 *
 * Mechanism (proven against the opencode delta-resend gate evidence):
 *  1. The res tool-call rows recorded at save() must canonicalize bytes.id to
 *     r<rid> (owner directive 2026-12-19: "a res row's identity is the server
 *     rid, never a content hash"). stampEgressOpCitations' tool-call branch
 *     DROPPED that rewrite — the #8856 arguments-corruption exemption skips
 *     the re-serialization — so the recorded rows kept their unbindable birth
 *     id (the h_ content hash pre-#9271, the "" birth marker after).
 *  2. The next turn's incremental assembly re-echoes those rows from
 *     rebuildCoreFromLog — unbindable id, no citation tag (tool-call rows are
 *     exempt), no direction in bytes. Ingress cannot bind them (row.rid unset,
 *     declaredRid unset; and even with an r<rid> id the derived direction
 *     "req" fails the #8841 direction guard against the ledger's "res") and
 *     consumes fresh rids from the frontier.
 *  3. The seed rows sit OUTSIDE the kernel tail, so the record leg never
 *     writes them — the consumed rids become permanent holes, growing with
 *     every echoed tool-call row (the issue's evidence: gaps 4,5 then 12-15
 *     then 20-24 ..., ack watermark jumping 1 → 7 → 17 → 25).
 *
 * Fixes under test:
 *  (a) stampEgressOpCitations persists the r<rid> id rewrite for tool-call
 *      rows (bytes.id only — the arguments text is never touched);
 *  (b) the #8841 direction guard is inert for binds keyed by the server-
 *      issued r<rid> (the rid IS the identity, #9013): the derived-direction
 *      default must not reject a row that explicitly claims a ledger rid.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { recordEgressTurnDelta, recordEgressGenerationOrphanEx, type EgressOpLogStore, type EgressSourceMsg } from "../src/storage/egress-record.ts";
import { planEgressTurn } from "../src/server/egress-turn-planner.ts";;
import { rebuildCoreFromLog } from "../src/storage/egress-serve.ts";
import { stampEgressRids } from "../src/server/egress-lane-io.ts";
import { openSqliteDatabase } from "../src/storage/driver.ts";
import { type BiliMessage } from "acp-kernel/wire";

process.env.BILI_PERSIST_ZSTD = "0";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-egress-9276-"));
process.env.BILI_CONFIG_FILE = path.join(dir, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_TEST_FORCE_FULL_DDL = "1";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";

setRegistryForTest({});
const stores: SessionStore[] = [];
function openStore(): EgressOpLogStore {
    const s = new SessionStore({ dir: path.join(dir, "sessions"), enabled: true, debounceMs: 15 });
    stores.push(s);
    _setStoreForTest(s);
    const st = s.egressOpLogStore();
    assert.ok(st, "unified egress op-log store present");
    return st;
}
const dbOf = (st: EgressOpLogStore) => (st as unknown as { db: ReturnType<typeof openSqliteDatabase>["db"] }).db;

let now = 1_000;

test("#9276 echoed tool-call rows bind to their ledger rids — the flow stays rid-dense", () => {
    const st = openStore();
    const sid = "ses_9276";

    // --- turn 1: one user request, then a two-tool-call reply captured at generation ---
    const user = { id: "", role: "user", contentType: "text", text: "review this diff" };
    const stampedUser = stampEgressRids(st, sid, [user] as unknown as BiliMessage[], "SYS", {}) as Array<{ ledgerSeq?: number }>;
    assert.equal(stampedUser[0]!.ledgerSeq, 1, "turn-1 user takes the first rid");
    recordEgressTurnDelta(planEgressTurn({
        store: st,
        sessionId: sid,
        prev: st.egressStateView(sid),
        baseSeq: st.egressStateMaxSeq(sid),
        conversation: stampedUser as unknown as EgressSourceMsg[],
        systemText: "SYS",
        nowMs: (now += 1_000),
        armed: false,
    }));

    const tc1 = recordEgressGenerationOrphanEx({
        store: st,
        sessionId: sid,
        message: { id: "", role: "assistant", contentType: "tool-call", text: '{"path":"x"}', toolName: "read", toolCallId: "call_1" } as EgressSourceMsg,
        nowMs: (now += 1_000),
        distinctGeneration: true,
    });
    const tc2 = recordEgressGenerationOrphanEx({
        store: st,
        sessionId: sid,
        message: { id: "", role: "assistant", contentType: "tool-call", text: '{"command":"ls"}', toolName: "shell", toolCallId: "call_2" } as EgressSourceMsg,
        nowMs: (now += 1_000),
        distinctGeneration: true,
    });
    assert.equal(tc1!.rid, 2);
    assert.equal(tc2!.rid, 3);

    // (a): the recorded bytes carry the server-issued id, never the content hash.
    const bytesOf = (rid: number): { id?: string; text?: string; toolCallId?: string } => {
        const row = dbOf(st)
            .prepare("SELECT bytes FROM egress_flow WHERE session_id = ? AND rid = ? AND row_type = 'I' ORDER BY op_seq LIMIT 1")
            .get(sid, rid) as { bytes: string } | null;
        assert.ok(row, `flow row rid=${rid}`);
        return JSON.parse(row.bytes) as { id?: string; text?: string; toolCallId?: string };
    };
    assert.equal(bytesOf(2).id, "r2", "res tool-call row's bytes.id must be canonicalized to r<rid> (owner directive 2026-12-19)");
    assert.equal(bytesOf(3).id, "r3");
    // The arguments text and the toolCallId sidecar survive the id rewrite byte-exact.
    assert.equal(bytesOf(2).text, '{"path":"x"}');
    assert.equal(bytesOf(2).toolCallId, "call_1");
    assert.equal(bytesOf(3).text, '{"command":"ls"}');
    assert.equal(bytesOf(3).toolCallId, "call_2");

    // --- turn 2: incremental resend — the seed echoes the ledger, the tail is fresh ---
    const view = st.egressStateView(sid);
    const anchorIdx = view.findIndex((r) => r.rid === 3);
    assert.ok(anchorIdx >= 0, "the anchor row is in the view");
    const seed = rebuildCoreFromLog(view.slice(0, anchorIdx + 1));
    assert.ok(seed, "the ledger seed rebuilds");
    assert.equal(seed.length, 3, "seed = user + two echoed tool calls (system rows skipped)");
    const tr1 = { id: "", role: "tool", contentType: "tool-result", toolCallId: "call_1", text: "result1" };
    const tr2 = { id: "", role: "tool", contentType: "tool-result", toolCallId: "call_2", text: "result2" };
    const core = [...seed, tr1, tr2];
    const stamped = stampEgressRids(st, sid, core as unknown as BiliMessage[], undefined, { incrementalResend: true }) as Array<{ ledgerSeq?: number }>;

    // (a)+(b): the echoed tool-call rows BIND to their ledger rids — they never
    // re-mint. (Before the fix the echoes took fresh 4,5 and the fresh tail was
    // pushed to 6,7 — the exact hole pattern in the issue's evidence.)
    assert.equal(stamped[0]!.ledgerSeq, 1, "the user echo binds to rid 1");
    assert.equal(stamped[1]!.ledgerSeq, 2, "the tool-call echo binds to rid 2 (never re-minted)");
    assert.equal(stamped[2]!.ledgerSeq, 3, "the tool-call echo binds to rid 3 (never re-minted)");
    assert.equal(stamped[seed.length]!.ledgerSeq, 4, "the first tool result takes rid 4");
    assert.equal(stamped[seed.length + 1]!.ledgerSeq, 5, "the second tool result takes rid 5");

    // The record leg lands the kernel tail (the seed is the server's own view,
    // never re-recorded); the flow stays rid-dense from 1.
    recordEgressTurnDelta(planEgressTurn({
        store: st,
        sessionId: sid,
        prev: st.egressStateView(sid),
        baseSeq: st.egressStateMaxSeq(sid),
        conversation: stamped.slice(seed.length) as unknown as EgressSourceMsg[],
        systemText: undefined,
        nowMs: (now += 1_000),
        armed: false,
    }));
    const rids = dbOf(st)
        .prepare("SELECT DISTINCT rid FROM egress_flow WHERE session_id = ? AND rid >= 1 ORDER BY rid")
        .all(sid)
        .map((r) => (r as { rid: number }).rid);
    assert.deepEqual(rids, [1, 2, 3, 4, 5], "flow rids dense from 1 — no issued-but-unrecorded holes (#9276)");
});

test("#9276 a third turn keeps binding — the hole count does not grow with echoed tool calls", () => {
    const st = openStore();
    const sid = "ses_9276_c";

    // Turn 1: user + one tool-call reply.
    const user = { id: "", role: "user", contentType: "text", text: "go" };
    const stampedUser = stampEgressRids(st, sid, [user] as unknown as BiliMessage[], "SYS", {}) as Array<{ ledgerSeq?: number }>;
    recordEgressTurnDelta(planEgressTurn({
        store: st, sessionId: sid,
        prev: st.egressStateView(sid), baseSeq: st.egressStateMaxSeq(sid),
        conversation: stampedUser as unknown as EgressSourceMsg[],
        systemText: "SYS", nowMs: (now += 1_000), armed: false,
    }));
    recordEgressGenerationOrphanEx({
        store: st, sessionId: sid,
        message: { id: "", role: "assistant", contentType: "tool-call", text: '{"path":"y"}', toolName: "read", toolCallId: "call_9" } as EgressSourceMsg,
        nowMs: (now += 1_000), distinctGeneration: true,
    });

    // Turn 2: seed echoes the tool call, tail = one tool result; reply = one more tool call.
    const view2 = st.egressStateView(sid);
    const anchor2 = view2.findIndex((r) => r.rid === 2);
    const seed2 = rebuildCoreFromLog(view2.slice(0, anchor2 + 1))!;
    const tr = { id: "", role: "tool", contentType: "tool-result", toolCallId: "call_9", text: "done" };
    const stamped2 = stampEgressRids(st, sid, [...seed2, tr] as unknown as BiliMessage[], undefined, { incrementalResend: true }) as Array<{ ledgerSeq?: number }>;
    assert.equal(stamped2[1]!.ledgerSeq, 2, "the echoed tool call keeps rid 2");
    assert.equal(stamped2[seed2.length]!.ledgerSeq, 3, "the tool result takes rid 3");
    recordEgressTurnDelta(planEgressTurn({
        store: st, sessionId: sid,
        prev: st.egressStateView(sid), baseSeq: st.egressStateMaxSeq(sid),
        conversation: stamped2.slice(seed2.length) as unknown as EgressSourceMsg[],
        systemText: undefined, nowMs: (now += 1_000), armed: false,
    }));
    recordEgressGenerationOrphanEx({
        store: st, sessionId: sid,
        message: { id: "", role: "assistant", contentType: "tool-call", text: '{"command":"pwd"}', toolName: "shell", toolCallId: "call_10" } as EgressSourceMsg,
        nowMs: (now += 1_000), distinctGeneration: true,
    });

    // Turn 3: the seed now echoes TWO tool calls (rid 2 and rid 4) plus the
    // first tool result (rid 3, tagged — binds by its declared rid) — every
    // echoed row must bind, none may re-mint.
    const view3 = st.egressStateView(sid);
    const anchor3 = view3.findIndex((r) => r.rid === 4);
    const seed3 = rebuildCoreFromLog(view3.slice(0, anchor3 + 1))!;
    assert.equal(seed3.length, 4, "seed = user + echoed tc + echoed tr + echoed tc");
    const tr2 = { id: "", role: "tool", contentType: "tool-result", toolCallId: "call_10", text: "pwd out" };
    const stamped3 = stampEgressRids(st, sid, [...seed3, tr2] as unknown as BiliMessage[], undefined, { incrementalResend: true }) as Array<{ ledgerSeq?: number; role?: string }>;
    const seedRids = stamped3.slice(0, seed3.length).map((m) => m.ledgerSeq);
    assert.deepEqual(seedRids, [1, 2, 3, 4], "every echoed row binds to its ledger rid (user 1, tc 2, tr 3, tc 4)");
    assert.equal(stamped3[seed3.length]!.ledgerSeq, 5, "the fresh tool result takes rid 5");

    recordEgressTurnDelta(planEgressTurn({
        store: st, sessionId: sid,
        prev: st.egressStateView(sid), baseSeq: st.egressStateMaxSeq(sid),
        conversation: stamped3.slice(seed3.length) as unknown as EgressSourceMsg[],
        systemText: undefined, nowMs: (now += 1_000), armed: false,
    }));
    const rids = dbOf(st)
        .prepare("SELECT DISTINCT rid FROM egress_flow WHERE session_id = ? AND rid >= 1 ORDER BY rid")
        .all(sid)
        .map((r) => (r as { rid: number }).rid);
    assert.deepEqual(rids, [1, 2, 3, 4, 5], "flow rids stay dense across three turns (#9276)");
});

test("#9276 negative direction — a DRIFTED echo of a tool call still fails loud on an armed lane, never silently re-binds or duplicates", () => {
    const st = openStore();
    const sid = "ses_9276_neg";

    // Turn 1: user + one tool-call reply.
    const user = { id: "", role: "user", contentType: "text", text: "go" };
    const stampedUser = stampEgressRids(st, sid, [user] as unknown as BiliMessage[], "SYS", {}) as Array<{ ledgerSeq?: number }>;
    recordEgressTurnDelta(planEgressTurn({
        store: st, sessionId: sid,
        prev: st.egressStateView(sid), baseSeq: st.egressStateMaxSeq(sid),
        conversation: stampedUser as unknown as EgressSourceMsg[],
        systemText: "SYS", nowMs: (now += 1_000), armed: false,
    }));
    recordEgressGenerationOrphanEx({
        store: st, sessionId: sid,
        message: { id: "", role: "assistant", contentType: "tool-call", text: '{"path":"y"}', toolName: "read", toolCallId: "call_9" } as EgressSourceMsg,
        nowMs: (now += 1_000), distinctGeneration: true,
    });

    // Turn 2: the seed echoes the tool call, but its arguments DRIFTED from the
    // ledger (client corruption / an edit). The r<rid> bind must NOT silently
    // swallow the drift: on an armed lane the U the diff produces is rejected
    // loud (EgressInvariantFaultError) — nothing is written.
    const view = st.egressStateView(sid);
    const anchorIdx = view.findIndex((r) => r.rid === 2);
    const seed = rebuildCoreFromLog(view.slice(0, anchorIdx + 1))!;
    const drifted = [...seed];
    drifted[1] = { ...drifted[1]!, text: '{"path":"TAMPERED"}' };
    const tr = { id: "", role: "tool", contentType: "tool-result", toolCallId: "call_9", text: "done" };
    const stamped = stampEgressRids(st, sid, [...drifted, tr] as unknown as BiliMessage[], undefined, { incrementalResend: true }) as Array<{ ledgerSeq?: number }>;
    assert.equal(stamped[1]!.ledgerSeq, 2, "the drifted echo still binds to its ledger rid (the rid IS the identity)");
    // Full-path shape: the whole view (echoes included) is the record
    // conversation — this is where a drifted echo meets the record leg.
    assert.throws(
        () =>
            recordEgressTurnDelta(planEgressTurn({
                store: st, sessionId: sid,
                prev: st.egressStateView(sid), baseSeq: st.egressStateMaxSeq(sid),
                conversation: stamped as unknown as EgressSourceMsg[],
                systemText: undefined, nowMs: (now += 1_000), armed: true,
            })),
        /Egress|frozen|invariant/i,
        "an armed lane refuses the drifted rewrite — loud, nothing written",
    );
    const rows = dbOf(st)
        .prepare("SELECT COUNT(*) AS n FROM egress_flow WHERE session_id = ? AND row_type = 'I' AND rid = 2")
        .get(sid) as { n: number };
    assert.equal(rows.n, 1, "the drifted row did NOT duplicate into a second rid-2 insert");
});

test.after(() => {
    for (const s of stores) s.closeQuietly();
});
