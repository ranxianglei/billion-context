/**
 * Compress-call msgid marker: an idless compress tool-CALL row is stamped
 * with the reserved acp_summary_ namespace (acp_summary_call_<toolCallId>)
 * so a reader of the egress ledger can spot at a glance which row carries a
 * fold's summary in its args.content. On the plugin channel (#9740) the
 * fold's acp_summary carrier rows are NOT booked — the compress call+result
 * pair itself carries the summary — so without this marker the summary-
 * bearing row is indistinguishable from any other idless tool call.
 *
 * Pinned contract:
 *   - only an idless (natural msgid ""), non-orphan compress tool-CALL is
 *     marked; a host msgid is the client's identity and is never clobbered;
 *   - the bare name and the MCP dialect (mcp__bili__compress) are recognized;
 *   - a non-compress tool call, a compress tool-RESULT, and an orphan are
 *     never marked;
 *   - the marker is birth metadata only: it lives in the msgid column, never
 *     in the recorded bytes, never equals a block carrier id
 *     (acp_summary_<blockId>), and stays inside the reserved namespace that
 *     egressHasHostMsgid excludes (so it cannot arm the sticky host-id gate);
 *   - the row's type/role are unchanged (the marker is not a carrier row).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { buildEgressViewRows } from "../src/storage/egress-view.ts";

const hermetic = fs.mkdtempSync(path.join(os.tmpdir(), "bili-compress-marker-hermetic-"));
process.env.BILI_CONFIG_FILE = path.join(hermetic, "no-config.json");

// An idless compress tool-CALL as the plugin channel records it: no client
// identity (id ""), assistant role, tool-call content carrying the summary
// in its arguments.
const CALL = (over = {}) => ({
    id: "",
    role: "assistant",
    contentType: "tool-call",
    toolName: "compress",
    toolCallId: "call_abc123",
    text: '{"content":"m00001\u2013m00045 ..."}',
    ...over,
});

test("idless bare compress call is marked acp_summary_call_<toolCallId>", () => {
    const rows = buildEgressViewRows([CALL()], undefined);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].msgid, "acp_summary_call_call_abc123");
    // type/role unchanged — the marker is NOT a carrier row.
    assert.equal(rows[0].type, "text");
    assert.equal(rows[0].role, "assistant");
});

test("MCP-dialect compress call is marked too", () => {
    const rows = buildEgressViewRows([CALL({ toolName: "mcp__bili__compress" })], undefined);
    assert.equal(rows[0].msgid, "acp_summary_call_call_abc123");
});

test("an unrecognized tool name is not marked (only compress / the MCP dialect)", () => {
    const rows = buildEgressViewRows([CALL({ toolName: "my_fold" })], undefined);
    assert.equal(rows[0].msgid, "");
});

test("a host msgid is never clobbered by the marker", () => {
    const rows = buildEgressViewRows([CALL({ id: "host-msg-7" })], undefined);
    assert.equal(rows[0].msgid, "host-msg-7");
});

test("a non-compress tool call is not marked", () => {
    const rows = buildEgressViewRows([CALL({ toolName: "read", toolCallId: "call_read" })], undefined);
    assert.equal(rows[0].msgid, "");
});

test("a compress tool-RESULT is not marked (only the call carries the marker)", () => {
    const rows = buildEgressViewRows(
        [CALL({ role: "tool", contentType: "tool-result", text: "applied" })],
        undefined,
    );
    assert.equal(rows[0].msgid, "");
});

test("an orphan compress call is not marked", () => {
    const rows = buildEgressViewRows([CALL({ orphan: true })], undefined);
    assert.equal(rows[0].msgid, "");
});

test("a compress call without a toolCallId falls back to the bare marker", () => {
    const rows = buildEgressViewRows([CALL({ toolCallId: undefined })], undefined);
    assert.equal(rows[0].msgid, "acp_summary_call");
});

test("the marker stays in the msgid column, never in the recorded bytes", () => {
    const rows = buildEgressViewRows([CALL()], undefined);
    const bytes = rows[0].bytes;
    assert.ok(!bytes.includes("acp_summary_call"), "marker must not leak into bytes");
    const rec = JSON.parse(bytes);
    assert.equal(rec.id, "", "the idless core keeps its empty id in bytes");
    assert.equal(rec.toolName, "compress");
});

test("the marker is inside the reserved namespace but never a block carrier id", () => {
    const rows = buildEgressViewRows([CALL()], undefined);
    const msgid = rows[0].msgid;
    assert.ok(msgid.startsWith("acp_summary_"), "reserved namespace (excluded from host-id proof)");
    // A block carrier id is acp_summary_<blockId> (e.g. acp_summary_b1); the
    // call marker must never collide with one (resolveAnchorIndex matches it).
    assert.notEqual(msgid, "acp_summary_b1");
    assert.ok(!/^acp_summary_b\d+$/.test(msgid));
});

test("deterministic: same inputs produce the same marked row", () => {
    const a = buildEgressViewRows([CALL()], undefined);
    const b = buildEgressViewRows([CALL()], undefined);
    assert.deepEqual(a, b);
});

test("a surrounding non-compress conversation is unaffected", () => {
    const conv = [
        { id: "", role: "user", contentType: "text", text: "hi" },
        CALL(),
        { id: "", role: "tool", contentType: "tool-result", toolName: "compress", toolCallId: "call_abc123", text: "applied" },
    ];
    const rows = buildEgressViewRows(conv, "SYS");
    // system head + 3 message rows
    assert.equal(rows.length, 4);
    assert.equal(rows[1].msgid, ""); // user text, not a compress call
    assert.equal(rows[2].msgid, "acp_summary_call_call_abc123");
    assert.equal(rows[3].msgid, ""); // result, not marked
});
