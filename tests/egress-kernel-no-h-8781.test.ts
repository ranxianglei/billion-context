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
 *  4. stampEgressCitations leaves an `r<rid>` row byte-identical (the
 *     server-issued id is exempt exactly like ""/`h_` — idless lanes
 *     golden-pin their bytes).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { EGRESS_H_ROOT_RE, EGRESS_R_ROOT_RE } from "../src/storage/egress-state.ts";
import {
    buildEgressViewRows,
    recordEgressTurn,
    EgressChainAnchorError,
    type EgressOpLogStore,
    type EgressSourceMsg,
} from "../src/storage/egress-record.ts";
import { stampEgressRids, stampEgressCitations } from "../src/server/egress-lane-io.ts";
import { openSqliteDatabase } from "../src/storage/driver.ts";
import type { BiliMessage } from "acp-kernel/wire";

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
    recordEgressTurn({
        store: st,
        sessionId: sid,
        prev: st.egressStateView(sid),
        baseSeq: st.egressStateMaxSeq(sid),
        conversation: msgs,
        systemText: opts.systemText ?? "SYS",
        nowMs: (now += 1_000),
        armed: opts.armed ?? false,
    });
}
const stateRows = (st: EgressOpLogStore, sid: string) =>
    dbOf(st)
        .prepare("SELECT rid, msgid, direction, bytes FROM egress_state WHERE session_id = ? ORDER BY rid")
        .all(sid) as Array<{ rid: number; msgid: string; direction: string; bytes: string }>;

// --- 1. stampEgressRids rewrites h_ → r<rid> ---

type StampMsgs = Parameters<typeof stampEgressRids>[2];

test("#8781 stampEgressRids: a kernel h_ id is rewritten to the flow row id r<rid> (the #pN part suffix preserved); a client id passes through; re-stamping is a no-op", () => {
    const st = openStore();
    const sid = "s-rewrite";
    // Record the conversation under kernel h_ ids (what an idless client's
    // resend looks like after the codec mints content-hash ids). systemText
    // "" keeps the view free of a system row so the assertions stay on the
    // conversation rows.
    const msgs = [
        M("u1", "q"),
        M("h_0123456789abcdef", "a", "assistant"),
        M("h_0123456789abcdef#p1", "a part", "assistant"),
    ];
    turn(st, sid, msgs, { systemText: "" });

    // The SAME resend the kernel would see: stampEgressRids must rewrite each
    // h_ id to the r<rid> its row already carries (the prospective diff pins
    // the byte-identical resend onto the existing rids — no re-mint).
    const out = stampEgressRids(st, sid, msgs as unknown as StampMsgs, undefined);
    assert.deepEqual(
        out.map((m) => m.id),
        ["u1", "r2", "r3#p1"],
        "the client id passes; each h_ id becomes the row's r<rid> (part suffix kept)",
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
    assert.deepEqual(out2.map((m) => m.id), ["u1", "r2", "r3#p1"], "an r<rid> id is never re-minted");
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

// --- 3. the chain guard exempts a pure h_→r<rid> id migration ---

test("#8781 chain guard: a pure h_→r<rid> id migration (bytes identical but for the id) is exempt — an idless chain turn over a legacy h_ row does NOT fault, and the ledger's bytes win; genuine content drift under the same anchor still faults", () => {
    const st = openStore();
    const sid = "s-chain-migration";
    // A legacy row recorded under a kernel h_ id (bytes.id = h_...).
    turn(st, sid, [M("h_0123456789abcdef", "q")]);
    const legacy = stateRows(st, sid).find((r) => r.rid === 1);
    assert.ok(legacy, "the h_ row is recorded");
    assert.equal(JSON.parse(legacy!.bytes).id, "h_0123456789abcdef");

    // A chain turn re-sending the SAME content under the server-issued r<rid>
    // id (what stampEgressRids now rewrites to): a pure id migration. Pre-fix
    // the diff's PASS-2 structural pairing emits a non-system U on the legacy
    // row and the chain guard faulted 400 on an idless chain client.
    // #8856: the echo carries the row's RECORDED (stamped) text — the real
    // prepare path swaps the ledger's cores back into the conversation, so the
    // client re-sends exactly what the server served, tag included. Echoing
    // untagged text would look like content drift to the chain guard.
    const stampedText = JSON.parse(legacy!.bytes).text as string;
    recordEgressTurn({
        store: st,
        sessionId: sid,
        prev: st.egressStateView(sid),
        baseSeq: st.egressStateMaxSeq(sid),
        conversation: [M("r1", stampedText)],
        systemText: "SYS",
        nowMs: (now += 1_000),
        armed: false,
        reanchor: false,
        chainDeclared: true,
    });
    // No fault; the migration U is dropped by the no-U contract (the ledger's
    // bytes win), so the row still carries its h_ fingerprint.
    const after = stateRows(st, sid).find((r) => r.rid === 1);
    assert.equal(JSON.parse(after!.bytes).id, "h_0123456789abcdef", "the ledger's bytes win — the migration U is dropped");

    // Genuine content drift under the same unverifiable anchor still faults.
    assert.throws(
        () =>
            recordEgressTurn({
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
            }),
        EgressChainAnchorError,
        "content drift under an unverifiable anchor still faults",
    );
});

// --- 4. stampEgressCitations mints the citation on an r<rid> row (#8856 P2) ---

test("#8856 P2 stampEgressCitations: an r<rid> row GETS its citation (the #8781 exemption made this stamper a total no-op after #8804 moved every row to r<rid>); \"\"/h_ stay byte-identical", () => {
    const rrow = { id: "r5", role: "assistant", contentType: "text", text: "answer", ledgerSeq: 5 } as unknown as BiliMessage;
    const out = stampEgressCitations([rrow]);
    assert.notEqual(out[0], rrow, "the r<rid> row is stamped — #8804 made every host row r<rid>, exempting it disabled the stamper entirely");
    assert.match(out[0]!.text!, /^<acp tokens="\d+" type="text">m00005<\/acp>\nanswer$/, "the tag carries the row's own ledgerSeq as its ref");
    // A client-id row with a ledgerSeq still gets its citation.
    const client = { id: "A1", role: "assistant", contentType: "text", text: "answer", ledgerSeq: 6 } as unknown as BiliMessage;
    const outC = stampEgressCitations([client]);
    assert.match(outC[0]!.text!, /^<acp tokens="\d+" type="text">m00006<\/acp>\n/);
    // The true-idless sentinels stay byte-identical (same object — untouched).
    const idless = { id: "", role: "assistant", contentType: "text", text: "answer", ledgerSeq: 7 } as unknown as BiliMessage;
    assert.equal(stampEgressCitations([idless])[0], idless, "the \"\" sentinel stays untouched");
    const hRow = { id: "h_0123456789abcdef", role: "assistant", contentType: "text", text: "answer", ledgerSeq: 8 } as unknown as BiliMessage;
    assert.equal(stampEgressCitations([hRow])[0], hRow, "the legacy h_ fingerprint stays untouched");
    // #8856: tool-call rows are NEVER tagged — their `text` IS the
    // function_call.arguments the kernel renders onto the wire (openai.ts:463),
    // so a citation prefix would corrupt the tool call into invalid JSON.
    const call = { id: "r9", role: "assistant", contentType: "tool-call", text: "{\"q\":1}", ledgerSeq: 9 } as unknown as BiliMessage;
    assert.equal(stampEgressCitations([call])[0], call, "the tool-call row stays byte-identical (its text is the wire args)");
    const named = { id: "r10", role: "assistant", contentType: "tool-call", text: "{}", toolName: "read", ledgerSeq: 10 } as unknown as BiliMessage;
    assert.equal(stampEgressCitations([named])[0], named, "a named tool-call row also stays byte-identical");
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