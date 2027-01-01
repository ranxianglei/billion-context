// #4570 egress wiring pin: hoistAnthropicMidSystems must run at the steady
// Anthropic egress BEFORE dedupeAdjacentOutputConfig and healAnthropicSystemPositions
// on the array actually sent upstream. A content-bearing mid-conversation system
// carries Pi's tool_addition/tool_removal deltas; healing an illegal position by
// demoting it to a user message strips those deltas (WC-022) and silently changes
// the provider-visible tool set. Hoisting it forward keeps the role and blocks.
//
// #5688 interaction: hoisting content systems can move two directive-only systems
// next to each other, so the dedupe must run AFTER the hoist. Its "changed" test
// compares against the hoisted array (not rebuiltMessages), so a hoist that
// allocates a fresh array without any collapse does not emit a false #5688 warning.
import assert from "node:assert";
import http from "node:http";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import test from "node:test";

process.env.NODE_ENV = "test";

import { defaultConfig } from "acp-kernel";
import { startServer } from "../src/server.ts";
import { setLogCapture } from "../src/logger.ts";
import type { ProxyOptions } from "../src/config.ts";

type WireMsg = { role: string; content?: unknown; output_config?: unknown };

const TOOL_ADDITION = {
    type: "tool_addition",
    tool: { type: "tool_definition", definition: { name: "t", input_schema: { type: "object" } } },
};

const directive = (effort: string): WireMsg => ({ role: "system", content: [], output_config: { effort } });

/** The mid-conversation system pi emits when the tool set changes. */
const toolUpdateSystem = (): WireMsg => ({
    role: "system",
    content: [{ type: "text", text: "tools updated" }, TOOL_ADDITION],
});

const isDirective = (m: WireMsg | undefined): boolean =>
    !!m && m.role === "system" && m.output_config != null && (!Array.isArray(m.content) || m.content.length === 0);

const isContentSystem = (m: WireMsg | undefined): boolean => !!m && m.role === "system" && !isDirective(m);

/** The two Anthropic-side rules the mock upstream enforces on the forwarded body. */
function violation(messages: WireMsg[]): string | null {
    for (let i = 0; i + 1 < messages.length; i++) {
        if (isDirective(messages[i]) && isDirective(messages[i + 1])) {
            return "Two adjacent output_config directives are not allowed";
        }
    }
    for (let i = 0; i < messages.length; i++) {
        const m = messages[i]!;
        if (!isContentSystem(m)) continue;
        let p = i - 1;
        while (p >= 0 && messages[p]!.role === "system") p--;
        let k = i + 1;
        while (k < messages.length && messages[k]!.role === "system") k++;
        const next = messages[k];
        if (next && next.role !== "assistant") {
            return `messages.${i}: role 'system' must precede an 'assistant' message or end the array`;
        }
        const prev = messages[p];
        if (prev && prev.role !== "user") {
            return `messages.${i}: role 'system' must follow a 'user' message or an 'assistant' message ending in a server tool result`;
        }
    }
    return null;
}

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
    firstBody: Promise<void>;
    closeAll(): Promise<void>;
}

async function startRig(): Promise<Rig> {
    const upstreamBodies: string[] = [];
    const bodyArrived = Promise.withResolvers<void>();
    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            const raw = Buffer.concat(chunks).toString("utf8");
            upstreamBodies.push(raw);
            bodyArrived.resolve();
            const parsed = JSON.parse(raw) as { messages?: WireMsg[] };
            const bad = parsed.messages ? violation(parsed.messages) : null;
            if (bad) {
                res.writeHead(400, { "content-type": "application/json" });
                res.end(JSON.stringify({
                    type: "error",
                    error: { type: "invalid_request_error", message: bad },
                }));
                return;
            }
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
        routes: { [`http://127.0.0.1:${upstreamPort}`]: { models: { "l4570-model": { context: 100_000 } } } },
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
        log: true,
        sessionHeader: "x-acp-session",
        debug: false,
        passthrough: false,
        autoUpdate: false,
        mitm: { enabled: false, domains: [] },
    };
    const server = await startServer(opts);
    await listen(server);
    const proxyPort = (server.address() as { port: number }).port;

    return {
        proxyPort,
        portHint: () => upstreamPort,
        upstreamBodies,
        firstBody: bodyArrived.promise,
        closeAll: async () => {
            await close(server);
            await close(upstream);
        },
    };
}

async function postModel(rig: Rig, sessionId: string, messages: WireMsg[]): Promise<Response> {
    const port = rig.portHint();
    return fetch(`http://127.0.0.1:${rig.proxyPort}/bili/http://127.0.0.1:${port}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-session-affinity": sessionId },
        body: JSON.stringify({ model: "l4570-model", max_tokens: 8192, stream: true, messages }),
    });
}

function messagesOf(rig: Rig): WireMsg[] {
    return (JSON.parse(rig.upstreamBodies[0]!) as { messages: WireMsg[] }).messages;
}

test("#4570: a content-bearing mid-system is hoisted at egress with its tool deltas, and a non-collapsing hoist logs no #5688 warning", async () => {
    const rig = await startRig();
    const logs: string[] = [];
    setLogCapture((_level, msg) => { logs.push(msg); });
    try {
        // [user, contentSystem, directive, assistant] is position-legal on
        // arrival (the system run precedes the assistant). Hoisting moves the
        // content system forward past the directive to just before the
        // assistant, so its role and tool_addition survive the heal.
        const history: WireMsg[] = [
            { role: "user", content: "q1" },
            toolUpdateSystem(),
            directive("high"),
            { role: "assistant", content: [{ type: "text", text: "a1" }] },
        ];
        const res = await postModel(rig, `4570-a-${randomUUID()}`, history);
        await rig.firstBody;
        assert.equal(res.status, 200, `client saw ${res.status}`);

        const out = messagesOf(rig);
        assert.deepEqual(
            out.map((m) => m.role),
            ["user", "system", "system", "assistant"],
            "content system hoisted past the directive, ahead of the assistant",
        );
        assert.deepEqual(out[1], directive("high"), "directive sits first in the hoisted run");
        assert.ok(isContentSystem(out[2]), "content system kept the system role (not demoted to user)");
        const content = JSON.stringify(out[2]);
        assert.ok(content.includes("tools updated"), "system text kept");
        assert.ok(content.includes("tool_addition"), "WC-022: tool delta kept on the system role");
        assert.ok(
            !logs.some((l) => l.includes("adjacent-output-config")),
            "hoist allocated a new array but collapsed nothing: no false #5688 warning",
        );
    } finally {
        setLogCapture(null);
        await rig.closeAll();
    }
});

test("#4570 + #5688: a hoist that leaves two directives adjacent is collapsed after the hoist", async () => {
    const rig = await startRig();
    const logs: string[] = [];
    setLogCapture((_level, msg) => { logs.push(msg); });
    try {
        // The content system sits between two directives. Hoisting it forward
        // leaves [directive(max), directive(low)] adjacent, so the dedupe after
        // the hoist must collapse them (later effort wins) before egress.
        const history: WireMsg[] = [
            { role: "user", content: "q1" },
            directive("max"),
            toolUpdateSystem(),
            directive("low"),
            { role: "assistant", content: [{ type: "text", text: "a1" }] },
        ];
        const res = await postModel(rig, `4570-b-${randomUUID()}`, history);
        await rig.firstBody;
        assert.equal(res.status, 200, `client saw ${res.status} — the upstream validator rejected the forwarded shape`);

        const out = messagesOf(rig);
        assert.deepEqual(
            out.map((m) => m.role),
            ["user", "system", "system", "assistant"],
            "hoisted shape: user, surviving directive, content system, assistant",
        );
        assert.deepEqual(out[1], directive("low"), "the latter directive survives the collapse");
        assert.ok(isContentSystem(out[2]), "content system kept the system role");
        assert.ok(JSON.stringify(out[2]).includes("tool_addition"), "tool delta preserved");
        assert.equal(out.filter(isDirective).length, 1, "two directives became one after the hoist");
        assert.ok(
            logs.some((l) => l.includes("adjacent-output-config")),
            "a real collapse still emits the #5688 warning",
        );
    } finally {
        setLogCapture(null);
        await rig.closeAll();
    }
});
