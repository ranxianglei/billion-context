/**
 * #6070: the previous turn's assistant reply was re-stamped with the CURRENT
 * turn's time when it first appeared in the next turn's inbound history.
 *
 * Root cause: the reply is captured at turn-final by handoff-response.ts
 * save() into metadata.handoffReply — but the reply's REF is minted by the
 * kernel only when a request presents it (#6953), so at capture time the
 * reply has no ref and no ts. On the next turn the client re-sends the reply
 * (its first appearance in the inbound history); the kernel's stamp node
 * finds it in neither tsStamps nor byRaw and mints Date.now() of the LATER
 * turn — re-stamping the old reply to the current turn's time.
 *
 * Fix (host-side, two parts):
 *  1. handoff-response.ts save() stamps the reply with its OWN turn's
 *     Date.now() at capture (serializeForStore strips ts from the content
 *     hash, so the row's identity/join key is unchanged).
 *  2. snapshot-render.ts maybeSnapshotView attaches the stash row's ts to the
 *     re-sent reply's message object (the kernel's stamp node then uses the
 *     carried value via the no-hwm-gate path, so the correct time lands on
 *     the FIRST turn the reply appears — no one-turn delay, no cache break).
 *
 * Priority pinned here: a ts the host already carried on the re-sent reply
 * (m.ts set) WINS — the injection only fills ts===undefined, so the host
 * time is never clobbered by the capture time.
 */

import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import type { BiliMessage } from "acp-kernel/wire";
import { openaiToCore } from "acp-kernel/wire";
import { createSession, type Session } from "../src/session.ts";
import { createHandoffReply } from "../src/server/handoff-response.ts";
import { maybeSnapshotView } from "../src/server/snapshot-render.ts";

process.env.NODE_ENV = "test";
process.env.BILI_PERSIST_ZSTD = "0";
// legacy is enough: the injection lives in the maybeSnapshotView wrapper and
// runs on every return path (live / legacy / shadow / plugin), so the D-lane
// need not be armed for this test.
process.env.BILI_STORAGE_UNIFIED = "legacy";
process.env.BILI_CONFIG_FILE = path.join(mkdtempSync(path.join(tmpdir(), "bili-6070-hermetic-")), "no-config.json");

function convo(wireMsgs: Array<{ role: "user" | "assistant"; content: string }>): BiliMessage[] {
    return openaiToCore({ messages: wireMsgs }).msgs as unknown as BiliMessage[];
}

function stashRows(session: Session): Array<{ msgId: string; ts?: number }> {
    return (session.metadata.handoffReply as { rows?: Array<{ msgId: string; ts?: number }> } | undefined)?.rows ?? [];
}

function withReply(session: Session, text: string): void {
    session.stats.requests = 1;
    const reply = createHandoffReply(session);
    reply.append("0", "text", text);
    reply.save();
}

test("#6070: the stash row carries the reply's own turn time at capture", () => {
    const session = createSession("ts-6070-capture");
    session.lastMessages = convo([{ role: "user", content: "turn N question" }]);
    withReply(session, "turn N reply");
    const rows = stashRows(session);
    assert.equal(rows.length, 1, "the reply must be stashed for the DB");
    assert.equal(typeof rows[0].ts, "number", "the stash row must carry a numeric ts (#6070)");
});

test("#6070: the re-sent reply gets the stash's ts (its own turn), not the current turn's Date.now()", () => {
    const session = createSession("ts-6070-resend");
    const userN = convo([{ role: "user", content: "turn N question" }]);
    session.lastMessages = userN;
    withReply(session, "turn N reply");
    const rows = stashRows(session);
    const stashTs = rows[0].ts;
    assert.equal(typeof stashTs, "number", "precondition: the stash row carries a ts");

    // Turn N+1: the client re-sends [userN, reply, userN+1]. The reply has no ts.
    const replyCore = convo([{ role: "assistant", content: "turn N reply" }])[0];
    const userN1 = convo([{ role: "user", content: "turn N+1 question" }])[0];
    const reSend: BiliMessage[] = [...userN, replyCore, userN1];
    assert.equal(reSend[1].ts, undefined, "the re-sent reply must have no ts from the codec");

    const view = maybeSnapshotView(session, reSend, { sessionId: session.id });
    const replyInView = view.find((m) => m.id === replyCore.id);
    assert.ok(replyInView, "the re-sent reply must be in the view");
    assert.equal(replyInView.ts, stashTs, "the re-sent reply must get the stash's ts (its own turn's time)");
});

test("#6070: a host-carried ts on the re-sent reply wins — the injection never clobbers it", () => {
    const session = createSession("ts-6070-hostwins");
    const userN = convo([{ role: "user", content: "turn N question" }]);
    session.lastMessages = userN;
    withReply(session, "turn N reply");
    const rows = stashRows(session);

    // Simulate the DSH host patch: the re-sent reply carries its own host time.
    const replyCore = convo([{ role: "assistant", content: "turn N reply" }])[0];
    const hostTs = 1794235156294; // a value distinct from the capture-time Date.now()
    replyCore.ts = hostTs;
    const userN1 = convo([{ role: "user", content: "turn N+1 question" }])[0];
    const reSend: BiliMessage[] = [...userN, replyCore, userN1];

    const view = maybeSnapshotView(session, reSend, { sessionId: session.id });
    const replyInView = view.find((m) => m.id === replyCore.id)!;
    assert.equal(replyInView.ts, hostTs, "a host-carried ts must win — the injection must not clobber it");
    assert.notEqual(replyInView.ts, rows[0].ts, "the host ts (not the capture ts) must be used");
});
