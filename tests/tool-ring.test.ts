// #1685 zero-injection session identity: unit coverage for the outbound
// tool_use witness ring plus the handlePluginTool routing ladder that consumes
// it (witness → body id → single-active arbitration → loud 400).
import assert from "node:assert/strict";
import http from "node:http";
import { beforeEach, describe, it } from "node:test";

import { createCore, defaultConfig, type Config, type CoreMessage } from "acp-kernel";
import { type PluginToolDeps, _resetPluginStateForTest, handlePluginTool, recordPluginSession } from "../src/plugin.ts";
import { createSession, getSession } from "../src/session.ts";
import {
    _setToolRingClockForTest,
    _toolRingSizeForTest,
    lookupToolWitness,
    lookupToolWitnessCallId,
    normalizeToolName,
    recordToolWitness,
    resetToolRingForTest,
    witnessHash,
} from "../src/tool-ring.ts";

function mockRes(): { res: http.ServerResponse; status(): number; body(): string } {
    let body = "";
    let status = 0;
    const res = {
        writeHead: (code: number) => { status = code; return undefined; },
        end: (chunk: unknown) => { body = String(chunk ?? ""); },
    } as unknown as http.ServerResponse;
    return { res, status: () => status, body: () => body };
}

describe("#1685 tool-ring unit", () => {
    beforeEach(() => {
        resetToolRingForTest();
    });

    it("normalizeToolName strips host prefixes both sides", () => {
        assert.equal(normalizeToolName("compress"), "compress");
        assert.equal(normalizeToolName("mcp__bili__compress"), "compress");
        assert.equal(normalizeToolName("host__pkg__acp_status"), "acp_status");
        assert.equal(normalizeToolName("mcp__bili-compress"), "bili-compress", "non-standard single-underscore pkg form does not fully strip");
    });

    it("record → lookup round-trip names the session", () => {
        recordToolWitness("s1", "compress", JSON.stringify({ startId: "m00001", endId: "m00009", summary: "nine msgs" }));
        const hits = lookupToolWitness("compress", JSON.stringify({ startId: "m00001", endId: "m00009", summary: "nine msgs" }));
        assert.deepEqual([...hits], ["s1"]);
    });

    it("host-prefixed record matches bare lookup (and vice versa)", () => {
        recordToolWitness("s1", "mcp__bili__compress", "{}");
        assert.equal(lookupToolWitness("compress", "{}").size, 1);
        recordToolWitness("s2", "compress", "{}");
        // both now hold the same normalized hash → collision set
        assert.deepEqual([...lookupToolWitness("mcp__other__compress", "{}")].sort(), ["s1", "s2"]);
    });

    it("legacy conversation_id is stripped from the hash (#760 parity)", () => {
        const withId = witnessHash("compress", { conversation_id: "pfa-legacy", startId: "m1", summary: "x" });
        const withoutId = witnessHash("compress", { startId: "m1", summary: "x" });
        assert.equal(withId, withoutId);
        recordToolWitness("s1", "compress", JSON.stringify({ conversation_id: "pfa-legacy", startId: "m1", summary: "x" }));
        assert.equal(lookupToolWitness("compress", JSON.stringify({ startId: "m1", summary: "x" })).size, 1);
    });

    it("argument key order is irrelevant (stableStringify)", () => {
        recordToolWitness("s1", "compress", JSON.stringify({ summary: "s", startId: "m00001", endId: "m00002" }));
        const hits = lookupToolWitness("compress", JSON.stringify({ endId: "m00002", startId: "m00001", summary: "s" }));
        assert.deepEqual([...hits], ["s1"]);
    });

    it("no-arg tools: string {} and object {} hash the same; empty string ≡ {}", () => {
        assert.equal(witnessHash("acp_status", "{}"), witnessHash("acp_status", {}));
        assert.equal(witnessHash("acp_status", ""), witnessHash("acp_status", "{}"));
    });

    it("unparseable argument JSON never records", () => {
        recordToolWitness("s1", "compress", "{not json");
        assert.equal(_toolRingSizeForTest(), 0);
        assert.equal(witnessHash("compress", "{not json"), "");
    });

    it("non-object argument JSON (null/scalar) never records and never throws", () => {
        for (const weird of ["null", "42", '"str"', "true"]) {
            assert.doesNotThrow(() => recordToolWitness("s1", "compress", weird));
            assert.equal(witnessHash("compress", weird), "");
        }
        assert.equal(_toolRingSizeForTest(), 0);
    });

    it("capacity eviction drops the oldest hash from the index too", () => {
        const first = JSON.stringify({ n: 0 });
        recordToolWitness("s1", "compress", first);
        for (let i = 1; i <= 32; i++) recordToolWitness("s1", "compress", JSON.stringify({ n: i }));
        // 33 distinct records → first was evicted (ring keeps 32)
        assert.equal(lookupToolWitness("compress", first).size, 0, "evicted witness no longer matches");
        assert.equal(lookupToolWitness("compress", JSON.stringify({ n: 1 })).size, 1, "second-oldest still resident");
    });

    it("multi-session collision returns the full candidate set", () => {
        const args = JSON.stringify({ startId: "m00001", endId: "m00002", summary: "identical" });
        recordToolWitness("s1", "compress", args);
        recordToolWitness("s2", "compress", args);
        assert.deepEqual([...lookupToolWitness("compress", args)].sort(), ["s1", "s2"]);
    });

    it("no witness → empty set, never a guess", () => {
        assert.equal(lookupToolWitness("compress", JSON.stringify({ summary: "never seen" })).size, 0);
    });
});

describe("#1685 handlePluginTool routing ladder", () => {
    let deps: PluginToolDeps;
    let logs: string[];

    beforeEach(() => {
        _resetPluginStateForTest();
        resetToolRingForTest();
        logs = [];
        deps = { core: createCore(), config: defaultConfig(400_000), log: (_lvl: string, msg: string) => { logs.push(msg); } };
    });

    async function post(body: Record<string, unknown>): Promise<{ status: number; json: Record<string, unknown> }> {
        const out = mockRes();
        await handlePluginTool(JSON.stringify(body), out.res, deps);
        return { status: out.status(), json: JSON.parse(out.body()) as Record<string, unknown> };
    }

    function executedOn(): string[] {
        return logs.filter((m) => m.includes("executed via plugin")).map((m) => m.split("]")[0]?.slice(1) ?? "");
    }

    it("id-less POST with a unique witness routes by witness", async () => {
        const a = getSession(`t-1685-wa-${Math.random().toString(36).slice(2)}`);
        const b = getSession(`t-1685-wb-${Math.random().toString(36).slice(2)}`);
        recordToolWitness(a.id, "acp_status", "{}");
        const r = await post({ tool: "acp_status", args: {} });
        assert.equal(r.status, 200);
        assert.equal(r.json.ok, true);
        assert.deepEqual(executedOn(), [a.id]);
        assert.match(logs.join("\n"), /routed by witness, #1685/);
        assert.ok(!logs.join("\n").includes(b.id));
    });

    it("a disagreeing witness fails closed without overriding the body id", async () => {
        const a = getSession(`t-1685-xa-${Math.random().toString(36).slice(2)}`);
        const b = getSession(`t-1685-xb-${Math.random().toString(36).slice(2)}`);
        recordToolWitness(a.id, "acp_status", "{}");
        const r = await post({ conversationId: b.id, tool: "acp_status", args: {} });
        assert.equal(r.status, 409);
        assert.equal(r.json.code, "TOOL_CONVERSATION_CONFLICT");
        assert.deepEqual(executedOn(), []);
    });

    it("collision without a body id is a loud 400 with the count", async () => {
        const a = getSession(`t-1685-ca-${Math.random().toString(36).slice(2)}`);
        const b = getSession(`t-1685-cb-${Math.random().toString(36).slice(2)}`);
        recordToolWitness(a.id, "acp_status", "{}");
        recordToolWitness(b.id, "acp_status", "{}");
        const r = await post({ tool: "acp_status", args: {} });
        assert.equal(r.status, 400);
        assert.match(String(r.json.error), /witnessed in 2 sessions/);
        assert.match(String(r.json.error), /refuse to guess/);
    });

    it("collision WITH a body id still routes by the body id", async () => {
        const a = getSession(`t-1685-da-${Math.random().toString(36).slice(2)}`);
        const b = getSession(`t-1685-db-${Math.random().toString(36).slice(2)}`);
        recordToolWitness(a.id, "acp_status", "{}");
        recordToolWitness(b.id, "acp_status", "{}");
        const r = await post({ conversationId: b.id, tool: "acp_status", args: {} });
        assert.equal(r.status, 200);
        assert.deepEqual(executedOn(), [b.id]);
    });

    it("body id keeps working with no witness at all (extensions/legacy path)", async () => {
        const a = getSession(`t-1685-ba-${Math.random().toString(36).slice(2)}`);
        const r = await post({ conversationId: a.id, tool: "acp_status", args: {} });
        assert.equal(r.status, 200);
        assert.deepEqual(executedOn(), [a.id]);
        assert.match(logs.join("\n"), /routed by body, #1685/);
    });

    function foldableSession(tag: string): { session: ReturnType<typeof createSession>; args: Record<string, unknown> } {
        const core = createCore();
        const config = defaultConfig(400_000) as Config;
        config.preserveRecentMessages = 0;
        config.preserveRecentTokens = 0;
        config.compress.minCompressRange = 100;
        const session = getSession(`t-7478-${tag}-${Math.random().toString(36).slice(2)}`);
        const messages: CoreMessage[] = [
            { id: "history", role: "assistant", contentType: "text", text: "Historical build output. ".repeat(200) },
            { id: "current-task", role: "user", contentType: "text", text: "Current task: finish the tests." },
        ];
        session.state = core.processTurn({ messages, state: session.state, config, tokenCount: 1000, renderTags: "text-only" }).state;
        session.pluginSnapshot = messages;
        const ref = session.state.messageRefs.byRaw["history"];
        const args = { content: [{ startId: ref, endId: ref, summary: "The historical build completed; nothing is pending from it." }] };
        (deps as { config: Config }).config = config;
        return { session, args };
    }

    it("#7478: an id-less compress POST (MCP shim) takes the wire id the proxy witnessed for that call", async () => {
        const { session, args } = foldableSession("adopt");
        // The model called `mcp__bili__compress` on the wire (witnessed under that name); the MCP shim
        // POSTs the server's own tool name, as codex / zcode / kimi pass it in tools/call.
        recordToolWitness(session.id, "mcp__bili__compress", JSON.stringify(args), "call_witnessed_1");
        const r = await post({ conversationId: session.id, tool: "compress", args });
        assert.equal(r.status, 200, JSON.stringify(r.json));
        assert.equal(session.state.blocks[0]?.compressCallId, "call_witnessed_1");
        assert.match(logs.join("\n"), /carrier id taken from the outbound witness \(#7478\): "call_witnessed_1"/);
    });

    it("#7478 negative: without a witness the fold keeps its synthetic id; a host-sent id is never overridden", async () => {
        const a = foldableSession("plain");
        const ra = await post({ conversationId: a.session.id, tool: "compress", args: a.args });
        assert.equal(ra.status, 200, JSON.stringify(ra.json));
        assert.match(String(a.session.state.blocks[0]?.compressCallId), /^plugin_/);
        assert.ok(!logs.join("\n").includes("carrier id taken from the outbound witness"));

        const b = foldableSession("hostid");
        recordToolWitness(b.session.id, "compress", JSON.stringify(b.args), "call_witnessed_2");
        const rb = await post({ conversationId: b.session.id, tool: "compress", args: b.args, toolCallId: "call_from_host" });
        assert.equal(rb.status, 200);
        assert.equal(b.session.state.blocks[0]?.compressCallId, "call_from_host");

        const c = foldableSession("status");
        recordToolWitness(c.session.id, "acp_status", {}, "call_status_1");
        const rc = await post({ conversationId: c.session.id, tool: "acp_status", args: {} });
        assert.equal(rc.status, 200, JSON.stringify(rc.json));
        assert.ok(!logs.join("\n").includes("carrier id taken from the outbound witness"), "only compress carries a fold summary");
    });

    it("id-less POST with exactly one fresh conversation routes by arbitration", async () => {
        const a = getSession(`t-1685-aa-${Math.random().toString(36).slice(2)}`);
        recordPluginSession(`conv-1685-only-${Math.random().toString(36).slice(2)}`, a.id);
        const r = await post({ tool: "acp_status", args: {} });
        assert.equal(r.status, 200);
        assert.deepEqual(executedOn(), [a.id]);
        assert.match(logs.join("\n"), /routed by arb, #1685/);
    });

    it("id-less POST with two fresh conversations refuses to guess", async () => {
        const a = getSession(`t-1685-ta-${Math.random().toString(36).slice(2)}`);
        const b = getSession(`t-1685-tb-${Math.random().toString(36).slice(2)}`);
        recordPluginSession(`conv-1685-one-${Math.random().toString(36).slice(2)}`, a.id);
        recordPluginSession(`conv-1685-two-${Math.random().toString(36).slice(2)}`, b.id);
        const r = await post({ tool: "acp_status", args: {} });
        assert.equal(r.status, 400);
        assert.match(String(r.json.error), /2 conversations active/);
        assert.match(String(r.json.error), /refuse to guess/);
    });

    it("id-less POST with no witness and no conversations is a loud 400", async () => {
        const r = await post({ tool: "acp_status", args: {} });
        assert.equal(r.status, 400);
        assert.match(String(r.json.error), /0 conversations active/);
    });
});

describe("#1685 review: duplicate-hash index safety + TTL", () => {
    beforeEach(() => {
        resetToolRingForTest();
    });

    it("empty-name witness is a no-op (never recorded)", () => {
        recordToolWitness("s-nameless", "", '{"a":1}');
        assert.equal(_toolRingSizeForTest(), 0);
        assert.equal(lookupToolWitness("", '{"a":1}').size, 0);
    });

    it("evicting the older copy of a duplicated hash keeps the index (capacity path)", () => {
        // ring fills [X, d0..d30] = 32; recording X again pushes to 33 and
        // evicts the HEAD X — the surviving tail X must keep its index entry.
        const X = { summary: "dup-hash x" };
        recordToolWitness("s-dup", "compress", X);
        for (let i = 0; i < 31; i++) recordToolWitness("s-dup", "compress", { i });
        recordToolWitness("s-dup", "compress", X);
        assert.deepEqual([...lookupToolWitness("compress", X)], ["s-dup"], "surviving duplicate copy still matches");
    });

    it("sweeping the older copy of a duplicated hash keeps the index (TTL path)", () => {
        const t0 = 1_700_000_000_000;
        const X = { summary: "dup-hash sweep" };
        const Y = { summary: "between" };
        const TTL = 10 * 60 * 1000;
        _setToolRingClockForTest(() => t0);
        recordToolWitness("s-sweep", "compress", X);
        _setToolRingClockForTest(() => t0 + 1000);
        recordToolWitness("s-sweep", "compress", Y);
        _setToolRingClockForTest(() => t0 + 2000);
        recordToolWitness("s-sweep", "compress", X); // ring [X, Y, X]
        // head X and Y are past TTL; tail X (age TTL-500) must survive AND match
        _setToolRingClockForTest(() => t0 + TTL + 1500);
        assert.deepEqual([...lookupToolWitness("compress", X)], ["s-sweep"]);
        _setToolRingClockForTest(undefined);
    });

    it("TTL expiry: witness stops matching past 10 minutes, matches AT the boundary", () => {
        const t0 = 1_700_000_000_000;
        const args = { summary: "ttl witness" };
        const TTL = 10 * 60 * 1000;
        _setToolRingClockForTest(() => t0);
        recordToolWitness("s-ttl", "compress", args);
        assert.equal(lookupToolWitness("compress", args).size, 1, "fresh witness matches");
        _setToolRingClockForTest(() => t0 + TTL);
        assert.equal(lookupToolWitness("compress", args).size, 1, "exactly at TTL still matches (strict >)");
        _setToolRingClockForTest(() => t0 + TTL + 1);
        assert.equal(lookupToolWitness("compress", args).size, 0, "one ms past TTL is a miss");
        _setToolRingClockForTest(undefined);
    });

    it("TTL expiry frees the ring (empty ring is dropped from the map)", () => {
        const t0 = 1_700_000_000_000;
        _setToolRingClockForTest(() => t0);
        recordToolWitness("s-gone", "compress", { summary: "gone" });
        _setToolRingClockForTest(() => t0 + 10 * 60 * 1000 + 1);
        lookupToolWitness("compress", { summary: "gone" });
        assert.equal(_toolRingSizeForTest(), 0);
        _setToolRingClockForTest(undefined);
    });

    it("record-only traffic reclaims expired sessions without a witness lookup", () => {
        const ttl = 10 * 60 * 1000;
        let now = 1_700_000_000_000;
        _setToolRingClockForTest(() => now);
        for (let i = 0; i < 20; i++) {
            recordToolWitness(`finished-${i}`, "compress", { summary: `summary ${i}` });
            assert.equal(_toolRingSizeForTest(), 1, "expired sessions must not accumulate on native-id lanes");
            now += ttl + 1;
        }
    });

    it("record-time collection preserves fresh witnesses and shared hash memberships", () => {
        const ttl = 10 * 60 * 1000;
        let now = 1_700_000_000_000;
        _setToolRingClockForTest(() => now);
        const shared = { summary: "shared witness" };
        recordToolWitness("expired", "compress", shared);
        now += 1000;
        recordToolWitness("fresh", "compress", shared);
        now += ttl - 999;
        recordToolWitness("trigger", "compress", { summary: "new witness" });
        assert.equal(_toolRingSizeForTest(), 2);
        assert.deepEqual([...lookupToolWitness("compress", shared)], ["fresh"]);
        assert.deepEqual([...lookupToolWitness("compress", { summary: "new witness" })], ["trigger"]);
    });

    it("#7478: the witnessed wire id is answered newest-first, per session, by (name, args)", () => {
        const args = JSON.stringify({ content: "m00001–m00002 topic\nsummary of the two" });
        recordToolWitness("s1", "compress", args, "call_1");
        assert.equal(lookupToolWitnessCallId("s1", "compress", args), "call_1");
        assert.equal(lookupToolWitnessCallId("s2", "compress", args), undefined, "the id belongs to the session whose stream carried it");
        assert.equal(lookupToolWitnessCallId("s1", "compress", JSON.stringify({ content: "m00001–m00002 topic\na different summary" })), undefined);
        // The same call re-issued under a new id (host-prefixed name, object args): newest wins.
        const inner = JSON.parse(args) as { content: string };
        recordToolWitness("s1", "mcp__bili__compress", { content: inner.content }, "call_2");
        assert.equal(lookupToolWitnessCallId("s1", "compress", args), "call_2");
        // Same id re-settled (degenerate-turn retry) never forks the entry.
        recordToolWitness("s1", "compress", args, "call_2");
        assert.equal(_toolRingSizeForTest(), 1);
    });

    it("#7478 negative: a lane that carries no id, an expired witness, and bad input answer undefined", () => {
        const ttl = 10 * 60 * 1000;
        let now = 1_700_000_000_000;
        _setToolRingClockForTest(() => now);
        const args = JSON.stringify({ content: "m00001–m00002 topic\nsummary" });
        recordToolWitness("s1", "compress", args);
        assert.equal(lookupToolWitnessCallId("s1", "compress", args), undefined, "google-style lane: the call has no wire id");
        const later = JSON.stringify({ content: "m00003–m00004 topic\nsummary" });
        recordToolWitness("s1", "compress", later, "call_9");
        assert.equal(lookupToolWitnessCallId("s1", "compress", later), "call_9");
        now += ttl + 1;
        assert.equal(lookupToolWitnessCallId("s1", "compress", later), undefined, "expired");
        assert.equal(lookupToolWitnessCallId("s1", "compress", "{not json"), undefined);
        assert.equal(lookupToolWitnessCallId("never-seen", "compress", args), undefined);
        _setToolRingClockForTest(undefined);
    });
});
