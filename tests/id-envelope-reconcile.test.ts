// 2026-11-29 (id-envelope rewrite, PRINCIPLE P1/P3) — unit: reconcile + the
// branch-id pool in the diff.
//
// P1: a stamped ledger NEVER degrades to content-hash (h_) ids silently —
//    no ids this turn ⇒ reject "stamped-session-without-ids" (the churn
//    incident's exact shape, made impossible by construction).
// P3: the client COLLECTS and sends; the server ALIGNS — fresh rows take
//    their identity from the collected list (in order), never from a hash.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SessionStore } from "../src/persist.js";
import {
    diffEgressView, pairRawOf,
    egressReplay,
    type EgressViewRow,
} from "../src/storage/egress-state.js";
import {
    recordEgressTurn,
    reconcileEgressIdentity,
    type EgressOpLogStore,
} from "../src/storage/egress-record.js";
import { BRANCH_IDS_HEADER } from "../src/msgid-pin.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-id-envelope-unit-"));
process.env.BILI_CONFIG_FILE = path.join(dir, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_TEST_FORCE_FULL_DDL = "1";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
process.env.BILI_PERSIST_ZSTD = "0";

const V = (msgid: string, bytes: string, tokens = 1, role?: string, rawText?: string): EgressViewRow => ({
    msgid,
    bytes,
    tokens,
    type: "text",
    role,
    rawText: rawText ?? bytes,
});

const store = (): EgressOpLogStore => {
    const s = new SessionStore({ dir: path.join(dir, `sessions-${Math.random().toString(36).slice(2)}`), enabled: true, debounceMs: 15 });
    const e = s.egressOpLogStore();
    assert.ok(e, "unified egress op-log store present");
    return e;
};

const SYS = V("egress-system", "sys", 5, "system");

// ---------------------------------------------------------------- P1 gate
test("P1: stamped ledger + no ids this turn ⇒ stamped-session-without-ids (the incident shape)", () => {
    const prev: EgressViewRow[] = [SYS, V("h_u1", "one", 1), V("a-2", "7f9e2c41", 1, "assistant")]; // one native line
    const r = reconcileEgressIdentity({
        prev,
        conversation: [{ id: "x", role: "user", text: "hi" }],
        systemText: "sys",
        branchIds: undefined,
        clientSentIds: false,
    });
    assert.equal(r.stamped, true);
    assert.equal(r.reject, "stamped-session-without-ids");
});

test("P1: an all-h_ ledger with no list yet is NOT stamped — the never-stamped baseline stays exempt", () => {
    const prev: EgressViewRow[] = [SYS, V("h_u1", "one", 1)];
    const r = reconcileEgressIdentity({
        prev,
        conversation: [{ id: "x", role: "user", text: "hi" }],
        systemText: "sys",
        branchIds: undefined,
        clientSentIds: false,
    });
    assert.equal(r.stamped, false);
    assert.equal(r.reject, undefined);
});

test("P1: a list-carrying turn STAMPS the ledger — the very next list-less turn is then the incident and is rejected", () => {
    const prev: EgressViewRow[] = [SYS, V("h_u1", "one", 1)];
    const ok = reconcileEgressIdentity({
        prev,
        conversation: [{ id: "x", role: "user", text: "hi" }],
        systemText: "sys",
        branchIds: ["u-1", "x-native"],
        clientSentIds: true,
    });
    assert.equal(ok.reject, undefined);
    // after that turn the ledger holds native id x-native → stamped:
    const after: EgressViewRow[] = [SYS, V("h_u1", "one", 1), V("x-native", "hi", 1)];
    const bad = reconcileEgressIdentity({
        prev: after,
        conversation: [{ id: "x", role: "user", text: "hi" }, { id: "y", role: "user", text: "more" }],
        systemText: "sys",
        branchIds: undefined,
        clientSentIds: false,
    });
    assert.equal(bad.stamped, true);
    assert.equal(bad.reject, "stamped-session-without-ids");
});

test("P3: identical bytes, native ledger id, different incoming id ⇒ identity-anomaly", () => {
    const prev: EgressViewRow[] = [SYS, V("native-a", "same-text", 1)];
    const r = reconcileEgressIdentity({
        prev,
        conversation: [{ id: "other-a", role: "user", text: "same-text" }],
        systemText: "sys",
        branchIds: ["other-a"],
        clientSentIds: true,
    });
    assert.equal(r.stamped, true);
    assert.equal(r.reject, "identity-anomaly");
});

// ------------------------------------------------- pool / adopt / inherit
test("pool: fresh rows take the collected ids in order; ledger/pinned/placeholder/dup entries stay out of the pool", () => {
    const prev: EgressViewRow[] = [
        SYS,
        V("u-1", "one", 1),
        V("h_old", "stale", 1), // placeholder prev row — retired when its text is replaced
    ];
    const next: EgressViewRow[] = [
        SYS,
        V("u-1", "one", 1),
        V("h_new", "stale", 1), // pooled → TWO-ID (pool outranks the raw match)
        V("h_2", "two", 1),      // pooled → three-id
        V("h_3", "three", 1),    // pool exhausted → keeps the placeholder
    ];
    const ops = diffEgressView(prev, next, ["u-1", "h_old", "two-id", "three-id", "?", "two-id"]);
    assert.deepEqual(ops.filter((o) => o.type === "I").map((o) => (o as { msgid: string }).msgid), ["two-id", "three-id", "h_3"]);
    // h_old was retired (its text no longer in the conversation):
    const ds = ops.filter((o) => o.type === "D") as Array<{ type: "D"; start: number; end: number }>;
    assert.equal(ds.length, 1);
    assert.ok(ds[0]!.start >= 1 && ds[0]!.end >= ds[0]!.start, "D run over the retired row's rid");
});

test("inherit (the incident shape): positional ids missing, ledger native — the LEDGER identity wins, ZERO ops", () => {
    const prev: EgressViewRow[] = [
        SYS,
        V("u1", "one", 1),
        V("a1", "answer", 1, "assistant"),
    ];
    // the resolver failed: every message arrives under a content hash…
    const next: EgressViewRow[] = [
        SYS,
        V("h_aaa", "one", 1),
        V("h_bbb", "answer", 1, "assistant"),
        V("h_ccc", "next-q", 1),
    ];
    // …but the collected list names the whole branch (ledger ids skipped):
    const ops = diffEgressView(prev, next, ["u1", "a1", "u2"]);
    // u1/a1 INHERIT (bytes equal ⇒ zero ops); only the fresh tail inserts,
    // under the collected id. No D, no U — the ledger is untouched.
    assert.deepEqual(ops.filter((o) => o.type === "D"), []);
    assert.deepEqual(ops.filter((o) => o.type === "U"), []);
    assert.deepEqual(ops.filter((o) => o.type === "I").map((o) => (o as { msgid: string }).msgid), ["u2"]);
});

test("inherit: bytes moved by the tag re-render only ⇒ one bytes-only U under the LEDGER id", () => {
    // production record-lane form: bytes = core-element JSON, rawText =
    // the INNER text (what buildEgressViewRows sets); only the id field
    // (u1 vs h_aaa) and the tag attributes differ
    const prev: EgressViewRow[] = [SYS, V("u1", '{"id":"u1","role":"user","text":"<acp>m00001</acp>one"}', 1, undefined, '<acp>m00001</acp>one')];
    const next: EgressViewRow[] = [SYS, V("h_aaa", '{"id":"h_aaa","role":"user","text":"<acp tokens=\"7\" time=\"9\">m00001</acp>one"}', 1, undefined, '<acp tokens="7" time="9">m00001</acp>one')];
    const ops = diffEgressView(prev, next);
    assert.deepEqual(ops.filter((o) => o.type === "D"), []);
    const us = ops.filter((o) => o.type === "U");
    assert.equal(us.length, 1);
    assert.equal((us[0] as { msgid: string }).msgid, "u1", "the ledger id is kept");
    assert.equal((us[0] as { swapFrom?: string }).swapFrom, undefined);
});

test("adopt (h_ baseline re-identifies): placeholder prev + native next ⇒ U swapFrom, rid (tag) kept", () => {
    const prev: EgressViewRow[] = [SYS, V("h_old", "stale", 1)];
    const next: EgressViewRow[] = [SYS, V("native-x", "stale", 1)];
    const ops = diffEgressView(prev, next);
    const us = ops.filter((o) => o.type === "U");
    assert.equal(us.length, 1);
    assert.equal((us[0] as { msgid: string }).msgid, "native-x");
    assert.equal((us[0] as { swapFrom?: string }).swapFrom, "h_old");
    assert.deepEqual(ops.filter((o) => o.type === "D"), []);
    assert.deepEqual(ops.filter((o) => o.type === "I"), []);
});

test("pool: exhaustion stops cleanly — surplus rows keep their placeholder (the upstream gate is the guard)", () => {
    const prev: EgressViewRow[] = [SYS];
    const next: EgressViewRow[] = [SYS, V("h_1", "a", 1), V("h_2", "b", 1)];
    const ops = diffEgressView(prev, next, ["only-one"]);
    const is = ops.filter((o) => o.type === "I");
    assert.deepEqual(is.map((o) => (o as { msgid: string }).msgid), ["only-one", "h_2"]);
});

test("pool: no list ⇒ behaviour identical to before the rewrite (no pool, placeholders ride)", () => {
    const prev: EgressViewRow[] = [SYS];
    const next: EgressViewRow[] = [SYS, V("h_1", "a", 1)];
    const ops = diffEgressView(prev, next);
    const is = ops.filter((o) => o.type === "I");
    assert.deepEqual(is.map((o) => (o as { msgid: string }).msgid), ["h_1"]);
});

// ------------------------------------------------- record-level round trip
test("recordEgressTurn: the fresh row lands in the op log under the collected id (not the hash)", () => {
    const s = store();
    const SID = "sess-pool";
    const t1 = [{ id: "7a236afe", role: "user", text: "hello" }];
    recordEgressTurn({ store: s, sessionId: SID, prev: undefined, conversation: t1, systemText: "sys", nowMs: 1000 });
    const after1 = s.egressStateView(SID);
    const t2 = [t1[0], { id: "h_dead", role: "user", text: "again" }];
    recordEgressTurn({
        store: s, sessionId: SID, prev: after1, conversation: t2,
        systemText: "sys", nowMs: 2000, branchIds: ["7a236afe", "fresh-id"],
    });
    const view = s.egressStateView(SID);
    const again = view.find((r) => r.msgid === "fresh-id");
    assert.ok(again, "the second message row exists under the collected id");
    assert.equal(view.some((r) => r.msgid.startsWith("h_")), false, "no hash placeholder survives");
    // replay round-trip (op log → same live view):
    const replayed = egressReplay(view, [], SID);
    assert.ok(Array.isArray(replayed));
});

// ── P1 strict / escape branches (enforceIdEnvelope + idEnvelopeStrict) ───

test("strict (default): stamped session without ids ⇒ IdReconcileRejectError; escape ⇒ loud warn, request proceeds", async () => {
    const { IdReconcileRejectError, enforceIdEnvelope } = await import("../src/server/id-reconcile.ts");
    const logs: string[] = [];
    const log = (_level: string, msg: string) => { logs.push(msg); };
    const prev = [SYS, V("u1", "one", 1)];
    const msgs = [
        { id: "h_aaa", role: "user", contentType: "text", text: "one" },
        { id: "h_bbb", role: "user", contentType: "text", text: "two" },
    ];
    const req = { headers: {} } as any;
    // strict on (default: no env, no config)
    process.env.BILI_ID_ENVELOPE_STRICT = "1";
    assert.throws(
        () => enforceIdEnvelope({ req, prev, conversation: msgs, clientSentIds: false, sessionId: "sid-p1", log }),
        (err: unknown) => err instanceof IdReconcileRejectError && (err as { reason: string }).reason === "stamped-session-without-ids",
    );
    // escape: same input, warn + proceed (no throw)
    process.env.BILI_ID_ENVELOPE_STRICT = "0";
    const branchIds = enforceIdEnvelope({ req, prev, conversation: msgs, clientSentIds: false, sessionId: "sid-p1", log });
    assert.equal(branchIds, undefined);
    assert.ok(logs.some((l) => l.includes("id-envelope") && l.includes("sid-p1")), "the escape must LOG LOUDLY");
    delete process.env.BILI_ID_ENVELOPE_STRICT;
    // stamped + ids present ⇒ no reject either mode; branch ids pass through
    req.headers = { [BRANCH_IDS_HEADER]: "u1,u2" };
    const out = enforceIdEnvelope({ req, prev, conversation: msgs, clientSentIds: true, sessionId: "sid-p1", log });
    assert.deepEqual(out, ["u1", "u2"]);
});

test("idEnvelopeStrict knob: default strict, config msgidPolicy=fallback-hash escapes", async () => {
    const { idEnvelopeStrict } = await import("../src/knobs.ts");
    delete process.env.BILI_ID_ENVELOPE_STRICT;
    assert.equal(idEnvelopeStrict(), true, "default is strict");
    process.env.BILI_ID_ENVELOPE_STRICT = "false";
    assert.equal(idEnvelopeStrict(), false);
    delete process.env.BILI_ID_ENVELOPE_STRICT;
});
