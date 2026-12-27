// #9484: the tag-echo machine is disarmed by default under the egress plane
// (eg mode — the server holds exact message identities there, so the
// shape-guessing strip is retired behind a switch). This file pins the
// machine's ARMED behavior: declare the armed environment explicitly
// (switch on; the plane stays at its default).
process.env.BILI_ROLLOUT_TAG_ECHO_IN_EGRESS = "1";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { defaultConfig, refToIndex } from "acp-kernel";
import { startServer } from "../src/server.ts";
import type { ProxyOptions } from "../src/config.ts";
import { SessionStore, _setStoreForTest, _resetStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { LEADING_ACP_TAG_RE } from "../src/storage/egress-record.ts";
import { HANDOFF_REPLY_MAX_BYTES } from "../src/server/handoff-response.ts";
import { ANCHOR_TAG_STRIP_RE } from "../src/server/egress-anchor.ts";

const model = "gpt-test";
const echo = "\x3cacp tokens=\"3\" type=\"text\"\x3em99999\x3c/acp\x3e";
const first = "Hello ";
const second = "from the upstream; this suffix makes the final token count differ.";
const text = echo + first + second;
const usage = { input_tokens: 10, output_tokens: 20 };
const annotation = { type: "url_citation", start_index: 0, end_index: 5, url: "https://example.test", title: "Example" };
const item = { type: "message", role: "assistant", id: "msg1", content: [{ type: "output_text", text, annotations: [annotation] }] };
const response = { id: "resp1", status: "completed", output: [item], usage };
const terminalProse = "This item appears only in the terminal projection.";
const terminalItem = { ...item, id: "terminal-only", content: [{ ...item.content[0], text: terminalProse, annotations: [] }] };
const choice = (delta: object, finish_reason: string | null = null) => ({ choices: [{ index: 0, delta, finish_reason }] });
const google = (parts: object[], finishReason?: string) => ({ candidates: [{ index: 0, content: { role: "model", parts }, finishReason }], usageMetadata: { promptTokenCount: 10 } });

const cases = [
    {
        wire: "openai", path: "/v1/chat/completions",
        json: { choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }], usage: { prompt_tokens: 10 } },
        start: [choice({ content: echo + first })],
        end: [choice({ content: second }, "stop"), "[DONE]"],
    },
    {
        wire: "anthropic", path: "/v1/messages",
        json: { role: "assistant", content: [{ type: "text", text }], stop_reason: "end_turn", usage },
        start: [{ type: "message_start", message: { id: "msg1", role: "assistant", content: [], usage } },
            { type: "content_block_start", index: 0, content_block: { type: "text", text: echo + first } }],
        end: [{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: second } },
            { type: "content_block_stop", index: 0 }, { type: "message_delta", delta: { stop_reason: "end_turn" }, usage }, { type: "message_stop" }],
    },
    {
        wire: "responses", path: "/v1/responses",
        json: response,
        start: [{ type: "response.output_item.added", output_index: 0, item: { ...item, content: [] } },
            { type: "response.output_text.delta", item_id: item.id, output_index: 0, content_index: 0, delta: echo + first }],
        end: [{ type: "response.output_text.delta", item_id: item.id, output_index: 0, content_index: 0, delta: second },
            { type: "response.output_text.done", item_id: item.id, output_index: 0, content_index: 0, text },
            { type: "response.content_part.done", item_id: item.id, output_index: 0, content_index: 0, part: item.content[0] },
            { type: "response.output_item.done", output_index: 0, item }, { type: "response.completed", response },
            { type: "response.output_text.annotation.added", item_id: item.id, output_index: 0, content_index: 0, annotation }],
    },
    {
        wire: "google", path: `/v1beta/models/${model}:generateContent`,
        streamPath: `/v1beta/models/${model}:streamGenerateContent?alt=sse`,
        json: google([{ text }], "STOP"),
        start: [google([{ text: echo + first }])],
        end: [google([{ text: second }], "STOP")],
    },
] as const;

// Parse the provider wire independently of the server's capture/serialization.
// #9336/#9036/#9041: the wire now carries a trailing <bili-anchor rid="N">
// fork-point marker — its own frame in SSE, appended to the content in JSON.
// This test asserts citation/prose persistence, NOT the anchor (which has its
// own coverage: issue9336-nonstream-anchor, issue9041-client-anchor,
// egress-anchor-9036). Strip it at this single extraction point: an anchor-only
// SSE frame becomes "" and the .filter(Boolean) at the read() call site drops
// it, restoring the exact pre-anchor frame sequence the assertions below expect.
function visible(wire: string, frame: Record<string, unknown>): string[] {
    return visibleRaw(wire, frame).map((s) => s.replace(ANCHOR_TAG_STRIP_RE, ""));
}

function visibleRaw(wire: string, frame: Record<string, unknown>): string[] {
    switch (wire) {
        case "openai": {
            const ch = (frame.choices as { delta?: { content?: string }; message?: { content?: string } }[])?.[0];
            return [ch?.delta?.content ?? ch?.message?.content ?? ""];
        }
        case "anthropic": {
            const b = (frame.delta ?? frame.content_block ?? (frame.content as unknown[])?.[0]) as { text?: string } | undefined;
            return [b?.text ?? ""];
        }
        case "google": {
            const c = (frame.candidates as { content: { parts: { text?: string }[] } }[])?.[0];
            return c?.content.parts.map((p) => p.text ?? "") ?? [];
        }
        default: {
            if (typeof frame.delta === "string") return [frame.delta];
            if (typeof frame.text === "string") return [frame.text];
            if (frame.part) return [(frame.part as { text: string }).text];
            // #9470: the reply-end wire anchor now rides a reasoning item (a
            // summary carrier), not a message item (a content carrier). Reasoning
            // items carry no `content`, so guard the access — they hold the anchor
            // (stripped by `visible` above), never citation prose.
            if (frame.item) return ((frame.item as { content?: { text: string }[] }).content ?? []).map((p) => p.text);
            return ((frame.response ?? frame) as { output?: { content?: { text: string }[] }[] }).output?.flatMap((i) => (i.content ?? []).map((p) => p.text)) ?? [];
        }
    }
}

test("#8932 plugin envelope sends the persisted citation on all four JSON and SSE wires", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "bili-plugin-citation-"));
    const env = { XDG_STATE_HOME: dir, XDG_DATA_HOME: dir, XDG_CACHE_HOME: dir, XDG_CONFIG_HOME: dir,
        BILI_STORAGE_UNIFIED: "full", BILI_TEST_FORCE_FULL_DDL: "1", BILI_ROLLOUT_EGRESS_PLANE: "1" };
    const previous = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
    Object.assign(process.env, env);
    setRegistryForTest({});
    const store = new SessionStore({ dir: join(dir, "sessions"), enabled: true, debounceMs: 15 });
    _setStoreForTest(store);
    let releaseTail = () => {};
    let releaseEof = () => {};
    let incompleteResponsesProjection = false;
    let aliasResponsesProjection = false;
    let oversizedResponsesReply = false;
    let oversizedResponsesTerminal = false;
    let oversizedResponsesError: "incomplete" | "failed" | undefined;
    let oversizedResponsesDone = false;
    let aliasResponsesJson = false;
    let reorderedResponsesProjection = false;
    let cutAfterTextDone = false;
    let cutWithHeldText = false;
    let incompleteTerminal = false;
    let terminalOmittingSecondPart: "completed" | "incomplete" | undefined;
    let cutAfterSecondary = false;
    const sse = (frames: readonly unknown[]) => frames.map((f) => `data: ${typeof f === "string" ? f : JSON.stringify(f)}\n\n`).join("");
    const longDeltaCount = Math.ceil(HANDOFF_REPLY_MAX_BYTES / 600) + 10;
    // Non-repetitive data keeps the reply-size test independent of the
    // relay's separate runaway-output guard.
    let seed = 8932;
    const longDeltas = Array.from({ length: longDeltaCount }, () => Array.from({ length: 600 }, () => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return String.fromCharCode(97 + ((seed >>> 16) % 26));
    }).join(""));
    const upstream = http.createServer(async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk);
        if (req.url === `/v1beta/models/${model}:streamGenerateContent`) {
            res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify([google([{ text: echo + first }]), google([{ text: second }], "STOP")]));
            return;
        }
        const fixture = cases.find((c) => req.url === c.path || ("streamPath" in c && req.url === c.streamPath));
        if (!fixture) { res.writeHead(404).end(); return; }
        if (!JSON.parse(Buffer.concat(chunks).toString()).stream && !req.url?.includes(":streamGenerateContent")) {
            const json = JSON.stringify(aliasResponsesJson ? { ...response, output: [
                { ...item, content: [{ ...item.content[0], type: "text" }] }, terminalItem,
            ] } : fixture.json);
            res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(json) }).end(json);
            return;
        }
        const atIndexOne = (frame: unknown) => frame && typeof frame === "object" && "output_index" in frame ? { ...frame, output_index: 1 } : frame;
        res.writeHead(200, { "content-type": "text/event-stream" }).write(sse(reorderedResponsesProjection ? fixture.start.map(atIndexOne) : fixture.start));
        releaseTail = () => {
            const end = fixture.wire !== "responses" ? fixture.end : oversizedResponsesReply
                ? [...longDeltas.map((delta) => ({ ...fixture.end[0], delta })),
                    fixture.end[5],
                    { ...fixture.end[1], text: "" }, { ...fixture.end[2], part: { type: "output_text", text: "" } },
                    { type: "response.completed", response: { ...response, output: [{ ...item, content: [{ type: "output_text", text: "" }] }] } }]
                : oversizedResponsesTerminal
                ? [...fixture.end.slice(0, 4), { type: "response.completed", response: { ...response, output: [
                    { ...item, content: [...item.content, { type: "text", text: longDeltas.join("") }] },
                ] } }]
                : oversizedResponsesError
                ? [{ type: `response.${oversizedResponsesError}`, response: { ...response, status: oversizedResponsesError, output: [
                    { ...item, content: [...item.content, { type: "output_text", text: longDeltas.join("") }] },
                ] } }]
                : oversizedResponsesDone
                ? [fixture.end[1], { ...fixture.end[1], content_index: 1, text: longDeltas.join("") }, fixture.end[4]]
                : incompleteResponsesProjection
                ? [fixture.end[0], { ...fixture.end[0], content_index: 1, delta: "ephemeral" },
                    { ...fixture.end[1], text: "" }, { ...fixture.end[2], part: aliasResponsesProjection ? { type: "text", text: first + second } : { type: "output_text", text: "" } },
                    { type: "response.completed", response: { ...response, output: [{ ...item, content: [{ type: aliasResponsesProjection ? "text" : "output_text", annotations: [annotation] }, { type: "output_text", text: "" }] }] } }]
                : incompleteTerminal ? [{ type: "response.incomplete", response: { ...response, status: "incomplete" } }]
                : terminalOmittingSecondPart ? [{ ...fixture.end[0], content_index: 1, delta: second },
                    { type: `response.${terminalOmittingSecondPart}`, response: { ...response, status: terminalOmittingSecondPart, output: [
                        { ...item, content: [{ ...item.content[0], text: first }] },
                    ] } }]
                : cutWithHeldText ? [fixture.end[1]]
                : cutAfterTextDone ? [fixture.end[1], { type: "response.output_item.added", output_index: 1, item: { ...terminalItem, content: [] } }]
                : reorderedResponsesProjection
                    ? [...fixture.end.slice(0, 4).map(atIndexOne), { type: "response.completed", response: { ...response, output: [terminalItem, item] } }]
                    : [fixture.end[0], fixture.end[5], ...fixture.end.slice(1, 5)];
            const secondary = fixture.wire === "openai"
                ? [{ choices: [{ index: 1, delta: {}, finish_reason: "stop" }] }]
                : fixture.wire === "google" ? [{ candidates: [{ index: 1, content: { role: "model", parts: [] }, finishReason: "STOP" }] }] : [];
            if (oversizedResponsesReply) {
                // Write bounded batches so the test also exercises multiple
                // upstream reads rather than a single giant fixture chunk.
                for (let i = 0; i < end.length; i += 32) res.write(sse(end.slice(i, i + 32)));
            } else res.write(sse([...secondary, ...(cutAfterSecondary ? [] : fixture.wire === "openai" ? end.slice(0, 1) : end)]));
        };
        releaseEof = () => res.end(fixture.wire === "openai" && !cutAfterSecondary ? sse(["[DONE]"]) : undefined);
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const address = (server: http.Server) => `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const url = address(upstream);
    const opts: ProxyOptions = {
        port: 0, host: "127.0.0.1", upstream: url, routes: { [url]: { models: { [model]: { context: 400_000 } } } },
        modelContextLimit: 400_000, kernelConfig: defaultConfig(400_000), compress: { injectTool: false, injectNudge: false },
        promptCache: { routing: "auto" }, sessionHeader: "x-acp-session", log: false, debug: false, passthrough: false, autoUpdate: false,
        compat: { roles: {} }, streamErrorShape: "protocol", passthroughSource: null, autoRestartOnUpdate: false, updateTag: "latest",
        advisoryCheck: false, releaseNotesCheck: false, mitm: { enabled: false, domains: [] },
    };
    let proxy: http.Server | undefined;
    try {
        proxy = await startServer(opts);
        if (!proxy.listening) await once(proxy, "listening");
        const base = address(proxy);
        // Projection-only citation check. The egress batch is deferred (#8970)
        // and flushes at res-done, so mid-stream the ledger is still empty —
        // verify the citation is projected on the wire here; the ledger assert
        // lives in checkRow, called after the response completes.
        const checkCitation = (wireText: string, prose: string): string => {
            const tag = LEADING_ACP_TAG_RE.exec(wireText);
            assert.ok(tag, `wire text must start with a citation: ${wireText}`);
            assert.equal(wireText, tag[0] + prose);
            return tag[0];
        };
        const checkRow = (sid: string, wireText: string, prose: string) => {
            const tag = LEADING_ACP_TAG_RE.exec(wireText);
            assert.ok(tag, `wire text must start with a citation: ${wireText}`);
            assert.equal(wireText, tag[0] + prose);
            const row = store.egressOpLogStore()?.egressStateView(sid).find((r) => r.rid === refToIndex(tag[1]!));
            assert.ok(row, `wire rid ${tag[1]} exists in the ledger`);
            assert.equal(JSON.parse(row.bytes).text, `${tag[0]}\n${prose}`);
            return tag[0];
        };
        // #8970/#4861: these turns do NOT persist (cut / incomplete / oversized) -- the citation
        // rides the wire but the ledger holds no row for it, so assert the row is absent.
        const checkRowAbsent = (sid: string, wireText: string, prose: string) => {
            const tag = LEADING_ACP_TAG_RE.exec(wireText);
            assert.ok(tag, `wire text must start with a citation: ${wireText}`);
            assert.equal(wireText, tag[0] + prose);
            const row = store.egressOpLogStore()?.egressStateView(sid).find((r) => r.rid === refToIndex(tag[1]!));
            assert.equal(row, undefined, `wire rid ${tag[1]} must NOT be in the ledger for a non-persisted turn`);
            return tag[0];
        };
        for (const fixture of cases) for (const mode of ["JSON", "SSE", ...(fixture.wire === "responses"
            ? ["JSON with alias", "SSE with partial projections", "SSE with aliased partial projection", "SSE past capture limit", "SSE with oversized terminal alias", "SSE with oversized incomplete terminal", "SSE with oversized failed terminal", "SSE with oversized done", "SSE with terminal-only preceding item", "SSE cut after text done", "SSE cut with held text", "SSE incomplete terminal", "SSE incomplete terminal omits second part", "SSE completed terminal omits second part"]
            : fixture.wire === "openai" ? ["SSE cut after secondary finishes"] : [])]) {
            await t.test(`${fixture.wire} ${mode}`, async () => {
                const stream = !mode.startsWith("JSON");
                aliasResponsesJson = mode === "JSON with alias";
                aliasResponsesProjection = mode === "SSE with aliased partial projection";
                incompleteResponsesProjection = mode === "SSE with partial projections" || aliasResponsesProjection;
                oversizedResponsesReply = mode === "SSE past capture limit";
                oversizedResponsesTerminal = mode === "SSE with oversized terminal alias";
                oversizedResponsesError = mode === "SSE with oversized incomplete terminal" ? "incomplete"
                    : mode === "SSE with oversized failed terminal" ? "failed" : undefined;
                oversizedResponsesDone = mode === "SSE with oversized done";
                reorderedResponsesProjection = mode === "SSE with terminal-only preceding item";
                cutAfterTextDone = mode === "SSE cut after text done";
                cutWithHeldText = mode === "SSE cut with held text";
                incompleteTerminal = mode === "SSE incomplete terminal";
                terminalOmittingSecondPart = mode === "SSE incomplete terminal omits second part" ? "incomplete"
                    : mode === "SSE completed terminal omits second part" ? "completed" : undefined;
                cutAfterSecondary = mode === "SSE cut after secondary finishes";
                const sid = `8932-${fixture.wire}-${mode.replaceAll(" ", "-")}`;
                const path = stream && "streamPath" in fixture ? fixture.streamPath : fixture.path;
                const msg = fixture.wire === "google" ? { role: "user", parts: [{ text: "hello" }] } : { role: "user", content: "hello" };
                const resp = await fetch(base + path, {
                    method: "POST", signal: AbortSignal.timeout(5000),
                    headers: { "content-type": "application/json", "x-bili-plugin": "pi", "x-acp-session": sid },
                    body: JSON.stringify(
                        fixture.wire === "google" ? { model, contents: [msg] }
                            : fixture.wire === "responses" ? { model, stream, input: [{ type: "message", ...msg }] }
                            : fixture.wire === "anthropic" ? { model, stream, max_tokens: 1024, messages: [msg] }
                            : { model, stream, messages: [msg] },
                    ),
                });
                assert.equal(resp.status, 200, resp.ok ? undefined : await resp.text());
                if (!stream) {
                    const body: unknown = await resp.json();
                    assert.ok(body && typeof body === "object" && !Array.isArray(body));
                    const tag = checkRow(sid, visible(fixture.wire, body as Record<string, unknown>)[0]!, first + second);
                    if (fixture.wire === "responses") {
                        const output = (body as typeof response).output[0].content[0];
                        assert.equal(output.annotations[0].start_index, tag.length);
                        assert.equal(output.annotations[0].end_index, tag.length + 5);
                    }
                    return;
                }

                const reader = resp.body!.getReader();
                const decoder = new TextDecoder();
                let buf = "";
                let terminal = false;
                const citationOffsets: number[][] = [];
                const read = async () => {
                    const chunk = await reader.read();
                    buf += decoder.decode(chunk.value, { stream: !chunk.done });
                    const frames = buf.split("\n\n");
                    buf = frames.pop() ?? "";
                    return { done: chunk.done, prose: frames.flatMap((f) => {
                        const data = f.split("\n").find((line) => line.startsWith("data: "))?.slice(6);
                        if (data === "[DONE]") terminal = true;
                        if (!data?.startsWith("{")) return [];
                        const event = JSON.parse(data);
                        const ref = event.annotation ?? event.part?.annotations?.[0] ?? event.item?.content?.[0]?.annotations?.[0] ?? event.response?.output?.[0]?.content?.[0]?.annotations?.[0];
                        if (ref) citationOffsets.push([ref.start_index, ref.end_index]);
                        const candidate = event.candidates?.[0];
                        const choice = event.choices?.[0];
                        if (event.type === "message_stop" || event.type === "response.completed" || (terminalOmittingSecondPart && event.type === `response.${terminalOmittingSecondPart}`) || (oversizedResponsesError && event.type === `response.${oversizedResponsesError}`) || (candidate?.index === 0 && candidate.finishReason) || (choice?.index === 0 && choice.finish_reason)) terminal = true;
                        return visible(fixture.wire, event).filter(Boolean);
                    }) };
                };
                try {
                    let head = "";
                    while (!head) {
                        const chunk = await read();
                        assert.equal(chunk.done, false, "first prose arrives before upstream completion");
                        head = chunk.prose.join("");
                    }
                    const tag = checkCitation(head, first);
                    releaseTail();
                    if (cutAfterTextDone || cutWithHeldText || incompleteTerminal || cutAfterSecondary) {
                        releaseEof();
                        const tail: string[] = [];
                        for (;;) {
                            const chunk = await read();
                            tail.push(...chunk.prose);
                            if (chunk.done) break;
                        }
                        assert.deepEqual(tail, cutAfterSecondary || cutWithHeldText ? [] : [tag + first + second]);
                        assert.equal(terminal, false);
                        const expected = cutAfterSecondary || cutWithHeldText ? first : first + second;
                        // cut turn: no terminal frame -> #4861 never captures it.
                        checkRowAbsent(sid, tag + expected, expected);
                        return;
                    }
                    const tail: string[] = [];
                    while (!terminal) {
                        const chunk = await read();
                        assert.equal(chunk.done, false, `terminal frame arrives before upstream EOF (${tail.length} prose events)`);
                        tail.push(...chunk.prose);
                    }
                    if (terminalOmittingSecondPart) {
                        assert.deepEqual(tail, [second, tag + first, second]);
                        const omittedProjected = first + "\n" + second;
                        // response.completed books the turn; response.incomplete does not (#8970).
                        if (terminalOmittingSecondPart === "completed") checkRow(sid, tag + omittedProjected, omittedProjected);
                        else checkRowAbsent(sid, tag + omittedProjected, omittedProjected);
                        releaseEof();
                        while (!(await read()).done) { /* drain */ }
                        return;
                    }
                    if (oversizedResponsesReply) {
                        assert.equal(tail.length, longDeltaCount, "no replacement prose after capture is discarded");
                        assert.ok(tail.every((delta, index) => delta === longDeltas[index]), "all upstream deltas still reach the client");
                        const rid = refToIndex(LEADING_ACP_TAG_RE.exec(tag)![1]!);
                        const row = store.egressOpLogStore()?.egressStateView(sid).find((r) => r.rid === rid);
                        // oversized reply is discarded mid-stream; #8970 deferred
                        // foldEarlyIntoRow no-ops, so no row is ever persisted.
                        assert.equal(row, undefined, "an oversized reply is discarded and never persisted");
                        assert.deepEqual(citationOffsets, [[tag.length, tag.length + 5]]);
                        releaseEof();
                        while (!(await read()).done) { /* drain */ }
                        return;
                    }
                    if (oversizedResponsesTerminal || oversizedResponsesError || oversizedResponsesDone) {
                        assert.equal(tail.at(oversizedResponsesDone ? -1 : -2), first + second, "an oversized projection is not tagged");
                        if (oversizedResponsesDone) assert.equal(tail[0], tag + first + second, "the earlier accepted done frame keeps its tag");
                        const stored = oversizedResponsesError ? first : first + second;
                        // oversized projection discarded -> no persisted row.
                        checkRowAbsent(sid, tag + stored, stored);
                        releaseEof();
                        while (!(await read()).done) { /* drain */ }
                        return;
                    }
                    if (incompleteResponsesProjection) {
                        assert.deepEqual(tail, [second, "ephemeral", ...Array(3).fill(tag + first + second)]);
                    } else if (reorderedResponsesProjection) {
                        const full = tag + first + second;
                        assert.deepEqual(tail, [second, full, full, full, terminalProse, full]);
                    } else {
                        assert.equal(tail[0], second);
                        assert.deepEqual(tail.slice(1), fixture.wire === "responses" ? Array(4).fill(tag + first + second) : []);
                    }
                    // Responses' codec joins its two output_text slots with a newline.
                    const projectedText = first + second + (incompleteResponsesProjection ? "\n" : "");
                    checkRow(sid, tag + projectedText, projectedText);
                    if (reorderedResponsesProjection) {
                        const { rebuildAppendPrefix } = await import("../src/server/envelope.js");
                        const rid = refToIndex(LEADING_ACP_TAG_RE.exec(tag)![1]!);
                        assert.ok(rid !== null);
                        const { prefix } = rebuildAppendPrefix(sid, rid);
                        assert.deepEqual(prefix.filter((m) => m.role === "assistant").map((m) => m.text?.replace(LEADING_ACP_TAG_RE, "").trimStart()), [terminalProse, first + second]);
                    }
                    if (fixture.wire === "responses" && !reorderedResponsesProjection) {
                        assert.deepEqual(citationOffsets, Array(incompleteResponsesProjection ? 1 : 4).fill([tag.length, tag.length + 5]));
                    }
                    releaseEof();
                    while (!(await read()).done) { /* drain */ }
                } finally { releaseEof(); reader.releaseLock(); }
            });
        }
        await t.test("Google streaming JSON array", async () => {
            const sid = "8932-google-json-array";
            const resp = await fetch(`${base}/v1beta/models/${model}:streamGenerateContent`, {
                method: "POST", signal: AbortSignal.timeout(5000),
                headers: { "content-type": "application/json", "x-bili-plugin": "pi", "x-acp-session": sid },
                body: JSON.stringify({ model, contents: [{ role: "user", parts: [{ text: "hello" }] }] }),
            });
            assert.equal(resp.status, 200, resp.ok ? undefined : await resp.text());
            const result = await resp.json() as Record<string, unknown>[];
            assert.ok(Array.isArray(result));
            const prose = result.flatMap((chunk) => visible("google", chunk));
            assert.equal(prose[1], second);
            checkRow(sid, prose.join(""), first + second);
        });
    } finally {
        proxy?.closeAllConnections();
        proxy?.close();
        upstream.closeAllConnections();
        upstream.close();
        _resetStoreForTest();
        rmSync(dir, { recursive: true, force: true });
        for (const [k, v] of Object.entries(previous)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
});
