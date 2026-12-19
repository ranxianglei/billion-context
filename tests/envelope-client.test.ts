// Plugin envelope (discussions/7978) — unit tests for the CLIENT state
// machine (src/agent/envelope-client.ts): the base-handshake → ack → append
// cycle the hosts run on the wire. #8753: a client with NO ack sends its whole
// branch as cmd "base" — the server resolves the continuation point (create on
// an empty ledger, append of the remainder otherwise) — so a restarted process
// never has to fabricate a `create` (which the 2026-12-15 fence rejects on a
// live ledger). #8716: the anchor is the SERVER-ISSUED message number (rid)
// echoed from the ack.
// #8915 + #8923 — the tail boundary is located by the acp tag the server stamps
// onto every recorded response (#8923): each response's content carries the
// record-time acp tag (`<acp …>mNNNNN</acp>`, tag rid == the flow row's rid),
// the host stores it as returned and replays it in the next request's history.
// The client reads that tag off the branch messages and cuts its tail after the
// LAST tagged message (the last recorded response) — positioning by the SERVER's
// rid, NOT by the branch length (a host compaction restructures it) and NOT by
// the client's own memory of a host message id (a compaction folds it away, and
// an idless "" tool result carries no identity). When NO branch message carries
// a tag — host compaction folded the recorded response into a summary — the
// branch's LAST entry rides as an ordinary new append.
// The e2e test drives the server with a scripted wire client; these tests pin
// the client side.

import assert from "node:assert/strict";
import test from "node:test";
import { EnvelopeClientState } from "../src/agent/envelope-client.js";
// The REAL server-side tag generator (#8932 stamps the wire response with this
// exact string). Pinning the client's parser against it guards the cross-module
// contract: whatever bytes the server prepends, the client must read + strip.
import { acpTag as serverAcpTag } from "../kernel/src/render-refs.js";

// A request message (user / tool result): NO acp tag — the host generates these,
// the server never stamped them onto the wire.
const E = (id: string, role = "user") => ({ id, msg: { role, content: `${id}-text` } });
// A recorded response (assistant): carries the record-time acp tag the server
// stamps at record time and #8923 puts back on the wire. Source rule: a literal
// <acp / </acp> is written with \x3c / \x3e escapes. `rid` is the flow row's
// message number (the tag's ref is `m` + zero-padded rid).
const acpTag = (rid: number) => `\x3cacp tokens="1" type="text"\x3em${String(rid).padStart(5, "0")}\x3c/acp\x3e`;
const RES = (id: string, rid: number) => ({ id, msg: { role: "assistant", content: `${acpTag(rid)}\n${id}-text` } });

test("first request is a base handshake carrying the full branch", () => {
    const c = new EnvelopeClientState();
    const env = c.shape("s1", [E("u1"), E("a1", "assistant"), E("u2")]);
    assert.equal(env?.cmd, "base");
    assert.equal(env.entries.length, 3);
    assert.equal(env.anchorRid, undefined);
    // a fresh session has no saved base yet — the field is omitted so the
    // server's checkBaseMatches skips (m02371).
    assert.equal(env.base, undefined);
});

test("after a 200 + well-formed ack the next request appends everything after the last recorded response", () => {
    const c = new EnvelopeClientState();
    // turn 1: base [u1]; the server records u1(1) + res1(2) and acks base=2.
    c.shape("s1", [E("u1")]);
    c.noteResponse("s1", 200, { "x-bili-ack": "2" });
    // turn 2: the host replays [u1, res1(tagged), u2]; the tail is [u2] —
    // everything after the LAST tagged message (res1).
    const env = c.shape("s1", [E("u1"), RES("res1", 2), E("u2")]);
    assert.equal(env?.cmd, "append");
    assert.equal(env.anchorRid, 2); // the server-issued rid of the last acked element
    assert.equal(env.base, 2);
    assert.deepEqual(env.entries.map((e) => e.id), ["u2"]); // ONLY the new tail
});

test("the boundary is the LAST tagged message, not the first — a later response moves it", () => {
    const c = new EnvelopeClientState();
    c.shape("s1", [E("u1")]);
    c.noteResponse("s1", 200, { "x-bili-ack": "2" }); // u1(1), res1(2)
    // turn 2: append [u2]; the server records u2(3) + res2(4), acks base=4.
    c.shape("s1", [E("u1"), RES("res1", 2), E("u2")]);
    c.noteResponse("s1", 200, { "x-bili-ack": "4" });
    // turn 3: the branch now holds TWO tagged responses; the cut is after the
    // LAST one (res2), so the tail is [u3] — NOT [u2, res2, u3] (res1/res2 are
    // recorded) and NOT [res2, u3].
    const env = c.shape("s1", [E("u1"), RES("res1", 2), E("u2"), RES("res2", 4), E("u3")]);
    assert.equal(env?.cmd, "append");
    assert.equal(env.anchorRid, 4);
    assert.deepEqual(env.entries.map((e) => e.id), ["u3"]);
});

test("a tag is part of the stored message: host compaction that reorders/shortens the branch cannot move the cut (#8915/#8923)", () => {
    const c = new EnvelopeClientState();
    c.shape("s1", [E("u1")]);
    c.noteResponse("s1", 200, { "x-bili-ack": "2" });
    // The branch grows; the cut stays after res1 (the only tagged message) even
    // though the host prepended an unrelated entry — a length/host-id boundary
    // would have been fooled, the tag rides with the message.
    const env = c.shape("s1", [E("u0"), E("u1"), RES("res1", 2), E("u2"), E("u3")]);
    assert.equal(env?.cmd, "append");
    assert.equal(env.anchorRid, 2);
    assert.deepEqual(env.entries.map((e) => e.id), ["u2", "u3"]);
});

test("host compaction folded the recorded response into a summary: NO message carries a tag -> the branch's LAST entry rides as an ordinary append (#8915)", () => {
    const c = new EnvelopeClientState();
    c.shape("s1", [E("u1")]);
    c.noteResponse("s1", 200, { "x-bili-ack": "2" });
    // aggressive compaction: the branch is rewritten to [sum] — the recorded
    // response (and its tag) is GONE, no message carries a tag. The last entry
    // ships as an ordinary new append (the anchor rid is still alive in the
    // append-only ledger), NOT the base handshake that 400s `envelope_base_mismatch`.
    const env = c.shape("s1", [E("sum")]);
    assert.equal(env?.cmd, "append");
    assert.equal(env.anchorRid, 2);
    assert.deepEqual(env.entries.map((e) => e.id), ["sum"]);
    // the next turn anchors the new rid; once the host replays a tagged
    // response again the cut returns to the normal tag-position path.
    c.noteResponse("s1", 200, { "x-bili-ack": "3" });
    const env2 = c.shape("s1", [E("sum"), RES("res2", 3), E("u5")]);
    assert.equal(env2?.cmd, "append");
    assert.equal(env2.anchorRid, 3);
    assert.deepEqual(env2.entries.map((e) => e.id), ["u5"]);
});

test("compaction keeps the branch's tail entry as the anchor of a resumed tagged response: growth after a tagged response ships normally", () => {
    const c = new EnvelopeClientState();
    c.shape("s1", [E("u1"), E("u2")]);
    c.noteResponse("s1", 200, { "x-bili-ack": "3" }); // u1(1) u2(2) res1(3)
    // growth resumes after the tagged response: TWO entries, so a degenerate
    // "always ship the branch's last entry" implementation (which would drop
    // u4) cannot pass.
    const env = c.shape("s1", [E("u1"), E("u2"), RES("res1", 3), E("u4"), E("u5")]);
    assert.equal(env?.cmd, "append");
    assert.equal(env.anchorRid, 3);
    assert.equal(env.base, 3);
    assert.deepEqual(env.entries.map((e) => e.id), ["u4", "u5"]);
});

test("ack without a newer entry -> EMPTY-TAIL append (no-growth retry; 2026-12-15 fence)", () => {
    const c = new EnvelopeClientState();
    c.shape("s1", [E("u1")]);
    c.noteResponse("s1", 200, { "x-bili-ack": "2" }); // u1(1) res1(2)
    // the host re-asks with the SAME branch (no new message): the last entry is
    // the recorded response, so the tail is empty. A create here would be
    // FENCED on the live ledger (envelope_create_not_first), so the client ships
    // an empty tail: the server rebuilds the acked prefix, records nothing,
    // re-acks the same boundary. The session survives the no-growth turn.
    const env = c.shape("s1", [E("u1"), RES("res1", 2)]);
    assert.equal(env?.cmd, "append");
    assert.deepEqual(env.entries, []);
    assert.equal(env.anchorRid, 2);
});

test("hard 400 (reanchor) surfaces the fault and KEEPS the ack — no silent create-resend", () => {
    const c = new EnvelopeClientState();
    c.shape("s1", [E("u1")]);
    c.noteResponse("s1", 200, { "x-bili-ack": "2" });
    c.shape("s1", [E("u1"), RES("res1", 2), E("u2")]);
    c.noteResponse("s1", 400, { "x-bili-env-fault": "envelope_reanchor" });
    assert.equal(c.lastError, "status=400 fault=envelope_reanchor", "the fault is surfaced for the host log");
    // the self-heal (drop the ack → re-create) is REMOVED: the ack is kept, so
    // the next turn appends from the retained rid instead of silently
    // re-sending the whole branch.
    const env = c.shape("s1", [E("u1"), RES("res1", 2), E("u2"), E("u3")]);
    assert.equal(env?.cmd, "append", "the ack is kept — no silent create-resend");
    assert.equal(env.anchorRid, 2);
    assert.deepEqual(env.entries.map((e) => e.id), ["u2", "u3"]);
});

test("non-200 without an ack (network error / 5xx) surfaces the fault and keeps the ack", () => {
    const c = new EnvelopeClientState();
    c.shape("s1", [E("u1")]);
    c.noteResponse("s1", 200, { "x-bili-ack": "2" });
    c.shape("s1", [E("u1"), RES("res1", 2), E("u2")]);
    c.noteResponse("s1", 502, {});
    assert.equal(c.lastError, "status=502", "the fault is surfaced for the host log");
    // the self-heal is REMOVED: the ack is kept, so the next turn appends
    // from the retained rid instead of silently re-creating.
    const env = c.shape("s1", [E("u1"), RES("res1", 2), E("u2"), E("u3")]);
    assert.equal(env?.cmd, "append", "the ack is kept — no silent create-resend");
});

test("200 without an ack (record skipped, #8718) keeps the ack — the next turn re-ships the same tail as an append", () => {
    const c = new EnvelopeClientState();
    c.shape("s1", [E("u1")]);
    c.noteResponse("s1", 200, { "x-bili-ack": "2" });
    c.shape("s1", [E("u1"), RES("res1", 2), E("u2")]); // this turn's record is swallowed → 200, no ack
    c.noteResponse("s1", 200, {});
    const env = c.shape("s1", [E("u1"), RES("res1", 2), E("u2"), E("u3")]);
    assert.equal(env?.cmd, "append", "the ack survives a record skip — the boundary never advanced past unrecorded elements");
    assert.equal(env.anchorRid, 2);
    assert.deepEqual(env.entries.map((e) => e.id), ["u2", "u3"], "the swallowed tail re-ships with the new entry (create mode is fenced on a live ledger since 2026-12-15)");
});

test("200 with a malformed base (base <= 0) keeps the ack — no silent create reset (#8738)", () => {
    const c = new EnvelopeClientState();
    c.shape("s1", [E("u1")]);
    c.noteResponse("s1", 200, { "x-bili-ack": "2" }); // good ack: base=2
    c.shape("s1", [E("u1"), RES("res1", 2), E("u2")]); // this turn's ack carries a malformed base
    c.noteResponse("s1", 200, { "x-bili-ack": "0" }); // base=0 → malformed: KEEP the prior ack
    const env = c.shape("s1", [E("u1"), RES("res1", 2), E("u2"), E("u3")]);
    assert.equal(env?.cmd, "append", "a malformed base does not reset to create — the prior ack is kept");
    assert.equal(env.anchorRid, 2, "the boundary is still the last good ack (base 2)");
    assert.deepEqual(env.entries.map((e) => e.id), ["u2", "u3"]);
});

test("a concurrent no-ack 200 on the same sid does NOT consume the boundary — the acked response still records it (2026-12-16 dsh stub-cell fix)", () => {
    const c = new EnvelopeClientState();
    c.shape("s1", [E("u1")]);                                 // base, sent
    c.noteResponse("s1", 200, {});                            // a concurrent/duplicate no-ack 200 lands FIRST — must not consume `sent`
    c.noteResponse("s1", 200, { "x-bili-ack": "2" });         // the real acked response lands a moment later — still records the boundary
    const env = c.shape("s1", [E("u1"), RES("res1", 2), E("u2")]);
    assert.equal(env?.cmd, "append", "the acked response recorded the boundary despite the earlier no-ack 200 — otherwise the next request would shape a create the fence rejects (session spent)");
    assert.equal(env.anchorRid, 2);
    assert.deepEqual(env.entries.map((e) => e.id), ["u2"]);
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
    // no tagged message in the branch -> the last-entry fallback ships [u3]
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
    c.shape("s1", [E("u1")]);
    c.noteResponse("s1", 200, { "x-bili-ack": "2" });
    c.shape("s1", [E("u1"), RES("res1", 2), E("u2")]);
    c.noteResponse("s1", 400, { "x-bili-env-fault": "envelope_malformed" });
    assert.equal(c.lastError, "status=400 fault=envelope_malformed", "the fault is surfaced for the host log");
    // the session KEEPS the envelope protocol AND the ack — the self-heal is
    // removed, so the next turn appends from the retained rid (no silent
    // create-resend).
    assert.equal(c.shape("s1", [E("u1"), RES("res1", 2), E("u2"), E("u3")])?.cmd, "append");
    // a recovered 200 + ack clears the surfaced fault
    c.noteResponse("s1", 200, { "x-bili-ack": "4" });
    assert.equal(c.lastError, "", "a healthy response clears the last fault");
});

test("400 + envelope_reanchor keeps the ack (ledger drift is not a payload fault)", () => {
    const c = new EnvelopeClientState();
    c.shape("s1", [E("u1")]);
    c.noteResponse("s1", 200, { "x-bili-ack": "2" });
    c.shape("s1", [E("u1"), RES("res1", 2), E("u2")]);
    c.noteResponse("s1", 400, { "x-bili-env-fault": "envelope_reanchor" });
    const env = c.shape("s1", [E("u1"), RES("res1", 2), E("u2"), E("u3")]);
    assert.equal(env?.cmd, "append", "the ack is kept — the session keeps the envelope, no silent create-resend");
});

test("an upstream failure after the record, then a base_mismatch 400, drops the ack — the next turn re-handshakes (#8753 review F2)", () => {
    const c = new EnvelopeClientState();
    c.shape("s1", [E("u1")]);
    c.noteResponse("s1", 200, { "x-bili-ack": "2" });
    // Turn T: the append is RECORDED server-side before the upstream
    // dispatch, then the upstream 529s — a faultless failure keeps the ack
    // (#8738): as far as the client knows the boundary is still valid.
    c.shape("s1", [E("u1"), RES("res1", 2), E("u2")]);
    c.noteResponse("s1", 529, {});
    assert.equal(c.shape("s1", [E("u1"), RES("res1", 2), E("u2")])?.cmd, "append", "a faultless failure keeps the ack — re-append from the boundary");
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
    const env = c.shape("s1", [E("u1"), RES("res1", 2), E("u2"), E("u3")]);
    assert.equal(env?.cmd, "base", "the ack is dropped — the whole branch rides the handshake instead of a stale echo");
    assert.equal(env?.base, undefined, "a fresh handshake carries no base to echo");
    assert.deepEqual(env?.entries.map((e) => e.id), ["u1", "res1", "u2", "u3"], "the WHOLE branch rides");
});

test("400 without a fault header: the client retries the base handshake (2026-12-15 fence semantics preserved)", () => {
    const c = new EnvelopeClientState();
    c.shape("s1", [E("u1")]);
    c.noteResponse("s1", 400, {});
    const env = c.shape("s1", [E("u1"), E("u2")]);
    assert.equal(env?.cmd, "base"); // no ack was ever recorded -> the whole branch rides "base"
});

test("a malformed 400 on one sid leaves other sessions on the normal flow", () => {
    const c = new EnvelopeClientState();
    // s1 sends and gets the payload fault
    c.shape("s1", [E("u1")]);
    c.noteResponse("s1", 400, { "x-bili-env-fault": "envelope_malformed" });
    // s2 (a different sid) flows normally: send → ack → append
    c.shape("s2", [E("u1")]);
    c.noteResponse("s2", 200, { "x-bili-ack": "2" });
    assert.equal(c.shape("s2", [E("u1"), RES("res1", 2), E("u2")])?.cmd, "append", "s2 keeps its ack flow — s1's fault never touched it");
    // s1 retries the base handshake next turn — never silenced, never on a legacy lane
    assert.equal(c.shape("s1", [E("u1"), E("u2")])?.cmd, "base", "s1 retries the handshake, never silenced");
});

// ── #8716 + #8915/#8923: a multi-round tool loop APPENDS every round after
// the first — each recorded response carries its tag, so the cut follows the
// LAST response and incrementality is kept for every turn shape (including
// turns that end on an idless "" tool result). Realistic shape: the host
// replays [user, recorded-response(tagged), tool-result, …] and the client
// ships only what trails the last tagged response.
test("a multi-round tool loop appends every round after the first (#8716/#8915)", () => {
    const c = new EnvelopeClientState();
    // round 0: base [u1]; the server records u1(1) + res1(2), acks base=2.
    assert.equal(c.shape("s1", [E("u1")])?.cmd, "base");
    c.noteResponse("s1", 200, { "x-bili-ack": "2" });
    // round 1: the host ran the tool and replays [u1, res1(tagged), tool-result];
    // the cut is after res1, so the tail is the tool result alone.
    let env = c.shape("s1", [E("u1"), RES("res1", 2), E("", "tool")]);
    assert.equal(env?.cmd, "append");
    assert.equal(env.anchorRid, 2);
    assert.deepEqual(env.entries.map((e) => e.id), [""]);
    c.noteResponse("s1", 200, { "x-bili-ack": "4" }); // tool-result(3) + res2(4)
    // round 2: the next tool result appends after res2 (the boundary moved).
    env = c.shape("s1", [E("u1"), RES("res1", 2), E("", "tool"), RES("res2", 4), E("", "tool")]);
    assert.equal(env?.cmd, "append");
    assert.equal(env.anchorRid, 4);
    assert.deepEqual(env.entries.map((e) => e.id), [""]);
    c.noteResponse("s1", 200, { "x-bili-ack": "6" }); // tool-result(5) + res3(6)
    // round 3: a plain assistant turn appends after res3.
    env = c.shape("s1", [E("u1"), RES("res1", 2), E("", "tool"), RES("res2", 4), E("", "tool"), RES("res3", 6), E("a4", "assistant")]);
    assert.equal(env?.cmd, "append");
    assert.equal(env.anchorRid, 6);
    assert.deepEqual(env.entries.map((e) => e.id), ["a4"]);
});

// ── #8718 (historical — the wire count field is gone since #8753 ④): a FOLD
// shrinks the SERVER's view but NOT the client's branch. The tail boundary is
// the last recorded response's TAG (#8915/#8923) — a tag is part of the stored
// message, so a fold can never move it. The old code cut at the server's count,
// so a fold (K elements → 1 carrier) made it under-count and re-ship the K−1
// already-recorded elements.
test("a fold does not move the client's tail boundary — the cut is the last tagged response (#8718/#8915)", () => {
    const c = new EnvelopeClientState();
    // round 0: base a 10-element branch ending in a tagged response.
    const branch10 = [...Array.from({ length: 9 }, (_, i) => E(`e${i + 1}`)), RES("res10", 10)];
    assert.equal(c.shape("s1", branch10)?.cmd, "base");
    // the server records all 10, then folds the first 4 into ONE summary
    // carrier → the server view is now 7 elements. The ack reports base_rid=10.
    c.noteResponse("s1", 200, { "x-bili-ack": "10" });
    // round 1: the branch grew to 12. The client must cut at the tagged
    // response (res10) — a fold never moves it.
    const branch12 = [...branch10, E("e11"), E("e12")];
    const env = c.shape("s1", branch12);
    assert.equal(env?.cmd, "append");
    assert.equal(env.anchorRid, 10);
    assert.deepEqual(
        env.entries.map((e) => e.id),
        ["e11", "e12"], // ONLY the new tail — NOT [e8..e12] (the fold's re-ship)
        "the tail cuts at the last tagged response, immune to the server's fold",
    );
});

test("back-to-back turns each cut at the LATEST tagged response — no stale boundary re-ships (#8718/#8915)", () => {
    const c = new EnvelopeClientState();
    c.shape("s1", [E("u1")]);
    c.noteResponse("s1", 200, { "x-bili-ack": "2" });    // u1(1) res1(2)
    c.shape("s1", [E("u1"), RES("res1", 2), E("u2")]);  // append [u2]
    c.noteResponse("s1", 200, { "x-bili-ack": "4" });    // u2(3) res2(4)
    c.shape("s1", [E("u1"), RES("res1", 2), E("u2"), RES("res2", 4), E("u3")]); // append [u3]
    c.noteResponse("s1", 200, { "x-bili-ack": "6" });    // u3(5) res3(6)
    // Each turn advanced the boundary to the newest tagged response; a server
    // fold in between never re-ships an already-recorded element.
    const env = c.shape("s1", [E("u1"), RES("res1", 2), E("u2"), RES("res2", 4), E("u3"), RES("res3", 6), E("u4")]);
    assert.equal(env?.cmd, "append");
    assert.deepEqual(env.entries.map((e) => e.id), ["u4"], "each turn cuts at the latest tagged response");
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
    c.shape("s1", [E("u1")]);                              // handshake
    c.noteResponse("s1", 200, { "x-bili-ack": "2" });      // server resolved + recorded + acked
    const env = c.shape("s1", [E("u1"), RES("res1", 2), E("u2")]);
    assert.equal(env?.cmd, "append");
    assert.equal(env.anchorRid, 2);
    assert.equal(env.base, 2, "the append echoes the acked base back (the server's divergence fence, m02371)");
    assert.deepEqual(env.entries.map((e) => e.id), ["u2"]);
});

test("an empty-tail retry (no growth) still appends and echoes the base", () => {
    const c = new EnvelopeClientState();
    c.shape("s1", [E("u1")]);
    c.noteResponse("s1", 200, { "x-bili-ack": "2" });
    const env = c.shape("s1", [E("u1"), RES("res1", 2)]); // retry after a 0-token response — no growth
    assert.equal(env?.cmd, "append");
    assert.deepEqual(env.entries, [], "no growth → an empty tail, never a create");
    assert.equal(env.base, 2, "the empty-tail append echoes the base too");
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

// ── #8923 tag-reading edge cases: the cut reads the tag off the wire message;
// a malformed / non-leading / wrong-shape tag is simply "no rid" (the message
// does not become the boundary).
test("#8923: a response whose tag is well-formed is the boundary; the rid in the tag is read (not the host id)", () => {
    const c = new EnvelopeClientState();
    c.shape("s1", [E("u1")]);
    // the server stamps rid 42 on res1 — the tag's ref is m00042, independent
    // of the host message id ("res1") and of the ack value.
    c.noteResponse("s1", 200, { "x-bili-ack": "42" });
    const env = c.shape("s1", [E("u1"), RES("res1", 42), E("u2")]);
    assert.equal(env?.cmd, "append");
    assert.deepEqual(env.entries.map((e) => e.id), ["u2"]);
});

test("#8923: an array-content response (openai/anthropic) carries the tag on its first text part and is still the boundary", () => {
    const c = new EnvelopeClientState();
    c.shape("s1", [E("u1")]);
    c.noteResponse("s1", 200, { "x-bili-ack": "3" });
    const arrayRes = { id: "res1", msg: { role: "assistant", content: [{ type: "text", text: `${acpTag(3)}\nres1-text` }, { type: "tool_use", id: "t1" }] } };
    const env = c.shape("s1", [E("u1"), arrayRes, E("u2")]);
    assert.equal(env?.cmd, "append");
    assert.deepEqual(env.entries.map((e) => e.id), ["u2"]);
});

test("#8923: an untagged assistant entry is tail, not anchor — the cut stays after the last TAGGED response", () => {
    const c = new EnvelopeClientState();
    c.shape("s1", [E("u1")]);
    c.noteResponse("s1", 200, { "x-bili-ack": "2" });
    // a host-synthesized assistant note WITHOUT a tag is not a recorded
    // response — it rides as tail. The boundary stays res1 (the tagged one),
    // so the untagged assistant entry AND the following user message ship.
    const env = c.shape("s1", [E("u1"), RES("res1", 2), E("a1", "assistant"), E("u2")]);
    assert.equal(env?.cmd, "append");
    assert.equal(env.anchorRid, 2);
    assert.deepEqual(env.entries.map((e) => e.id), ["a1", "u2"], "the untagged assistant entry rides as tail after the tagged response");
});
test("#8916 (Review B): no-tag fallback with a response present ships ALL entries after the last response — parallel tool results are not dropped", () => {
    const c = new EnvelopeClientState();
    c.shape("s1", [E("u1")]);
    c.noteResponse("s1", 200, { "x-bili-ack": "1" });
    // No message carries an acp tag (the recorded response's tag has not come
    // back on the wire yet), but the branch holds an assistant response
    // followed by MORE THAN ONE tool result (parallel tool calls). The role
    // boundary is the assistant message, so every tool result ships together —
    // the old "last entry only" fallback dropped all but the final result.
    const branch = [E("u1"), E("res1", "assistant"), E("tr1", "tool"), E("tr2", "tool")];
    const env = c.shape("s1", branch);
    assert.equal(env?.cmd, "append");
    assert.equal(env.anchorRid, 1);
    assert.deepEqual(env.entries.map((e) => e.id), ["tr1", "tr2"], "both parallel tool results ship, not just the last");
});

test("strips the positioning tag off the entries it ships — the host stores and replays the tagged response, so the client must never ship the stale tag back into the ledger (#8915/#8923)", () => {
    const c = new EnvelopeClientState();
    // A fresh sid has no ack, so the base handshake ships the WHOLE branch —
    // including the tagged response the host stored as returned. The tag is a
    // server-side positioning artifact (the client read the rid off it to cut the
    // tail); shipping it back would re-record a stale tag — pointing at the
    // response's rid — as if the client had authored it. The boundary scan ran on
    // the ORIGINAL branch before the strip, and the entry ids (what the server
    // matches the base handshake by, envelope.ts runsOfIds) are preserved, so
    // neither the cut nor the handshake match is affected.
    const env = c.shape("s1", [E("u1"), RES("res1", 2), E("u2")]);
    assert.equal(env?.cmd, "base");
    assert.deepEqual(env?.entries.map((e) => e.id), ["u1", "res1", "u2"]); // ids preserved
    assert.equal((env?.entries[0]!.msg as { content: string }).content, "u1-text"); // never tagged — untouched
    assert.equal((env?.entries[2]!.msg as { content: string }).content, "u2-text"); // never tagged — untouched
    // res1's leading tag is stripped; its text body remains.
    assert.equal((env?.entries[1]!.msg as { content: string }).content, "res1-text");
});

test("the strip removes only the LEADING tag and recurses the text carriers — an array-content response is stripped, a mid-text tag is left to the echo filter (#8915/#8923)", () => {
    const c = new EnvelopeClientState();
    // openai array-content response: the tag rides the first text part.
    const resArr = {
        id: "resA",
        msg: { role: "assistant", content: [{ type: "text", text: `${acpTag(3)}\nresA-text` }, { type: "text", text: "tail" }] },
    };
    const env = c.shape("s1", [E("u1"), resArr]);
    assert.equal(env?.cmd, "base");
    const parts = (env?.entries[1]!.msg as { content: { type: string; text: string }[] }).content;
    assert.equal(parts[0]!.text, "resA-text"); // leading tag stripped from the first text part
    assert.equal(parts[1]!.text, "tail"); // sibling part untouched
    // A tag that is NOT leading (the model echoed it mid-text) is left alone by
    // the client — the echo filter owns mid-text tags, not the strip.
    const echoed = { id: "resB", msg: { role: "assistant", content: `pre ${acpTag(4)} post` } };
    const env2 = c.shape("s2", [E("u1"), echoed]);
    assert.equal((env2?.entries[1]!.msg as { content: string }).content, `pre ${acpTag(4)} post`);
});

test("#8916 (Review B F1): a tag-shaped text on a tool result is NOT a boundary — the cut stays after the last tagged RESPONSE and the new entries between are not dropped", () => {
    const c = new EnvelopeClientState();
    c.shape("s1", [E("u1")]);
    c.noteResponse("s1", 200, { "x-bili-ack": "2" });
    // A tool result that echoes history genuinely starts with a well-formed acp
    // tag — but it is NOT a recorded response. Without the role guard the
    // backward scan would treat it as the boundary and silently drop u2, the
    // real new entry between the response and the impostor (Review B F1: an
    // e2e probe showed u2-sibling absent from the ledger with status 200 — a
    // silent loss). With the guard the boundary is res1 (tagged + assistant),
    // so u2 AND the echoing tool result ship, and the impostor's fake tag is
    // stripped off what goes back.
    const trEcho = { id: "trEcho", msg: { role: "tool", content: `${acpTag(99)}\necho` } };
    const env = c.shape("s1", [E("u1"), RES("res1", 2), E("u2"), trEcho]);
    assert.equal(env?.cmd, "append");
    assert.equal(env.anchorRid, 2);
    assert.deepEqual(env.entries.map((e) => e.id), ["u2", "trEcho"], "u2 is not dropped — a tool result's tag-shaped text does not cut");
    assert.equal((env?.entries[0]!.msg as { content: string }).content, "u2-text");
    assert.equal((env?.entries[1]!.msg as { content: string }).content, "echo", "the impostor's fake tag is stripped off the shipped copy");
});

test("#8923: a google-format response (role model, text in a parts array) is the boundary and its tag is stripped (#8915/#8923)", () => {
    // google wire carries text in a `parts` array, not `content`, and calls the
    // response role "model". The tagged scan must read the tag off the parts
    // array and the role guard must accept "model".
    const resG = { id: "resG", msg: { role: "model", parts: [{ text: `${acpTag(2)}\nresG-text` }] } };
    const c = new EnvelopeClientState();
    c.shape("s1", [E("u1")]);
    c.noteResponse("s1", 200, { "x-bili-ack": "2" });
    const env = c.shape("s1", [E("u1"), resG, E("u2")]);
    assert.equal(env?.cmd, "append");
    assert.equal(env.anchorRid, 2);
    assert.deepEqual(env.entries.map((e) => e.id), ["u2"], "the cut lands after the google-format response");
    // and the strip cleans the parts array on a fresh sid's base handshake
    const env2 = new EnvelopeClientState().shape("s2", [E("u1"), resG]);
    const parts = (env2?.entries[1]!.msg as { parts: { text: string }[] }).parts;
    assert.equal(parts[0]!.text, "resG-text", "the leading tag is stripped from the google part");
});

test("#8923: a responses-format response (an output_text content part) is the boundary and its tag is stripped (#8915/#8923)", () => {
    // the responses wire carries text in a content part of type "output_text"
    // (it has a `.text`, so leadingTextOf / stripAcpTag read it like any part).
    const resR = { id: "resR", msg: { role: "assistant", content: [{ type: "output_text", text: `${acpTag(2)}\nresR-text` }] } };
    const c = new EnvelopeClientState();
    c.shape("s1", [E("u1")]);
    c.noteResponse("s1", 200, { "x-bili-ack": "2" });
    const env = c.shape("s1", [E("u1"), resR, E("u2")]);
    assert.equal(env?.cmd, "append");
    assert.equal(env.anchorRid, 2);
    assert.deepEqual(env.entries.map((e) => e.id), ["u2"], "the cut lands after the output_text response");
    const env2 = new EnvelopeClientState().shape("s2", [E("u1"), resR]);
    const parts = (env2?.entries[1]!.msg as { content: { type: string; text: string }[] }).content;
    assert.equal(parts[0]!.text, "resR-text", "the leading tag is stripped from the output_text part");
});

test("#8916 (Review B F2): a bare string part in a content array is stripped too — a stale tag never survives in a string part", () => {
    // non-standard shape (string parts inside a content array), but the strip
    // must not leave a stale tag behind. (The boundary scan reads object parts
    // only, so this entry carries no rid — it ships as part of a fresh sid's
    // base handshake, stripped.)
    const resS = { id: "resS", msg: { role: "assistant", content: [`${acpTag(7)}\nresS-text`, "tail"] } };
    const env = new EnvelopeClientState().shape("s1", [E("u1"), resS]);
    assert.equal(env?.cmd, "base");
    const parts = (env?.entries[1]!.msg as { content: string[] }).content;
    assert.deepEqual(parts, ["resS-text", "tail"], "the leading string part's tag is stripped, the sibling string part is untouched");
});

test("#8915/#8932 integration: the client reads and strips the REAL server-generated acp tag (kernel acpTag), not just a simulated one", () => {
    // The exact bytes prependAcpTagToWire puts on the wire (#8932) come from the
    // kernel's acpTag. If either side's format drifts, this test fails — it is
    // the contract between the server tagger (#8932) and the client reader (#8915).
    const realTag = serverAcpTag("m00007", 42, "text");
    assert.match(realTag, /^\x3cacp\b[^>]*>m00007\x3c\/acp\x3e$/, "sanity: the server tag has the shape the client parser expects");

    // READ: a branch carrying the real tagged response — the client cuts after it.
    const c = new EnvelopeClientState();
    c.shape("s1", [E("u1")]);
    c.noteResponse("s1", 200, { "x-bili-ack": "2" });
    const res1 = { id: "res1", msg: { role: "assistant", content: `${realTag}\nres1-text` } };
    const env = c.shape("s1", [E("u1"), res1, E("u2")]);
    assert.equal(env?.cmd, "append");
    assert.deepEqual(env?.entries.map((e) => e.id), ["u2"], "the real tagged response is the boundary; the new tail ships");

    // STRIP: a base handshake ships the whole branch; the real tag is stripped off.
    const c2 = new EnvelopeClientState();
    const env2 = c2.shape("s2", [E("u1"), res1]);
    assert.equal(env2?.cmd, "base");
    const shipped = (env2?.entries[1]!.msg as { content: string }).content;
    assert.equal(shipped, "res1-text", "the real tag is stripped off the shipped entry — no stale tag echoes back");

    // A large tokens value (formatTokens renders "100K") still parses — the
    // attribute blob is opaque to the client parser.
    const bigTag = serverAcpTag("m00123", 99900, "text");
    const resBig = { id: "rb", msg: { role: "assistant", content: `${bigTag}\nbig` } };
    const c3 = new EnvelopeClientState();
    c3.shape("s3", [E("u1")]);
    c3.noteResponse("s3", 200, { "x-bili-ack": "1" });
    const env3 = c3.shape("s3", [E("u1"), resBig, E("u2")]);
    assert.deepEqual(env3?.entries.map((e) => e.id), ["u2"], "the big-tokens real tag is still the boundary");
});
