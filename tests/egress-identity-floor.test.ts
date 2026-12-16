/**
 * 2026-12-10 (owner task — egress identity floor): the #8514 DEFENSE.
 *
 * #8514 lets an IDLESS client (pure proxy / MCP, no stable ids) record under
 * the server-issued "" identity instead of 400-ing on a kernel content-hash
 * (h_). That is the feature. But it must NOT become a backdoor for a client
 * that DOES have (or can have) real ids to silently degrade to h_ — the exact
 * permanent-identity-loss the 2026-12-09 #8452 flow-write gate existed to
 * prevent. Owner ruling (m03181 "堵死"): a client that is proven (or capable)
 * never degrades to h_; only a genuinely anonymous client that declares
 * nothing may record under "".
 *
 * Two tiers fire the host-id guard (recordEgressTurn), both BEFORE the diff
 * (atomic, nothing recorded), reusing the same EgressIdentityFaultError 400:
 *   - everProven (STICKY): the session EVER held a real msgid. Read from the
 *     op log (egressHasHostMsgid), NOT the view — a fold retires host-id rows
 *     from the view, and the old view-based check demoted such a session to
 *     idless, letting its next h_ turn slip through. The op-log query survives
 *     a fold; only an operator reset clears it.
 *   - capabilityDeclared: the client DECLARES msgid capability from turn 1
 *     (pluginMode / x-bili-plugin). A capable client's first-turn h_ is a lost
 *     -id bug, not a legitimate idless client, so the guard fires even before
 *     any msgid row exists (the sticky tier alone would wait).
 *
 * An idless client that declares nothing and never proved a msgid is the #8514
 * target and STILL records under "" (server-issued rid) — pinned in
 * server-issued-identity.test.ts; case 4 here pins the floor does not over-fire
 * on it.
 *
 * Pinned here:
 *  1. a capable client (capabilityDeclared) whose first turn carries h_ is
 *     rejected (400), nothing recorded — the first-turn hole is closed;
 *  2. an idless client (capabilityDeclared:false, nothing proven) records h_
 *     under "" — the #8514 feature is NOT regressed;
 *  3. STICKY: a session that once held a host msgid is still guarded AFTER a
 *     fold retires that row from the view (op-log query survives the fold);
 *  4. the floor does NOT over-fire: a purely anonymous session (never proved a
 *     msgid, declares nothing) keeps recording under "";
 *  5. egressHasHostMsgid reads the op log: true once a real msgid was ever
 *     recorded, false for an idless-only session;
 *  6. smooth upgrade: "" and a real msgid COEXIST in one ledger, and once a
 *     real msgid is present the session is proven (a later h_ turn 400s).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import {
    recordEgressTurn,
    EGRESS_SYSTEM_MSGID,
    EgressIdentityFaultError,
    type EgressOpLogStore,
    type EgressSourceMsg,
} from "../src/storage/egress-record.ts";
import { openSqliteDatabase } from "../src/storage/driver.ts";
import type { EgressViewRow } from "../src/storage/egress-state.ts";

process.env.BILI_PERSIST_ZSTD = "0";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-egress-floor-"));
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

/** The kernel h_ shape (deriveMessageId): "h_" + 16 hex (+ ClusterCounter _N). */
const H = (n: number, suffix?: number) => `h_${n.toString(16).padStart(16, "0")}${suffix === undefined ? "" : `_${suffix}`}`;
const M = (id: string, text: string, role: "user" | "assistant" | "tool" = "user", contentType = "text") =>
    ({ id, role, contentType, text }) as EgressSourceMsg;

let now = 9_000;
function turn(
    st: EgressOpLogStore,
    sid: string,
    msgs: EgressSourceMsg[],
    opts: { systemText?: string; armed?: boolean; capabilityDeclared?: boolean; prev?: EgressViewRow[] } = {},
) {
    return recordEgressTurn({
        store: st,
        sessionId: sid,
        // prev override lets a test simulate a post-fold view (host rows
        // retired) while the op log still carries them. The guard runs BEFORE
        // the diff, so an override that never reaches the diff is safe.
        prev: opts.prev !== undefined ? opts.prev : st.egressStateView(sid),
        baseSeq: st.egressStateMaxSeq(sid),
        conversation: msgs,
        systemText: opts.systemText ?? "SYS",
        nowMs: (now += 1_000),
        armed: opts.armed ?? false,
        capabilityDeclared: opts.capabilityDeclared ?? false,
    });
}
const flowCount = (db: ReturnType<typeof openSqliteDatabase>["db"], sid: string) =>
    (db.prepare("SELECT COUNT(*) AS n FROM egress_flow WHERE session_id = ?").get(sid) as { n: number }).n;

test("1: a CAPABLE client's first turn carrying h_ is rejected — the first-turn hole is closed, nothing recorded", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-floor-1";
    // No msgid row exists yet (first turn), but the client DECLARES capability
    // (pluginMode / x-bili-plugin). A self-generated content-hash on such a
    // turn is a lost-id bug → the host-id guard fires from turn 1.
    assert.throws(
        () => turn(st, sid, [M(H(1), "hello"), M(H(2), "the answer", "assistant")], { capabilityDeclared: true }),
        EgressIdentityFaultError,
        "a capable client's h_ first turn is a 400-class fault",
    );
    assert.equal(flowCount(dbOf(st), sid), 0, "nothing was recorded — the turn failed atomically before the diff");
    assert.equal(st.egressHasHostMsgid?.(sid), false, "no msgid row was ever written");
});

test("2: an IDLESS client (declares nothing, never proved) records h_ under \"\" — the #8514 feature is NOT regressed", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-floor-2";
    // The #8514 target: a pure proxy / MCP client with no ids and no capability
    // declaration. Its h_ rows record under the server-issued "" identity.
    const view = turn(st, sid, [M(H(1), "hello"), M(H(2), "the answer", "assistant")]);
    assert.deepEqual(
        view.map((r) => [r.msgid, r.rid]),
        [[EGRESS_SYSTEM_MSGID, 0], ["", 1], ["", 2]],
        "idless rows record under \"\" with issued rids",
    );
    assert.ok(!view.some((r) => r.msgid.startsWith("h_")), "no content-hash id entered the ledger");
    assert.equal(st.egressHasHostMsgid?.(sid), false, "an idless client never proved a msgid");
});

test("3: STICKY — a session that once held a host msgid is still guarded AFTER a fold retires that row from the view", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-floor-3";
    // A host/client-id turn: the ledger carries a real msgid.
    turn(st, sid, [M("host-u1", "what is 2+2?", "user")]);
    assert.equal(st.egressHasHostMsgid?.(sid), true, "the op log now carries a real host msgid");

    // A fold retires the host-id row from the VIEW (the view now looks idless).
    // Simulate the post-fold view with an override that drops the host row —
    // the OP LOG still carries the original I op with msgid "host-u1".
    const foldedView = st.egressStateView(sid).filter((r) => r.msgid === EGRESS_SYSTEM_MSGID || r.msgid === "");
    assert.ok(!foldedView.some((r) => r.msgid === "host-u1"), "the simulated post-fold view has no host row");

    // The client's NEXT turn degrades to h_ (lost its envelope). The OLD
    // view-based check (ledgerHasHostIds over `prev`) would see an idless view
    // and let it slip; the STICKY op-log query still fires.
    assert.throws(
        () => turn(st, sid, [M(H(1), "degraded re-send")], { prev: foldedView, capabilityDeclared: false }),
        EgressIdentityFaultError,
        "the sticky op-log tier guards a fold-demoted session even when the view looks idless",
    );
    // The view-based check alone would NOT have fired (proves the fix matters):
    const viewLooksIdless = !foldedView.some((r) => r.msgid !== EGRESS_SYSTEM_MSGID && r.msgid !== "");
    assert.equal(viewLooksIdless, true, "the post-fold view carries no host id — only the op-log query catches it");
});

test("4: the floor does NOT over-fire — a purely anonymous session keeps recording under \"\"", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-floor-4";
    // An idless turn (records ""). Never proved a msgid, declares nothing.
    turn(st, sid, [M(H(1), "hello")]);
    assert.equal(st.egressHasHostMsgid?.(sid), false, "an idless session never proved a msgid");
    // A subsequent h_ turn still records under "" (the #8514 feature intact).
    const view = turn(st, sid, [M(H(1), "hello"), M(H(2), "follow-up")]);
    assert.deepEqual(
        view.map((r) => [r.msgid, r.rid]),
        [[EGRESS_SYSTEM_MSGID, 0], ["", 1], ["", 2]],
        "the anonymous session keeps recording under \"\"",
    );
});

test("5: egressHasHostMsgid reads the op log — true once a real msgid was recorded, false for idless-only", { timeout: 60_000 }, () => {
    const st = openStore();
    const hostSid = "s-floor-5a";
    const idlessSid = "s-floor-5b";
    turn(st, hostSid, [M("client-1", "host turn", "user")]);
    turn(st, idlessSid, [M(H(1), "idless turn")]);
    assert.equal(st.egressHasHostMsgid?.(hostSid), true, "a session that recorded a real msgid is proven");
    assert.equal(st.egressHasHostMsgid?.(idlessSid), false, "an idless-only session is not proven");
    // The system sentinel and "" are NOT host ids.
    const onlySystem = "s-floor-5c";
    assert.equal(st.egressHasHostMsgid?.(onlySystem), false, "an empty session is not proven");
});

test("6: smooth upgrade — \"\" and a real msgid COEXIST, and once proven a later h_ turn 400s", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-floor-6";
    // Turn 1: an idless client records under "".
    turn(st, sid, [M(H(1), "hello")]);
    assert.equal(st.egressHasHostMsgid?.(sid), false, "not proven yet");
    // Turn 2: the same ledger gains a REAL msgid row — "" and "host-u1" coexist
    // (the upgrade path: an anonymous session that starts sending ids). The
    // turn still carries the h_ row (H(1)) but the session is not proven yet,
    // so it records (no over-fire mid-upgrade).
    const view2 = turn(st, sid, [M(H(1), "hello"), M("host-u1", "now identified", "user")]);
    const msgids = view2.map((r) => r.msgid);
    assert.ok(msgids.includes(""), "the original \"\" row survives");
    assert.ok(msgids.includes("host-u1"), "the real msgid row coexists");
    assert.equal(st.egressHasHostMsgid?.(sid), true, "the session is now proven (a real msgid is in the op log)");
    // Turn 3: a later h_ turn is now rejected — the sticky tier fires.
    assert.throws(
        () => turn(st, sid, [M("host-u1", "now identified", "user"), M(H(9), "degraded")]),
        EgressIdentityFaultError,
        "once proven, an h_ turn is a 400-class fault (no silent identity loss)",
    );
});

// ---------------------------------------------------------------------------
// Tool-continuation exemption (2026-12-10, owner ruling "use the server-issued
// rid instead of h_"). The #8514 floor above still faults a PROVEN/CAPABLE
// session's h_ — but a fold / tool-continuation turn legitimately carries NEW
// tool-call / tool-result messages with no client msgid (the host's per-turn id
// harvest is stale: opencode V1 messages.transform does not re-fire on a tool
// continuation; the pi walker is all-or-nothing), so the kernel mints content-
// hash h_ for them. The exemption demotes exactly those to the server-issued
// ""+rid identity instead of 400. Gated so the #8452 bottom line holds:
//   (a) EVERY unreconciled h_ is tool-form (tool-call / tool-result / role=tool
//       / non-empty tool_calls) — a degraded re-send is a user/assistant TEXT
//       row, and those STILL fault;
//   (b) they form the contiguous TAIL (no recorded row after the first) —
//       continuations append at the tail, a lost mid-history id does not.
// Paired positive/negative per §3617. The h_ bottom line is pinned in tests 3/6
// (user-text h_ faults) and re-pinned negative here (8-11).
// ---------------------------------------------------------------------------

test("7: tool-continuation exemption — a proven session's NEW tool-call/tool-result rows arrive with kernel h_ (stale client harvest) and record under \"\"+rid instead of 400", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-floor-7";
    // A host/client-id turn proves the session (egressHasHostMsgid=true).
    turn(st, sid, [M("host-u1", "read the file", "user")]);
    assert.equal(st.egressHasHostMsgid?.(sid), true, "the session is proven");
    // The fold/continuation turn: the host's per-turn id harvest is stale, so
    // the NEW tool-call + tool-result messages carry kernel content-hash h_
    // (no client msgid). They are tool-form and form the contiguous tail →
    // the exemption demotes them to ""+server-issued rid instead of faulting.
    const view = turn(st, sid, [
        M("host-u1", "read the file", "user"),
        M(H(1), "call", "assistant", "tool-call"),
        M(H(2), "result", "tool", "tool-result"),
    ]);
    assert.ok(!view.some((r) => r.msgid.startsWith("h_")), "no content-hash id entered the ledger");
    assert.deepEqual(
        view.map((r) => r.msgid),
        [EGRESS_SYSTEM_MSGID, "host-u1", "", ""],
        "the proved row keeps its id; the two tool-continuation rows demote to \"\"",
    );
    const demoted = view.filter((r) => r.msgid === "");
    assert.equal(demoted.length, 2, "both tool-continuation rows demoted");
    assert.ok(
        demoted.every((r) => typeof r.rid === "number" && r.rid > 0),
        "each demoted row carries a server-issued rid (the identity is the rid, not the h_)",
    );
});

test("8: NEG — a proven session's degraded user-text h_ still faults (#8452 bottom line; the exemption is tool-only)", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-floor-8";
    turn(st, sid, [M("host-u1", "what is 2+2?", "user")]);
    // H(1) here is role=user / contentType=text (M default) — NOT tool-form.
    // A degraded re-send is a text row → the exemption does NOT apply → fault.
    assert.throws(
        () => turn(st, sid, [M("host-u1", "what is 2+2?", "user"), M(H(1), "degraded re-send")]),
        EgressIdentityFaultError,
        "a user-text h_ on a proven session is a lost-id fault, not a tool continuation",
    );
});

test("9: NEG — a tool-form h_ that is NOT the contiguous tail (a recorded row sits after it) still faults", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-floor-9";
    turn(st, sid, [M("host-u1", "q", "user")]);
    // The tool h_ is mid-history: a host-id row (host-u2) follows it → not a
    // tail continuation → condition (b) fails → fault. (A lost mid-history id
    // is a degraded request; continuations only ever append at the tail.)
    assert.throws(
        () =>
            turn(st, sid, [
                M("host-u1", "q", "user"),
                M(H(1), "call", "assistant", "tool-call"),
                M("host-u2", "a later recorded turn", "user"),
            ]),
        EgressIdentityFaultError,
        "a mid-history h_ (recorded row after it) is a lost id, not a tail continuation",
    );
});

test("10: NEG — an assistant h_ with an EMPTY tool_calls array is not tool-form (isToolForm requires non-empty) and faults", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-floor-10";
    turn(st, sid, [M("host-u1", "q", "user")]);
    // contentType=text, role=assistant, tool_calls:[] → no tool signal →
    // isToolForm=false → not a tool continuation → fault.
    const emptyTc = { id: H(1), role: "assistant", contentType: "text", text: "x", tool_calls: [] } as unknown as EgressSourceMsg;
    assert.throws(
        () => turn(st, sid, [M("host-u1", "q", "user"), emptyTc]),
        EgressIdentityFaultError,
        "empty tool_calls is not a tool signal → not tool-form → fault",
    );
});

test("11: NEG — a tail mixing a tool-form h_ and a user-text h_ faults (condition (a): EVERY h_ must be tool-form)", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-floor-11";
    turn(st, sid, [M("host-u1", "q", "user")]);
    // H(1) is tool-form, H(2) is user-text → every(isToolForm)=false → fault.
    assert.throws(
        () =>
            turn(st, sid, [
                M("host-u1", "q", "user"),
                M(H(1), "call", "assistant", "tool-call"),
                M(H(2), "degraded text", "user"),
            ]),
        EgressIdentityFaultError,
        "a mixed tail (tool h_ + user-text h_) is not entirely tool-form → fault",
    );
});

// ---------------------------------------------------------------------------
// Server-issued summary carrier is NOT client proof (2026-12-10, reviewer #2
// F1). A FOLD writes its summary carrier row with the SERVER-ISSUED id
// `acp_summary_<blockId>` (the kernel's reserved anchor namespace). That id is
// minted by the server, so it must NOT count as "the session ever held a real
// CLIENT msgid" — otherwise the first fold of a pure #8514 idless session arms
// the sticky identity gate, and every subsequent legitimate kernel-minted h_
// (a new idless user message) 400s for the life of the session: a
// session-level FALSE-POSITIVE brick. `egressHasHostMsgid` (op-log) and
// `ledgerHasHostIds` (view fallback) both exclude the carrier. Pinned here:
// the carrier does not arm the gate, and an idless session keeps recording
// across a fold. The #8452 bottom line is unaffected — a REAL client msgid
// still proves the session (tests 3/6), and a proven session's h_ still faults.
// ---------------------------------------------------------------------------

test("12: the fold's server-issued acp_summary carrier does NOT arm the gate — an idless session keeps recording across its first fold (no false-positive brick)", { timeout: 60_000 }, () => {
    const st = openStore();
    const db = dbOf(st);
    const sid = "s-floor-12";
    // Turn 1: a pure idless client (no ids, declares nothing) records under "".
    turn(st, sid, [M(H(1), "hello")]);
    assert.equal(st.egressHasHostMsgid?.(sid), false, "idless session is not proven before any fold");

    // The fold lands its SERVER-ISSUED summary carrier row (msgid=acp_summary_b1)
    // into the op log — the only non-empty, non-system msgid in the session.
    db.prepare(
        "INSERT OR IGNORE INTO egress_flow (session_id, op_seq, row_type, rid, msgid, part_num, payload, bytes, created_at) VALUES (?, ?, 'I', ?, ?, NULL, ?, ?, ?)",
    ).run(sid, 50, 2, "acp_summary_b1", JSON.stringify({ id: "acp_summary_b1", role: "system", text: "[Compressed …]" }), JSON.stringify({ id: "acp_summary_b1", role: "system", text: "[Compressed …]" }), Date.now());

    // The sticky op-log query must NOT count the server-issued carrier: the
    // session is STILL idless (this is the fix — pre-fix it flipped to true).
    assert.equal(st.egressHasHostMsgid?.(sid), false, "the acp_summary carrier is server-issued, not client proof — the session stays idless");

    // The recall turn: the client sends the reconciled echo + ONE NEW idless
    // user message (the kernel legitimately mints h_ for it). The session is
    // still idless → it records under ""+server-issued rid instead of 400.
    // (Pre-fix: the carrier had armed the gate → this threw EgressIdentityFaultError.)
    const view = turn(st, sid, [M(H(1), "hello"), M(H(2), "final recall")]);
    assert.ok(!view.some((r) => r.msgid.startsWith("h_")), "no content-hash id entered the ledger");
    const emptyRows = view.filter((r) => r.msgid === "");
    assert.ok(emptyRows.length >= 2, `the echo + the NEW idless message both record under "" (got ${emptyRows.length})`);
    assert.ok(
        emptyRows.every((r) => typeof r.rid === "number" && r.rid > 0),
        "each carries a server-issued rid",
    );
    assert.equal(st.egressHasHostMsgid?.(sid), false, "still not proven after the recall turn");
});

test("13: a REAL client msgid still proves the session and a fold cannot demote it (the #8514 sticky floor is intact alongside the carrier exclusion)", { timeout: 60_000 }, () => {
    const st = openStore();
    const db = dbOf(st);
    const sid = "s-floor-13";
    // A host/client-id turn proves the session.
    turn(st, sid, [M("host-u1", "what is 2+2?", "user")]);
    assert.equal(st.egressHasHostMsgid?.(sid), true, "a real client msgid proves the session");
    // A fold lands its carrier too — but the session is ALREADY proven by the
    // real client msgid, which the carrier exclusion does NOT touch.
    db.prepare(
        "INSERT OR IGNORE INTO egress_flow (session_id, op_seq, row_type, rid, msgid, part_num, payload, bytes, created_at) VALUES (?, ?, 'I', ?, ?, NULL, ?, ?, ?)",
    ).run(sid, 50, 5, "acp_summary_b1", JSON.stringify({ id: "acp_summary_b1", role: "system", text: "[Compressed …]" }), JSON.stringify({ id: "acp_summary_b1", role: "system", text: "[Compressed …]" }), Date.now());
    assert.equal(st.egressHasHostMsgid?.(sid), true, "the real client msgid still proves the session with a carrier present");
    // A degraded h_ turn still faults (the #8452 bottom line — the carrier
    // exclusion does not weaken the guard for a genuinely proven session).
    assert.throws(
        () => turn(st, sid, [M("host-u1", "what is 2+2?", "user"), M(H(1), "degraded re-send")]),
        EgressIdentityFaultError,
        "a proven session's degraded h_ still faults (carrier exclusion does not weaken the floor)",
    );
});

// 2026-12-16 (opencodeeg egress_identity fault): the tool-continuation
// exemption only covered a CONTIGUOUS TAIL, but a full re-send (create /
// re-anchor) of a tool-use session echoes the WHOLE conversation — the tool
// RESULTS legitimately carry no client msgid (the host never assigns one, so
// they ride as kernel h_) and INTERLEAVE with the id-bearing assistants/users.
// They are NOT a contiguous tail, yet every h_ is a legitimate id-less tool
// result. Condition (c) exempts them (demote to ""+rid); a tool CALL (assistant)
// or TEXT h_ off the tail is still a lost id and faults (tests 9/10/11 hold).
test("14: interleaved tool RESULTS in a full re-send are exempt — id-bearing assistants interleave (NOT a contiguous tail) but every h_ is a legit id-less tool result", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-floor-14";
    // A host/client-id turn proves the session.
    turn(st, sid, [M("host-u1", "read the file", "user")]);
    assert.equal(st.egressHasHostMsgid?.(sid), true, "the session is proven");
    // Full re-send of a tool-use session: the tool RESULTS (role=tool) carry
    // kernel h_ and interleave with the id-bearing assistants — NOT a contiguous
    // tail. Every h_ is a legitimate id-less tool result → exempt and demote to
    // ""+rid instead of 400. (The id-bearing assistants keep their client msgid.)
    const view = turn(st, sid, [
        M("host-u1", "read the file", "user"),
        M("host-a1", "calling the tool", "assistant"),
        M(H(1), "tool result one", "tool", "tool-result"),
        M(H(2), "tool result two", "tool", "tool-result"),
        M("host-a2", "calling again", "assistant"),
        M(H(3), "tool result three", "tool", "tool-result"),
    ]);
    assert.ok(!view.some((r) => r.msgid.startsWith("h_")), "no content-hash id entered the ledger");
    const demoted = view.filter((r) => r.msgid === "");
    assert.equal(demoted.length, 3, "all three interleaved tool results demoted to \"\"");
    assert.ok(
        demoted.every((r) => typeof r.rid === "number" && r.rid > 0),
        "each demoted tool result carries a server-issued rid",
    );
    assert.ok(
        view.some((r) => r.msgid === "host-a1") && view.some((r) => r.msgid === "host-a2"),
        "the id-bearing assistants keep their client msgid",
    );
});

test("15: NEG — an interleaved tool CALL (assistant) h_ off the tail is still a lost id and faults (condition (c) exempts tool RESULTS only, not calls)", { timeout: 60_000 }, () => {
    const st = openStore();
    const sid = "s-floor-15";
    turn(st, sid, [M("host-u1", "q", "user")]);
    // H(2) is an ASSISTANT tool-call h_ sitting mid-history (an id-bearing user
    // row follows it). It is NOT a tool result (role=assistant), so condition (c)
    // does not exempt it and it is off the contiguous tail → lost id → fault.
    assert.throws(
        () =>
            turn(st, sid, [
                M("host-u1", "q", "user"),
                M(H(1), "a tool result", "tool", "tool-result"),
                M("host-u2", "a later recorded turn", "user"),
                M(H(2), "call", "assistant", "tool-call"),
                M(H(3), "another result", "tool", "tool-result"),
            ]),
        EgressIdentityFaultError,
        "an interleaved tool CALL h_ (not a tool result) is a lost id → fault",
    );
});

// ---------------------------------------------------------------------------
// Responses ordering-repair separator is ALSO a server-issued carrier, not
// client proof (2026-12-16, opencodeeg proxy-marathon egress_identity fault).
// The Responses ordering repair (repairResponsesAssistantOrdering, #2627) mints
// a SERVER-ISSUED `acp_turn_sep_<n>` turn-separator carrier (role=user / text)
// into the send view. It is an OUTBOUND-ONLY protocol artifact (turn-separator.ts
// :5-17: "protocol-ordering artifacts, not compressible raw history") — exactly
// like the fold's acp_summary carrier, the SERVER mints it, so it must NOT count
// as "the session ever held a real CLIENT msgid".
//
// Pre-fix it armed the sticky gate: a pure record-only / idless lane
// (opencode2proxyreview — host never attaches msgids, plane never armed) that
// NEVER carried a client id bricked the moment an ordering repair minted one
// separator. Every subsequent legitimate kernel-minted h_ then 400'd "reached a
// host-id ledger … the ledger is NOT re-based under hash ids" — a session-level
// FALSE-POSITIVE brick (run4 proxy lane rv4-rv6: rid=147 msgid=acp_turn_sep_1
// flipped egressHasHostMsgid to true). `egressHasHostMsgid` (op-log) and
// `ledgerHasHostIds` (view fallback) now exclude the `acp_turn_sep_*` prefix
// alongside `acp_summary_*`. The #8452 bottom line is unaffected — a REAL client
// msgid still proves the session (test 13), and a proven session's h_ still
// faults (tests 6/8).
// ---------------------------------------------------------------------------

test("16: the Responses ordering repair's server-issued acp_turn_sep carrier does NOT arm the gate — a record-only/idless session keeps recording after an ordering repair mints a separator (no false-positive brick)", { timeout: 60_000 }, () => {
    const st = openStore();
    const db = dbOf(st);
    const sid = "s-floor-16";
    // Turn 1: a pure idless client (no ids, declares nothing) records under "".
    turn(st, sid, [M(H(1), "hello")]);
    assert.equal(st.egressHasHostMsgid?.(sid), false, "idless session is not proven before any ordering repair");

    // The ordering repair lands its SERVER-ISSUED turn-separator carrier
    // (msgid=acp_turn_sep_1, role=user/text) into the op log — the only non-empty,
    // non-system msgid in the session.
    const sepBytes = JSON.stringify({ id: "acp_turn_sep_1", role: "user", contentType: "text", text: "\n\n" });
    db.prepare(
        "INSERT OR IGNORE INTO egress_flow (session_id, op_seq, row_type, rid, msgid, part_num, payload, bytes, created_at) VALUES (?, ?, 'I', ?, ?, NULL, ?, ?, ?)",
    ).run(sid, 50, 2, "acp_turn_sep_1", sepBytes, sepBytes, Date.now());

    // The sticky op-log query must NOT count the server-issued separator: the
    // session is STILL idless (this is the fix — pre-fix it flipped to true).
    assert.equal(st.egressHasHostMsgid?.(sid), false, "the acp_turn_sep carrier is server-issued, not client proof — the session stays idless");

    // The recall turn: the client sends the reconciled echo + ONE NEW idless user
    // message (the kernel legitimately mints h_ for it). The session is still
    // idless → it records under ""+server-issued rid instead of 400.
    // (Pre-fix: the separator had armed the gate → this threw EgressIdentityFaultError.)
    const view = turn(st, sid, [M(H(1), "hello"), M(H(2), "final recall")]);
    assert.ok(!view.some((r) => r.msgid.startsWith("h_")), "no content-hash id entered the ledger");
    const emptyRows = view.filter((r) => r.msgid === "");
    assert.ok(emptyRows.length >= 2, `the echo + the NEW idless message both record under "" (got ${emptyRows.length})`);
    assert.ok(
        emptyRows.every((r) => typeof r.rid === "number" && r.rid > 0),
        "each carries a server-issued rid",
    );
    assert.equal(st.egressHasHostMsgid?.(sid), false, "still not proven after the recall turn");
});

test("17: a REAL client msgid still proves the session even with an acp_turn_sep carrier present (the separator exclusion does not weaken the #8452 floor)", { timeout: 60_000 }, () => {
    const st = openStore();
    const db = dbOf(st);
    const sid = "s-floor-17";
    // A host/client-id turn proves the session.
    turn(st, sid, [M("host-u1", "what is 2+2?", "user")]);
    assert.equal(st.egressHasHostMsgid?.(sid), true, "a real client msgid proves the session");
    // An ordering-repair separator lands too — but the session is ALREADY proven
    // by the real client msgid, which the carrier exclusion does NOT touch.
    const sepBytes = JSON.stringify({ id: "acp_turn_sep_1", role: "user", contentType: "text", text: "\n\n" });
    db.prepare(
        "INSERT OR IGNORE INTO egress_flow (session_id, op_seq, row_type, rid, msgid, part_num, payload, bytes, created_at) VALUES (?, ?, 'I', ?, ?, NULL, ?, ?, ?)",
    ).run(sid, 50, 5, "acp_turn_sep_1", sepBytes, sepBytes, Date.now());
    assert.equal(st.egressHasHostMsgid?.(sid), true, "the real client msgid still proves the session with a separator present");
    // A degraded h_ turn still faults (the #8452 bottom line — the carrier
    // exclusion does not weaken the guard for a genuinely proven session).
    assert.throws(
        () => turn(st, sid, [M("host-u1", "what is 2+2?", "user"), M(H(1), "degraded re-send")]),
        EgressIdentityFaultError,
        "a proven session's degraded h_ still faults (separator exclusion does not weaken the floor)",
    );
});