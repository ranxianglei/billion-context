// Plugin envelope (discussions/7978) — unit tests for the CLIENT state
// machine (src/agent/envelope-client.ts): the base-handshake → ack → append
// cycle the hosts run on the wire. #8753: a client with NO ack sends its whole
// branch as cmd "base" — the server resolves the continuation point (create on
// an empty ledger, append of the remainder otherwise) — so a restarted process
// never has to fabricate a `create` (which the 2026-12-15 fence rejects on a
// live ledger).
//
// 2026-12-19 owner directive (#8915): the branch-length `count` protocol is
// RETIRED. Every element the server recorded carries its `<acp dir="req|res"
// tokens="…" type="…">mNNNNN</acp>` tag, the response's own tag (`dir="res"`)
// names the reply the server just recorded, and the next append ships every
// entry AFTER that tagged reply (the reply is never echoed back). When the
// tagged reply is gone from the branch (host compaction rewrote it) the client
// ships its last entry only — the server splits accepted vs fresh by rid.

import assert from "node:assert/strict";
import test from "node:test";
import { EnvelopeClientState } from "../src/agent/envelope-client.js";

const LT = "\x3c";
const GT = "\x3e";
const tag = (rid: number, dir: "req" | "res") => `${LT}acp dir="${dir}" tokens="3" type="text"${GT}m${String(rid).padStart(5, "0")}${LT}/acp${GT}\n`;

const E = (id: string, role = "user") => ({ id, msg: { role, content: `${id}-text` } });
/** A branch entry the server already recorded: tagged with its rid + direction. */
const T = (id: string, rid: number, role: string, dir: "req" | "res" = "req") => ({
    id,
    msg: { role, content: `${tag(rid, dir)}${id}-text` },
});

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

test("after a 200 + ack with a tagged reply on the branch, the next request appends strictly AFTER the reply", () => {
    const c = new EnvelopeClientState();
    const branch = [T("u1", 1, "user"), T("a1", 2, "assistant", "res")];
    c.shape("s1", branch);
    c.noteResponse("s1", 200, { "x-bili-ack": "2" }); // base rid=2 (the reply row)
    const env = c.shape("s1", [...branch, T("u2", 3, "user")]);
    assert.equal(env?.cmd, "append");
    assert.equal(env.anchorRid, 2); // the server-issued rid of the last acked element
    assert.deepEqual(env.entries.map((e) => e.id), ["u2"]); // ONLY the new tail — the dir="res" reply is NOT echoed
});

test("a client with NO msgid (tool results ride as \"\") still appends on the rid anchor (#8695/#8716)", () => {
    // The OLD msgid anchor could not anchor on "" (a class, not an identity),
    // so a turn ending on a tool result forced a create (#8696). The rid
    // anchor is server-issued, so "" entries append fine — incrementality is
    // kept for every turn shape.
    const c = new EnvelopeClientState();
    c.shape("s1", [T("u1", 1, "user")]);
    c.noteResponse("s1", 200, { "x-bili-ack": "1" });
    // a tagged tool-result element ("") carries the server tag on its text part
    const tr = (rid: number) => ({ id: "", msg: { role: "tool", content: [{ type: "text", text: `${tag(rid, "req")}out` }] } });
    const turn2 = [T("u1", 1, "user"), tr(2), tr(3)];
    const env = c.shape("s1", turn2);
    assert.equal(env?.cmd, "append");
    assert.equal(env.anchorRid, 1);
    assert.deepEqual(env.entries.map((e) => e.id), ["", ""]);
});

test("an append whose anchor element is \"\" still carries a valid anchorRid (#8695)", () => {
    // The last acked element is a tagged "" tool result — the server
    // reconciles on the rid, so the append is valid.
    const c = new EnvelopeClientState();
    const tr = { id: "", msg: { role: "tool", content: [{ type: "text", text: `${tag(3, "req")}out` }] } };
    c.shape("s1", [T("u1", 1, "user"), T("a1", 2, "assistant")]);
    c.noteResponse("s1", 200, { "x-bili-ack": "3" }); // base rid=3 (the "" element)
    const env = c.shape("s1", [T("u1", 1, "user"), T("a1", 2, "assistant"), tr, T("u2", 4, "user")]);
    assert.equal(env?.cmd, "append");
    assert.equal(env.anchorRid, 3);
    assert.deepEqual(env.entries.map((e) => e.id), ["u2"]);
});

test("ack without a newer entry after the reply -> EMPTY-TAIL append (no-growth retry; 2026-12-15 fence)", () => {
    const c = new EnvelopeClientState();
    const branch = [T("u1", 1, "user"), T("a1", 2, "assistant", "res")];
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
});

test("hard 400 (reanchor) surfaces the fault and KEEPS the ack — no silent create-resend", () => {
    const c = new EnvelopeClientState();
    const branch = [T("u1", 1, "user"), T("a1", 2, "assistant", "res")];
    c.shape("s1", branch);
    c.noteResponse("s1", 200, { "x-bili-ack": "2" });
    c.shape("s1", [...branch, T("u2", 3, "user")]);
    c.noteResponse("s1", 400, { "x-bili-env-fault": "envelope_reanchor" });
    assert.equal(c.lastError, "status=400 fault=envelope_reanchor", "the fault is surfaced for the host log");
    // the self-heal (drop the ack → re-create) is REMOVED: the ack is kept, so
    // the next turn appends from the retained rid instead of silently
    // re-sending the whole branch.
    const env = c.shape("s1", [...branch, T("u2", 3, "user"), T("u3", 4, "user")]);
    assert.equal(env?.cmd, "append", "the ack is kept — no silent create-resend");
    assert.equal(env.anchorRid, 2);
    assert.deepEqual(env.entries.map((e) => e.id), ["u2", "u3"]);
});

test("non-200 without an ack (network error / 5xx) surfaces the fault and keeps the ack", () => {
    const c = new EnvelopeClientState();
    const branch = [T("u1", 1, "user"), T("a1", 2, "assistant", "res")];
    c.shape("s1", branch);
    c.noteResponse("s1", 200, { "x-bili-ack": "2" });
    c.shape("s1", [...branch, T("u2", 3, "user")]);
    c.noteResponse("s1", 502, {});
    assert.equal(c.lastError, "status=502", "the fault is surfaced for the host log");
    // the self-heal is REMOVED: the ack is kept, so the next turn appends
    // from the retained rid instead of silently re-creating.
    const env = c.shape("s1", [...branch, T("u2", 3, "user"), T("u3", 4, "user")]);
    assert.equal(env?.cmd, "append", "the ack is kept — no silent create-resend");
});

test("200 without an ack (record skipped) keeps the ack — the swallowed tail re-ships as an append", () => {
    const c = new EnvelopeClientState();
    const branch = [T("u1", 1, "user"), T("a1", 2, "assistant", "res")];
    c.shape("s1", branch);
    c.noteResponse("s1", 200, { "x-bili-ack": "2" });
    c.shape("s1", [...branch, T("u2", 3, "user")]); // this turn's record is swallowed → 200, no ack
    c.noteResponse("s1", 200, {});
    const env = c.shape("s1", [...branch, T("u2", 3, "user"), T("u3", 4, "user")]);
    assert.equal(env?.cmd, "append", "the ack survives a record skip — the boundary never advanced past unrecorded elements");
    assert.equal(env.anchorRid, 2);
    assert.deepEqual(env.entries.map((e) => e.id), ["u2", "u3"], "the swallowed tail re-ships with the new entry");
});

test("200 with a malformed base (base <= 0) keeps the ack — no silent create reset (#8738)", () => {
    const c = new EnvelopeClientState();
    const branch = [T("u1", 1, "user"), T("a1", 2, "assistant", "res")];
    c.shape("s1", branch);
    c.noteResponse("s1", 200, { "x-bili-ack": "2" }); // good ack: base=2
    c.shape("s1", [...branch, T("u2", 3, "user")]);       // this turn's ack carries a malformed base
    c.noteResponse("s1", 200, { "x-bili-ack": "0" });  // base=0 → malformed: KEEP the prior ack
    const env = c.shape("s1", [...branch, T("u2", 3, "user"), T("u3", 4, "user")]);
    assert.equal(env?.cmd, "append", "a malformed base does not reset to create — the prior ack is kept");
    assert.equal(env.anchorRid, 2, "the boundary is still the last good ack (base 2)");
    assert.deepEqual(env.entries.map((e) => e.id), ["u2", "u3"]);
});

test("a concurrent no-ack 200 on the same sid does NOT consume the boundary — the acked response still records it (2026-12-16 dsh stub-cell fix)", () => {
    const c = new EnvelopeClientState();
    const branch = [T("u1", 1, "user"), T("a1", 2, "assistant", "res")];
    c.shape("s1", branch);                                  // sent
    c.noteResponse("s1", 200, {});                          // a concurrent/duplicate no-ack 200 lands FIRST — must not consume `sent`
    c.noteResponse("s1", 200, { "x-bili-ack": "2" });     // the real acked response lands a moment later — still records the boundary
    const env = c.shape("s1", [...branch, T("u2", 3, "user")]);
    assert.equal(env?.cmd, "append", "the acked response recorded the boundary despite the earlier no-ack 200");
    assert.equal(env.anchorRid, 2);
    assert.deepEqual(env.entries.map((e) => e.id), ["u2"]);
});

test("compaction rewrote the branch and the tagged reply is gone -> append the LAST entry only (server splits by rid, #8915)", () => {
    const c = new EnvelopeClientState();
    const branch = [T("u1", 1, "user"), T("a1", 2, "assistant", "res"), T("u2", 3, "user")];
    c.shape("s1", branch);
    c.noteResponse("s1", 200, { "x-bili-ack": "3" });
    // host compaction rewrote history: no tagged reply element survives, the
    // rewritten summary is untagged and does not carry the acked rid.
    const compacted = [T("u2", 3, "user"), E("u4")];
    const env = c.shape("s1", compacted);
    assert.equal(env?.cmd, "append", "the rid anchor is still known — keep appending, never fall back to base");
    assert.equal(env.anchorRid, 3);
    assert.deepEqual(env.entries.map((e) => e.id), ["u4"], "only the branch's last entry is shipped; the server accepts what it is missing by rid");
});

test("a response for a session that sent no envelope never stamps state", () => {
    const c = new EnvelopeClientState();
    c.noteResponse("nope", 200, { "x-bili-ack": "1" });
    const env = c.shape("nope", [E("u1")]);
    assert.equal(env?.cmd, "base");
});

test("ack table is bounded (oldest evicted past the cap)", () => {
    const c = new EnvelopeClientState(2);
    const branch = [T("u0", 1, "user"), T("u1", 2, "user"), T("a1", 3, "assistant", "res")];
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
    const env3 = c.shape("s3", [...branch, T("u3", 4, "user")]);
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
    const branch = [T("u1", 1, "user"), T("a1", 2, "assistant", "res")];
    c.shape("s1", branch);
    c.noteResponse("s1", 200, { "x-bili-ack": "2" });
    c.shape("s1", [...branch, T("u2", 3, "user")]);
    c.noteResponse("s1", 400, { "x-bili-env-fault": "envelope_malformed" });
    assert.equal(c.lastError, "status=400 fault=envelope_malformed", "the fault is surfaced for the host log");
    assert.equal(c.shape("s1", [...branch, T("u2", 3, "user"), T("u3", 4, "user")])?.cmd, "append");
    // a recovered 200 + ack clears the surfaced fault
    c.noteResponse("s1", 200, { "x-bili-ack": "4" });
    assert.equal(c.lastError, "", "a healthy response clears the last fault");
    // the branch now holds u1,a1,u2,u3 + the new u4
    assert.equal(c.shape("s1", [T("u1", 1, "user"), T("a1", 2, "assistant", "res"), T("u2", 3, "user"), T("u3", 4, "user"), E("u4")])?.cmd, "append");
});

test("400 + envelope_reanchor keeps the ack (ledger drift is not a payload fault)", () => {
    const c = new EnvelopeClientState();
    const branch = [T("u1", 1, "user"), T("a1", 2, "assistant", "res")];
    c.shape("s1", branch);
    c.noteResponse("s1", 200, { "x-bili-ack": "2" });
    c.shape("s1", [...branch, T("u2", 3, "user")]);
    c.noteResponse("s1", 400, { "x-bili-env-fault": "envelope_reanchor" });
    const env = c.shape("s1", [...branch, T("u2", 3, "user"), T("u3", 4, "user")]);
    assert.equal(env?.cmd, "append", "the ack is kept — the session keeps the envelope, no silent create-resend");
});

test("an upstream failure after the record, then a base_mismatch 400, drops the ack — the next turn re-handshakes (#8753 review F2)", () => {
    const c = new EnvelopeClientState();
    const branch = [T("u1", 1, "user"), T("a1", 2, "assistant", "res")];
    c.shape("s1", branch);
    c.noteResponse("s1", 200, { "x-bili-ack": "2" });
    c.shape("s1", [...branch, T("u2", 3, "user")]);
    c.noteResponse("s1", 529, {});
    assert.equal(c.shape("s1", [...branch, T("u2", 3, "user")])?.cmd, "append", "a faultless failure keeps the ack — re-append from the boundary");
    c.noteResponse("s1", 400, { "x-bili-env-fault": "envelope_base_mismatch" });
    assert.equal(c.lastError, "status=400 fault=envelope_base_mismatch", "the fault still surfaces to the host");
    const env = c.shape("s1", [...branch, T("u2", 3, "user"), E("u4")]);
    assert.equal(env?.cmd, "base", "the ack is dropped — the whole branch rides the handshake instead of a stale echo");
    assert.equal(env?.base, undefined, "a fresh handshake carries no base to echo");
    assert.deepEqual(env?.entries.map((e) => e.id), ["u1", "a1", "u2", "u4"], "the WHOLE branch rides");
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
    c.shape("s1", [E("u1")]);
    c.noteResponse("s1", 400, { "x-bili-env-fault": "envelope_malformed" });
    c.shape("s2", [T("u1", 1, "user"), T("a1", 2, "assistant", "res")]);
    c.noteResponse("s2", 200, { "x-bili-ack": "2" });
    assert.equal(c.shape("s2", [T("u1", 1, "user"), T("a1", 2, "assistant", "res"), T("u2", 3, "user")])?.cmd, "append", "s2 keeps its ack flow — s1's fault never touched it");
    assert.equal(c.shape("s1", [E("u1"), E("u2")])?.cmd, "base", "s1 retries the handshake, never silenced");
});

// ── #8716: a multi-round tool loop APPENDS every round after the first —
// every recorded element carries its tag, so the cut lands after the last
// tagged reply element.
test("a multi-round tool loop appends every round after the first (#8716)", () => {
    const c = new EnvelopeClientState();
    const res = (id: string, r: number) => T(id, r, "assistant", "res");
    // round 0: base branch [u1] → recorded rid 1 → ack 1
    const u1 = E("u1");
    assert.equal(c.shape("s1", [u1])?.cmd, "base");
    c.noteResponse("s1", 200, { "x-bili-ack": "1" });
    // round 1: the model replied a1 (res rid 2) and called tools → tr1,tr2 (req rid 3,4)
    const a1 = res("a1", 2), tr1 = T("", 3, "tool"), tr2 = T("", 4, "tool");
    const env1 = c.shape("s1", [u1, a1, tr1, tr2]);
    assert.ok(env1);
    assert.equal(env1.cmd, "append");
    assert.equal(env1.anchorRid, 1);
    assert.deepEqual(env1.entries.map((e) => e.id), ["", ""], "the reply a1 (res) is never echoed — the cut lands on it; only the tool results after it ship");
    c.noteResponse("s1", 200, { "x-bili-ack": "4" }); // server recorded a1..tr2 → ack 4
    // round 2: the server recorded its reply a2 (res rid 5); the branch now
    // ends on the tagged res reply → nothing to ship (empty-tail append)
    const a2 = res("a2", 5);
    const env2 = c.shape("s1", [u1, a1, tr1, tr2, a2]);
    assert.ok(env2);
    assert.equal(env2.cmd, "append");
    assert.deepEqual(env2.entries.map((e) => e.id), [], "the res reply is never echoed back");
    c.noteResponse("s1", 200, { "x-bili-ack": "5" }); // server recorded a2 → ack 5
    // round 3: a tagged tool result rid 6 landed after the reply; the cut is
    // the res element a2 → only the tool result ships
    const tr3 = T("", 6, "tool");
    const env3 = c.shape("s1", [u1, a1, tr1, tr2, a2, tr3]);
    assert.ok(env3);
    assert.equal(env3.cmd, "append");
    assert.equal(env3.anchorRid, 5);
    assert.deepEqual(env3.entries.map((e) => e.id), [""], "the tool result after the reply ships; the reply is never echoed");
});

// ── a FOLD shrinks the SERVER's view but NOT the client's branch. The
// client's cut is the tagged reply on its own branch — a fold never moves it:
// the elements after the tagged reply are the un-acked tail only.
test("a fold does not move the client's tail boundary — the cut is the tagged reply on the branch", () => {
    const c = new EnvelopeClientState();
    const branch = Array.from({ length: 10 }, (_, i) => T(`e${i + 1}`, i + 1, i % 2 === 0 ? "user" : "assistant", i === 9 ? "res" : "req"));
    assert.equal(c.shape("s1", branch)?.cmd, "base");
    c.noteResponse("s1", 200, { "x-bili-ack": "10" });
    const env = c.shape("s1", [...branch, T("e11", 11, "user"), T("e12", 12, "user")]);
    assert.equal(env?.cmd, "append");
    assert.equal(env.anchorRid, 10);
    assert.deepEqual(env.entries.map((e) => e.id), ["e11", "e12"], "ONLY the new tail");
});

test("an untagged element after the tagged reply is shipped; a tagged req element after the reply is shipped too", () => {
    const c = new EnvelopeClientState();
    const branch = [T("u1", 1, "user"), T("a1", 2, "assistant", "res")];
    c.shape("s1", branch);
    c.noteResponse("s1", 200, { "x-bili-ack": "2" });
    const env = c.shape("s1", [...branch, E("u2"), T("x", 3, "user")]);
    assert.equal(env?.cmd, "append");
    assert.deepEqual(env.entries.map((e) => e.id), ["u2", "x"], "the cut is the last res-tagged element — later elements all ship");
});

// ── #8753: restart survival WITHOUT host persistence.
test("a restarted client (fresh state, no ack) sends the whole branch as the base handshake (#8753)", () => {
    const c = new EnvelopeClientState();
    const env = c.shape("s1", [E("u1"), E("a1", "assistant"), E("u2")]);
    assert.equal(env?.cmd, "base", "a restart re-sends the whole branch as the handshake — never a fabricated create");
    assert.equal(env.base, undefined, "no ack yet → no echoed base (the server resolves it)");
    assert.deepEqual(env.entries.map((e) => e.id), ["u1", "a1", "u2"]);
});

test("the handshake ack promotes the client to incremental appends with the echoed base", () => {
    const c = new EnvelopeClientState();
    c.shape("s1", [T("u1", 1, "user"), T("a1", 2, "assistant", "res")]);
    c.noteResponse("s1", 200, { "x-bili-ack": "2" });
    const env = c.shape("s1", [T("u1", 1, "user"), T("a1", 2, "assistant", "res"), T("u2", 3, "user")]);
    assert.equal(env?.cmd, "append");
    assert.equal(env.anchorRid, 2);
    assert.equal(env.base, 2, "the append echoes the acked base back (the server's divergence fence, m02371)");
    assert.deepEqual(env.entries.map((e) => e.id), ["u2"]);
});

test("an empty-tail retry (no growth after the tagged reply) still appends and echoes the base", () => {
    const c = new EnvelopeClientState();
    const branch = [T("u1", 1, "user"), T("a1", 2, "assistant", "res")];
    c.shape("s1", branch);
    c.noteResponse("s1", 200, { "x-bili-ack": "2" });
    const env = c.shape("s1", branch); // retry after a 0-token response — no growth
    assert.equal(env?.cmd, "append");
    assert.deepEqual(env.entries, [], "no growth → an empty tail, never a create");
    assert.equal(env.base, 2, "the empty-tail append echoes the base too");
});

test("#8753 ④: the wire ack is the bare base rid — a legacy '<base>,<count>' ack is malformed (no ack is set; a bare rid anchors the next append)", () => {
    const c = new EnvelopeClientState();
    c.shape("s1", [E("u1")]);
    c.noteResponse("s1", 200, { "x-bili-ack": "7,3" });
    const env = c.shape("s1", [E("u1"), E("a1", "assistant")]);
    assert.equal(env?.cmd, "base", "no valid ack yet → the whole branch rides the handshake");
    const c2 = new EnvelopeClientState();
    c2.shape("s2", [T("u1", 1, "user")]);
    c2.noteResponse("s2", 200, { "x-bili-ack": "7" });
    const env2 = c2.shape("s2", [T("u1", 1, "user"), E("a1")]);
    assert.equal(env2?.cmd, "append");
    assert.equal(env2?.anchorRid, 7);
});
