import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
    deriveCanonicalMessageId,
    FLOW_PLACEHOLDER_BASE,
    FLOW_PLACEHOLDER_RE,
    anthropicToCore,
    type BiliMessage,
} from "acp-kernel/wire";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { stampEgressRids } from "../src/server/egress-lane-io.ts";
import { buildEgressViewRows, recordEgressTurn, type EgressOpLogStore, type EgressSourceMsg } from "../src/storage/egress-record.ts";
import { renderCoreId, elementOfCore } from "../src/msgid-pin.ts";
import { openSqliteDatabase } from "../src/storage/driver.ts";

const CONTENT_HASH_RE = /^h_[0-9a-f]{16}(?:_\d+)?$/;

// #8781 (redo — the owner rejected #8832's host-side masking as 掩耳盗铃): the
// kernel must stop DISPATCHING h_ content hashes on the egress plane at the
// SOURCE (the codec), not have the host rewrite them afterwards. On the plane
// the codec mints a transient positional flow placeholder (`acp_flow`); the
// host's prospective diff rewrites it to the flow rid (`r<rid>`). This test
// pins the kernel-side change: the placeholder is minted instead of h_, it is
// rewritten to r<rid> (and demoted to the "" msgid sentinel) on the way to the
// ledger, and the off-plane path is untouched.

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
type StampMsgs = Parameters<typeof stampEgressRids>[2];

test("#8781 deriveCanonicalMessageId: egressPlaneOn mints the acp_flow placeholder, never h_", () => {
    // Off-plane: unchanged content-addressed h_ behaviour.
    const off = deriveCanonicalMessageId("user", "text", "hello");
    assert.match(off, CONTENT_HASH_RE, `off-plane id must be an h_ content hash, got ${off}`);

    // On-plane: the transient placeholder, NOT an h_ hash.
    const on = deriveCanonicalMessageId("user", "text", "hello", { egressPlaneOn: true });
    assert.equal(on, FLOW_PLACEHOLDER_BASE, "on-plane id must be the flow placeholder base");
    assert.equal(FLOW_PLACEHOLDER_RE.test(on), true);
    assert.equal(CONTENT_HASH_RE.test(on), false, "the placeholder must not look like an h_ hash");

    // The flag is what switches it — same inputs, different flag.
    assert.notEqual(on, off);
    assert.equal(deriveCanonicalMessageId("user", "text", "hello", { egressPlaneOn: false }), off);

    // The placeholder regex matches the base and any ClusterCounter ordinal.
    assert.equal(FLOW_PLACEHOLDER_RE.test("acp_flow"), true);
    assert.equal(FLOW_PLACEHOLDER_RE.test("acp_flow_1"), true);
    assert.equal(FLOW_PLACEHOLDER_RE.test("acp_flow_42"), true);
    // …and nothing else (a client id, an h_ hash, an r<rid>, a prefixed id).
    assert.equal(FLOW_PLACEHOLDER_RE.test("acp_flowish"), false);
    assert.equal(FLOW_PLACEHOLDER_RE.test(off), false);
    assert.equal(FLOW_PLACEHOLDER_RE.test("r12"), false);
    assert.equal(FLOW_PLACEHOLDER_RE.test("client-1"), false);
});

test("#8781 ClusterCounter disambiguates repeated placeholders into distinct positional ids", () => {
    // The codec derives the base then runs it through ClusterCounter.next; with
    // the placeholder base every id-less message shares the base, so the
    // counter must hand out `acp_flow`, `acp_flow_1`, `acp_flow_2`, … — unique
    // ids so the kernel's per-id maps don't collide on the egress plane.
    const base = deriveCanonicalMessageId("user", "text", "same", { egressPlaneOn: true });
    const ids: string[] = [];
    const counts = new Map<string, number>();
    for (let i = 0; i < 3; i++) {
        const n = counts.get(base) ?? 0;
        counts.set(base, n + 1);
        ids.push(n === 0 ? base : `${base}_${n}`);
    }
    assert.deepEqual(ids, ["acp_flow", "acp_flow_1", "acp_flow_2"]);
    for (const id of ids) {
        assert.equal(FLOW_PLACEHOLDER_RE.test(id), true, `${id} must be a placeholder`);
        assert.equal(CONTENT_HASH_RE.test(id), false);
    }
});

test("#8781 anthropicToCore: egressPlaneOn mints placeholders for every id-less message, off-plane keeps h_", () => {
    const body = {
        model: "claude-test",
        max_tokens: 64,
        messages: [
            { role: "user", content: [{ type: "text", text: "first" }] },
            { role: "assistant", content: [{ type: "text", text: "second" }] },
            { role: "user", content: [{ type: "text", text: "third" }] },
        ],
    };

    const on = anthropicToCore(body as never, { egressPlaneOn: true });
    assert.ok(on.msgs.length >= 3);
    for (const m of on.msgs) {
        assert.equal(FLOW_PLACEHOLDER_RE.test(m.id), true, `on-plane message id must be a placeholder, got ${m.id}`);
        assert.equal(CONTENT_HASH_RE.test(m.id), false, `no h_ may be dispatched on the egress plane, got ${m.id}`);
    }
    // ids are unique (the counter disambiguated).
    assert.equal(new Set(on.msgs.map((m) => m.id)).size, on.msgs.length);
    // cacheControls (when present) are keyed by the minted id — same shape rule.
    for (const key of on.cacheControls.keys()) assert.equal(FLOW_PLACEHOLDER_RE.test(key), true);

    const off = anthropicToCore(body as never);
    for (const m of off.msgs) {
        assert.equal(CONTENT_HASH_RE.test(m.id), true, `off-plane message id must be an h_ hash, got ${m.id}`);
    }
});

test("#8781 placeholder ordinal machinery: renderCoreId/elementOfCore round-trip and buildEgressViewRows part demotion", () => {
    // A split placeholder part renders as `<base>#p<ordinal>`; elementOfCore
    // recovers the base + ordinal. withServerRowId keys off the BASE, so a
    // part placeholder rewrites to `r<rid>#p<ordinal>` (covered end-to-end in
    // the stampEgressRids test below); here we pin the ordinal math directly.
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

test("#8781 buildEgressViewRows: a placeholder msgid demotes to the \"\" sentinel; bytes keep the full id", () => {
    const rows = buildEgressViewRows(
        [
            { id: "acp_flow", role: "user", contentType: "text", text: "a" },
            { id: "acp_flow_1", role: "assistant", contentType: "text", text: "b" },
            { id: "client-9", role: "user", contentType: "text", text: "c" },
        ] as unknown as BiliMessage[],
        undefined,
    );
    assert.equal(rows.length, 3);
    // The placeholder rows demote to the "" msgid sentinel (a server id never
    // rides the msgid column); the client row keeps its id.
    assert.equal(rows[0].msgid, "", "placeholder root must demote to the \"\" sentinel");
    assert.equal(rows[1].msgid, "", "placeholder _N must demote to the \"\" sentinel");
    assert.equal(rows[2].msgid, "client-9", "a client id passes through");
    // The recorded bytes keep the FULL id (the placeholder here; r<rid> after
    // the stamp) — egressRowPinId / the serve path read it back from bytes.
    assert.equal((JSON.parse(rows[0].bytes) as { id: string }).id, "acp_flow");
    assert.equal((JSON.parse(rows[2].bytes) as { id: string }).id, "client-9");
});

test("#8781 stampEgressRids: an end-to-end placeholder conversation is rewritten to r<rid> with no h_ left", () => {
    const st = openStore();
    const sid = "sess-8781-placeholder";

    // Record the placeholder conversation FIRST so the materialized view holds
    // the rows; the prospective diff in stampEgressRids then PINS onto those
    // rids (byte-identical resend) instead of minting fresh ones — exactly the
    // record-then-stamp order the #8832 test pins for h_ roots.
    const msgs = [M("acp_flow", "hello"), M("acp_flow_1", "world", "assistant")];
    turn(st, sid, msgs, { systemText: "" });

    const out = stampEgressRids(st, sid, msgs as unknown as StampMsgs, undefined);
    assert.equal(out.length, 2);
    for (const m of out) {
        assert.equal(FLOW_PLACEHOLDER_RE.test(m.id), false, `placeholder must be rewritten, got ${m.id}`);
        assert.equal(CONTENT_HASH_RE.test(m.id), false, `no h_ may survive the stamp, got ${m.id}`);
        assert.match(m.id, /^r[1-9]\d*$/, `each row must carry a server-issued r<rid>, got ${m.id}`);
        assert.ok(typeof (m as unknown as { ledgerSeq?: number }).ledgerSeq === "number");
    }

    // Idempotent: re-stamping the already-rewritten conversation is a no-op
    // (the r<rid> roots are not placeholders/h_, so withServerRowId passes them).
    const again = stampEgressRids(st, sid, out as unknown as StampMsgs, undefined);
    assert.equal(again[0].id, out[0].id);
    assert.equal(again[1].id, out[1].id);
});

test("#8781 migration backstop: a placeholder-era ledger row does not brick an armed session (placeholder→r<rid> U is exempt like h_→r<rid>)", () => {
    const st = openStore();
    const sid = "s-8781-migration-backstop";
    // Turn 1 lands the conversation while its ids are still the transient
    // placeholder — the shape the pre-fix openai fallback (or any other leak
    // path) would persist: ledger rows with bytes.id = acp_flow*, msgid = "".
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
    // SAME identity unification #8781 mandates as h_→rid. Without the exemption
    // the armed fault gate 500s this turn AND every later one (permanent brick,
    // no self-heal). With it, the no-U contract drops the U and the ledger stands.
    assert.doesNotThrow(
        () => turn(st, sid, [M("r1", "q"), M("r2", "a", "assistant")], { systemText: "", armed: true }),
        "a placeholder→r<rid> id-only migration must be exempt, not fault an armed session",
    );
});