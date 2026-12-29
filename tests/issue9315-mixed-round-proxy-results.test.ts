// A round that mixes client tools with bili proxy tools ends without an
// internal re-request, so the proxy tool's call and result must be booked with
// the reply. Otherwise the next upstream request, rebuilt from the egress
// ledger, carries neither and the model never learns what its call returned.

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createCore, type Config, type CoreMessage } from "acp-kernel";
import { coreToOpenai } from "acp-kernel/wire";
import { createOpenaiAdapter, createResponsesAdapter, runCompressLoop } from "../src/loop/index.ts";
import { buildCompressSystemPrompt } from "../src/compress-tool.ts";
import { createHandoffReply } from "../src/server/handoff-response.ts";
import { registerEgressPending, type EgressPendingTurn } from "../src/server/egress-pending.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { createSession } from "../src/session.ts";
import { recordEgressTurn } from "../src/storage/egress-record.ts";
import { rebuildCoreFromLog } from "../src/storage/egress-serve.ts";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-mixed-round-"));
process.env.BILI_CONFIG_FILE = path.join(dir, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_TEST_FORCE_FULL_DDL = "1";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
process.env.BILI_PERSIST_ZSTD = "0";

type Call = { id: string; name: string; args: string };
type Wire = "responses" | "openai";

const read: Call = { id: "call_read", name: "read", args: '{"path":"a.ts"}' };
const write: Call = { id: "call_write", name: "write", args: '{"path":"b.ts"}' };
const status: Call = { id: "call_status", name: "acp_status", args: "{}" };
const images: Call = { id: "call_images", name: "decompress", args: '{"blockId":"","imageRef":"list"}' };
const badFold: Call = { id: "call_bad_fold", name: "compress", args: '{"content":"m00998–m00999 gone\\nnothing here"}' };

function responsesRound(calls: Call[]): string {
    const sse = (type: string, data: Record<string, unknown>) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
    const items = calls.map((call) => ({ type: "function_call", id: `fc_${call.id}`, call_id: call.id, name: call.name, arguments: call.args, status: "completed" }));
    return [
        sse("response.created", { response: { id: "resp_1", status: "in_progress", output: [] } }),
        ...items.flatMap((item, index) => [
            sse("response.output_item.added", { output_index: index, item: { ...item, arguments: "" } }),
            sse("response.function_call_arguments.delta", { output_index: index, item_id: item.id, delta: item.arguments }),
            sse("response.function_call_arguments.done", { output_index: index, item_id: item.id, arguments: item.arguments }),
            sse("response.output_item.done", { output_index: index, item }),
        ]),
        sse("response.completed", { response: { id: "resp_1", status: "completed", output: items, usage: { input_tokens: 10, output_tokens: 5 } } }),
    ].join("");
}

function openaiRound(calls: Call[]): string {
    const chunk = (delta: Record<string, unknown>, finish: string | null) =>
        `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: "gpt", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
    return [
        chunk({ role: "assistant" }, null),
        ...calls.map((call, index) => chunk({ tool_calls: [{ index, id: call.id, type: "function", function: { name: call.name, arguments: call.args } }] }, null)),
        chunk({}, "tool_calls"),
        "data: [DONE]\n\n",
    ].join("");
}

async function bookRound(label: string, wire: Wire, calls: Call[]) {
    const store = new SessionStore({ dir: path.join(dir, label), enabled: true, debounceMs: 15 });
    _setStoreForTest(store);
    const originalFetch = globalThis.fetch;
    let reRequests = 0;
    globalThis.fetch = async () => {
        reRequests++;
        return new Response(wire === "responses"
            ? responsesRound([])
            : 'data: {"id":"c2","choices":[{"index":0,"delta":{"content":"done"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
    };
    try {
        const ledger = store.egressOpLogStore()!;
        const session = createSession(`sess-${label}`, { protocol: wire });
        session.stats.requests = 1;
        let handle: EgressPendingTurn | undefined;
        recordEgressTurn({
            store: ledger,
            sessionId: session.id,
            prev: undefined,
            conversation: [{ id: "m1", role: "user", contentType: "text", text: "look at a.ts" }],
            systemText: "SYS",
            nowMs: 1000,
            deferTo: (batch) => { handle = registerEgressPending(session.id, batch, `tail-${label}`); },
        });
        const reply = createHandoffReply(session, () => true, wire, handle);
        const body: Record<string, unknown> = wire === "responses" ? { model: "gpt", input: [], stream: true } : { model: "gpt", messages: [], stream: true };
        for await (const _chunk of runCompressLoop(
            new Response(wire === "responses" ? responsesRound(calls) : openaiRound(calls)).body!,
            { core: createCore(), config: { modelContextLimit: 200000 } as Config, messages: [], session, reply, log: () => {} },
            body,
            { url: "http://mock", headers: {} },
            wire === "responses" ? createResponsesAdapter() : createOpenaiAdapter(body),
            buildCompressSystemPrompt(),
        )) {}
        const view = ledger.egressStateView(session.id);
        const rebuilt = rebuildCoreFromLog(view) as CoreMessage[] | null;
        assert.ok(rebuilt, "the ledger rebuilds");
        const lastRes = view.filter((row) => row.direction === "res").at(-1);
        return { rebuilt, reRequests, anchor: reply.anchorTag(), lastRid: lastRes?.rid };
    } finally {
        globalThis.fetch = originalFetch;
        store.closeQuietly();
    }
}

const ids = (messages: CoreMessage[], contentType: string) => messages.filter((m) => m.contentType === contentType).map((m) => m.toolCallId);

for (const wire of ["responses", "openai"] as const) {
    for (const [order, calls] of [["client tool first", [read, images, status, write]], ["proxy tool first", [status, read, write, images]]] as const) {
        test(`${wire}: a mixed round books every proxy call with its result (${order})`, async () => {
            const round = await bookRound(`${wire}-${order.replaceAll(" ", "-")}`, wire, [...calls]);
            assert.equal(round.reRequests, 0, "the client tool still ends the round");
            assert.deepEqual(ids(round.rebuilt, "tool-call").sort(), calls.map((call) => call.id).sort(), "every call is booked once");
            assert.deepEqual(ids(round.rebuilt, "tool-result").sort(), ["call_images", "call_status"], "every proxy call has one result");
            const text = (id: string) => round.rebuilt.find((m) => m.contentType === "tool-result" && m.toolCallId === id)?.text ?? "";
            assert.match(text("call_images"), /restorable images/i);
            assert.match(text("call_status"), /ACTIVE SURFACE/);
            assert.ok(round.anchor?.includes(`rid="${round.lastRid}"`), "the anchor names the last booked row");
        });
    }
}

test("openai: the rebuilt history keeps all calls in one assistant message ahead of the results", async () => {
    const round = await bookRound("openai-shape", "openai", [read, images, status]);
    const history = coreToOpenai([
        ...round.rebuilt,
        { id: "r1", role: "tool", contentType: "tool-result", toolName: "read", toolCallId: "call_read", text: "file body" },
    ] as CoreMessage[]);
    const assistants = history.filter((m) => m.role === "assistant");
    assert.equal(assistants.length, 1);
    assert.deepEqual(assistants[0].tool_calls?.map((call) => call.id).sort(), ["call_images", "call_read", "call_status"]);
    assert.deepEqual(history.slice(history.indexOf(assistants[0]) + 1).map((m) => m.role), ["tool", "tool", "tool"]);
});

test("responses: a failed compress in a mixed round is booked with its failure", async () => {
    const round = await bookRound("failed-compress", "responses", [read, badFold]);
    const result = round.rebuilt.find((m) => m.contentType === "tool-result" && m.toolCallId === "call_bad_fold");
    assert.match(result?.text ?? "", /FAILED/);
});

test("responses: a proxy-only round is answered by the re-request and books no pair", async () => {
    const round = await bookRound("proxy-only", "responses", [status]);
    assert.ok(round.reRequests > 0, "the round is re-requested");
    assert.deepEqual(ids(round.rebuilt, "tool-call"), []);
    assert.deepEqual(ids(round.rebuilt, "tool-result"), []);
});
