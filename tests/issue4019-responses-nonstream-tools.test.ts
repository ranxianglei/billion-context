import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import test, { type TestContext } from "node:test";
import { defaultConfig, type CoreMessage } from "acp-kernel";
import type { ResponseInputItem } from "acp-kernel/wire";
import { MAX_LOOP_ROUNDS } from "../src/loop/index.ts";
import { _resetStoreForTest, _setStoreForTest, SessionStore } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { startServer } from "../src/server.ts";
import { _resetSessionsForTest, listSessions } from "../src/session.ts";

type RequestBody = { input: ResponseInputItem[]; tools: { name: string }[] };
type Item = { type: string; [key: string]: unknown };

const call = (name: string, id: string, args = "{}"): Item => ({
    type: "function_call", id: "fc_" + id, call_id: "call_" + id, name, arguments: args, status: "completed",
});
const message = (text: string): Item => ({
    type: "message", id: "msg_model", role: "assistant", status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
});
const response = (id: string, output: Item[], status = "completed") => ({
    id, object: "response", model: "gpt-test", status, output,
});
const localTool = { type: "function", name: "local_counter", parameters: { type: "object", properties: {} } };

async function harness(t: TestContext, respond: (round: number, res: http.ServerResponse, body: RequestBody) => unknown, visibilityMarkers = true) {
    const bodies: RequestBody[] = [];
    const upstream = http.createServer(async (req, res) => {
        assert.equal(req.url, "/v1/responses");
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as RequestBody;
        bodies.push(body);
        res.setHeader("content-type", "application/json");
        const payload = respond(bodies.length, res, body);
        if (payload !== undefined) res.end(JSON.stringify(payload));
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const origin = "http://127.0.0.1:" + (upstream.address() as { port: number }).port;
    _setStoreForTest(new SessionStore({ enabled: false }));
    setRegistryForTest({});
    const proxy = await startServer({
        port: 0, host: "127.0.0.1", upstream: origin, routes: { [origin]: { models: { "gpt-test": { context: 32_000 } } } },
        modelContextLimit: 32_000, kernelConfig: defaultConfig(32_000), compress: { injectTool: true, injectNudge: false, visibilityMarkers },
        promptCache: { routing: "auto" }, sessionHeader: "x-acp-session", log: false, debug: false, passthrough: false,
        autoUpdate: false, compat: { roles: {} }, streamErrorShape: "protocol", passthroughSource: null,
        autoRestartOnUpdate: false, updateTag: "latest", advisoryCheck: false, releaseNotesCheck: false,
        mitm: { enabled: false, domains: [] },
    });
    await once(proxy, "listening");
    t.after(async () => {
        await Promise.all([proxy, upstream].map((server) => new Promise<void>((resolve) => {
            server.close(() => resolve());
            server.closeAllConnections();
        })));
        _resetStoreForTest();
        _resetSessionsForTest();
    });
    const url = "http://127.0.0.1:" + (proxy.address() as { port: number }).port + "/v1/responses";
    return {
        bodies,
        async send(fields: Record<string, unknown> = {}, headers: Record<string, string> = {}, signal?: AbortSignal) {
            const res = await fetch(url, {
                method: "POST", headers: { "content-type": "application/json", "x-acp-session": "issue4019", ...headers }, signal,
                body: JSON.stringify({ model: "gpt-test", input: "Check the indigo ledger.", stream: false, ...fields }),
            });
            assert.equal(res.status, 200);
            return await res.json() as ReturnType<typeof response> & { error?: { message: string } };
        },
    };
}

test("#4019 search a folded record, restore it by the returned block id, and save the final reply", async (t) => {
    const summary = "The indigo ledger records the agreed inventory and the two reconciled entries for the warehouse audit.";
    const fold = call("compress", "fold", JSON.stringify({ content: "m00002–m00003 Ledger\n" + summary }));
    const reasoning = { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "opaque-signed-data" };
    const first = [reasoning, message("Checking the ledger."), call("search_context", "search", '{"query":"indigo"}'), call("acp_status", "status")];
    const h = await harness(t, (round, _res, { input }) => {
        const receipt = (id: string) => String(input.find((item) => item.type === "function_call_output" && item.call_id === id)?.output);
        switch (round) {
            case 1: return response("fold", [fold]);
            case 2: return response("folded", [message("Fold handled.")]);
            case 3: return response("search", first);
            case 4: {
                const blockId = /\bb\d+\b/.exec(receipt("call_search"))?.[0];
                return response("restore", [call("decompress", "decompress", JSON.stringify({ blockId, full: true }))]);
            }
            case 5: return response("final", [message("Recovered " + /RAW-LEDGER-\d+/.exec(receipt("call_decompress"))?.[0] + ".")]);
            default: return response("next", [message("Next turn.")]);
        }
    });
    const history = Array.from({ length: 12 }, (_, i) => ({
        role: i % 2 === 0 ? "user" : "assistant",
        content: (i === 2 ? "RAW-LEDGER-8741. " : "") + ("Historical entry " + i + ". ").repeat(150),
    }));
    const previous = { type: "function_call_output", call_id: "call_past", output: "previous client receipt" };
    const input = [...history, call("local_counter", "past"), previous, { role: "user", content: "Fold the ledger." }];
    const folded = await h.send({ input });
    assert.equal(h.bodies.length, 2);
    assert.match(String(h.bodies[1].input.at(-1)?.output), /1 block/i);

    const lookup = [...input, ...folded.output, { role: "user", content: "Recover the indigo inventory entry." }];
    const result = await h.send({ input: lookup });
    assert.equal(h.bodies.length, 5);
    assert.deepEqual(result, response("final", [message("Recovered RAW-LEDGER-8741.")]));
    const [, , initial, retry, last] = h.bodies;
    for (const name of ["search_context", "acp_status", "decompress"]) assert.ok(initial.tools.some((tool) => tool.name === name));
    assert.ok(JSON.stringify(initial.input).includes(summary));
    assert.ok(!JSON.stringify(initial.input).includes("RAW-LEDGER-8741"));
    assert.deepEqual(retry.input.slice(0, initial.input.length), initial.input);
    assert.ok(initial.input.some((item) => item.type === previous.type && item.call_id === previous.call_id && String(item.output).includes(previous.output)));
    assert.deepEqual(retry.input.slice(initial.input.length, -2), first);
    const receipts = retry.input.slice(-2);
    assert.deepEqual(receipts.map((r) => [r.type, r.call_id]), [["function_call_output", "call_search"], ["function_call_output", "call_status"]]);
    assert.match(String(receipts[0].output), /\bb1\b/);
    assert.match(String(receipts[1].output), /\bb1\b/);
    assert.deepEqual(last.input.slice(0, -2), retry.input);
    assert.deepEqual(last.input.at(-2), call("decompress", "decompress", '{"blockId":"b1","full":true}'));
    assert.equal(last.input.at(-1)?.call_id, "call_decompress");
    assert.match(String(last.input.at(-1)?.output), /RAW-LEDGER-8741/);
    const handoff = listSessions()[0].metadata.handoffResponse as { messages: CoreMessage[] } | undefined;
    assert.deepEqual(handoff?.messages.map((m) => [m.contentType, m.text]), [["text", "Recovered RAW-LEDGER-8741."]]);
    await h.send({ input: [...lookup, ...result.output, { role: "user", content: "Continue." }] });
    const next = h.bodies[5].input;
    assert.ok(JSON.stringify(next).includes("Recovered RAW-LEDGER-8741."));
    assert.ok(!next.some((item) => ["call_fold", "call_search", "call_status", "call_decompress"].includes(String(item.call_id))));
});

test("#4019 mixed round returns the client's function and custom call intact, with one proxy receipt before them", async (t) => {
    const clientCall = call("local_counter", "client", '{ "literal": "<acp:compress>" }');
    const custom = { type: "custom_tool_call", id: "ct_1", call_id: "call_custom", name: "edit", input: "line one\nline two" };
    const mixed = response("resp_mixed", [message("Before tools."), call("acp_status", "s"), clientCall, custom]);
    const final = response("client_done", [message("Client work received.")]);
    const h = await harness(t, (round) => round === 1 ? mixed : final);
    const tools = [localTool, { type: "custom", name: "edit" }];
    const result = await h.send({ tools });
    assert.equal(h.bodies.length, 1);
    assert.deepEqual(result.output.slice(-2), [clientCall, custom]);
    assert.deepEqual(result.output[0], message("Before tools."));
    assert.equal(result.output[1].type, "message");
    assert.match(JSON.stringify(result.output[1].content), /acp_status result/);
    assert.equal(result.output.length, 4);
    const input = [{ role: "user", content: "Check the indigo ledger." }, ...result.output,
        { type: "function_call_output", call_id: "call_client", output: "42" },
        { type: "custom_tool_call_output", call_id: "call_custom", output: "Edited." }];
    assert.deepEqual(await h.send({ input, tools }), final);
    assert.deepEqual(h.bodies[1].input.filter((item) => item.type.endsWith("_output")).map((item) => item.call_id), ["call_client", "call_custom"]);
    assert.ok(!h.bodies[1].input.some((item) => item.call_id === "call_s"));
});

test("#4019 custom-only client work blocks a proxy retry even with visibility markers off", async (t) => {
    const custom = { type: "custom_tool_call", call_id: "call_edit", name: "edit", input: "untouched" };
    const h = await harness(t, () => response("resp_custom", [call("acp_status", "s"), custom]), false);
    assert.deepEqual((await h.send({ tools: [{ type: "custom", name: "edit" }] })).output, [custom]);
    assert.equal(h.bodies.length, 1);
});

test("#4019 plain replies, client-owned calls and plugin-native tools pass through once", async (t) => {
    const replies = [response("plain", [message("Hello.")]), response("client", [call("local_counter", "own")]), response("plugin", [call("acp_status", "native")])];
    const h = await harness(t, (round) => replies[round - 1]);
    assert.deepEqual(await h.send(), replies[0]);
    assert.deepEqual(await h.send({ tools: [localTool] }), replies[1]);
    assert.deepEqual(await h.send({ tools: [localTool, { ...localTool, name: "acp_status" }] }, {
        "x-bili-plugin": "dsh", "x-bili-plugin-conversation": "dsh-native-4019",
    }), replies[2]);
    assert.equal(h.bodies[2].tools.some((tool) => tool.name === "search_context"), false);
    assert.equal(h.bodies.length, 3);
});

test("#4019 disabling injection leaves a same-name client function with its owner", async (t) => {
    const previous = process.env.ACP_NO_INJECT_TOOL;
    process.env.ACP_NO_INJECT_TOOL = "1";
    t.after(() => {
        if (previous === undefined) delete process.env.ACP_NO_INJECT_TOOL;
        else process.env.ACP_NO_INJECT_TOOL = previous;
    });
    const work = response("client_status", [call("acp_status", "client")]);
    const h = await harness(t, (round) => round === 1 ? work : response("unexpected", [message("Unexpected retry.")]));
    const ownStatus = { ...localTool, name: "acp_status", description: "Read the client's local state." };
    const result = await h.send({ tools: [localTool, ownStatus] });
    assert.deepEqual(h.bodies[0].tools.find((tool) => tool.name === ownStatus.name), ownStatus);
    assert.equal(h.bodies.length, 1);
    assert.deepEqual(result, work);
});

for (const visible of [false, true]) {
    test(`#4019 a proxy-only round limit fails without saving an assistant reply (markers=${visible})`, async (t) => {
        const h = await harness(t, (round) => response("resp_" + round, [
            { type: "reasoning", summary: [{ type: "summary_text", text: "Internal plan" }] }, message(" "), call("acp_status", String(round)),
        ]), visible);
        const result = await h.send();
        assert.equal(h.bodies.length, MAX_LOOP_ROUNDS);
        assert.equal(result.id, "resp_" + MAX_LOOP_ROUNDS);
        assert.equal(result.status, "failed");
        assert.match(result.error?.message ?? "", /round limit/i);
        assert.deepEqual(result.output, []);
        assert.ok(listSessions().every((s) => !s.metadata.handoffResponse));
    });
}

for (const [kind, deliverable] of [
    ["text", message("The ledger is balanced.")],
    ["refusal", { ...message(""), content: [{ type: "refusal", refusal: "I cannot provide that." }] }],
    ["client tool", call("local_counter", "own")],
] as const) {
    test(`#4019 the last permitted round delivers the model's ${kind}`, async (t) => {
        const h = await harness(t, (round) => response("resp_" + round, [
            ...(round === MAX_LOOP_ROUNDS ? [deliverable] : []), call("acp_status", String(round)),
        ]), false);
        const result = await h.send({ tools: [localTool] });
        assert.equal(h.bodies.length, MAX_LOOP_ROUNDS);
        assert.equal(result.status, "completed");
        assert.deepEqual(result.output, [deliverable]);
    });
}

test("#4019 a partial upstream response cannot execute a pending proxy call or become the saved reply", async (t) => {
    const partial = { ...response("partial", [message("Partial prose."), call("compress", "partial")], "incomplete"),
        incomplete_details: { reason: "max_output_tokens" } };
    const h = await harness(t, () => partial);
    assert.deepEqual(await h.send(), { ...partial, output: [message("Partial prose.")] });
    assert.equal(h.bodies.length, 1);
    assert.ok(listSessions().every((s) => !s.lastCompress && !s.metadata.handoffResponse));
});

test("#4019 a call_id already answered in input cannot execute another batch", async (t) => {
    const h = await harness(t, () => response("reused", [call("compress", "fresh"), call("acp_status", "old")]));
    const result = await h.send({ tools: [localTool], input: [
        { role: "user", content: "Run my counter." }, call("local_counter", "old"),
        { type: "function_call_output", call_id: "call_old", output: "41" }, { role: "user", content: "Continue." },
    ] });
    assert.equal(h.bodies.length, 1);
    assert.equal(result.status, "failed");
    assert.deepEqual(result.output, []);
    assert.ok(listSessions().every((s) => !s.lastCompress && !s.metadata.handoffResponse));
});

test("#4019 a rejected replay cannot leak a consumed function call or save it as a reply", async (t) => {
    const h = await harness(t, (round, res) => {
        if (round === 1) return response("resp_1", [call("acp_status", "s")]);
        res.statusCode = 400;
        return { error: { message: "invalid continuation" } };
    });
    const result = await h.send();
    assert.equal(h.bodies.length, 2);
    assert.equal(result.status, "failed");
    assert.deepEqual(result.output, []);
    assert.match(result.error?.message ?? "", /400|invalid continuation/);
    assert.ok(listSessions().every((s) => !s.metadata.handoffResponse));
});

test("#4019 a client disconnect aborts the outstanding replay", { timeout: 10_000 }, async (t) => {
    const replay = Promise.withResolvers<void>();
    const disconnected = Promise.withResolvers<void>();
    const h = await harness(t, (round, res) => {
        if (round === 1) return response("resp_1", [call("acp_status", "s")]);
        res.once("close", () => disconnected.resolve());
        replay.resolve();
    });
    const abort = new AbortController();
    const result = h.send({}, {}, abort.signal);
    await Promise.race([replay.promise, result.then(() => assert.fail("client received the internal call"))]);
    abort.abort();
    await assert.rejects(result, { name: "AbortError" });
    await disconnected.promise;
    assert.equal(h.bodies.length, 2);
    assert.ok(listSessions().every((s) => !s.metadata.handoffResponse));
});
