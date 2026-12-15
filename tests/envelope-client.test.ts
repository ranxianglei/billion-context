// Plugin envelope (discussions/7978) — unit tests for the CLIENT state
// machine (src/agent/envelope-client.ts): the create → ack → append →
// 400-recreate cycle that src/agent/pi.ts runs on the pi wire. The e2e
// test drives the server with a scripted wire client; these tests pin the
// client side (what a real client must send, in what order).

import assert from "node:assert/strict";
import test from "node:test";
import { EnvelopeClientState } from "../src/agent/envelope-client.js";

const E = (id: string, role = "user") => ({ id, msg: { role, content: `${id}-text` } });

test("first request is a create carrying the full branch", () => {
    const c = new EnvelopeClientState();
    const env = c.shape("s1", [E("u1"), E("a1", "assistant"), E("u2")]);
    assert.equal(env?.cmd, "create");
    assert.equal(env.entries.length, 3);
    assert.equal(env.anchorId, undefined);
});

test("after a 200 + well-formed ack the next request appends from the anchor", () => {
    const c = new EnvelopeClientState();
    const branch = [E("u1"), E("a1", "assistant"), E("u2")];
    c.shape("s1", branch);
    c.noteResponse("s1", 200, { "x-bili-ack": "4,3" });
    // one more entry landed on the branch since the ack:
    const env = c.shape("s1", [...branch, E("a2", "assistant"), E("u3")]);
    assert.equal(env?.cmd, "append");
    assert.equal(env.anchorId, "u2"); // the LAST entry covered by the ack
    assert.deepEqual(env.entries.map((e) => e.id), ["a2", "u3"]); // ONLY the new tail
});

test("ack without a newer entry -> create (nothing to append)", () => {
    const c = new EnvelopeClientState();
    const branch = [E("u1"), E("u2")];
    c.shape("s1", branch);
    c.noteResponse("s1", 200, { "x-bili-ack": "2,2" });
    const env = c.shape("s1", branch); // unchanged branch
    assert.equal(env?.cmd, "create"); // anchor is the LAST entry -> no tail
});

test("hard 400 (reanchor/malformed) drops the ack -> next request re-creates", () => {
    const c = new EnvelopeClientState();
    const branch = [E("u1"), E("u2")];
    c.shape("s1", branch);
    c.noteResponse("s1", 200, { "x-bili-ack": "2,2" });
    c.shape("s1", [...branch, E("u3")]);
    c.noteResponse("s1", 400, { "x-bili-env-fault": "envelope_reanchor" });
    const env = c.shape("s1", [...branch, E("u3"), E("u4")]);
    assert.equal(env?.cmd, "create"); // the only recovery: full branch again
    assert.equal(env.entries.length, 4);
});

test("non-200 without an ack (network error / 5xx) also falls back to create", () => {
    const c = new EnvelopeClientState();
    const branch = [E("u1"), E("u2")];
    c.shape("s1", branch);
    c.noteResponse("s1", 200, { "x-bili-ack": "2,2" });
    c.shape("s1", [...branch, E("u3")]);
    c.noteResponse("s1", 502, {});
    const env = c.shape("s1", [...branch, E("u3"), E("u4")]);
    assert.equal(env?.cmd, "create");
});

test("malformed ack header (gate off / record skipped) keeps create mode", () => {
    const c = new EnvelopeClientState();
    const branch = [E("u1"), E("u2")];
    c.shape("s1", branch);
    c.noteResponse("s1", 200, {}); // no x-bili-ack at all
    const env = c.shape("s1", [...branch, E("u3")]);
    assert.equal(env?.cmd, "create");
});

test("compaction/fork: the acked id vanished from the branch -> create", () => {
    const c = new EnvelopeClientState();
    const branch = [E("u1"), E("u2"), E("u3")];
    c.shape("s1", branch);
    c.noteResponse("s1", 200, { "x-bili-ack": "3,3" });
    // fold retired u1..u2 — the branch now starts after the ack anchor:
    const env = c.shape("s1", [E("u3"), E("u4")]);
    assert.equal(env?.cmd, "create");
});

test("anchor at index 0 -> create (no prefix proof); anchor mid-branch -> append", () => {
    // The ack anchor is the LAST id the client SENT. If it sits at index 0
    // of the branch, the client has no proof of any prefix the ledger owns
    // — it must re-create. Mid-branch it appends the tail.
    const c = new EnvelopeClientState();
    c.shape("s1", [E("u0"), E("u1"), E("u2")]);
    // simulate an ack whose anchor (u2) is mid-branch after the branch grew
    c.noteResponse("s1", 200, { "x-bili-ack": "3,3" }); // last sent = u2
    const env = c.shape("s1", [E("u0"), E("u1"), E("u2"), E("u3")]);
    assert.equal(env?.cmd, "append");
    assert.equal(env.anchorId, "u2");

    const d = new EnvelopeClientState();
    d.shape("s2", [E("u0")]);
    d.noteResponse("s2", 200, { "x-bili-ack": "1,1" }); // last sent = u0 (index 0)
    const env2 = d.shape("s2", [E("u0"), E("u1")]);
    assert.equal(env2?.cmd, "create"); // index 0 -> no prefix proof
});

test("a response for a session that sent no envelope never stamps state", () => {
    const c = new EnvelopeClientState();
    c.noteResponse("nope", 200, { "x-bili-ack": "1,1" });
    const env = c.shape("nope", [E("u1")]);
    assert.equal(env?.cmd, "create");
});

test("ack table is bounded (oldest evicted past the cap)", () => {
    const c = new EnvelopeClientState(2);
    // 3-entry branch so the ack anchor (last sent = u2) sits mid-branch
    const branch = [E("u0"), E("u1"), E("u2")];
    const ack = (sid: string) => {
        c.shape(sid, branch);
        c.noteResponse(sid, 200, { "x-bili-ack": "3,3" });
    };
    ack("s1");
    ack("s2");
    ack("s3"); // evicts s1
    // s1's ack is gone -> s1 goes back to create even though the branch grew
    const env = c.shape("s1", [...branch, E("u3")]);
    assert.equal(env?.cmd, "create");
    // s3 is still acked -> appends the new tail
    const env3 = c.shape("s3", [...branch, E("u3")]);
    assert.equal(env3?.cmd, "append");
    assert.deepEqual(env3.entries.map((e) => e.id), ["u3"]);
});

test("lastSent table is bounded like acks (oldest evicted past the cap)", () => {
    const c = new EnvelopeClientState(2);
    const branch = [E("u0"), E("u1"), E("u2")];
    // send without noteResponse: the response never comes back (crash/drop)
    c.shape("s1", branch);
    c.shape("s2", branch);
    c.shape("s3", branch); // evicts s1's lastSent entry
    // s1's entry is gone -> its late response can't stamp an ack
    c.noteResponse("s1", 200, { "x-bili-ack": "3,3" });
    const env = c.shape("s1", [...branch, E("u3")]);
    assert.equal(env?.cmd, "create");
    // s3's entry survived -> its response stamps the ack -> append
    c.noteResponse("s3", 200, { "x-bili-ack": "3,3" });
    const env3 = c.shape("s3", [...branch, E("u3")]);
    assert.equal(env3?.cmd, "append");
    assert.deepEqual(env3.entries.map((e) => e.id), ["u3"]);
});

test("empty branch / empty sid -> nothing to send", () => {
    const c = new EnvelopeClientState();
    assert.equal(c.shape("s1", []), undefined);
    assert.equal(c.shape("", [E("u1")]), undefined);
});

// ── 2026-12-04 owner ruling: the envelope is the ONLY id protocol ─────────
// NO fallback to the legacy full-resend msgid stamp and NO permanent
// disable: a 400 + x-bili-env-fault: envelope_malformed (payload
// unacceptable — client/server version skew, an uncarriable shape) forgets
// the ack (the next turn re-sends `create`) AND surfaces the fault through
// `lastError` so the host logs it. A stuck-400 session is now visible by
// construction instead of hiding on a legacy lane the ruling removed.

test("400 + envelope_malformed surfaces loudly and retries create (no fallback, no disable)", () => {
    const c = new EnvelopeClientState();
    const branch = [E("u1"), E("u2")];
    c.shape("s1", branch);
    c.noteResponse("s1", 200, { "x-bili-ack": "2,2" });
    c.shape("s1", [...branch, E("u3")]);
    c.noteResponse("s1", 400, { "x-bili-env-fault": "envelope_malformed" });
    assert.equal(c.lastError, "status=400 fault=envelope_malformed", "the fault is surfaced for the host log");
    // the session KEEPS the envelope protocol — next turn re-creates
    assert.equal(c.shape("s1", [...branch, E("u3"), E("u4")])?.cmd, "create");
    // a recovered 200 + ack clears the surfaced fault
    c.noteResponse("s1", 200, { "x-bili-ack": "4,4" });
    assert.equal(c.lastError, "", "a healthy response clears the last fault");
    // the branch now holds u1..u4 (the acked tail) + the new u5
    assert.equal(c.shape("s1", [E("u1"), E("u2"), E("u3"), E("u4"), E("u5")])?.cmd, "append");
});

test("400 + envelope_reanchor stays recoverable (ledger drift is not a payload fault)", () => {
    const c = new EnvelopeClientState();
    const branch = [E("u1"), E("u2")];
    c.shape("s1", branch);
    c.noteResponse("s1", 200, { "x-bili-ack": "2,2" });
    c.shape("s1", [...branch, E("u3")]);
    c.noteResponse("s1", 400, { "x-bili-env-fault": "envelope_reanchor" });
    const env = c.shape("s1", [...branch, E("u3"), E("u4")]);
    assert.equal(env?.cmd, "create", "reanchor recovery = one create — the session keeps the envelope");
});

test("400 without a fault header stays recoverable (upstream error, not a payload fault)", () => {
    const c = new EnvelopeClientState();
    const branch = [E("u1")];
    c.shape("s1", branch);
    c.noteResponse("s1", 400, {});
    const env = c.shape("s1", [...branch, E("u2")]);
    assert.equal(env?.cmd, "create");
});

// ── #8695: a "" ack anchor (a turn that ended on a tool result) must never
// produce an append — the server requires a non-empty anchorId, so the append
// is a guaranteed 400 envelope_malformed with a user-visible failed turn.

test("an ack anchored on a \"\" entry (tool-result tail) never appends — create instead (#8695)", () => {
    const c = new EnvelopeClientState();
    // Agent loop, live shape (2026-12-15 ses_d88896525…): create [u1] → 200;
    // continuation create [u1, a1, "", ""] (tool results ride as "" per §14) → 200.
    c.shape("s1", [E("u1")]);
    c.noteResponse("s1", 200, { "x-bili-ack": "1,1" });
    const turn2 = [E("u1"), E("a1", "assistant"), E("", "tool"), E("", "tool")];
    c.shape("s1", turn2); // anchor u1 sits at index 0 → create (existing rule)
    c.noteResponse("s1", 200, { "x-bili-ack": "5,4" }); // the ack now covers a ""-ending turn
    // The next continuation: the last-acked id is "" — mid-branch there IS a
    // "" entry (index 2), which the old findIndex happily anchored on. The
    // server would 400 (append requires a non-empty anchorId); the client
    // must fall through to create instead of sending a request that cannot
    // succeed.
    const env = c.shape("s1", [...turn2, E("a2", "assistant"), E("", "tool")]);
    assert.equal(env?.cmd, "create", "a \"\" anchor must not append — create is the only safe send");
    assert.notEqual(env?.anchorId, "");
    assert.equal(env.entries.length, 6, "create carries the full branch");
});

test("a multi-round tool loop never produces an append with an empty anchorId (#8695)", () => {
    const c = new EnvelopeClientState();
    let seq = 0;
    const send = (entries: { id: string; msg: unknown }[]) => {
        const env = c.shape("s1", entries);
        assert.ok(env, "envelope must be sent");
        if (env.cmd === "append") {
            assert.notEqual(env.anchorId, "", "an append must never carry an empty anchorId — the server rejects it (envelope_malformed)");
            assert.ok(env.anchorId !== undefined && env.anchorId.length > 0);
        }
        c.noteResponse("s1", 200, { "x-bili-ack": `${++seq},${env.entries.length}` });
        return env;
    };
    const u1 = E("u1");
    const a1 = E("a1", "assistant");
    const tr = E("", "tool"); // a tool result with no host id — rides as "" (§14)
    send([u1]); // round 0: fresh create
    const t1 = [u1, a1, tr, tr];
    send(t1); // round 1: create (anchor u1 at index 0)
    const t2 = [...t1, E("a2", "assistant"), tr];
    send(t2); // round 2: ""-anchored — create (the fix), NOT a doomed append
    const t3 = [...t2, E("a3", "assistant")];
    const env3 = send(t3); // round 3: last acked is "" again → create
    assert.equal(env3.cmd, "create");
    // …and once a turn ends on a REAL id, incremental append resumes.
    // (send(t3)'s internal ack already covers t3 — it ends on a3, so the
    // next shape() anchors there; no second noteResponse needed.)
    const t4 = [...t3, E("a4", "assistant"), E("u2")];
    const env4 = c.shape("s1", t4);
    assert.equal(env4?.cmd, "append", "a real-id anchor mid-branch still appends — incrementality is kept where it is safe");
    assert.equal(env4?.anchorId, "a3");
});

test("a malformed 400 on one sid leaves other sessions on the normal flow", () => {
    const c = new EnvelopeClientState();
    // s1 sends and gets the payload fault
    c.shape("s1", [E("u1")]);
    c.noteResponse("s1", 400, { "x-bili-env-fault": "envelope_malformed" });
    // s2 (a different sid) flows normally: send → ack → append (the acked
    // entry must sit mid-branch — an append anchors past at least one entry)
    c.shape("s2", [E("u1"), E("u2")]);
    c.noteResponse("s2", 200, { "x-bili-ack": "2,2" });
    assert.equal(c.shape("s2", [E("u1"), E("u2"), E("u3")])?.cmd, "append", "s2 keeps its ack flow — s1's fault never touched it");
    // s1 retries create next turn — never silenced, never on a legacy lane
    assert.equal(c.shape("s1", [E("u1"), E("u2")])?.cmd, "create", "s1 retries create, never silenced");
});
