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