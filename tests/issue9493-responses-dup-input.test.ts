// #9493: on the egress plane the Responses wire re-sent the client input.
//
// Root cause chain (KDD #28): the egress codec mints no ids — every
// projection msg carries the "" marker — so (a) the part-binding map in
// responsesToCoreWithToolImages collapsed every binding onto one message,
// and (b) patchResponsesInput reconciled projection↔core BY ID: the ""
// projection ids never matched the stamped r<rid> core ids, so every client
// message failed the id match and was sent a SECOND time. Multipart messages
// split into per-part items and images grew phantom copies.
//
// The fix (host-side only, no kernel change):
//   1. bindings are addressed POSITIONALLY (the codec emits each slot's
//      produced msgs contiguously — a cursor over the layout),
//   2. lane-run flows the stamped r ids back into the projection in place
//      (the stamp is a positional 1:1 map over its input),
//   3. boundProjection re-keys the rebound lookup by the message's CURRENT id.
//
// These tests pin the reconciliation at both levels: unit (stamped-id
// projection vs kernel output) and e2e (full proxy + egress-store chain —
// the upstream capture is the contract). Gate-off cases pin the reference
// wire so the egress path cannot drift from it.

import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import test from "node:test";

process.env.NODE_ENV = "test";

import { defaultConfig, type CompressionCore, type CoreMessage } from "acp-kernel";
import { startServer } from "../src/server.ts";
import type { ProxyOptions } from "../src/config.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { responsesToCoreWithToolImages, patchResponsesInputWithToolImages } from "../src/responses-tool-output.ts";
import { prepareResponsesCompact } from "../src/server/lane-converters.ts";
import type { Session } from "../src/session.ts";
import type { ResponseContentPart, ResponseInputItem, ResponsesRequestBody } from "acp-kernel/wire";

const IMG1 = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";
const IMG2 = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR4nGNgYAAAAAMAASsJTYQAAAAASUVORK5CYII=";

function multipartBody(): ResponsesRequestBody {
    return {
        model: "gpt-resp",
        stream: true,
        input: [{
            type: "message", role: "user",
            content: [
                { type: "input_text", text: "describe these two images" },
                { type: "input_image", image_url: IMG1 },
                { type: "input_image", image_url: IMG2 },
            ],
        }],
    } as unknown as ResponsesRequestBody;
}

type MessageItem = Extract<ResponseInputItem, { type: "message" }>;
function userItems(input: ResponseInputItem[]): MessageItem[] {
    return input.filter((item): item is MessageItem => item.type === "message" && item.role === "user");
}
function contentParts(item: MessageItem): ResponseContentPart[] {
    return Array.isArray(item.content) ? item.content : [];
}
function imageParts(input: ResponseInputItem[]): ResponseContentPart[] {
    return input.filter((item): item is MessageItem => item.type === "message").flatMap(contentParts).filter(p => p.type === "input_image");
}

// ---------------------------------------------------------------------------
// Unit: the stamped-id projection must reconcile against the kernel output
// without inserting anything. This is the exact post-stamp world lane-run
// produces (ids synced in place, kernel output = copies carrying the same ids).
// ---------------------------------------------------------------------------

test("#9493 unit: eg-on stamped projection reconciles — the client message appears exactly once", () => {
    const projection = responsesToCoreWithToolImages(multipartBody(), { egressPlaneOn: true });
    assert.equal(projection.msgs.length, 3, "multipart [text,img,img] splits into 3 part cores");
    // KDD #28: the egress codec mints no ids.
    assert.deepEqual(projection.msgs.map(m => m.id), ["", "", ""]);
    // Simulate lane-run's stamp + #9493 in-place id sync: the projection takes
    // the stamped r ids; the kernel output are copies carrying the same ids.
    const kernelMsgs = projection.msgs.map((m, i) => ({ ...m, id: `r${i + 1}` })) as CoreMessage[];
    projection.msgs.forEach((m, i) => { m.id = `r${i + 1}`; });
    const input = patchResponsesInputWithToolImages(projection, kernelMsgs);
    assert.ok(Array.isArray(input), "array input expected");
    const items = input as ResponseInputItem[];
    const users = userItems(items);
    assert.equal(users.length, 1, "the client message must appear exactly once — no phantom copies");
    const parts = contentParts(users[0]!);
    assert.deepEqual(parts.map(p => p.type), ["input_text", "input_image", "input_image"]);
    assert.match((parts[0] as { text: string }).text, /describe these two images/);
    assert.equal((parts[1] as { image_url: string }).image_url, IMG1);
    assert.equal((parts[2] as { image_url: string }).image_url, IMG2);
    assert.equal(imageParts(items).length, 2, "exactly the two client images");
});

test("#9493 unit: gate-off (h_ ids) reconciles the same way — the reference path", () => {
    const projection = responsesToCoreWithToolImages(multipartBody(), { egressPlaneOn: false });
    const kernelMsgs = projection.msgs.map(m => ({ ...m })) as CoreMessage[];
    const input = patchResponsesInputWithToolImages(projection, kernelMsgs);
    assert.ok(Array.isArray(input));
    const items = input as ResponseInputItem[];
    const users = userItems(items);
    assert.equal(users.length, 1);
    const parts = contentParts(users[0]!);
    assert.deepEqual(parts.map(p => p.type), ["input_text", "input_image", "input_image"]);
    assert.equal((parts[1] as { image_url: string }).image_url, IMG1);
    assert.equal((parts[2] as { image_url: string }).image_url, IMG2);
});

// ---------------------------------------------------------------------------
// Unit: the codex-compact forge path — prepareResponsesCompact, the endpoint
// that forges a compacted history locally. It stamps the projection with r<rid>
// identity and must flow those ids back in place before patching, the same sync
// the main lane-run path does. Without it the projection keeps the codec's ""
// markers while the stamped kernel output carries r<rid>, the projection<->core
// id reconcile misses every entry, and the forged handoff re-sends each client
// message with amplified image copies (review MAJOR-1 — measured worse than
// master on that path). This drives the REAL prepareResponsesCompact (identity
// stub kernel + real egress store) so the test pins the production sync loop
// rather than a copy of it: deleting the loop in lane-converters.ts turns this
// test red.
// ---------------------------------------------------------------------------

test("#9493 unit: codex-compact forge (prepareResponsesCompact) reconciles after the stamped-id sync — MAJOR-1 regression", () => {
    const parsed = {
        model: "gpt-resp",
        stream: false,
        input: [{
            type: "message", role: "user",
            content: [
                { type: "input_text", text: "describe these two images" },
                { type: "input_image", image_url: IMG1 },
                { type: "input_image", image_url: IMG2 },
            ],
        }],
    } as unknown as ResponsesRequestBody;
    const session = { id: "sess-forge-9493", stats: { requests: 0 }, state: { blocks: [{ active: true }] }, metadata: {} } as unknown as Session;
    const req = { headers: { "user-agent": "codex_cli_rs/0.99.0" } } as unknown as http.IncomingMessage;
    // Identity kernel: hands the stamped messages straight back, so the forge
    // reconciles projection <-> exactly those messages and the test isolates
    // the id-sync from any fold logic.
    const core = { processTurn: (turn: { state: unknown; messages: CoreMessage[] }) => ({ state: turn.state, messages: turn.messages }) } as unknown as CompressionCore;
    // Real egress store (the preload chain hands every SessionStore a temp
    // SQLite op-log store) so stampEgressRids mints real r<rid> ids.
    _setStoreForTest(new SessionStore({ enabled: false }));
    const prepared = prepareResponsesCompact(
        Buffer.from(JSON.stringify(parsed), "utf8"), parsed, session, req, core,
        defaultConfig(100_000), () => {},
    );
    assert.ok(prepared.codexForge, "the compact must be forged locally (codex UA + intercept + active block + egress store)");
    const forged = JSON.parse(prepared.codexForge!.body) as { output: ResponseInputItem[] };
    const users = userItems(forged.output);
    assert.equal(users.length, 1, "the forged handoff carries the client message exactly once — no amplified copies");
    const parts = contentParts(users[0]!);
    assert.deepEqual(parts.map(p => p.type), ["input_text", "input_image", "input_image"]);
    assert.equal((parts[1] as { image_url: string }).image_url, IMG1);
    assert.equal((parts[2] as { image_url: string }).image_url, IMG2);
    assert.equal(imageParts(forged.output).length, 2, "exactly the two client images");
});

// ---------------------------------------------------------------------------
// E2E: full proxy + egress-store chain (the CI preload shape). The upstream
// capture is the contract — what the model would actually receive.
// ---------------------------------------------------------------------------

function sse(type: string, data: unknown): string {
    return "event: " + type + "\ndata: " + JSON.stringify(data) + "\n\n";
}

async function withProxy(run: (url: string, received: Array<Record<string, unknown>>) => Promise<void>): Promise<void> {
    const received: Array<Record<string, unknown>> = [];
    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", c => chunks.push(c));
        req.on("end", () => {
            try { received.push(JSON.parse(Buffer.concat(chunks).toString("utf8"))); } catch { /* non-JSON upstream payload — not under test */ }
            res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
            res.write(sse("response.completed", {
                response: { id: "resp_done", status: "completed", output: [], usage: { input_tokens: 100, output_tokens: 5, total_tokens: 105 } },
            }));
            res.end();
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;
    _setStoreForTest(new SessionStore({ enabled: false }));
    setRegistryForTest({});
    const proxy = await startServer({
        port: 0,
        host: "127.0.0.1",
        upstream: "http://127.0.0.1",
        routes: { [`http://127.0.0.1:${upstreamPort}`]: { models: { "gpt-resp": { context: 100_000 } } } },
        modelContextLimit: 100_000,
        kernelConfig: defaultConfig(100_000),
        compress: { injectTool: true, injectNudge: true },
        promptCache: { routing: "auto" },
        sessionHeader: "x-acp-session",
        log: false,
        debug: false,
        passthrough: false,
        autoUpdate: false,
        compat: { roles: {} },
        streamErrorShape: "protocol",
        passthroughSource: null,
        autoRestartOnUpdate: false,
        updateTag: "latest",
        advisoryCheck: false,
        releaseNotesCheck: false,
        mitm: { enabled: false, domains: [] },
    } as ProxyOptions);
    await once(proxy, "listening");
    const proxyPort = (proxy.address() as { port: number }).port;
    const url = `http://127.0.0.1:${proxyPort}/bili/http://127.0.0.1:${upstreamPort}/v1/responses`;
    try {
        await run(url, received);
    } finally {
        for (const server of [proxy, upstream]) {
            server.closeAllConnections();
            await new Promise<void>(resolve => server.close(() => resolve()));
        }
    }
}

function post(url: string, sessionId: string, body: unknown): Promise<Response> {
    return fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "gpt-resp", stream: true, session_id: sessionId, ...body as object }),
    });
}

test("#9493 e2e: eg-on multipart [text,img,img] reaches upstream exactly once, parts in order", async () => {
    await withProxy(async (url, received) => {
        const response = await post(url, "e2e-9493-multipart", { input: multipartBody().input });
        assert.equal(response.status, 200);
        await response.text();
        const body = received[0] as { input: ResponseInputItem[] };
        assert.ok(body, "upstream request captured");
        const users = userItems(body.input);
        assert.equal(users.length, 1, "the client message must appear exactly once");
        const parts = contentParts(users[0]!);
        assert.deepEqual(parts.map(p => p.type), ["input_text", "input_image", "input_image"]);
        assert.match((parts[0] as { text: string }).text, /describe these two images/);
        assert.equal((parts[1] as { image_url: string }).image_url, IMG1);
        assert.equal((parts[2] as { image_url: string }).image_url, IMG2);
        assert.equal(imageParts(body.input).length, 2, "no phantom image copies");
    });
});

test("#9493 e2e: eg-on string input reaches upstream exactly once", async () => {
    await withProxy(async (url, received) => {
        const response = await post(url, "e2e-9493-string", { input: "hello there" });
        assert.equal(response.status, 200);
        await response.text();
        const body = received[0] as { input: ResponseInputItem[] };
        const users = userItems(body.input);
        assert.equal(users.length, 1, "a string input must not be sent twice");
        assert.match(JSON.stringify(users[0]!.content), /hello there/);
    });
});

test("#9493 e2e: eg-on multi-message turn keeps every item exactly once, in order", async () => {
    await withProxy(async (url, received) => {
        const response = await post(url, "e2e-9493-multi", {
            input: [
                { type: "message", role: "user", content: "first plain message" },
                { type: "message", role: "user", content: [
                    { type: "input_text", text: "look at this" },
                    { type: "input_image", image_url: IMG1 },
                ] },
                { type: "message", role: "assistant", content: "acknowledged" },
            ],
        });
        assert.equal(response.status, 200);
        await response.text();
        const body = received[0] as { input: ResponseInputItem[] };
        // the developer head item is injected by the wire assembly, not client input
        const messages = body.input.filter((item): item is MessageItem => item.type === "message" && item.role !== "developer");
        const shape = messages.map(item => `${item.role}:${Array.isArray(item.content) ? contentParts(item).map(p => p.type).join("+") : "text"}`);
        assert.deepEqual(shape, ["user:text", "user:input_text+input_image", "assistant:text"],
            "each client item exactly once, in order");
        assert.equal(imageParts(body.input).length, 1, "no phantom image copies");
    });
});

test("#9493 e2e: gate-off wire is the reference — multipart appears exactly once", async () => {
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "0";
    try {
        await withProxy(async (url, received) => {
            const response = await post(url, "e2e-9493-off", { input: multipartBody().input });
            assert.equal(response.status, 200);
            await response.text();
            const body = received[0] as { input: ResponseInputItem[] };
            const users = userItems(body.input);
            assert.equal(users.length, 1);
            const parts = contentParts(users[0]!);
            assert.deepEqual(parts.map(p => p.type), ["input_text", "input_image", "input_image"]);
            assert.equal((parts[1] as { image_url: string }).image_url, IMG1);
            assert.equal((parts[2] as { image_url: string }).image_url, IMG2);
            assert.equal(imageParts(body.input).length, 2);
        });
    } finally {
        delete process.env.BILI_ROLLOUT_EGRESS_PLANE;
    }
});

test("#9493 e2e: malformed image part (non-string image_url) — message survives on both planes", async () => {
    // A chat-style {url:...} image_url is malformed for the Responses API. The
    // kernel codec skips such parts (no core is produced for them), so the
    // slot reconciles over fewer ids than emitted parts. The wire rebuild must
    // still deliver the REST of the message: a split slot whose coreIds cannot
    // match would otherwise be dropped silently — losing the whole client
    // message (No-Fallback Discipline: loud, never silently less).
    const malformedImage = { type: "input_image", image_url: { url: IMG2 } } as unknown as ResponseContentPart;
    const input: ResponseInputItem[] = [{
        type: "message", role: "user",
        content: [
            { type: "input_text", text: "keep me" },
            { type: "input_image", image_url: IMG1 },
            malformedImage,
        ],
    }];
    const assertSurvived = (items: ResponseInputItem[]): void => {
        const users = userItems(items);
        assert.equal(users.length, 1, "the message must not be dropped");
        const parts = contentParts(users[0]!);
        assert.ok(parts.some(p => p.type === "input_text" && /keep me/.test((p as { text: string }).text)), "the text survives");
        assert.ok(parts.some(p => p.type === "input_image"), "the valid image survives");
    };
    await withProxy(async (url, received) => {
        const response = await post(url, "e2e-9493-malformed-on", { input });
        assert.equal(response.status, 200);
        await response.text();
        assertSurvived((received[0] as { input: ResponseInputItem[] }).input);
    });
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "0";
    try {
        await withProxy(async (url, received) => {
            const response = await post(url, "e2e-9493-malformed-off", { input });
            assert.equal(response.status, 200);
            await response.text();
            assertSurvived((received[0] as { input: ResponseInputItem[] }).input);
        });
    } finally {
        delete process.env.BILI_ROLLOUT_EGRESS_PLANE;
    }
});
