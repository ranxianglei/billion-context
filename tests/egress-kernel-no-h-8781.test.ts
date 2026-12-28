/**
 * #8781 — with the egress plane on, the kernel must NEVER dispatch an `h_`
 * content-hash id; the flow-assigned row id `r<rid>` is the identity instead.
 *
 * The rewrite happens host-side in stampEgressRids (the prospective diff there
 * already mints the rid a message's row will carry, so the number stamped IS
 * the number recorded — the issue's path (a), kernel zero-change). This suite
 * pins the four contracts the change adds:
 *  1. stampEgressRids rewrites a kernel `h_` id to `r<rid>` (preserving any
 *     `#pN` part suffix); client/host ids pass through byte-identical; the
 *     rewrite is idempotent (an `r<rid>` id is never re-minted).
 *  2. buildEgressViewRows demotes an `r<rid>` id to the "" msgid sentinel — a
 *     server-issued identity never rides the msgid column (writeFlowOps guards
 *     the column itself).
 *  3. the chain-anchor guard exempts a PURE h_→r<rid> id migration (bytes
 *     identical but for the id): an idless chain turn over a legacy `h_` row
 *     no longer faults 400; genuine content drift under the same anchor still
 *     faults.
 *  4. #8856: an idless row's recorded bytes carry a citation tag declaring
 *     its own rid — the record-time stamper has no idless exemption (the
 *     retired serve-time stamper's #8781 exemption made its stamping dead).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { EGRESS_H_ROOT_RE, EGRESS_R_ROOT_RE } from "../src/storage/egress-state.ts";
import { recordEgressTurn, EgressChainAnchorError, type EgressOpLogStore, type EgressSourceMsg } from "../src/storage/egress-record.ts";
import { planEgressTurn } from "../src/server/egress-turn-planner.ts";
import { buildEgressViewRows } from "../src/storage/egress-view.ts";;
import { stampEgressRids } from "../src/server/egress-lane-io.ts";
import { openSqliteDatabase } from "../src/storage/driver.ts";

process.env.BILI_PERSIST_ZSTD = "0";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-egress-no-h-8781-"));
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

const M = (id: string, text: string, role: "user" | "assistant" | "tool" = "user", contentType = "text") =>
    ({ id, role, contentType, text }) as EgressSourceMsg;

let now = 1_000;
function turn(
    st: EgressOpLogStore,
    sid: string,
    msgs: EgressSourceMsg[],
    opts: { systemText?: string; armed?: boolean } = {},
): void {
    recordEgressTurn(planEgressTurn({
        store: st,
        sessionId: sid,
        prev: st.egressStateView(sid),
        baseSeq: st.egressStateMaxSeq(sid),
        conversation: msgs,
        systemText: opts.systemText ?? "SYS",
        nowMs: (now += 1_000),
        armed: opts.armed ?? false,
    }));
}
const stateRows = (st: EgressOpLogStore, sid: string) =>
    dbOf(st)
        .prepare("SELECT rid, msgid, direction, bytes FROM egress_state WHERE session_id = ? ORDER BY rid")
        .all(sid) as Array<{ rid: number; msgid: string; direction: string; bytes: string }>;

// --- 1. stampEgressRids rewrites h_ → r<rid> ---

type StampMsgs = Parameters<typeof stampEgressRids>[2];

test("#8781 stampEgressRids: an idless conversation is stamped with the server-issued r<rid> ids; a client id passes through; re-stamping is a no-op", () => {
    const st = openStore();
    const sid = "s-rewrite";
    // A fresh conversation - nothing recorded yet. The prepare leg stamps the
    // conversation BEFORE the record leg runs, so the store is empty and every
    // row is fresh. Idless rows carry the "" sentinel (under the egress plane
    // the codec mints NO id; the h_ content-hash id is retired, #8953/#9077) -
    // the "" is what gets stamped to the r<rid> the row will record under.
    const msgs = [
        M("u1", "q"),
        M("", "a", "assistant"),
        M("", "a part", "assistant"),
    ];
    const out = stampEgressRids(st, sid, msgs as unknown as StampMsgs, undefined);
    assert.deepEqual(
        out.map((m) => m.id),
        ["u1", "r2", "r3"],
        "the client id passes; each idless row becomes the r<rid> it records under",
    );
    assert.deepEqual(
        out.map((m) => m.ledgerSeq),
        [1, 2, 3],
        "the rid is also stamped as the kernel ledgerSeq",
    );
    assert.ok(
        out.every((m) => !EGRESS_H_ROOT_RE.test(String(m.id).split("#")[0])),
        "no h_ root survives the stamp",
    );

    // Idempotent: re-stamping the output rewrites nothing (an r<rid> id is
    // already the server identity; the stamper hands the reference back).
    const out2 = stampEgressRids(st, sid, out, undefined);
    assert.deepEqual(out2.map((m) => m.id), ["u1", "r2", "r3"], "an r<rid> id is never re-minted");
});

// --- 2. buildEgressViewRows demotes r<rid> to the "" sentinel ---

test("#8781 buildEgressViewRows: an r<rid> id demotes to the \"\" msgid sentinel (a server identity never rides the msgid column); h_ demotes too; a client id passes; the bytes keep the full id", () => {
    const rows = buildEgressViewRows(
        [
            M("r5", "q"),
            M("r5#p1", "p", "assistant"),
            M("h_0123456789abcdef", "a", "assistant"),
            M("u1", "q"),
        ],
        undefined,
    );
    assert.deepEqual(
        rows.map((r) => r.msgid),
        ["", "", "", "u1"],
        "r<rid> and h_ both demote; a client id is the client's own identity",
    );
    assert.equal(rows[1]!.partNum, 1, "the #pN ordinal is kept as partNum");
    assert.equal(JSON.parse(rows[0]!.bytes).id, "r5", "the recorded bytes keep the full core id");
    assert.equal(JSON.parse(rows[1]!.bytes).id, "r5#p1");
});

// --- 3. the chain guard still faults genuine content drift ---

test("chain guard: content drift under an unverifiable chain anchor still faults - the id-migration exemption covers ids only, never content", () => {
    const st = openStore();
    const sid = "s-chain-drift";
    // A recorded row, then a chain turn that re-sends the SAME rid with DRIFTED
    // content. The chain declaration is unverifiable, so a ledger rewrite under
    // it is the client's to recover (resend the full input without the id) -
    // never a silent skip. The id-migration exemption only ever covered a pure
    // id change (bytes identical but for the id); content drift is a different
    // op and still faults.
    turn(st, sid, [M("r1", "q")]);
    assert.throws(
        () =>
            recordEgressTurn(planEgressTurn({
                store: st,
                sessionId: sid,
                prev: st.egressStateView(sid),
                baseSeq: st.egressStateMaxSeq(sid),
                conversation: [M("r1", "q-CHANGED")],
                systemText: "SYS",
                nowMs: (now += 1_000),
                armed: false,
                reanchor: false,
                chainDeclared: true,
            })),
        EgressChainAnchorError,
        "content drift under an unverifiable anchor still faults",
    );
});

// --- 4. #8856: idless rows are tagged at record time ---

test("#8856 record-time stamping: an idless row's bytes carry a tag declaring its own rid — the #8781 serve-time exemption is dead (issue 2)", () => {
    const st = openStore();
    const sid = "s-idless-tag";
    // An idless client's rows arrive with no id ("" — under the egress plane
    // the kernel mints no content-hash id, #8953 retired h_); buildEgressViewRows
    // keeps the "" msgid sentinel. At record time the citation tag is minted
    // from the row's OWN rid — the record layer has no idless
    // exemption (the serve-time stamper's #8781 exemption covered every row
    // after #8804 removed the pin, which is why the stamping was dead).
    turn(st, sid, [M("", "q"), M("", "answer", "assistant")], { systemText: "" });
    const rows = stateRows(st, sid).filter((r) => r.rid > 0);
    assert.ok(rows.length === 2, `expected 2 rows, got ${rows.length}`);
    for (const r of rows) {
        assert.equal(r.msgid, "", "the idless id stays the \"\" sentinel");
        const text = JSON.parse(r.bytes).text as string;
        const m = /^\x3cacp\b[^>]*\x3e([^\x3c]*)\x3c\/acp\x3e/.exec(text);
        assert.ok(m !== null, `idless row rid ${r.rid} must carry a leading tag: ${text.slice(0, 120)}`);
        assert.equal(m[1], `m${String(r.rid).padStart(5, "0")}`, "the tag declares the row's own rid");
    }
});

// --- 5. the r<rid> root shape ---

test("#8781 EGRESS_R_ROOT_RE matches exactly the server-issued row-id shape", () => {
    assert.ok(EGRESS_R_ROOT_RE.test("r1"));
    assert.ok(EGRESS_R_ROOT_RE.test("r42"));
    assert.ok(!EGRESS_R_ROOT_RE.test("r0"), "rid 0 is the system sentinel, not a row id");
    assert.ok(!EGRESS_R_ROOT_RE.test("r"), "a bare r is not a row id");
    assert.ok(!EGRESS_R_ROOT_RE.test("r1#p1"), "a #pN wire id is not the root shape");
    assert.ok(!EGRESS_R_ROOT_RE.test("h_0123456789abcdef"));
    assert.ok(!EGRESS_R_ROOT_RE.test("u1"));
    // The two namespaces are disjoint.
    assert.ok(EGRESS_H_ROOT_RE.test("h_0123456789abcdef"));
    assert.ok(!EGRESS_H_ROOT_RE.test("r5"));
});