import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
    FLOW_PLACEHOLDER_RE,
    type BiliMessage,
} from "acp-kernel/wire";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { stampEgressRids } from "../src/server/egress-lane-io.ts";
import { recordEgressTurnDelta, type EgressOpLogStore, type EgressSourceMsg } from "../src/storage/egress-record.ts";
import { planEgressTurn } from "../src/server/egress-turn-planner.ts";
import { buildEgressViewRows } from "../src/storage/egress-view.ts";;
import { renderCoreId, elementOfCore } from "../src/msgid-pin.ts";
import { openSqliteDatabase } from "../src/storage/driver.ts";

const CONTENT_HASH_RE = /^h_[0-9a-f]{16}(?:_\d+)?$/;

// #8781 made the kernel stop DISPATCHING h_ content hashes on the egress
// plane: the codec minted a transient positional placeholder (`acp_flow`)
// and the host rewrote it to the flow rid (`r<rid>`) at ingress. #8949 then
// retired the placeholder itself — the codec now mints "" (no identity yet)
// and the host stamps every row `r<rid>` before the kernel sees it (pinned in
// tests/issue8949-acp-flow-retirement.test.ts).
//
// What remains of the placeholder is a DATA shape, and that is what this file
// pins: placeholder-era bytes in the ledger (older builds wrote them), the
// migration backstop that keeps them from bricking armed sessions, and the
// ordinal/part machinery that still renders them. The ""-era backstop lives
// here too — it is the same first-time-identity assignment, one generation
// later.

// ── store harness (mirrors tests/egress-kernel-no-h-8832 / -kernel-no-h-8781) ──
process.env.BILI_PERSIST_ZSTD = "0";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-egress-placeholder-8781-"));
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
const dbOf = (st: EgressOpLogStore) =>
    (st as unknown as { db: ReturnType<typeof openSqliteDatabase>["db"] }).db;
const M = (id: string, text: string, role: "user" | "assistant" | "tool" = "user", contentType = "text") =>
    ({ id, role, contentType, text }) as EgressSourceMsg;
let now = 1_000;
function turn(st: EgressOpLogStore, sid: string, msgs: EgressSourceMsg[], opts: { systemText?: string; armed?: boolean } = {}): void {
    // delta contract (recordEgressTurnDelta) — same ops the seam lands in production;
    // skips the view-mode full-duplicate assertion (#9260: the seam feeds a fresh tail, not a full view).
    recordEgressTurnDelta(planEgressTurn({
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
type StampMsgs = Parameters<typeof stampEgressRids>[2];

test("#8949 part machinery (legacy): renderCoreId/elementOfCore round-trip and buildEgressViewRows part demotion", () => {
    // A split placeholder part renders as `<base>#p<ordinal>`; elementOfCore
    // recovers the base + ordinal. withServerRowId keys off the BASE, so a
    // legacy part placeholder still rewrites to `r<rid>#p<ordinal>` (the
    // FLOW_PLACEHOLDER_RE arm of the stamp stays as data repair); here we pin
    // the ordinal math directly.
    const partId = renderCoreId("acp_flow", 3);
    assert.equal(partId, "acp_flow#p3");
    const parsed = elementOfCore(partId);
    assert.equal(parsed.element, "acp_flow");
    assert.equal(parsed.ordinal, 3);
    assert.equal(FLOW_PLACEHOLDER_RE.test(parsed.element), true, "the part base is still a placeholder");
    assert.equal(FLOW_PLACEHOLDER_RE.test(partId), false, "the full #pN id is not the bare placeholder regex");
    // ordinal 0 renders the bare base.
    assert.equal(renderCoreId("acp_flow", 0), "acp_flow");
    assert.equal(elementOfCore("acp_flow").ordinal, 0);

    // buildEgressViewRows demotes a PART placeholder's msgid to "" and records
    // its partNum (the structural spine keeps the part bound to its row).
    const rows = buildEgressViewRows(
        [
            { id: "acp_flow#p2", role: "assistant", contentType: "text", text: "part" },
        ] as unknown as BiliMessage[],
        undefined,
    );
    assert.equal(rows.length, 1);
    assert.equal(rows[0].msgid, "", "a part placeholder must demote to the \"\" sentinel");
    assert.equal((rows[0] as { partNum?: number }).partNum, 2, "the part ordinal rides as partNum");
});

test("#8949 buildEgressViewRows: legacy placeholder rows and \"\" rows demote to the \"\" sentinel; bytes keep the full id", () => {
    const rows = buildEgressViewRows(
        [
            { id: "acp_flow", role: "user", contentType: "text", text: "a" },
            { id: "acp_flow_1", role: "assistant", contentType: "text", text: "b" },
            { id: "", role: "user", contentType: "text", text: "c" },
            { id: "client-9", role: "user", contentType: "text", text: "d" },
        ] as unknown as BiliMessage[],
        undefined,
    );
    assert.equal(rows.length, 4);
    // The legacy placeholder rows demote to the "" msgid sentinel (a server id
    // never rides the msgid column); a "" row has no msgid to begin with; the
    // client row keeps its id.
    assert.equal(rows[0].msgid, "", "placeholder root must demote to the \"\" sentinel");
    assert.equal(rows[1].msgid, "", "placeholder _N must demote to the \"\" sentinel");
    assert.equal(rows[2].msgid, "", "a \"\" row carries no msgid");
    assert.equal(rows[3].msgid, "client-9", "a client id passes through");
    // The recorded bytes keep the FULL id (placeholder-era bytes; r<rid> after
    // the stamp) — egressRowPinId / the serve path read it back from bytes.
    assert.equal((JSON.parse(rows[0].bytes) as { id: string }).id, "acp_flow");
    assert.equal((JSON.parse(rows[2].bytes) as { id: string }).id, "");
    assert.equal((JSON.parse(rows[3].bytes) as { id: string }).id, "client-9");
});

test("#8949 stampEgressRids: a \"\" conversation is stamped r<rid>; legacy placeholder input is stamped too (defense in depth)", () => {
    const st = openStore();
    const sid = "sess-8949-stamp";

    // Record the ""-minted conversation FIRST so the materialized view holds
    // the rows; the per-row pass in stampEgressRids then PINS onto those rids
    // (byte-identical resend) instead of minting fresh ones — exactly the
    // record-then-stamp order the #8832 test pinned for h_ roots.
    const msgs = [M("", "hello"), M("", "world", "assistant")];
    turn(st, sid, msgs, { systemText: "" });

    const out = stampEgressRids(st, sid, msgs as unknown as StampMsgs, undefined);
    assert.equal(out.length, 2);
    for (const m of out) {
        assert.equal(FLOW_PLACEHOLDER_RE.test(m.id), false, "no placeholder may survive the stamp");
        assert.equal(CONTENT_HASH_RE.test(m.id), false, "no h_ may survive the stamp");
        assert.match(m.id, /^r[1-9]\d*$/, `each row must carry a server-issued r<rid>, got ${m.id}`);
        assert.ok(typeof (m as unknown as { ledgerSeq?: number }).ledgerSeq === "number");
    }

    // Idempotent: re-stamping the already-rewritten conversation is a no-op
    // (the r<rid> roots are not ""/placeholders/h_, so withServerRowId passes
    // them through).
    const again = stampEgressRids(st, sid, out as unknown as StampMsgs, undefined);
    assert.equal(again[0].id, out[0].id);
    assert.equal(again[1].id, out[1].id);

    // Legacy placeholder rows (written by pre-#8949 builds) are still stamped
    // — the FLOW_PLACEHOLDER_RE arm of withServerRowId stays as data repair.
    const st2 = openStore();
    const sid2 = "sess-8949-legacy-stamp";
    const legacy = [M("acp_flow", "hello"), M("acp_flow_1", "world", "assistant")];
    turn(st2, sid2, legacy, { systemText: "" });
    const out2 = stampEgressRids(st2, sid2, legacy as unknown as StampMsgs, undefined);
    for (const m of out2) {
        assert.equal(FLOW_PLACEHOLDER_RE.test(m.id), false, `placeholder must be rewritten, got ${m.id}`);
        assert.match(m.id, /^r[1-9]\d*$/, `each legacy row must carry a server-issued r<rid>, got ${m.id}`);
    }
});

test("#8949 part rows: a \"\"-based part id (#pN) keeps its ordinal through the birth stamp", () => {
    const st = openStore();
    const sid = "sess-8949-parts";
    // The msgid-pin lane splits an id-less row into parts on the empty base
    // (renderCoreId("", k) → "#p<k>"). withServerRowId must stamp them
    // r<rid>#pN — the ordinal survives the birth stamp (#8949 / KDD #28).
    const parts = [M("#p1", "part one"), M("#p2", "part two")];
    const out = stampEgressRids(st, sid, parts as unknown as StampMsgs, undefined);
    assert.equal(out.length, 2);
    assert.match(out[0].id, /^r[1-9]\d*#p1$/, `the part ordinal must survive the stamp, got ${out[0].id}`);
    assert.match(out[1].id, /^r[1-9]\d*#p2$/, `the part ordinal must survive the stamp, got ${out[1].id}`);
});

test("#8949 migration backstop: placeholder-era AND \"\"-era ledger rows do not brick an armed session", () => {
    const st = openStore();
    const sid = "s-8949-migration-backstop";
    // Turn 1 lands the conversation while its ids are still the transient
    // placeholder — the shape a pre-#8949 build persisted: ledger rows with
    // bytes.id = acp_flow*, msgid = "".
    turn(st, sid, [M("acp_flow", "q"), M("acp_flow_1", "a", "assistant")], { systemText: "" });
    const rowsBefore = dbOf(st)
        .prepare("SELECT rid, msgid, bytes FROM egress_state WHERE session_id = ? AND rid > 0 ORDER BY rid")
        .all(sid) as Array<{ rid: number; msgid: string; bytes: string }>;
    assert.equal(rowsBefore.length, 2, "setup: two placeholder-era rows landed");
    for (const r of rowsBefore) {
        assert.equal(r.msgid, "", "setup: a placeholder row's msgid demotes to the \"\" sentinel");
        assert.match((JSON.parse(r.bytes) as { id: string }).id, FLOW_PLACEHOLDER_RE, "setup: bytes.id is the placeholder");
    }
    // Turn 2 resends the SAME content with the server-issued r<rid> ids on an
    // ARMED session. The diff pairs each row structurally (msgid "" both sides)
    // and the id-only change is a U op: old bytes.id = placeholder, new = r<rid>.
    // isServerIdMigrationU must exempt it — a placeholder→rid rewrite is the
    // SAME identity unification #8781 mandated as h_→rid. Without the exemption
    // the armed fault gate 500s this turn AND every later one (permanent brick,
    // no self-heal). With it, the no-U contract drops the U and the ledger stands.
    assert.doesNotThrow(
        () => turn(st, sid, [M("r1", "q"), M("r2", "a", "assistant")], { systemText: "", armed: true }),
        "a placeholder→r<rid> id-only migration must be exempt, not fault an armed session",
    );

    // The ""-era variant (post-#8949 leak shape): turn 1 lands rows with
    // bytes.id = "" (the codec's no-identity marker reaching the record leg —
    // only reachable if the stamp leg missed the row), turn 2 assigns the
    // first identity. ""→r<rid> is first-time identity assignment, the same
    // class as h_→rid / acp_flow→rid — isServerIdMigrationU must exempt it too.
    const st2 = openStore();
    const sid2 = "s-8949-empty-era-backstop";
    turn(st2, sid2, [M("", "q"), M("", "a", "assistant")], { systemText: "" });
    const emptyRows = dbOf(st2)
        .prepare("SELECT rid, msgid, bytes FROM egress_state WHERE session_id = ? AND rid > 0 ORDER BY rid")
        .all(sid2) as Array<{ rid: number; msgid: string; bytes: string }>;
    assert.equal(emptyRows.length, 2, "setup: two \"\"-era rows landed");
    for (const r of emptyRows) {
        assert.equal(r.msgid, "");
        assert.equal((JSON.parse(r.bytes) as { id: string }).id, "", "setup: bytes.id is the empty marker");
    }
    assert.doesNotThrow(
        () => turn(st2, sid2, [M("r1", "q"), M("r2", "a", "assistant")], { systemText: "", armed: true }),
        "a \"\"→r<rid> first-identity assignment must be exempt, not fault an armed session",
    );
});
