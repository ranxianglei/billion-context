import assert from "node:assert";
import http from "node:http";
import { once } from "node:events";
import test from "node:test";

process.env.NODE_ENV = "test";

import { defaultConfig } from "acp-kernel";
import { startServer } from "../src/server.ts";
import type { ProxyOptions } from "../src/config.ts";
import { pinClientMessageMarks } from "../src/loop/cache-control.ts";

// #7992: the #7989 ttl-ordering repair only saw HARVESTED marks (the map).
// A mark on an image / redacted_thinking / unknown block rides the
// rawAnthropicBlock sidecar verbatim and is absent from the map, so a
// harvested 5m mark pinned (or current) AHEAD of an unharvested 1h mark was
// never upgraded — outbound [5m, 1h] — the same 400 class #7988 targets
// ("a ttl='1h' cache_control block must not come after a ttl='5m'
// cache_control block").
//
// Fix: pinClientMessageMarks takes verbatimMarks (core id -> the raw
// block's own cache_control, set for EVERY raw-block id, value possibly
// undefined). The last-1h scan reads the EFFECTIVE wire mark per position
// (verbatim shadows map), and the upgrade skips raw-block ids (their map
// entry never rides the wire — coreToAnthropic re-emits the raw block).
// The undefined value also shadows a pinned map entry that would otherwise
// read as a phantom 1h and trigger a spurious upgrade.

const E5 = { type: "ephemeral" } as const;
const E1H = { type: "ephemeral", ttl: "1h" } as const;
// 1x1 PNG so the egress image-rescale pass decodes it and passes it through.
const TINY_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

function session() {
    return { metadata: {} as Record<string, unknown> };
}

test("#7992 unit: a pinned 5m mark ahead of a CURRENT unharvested 1h (image) mark is upgraded (the gap)", () => {
    const s = session();
    // Turn 1: the client marks msg-a with the 5m tier (harvested).
    pinClientMessageMarks(new Map([["msg-a", E5]]), new Set(["msg-a"]), s, 3, ["msg-a"]);
    // Turn 2: the client's only mark is on an IMAGE block (unharvested —
    // absent from the clientControls map, present in verbatimMarks). msg-a
    // is unmarked on the wire but pinned. Without the fix the emitted set
    // is [msg-a:5m, msg-b:1h(verbatim)] — a 1h after a 5m, the 400.
    const merged = pinClientMessageMarks(new Map(), new Set(["msg-a", "msg-b"]), s, 3, ["msg-a", "msg-b"], new Map([["msg-b", E1H]]));
    assert.deepEqual(merged.get("msg-a"), E1H, "pinned 5m upgraded to 1h (wire order: msg-a before the unharvested 1h)");
    assert.equal(merged.get("msg-b"), undefined, "the unharvested mark is not in the map (it rides the raw block)");
    assert.deepEqual(s.metadata["anthropicClientCacheMarks"], [
        { id: "msg-a", control: E1H },
    ], "upgraded control persisted in the pin ledger (stable on the next turn)");
    // Turn 3: the client moves on to msg-c (1h, harvested); the ledger
    // already carries the upgraded 1h — no further rewrite.
    const merged3 = pinClientMessageMarks(new Map([["msg-c", E1H]]), new Set(["msg-a", "msg-b", "msg-c"]), s, 3, ["msg-a", "msg-b", "msg-c"], new Map([["msg-b", E1H]]));
    assert.deepEqual(merged3.get("msg-a"), E1H, "upgraded mark stays 1h (no re-rewrite)");
    assert.deepEqual(merged3.get("msg-c"), E1H, "current mark emitted");
});

test("#7992 unit: a CURRENT (not pinned) harvested 5m ahead of a current unharvested 1h is upgraded (minimal repro)", () => {
    const s = session();
    const merged = pinClientMessageMarks(new Map([["msg-a", E5]]), new Set(["msg-a", "msg-b"]), s, 3, ["msg-a", "msg-b"], new Map([["msg-b", E1H]]));
    assert.deepEqual(merged.get("msg-a"), E1H, "current 5m upgraded: a 1h (unharvested) follows it on the wire");
});

test("#7992 unit: an unharvested 1h BEFORE a 5m (legal direction) is left untouched", () => {
    const s = session();
    const merged = pinClientMessageMarks(new Map([["msg-b", E5]]), new Set(["msg-a", "msg-b"]), s, 3, ["msg-a", "msg-b"], new Map([["msg-a", E1H]]));
    assert.deepEqual(merged.get("msg-b"), E5, "5m after a 1h is the legal direction — no upgrade");
});

test("#7992 unit: an unmarked raw block (undefined verbatim) does not trigger an upgrade", () => {
    const s = session();
    const merged = pinClientMessageMarks(new Map([["msg-a", E5]]), new Set(["msg-a", "msg-b"]), s, 3, ["msg-a", "msg-b"], new Map([["msg-b", undefined]]));
    assert.deepEqual(merged.get("msg-a"), E5, "no 1h on the wire (the raw block is unmarked) — nothing to upgrade");
});

test("#7992 unit: a pinned 1h on a raw-block id is shadowed by the unmarked raw block (no phantom upgrade)", () => {
    const s = session();
    // Turn 1: the client marks a tool_result-with-image (msg-a) with 1h —
    // harvested into the map AND on the raw block (same value).
    pinClientMessageMarks(new Map([["msg-a", E1H]]), new Set(["msg-a"]), s, 3, ["msg-a"], new Map([["msg-a", E1H]]));
    // Turn 2: the client resends the same tool_result WITHOUT a mark (the
    // raw block exists, unmarked) plus a new 5m text msg-b AHEAD of it.
    // Without the shadow, the scan would read the pinned map entry as a
    // phantom 1h and spuriously upgrade msg-b.
    const merged = pinClientMessageMarks(new Map([["msg-b", E5]]), new Set(["msg-a", "msg-b"]), s, 3, ["msg-b", "msg-a"], new Map([["msg-a", undefined]]));
    assert.deepEqual(merged.get("msg-b"), E5, "no upgrade: the raw block (unmarked) shadows the pinned 1h map entry");
    assert.deepEqual(merged.get("msg-a"), E1H, "the resurrected map entry stays in the map (inert — the raw block rides the wire)");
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
        routes: { [`http://127.0.0.1:${upstreamPort}`]: { models: { "l7992-model": { context: 100_000 } } } },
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
        body: JSON.stringify({ model: "l7992-model", max_tokens: 8192, stream: true, messages }),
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

/** The #7988/#7992 invariant: no ttl='1h' block may FOLLOW a ttl='5m' block
 *  in tools -> system -> messages order (1h-then-5m is legal). */
function assertLegalTtlOrder(body: string): void {
    const seq = ttlSequence(body);
    let seen5m = false;
    for (const tier of seq) {
        if (tier === "5m") seen5m = true;
        else if (tier === "1h" && seen5m) assert.fail(`illegal ttl order (1h after 5m): ${seq.join(", ")}`);
    }
}

const img = (cc?: unknown): Block => ({ type: "image", source: { type: "base64", media_type: "image/png", data: TINY_PNG }, ...(cc !== undefined ? { cache_control: cc } : {}) });

test("#7992 e2e: a single request [text(5m), image(1h)] is emitted legal (the issue's minimal repro)", async () => {
    const rig = await startRig();
    try {
        const sid = `sess-7992a-${process.pid}`;
        const h1: Msg[] = [
            { role: "user", content: [{ type: "text", text: "u1", cache_control: E5 }, img(E1H)] },
        ];
        await postModel(rig, sid, h1);
        await waitFor(() => rig.upstreamBodies.length >= 1, "turn 1 forward");
        const b1 = rig.upstreamBodies[0];
        assertLegalTtlOrder(b1);
        assert.deepEqual(ttlSequence(b1), ["1h", "1h"], "the 5m text mark is upgraded ahead of the unharvested image 1h");
    } finally {
        await rig.closeAll();
    }
});

test("#7992 e2e: a pinned 5m mark is upgraded when a later turn adds an unharvested 1h image (sticky)", async () => {
    const rig = await startRig();
    try {
        const sid = `sess-7992b-${process.pid}`;
        // Turn 1: the client marks its last message with the 5m tier.
        const h1: Msg[] = [
            { role: "user", content: [{ type: "text", text: "u1", cache_control: E5 }] },
            { role: "assistant", content: "a1" },
        ];
        await postModel(rig, sid, h1);
        await waitFor(() => rig.upstreamBodies.length >= 1, "turn 1 forward");
        assert.deepEqual(ttlSequence(rig.upstreamBodies[0]), ["5m"], "turn 1: the client's 5m mark");

        // Turn 2: the client adds an image with a 1h mark AFTER u1. The
        // pinned 5m on u1 now precedes an unharvested 1h — the gap.
        const h2: Msg[] = [
            { role: "user", content: "u1" },
            { role: "assistant", content: "a1" },
            { role: "user", content: [img(E1H)] },
        ];
        await postModel(rig, sid, h2);
        await waitFor(() => rig.upstreamBodies.length >= 2, "turn 2 forward");
        const b2 = rig.upstreamBodies[1];
        assertLegalTtlOrder(b2);
        assert.deepEqual(ttlSequence(b2), ["1h", "1h"], "turn 2: pinned u1 upgraded to 1h ahead of the image 1h");

        // Turn 3: the client moves on to u2 (1h); u1 keeps its upgraded
        // mark byte-stably (the upgrade persisted — no re-rewrite).
        const h3: Msg[] = [
            { role: "user", content: "u1" },
            { role: "assistant", content: "a1" },
            { role: "user", content: [img(E1H)] },
            { role: "assistant", content: "a2" },
            { role: "user", content: [{ type: "text", text: "u2", cache_control: E1H }] },
        ];
        await postModel(rig, sid, h3);
        await waitFor(() => rig.upstreamBodies.length >= 3, "turn 3 forward");
        const b3 = rig.upstreamBodies[2];
        assertLegalTtlOrder(b3);
        assert.deepEqual(ttlSequence(b3), ["1h", "1h", "1h"], "turn 3: u1 pinned at 1h, image 1h, u2 current 1h");
        const m2 = (JSON.parse(b2) as { messages: { content: Block[] }[] }).messages;
        const m3 = (JSON.parse(b3) as { messages: { content: Block[] }[] }).messages;
        assert.equal(JSON.stringify(m2[0]), JSON.stringify(m3[0]), "u1 byte-stable across turns 2->3 (prefix-cache contract)");
    } finally {
        await rig.closeAll();
    }
});

test("#7992 e2e: an unharvested 1h BEFORE a 5m is legal (no upgrade), and a later 1h upgrades the mid-history 5m", async () => {
    const rig = await startRig();
    try {
        const sid = `sess-7992c-${process.pid}`;
        // Turn 1: image(1h) ... text(5m) — 1h-then-5m is the legal
        // direction: the 5m must NOT be touched.
        const h1: Msg[] = [
            { role: "user", content: [img(E1H)] },
            { role: "assistant", content: "a1" },
            { role: "user", content: [{ type: "text", text: "u1", cache_control: E5 }] },
        ];
        await postModel(rig, sid, h1);
        await waitFor(() => rig.upstreamBodies.length >= 1, "turn 1 forward");
        const b1 = rig.upstreamBodies[0];
        assertLegalTtlOrder(b1);
        assert.deepEqual(ttlSequence(b1), ["1h", "5m"], "turn 1: legal order preserved — the 5m after the 1h is untouched");

        // Turn 2: the client appends another 1h image AFTER u1. The pinned
        // 5m on u1 now sits between two 1h marks — it must be upgraded.
        const h2: Msg[] = [
            { role: "user", content: [img(E1H)] },
            { role: "assistant", content: "a1" },
            { role: "user", content: "u1" },
            { role: "assistant", content: "a2" },
            { role: "user", content: [img(E1H)] },
        ];
        await postModel(rig, sid, h2);
        await waitFor(() => rig.upstreamBodies.length >= 2, "turn 2 forward");
        const b2 = rig.upstreamBodies[1];
        assertLegalTtlOrder(b2);
        assert.deepEqual(ttlSequence(b2), ["1h", "1h", "1h"], "turn 2: the mid-history pinned 5m is upgraded ahead of the new image 1h");
    } finally {
        await rig.closeAll();
    }
});
