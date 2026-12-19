import assert from "node:assert";
import http from "node:http";
import { once } from "node:events";
import test from "node:test";

process.env.NODE_ENV = "test";

import { defaultConfig } from "acp-kernel";
import { startServer } from "../src/server.ts";
import type { ProxyOptions } from "../src/config.ts";
import { countAnthropicUnharvestedMessageCacheControls, pinClientMessageMarks } from "../src/loop/cache-control.ts";

// #7988: a proxy-stamped cache_control without ttl (the 5m tier) precedes a
// client-sent ttl:'1h' marker -> Anthropic 400s ("a ttl='1h' cache_control
// block must not come after a ttl='5m' cache_control block", processed in
// tools -> system -> messages order), and because bili persists its marks per
// session, EVERY following request of that session fails the same way.
//
// Two sub-defects, one symptom:
//  A. the client-managed detection only sees marks anthropicToCore HARVESTS
//     (text / tool_use / tool_result blocks + role:system messages). A mark
//     on an image / redacted_thinking / unknown block rides the outbound
//     bytes verbatim (rawAnthropicBlock) but is invisible to that detection,
//     so bili stamps its own 5m marks alongside the client's 1h mark.
//  B. pinClientMessageMarks (#6861) resurrects the client's OLD marks with
//     their OLD ttl: a client that moves 5m -> 1h mid-session leaves a
//     pinned 5m on an earlier message ahead of the current 1h — a violation
//     no single client request ever sent, sticky until the earlier message
//     folds.
//
// Fix: (A) count the unharvested-but-verbatim-re-emitted marks in the
// client-managed detection AND in WC-010's 4-breakpoint budget; (B) enforce
// the ttl ordering in wire order — every 5m mark preceding a 1h mark is
// upgraded to 1h (emitted map + pin ledger, so the one-time byte rewrite
// stays stable).

const E5 = { type: "ephemeral" } as const;
const E1H = { type: "ephemeral", ttl: "1h" } as const;
// 1x1 PNG so the egress image-rescale pass decodes it and passes it through.
const TINY_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

function session() {
    return { metadata: {} as Record<string, unknown> };
}

test("#7988 unit: countAnthropicUnharvestedMessageCacheControls truth table", () => {
    const img = (cc?: unknown) => ({ type: "image", source: { type: "base64", media_type: "image/png", data: TINY_PNG }, ...(cc !== undefined ? { cache_control: cc } : {}) });
    // Positive rows: the verbatim-re-emitted types count.
    assert.equal(countAnthropicUnharvestedMessageCacheControls([{ role: "user", content: [img(E1H)] }]), 1, "image mark counts");
    assert.equal(countAnthropicUnharvestedMessageCacheControls([{ role: "user", content: [{ type: "redacted_thinking", data: "AAAA", cache_control: E5 }] }]), 1, "redacted_thinking mark counts");
    assert.equal(countAnthropicUnharvestedMessageCacheControls([{ role: "user", content: [{ type: "document", source: { type: "base64", media_type: "application/pdf", data: "AA==" }, cache_control: E1H }] }]), 1, "unknown-type mark counts");
    assert.equal(countAnthropicUnharvestedMessageCacheControls([{ role: "user", content: [img(E1H), img(E5)] }]), 2, "multiple marks all count");
    // Negative rows: harvested types (counted elsewhere) and dropped types
    // (thinking — its mark never reaches the wire) do not count.
    assert.equal(countAnthropicUnharvestedMessageCacheControls([{ role: "user", content: [{ type: "text", text: "x", cache_control: E1H }] }]), 0, "text mark is harvested, not unharvested");
    assert.equal(countAnthropicUnharvestedMessageCacheControls([{ role: "assistant", content: [{ type: "tool_use", id: "c1", name: "t", input: {}, cache_control: E1H }] }]), 0, "tool_use mark is harvested, not unharvested");
    assert.equal(countAnthropicUnharvestedMessageCacheControls([{ role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: "ok", cache_control: E1H }] }]), 0, "tool_result mark is harvested, not unharvested");
    assert.equal(countAnthropicUnharvestedMessageCacheControls([{ role: "assistant", content: [{ type: "thinking", thinking: "hmm", cache_control: E1H }] }]), 0, "thinking mark is dropped on rebuild, cannot conflict");
    assert.equal(countAnthropicUnharvestedMessageCacheControls([{ role: "system", content: [{ type: "text", text: "s", cache_control: E1H }] }]), 0, "role:system marks are harvested via systemMessageMark");
    assert.equal(countAnthropicUnharvestedMessageCacheControls([{ role: "user", content: "plain string" }]), 0, "string content carries no marks");
    assert.equal(countAnthropicUnharvestedMessageCacheControls([{ role: "user", content: [img()] }]), 0, "unmarked image counts nothing");
    assert.equal(countAnthropicUnharvestedMessageCacheControls(undefined), 0, "non-array is zero");
    assert.equal(countAnthropicUnharvestedMessageCacheControls([null, "junk", 42]), 0, "garbage entries are skipped");
});

test("#7988 unit: a pinned 5m mark ahead of a current 1h mark is upgraded to 1h (and persisted)", () => {
    const s = session();
    // Turn 1: the client marks msg-a with the 5m tier.
    pinClientMessageMarks(new Map([["msg-a", E5]]), new Set(["msg-a"]), s, 3, ["msg-a"]);
    // Turn 2: the client moved its breakpoint to msg-b and switched to 1h;
    // msg-a is unmarked on the wire but pinned. Without the upgrade the
    // emitted set is [msg-a:5m, msg-b:1h] — a 1h after a 5m, the 400.
    const merged = pinClientMessageMarks(new Map([["msg-b", E1H]]), new Set(["msg-a", "msg-b"]), s, 3, ["msg-a", "msg-b"]);
    assert.deepEqual(merged.get("msg-a"), E1H, "pinned 5m upgraded to 1h (wire order: msg-a before msg-b)");
    assert.deepEqual(merged.get("msg-b"), E1H, "current 1h untouched");
    assert.deepEqual(s.metadata["anthropicClientCacheMarks"], [
        { id: "msg-a", control: E1H },
        { id: "msg-b", control: E1H },
    ], "upgraded control persisted in the pin ledger (stable on the next turn)");
    // Turn 3: the client moves on to msg-c (1h); the ledger already carries
    // the upgraded 1h — no further rewrite, ordering stays legal.
    const merged3 = pinClientMessageMarks(new Map([["msg-c", E1H]]), new Set(["msg-a", "msg-b", "msg-c"]), s, 3, ["msg-a", "msg-b", "msg-c"]);
    assert.deepEqual(merged3.get("msg-a"), E1H, "upgraded mark stays 1h (no re-rewrite)");
    assert.deepEqual(merged3.get("msg-b"), E1H, "turn-2 mark stays 1h");
    assert.deepEqual(merged3.get("msg-c"), E1H, "current mark emitted");
});

test("#7988 unit: 1h-then-5m (legal order) is left untouched", () => {
    const s = session();
    pinClientMessageMarks(new Map([["msg-a", E1H]]), new Set(["msg-a"]), s, 3, ["msg-a"]);
    const merged = pinClientMessageMarks(new Map([["msg-b", E5]]), new Set(["msg-a", "msg-b"]), s, 3, ["msg-a", "msg-b"]);
    assert.deepEqual(merged.get("msg-a"), E1H, "1h mark untouched (it precedes the 5m — legal)");
    assert.deepEqual(merged.get("msg-b"), E5, "5m mark untouched (1h-then-5m is the legal direction)");
});

test("#7988 unit: an all-5m set is left untouched", () => {
    const s = session();
    pinClientMessageMarks(new Map([["msg-a", E5]]), new Set(["msg-a"]), s, 3, ["msg-a"]);
    const merged = pinClientMessageMarks(new Map([["msg-b", E5]]), new Set(["msg-a", "msg-b"]), s, 3, ["msg-a", "msg-b"]);
    assert.deepEqual(merged.get("msg-a"), E5, "no 1h present, nothing to upgrade");
    assert.deepEqual(merged.get("msg-b"), E5, "current 5m untouched");
});

test("#7988 unit: without wireOrder the legacy behavior is unchanged (no upgrade)", () => {
    const s = session();
    pinClientMessageMarks(new Map([["msg-a", E5]]), new Set(["msg-a"]), s, 3);
    const merged = pinClientMessageMarks(new Map([["msg-b", E1H]]), new Set(["msg-a", "msg-b"]), s, 3);
    assert.deepEqual(merged.get("msg-a"), E5, "no wireOrder -> no ordering repair (backward compat)");
    assert.deepEqual(merged.get("msg-b"), E1H, "current mark emitted");
});

test("#7988 unit: the upgrade does not touch the harvested map the client sent", () => {
    const s = session();
    pinClientMessageMarks(new Map([["msg-a", E5]]), new Set(["msg-a"]), s, 3, ["msg-a"]);
    const current = new Map([["msg-b", E1H]]);
    pinClientMessageMarks(current, new Set(["msg-a", "msg-b"]), s, 3, ["msg-a", "msg-b"]);
    assert.equal(current.size, 1, "the caller's map is not grown");
    assert.deepEqual(current.get("msg-b"), E1H, "the caller's map is not mutated");
});

function listen(server: http.Server): Promise<void> {
    if (server.listening) return Promise.resolve();
    return once(server, "listening").then(() => undefined);
}

function close(server: http.Server): Promise<void> {
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    server.close((error) => (error ? reject(error) : resolve()));
    return promise;
}

function anthropicSse(event: string, data: unknown): string {
    return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function textScript(): string {
    return anthropicSse("message_start", { type: "message_start", message: { id: "m1", role: "assistant", usage: { input_tokens: 42 } } }) +
        anthropicSse("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }) +
        anthropicSse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } }) +
        anthropicSse("content_block_stop", { type: "content_block_stop", index: 0 }) +
        anthropicSse("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } }) +
        anthropicSse("message_stop", { type: "message_stop" });
}

interface Rig {
    proxyPort: number;
    portHint(): number;
    upstreamBodies: string[];
    closeAll(): Promise<void>;
}

async function startRig(): Promise<Rig> {
    const upstreamBodies: string[] = [];
    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            upstreamBodies.push(Buffer.concat(chunks).toString("utf8"));
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.end(textScript());
        });
    });
    upstream.listen(0, "127.0.0.1");
    await listen(upstream);
    const upstreamPort = (upstream.address() as { port: number }).port;

    const opts: ProxyOptions = {
        port: 0,
        host: "127.0.0.1",
        upstream: "http://127.0.0.1",
        routes: { [`http://127.0.0.1:${upstreamPort}`]: { models: { "l7988-model": { context: 100_000 } } } },
        modelContextLimit: 100_000,
        kernelConfig: defaultConfig(100_000),
        compress: { injectTool: true, injectNudge: true },
        promptCache: { routing: "auto" },
        compat: { roles: {} },
        streamErrorShape: "protocol",
        passthroughSource: null,
        autoRestartOnUpdate: false,
        updateTag: "latest",
        advisoryCheck: false,
        releaseNotesCheck: false,
        log: false,
        sessionHeader: "x-acp-session",
        debug: false,
        passthrough: false,
        autoUpdate: false,
        mitm: { enabled: false, domains: [] },
    };
    let server: http.Server;
    try {
        server = await startServer(opts);
    } catch (error) {
        await close(upstream);
        throw error;
    }
    await listen(server);
    const proxyPort = (server.address() as { port: number }).port;
    return {
        proxyPort,
        portHint: () => upstreamPort,
        upstreamBodies,
        closeAll: async () => {
            await close(server);
            await close(upstream);
        },
    };
}

interface Block {
    type: string;
    text?: string;
    source?: unknown;
    cache_control?: unknown;
    [k: string]: unknown;
}

interface Msg {
    role: "user" | "assistant";
    content: string | Block[];
}

async function postModel(rig: Rig, sessionId: string, messages: Msg[]): Promise<Response> {
    return fetch(`http://127.0.0.1:${rig.proxyPort}/bili/http://127.0.0.1:${rig.portHint()}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-session-affinity": sessionId },
        body: JSON.stringify({ model: "l7988-model", max_tokens: 8192, stream: true, messages }),
    });
}

async function waitFor(pred: () => boolean, what: string): Promise<void> {
    for (let i = 0; i < 200; i++) {
        if (pred()) return;
        await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(pred(), `timeout waiting for ${what}`);
}

/** Every cache_control in the outbound body in Anthropic's processing order
 *  (tools -> system -> messages), tiered: "1h" for an explicit ttl:'1h',
 *  "5m" for everything else (bare ephemeral is the 5m tier). */
function ttlSequence(body: string): string[] {
    const parsed = JSON.parse(body) as { tools?: unknown; system: unknown; messages: unknown };
    const seq: string[] = [];
    const push = (cc: unknown) => {
        if (cc && typeof cc === "object") seq.push((cc as { ttl?: unknown }).ttl === "1h" ? "1h" : "5m");
    };
    if (Array.isArray(parsed.tools)) for (const t of parsed.tools) push((t as { cache_control?: unknown }).cache_control);
    if (Array.isArray(parsed.system)) for (const b of parsed.system) push((b as { cache_control?: unknown }).cache_control);
    if (Array.isArray(parsed.messages)) {
        for (const m of parsed.messages as { content: unknown }[]) {
            if (Array.isArray(m.content)) for (const b of m.content as { cache_control?: unknown }[]) push(b.cache_control);
        }
    }
    return seq;
}

/** The #7988 invariant: no ttl='1h' block may FOLLOW a ttl='5m' block in
 *  tools -> system -> messages order (1h-then-5m is legal). */
function assertLegalTtlOrder(body: string): void {
    const seq = ttlSequence(body);
    let seen5m = false;
    for (const tier of seq) {
        if (tier === "5m") seen5m = true;
        else if (tier === "1h" && seen5m) assert.fail(`illegal ttl order (1h after 5m): ${seq.join(", ")}`);
    }
}

test("#7988 e2e: a client 1h mark on an image block suppresses bili's 5m stamps (sub-defect A)", async () => {
    const rig = await startRig();
    try {
        const sid = `sess-7988a-${process.pid}`;
        const img = (text: string, cc?: unknown): Msg => ({ role: "user", content: [{ type: "text", text }, { type: "image", source: { type: "base64", media_type: "image/png", data: TINY_PNG }, ...(cc !== undefined ? { cache_control: cc } : {}) }] });
        // Turn 1: the client's 1h breakpoint sits on an IMAGE block —
        // invisible to the harvested-map detection before the fix.
        const h1: Msg[] = [img("u1", E1H), { role: "assistant", content: "a1" }, img("u2")];
        await postModel(rig, sid, h1);
        await waitFor(() => rig.upstreamBodies.length >= 1, "turn 1 forward");
        const b1 = rig.upstreamBodies[0];
        assertLegalTtlOrder(b1);
        const p1 = JSON.parse(b1) as { system: unknown; messages: { content: unknown }[] };
        assert.deepEqual(ttlSequence(b1), ["1h"], "only the client's own 1h mark is emitted — no bili 5m system/message stamps");
        assert.ok(!Array.isArray(p1.system) || p1.system.every((b) => !(b as { cache_control?: unknown }).cache_control), "system carries no bili stamp");
        // Turn 2: the client resends its 1h mark and adds u3 — the sticky
        // case. Before the fix, bili's persisted 5m marks from turn 1 now
        // precede the client's 1h mark on every request.
        const h2: Msg[] = [img("u1", E1H), { role: "assistant", content: "a1" }, img("u2"), { role: "assistant", content: "a2" }, img("u3")];
        await postModel(rig, sid, h2);
        await waitFor(() => rig.upstreamBodies.length >= 2, "turn 2 forward");
        const b2 = rig.upstreamBodies[1];
        assertLegalTtlOrder(b2);
        assert.deepEqual(ttlSequence(b2), ["1h"], "turn 2: still only the client's 1h mark (no sticky 5m accumulation)");
    } finally {
        await rig.closeAll();
    }
});

test("#7988 e2e: a client 5m->1h mid-session switch upgrades the pinned 5m mark (sub-defect B)", async () => {
    const rig = await startRig();
    try {
        const sid = `sess-7988b-${process.pid}`;
        // Turn 1: the client marks its last message with the 5m tier.
        const h1: Msg[] = [
            { role: "user", content: [{ type: "text", text: "u1", cache_control: E5 }] },
            { role: "assistant", content: "a1" },
        ];
        await postModel(rig, sid, h1);
        await waitFor(() => rig.upstreamBodies.length >= 1, "turn 1 forward");
        assert.deepEqual(ttlSequence(rig.upstreamBodies[0]), ["5m"], "turn 1: the client's 5m mark");

        // Turn 2: the client moved its breakpoint to u2 and switched to 1h.
        // Without the upgrade, the pinned 5m on u1 precedes the 1h on u2.
        const h2: Msg[] = [
            { role: "user", content: "u1" },
            { role: "assistant", content: "a1" },
            { role: "user", content: [{ type: "text", text: "u2", cache_control: E1H }] },
        ];
        await postModel(rig, sid, h2);
        await waitFor(() => rig.upstreamBodies.length >= 2, "turn 2 forward");
        const b2 = rig.upstreamBodies[1];
        assertLegalTtlOrder(b2);
        assert.deepEqual(ttlSequence(b2), ["1h", "1h"], "turn 2: pinned u1 upgraded to 1h, current u2 stays 1h");

        // Turn 3: the client moves on to u3 (1h); u1/u2 keep their marks
        // byte-stably (the upgrade persisted — no re-rewrite).
        const h3: Msg[] = [
            { role: "user", content: "u1" },
            { role: "assistant", content: "a1" },
            { role: "user", content: "u2" },
            { role: "assistant", content: "a2" },
            { role: "user", content: [{ type: "text", text: "u3", cache_control: E1H }] },
        ];
        await postModel(rig, sid, h3);
        await waitFor(() => rig.upstreamBodies.length >= 3, "turn 3 forward");
        const b3 = rig.upstreamBodies[2];
        assertLegalTtlOrder(b3);
        assert.deepEqual(ttlSequence(b3), ["1h", "1h", "1h"], "turn 3: u1/u2 pinned at 1h, u3 current 1h");
        const m2 = (JSON.parse(b2) as { messages: { content: Block[] }[] }).messages;
        const m3 = (JSON.parse(b3) as { messages: { content: Block[] }[] }).messages;
        assert.equal(JSON.stringify(m2[0]), JSON.stringify(m3[0]), "u1 byte-stable across turns 2->3 (prefix-cache contract)");
    } finally {
        await rig.closeAll();
    }
});

test("#7988 e2e: unharvested marks spend WC-010's 4-breakpoint budget (pinned marks evict before a 5th breakpoint)", async () => {
    const rig = await startRig();
    try {
        const sid = `sess-7988c-${process.pid}`;
        const img = (cc?: unknown): Block => ({ type: "image", source: { type: "base64", media_type: "image/png", data: TINY_PNG }, ...(cc !== undefined ? { cache_control: cc } : {}) });
        // Three 1h marks on image blocks (unharvested, verbatim) + one
        // harvested mark on the last text message: exactly 4 breakpoints.
        const h1: Msg[] = [
            { role: "user", content: [img(E1H), img(E1H), img(E1H), { type: "text", text: "u1", cache_control: E1H }] },
            { role: "assistant", content: "a1" },
        ];
        await postModel(rig, sid, h1);
        await waitFor(() => rig.upstreamBodies.length >= 1, "turn 1 forward");
        assert.deepEqual(ttlSequence(rig.upstreamBodies[0]), ["1h", "1h", "1h", "1h"], "turn 1: 3 image marks + 1 text mark = the 4-breakpoint budget");

        // Turn 2: the client moves its text breakpoint to u2. Without the
        // budget subtraction, the pinned u1 mark would be a 5th breakpoint.
        const h2: Msg[] = [
            { role: "user", content: [img(E1H), img(E1H), img(E1H), { type: "text", text: "u1" }] },
            { role: "assistant", content: "a1" },
            { role: "user", content: [{ type: "text", text: "u2", cache_control: E1H }] },
        ];
        await postModel(rig, sid, h2);
        await waitFor(() => rig.upstreamBodies.length >= 2, "turn 2 forward");
        const seq = ttlSequence(rig.upstreamBodies[1]);
        assert.deepEqual(seq, ["1h", "1h", "1h", "1h"], "turn 2: still exactly 4 — the pinned u1 text mark was evicted, not a 5th breakpoint");
        assertLegalTtlOrder(rig.upstreamBodies[1]);
    } finally {
        await rig.closeAll();
    }
});
