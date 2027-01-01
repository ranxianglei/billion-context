/**
 * Complete multi-turn INCREMENTAL flow through the egress plane for the two
 * incremental client protocols — OpenAI Responses (Codex) and Anthropic
 * Messages (Claude) — pinning that BOTH the client SYSTEM head AND the client
 * TOOLS arrive complete on every turn (nothing dropped, no double-injection).
 *
 * Companion to the #1876 responses system-head fix (the responses twin of
 * #9681): the bootstrap developer head must carry the client's native
 * instructions, and the booked ledger head must keep them across omission
 * turns. Tools are pinned alongside: the client-declared tools plus bili's
 * injected core set survive every incremental resend, additional_tools rides
 * the responses wire verbatim, and a declaration CHANGE is tracked outright.
 *
 * Wire shapes differ by design:
 *   - anthropic is stateless: the full system + history re-render every turn,
 *     so the re-injected client head is visible on the wire from turn 2 on.
 *   - responses CONTINUE (previous_response_id + store): the head + earlier
 *     turns are retained upstream, the outbound input is the new tail only;
 *     tools are still re-sent complete every turn, and the ledger books the
 *     head so a fork / rebuild / mode-switch keeps the client truth.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

process.env.NODE_ENV = "test";

import { defaultConfig } from "acp-kernel";
import { startServer } from "../src/server.ts";
import type { ProxyOptions } from "../src/config.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { startFakeUpstream } from "./wire-contract-fakes.ts";
import { clientReplyFromProxy } from "./helpers/egress-echo.ts";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-eg-completeness-"));
process.env.BILI_CONFIG_FILE = path.join(dir, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_TEST_FORCE_FULL_DDL = "1";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
process.env.BILI_PERSIST_ZSTD = "0";

// bili's injected core tool set on the egress plane. acp_rule was removed with
// the rules-index redesign (#9765); generate_image/video are model-gated and
// absent here. shell is client-declared in the Codex profile, not injected.
const BILI_CORE = ["compress", "decompress", "search_context", "acp_status", "acp_cache", "acp_read_original_image"];

interface Harness { proxyUrl: string; store: SessionStore; close(): Promise<void>; }

async function startHarness(fakeUrl: string, model: string): Promise<Harness> {
    const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-eg-completeness-store-"));
    const store = new SessionStore({ dir: storeDir, enabled: true, debounceMs: 15 });
    _setStoreForTest(store);
    setRegistryForTest({});
    const opts: ProxyOptions = {
        port: 0, host: "127.0.0.1", upstream: fakeUrl,
        routes: { [fakeUrl]: { models: { [model]: { context: 100_000 } } } },
        modelContextLimit: 100_000, kernelConfig: defaultConfig(100_000),
        compress: { injectTool: true, injectNudge: true },
        promptCache: { routing: "auto" }, sessionHeader: "x-acp-session",
        log: false, debug: false, passthrough: false, autoUpdate: false,
        compat: { roles: {} }, streamErrorShape: "protocol", passthroughSource: null,
        autoRestartOnUpdate: false, updateTag: "latest", advisoryCheck: false,
        releaseNotesCheck: false, mitm: { enabled: false, domains: [] },
    };
    const proxy = await startServer(opts);
    await once(proxy, "listening");
    const port = (proxy.address() as { port: number }).port;
    return {
        proxyUrl: `http://127.0.0.1:${port}/bili/${fakeUrl}`, store,
        close: () => new Promise<void>((resolve, reject) => proxy.close((e) => e ? reject(e) : resolve())),
    };
}

const toolNames = (t: unknown): string[] => Array.isArray(t) ? t.map((x) => (x as { name?: string }).name ?? "?") : [];
const ledgerRow = (store: SessionStore, sid: string, msgid: string): string | undefined =>
    (store.egressOpLogStore()?.egressStateView(sid) ?? []).find((r) => r.msgid === msgid)?.bytes;
// sys_in holds the RAW client system; the egress-system head row holds the full
// assembly (client head + bili's blocks), so pin raw with equal, booked with includes.
const rawSystem = (store: SessionStore, sid: string): string | undefined =>
    store.egressOpLogStore()?.egressSystemInput(sid) ?? undefined;

function assertToolsComplete(tools: unknown, clientTool: string, label: string): void {
    const names = toolNames(tools);
    assert.ok(names.includes(clientTool), `${label}: client tool ${clientTool} survives (got ${names.join(",")})`);
    for (const core of BILI_CORE) assert.ok(names.includes(core), `${label}: injected ${core} present (got ${names.join(",")})`);
    assert.ok(!names.includes("acp_rule"), `${label}: removed acp_rule (#9765) is not injected`);
}

test("responses incremental: system head + tools complete across bootstrap / omission / change", async () => {
    const fake = await startFakeUpstream("responses");
    const h = await startHarness(fake.url, "gpt-5");
    try {
        const sid = "eg-completeness-responses";
        const clientTools = [{ type: "function", name: "client_tool_a", description: "a", parameters: { type: "object", properties: {} }, strict: false }];
        const addTools = [{ type: "custom", name: "apply_patch", vendor: { keep: true } }];
        const post = (body: unknown) => fetch(`${h.proxyUrl}/v1/responses`, {
            method: "POST", headers: { "content-type": "application/json", "x-acp-session": sid }, body: JSON.stringify(body),
        });

        // Turn 1 — bootstrap: the developer head carries the native instructions.
        const r1 = await post({ model: "gpt-5", stream: true, instructions: "CLIENT-SYS-A", tools: clientTools, additional_tools: addTools,
            input: [{ type: "additional_tools", tools: [{ type: "custom", name: "exec" }] },
                { type: "message", id: "msg-u1", role: "user", content: [{ type: "input_text", text: "hello" }] }] });
        assert.equal(r1.status, 200, "turn 1 completes");
        const t1 = await r1.text();
        const cap1 = fake.requests[0].body as Record<string, unknown>;
        const input1 = cap1.input as Array<Record<string, unknown>>;
        const head1 = input1.find((i) => i.type === "message" && i.role === "developer");
        assert.ok(head1, "turn 1 injects a developer head");
        assert.match(String(JSON.stringify(head1!.content)), /CLIENT-SYS-A/, "turn 1 head carries the native instructions (#1876)");
        assert.match(String(JSON.stringify(head1!.content)), /Compression Philosophy/, "turn 1 head keeps bili's blocks");
        assertToolsComplete(cap1.tools, "client_tool_a", "responses turn1");
        assert.deepEqual(cap1.additional_tools, addTools, "turn 1 additional_tools rides verbatim");
        assert.equal(rawSystem(h.store, sid), "CLIENT-SYS-A", "turn 1 books the RAW client system");
        assert.ok(ledgerRow(h.store, sid, "egress-system")?.includes("CLIENT-SYS-A"), "turn 1 booked head carries the client system");

        // Turn 2 — anchored resend, NO instructions (declare-once): CONTINUE tail.
        const echo1 = clientReplyFromProxy("responses", t1, true) as unknown[];
        assert.ok(echo1 && echo1.length > 0, "turn 1 returns a stamped reply the host keeps");
        const r2 = await post({ model: "gpt-5", stream: true, tools: clientTools, additional_tools: addTools,
            input: [...echo1, { type: "message", id: "msg-u2", role: "user", content: [{ type: "input_text", text: "again" }] }] });
        assert.equal(r2.status, 200, "turn 2 completes");
        const t2 = await r2.text();
        const cap2 = fake.requests[1].body as Record<string, unknown>;
        assert.ok(cap2.previous_response_id, "turn 2 is a CONTINUE (head retained upstream)");
        assertToolsComplete(cap2.tools, "client_tool_a", "responses turn2");
        assert.deepEqual(cap2.additional_tools, addTools, "turn 2 additional_tools survives the omission turn");
        assert.equal(rawSystem(h.store, sid), "CLIENT-SYS-A", "the omission turn keeps the RAW client head (no degradation)");
        assert.ok(ledgerRow(h.store, sid, "egress-system")?.includes("CLIENT-SYS-A"), "the omission turn keeps the booked head");

        // Turn 3 — tools CHANGE + new instructions: client truth wins outright.
        const echo2 = clientReplyFromProxy("responses", t2, true) as unknown[];
        const newTools = [{ type: "function", name: "client_tool_b", description: "b", parameters: { type: "object", properties: {} }, strict: false }];
        const r3 = await post({ model: "gpt-5", stream: true, instructions: "CLIENT-SYS-C", tools: newTools, additional_tools: addTools,
            input: [...echo1, ...echo2, { type: "message", id: "msg-u3", role: "user", content: [{ type: "input_text", text: "third" }] }] });
        assert.equal(r3.status, 200, "turn 3 completes");
        await r3.text();
        const cap3 = fake.requests[2].body as Record<string, unknown>;
        assertToolsComplete(cap3.tools, "client_tool_b", "responses turn3");
        assert.ok(!toolNames(cap3.tools).includes("client_tool_a"), "the old client tool does not resurrect");
        assert.deepEqual(cap3.additional_tools, addTools, "turn 3 additional_tools rides verbatim");
        assert.equal(rawSystem(h.store, sid), "CLIENT-SYS-C", "the table follows the new system");
        assert.ok(ledgerRow(h.store, sid, "egress-system")?.includes("CLIENT-SYS-C"), "the booked head follows the new system");
        assert.equal(fake.violations.length, 0, `fake upstream violations: ${fake.violations.join(";")}`);
    } finally { await h.close(); await fake.close(); }
});

test("anthropic incremental: system head + tools complete across bootstrap / omission / change", async () => {
    const fake = await startFakeUpstream("anthropic");
    const h = await startHarness(fake.url, "claude-test");
    try {
        const sid = "eg-completeness-anthropic";
        const clientTools = [{ name: "client_tool_a", description: "a", input_schema: { type: "object", properties: {} } }];
        const send = (system: unknown, messages: unknown[], tools: unknown[]) =>
            fetch(`${h.proxyUrl}/v1/messages`, { method: "POST", headers: { "content-type": "application/json", "x-acp-session": sid },
                body: JSON.stringify({ model: "claude-test", max_tokens: 1024, stream: true, system, tools, messages }) });
        const wireSystem = (cap: Record<string, unknown>): string =>
            typeof cap.system === "string" ? cap.system : JSON.stringify(cap.system);

        // Turn 1 — bootstrap.
        const r1 = await send("CLIENT-SYS-A", [{ role: "user", content: "hello" }], clientTools);
        assert.equal(r1.status, 200, "turn 1 completes");
        const t1 = await r1.text();
        const cap1 = fake.requests[0].body as Record<string, unknown>;
        assert.match(wireSystem(cap1), /CLIENT-SYS-A/, "turn 1 wire carries the client head");
        assert.match(wireSystem(cap1), /Compression Philosophy/, "turn 1 wire keeps bili's blocks");
        assertToolsComplete(cap1.tools, "client_tool_a", "anthropic turn1");
        assert.equal(rawSystem(h.store, sid), "CLIENT-SYS-A", "turn 1 books the RAW client system");
        assert.ok(ledgerRow(h.store, sid, "egress-system")?.includes("CLIENT-SYS-A"), "turn 1 booked head carries the client system");
        assert.ok(ledgerRow(h.store, sid, "egress-tools")?.includes("client_tool_a"), "turn 1 books the client tools");

        // Turn 2 — anchored resend, NO system (declare-once): full re-render.
        const echo1 = clientReplyFromProxy("anthropic", t1, true);
        const r2 = await send(undefined, [{ role: "user", content: "hello" }, echo1, { role: "user", content: "again" }], clientTools);
        assert.equal(r2.status, 200, "turn 2 completes");
        const t2 = await r2.text();
        const cap2 = fake.requests[1].body as Record<string, unknown>;
        assert.match(wireSystem(cap2), /CLIENT-SYS-A/, "the omission turn re-injects the client head on the wire");
        assert.match(wireSystem(cap2), /Compression Philosophy/, "the omission turn keeps bili's blocks");
        assertToolsComplete(cap2.tools, "client_tool_a", "anthropic turn2");
        assert.equal(rawSystem(h.store, sid), "CLIENT-SYS-A", "the omission turn keeps the RAW client head");
        assert.ok(ledgerRow(h.store, sid, "egress-system")?.includes("CLIENT-SYS-A"), "the omission turn keeps the booked head");

        // Turn 3 — tools CHANGE + new system: client truth wins outright.
        const echo2 = clientReplyFromProxy("anthropic", t2, true);
        const newTools = [{ name: "client_tool_b", description: "b", input_schema: { type: "object", properties: {} } }];
        const r3 = await send("CLIENT-SYS-C", [{ role: "user", content: "hello" }, echo1, { role: "user", content: "again" }, echo2, { role: "user", content: "third" }], newTools);
        assert.equal(r3.status, 200, "turn 3 completes");
        await r3.text();
        const cap3 = fake.requests[2].body as Record<string, unknown>;
        assert.match(wireSystem(cap3), /CLIENT-SYS-C/, "turn 3 wire carries the new head");
        assert.ok(!wireSystem(cap3).includes("CLIENT-SYS-A"), "no stale system resurrected on the wire");
        assertToolsComplete(cap3.tools, "client_tool_b", "anthropic turn3");
        assert.ok(!toolNames(cap3.tools).includes("client_tool_a"), "the old client tool does not resurrect");
        assert.equal(rawSystem(h.store, sid), "CLIENT-SYS-C", "the table follows the new system");
        assert.ok(ledgerRow(h.store, sid, "egress-system")?.includes("CLIENT-SYS-C"), "the booked head follows the new system");
        assert.ok(!ledgerRow(h.store, sid, "egress-system")?.includes("CLIENT-SYS-A"), "no stale system in the booked head");
        assert.ok(ledgerRow(h.store, sid, "egress-tools")?.includes("client_tool_b"), "the tools row follows the new declaration");
        assert.equal(fake.violations.length, 0, `fake upstream violations: ${fake.violations.join(";")}`);
    } finally { await h.close(); await fake.close(); }
});
