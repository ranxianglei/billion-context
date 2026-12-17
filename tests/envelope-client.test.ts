// Plugin envelope (discussions/7978) — unit tests for the CLIENT state
// machine (src/agent/envelope-client.ts): the base-handshake → ack → append
// cycle the hosts run on the wire. #8753: a client with NO ack sends its whole
// branch as cmd "base" — the server resolves the continuation point (create on
// an empty ledger, append of the remainder otherwise) — so a restarted process
// never has to fabricate a `create` (which the 2026-12-15 fence rejects on a
// live ledger). #8716: the anchor is the SERVER-ISSUED message number (rid)
// echoed from the ack; the tail is cut at the client's OWN acked branch length
// (#8718) — so a
// client with no msgid of its own (tool results ride as "") can still append.
// The e2e test drives the server with a scripted wire client; these tests pin
// the client side.

import assert from "node:assert/strict";
import test from "node:test";
import { EnvelopeClientState } from "../src/agent/envelope-client.js";

const E = (id: string, role = "user") => ({ id, msg: { role, content: `${id}-text` } });

test("first request is a base handshake carrying the full branch", () => {
    const c = new EnvelopeClientState();
    const env = c.shape("s1", [E("u1"), E("a1", "assistant"), E("u2")]);
    assert.equal(env?.cmd, "base");
    assert.equal(env.entries.length, 3);
    assert.equal(env.anchorRid, undefined);
    assert.equal(env.anchorId, undefined);
    // a fresh session has no saved base yet — the field is omitted so the
    // server's checkBaseMatches skips (m02371).
    assert.equal(env.base, undefined);
});

test("after a 200 + well-formed ack the next request appends from the acked rid", () => {
    const c = new EnvelopeClientState();
    const branch = [E("u1"), E("a1", "assistant"), E("u2")];
    c.shape("s1", branch);
    c.noteResponse("s1", 200, { "x-bili-ack": "7" }); // base rid=7 (last element)
    const env = c.shape("s1", [...branch, E("a2", "assistant"), E("u3")]);
    assert.equal(env?.cmd, "append");
    assert.equal(env.anchorRid, 7); // the server-issued rid of the last acked element
    assert.equal(env.anchorId, "u2"); // the msgid rides along for the stage-0 pin handoff
    assert.deepEqual(env.entries.map((e) => e.id), ["a2", "u3"]); // ONLY the new tail
});

test("a client with NO msgid (tool results ride as \"\") still appends on the rid anchor (#8695/#8716)", () => {
    // The OLD msgid anchor could not anchor on "" (a class, not an identity),
    // so a turn ending on a tool result forced a create (#8696). The rid
    // anchor is server-issued, so "" entries append fine — incrementality is
    // kept for every turn shape.
    const c = new EnvelopeClientState();
    c.shape("s1", [E("u1")]);
    c.noteResponse("s1", 200, { "x-bili-ack": "1" });
    const turn2 = [E("u1"), E("a1", "assistant"), E("", "tool"), E("", "tool")];
    const env = c.shape("s1", turn2);
    assert.equal(env?.cmd, "append"); // boundary=1 < 4 → append (was: forced create under #8696)
    assert.equal(env.anchorRid, 1);
    assert.equal(env.anchorId, "u1"); // entries[count-1] = u1 (a real id)
    assert.deepEqual(env.entries.map((e) => e.id), ["a1", "", ""]);
});

test("an append whose anchor element is \"\" still carries a valid anchorRid (#8695)", () => {
    // The last acked element is a "" tool result: anchorId is "" (no msgid),
    // but anchorRid is the server-issued rid — the server reconciles on the
    // rid, so the append is valid (the stage-0 pin degrades to append-all,
    // safe). This is exactly the case #8696 had to force-create around.
    const c = new EnvelopeClientState();
    c.shape("s1", [E("u1"), E("a1", "assistant"), E("", "tool")]);
    c.noteResponse("s1", 200, { "x-bili-ack": "3" }); // base rid=3 (the "" element)
    const env = c.shape("s1", [E("u1"), E("a1", "assistant"), E("", "tool"), E("a2", "assistant")]);
    assert.equal(env?.cmd, "append");
    assert.equal(env.anchorRid, 3);
    assert.equal(env.anchorId, ""); // entries[count-1] is the "" tool result
    assert.deepEqual(env.entries.map((e) => e.id), ["a2"]);
});

test("ack without a newer entry -> EMPTY-TAIL append (no-growth retry; 2026-12-15 fence)", () => {
    const c = new EnvelopeClientState();
    const branch = [E("u1"), E("u2")];
    c.shape("s1", branch);
    c.noteResponse("s1", 200, { "x-bili-ack": "2" });
    const env = c.shape("s1", branch); // the branch did NOT grow (empty-completion retry)
    // Nothing new to append — but a create here would be FENCED on the live
    // ledger (envelope_create_not_first), so the client ships an empty tail:
    // the server rebuilds the acked prefix, records nothing, re-acks the same
    // boundary. The session survives the no-growth turn instead of dying.
    assert.equal(env?.cmd, "append");
    assert.deepEqual(env.entries, []);
    assert.equal(env.anchorRid, 2);
    assert.equal(env.anchorId, "u2");
});

test("hard 400 (reanchor) surfaces the fault and KEEPS the ack — no silent create-resend", () => {
    const c = new EnvelopeClientState();
    const branch = [E("u1"), E("u2")];
    c.shape("s1", branch);
    c.noteResponse("s1", 200, { "x-bili-ack": "2" });
    c.shape("s1", [...branch, E("u3")]);
    c.noteResponse("s1", 400, { "x-bili-env-fault": "envelope_reanchor" });
    assert.equal(c.lastError, "status=400 fault=envelope_reanchor", "the fault is surfaced for the host log");
    // the self-heal (drop the ack → re-create) is REMOVED: the ack is kept, so
    // the next turn appends from the retained rid instead of silently
    // re-sending the whole branch.
    const env = c.shape("s1", [...branch, E("u3"), E("u4")]);
    assert.equal(env?.cmd, "append", "the ack is kept — no silent create-resend");
    assert.equal(env.anchorRid, 2);
    assert.deepEqual(env.entries.map((e) => e.id), ["u3", "u4"]);
});

test("non-200 without an ack (network error / 5xx) surfaces the fault and keeps the ack", () => {
    const c = new EnvelopeClientState();
    const branch = [E("u1"), E("u2")];
    c.shape("s1", branch);
    c.noteResponse("s1", 200, { "x-bili-ack": "2" });
    c.shape("s1", [...branch, E("u3")]);
    c.noteResponse("s1", 502, {});
    assert.equal(c.lastError, "status=502", "the fault is surfaced for the host log");
    // the self-heal is REMOVED: the ack is kept, so the next turn appends
    // from the retained rid instead of silently re-creating.
    const env = c.shape("s1", [...branch, E("u3"), E("u4")]);
    assert.equal(env?.cmd, "append", "the ack is kept — no silent create-resend");
});

test("200 without an ack (record skipped, #8718) keeps the ack — the next turn re-ships the same tail as an append", () => {
    const c = new EnvelopeClientState();
    const branch = [E("u1"), E("u2")];
    c.shape("s1", branch);
    c.noteResponse("s1", 200, { "x-bili-ack": "2" });
    c.shape("s1", [...branch, E("u3")]); // this turn's record is swallowed → 200, no ack
    c.noteResponse("s1", 200, {});
    const env = c.shape("s1", [...branch, E("u3"), E("u4")]);
    assert.equal(env?.cmd, "append", "the ack survives a record skip — the boundary never advanced past unrecorded elements");
    assert.equal(env.anchorRid, 2);
    assert.deepEqual(env.entries.map((e) => e.id), ["u3", "u4"], "the swallowed tail re-ships with the new entry (create mode is fenced on a live ledger since 2026-12-15)");
});

test("200 with a malformed base (base <= 0) keeps the ack — no silent create reset (#8738)", () => {
    const c = new EnvelopeClientState();
    const branch = [E("u1"), E("u2")];
    c.shape("s1", branch);
    c.noteResponse("s1", 200, { "x-bili-ack": "2" }); // good ack: base=2
    c.shape("s1", [...branch, E("u3")]);                // this turn's ack carries a malformed base
    c.noteResponse("s1", 200, { "x-bili-ack": "0" }); // base=0 → malformed: KEEP the prior ack
    const env = c.shape("s1", [...branch, E("u3"), E("u4")]);
    assert.equal(env?.cmd, "append", "a malformed base does not reset to create — the prior ack is kept");
    assert.equal(env.anchorRid, 2, "the boundary is still the last good ack (base 2)");
    assert.deepEqual(env.entries.map((e) => e.id), ["u3", "u4"]);
});

test("a concurrent no-ack 200 on the same sid does NOT consume the boundary — the acked response still records it (2026-12-16 dsh stub-cell fix)", () => {
    const c = new EnvelopeClientState();
    const branch = [E("u1"), E("u2")];
    c.shape("s1", branch);                                  // create, sent=2
    c.noteResponse("s1", 200, {});                          // a concurrent/duplicate no-ack 200 lands FIRST — must not consume `sent`
    c.noteResponse("s1", 200, { "x-bili-ack": "2" });     // the real acked response lands a moment later — still records the boundary
    const env = c.shape("s1", [...branch, E("u3")]);
    assert.equal(env?.cmd, "append", "the acked response recorded the boundary despite the earlier no-ack 200 — otherwise the next request would shape a create the fence rejects (session spent)");
    assert.equal(env.anchorRid, 2);
    assert.deepEqual(env.entries.map((e) => e.id), ["u3"]);
});

test("compaction/fork: the branch shrank to/below the acked prefix -> base (the server's prefix scan fences it)", () => {
    const c = new EnvelopeClientState();
    const branch = [E("u1"), E("u2"), E("u3")];
    c.shape("s1", branch);
    c.noteResponse("s1", 200, { "x-bili-ack": "3" });
    // fold retired u1..u2 — the branch is now shorter than the acked prefix:
    const env = c.shape("s1", [E("u3"), E("u4")]);
    assert.equal(env?.cmd, "base"); // boundary=3 >= entries.length=2 -> the whole branch rides "base"; the server's prefix scan sees the divergence and 400s
});

test("a response for a session that sent no envelope never stamps state", () => {
    const c = new EnvelopeClientState();
    c.noteResponse("nope", 200, { "x-bili-ack": "1" });
    const env = c.shape("nope", [E("u1")]);
    assert.equal(env?.cmd, "base");
});

test("ack table is bounded (oldest evicted past the cap)", () => {
    const c = new EnvelopeClientState(2);
    const branch = [E("u0"), E("u1"), E("u2")];
    const ack = (sid: string) => {
        c.shape(sid, branch);
        c.noteResponse(sid, 200, { "x-bili-ack": "3" });
    };
    ack("s1");
    ack("s2");
    ack("s3"); // evicts s1
    // s1's ack is gone -> s1 rides the "base" handshake again even though the branch grew
    const env = c.shape("s1", [...branch, E("u3")]);
    assert.equal(env?.cmd, "base");
    // s3 is still acked -> appends the new tail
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
// unacceptable — client/server version skew, an uncarriable shape) surfaces
// the fault through `lastError` so the host logs it, and KEEPS the ack (the
// silent create-resend self-heal was removed). A stuck-400 session is
// visible by construction instead of hiding on a legacy lane the ruling
// removed.

test("400 + envelope_malformed surfaces loudly and keeps the ack (no fallback, no disable)", () => {
    const c = new EnvelopeClientState();
    const branch = [E("u1"), E("u2")];
    c.shape("s1", branch);
    c.noteResponse("s1", 200, { "x-bili-ack": "2" });
    c.shape("s1", [...branch, E("u3")]);
    c.noteResponse("s1", 400, { "x-bili-env-fault": "envelope_malformed" });
    assert.equal(c.lastError, "status=400 fault=envelope_malformed", "the fault is surfaced for the host log");
    // the session KEEPS the envelope protocol AND the ack — the self-heal is
    // removed, so the next turn appends from the retained rid (no silent
    // create-resend).
    assert.equal(c.shape("s1", [...branch, E("u3"), E("u4")])?.cmd, "append");
    // a recovered 200 + ack clears the surfaced fault
    c.noteResponse("s1", 200, { "x-bili-ack": "4" });
    assert.equal(c.lastError, "", "a healthy response clears the last fault");
    // the branch now holds u1..u4 (the acked prefix) + the new u5
    assert.equal(c.shape("s1", [E("u1"), E("u2"), E("u3"), E("u4"), E("u5")])?.cmd, "append");
});

test("400 + envelope_reanchor keeps the ack (ledger drift is not a payload fault)", () => {
    const c = new EnvelopeClientState();
    const branch = [E("u1"), E("u2")];
    c.shape("s1", branch);
    c.noteResponse("s1", 200, { "x-bili-ack": "2" });
    c.shape("s1", [...branch, E("u3")]);
    c.noteResponse("s1", 400, { "x-bili-env-fault": "envelope_reanchor" });
    const env = c.shape("s1", [...branch, E("u3"), E("u4")]);
    assert.equal(env?.cmd, "append", "the ack is kept — the session keeps the envelope, no silent create-resend");
});

test("an upstream failure after the record, then a base_mismatch 400, drops the ack — the next turn re-handshakes (#8753 review F2)", () => {
    const c = new EnvelopeClientState();
    const branch = [E("u1"), E("u2")];
    c.shape("s1", branch);
    c.noteResponse("s1", 200, { "x-bili-ack": "2" });
    // Turn T: the append is RECORDED server-side before the upstream
    // dispatch, then the upstream 529s — a faultless failure keeps the ack
    // (#8738): as far as the client knows the boundary is still valid.
    c.shape("s1", [...branch, E("u3")]);
    c.noteResponse("s1", 529, {});
    assert.equal(c.shape("s1", [...branch, E("u3")])?.cmd, "append", "a faultless failure keeps the ack — re-append from the boundary");
    // Turn T+1: the server's stored base advanced past our ack (it records
    // BEFORE dispatching), so the echoed base no longer matches — 400. This
    // is the ONLY 400 where keeping the boundary can never converge: the
    // stored base only moves forward, so a kept ack 400s forever (review F2).
    c.noteResponse("s1", 400, { "x-bili-env-fault": "envelope_base_mismatch" });
    assert.equal(c.lastError, "status=400 fault=envelope_base_mismatch", "the fault still surfaces to the host");
    // The ack is DROPPED: the next turn rides a fresh "base" handshake and
    // the server's prefix scan decides — a healthy desync re-aligns
    // (continuation), a genuine fork/restart diverges and 400s again,
    // visibly (the fence itself is unchanged).
    const env = c.shape("s1", [...branch, E("u3"), E("u4")]);
    assert.equal(env?.cmd, "base", "the ack is dropped — the whole branch rides the handshake instead of a stale echo");
    assert.equal(env?.base, undefined, "a fresh handshake carries no base to echo");
    assert.deepEqual(env?.entries.map((e) => e.id), ["u1", "u2", "u3", "u4"], "the WHOLE branch rides");
});

test("400 without a fault header: the client retries the base handshake (2026-12-15 fence semantics preserved)", () => {
    const c = new EnvelopeClientState();
    const branch = [E("u1")];
    c.shape("s1", branch);
    c.noteResponse("s1", 400, {});
    const env = c.shape("s1", [...branch, E("u2")]);
    assert.equal(env?.cmd, "base"); // no ack was ever recorded -> the whole branch rides "base"
});

test("a malformed 400 on one sid leaves other sessions on the normal flow", () => {
    const c = new EnvelopeClientState();
    // s1 sends and gets the payload fault
    c.shape("s1", [E("u1")]);
    c.noteResponse("s1", 400, { "x-bili-env-fault": "envelope_malformed" });
    // s2 (a different sid) flows normally: send → ack → append
    c.shape("s2", [E("u1"), E("u2")]);
    c.noteResponse("s2", 200, { "x-bili-ack": "2" });
    assert.equal(c.shape("s2", [E("u1"), E("u2"), E("u3")])?.cmd, "append", "s2 keeps its ack flow — s1's fault never touched it");
    // s1 retries the base handshake next turn — never silenced, never on a legacy lane
    assert.equal(c.shape("s1", [E("u1"), E("u2")])?.cmd, "base", "s1 retries the handshake, never silenced");
});

// ── #8716: a multi-round tool loop APPENDS every round after the first —
// the old ""-anchor create-fallback (#8696) is gone, so incrementality is
// kept for every turn shape (including turns that end on a "" tool result).
test("a multi-round tool loop appends every round after the first (#8716)", () => {
    const c = new EnvelopeClientState();
    let rid = 0;     // cumulative server-issued message number
    const send = (branch: { id: string; msg: unknown }[], newTail: number) => {
        const env = c.shape("s1", branch);
        assert.ok(env, "envelope must be sent");
        if (env.cmd === "append") {
            assert.ok(env.anchorRid !== undefined && env.anchorRid > 0, "an append must carry the server-issued rid anchor");
            assert.equal(env.entries.length, newTail, "append ships only the new tail");
        }
        // the server acks base=rid of the last element
        rid += newTail;
        c.noteResponse("s1", 200, { "x-bili-ack": `${rid}` });
        return env;
    };
    const u1 = E("u1");
    assert.equal(send([u1], 1).cmd, "base"); // round 0: base [u1] → rid 1
    const a1 = E("a1", "assistant"), tr = E("", "tool");
    const t1 = [u1, a1, tr, tr];
    assert.equal(send(t1, 3).cmd, "append"); // round 1: append [a1,"",""] → rid 4
    const a2 = E("a2", "assistant");
    const t2 = [...t1, a2, tr];
    assert.equal(send(t2, 2).cmd, "append"); // round 2: append [a2,""] → rid 6
    const t3 = [...t2, E("a3", "assistant")];
    const env3 = c.shape("s1", t3); // round 3: append [a3]
    assert.ok(env3, "round 3 must send an envelope");
    assert.equal(env3.cmd, "append");
    assert.equal(env3.anchorRid, 6);
    assert.deepEqual(env3.entries.map((e) => e.id), ["a3"]);
});

// ── #8718 (historical — the wire count field is gone since #8753 ④): a FOLD
// shrinks the SERVER's view but NOT the client's branch. The tail boundary must
// be the client's own acked branch length — otherwise a fold's tail gets re-sent
// as "new" (duplicate wire elements + duplicate ledger rows). The old code cut at
// the server's count, so a fold (K elements → 1 carrier) made it under-count and
// re-ship the K−1 already-recorded elements.
test("a fold does not move the client's tail boundary — it stays the client's own acked branch length (#8718)", () => {
    const c = new EnvelopeClientState();
    // round 0: base a 10-element branch.
    const branch10 = Array.from({ length: 10 }, (_, i) => E(`e${i + 1}`));
    assert.equal(c.shape("s1", branch10)?.cmd, "base");
    // the server records all 10, then folds the first 4 into ONE summary
    // carrier → the server view is now 7 elements. The ack reports base_rid=10
    // (the last element's rid — the count field is gone, #8753 ④).
    c.noteResponse("s1", 200, { "x-bili-ack": "10" });
    // round 1: the branch grew to 12. The client must cut at its OWN acked
    // boundary (10) — a fold never moves it.
    const branch12 = [...branch10, E("e11"), E("e12")];
    const env = c.shape("s1", branch12);
    assert.equal(env?.cmd, "append");
    assert.equal(env.anchorRid, 10);
    assert.deepEqual(
        env.entries.map((e) => e.id),
        ["e11", "e12"], // ONLY the new tail — NOT [e8..e12] (the fold's re-ship)
        "the tail cuts at the client's branch length, immune to the server's fold",
    );
});

test("back-to-back folds do not accumulate a stale tail boundary (#8718)", () => {
    const c = new EnvelopeClientState();
    const b = Array.from({ length: 8 }, (_, i) => E(`m${i + 1}`));
    c.shape("s1", b);
    c.noteResponse("s1", 200, { "x-bili-ack": "8" }); // base 8 (no fold yet)
    // turn: append 2, server folds 3 → the server view shrinks; the branch is 10.
    c.shape("s1", [...b, E("m9"), E("m10")]);
    c.noteResponse("s1", 200, { "x-bili-ack": "10" }); // server folded — the boundary stays the client's 10
    // next turn: branch 12. Boundary must be the client's 10 — a fold never moves it.
    const env = c.shape("s1", [...b, E("m9"), E("m10"), E("m11"), E("m12")]);
    assert.equal(env?.cmd, "append");
    assert.deepEqual(env.entries.map((e) => e.id), ["m11", "m12"], "each fold leaves the boundary at the client's last acked length");
});

// ── 2026-12-15 create fence + #8753 base handshake: the branch-SHRANK case
// (ack.count > entries.length) rides the "base" handshake with the whole
// shrunken branch — the server's prefix scan detects the divergence and 400s
// `envelope_base_mismatch` (a visible, recurring fault — never a silent
// re-seed of a live ledger).
test("a shrunk branch (compaction/fork) rides the base handshake — the server's prefix scan fences it", () => {
    const c = new EnvelopeClientState();
    const branch = [E("u1"), E("u2"), E("u3")];
    c.shape("s1", branch);
    c.noteResponse("s1", 200, { "x-bili-ack": "3" });
    // the branch SHRANK below the acked count (compaction rewrote history)
    const env = c.shape("s1", [E("u1")]);
    assert.equal(env?.cmd, "base", "a shrunk branch has no append tail — the whole branch rides the handshake");
    assert.deepEqual(env.entries.map((e) => e.id), ["u1"]);
});

// ── #8753: restart survival WITHOUT host persistence. A per-turn-restarted
// host (dsh runs `dsh headless --session-id` ONE-SHOT PER TURN — a fresh
// EnvelopeClientState every time) no longer needs to restore an acked boundary
// from a host-owned store: with no ack the client sends its whole branch as
// cmd "base", and the server resolves the continuation point in that one
// request (the base lives on the server — sessions.egress_base_rid).
test("a restarted client (fresh state, no ack) sends the whole branch as the base handshake (#8753)", () => {
    const c = new EnvelopeClientState(); // process 2 after a restart: nothing in memory
    const env = c.shape("s1", [E("u1"), E("a1", "assistant"), E("u2")]);
    assert.equal(env?.cmd, "base", "a restart re-sends the whole branch as the handshake — never a fabricated create");
    assert.equal(env.base, undefined, "no ack yet → no echoed base (the server resolves it)");
    assert.deepEqual(env.entries.map((e) => e.id), ["u1", "a1", "u2"]);
});

test("the handshake ack promotes the client to incremental appends with the echoed base", () => {
    const c = new EnvelopeClientState();
    c.shape("s1", [E("u1"), E("u2")]);                      // handshake
    c.noteResponse("s1", 200, { "x-bili-ack": "2" });      // server resolved + recorded + acked
    const env = c.shape("s1", [E("u1"), E("u2"), E("u3")]);
    assert.equal(env?.cmd, "append");
    assert.equal(env.anchorRid, 2);
    assert.equal(env.base, 2, "the append echoes the acked base back (the server's divergence fence, m02371)");
    assert.deepEqual(env.entries.map((e) => e.id), ["u3"]);
});

test("an empty-tail retry (no growth) still appends and echoes the base", () => {
    const c = new EnvelopeClientState();
    c.shape("s1", [E("u1")]);
    c.noteResponse("s1", 200, { "x-bili-ack": "1" });
    const env = c.shape("s1", [E("u1")]); // retry after a 0-token response — no growth
    assert.equal(env?.cmd, "append");
    assert.deepEqual(env.entries, [], "no growth → an empty tail, never a create");
    assert.equal(env.base, 1, "the empty-tail append echoes the base too");
});

test("#8753 ④: the wire ack is the bare base rid — a legacy '<base>,<count>' ack is malformed (no ack is set; a bare rid anchors the next append)", () => {
    const c = new EnvelopeClientState();
    c.shape("s1", [E("u1")]);
    // A pre-#8753 server answers "7,3": the new client format-validates it as
    // malformed → swallowed-write handling (keep the boundary, let the next
    // ack land). Same-repo same-release: no such skew exists in practice.
    c.noteResponse("s1", 200, { "x-bili-ack": "7,3" });
    const env = c.shape("s1", [E("u1"), E("a1", "assistant")]);
    assert.equal(env?.cmd, "base", "no valid ack yet → the whole branch rides the handshake");
    // A bare-rid ack is the well-formed shape.
    const c2 = new EnvelopeClientState();
    c2.shape("s2", [E("u1")]);
    c2.noteResponse("s2", 200, { "x-bili-ack": "7" });
    const env2 = c2.shape("s2", [E("u1"), E("a1", "assistant")]);
    assert.equal(env2?.cmd, "append");
    assert.equal(env2?.anchorRid, 7);
});
