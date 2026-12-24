/**
 * #9138 — non-tool biliStructKeys must isolate message.role so arrival-order
 * structural pairing never overwrites an assistant row with a user row (or vice
 * versa) when element keys match (anonymous "" idless rows or stripped res rows).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { BiliMessage } from "acp-kernel/wire";
import type { Session } from "../src/session.ts";
import { biliStructKeys, resolveEgressAuthority } from "../src/server/egress-lane-io.ts";
import type { EgressOpLogStore } from "../src/storage/egress-record.ts";
import type { EgressViewRow } from "../src/storage/egress-state.ts";

const quiet = () => {};

function makeMsg(id: string, role: BiliMessage["role"], text: string, extra?: Partial<BiliMessage>): BiliMessage {
    return { id, role, contentType: "text", text, ...extra };
}

test("#9138: biliStructKeys isolates user, assistant, and system non-tool messages sharing an element key", () => {
    const keys = biliStructKeys([
        makeMsg("h_0123456789abcdef", "user", "u1"),
        makeMsg("h_0123456789abcdef", "assistant", "a1"),
        makeMsg("h_0123456789abcdef", "system", "s1"),
        makeMsg("msg-shared", "user", "u2"),
        makeMsg("msg-shared", "assistant", "a2"),
        makeMsg("r1", "user", "u3"),
        makeMsg("r2", "assistant", "a3"),
    ]);

    assert.notEqual(keys[0], keys[1], "anonymous user vs assistant must have distinct structural keys");
    assert.notEqual(keys[0], keys[2], "anonymous user vs system must have distinct structural keys");
    assert.notEqual(keys[1], keys[2], "anonymous assistant vs system must have distinct structural keys");
    assert.notEqual(keys[3], keys[4], "same host element id with different roles must not collide");
    assert.notEqual(keys[5], keys[6], "server-minted r<rid> user vs assistant must not collide");
    // Same role + same anonymous element + same contentType still shares a group for arrival-order pairing.
    assert.equal(keys[0], keys[5], "anonymous user rows stay in the same role-scoped structural bucket");
    assert.equal(keys[1], keys[6], "anonymous assistant rows stay in the same role-scoped structural bucket");
});

test("#9138: resolveEgressAuthority preserves interleaved assistant res rows when swapBaseView excludes res rows", () => {
    const row = (rid: number, role: "user" | "assistant", direction: "req" | "res", text: string): EgressViewRow => ({
        rid,
        msgid: "",
        type: "text",
        role,
        direction,
        bytes: JSON.stringify({ id: `r${rid}`, role, contentType: "text", text }),
        tokens: 1,
        ts: 1000 + rid,
    });
    const baseView: EgressViewRow[] = [
        row(1, "user", "req", "u1"),
        row(2, "assistant", "res", "a1"),
        row(3, "user", "req", "u2"),
        row(4, "assistant", "res", "a2"),
    ];
    const mockStore = {
        egressStateView: () => baseView,
        egressStateMaxSeq: () => 4,
        egressStateMaxRid: () => 4,
        egressFlowWalkBack: () => 4,
        egressStateAt: () => baseView,
        egressMaterializeState: () => {},
        egressAppendTurn: () => baseView,
    } as unknown as EgressOpLogStore;

    const core: BiliMessage[] = [
        makeMsg("r1", "user", "u1", { ledgerSeq: 1 }),
        makeMsg("r2", "assistant", "a1", { ledgerSeq: 2 }),
        makeMsg("r3", "user", "u2", { ledgerSeq: 3 }),
        makeMsg("r4", "assistant", "a2", { ledgerSeq: 4 }),
        makeMsg("h_fedcba9876543210", "user", "u3"),
    ];
    const session = { metadata: {} } as unknown as Session;
    const outcome = resolveEgressAuthority({ session, st: mockStore, sessionId: "sess-9138", core, log: quiet, armed: true });
    assert.ok(outcome.swappedCore !== null, "armed authority swap should succeed");
    assert.deepEqual(
        outcome.swappedCore.map((m) => `${m.role}:${m.text}`),
        ["user:u1", "assistant:a1", "user:u2", "assistant:a2", "user:u3"],
        "assistant res rows must stay intact instead of being overwritten by user base rows",
    );
});
