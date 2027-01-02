import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { createCore, defaultPrompts, type CoreMessage } from "acp-kernel";
import { loadOptions } from "../src/config.ts";
import { withFetchTransport } from "../src/fetch-transport.ts";
import { preflightCompress, type PreflightDeps } from "../src/preflight.ts";
import { createSession } from "../src/session.ts";

process.env.BILI_REPLAY_RETRY_BASE_MS = "0";
const baseline = loadOptions({ BILI_UPSTREAM_PROXY_MODE: "direct" }).kernelConfig;
const summary = "Complete summary preserving the decisions, observed results and remaining tasks.";
const draft = "Initial draft before the model finished checking all the requested changes.";
const delta = { type: "response.output_text.delta", item_id: "msg", output_index: 0, delta: draft };
const completed = { type: "response.completed", response: { status: "completed", output: [] } };
const typelessItem = (content: unknown) => ({
    type: "response.output_item.done", output_index: 0, item: { id: "msg", role: "assistant", content: [content] },
});
const success = () => Response.json({ output_text: summary });
const invalidUtf8 = () => new Response(Buffer.concat([
    Buffer.from('{"output_text":"' + draft), Buffer.from([0xc3, 0x28]), Buffer.from('"}'),
]));
const stream = (...events: unknown[]) => new Response(events.map(event =>
    "data: " + (typeof event === "string" ? event : JSON.stringify(event)) + "\n\n").join(""));

function fixture(parallel = false) {
    const session = createSession("summary-fixture");
    session.stats.lastInputTokens = parallel ? 0 : 43600;
    const deps: PreflightDeps = {
        core: createCore(), session, protocol: "responses", model: "example", unknownBaseline: parallel,
        config: { ...baseline, modelContextLimit: 43000, preserveRecentMessages: 0, preserveRecentTokens: 0 },
        url: "https://example.invalid/v1/responses", headers: {}, prompts: defaultPrompts, log() {},
    };
    return deps;
}

async function run(deps: PreflightDeps, reply: (attempt: number) => Response | Promise<Response>, max = 3) {
    process.env.BILI_REPLAY_RETRY_MAX = String(max);
    const messages: CoreMessage[] = Array.from({ length: 36 }, (_, index) => ({
        id: "fixture_" + index, role: index % 2 ? "assistant" : "user", contentType: "text",
        text: String(index) + " sample".repeat(692),
    }));
    const modes: boolean[] = [];
    const outcome = await withFetchTransport(async (_, init) => {
        modes.push(JSON.parse(String(init.body)).stream);
        return reply(modes.length);
    }, () => preflightCompress(deps, messages));
    return { modes, outcome, summaries: deps.session.state.blocks.map(block => block.summary) };
}

for (const [code, elapsed, probe] of [
    ["UND_ERR_SOCKET", 60000, true], ["UND_ERR_SOCKET", 59999, false], ["ECONNRESET", 60000, false],
] as const) {
    test("pre-header " + code + " after " + elapsed + "ms uses a bounded retry", async t => {
        let now = 0;
        t.mock.method(performance, "now", () => now);
        const deps = fixture();
        deps.headers = { Accept: "*/*", "Content-Type": "text/plain", "Content-Length": "1",
            "Transfer-Encoding": "chunked", "CONTENT-ENCODING": "gzip", "x-route": "fixture" };
        const signed: Record<string, string>[] = [];
        deps.resign = headers => { signed.push({ ...headers }); };
        const result = await run(deps, n => {
            if (n === 2) return success();
            now += elapsed;
            throw new TypeError("fetch failed", { cause: { code } });
        }, 2);
        assert.deepEqual(result.modes, [false, probe]);
        assert.deepEqual(result.summaries, [summary]);
        assert.deepEqual(signed, result.modes.map(mode => ({
            "content-type": "application/json", accept: mode ? "text/event-stream" : "application/json", "x-route": "fixture",
        })));
        assert.equal(deps.session.metadata.preflightStreamSummaryByRoute, undefined);
    });
}

test("a socket failure after headers keeps the response status and cannot trigger an SSE probe", async t => {
    let now = 0;
    t.mock.method(performance, "now", () => now);
    for (const status of [200, 403]) {
        const result = await run(fixture(), n => {
            if (n > 1) return success();
            now += 60000;
            return new Response(new ReadableStream({
                start(controller) {
                    controller.error(new TypeError("terminated", { cause: { code: "UND_ERR_SOCKET" } }));
                },
            }), { status });
        });
        assert.deepEqual(result.modes, status === 200 ? [false, false] : [false]);
        assert.deepEqual(result.summaries, status === 200 ? [summary] : []);
        assert.equal(result.outcome.failure?.status, status === 200 ? undefined : 403);
    }
});

test("an unsupported stream probe cannot start another retry budget or split its range", async t => {
    let now = 0;
    t.mock.method(performance, "now", () => now);
    for (const max of [2, 3]) {
        const result = await run(fixture(), n => {
            if (n === 2) return Response.json({ error: { code: "unsupported_parameter", param: "stream" } }, { status: 400 });
            if (n > 2) return success();
            now += 60000;
            throw new TypeError("fetch failed", { cause: { code: "UND_ERR_SOCKET" } });
        }, max);
        assert.deepEqual(result.modes, [false, true, false].slice(0, max));
        assert.equal(result.outcome.failure?.status, max === 2 ? 400 : undefined);
    }
});

test("a slow socket after dropping max_output_tokens can use only the remaining retry", async t => {
    let now = 0;
    t.mock.method(performance, "now", () => now);
    const result = await run(fixture(), n => {
        if (n === 1) return Response.json({ error: { code: "unsupported_parameter", param: "max_output_tokens" } }, { status: 400 });
        if (n === 2) {
            now += 60000;
            throw new TypeError("fetch failed", { cause: { code: "UND_ERR_SOCKET" } });
        }
        return new Response("unavailable", { status: 503 });
    });
    assert.deepEqual(result.modes, [false, false, true]);
    assert.equal(result.outcome.failure?.status, 503);
});

test("successful stream negotiation applies only to the same URL and model in this session", async () => {
    const deps = fixture();
    const metadata = deps.session.metadata;
    metadata.preflightStreamSummary = true;
    const first = await run(deps, n => n === 1 ? new Response("stream required", { status: 400 }) : success());
    assert.deepEqual(first.modes, [false, true]);
    const key = "sha256:" + createHash("sha256").update(deps.url + "\0" + deps.model).digest("hex");
    assert.deepEqual(metadata.preflightStreamSummaryByRoute, { [key]: true });
    for (const [url, model, expected] of [
        [deps.url, deps.model, true], [deps.url + "?other", deps.model, false], [deps.url, "other", false],
    ] as const) {
        const next = fixture();
        next.session.metadata = metadata;
        assert.deepEqual((await run({ ...next, url, model }, success)).modes, [expected]);
    }
});

test("a stream negotiation ending in a refusal never teaches the session to stream", async () => {
    const deps = fixture();
    const result = await run(deps, n => n === 1 ? new Response("stream required", { status: 400 })
        : stream(delta, { type: "response.refusal.done" }, completed));
    assert.deepEqual(result.modes, [false, true]);
    assert.equal(result.outcome.failure?.retryable, false);
    assert.equal(deps.session.metadata.preflightStreamSummaryByRoute, undefined);
});

test("a permanent route rejection stops retries but a dispatched sibling can still restore fit", async () => {
    const reject = () => Response.json({ error: { code: "model_not_supported" } }, { status: 400 });
    const failed = await run(fixture(), reject);
    assert.deepEqual(failed.modes, [false]);
    assert.equal(failed.outcome.failure?.retryable, false);
    const over = fixture(true);
    over.config.modelContextLimit = 34000;
    const limited = await run(over, n => n === 1 ? reject() : success());
    assert.deepEqual(limited.modes, [false, false]);
    assert.equal(limited.outcome.failure?.status, 400);
    assert.deepEqual(limited.summaries, [summary]);
    const partial = await run(fixture(true), n => n === 1 ? reject() : success());
    assert.deepEqual(partial.modes, [false, false]);
    assert.equal(partial.outcome.fitsWindow, true);
    assert.equal(partial.outcome.failure, undefined);
    assert.deepEqual(partial.summaries, [summary]);
});

test("only retry hints on the actual error can override a route denial", async () => {
    for (const body of [
        { error: { code: "model_not_supported" }, metadata: { retryable: true } },
        { error: { type: "invalid_request_error", param: "model", message: "The model example is not supported." } },
    ]) {
        const denied = await run(fixture(), () => Response.json(body, { status: 400 }));
        assert.deepEqual(denied.modes, [false]);
        assert.equal(denied.outcome.failure?.retryable, false);
    }
    const allowed = await run(fixture(), n => n === 1
        ? Response.json({ error: { code: "access_denied", retryable: true } }, { status: 400 }) : success());
    assert.deepEqual(allowed.modes, [false, false]);
    assert.deepEqual(allowed.summaries, [summary]);
});

test("a permanent rejection stops a dispatched sibling's transport and negotiation retries", async () => {
    for (const [status, reject] of [
        [400, () => Response.json({ error: { code: "model_not_supported" } }, { status: 400 })],
        [403, () => new Response("Forbidden", { status: 403 })],
        [undefined, () => stream(delta, { type: "response.refusal.done" }, completed)],
        [undefined, invalidUtf8],
    ] as const) {
        for (const siblingStatus of [503, 504, 400, 0]) {
            const result = await run(fixture(true), n => {
                if (n === 1) return reject();
                if (siblingStatus === 0) throw new TypeError("fetch failed", { cause: { code: "UND_ERR_SOCKET" } });
                return new Response("unavailable", { status: siblingStatus });
            });
            assert.deepEqual(result.modes, [false, false]);
            assert.equal(result.outcome.failure?.status, status);
            assert.equal(result.outcome.failure?.retryable, reject === invalidUtf8);
        }
    }
});

test("cancellation preserves a completed sibling and still reports an abort", async () => {
    const controller = new AbortController();
    const result = await run({ ...fixture(true), signal: controller.signal }, async n => {
        if (n === 1) return success();
        await new Promise(resolve => setImmediate(resolve));
        controller.abort();
        return new Response("Forbidden", { status: 403 });
    });
    assert.deepEqual(result.modes, [false, false]);
    assert.deepEqual(result.summaries, [summary]);
    assert.equal(result.outcome.failure?.kind, "aborted");
});

for (const [reason, reply] of [
    ["missing completion", () => stream(delta)],
    ["refusal", () => stream(delta, { type: "response.refusal.done" }, completed)],
    ["typeless item refusal", () => stream(delta, typelessItem({ type: "refusal", refusal: "declined" }), completed)],
    ["failed wrapper", () => stream(delta, { ...completed, status: "failed" })],
    ["missing sequence", () => stream({ ...delta, sequence_number: 1 }, { ...completed, sequence_number: 3 })],
    ["invalid UTF-8", invalidUtf8],
    ["malformed frame", () => stream(delta, "{", completed)],
    ["item id collision", () => stream(delta, { ...delta, item_id: "other" }, completed)],
    ["changed response", () => stream({ ...delta, response_id: "a" }, { ...completed, response_id: "b" })],
    ["early sentinel", () => stream(delta, "[DONE]", completed)],
    ["incomplete result", () => Response.json({ status: "incomplete", output_text: draft })],
    ["provider error", () => Response.json({ error: { code: "access_denied" }, output_text: draft })],
] as const) {
    test("discard partial summary on " + reason, async () => {
        const result = await run(fixture(), reply);
        assert.deepEqual(result.modes, [false]);
        assert.deepEqual(result.summaries, []);
        assert.equal(result.outcome.failure?.kind, "upstream");
    });
}

test("prefer authoritative output and assemble repeated done frames by part, preserving equal text", async () => {
    const done = { type: "response.output_text.done", item_id: "msg", output_index: 0, text: summary };
    const assembled = await run(fixture(), () => stream(delta, { ...done, content_index: 1 }, done, done, completed));
    assert.deepEqual(assembled.summaries, [summary + summary]);
    const final = await run(fixture(), () => stream(delta, { ...completed, response: { output_text: summary } }, "[DONE]"));
    assert.deepEqual(final.summaries, [summary]);
    const typeless = await run(fixture(), () => stream(delta, typelessItem({ type: "output_text", text: summary }), completed));
    assert.deepEqual(typeless.summaries, [summary]);
    const split = await run(fixture(), () => stream({ ...done, text: summary.slice(0, 25) }, { ...done, text: summary.slice(25) },
        { ...completed, response: { output_text: summary } }));
    assert.deepEqual(split.summaries, [summary]);
});

test("#2308 reasoning-only terminal retains anonymous deltas but cannot claim a missing indexed message", async () => {
    const terminal = { ...completed, response: { output: [{ type: "reasoning", id: "rs", summary: [] }] } };
    const anonymous = await run(fixture(), () => stream({ type: delta.type, delta: summary }, terminal));
    assert.deepEqual(anonymous.summaries, [summary]);
    const indexed = await run(fixture(), () => stream({ ...delta, output_index: 1 }, terminal));
    assert.deepEqual(indexed.summaries, []);
});

const reasoning = { type: "reasoning", id: "rs", summary: [] };
const message = { type: "message", id: "msg", role: "assistant", content: [{ type: "output_text", text: summary }] };
const terminal = { ...completed, response: { status: "completed", output: [reasoning, message] } };

test("#2308 an unindexed draft can precede an authoritative message after reasoning", async () => {
    const anonymous = { type: delta.type, delta: draft };
    for (const first of [anonymous, { ...anonymous, item_id: message.id }]) {
        const result = await run(fixture(), () => stream(first, terminal));
        assert.deepEqual(result.modes, [false]);
        assert.deepEqual(result.summaries, [summary]);
    }
});

test("#2308 a terminal snapshot cannot override conflicting slots, IDs or failed output", async () => {
    const unindexed = { type: delta.type, delta: draft, item_id: message.id };
    for (const [first, output] of [
        [delta, [reasoning, message]],
        [{ ...unindexed, item_id: "other" }, [reasoning, message]],
        [unindexed, [reasoning, message, message]],
        [unindexed, [reasoning, { ...message, content: [{ type: "refusal" }] }]],
        [unindexed, [{ ...reasoning, error: {} }, message]],
    ] as const) {
        const result = await run(fixture(), () => stream(first, { ...completed, response: { output } }));
        assert.deepEqual(result.modes, [false]);
        assert.deepEqual(result.summaries, []);
        assert.equal(result.outcome.failure?.retryable, false);
    }
});

test("#2308 bind an untyped item by identity until the completed snapshot supplies its type", async () => {
    for (const type of ["response.output_item.added", "response.output_item.done"]) {
        for (const item of [{ id: "rs" }, { id: "rs", content: [{ type: "reasoning_text", text: draft }] }]) {
            const result = await run(fixture(), () => stream({ type, output_index: 0, item }, terminal));
            assert.deepEqual(result.modes, [false]);
            assert.deepEqual(result.summaries, [summary]);
        }
    }
});

test("#780 preserve a completed snapshot before a severed final data line", async () => {
    const body = "data: " + JSON.stringify(terminal) + '\r\n\r\ndata: {"type":"response.output_text.delta","de';
    for (const ending of ["", "\n", "\r", "\r\n"]) {
        const result = await run(fixture(), () => new Response(body + ending));
        assert.deepEqual(result.modes, [false]);
        assert.deepEqual(result.summaries, [summary]);
    }
});

const max = { reason: "max_output_tokens" };
const partial = { ...message, status: "incomplete", content: [{ type: "output_text", text: draft }] };
const incomplete = { status: "incomplete", output: [partial], incomplete_details: max };
const truncated = { type: "response.incomplete", response: incomplete };
const refusal = { type: "refusal", refusal: "declined" };

test("#2309 recover from max_output_tokens only after discarding the entire incomplete result", async () => {
    for (const reply of [
        () => Response.json(incomplete),
        () => stream(delta, { type: "response.output_item.done", item: partial }, truncated, "[DONE]"),
        () => stream({ ...truncated, incomplete_details: max }),
        () => stream({ ...truncated, incomplete_details: max, response: { status: "incomplete", output: [] } }),
    ]) {
        const result = await run(fixture(), n => n === 1 ? reply() : success());
        assert.deepEqual(result.modes, [false, false]);
        assert.deepEqual(result.summaries, [summary]);
    }
});

test("empty Responses output without a draft uses the existing empty-summary recovery", async () => {
    const emptyBody = await run(fixture(), n => n === 1 ? new Response("") : success());
    assert.deepEqual(emptyBody.modes, [false, false]);
    assert.deepEqual(emptyBody.summaries, [summary]);
    for (const output of [[], [reasoning], [{ ...message, content: [] }], [{ ...message, content: [{ type: "output_text", text: "" }] }]]) {
        const response = { status: "completed", output };
        for (const reply of [() => Response.json(response), () => stream({ ...completed, response })]) {
            const result = await run(fixture(), n => n === 1 ? reply() : success());
            assert.deepEqual(result.modes, [false, false]);
            assert.deepEqual(result.summaries, [summary]);
        }
    }
});

for (const [reason, reply] of [
    ["an untyped done item replacing a draft", () => stream(delta, { type: "response.output_item.done", item: { id: "msg" } }, completed)],
    ["an empty message replacing a draft", () => stream(delta, { ...completed, response: { output: [{ ...message, content: [] }] } })],
    ["a second completion", () => stream(terminal, completed)],
    ["a late error", () => stream(terminal, { type: "error" })],
    ["a severed error", () => new Response("data: " + JSON.stringify(terminal) + '\n\ndata: {"type":"response.failed","response":')],
    ["a matching malformed tail hiding a late error", () => new Response("data: " + JSON.stringify(terminal) + '\n\ndata: {\n\ndata: {"type":"error"}\n\ndata: {')],
    ["a corrupt framed event after completion", () => stream(terminal, "{")],
    ["a corrupt CR-framed event after completion", () => new Response("data: " + JSON.stringify(terminal) + "\r\rdata: {\r\r")],
    ["a corrupt frame before trailing whitespace", () => new Response("data: " + JSON.stringify(terminal) + "\n\ndata: {\n\n ")],
    ["a completion following truncation", () => stream(truncated, completed)],
    ["completed status on an incomplete event", () => stream({ ...truncated, response: { ...incomplete, status: "completed" } })],
    ["incomplete status on a completed event", () => stream({ ...completed, response: incomplete })],
    ["conflicting incomplete reasons", () => stream({ ...truncated, incomplete_details: { reason: "content_filter" } })],
    ["a conflicting item reason", () => stream({ ...truncated, response: { ...incomplete, output: [{ ...partial, incomplete_details: { reason: "content_filter" } }] } })],
    ["an incomplete item on a successful stream", () => stream({ type: "response.output_item.done", item: partial }, completed)],
    ["a refusal in the incomplete wrapper", () => stream({ ...truncated, output: [refusal] })],
    ["a failed part in an empty output", () => Response.json({ status: "completed", output: [{ ...message, content: [{ type: "error" }] }] })],
    ["a refusal in an incomplete item", () => Response.json({ ...incomplete, output: [{ ...partial, content: [refusal] }] })],
    ["an error on an incomplete response", () => Response.json({ ...incomplete, error: { code: "context_length_exceeded" } })],
    ["an error on a truncated item", () => stream({ ...truncated, response: { ...incomplete, output: [{ ...partial, error: {} }] } })],
    ["a refusal on a reasonless incomplete response", () => Response.json({ status: "incomplete", output: [], refusal: "declined" })],
] as const) {
    test("reject " + reason + " without recovery", async () => {
        const result = await run(fixture(), n => n === 1 ? reply() : success());
        assert.deepEqual(result.modes, [false]);
        assert.deepEqual(result.summaries, []);
        assert.equal(result.outcome.failure?.retryable, false);
    });
}
