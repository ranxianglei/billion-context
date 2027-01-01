/** #10007: `egressHasHostMsgid` (the sticky host-id proof of the #8514
 *  defense) must not count the EGRESS HEAD rows as host msgids. A head row is
 *  a non-message carrier keyed by role (`isEgressHeadRow`: the system row
 *  `egress-system` rid 0 and the client-tools row `egress-tools` rid -1,
 *  src/storage/egress-state.ts). The SQL excluded only `egress-system`, so a
 *  session that NEVER carried a client msgid (head rows only, or idless
 *  messages + a tools head row) was reported as having a host msgid and the
 *  sticky gate armed on it.
 *
 *  Pinned here, both directions:
 *   - head rows only (system + tools) → false;
 *   - idless message + tools head row → false;
 *   - system head row alone → false;
 *   - a real host msgid (`host-msgid-0001`) → true (the gate still arms);
 *   - the reserved server-minted namespaces (`acp_summary_*` from an idless
 *     compress call, `acp_turn_sep_*` legacy ledger rows) → false;
 *   - no egress rows at all → false.
 */
process.env.BILI_PERSIST_ZSTD = "0";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
delete process.env.BILI_TEST_FORCE_FULL_DDL;
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UnifiedStore } from "../src/storage/store.ts";
import { recordEgressTurn } from "../src/storage/egress-record.ts";
import { planEgressTurn } from "../src/server/egress-turn-planner.ts";

const core = (id: string, role: "user" | "assistant", text: string, wireIndex: number) =>
    ({ id, role, content: [{ type: "text", text }], wireIndex, contentType: "text" }) as never;

function withStore<T>(fn: (store: UnifiedStore, sid: string, dir: string) => T): T {
    const dir = mkdtempSync(join(tmpdir(), "bili-10007-"));
    const store = UnifiedStore.open(join(dir, "index.db"), undefined, { legacyTables: false });
    try {
        const sid = "s-10007";
        store.ensureEgressIdentity({
            sessionId: sid,
            parentSessionId: null,
            protocol: "openai",
            label: "cli",
            title: "issue10007",
            hostTitle: null,
            namespace: "proxy",
            origin: null,
            createdAt: 1_000,
            updatedAt: 1_000,
            metaJson: "{}",
            metadataJson: JSON.stringify({ egressAuthority: true }),
        });
        return fn(store, sid, dir);
    } finally {
        store.close();
        rmSync(dir, { recursive: true, force: true });
    }
}

test("#10007: head rows only (system + tools) do not prove a host msgid", () => {
    withStore((store, sid) => {
        recordEgressTurn(planEgressTurn({
            store,
            sessionId: sid,
            prev: undefined,
            conversation: [],
            systemText: "sys",
            toolsInput: "[]",
            nowMs: 1_000,
        }));
        const view = store.egressStateView(sid);
        assert.deepEqual(view.map((r) => [r.rid, r.msgid]), [[0, "egress-system"], [-1, "egress-tools"]], "the view holds the two head rows only");
        assert.equal(store.egressHasHostMsgid(sid), false, "the tools head row is not a host msgid");
    });
});

test("#10007: idless message + tools head row does not prove a host msgid", () => {
    withStore((store, sid) => {
        recordEgressTurn(planEgressTurn({
            store,
            sessionId: sid,
            prev: undefined,
            conversation: [core("", "user", "hello", 0)],
            systemText: "sys",
            toolsInput: "[]",
            nowMs: 1_000,
        }));
        const view = store.egressStateView(sid);
        assert.deepEqual(
            view.map((r) => [r.rid, r.msgid]),
            [[0, "egress-system"], [-1, "egress-tools"], [1, ""]],
            "idless message records the empty sentinel; the tools head row sits at rid -1",
        );
        assert.equal(store.egressHasHostMsgid(sid), false, "an idless session stays unproven");
    });
});

test("#10007: system head row alone does not prove a host msgid", () => {
    withStore((store, sid) => {
        recordEgressTurn(planEgressTurn({
            store,
            sessionId: sid,
            prev: undefined,
            conversation: [],
            systemText: "sys",
            nowMs: 1_000,
        }));
        assert.deepEqual(store.egressStateView(sid).map((r) => [r.rid, r.msgid]), [[0, "egress-system"]]);
        assert.equal(store.egressHasHostMsgid(sid), false);
    });
});

test("#10007: a real host msgid still proves the gate", () => {
    withStore((store, sid) => {
        recordEgressTurn(planEgressTurn({
            store,
            sessionId: sid,
            prev: undefined,
            conversation: [core("host-msgid-0001", "user", "hello", 0)],
            systemText: "sys",
            nowMs: 1_000,
        }));
        assert.ok(store.egressStateView(sid).some((r) => r.msgid === "host-msgid-0001"), "the host msgid landed in the view");
        assert.equal(store.egressHasHostMsgid(sid), true, "a real client msgid arms the sticky proof");
    });
});

test("#10007: reserved server-minted namespaces (acp_summary_*, acp_turn_sep_*) stay false", () => {
    withStore((store, sid) => {
        recordEgressTurn(planEgressTurn({
            store,
            sessionId: sid,
            prev: undefined,
            conversation: [{
                id: "",
                role: "assistant",
                contentType: "tool-call",
                toolName: "compress",
                toolCallId: "call_abc123",
                text: '{"content":"m00001\u2013m00045 ..."}',
            } as never],
            systemText: "sys",
            nowMs: 1_000,
        }));
        assert.ok(store.egressStateView(sid).some((r) => r.msgid === "acp_summary_call_call_abc123"), "the idless compress call is marked acp_summary_*");
        assert.equal(store.egressHasHostMsgid(sid), false, "the acp_summary_* marker is not a host msgid");

        const sepSid = "s-10007-sep";
        store.ensureEgressIdentity({
            sessionId: sepSid,
            parentSessionId: null,
            protocol: "openai",
            label: "cli",
            title: "issue10007-sep",
            hostTitle: null,
            namespace: "proxy",
            origin: null,
            createdAt: 1_000,
            updatedAt: 1_000,
            metaJson: "{}",
            metadataJson: JSON.stringify({ egressAuthority: true }),
        });
        store.egressAppendTurn(sepSid, [{
            type: "I",
            msgid: "acp_turn_sep_1",
            rid: 1,
            after: null,
            tokens: 1,
            typeTag: "text",
            bytes: "separator",
        }], 0, 1_000);
        assert.ok(store.egressStateView(sepSid).some((r) => r.msgid === "acp_turn_sep_1"), "the legacy separator row is in the ledger");
        assert.equal(store.egressHasHostMsgid(sepSid), false, "the acp_turn_sep_* row is not a host msgid");
    });
});

test("#10007: a session with no egress rows never proves a host msgid", () => {
    withStore((store, sid) => {
        assert.equal(store.egressHasHostMsgid(sid), false);
    });
});
