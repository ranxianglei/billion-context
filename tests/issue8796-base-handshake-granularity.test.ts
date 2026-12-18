/**
 * #8796: the base handshake's granularity mismatch — client entries are
 * WIRE-ITEM granular (the responses lane declares an element as a RUN of
 * adjacent equal ids: one host message fans out into several wire items
 * sharing the assistant step's id, #8732), but the recorded prefix is
 * ELEMENT granular (egressFlowElementsUpToRid counts HEAD rows; part rows
 * merge into their head). On master the positional scan compared
 * prefix[i] against entries[i].id, so ANY ledger containing a ≥2-block
 * assistant reply 400'd every fresh process's first request at element 2
 * (prefix[next message] vs entries[2nd item of the fan-out run]) — the
 * exact gate failure:
 *   envelope_base_mismatch — branch diverges from the recorded prefix at
 *   element 2 (client "msg_27ef70e49001zHcVu3rZWBbmBQ" vs server
 *   "msg_27ef78ba7001g0uf8AS4LithVl")
 * and the hidden second half — the `slice(prefix.length)` tail cut sliced a
 * fan-out prefix MID-RUN (re-shipping recorded items, or — with a run-
 * granular cut — dropping the anchor element's unrecorded continuation).
 *
 * The tests run the server's OWN code path (parseEnvelopeForLane →
 * resolveBaseEnvelope → buildAck) against a REAL UnifiedStore whose flow
 * shape is produced by the real record path (recordEgressTurn): a fan-out
 * element is recorded as head + `#p<k>` part rows — every part row carries
 * its own rid — exactly the ledger shape the gate DB shows
 * (rid5-9 = msg_27ef70e49001 head part_num NULL + 4 part rows).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { UnifiedStore } from "../src/storage/store.ts";
import { recordEgressTurn, type EgressSourceMsg } from "../src/storage/egress-record.ts";
import { parseEnvelope, parseEnvelopeForLane, buildAck, EnvelopeRejectError } from "../src/server/envelope.js";
import { _resetStoreForTest, _setStoreForTest } from "../src/persist.js";

process.env.NODE_ENV = "test";
process.env.BILI_PERSIST_ZSTD = "0";
process.env.BILI_STORAGE_UNIFIED = "full";

function openStore(dir: string): UnifiedStore {
    const saved = process.env.BILI_ROLLOUT_EGRESS_PLANE;
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
    try {
        return UnifiedStore.open(join(dir, "index.db"));
    } finally {
        if (saved === undefined) delete process.env.BILI_ROLLOUT_EGRESS_PLANE;
        else process.env.BILI_ROLLOUT_EGRESS_PLANE = saved;
    }
}

/** A conversation source message (the record path's input — one row per
 *  core; a fan-out element is recorded as head + `#p<k>` parts). */
const M = (id: string, text: string, role = "user") => ({ id, role, contentType: "text", text }) as EgressSourceMsg;

/** Responses-lane wire entries (what the client's x_bili_env carries). */
const USER = (id: string, text: string) => ({ id, msg: { role: "user", content: text } });
const MSG = (id: string, text = "block") => ({ id, msg: { role: "assistant", content: [{ type: "output_text", text }] } });
const THINK = (id: string) => ({ id, msg: { type: "reasoning", summary: [] } });
const CALL = (id: string, callId = "call_1") => ({ id, msg: { type: "function_call", name: "read", call_id: callId, arguments: "{}" } });
const OUTPUT = (id: string, callId: string) => ({ id, msg: { type: "function_call_output", call_id: callId, output: "ok" } });

let now = 1_000;
function record(store: UnifiedStore, sid: string, msgs: EgressSourceMsg[]) {
    return recordEgressTurn({
        store,
        sessionId: sid,
        prev: store.egressStateView(sid),
        baseSeq: store.egressStateMaxSeq(sid),
        conversation: msgs,
        systemText: "SYS",
        nowMs: (now += 1_000),
        armed: false,
    });
}

/** The rid buildAck would ack as the base: the view walk's last rid>0
 *  (envelope.ts currentBaseRid — the same definition). */
function ackedBaseRid(store: UnifiedStore, sid: string): number {
    const view = store.egressStateView(sid);
    for (let i = view.length - 1; i >= 0; i--) {
        const rid = view[i].rid;
        if (rid !== undefined && rid > 0) return rid;
    }
    return 0;
}

/** Install the real store as the global so parseEnvelope and buildAck
 *  resolve through getStore()?.egressOpLogStore() against it. */
function installStore(store: UnifiedStore): void {
    _setStoreForTest({
        egressOpLogStore: () => store,
        closeQuietly: () => undefined, // _resetStoreForTest closes whatever is installed
        setSessionCommitListener: (_fn: unknown) => undefined,
    } as never);
}

/** The sessions row the session API would have created — buildAck and
 *  setEgressBaseRid persist the base with an UPDATE on sessions; without
 *  the row they match 0 rows and silently persist nothing. */
function seedSession(dir: string, sid: string): void {
    const db = new DatabaseSync(join(dir, "index.db"));
    db.prepare("INSERT INTO sessions (session_id, created_at, updated_at) VALUES (?, ?, ?)").run(sid, 1_000, 1_000);
    db.close();
}

test("#8796 the gate's sequence on a REAL store: empty ledger → create with a fan-out reply → a FRESH process's base handshake resolves (master: 400 at element 2)", () => {
    const dir = mkdtempSync(join(tmpdir(), "bili-8796-seq-"));
    const store = openStore(dir);
    installStore(store);
    try {
        const S = "s8796-seq";
        seedSession(dir, S);
        // rv1 (process 1), first contact: the empty ledger makes the "base"
        // handshake the session's create. The branch carries ONE assistant
        // reply fanned out into THREE wire items sharing the host message's
        // id (reasoning + message + function_call — the #8732 encoding).
        const rv1 = parseEnvelopeForLane({
            v: 1, cmd: "base",
            entries: [USER("u1", "one"), THINK("mA"), MSG("mA", "part one"), CALL("mA", "call_1")],
        }, "responses", S);
        assert.equal(rv1.cmd, "create", "the empty ledger rewrites the handshake into the create");
        assert.deepEqual(rv1.ids, ["u1", "mA", "mA", "mA"]);
        // The record path pins the run into ONE element: head core mA + part
        // cores mA#p1/mA#p2 (applyWireMsgIdPin's run-aware ordinals) — the
        // ledger shape the gate DB shows (head part_num NULL + part rows).
        record(store, S, [
            M("u1", "one"),
            M("mA", "part zero", "assistant"),
            M("mA#p1", "part one", "assistant"),
            M("mA#p2", "part two", "assistant"),
        ]);
        const base1 = Number(buildAck(S)!);
        assert.ok(base1 > 0, "the create turn acks");
        assert.equal(store.getEgressBaseRid(S), base1, "the ack persisted the base");
        // rv1 turn 2: a SECOND fan-out reply mB (2 items) — head + one part.
        const rv1b = parseEnvelopeForLane({
            v: 1, cmd: "append", anchorRid: base1, base: base1,
            entries: [MSG("mB", "part four"), MSG("mB", "part five")],
        }, "responses", S);
        assert.equal(rv1b.cmd, "append", "the client-shaped append passes through");
        record(store, S, [
            M("u1", "one"),
            M("mA", "part zero", "assistant"),
            M("mA#p1", "part one", "assistant"),
            M("mA#p2", "part two", "assistant"),
            M("mB", "part four", "assistant"),
            M("mB#p1", "part five", "assistant"),
        ]);
        const base2 = Number(buildAck(S)!);
        assert.ok(base2 > base1, "the second turn acked a further base");

        // THE #8796 SEQUENCE: rv2 is a FRESH process — its in-memory ack map
        // is empty (#8753⑤ removed the client-side persistence) — so its
        // first request rides the "base" handshake with the whole branch plus
        // one new user message. The recorded prefix is ELEMENT granular
        // ([u1, mA, mB]); the handshake's entries are ITEM granular with one
        // run per message. On master the positional scan compares prefix[2]
        // ("mB") against entries[2].id ("mA" — still inside mA's run) → 400
        // envelope_base_mismatch "at element 2": the exact gate failure.
        const branch = [
            USER("u1", "one"),
            THINK("mA"), MSG("mA", "part one"), CALL("mA", "call_1"),
            MSG("mB", "part four"), MSG("mB", "part five"),
            USER("u2", "two"),
        ];
        const rv2 = parseEnvelopeForLane({ v: 1, cmd: "base", entries: branch }, "responses", S);
        assert.equal(rv2.cmd, "append", "the handshake resolves — no 400");
        assert.equal(rv2.anchorRid, base2);
        assert.deepEqual(rv2.ids, ["u2"], "the tail is exactly the new message — the cut lands at the recorded item boundary, not mid-run");
        assert.deepEqual(rv2.entries.map((e) => e.id), ["u2"]);

        // Convergence: record the tail turn, ack, and a THIRD fresh-process
        // handshake over the whole branch resolves to an empty-tail append
        // (the re-prepare/idempotent-retry shape, #8452).
        record(store, S, [
            M("u1", "one"),
            M("mA", "part zero", "assistant"),
            M("mA#p1", "part one", "assistant"),
            M("mA#p2", "part two", "assistant"),
            M("mB", "part four", "assistant"),
            M("mB#p1", "part five", "assistant"),
            M("u2", "two"),
        ]);
        const base3 = Number(buildAck(S)!);
        assert.ok(base3 > base2);
        const rv3 = parseEnvelopeForLane({ v: 1, cmd: "base", entries: branch }, "responses", S);
        assert.equal(rv3.cmd, "append");
        assert.equal(rv3.anchorRid, base3);
        assert.deepEqual(rv3.ids, [], "the whole branch is recorded — the tail is empty");
        assert.deepEqual(rv3.entries, []);
    } finally {
        _resetStoreForTest();
        store.close();
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
});

test("#8796 the tail carries the anchor element's UNRECORDED continuation (a tool output arriving after its call was acked — the #8732 extension form)", () => {
    const dir = mkdtempSync(join(tmpdir(), "bili-8796-ext-"));
    const store = openStore(dir);
    installStore(store);
    try {
        const S = "s8796-ext";
        seedSession(dir, S);
        // rv1 recorded u1 + mA's 3 items (reasoning, message, the call).
        record(store, S, [
            M("u1", "one"),
            M("mA", "part zero", "assistant"),
            M("mA#p1", "part one", "assistant"),
            M("mA#p2", "part two", "assistant"),
        ]);
        const base1 = ackedBaseRid(store, S);
        store.setEgressBaseRid(S, base1);

        // rv2 is a FRESH process whose branch now carries mA's
        // function_call_output item TOO — same id as the anchor element, one
        // item PAST the recorded rows. The tail must start at the recorded
        // ITEM count (4), so the output item rides the tail (its id repeats
        // the anchor id — the append channel's existing extension form the
        // record path already handles). An element-count cut would slice
        // mA's run mid-way and re-ship recorded items; a run-granular cut
        // would drop the output item entirely (the model would never see the
        // tool result).
        const rv2 = parseEnvelopeForLane({
            v: 1, cmd: "base",
            entries: [USER("u1", "one"), THINK("mA"), MSG("mA", "part one"), CALL("mA", "call_1"), OUTPUT("mA", "call_1"), USER("u2", "two")],
        }, "responses", S);
        assert.equal(rv2.cmd, "append");
        assert.equal(rv2.anchorRid, base1);
        assert.deepEqual(rv2.ids, ["mA", "u2"], "the unrecorded output item rides the tail under the anchor's id");
        assert.deepEqual(rv2.entries.map((e) => e.id), ["mA", "u2"]);
    } finally {
        _resetStoreForTest();
        store.close();
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
});

test("#8796 the fences hold: fork at the head, a short branch, a diverged middle, dropped items inside a matching element, and an over-length middle run all 400", () => {
    const dir = mkdtempSync(join(tmpdir(), "bili-8796-fence-"));
    const store = openStore(dir);
    installStore(store);
    try {
        const S = "s8796-fence";
        seedSession(dir, S);
        // prefix [u1, mA, mB] (3 elements), recorded item count 6.
        record(store, S, [
            M("u1", "one"),
            M("mA", "part zero", "assistant"),
            M("mA#p1", "part one", "assistant"),
            M("mA#p2", "part two", "assistant"),
            M("mB", "part four", "assistant"),
            M("mB#p1", "part five", "assistant"),
        ]);
        store.setEgressBaseRid(S, ackedBaseRid(store, S));
        const expect400 = (entries: unknown[], name: string) => assert.throws(
            () => parseEnvelopeForLane({ v: 1, cmd: "base", entries }, "responses", S),
            (e: unknown) => e instanceof EnvelopeRejectError && e.fault === "envelope_base_mismatch",
            name,
        );
        // a. fork at the head — element 0 differs.
        expect400([USER("uX", "x"), THINK("mA"), MSG("mA"), CALL("mA"), MSG("mB"), MSG("mB"), USER("u2", "two")], "a forked head");
        // b. short branch — 2 elements against a 3-element prefix.
        expect400([USER("u1", "one"), THINK("mA"), MSG("mA"), CALL("mA")], "a short branch");
        // c. diverged middle — mX where mB was recorded.
        expect400([USER("u1", "one"), THINK("mA"), MSG("mA"), CALL("mA"), MSG("mX", "x"), MSG("mX", "y"), USER("u2", "two")], "a diverged middle");
        // d. dropped items inside a MATCHING element — every run's id aligns,
        //    but the branch carries 5 items against the recorded 6 (mA lost
        //    one block): the element scan alone would pass it; the recorded
        //    item count fences it.
        expect400([USER("u1", "one"), THINK("mA"), CALL("mA"), MSG("mB", "part four"), MSG("mB", "part five"), USER("u2", "two")], "dropped items inside a matching element");
        // e. over-length MIDDLE run — mA's run carries 4 entries against the
        //    3 recorded rows and the branch continues (mB follows): the
        //    extension form is legal on the LAST element only; in the middle
        //    it means items were dropped or the branch was tampered with.
        expect400([USER("u1", "one"), THINK("mA"), MSG("mA"), CALL("mA"), MSG("mA", "extra block"), MSG("mB", "part four"), MSG("mB", "part five"), USER("u2", "two")], "an over-length middle run");
    } finally {
        _resetStoreForTest();
        store.close();
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
});

test("#8796 the multi-block split: a client entry consolidating an element's rows (1 entry = M rows, the openai lane's contract) consumes exactly that entry — the cut lands right after it", () => {
    const dir = mkdtempSync(join(tmpdir(), "bili-8796-split-"));
    const store = openStore(dir);
    installStore(store);
    try {
        const S = "s8796-split";
        seedSession(dir, S);
        // prefix [u1, mA (3 rows: head + 2 parts), u2]. The client branch
        // consolidates mA's three wire items into ONE entry (the openai
        // lane's 1-entry-per-message contract) and adds a fresh tail message.
        record(store, S, [
            M("u1", "one"),
            M("mA", "part zero", "assistant"),
            M("mA#p1", "part one", "assistant"),
            M("mA#p2", "part two", "assistant"),
            M("u2", "two"),
        ]);
        store.setEgressBaseRid(S, ackedBaseRid(store, S));
        const rv = parseEnvelopeForLane({
            v: 1, cmd: "base",
            entries: [USER("u1", "one"), MSG("mA", "consolidated"), USER("u2", "two"), USER("u3", "three")],
        }, "responses", S);
        assert.equal(rv.cmd, "append");
        assert.equal(rv.anchorRid, store.getEgressBaseRid(S), "the anchor is the last RECORDED element");
        assert.deepEqual(rv.ids, ["u3"], "the split element consumed its single entry; the tail starts at the next entry — a row-count cut would have swallowed u2, a reject would have bricked the session");
        assert.deepEqual(rv.entries.map((e) => e.id), ["u3"]);
    } finally {
        _resetStoreForTest();
        store.close();
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
});

test("#8796 regression: a single-item conversation's handshake is unchanged (every run a singleton — the scan is element-identical)", () => {
    const dir = mkdtempSync(join(tmpdir(), "bili-8796-single-"));
    const store = openStore(dir);
    installStore(store);
    try {
        const S = "s8796-single";
        seedSession(dir, S);
        record(store, S, [M("u1", "one"), M("a1", "assistant-one", "assistant")]);
        store.setEgressBaseRid(S, ackedBaseRid(store, S));
        const env = parseEnvelopeForLane({
            v: 1, cmd: "base",
            entries: [USER("u1", "one"), MSG("a1", "assistant-one"), USER("u2", "two")],
        }, "responses", S);
        assert.equal(env.cmd, "append");
        assert.equal(env.anchorRid, store.getEgressBaseRid(S));
        assert.deepEqual(env.ids, ["u2"]);
        assert.deepEqual(env.entries.map((e) => e.id), ["u2"]);
    } finally {
        _resetStoreForTest();
        store.close();
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
});

test("#8796 lanes: the openai envelope still rejects adjacent duplicate ids — runs are the responses lane's element encoding", () => {
    // No store needed: id validation precedes the handshake resolution.
    assert.throws(
        () => parseEnvelope({ v: 1, cmd: "create", entries: [USER("u1", "hi"), MSG("a1", "yo"), MSG("a1", "yo2")] }, "s8796-lane"),
        (e: unknown) => e instanceof EnvelopeRejectError && e.fault === "envelope_malformed",
    );
});

test("#8796 the idless '' slot still wildcards, and the tail cut aligns past a fan-out run that follows it", () => {
    const dir = mkdtempSync(join(tmpdir(), "bili-8796-idless-"));
    const store = openStore(dir);
    installStore(store);
    try {
        const S = "s8796-idless";
        seedSession(dir, S);
        // An idless req row (a captured tool result the host never gave an
        // id to — recorded under the "") followed by a fan-out element mA
        // (head + 2 parts = 3 recorded items). Prefix ["", "mA"], recorded
        // item count 4.
        record(store, S, [
            M("", "tool output", "tool"),
            M("mA", "part zero", "assistant"),
            M("mA#p1", "part one", "assistant"),
            M("mA#p2", "part two", "assistant"),
        ]);
        store.setEgressBaseRid(S, ackedBaseRid(store, S));
        const env = parseEnvelopeForLane({
            v: 1, cmd: "base",
            entries: [
                { id: "", msg: { type: "function_call_output", call_id: "c0", output: "ok" } },
                THINK("mA"), MSG("mA", "part one"), CALL("mA", "call_1"),
                USER("u2", "two"),
            ],
        }, "responses", S);
        assert.equal(env.cmd, "append", "the recorded '' slot wildcards the client's idless entry");
        assert.deepEqual(env.ids, ["u2"], "the tail cut aligns past the fan-out run");
    } finally {
        _resetStoreForTest();
        store.close();
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
});

test("#8804 the rid-only idless prefix reconciles POSITIONALLY — a fan-out run that 400'd on master ('branch has N id-runs but M elements') now appends its tail", () => {
    const dir = mkdtempSync(join(tmpdir(), "bili-8804-idless-"));
    const store = openStore(dir);
    installStore(store);
    try {
        const S = "s8804-idless";
        seedSession(dir, S);
        // Under the egress plane (#8804), stampEgressRids rewrites every kernel
        // core id to the server-issued r<rid>, and buildEgressViewRows demotes
        // r<rid> to msgid="" — the rid-only ledger is FULLY idless with no #pN
        // part rows. rv1 records one user row plus an assistant reply fanned out
        // into three rows (reasoning + message + function_call), each its own
        // idless row: the responses wire is item-native, one entry = one row.
        record(store, S, [
            M("r1", "hello", "user"),
            M("r2", "reasoning", "assistant"),
            M("r3", "part one", "assistant"),
            M("r4", "part two", "assistant"),
        ]);
        const base1 = ackedBaseRid(store, S);
        store.setEgressBaseRid(S, base1);
        const prefix = store.egressFlowRowsUpToRid(S, base1);
        assert.ok(prefix !== null, "the prefix up to the base rid is readable");
        assert.ok(
            prefix.every((r) => r.msgid === "" && r.partNum === null),
            "the recorded prefix is fully idless rid-only — the state the new branch keys on",
        );
        // rv2 is a FRESH process — opencode 2.x runs a new CLI per turn, so every
        // turn re-handshakes cmd="base" (#8753 ⑤). Its branch is the same
        // conversation plus a new user message; the assistant fan-out re-sends as
        // a RUN of three equal host ids (#8732). On master the run/element
        // alignment reads the 3-item run against the 4 idless rows and 400s,
        // killing the session on the second turn. Positionally the 4 recorded
        // rows consume themselves and the tail is the new user message.
        const rv2 = parseEnvelopeForLane({
            v: 1, cmd: "base",
            entries: [USER("u1", "hello"), THINK("mA"), MSG("mA", "part one"), CALL("mA", "call_1"), USER("u2", "again")],
        }, "responses", S);
        assert.equal(rv2.cmd, "append", "the idless prefix reconciles positionally, not a 400");
        assert.equal(rv2.anchorRid, base1, "the append anchors at the recorded base rid");
        assert.deepEqual(rv2.ids, ["u2"], "the tail is the new user message");
        assert.deepEqual(rv2.entries.map((e) => e.id), ["u2"]);
    } finally {
        _resetStoreForTest();
        store.close();
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
});

test("#8804 the positional branch still surfaces a fork — a recorded prefix LONGER than the branch is rejected, never force-converged (rule 0)", () => {
    const dir = mkdtempSync(join(tmpdir(), "bili-8804-fork-"));
    const store = openStore(dir);
    installStore(store);
    try {
        const S = "s8804-fork";
        seedSession(dir, S);
        // Six idless rows recorded — the ledger moved PAST the branch the client
        // is about to send (a restart, fork, or compaction the server already
        // saw).
        record(store, S, [
            M("r1", "one", "user"),
            M("r2", "two", "assistant"),
            M("r3", "three", "user"),
            M("r4", "four", "assistant"),
            M("r5", "five", "user"),
            M("r6", "six", "assistant"),
        ]);
        const base1 = ackedBaseRid(store, S);
        store.setEgressBaseRid(S, base1);
        const prefix = store.egressFlowRowsUpToRid(S, base1);
        assert.ok(prefix !== null && prefix.length === 6, "six idless rows recorded");
        // The branch carries only four entries — SHORTER than the recorded
        // prefix. Positional reconciliation must REJECT (surface the fork, never
        // force a convergent success — a shorter branch would silently drop the
        // recorded rows' worth of history).
        assert.throws(
            () => parseEnvelopeForLane({
                v: 1, cmd: "base",
                entries: [USER("u1", "one"), MSG("mA", "two"), USER("u2", "three"), MSG("mB", "four")],
            }, "responses", S),
            (e: unknown) =>
                e instanceof EnvelopeRejectError &&
                e.fault === "envelope_base_mismatch" &&
                /restarted or forked/.test(e.message),
            "a prefix longer than the branch is a fork, rejected not force-converged",
        );
    } finally {
        _resetStoreForTest();
        store.close();
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
});

test("#8804/F1: an ordering-repair separator (acp_turn_sep_*) recorded in the ledger does NOT kill the NEXT base handshake — egressFlowRowsUpToRid excludes it from the prefix count (master: 400 'diverges at element 2')", () => {
    const dir = mkdtempSync(join(tmpdir(), "bili-8804-sep-"));
    const store = openStore(dir);
    installStore(store);
    try {
        const S = "s8804-sep";
        seedSession(dir, S);
        // rv1 (process 1): an idless conversation — r<rid> ids demote to msgid="".
        record(store, S, [
            M("r1", "hello", "user"),
            M("r2", "answer one", "assistant"),
        ]);
        store.setEgressBaseRid(S, ackedBaseRid(store, S));
        // rv2 (process 1, later turn): the ordering repair FIRES — the RECORDED
        // conversation now carries the separator marker (acp_turn_sep_1) between
        // the old messages and the new tail (prepare-responses.ts:712 repairs
        // BEFORE :753 records). The separator is OUTBOUND-ONLY — no client history
        // ever contains one (responses-ordering.ts:121-123) — yet it records as a
        // direction='req' row with that literal msgid.
        record(store, S, [
            M("r1", "hello", "user"),
            M("r2", "answer one", "assistant"),
            M("acp_turn_sep_1", "\n\n", "user"),
            M("r3", "follow-up question", "user"),
            M("r4", "answer two", "assistant"),
        ]);
        const base2 = ackedBaseRid(store, S);
        store.setEgressBaseRid(S, base2);
        // F1 fix (store.ts egressFlowRowsUpToRid): the prefix count EXCLUDES the
        // separator — 4 client-facing req rows (r1,r2,r3,r4), not 5. Before the
        // fix the separator inflated the prefix, the `every(idless)` guard failed,
        // and the old id-alignment 400'd at the separator element.
        const prefix = store.egressFlowRowsUpToRid(S, base2);
        assert.ok(prefix !== null, "the prefix up to the acked base resolves");
        assert.equal(prefix.length, 4, "the ordering-repair separator is excluded from the prefix count");
        assert.ok(
            prefix.every((r) => r.msgid === "" && r.partNum === null),
            "the prefix stays fully idless (the positional branch's precondition)",
        );
        // rv3 (FRESH CLI process): its branch is what IT knows — same conversation
        // plus a new user message, and NEVER the separator. Before the F1 fix this
        // 400'd ("branch diverges from the recorded prefix at element 2"); now the
        // positional branch reconciles it.
        const rv3 = parseEnvelopeForLane({
            v: 1, cmd: "base",
            entries: [
                USER("u1", "hello"),
                MSG("mA", "answer one"),
                USER("u2", "follow-up question"),
                MSG("mB", "answer two"),
                USER("u3", "and again"),
            ],
        }, "responses", S);
        assert.equal(rv3.cmd, "append", "a ledger separator does not kill the next handshake");
        assert.equal(rv3.anchorRid, base2, "the anchor is the acked base rid");
        assert.deepEqual(rv3.ids, ["u3"], "the cut lands after the 4 recorded rows; the new entry is the tail");
    } finally {
        _resetStoreForTest();
        store.close();
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
});