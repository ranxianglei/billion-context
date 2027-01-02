/**
 * #10119 N1 — an ANCHORED body against an EMPTY egress ledger was answered
 * with HTTP 400 `egress_discarded_body`:
 *
 *   incremental bootstrap: the body prefix was discarded by the streaming read
 *   and the ledger is empty — nothing to bootstrap from (fail closed, #9633)
 *
 * Mechanism: DiscardController (src/server/body-stream.ts) drops the
 * pre-anchor prefix because the incremental view seeds from the egress ledger
 * and parses only the anchor element + tail (#8991 bounded memory). With an
 * EMPTY ledger, egress-incremental routes the hit to assembleBootstrapView
 * (#9633), which must re-book the WHOLE conversation — including the prefix
 * the read already threw away. Real arrivals: a forked child inheriting the
 * parent's history + anchors on its FIRST turn (#9006 W1), a conversation
 * replayed after an operator reset / storage loss (#9496 F1), a cold start.
 * #9633 retired the size/identity activation gates, so EVERY qualifying body
 * streams (chunked or not) — the failure was not chunked-specific.
 *
 * Fix under test: the discard is gated on PROVABLE ledger recoverability
 * (`discardAllowed`, src/server/stream-discard-guard.ts) fed from the request
 * headers. Both directions are pinned here:
 *   - empty ledger  -> veto -> bytes retained -> bootstrap re-books -> 200;
 *   - booked ledger -> allow -> prefix discarded -> incremental append -> 200;
 *   - no anchor     -> never slides (unchanged);
 *   - no guard (the unit-level default) -> today's behavior, byte-identical;
 *   - blocked tag   -> still fail closed (null view / null probe / no
 *     materialize), #9633 hard fail untouched.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import http from "node:http";
import { once } from "node:events";
import { Readable } from "node:stream";
import { defaultConfig, acpTag, indexToRef } from "acp-kernel";
import { startServer } from "../src/server.ts";
import type { ProxyOptions } from "../src/config.ts";
import { _resetPluginStateForTest } from "../src/plugin.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { _resetSessionsForTest } from "../src/session.ts";
import { setLogCapture } from "../src/logger.ts";
import {
    streamReadBody,
    scanStreamed,
    probeStreamedBody,
    type DiscardSnapshot,
    type StreamedBody,
} from "../src/server/body-stream.ts";
import { discardAllowed, type DiscardGuardInput } from "../src/server/stream-discard-guard.ts";
import { renderAnchorTag } from "../src/server/egress-anchor.ts";
import { DiscardedBodyError, type IncrGate } from "../src/server/egress-incremental.ts";
import { LANE_TOKEN_MARKER } from "../src/claude-lane-token.ts";
import type { WireProtocol } from "../src/util.ts";

process.env.NODE_ENV = "test";
process.env.BILI_PERSIST_ZSTD = "0";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";

const NL = String.fromCharCode(10);
const Q = String.fromCharCode(34);
const MODEL = "gpt-test";
const PAD = "PREFIX-" + "x".repeat(1048576);

// Header keys live in constants: the roster includes this one, and building
// the objects from a variable keeps every id value out of a literal position.
const CONV_HEADER = "x-acp-session";
const SID_HEADER = "x-session-id";
const withConv = (value: string): Record<string, string> => ({ [CONV_HEADER]: value });
const ZCODE_PARENT = "p1";
const zcodeHeaders = (parent: string): Record<string, string> => ({
    "x-zcode-query-source": "project_memory_extract",
    "x-zcode-session-type": "other",
    "x-session-id": parent,
    "x-query-id": "q1",
});
const CLAUDE_SESSION = "x-claude-code-session-id";
const claudeHeaders = (extra: Record<string, string> = {}): Record<string, string> => ({ [CLAUDE_SESSION]: "a1", ...extra });

const resContent = (rid: number, text: string, tokens = 1): string =>
    acpTag(indexToRef(rid), tokens, "assistant", undefined, "res") + NL + text + renderAnchorTag(rid);

const openaiBody = (messages: unknown[], extra: Record<string, unknown> = {}): string =>
    JSON.stringify({ model: "test-model", ...extra, messages });

/** 1MiB+ lead element then an anchor inside a server-reply element: the same
 *  shape tests/egress-stream-discard.test.ts uses to force a slide. */
const discardBody = (): string => openaiBody([
    { role: "system", content: "SYS" },
    { role: "user", content: "x".repeat(1048576) },
    { role: "assistant", content: resContent(7, "world") },
    { role: "user", content: "third" },
]);

const chunkedReq = (body: string, headers: Record<string, string>, chunkSize = 65536): any => {
    const buf = Buffer.from(body, "utf8");
    const chunks: Buffer[] = [];
    for (let i = 0; i < buf.length; i += chunkSize) chunks.push(buf.subarray(i, Math.min(i + chunkSize, buf.length)));
    const req = Readable.from(chunks) as any;
    req.headers = headers;
    req.method = "POST";
    req.url = "/v1/chat/completions";
    return req;
};

const streamOnce = async (
    req: any,
    protocol: WireProtocol = "openai",
    guard?: (snapshot: DiscardSnapshot) => boolean,
): Promise<StreamedBody> => {
    const ac = new AbortController();
    return await streamReadBody(protocol, req, {
        decodingSignal: ac.signal,
        admission: { observe: () => { /* noop */ } },
        ...(guard !== undefined ? { discardGuard: guard } : {}),
    });
};

const baseGate = (over: Partial<IncrGate> = {}): IncrGate => ({
    protocol: "openai", pfOwned: false, responsesCompact: false, ...over,
});

const snapshotOf = (fields: Record<string, unknown>, elements: unknown[]): DiscardSnapshot => ({
    field: (name) => (Object.prototype.hasOwnProperty.call(fields, name) ? { value: fields[name] } : undefined),
    element: (index) => (index >= 0 && index < elements.length ? { value: elements[index] } : undefined),
    elementCount: elements.length,
});

const guardInput = (over: Partial<DiscardGuardInput> & { snapshot: DiscardSnapshot }): DiscardGuardInput => ({
    protocol: "openai",
    headers: {},
    sessionHeader: CONV_HEADER,
    subagentSplit: undefined,
    hasLedgerRows: () => true,
    ...over,
});

// ---------------------------------------------------------------- guard table

test("#10119 guard: header-provable session keys, veto when unprovable", () => {
    const empty = snapshotOf({}, []);

    // No header identity at all: the key would come from body fields / a
    // content fingerprint / prefix affinity — unprovable mid-stream => veto.
    assert.equal(discardAllowed(guardInput({ snapshot: empty })), false, "header-less body never discards");
    assert.equal(
        discardAllowed(guardInput({ snapshot: empty, headers: withConv("") })),
        false,
        "empty header value is not an identity",
    );

    // A booked header id allows; the same id on an unbooked ledger vetoes.
    assert.equal(discardAllowed(guardInput({ snapshot: empty, headers: withConv("s1") })), true, "booked header id allows");
    assert.equal(
        discardAllowed(guardInput({ snapshot: empty, headers: withConv("s1"), hasLedgerRows: () => false })),
        false,
        "empty ledger vetoes",
    );
    assert.equal(
        discardAllowed(guardInput({
            snapshot: empty,
            headers: { "x-conversation-id": "c2" },
            hasLedgerRows: (k) => k === "c2",
        })),
        true,
        "the client conversation header roster is honoured",
    );

    // Codex: the turn-metadata header wins the identity ladder whenever it
    // reports a non-root thread (root turns resolve through the legacy chain).
    const withMetadata = snapshotOf({ metadata: {} }, []);
    const codexHeaders = {
        "x-codex-turn-metadata": JSON.stringify({ thread_source: "subagent", thread_id: "t9" }),
        "thread-id": "t9",
    };
    assert.equal(
        discardAllowed(guardInput({
            protocol: "responses",
            snapshot: withMetadata,
            headers: codexHeaders,
            hasLedgerRows: (k) => k === "t9",
        })),
        true,
        "codex thread id keys the session",
    );
    assert.equal(
        discardAllowed(guardInput({
            protocol: "responses",
            snapshot: withMetadata,
            headers: codexHeaders,
            hasLedgerRows: () => false,
        })),
        false,
        "an unbooked codex thread vetoes",
    );
    // Evidence allowlist (Round #3): verified Codex Responses bodies carry only
    // `client_metadata` (no top-level `metadata` field), so an undecoded
    // metadata field with a provable codex turn id keeps the raw turn id —
    // still gated on hasLedgerRows(id).
    assert.equal(
        discardAllowed(guardInput({
            protocol: "responses",
            snapshot: empty,
            headers: codexHeaders,
            hasLedgerRows: (k) => k === "t9",
        })),
        true,
        "codex turn + undecoded metadata keeps sliding when booked",
    );
    assert.equal(
        discardAllowed(guardInput({
            protocol: "responses",
            snapshot: empty,
            headers: codexHeaders,
            hasLedgerRows: () => false,
        })),
        false,
        "codex turn + undecoded metadata + unbooked ledger vetoes",
    );

    // Codex ROOT turn (thread_source === "user"): codexTurnIdentity returns
    // undefined there, but the validated metadata/thread-id pair still marks a
    // codex body (no top-level metadata), so the raw session-id header stands.
    const codexRootHeaders = {
        "session-id": "s1",
        "thread-id": "t-root",
        "x-codex-turn-metadata": JSON.stringify({ thread_source: "user", thread_id: "t-root" }),
    };
    assert.equal(
        discardAllowed(guardInput({
            protocol: "responses",
            snapshot: empty,
            headers: codexRootHeaders,
            hasLedgerRows: (k) => k === "s1",
        })),
        true,
        "codex root turn + undecoded metadata keeps sliding when booked",
    );
    assert.equal(
        discardAllowed(guardInput({
            protocol: "responses",
            snapshot: empty,
            headers: codexRootHeaders,
            hasLedgerRows: () => false,
        })),
        false,
        "codex root turn + unbooked ledger vetoes",
    );
    assert.equal(
        discardAllowed(guardInput({
            protocol: "responses",
            snapshot: empty,
            headers: { ...codexRootHeaders, "thread-id": "other" },
            hasLedgerRows: () => true,
        })),
        false,
        "a mismatched thread-id pair is not a codex turn => veto",
    );

    // zcode project-memory aux lane: the aux key replaces the parent id.
    assert.equal(
        discardAllowed(guardInput({
            snapshot: empty,
            headers: zcodeHeaders(ZCODE_PARENT),
            hasLedgerRows: (k) => k === ZCODE_PARENT + "|aux:zcode-memory:q1",
        })),
        true,
        "zcode memory aux key",
    );
    assert.equal(
        discardAllowed(guardInput({
            snapshot: empty,
            headers: zcodeHeaders(ZCODE_PARENT),
            hasLedgerRows: (k) => k === ZCODE_PARENT,
        })),
        false,
        "the parent id is not the zcode aux key",
    );

    // Qoder side tasks / subagents (Round #2): metadata alone decides the lane —
    // `x-request-set-id` is NOT required. Undecoded metadata vetoes; decoded
    // metadata without a marker keeps the raw id.
    const parentOnly = { [CONV_HEADER]: "s1" };
    assert.equal(
        discardAllowed(guardInput({ protocol: "responses", snapshot: empty, headers: parentOnly, hasLedgerRows: () => true })),
        false,
        "a responses body with undecoded metadata vetoes even without x-request-set-id",
    );
    assert.equal(
        discardAllowed(guardInput({ protocol: "responses", snapshot: withMetadata, headers: parentOnly, hasLedgerRows: (k) => k === "s1" })),
        true,
        "decoded metadata without a side-task marker keeps the raw id",
    );
    assert.equal(
        discardAllowed(guardInput({
            protocol: "responses",
            snapshot: snapshotOf({ metadata: { business_type: "hook_prompt" } }, []),
            headers: parentOnly,
            hasLedgerRows: (k) => k === "s1",
        })),
        false,
        "hook_prompt lane: the booked parent is not the aux key",
    );
    assert.equal(
        discardAllowed(guardInput({
            protocol: "responses",
            snapshot: snapshotOf({ metadata: { business_type: "hook_prompt" } }, []),
            headers: parentOnly,
            hasLedgerRows: (k) => k === "s1|aux:qoder-hook_prompt",
        })),
        true,
        "hook_prompt lane booked -> allow",
    );
    assert.equal(
        discardAllowed(guardInput({
            protocol: "responses",
            snapshot: snapshotOf({ metadata: { business_type: "webfetch_summary", task_id: "t-42" } }, []),
            headers: parentOnly,
            hasLedgerRows: (k) => k === "s1|aux:qoder-webfetch_summary:t-42",
        })),
        true,
        "business_type task_id disambiguation",
    );
    assert.equal(
        discardAllowed(guardInput({
            protocol: "responses",
            snapshot: snapshotOf({ metadata: { sub_task: "agent_sub_explore" } }, []),
            headers: parentOnly,
            hasLedgerRows: (k) => k === "s1|sub:agent_sub_explore",
        })),
        true,
        "sub_task lane (no request-set-id) booked -> allow",
    );
    assert.equal(
        discardAllowed(guardInput({
            protocol: "responses",
            snapshot: snapshotOf({ metadata: { sub_task: "agent_sub_explore" } }, []),
            headers: parentOnly,
            hasLedgerRows: (k) => k === "s1",
        })),
        false,
        "sub_task lane: the booked parent is not the |sub: key",
    );
    assert.equal(
        discardAllowed(guardInput({
            protocol: "responses",
            snapshot: snapshotOf({ metadata: { sub_task: "agent_sub_explore" } }, []),
            headers: { [CONV_HEADER]: "s1", "x-request-set-id": "rs-1" },
            hasLedgerRows: (k) => k === "s1|sub:agent_sub_explore:rs-1",
        })),
        true,
        "x-request-set-id disambiguates the |sub: lane",
    );
    const qoderHeads = { [CONV_HEADER]: "s1", "x-request-set-id": "rs-1" };
    assert.equal(
        discardAllowed(guardInput({ protocol: "responses", snapshot: empty, headers: qoderHeads })),
        false,
        "x-request-set-id with undecoded metadata vetoes",
    );
    assert.equal(
        discardAllowed(guardInput({
            protocol: "responses",
            snapshot: snapshotOf({ metadata: { business_type: "prompt_suggestion" } }, []),
            headers: qoderHeads,
            hasLedgerRows: (k) => k === "s1|aux:qoder-prompt_suggestion",
        })),
        true,
        "decoded metadata resolves the qoder aux key",
    );
    assert.equal(
        discardAllowed(guardInput({
            protocol: "responses",
            snapshot: snapshotOf({ metadata: { business_type: "prompt_suggestion" } }, []),
            headers: qoderHeads,
            hasLedgerRows: (k) => k === "s1",
        })),
        false,
        "the raw id is not the qoder aux key",
    );

    // Claude subagent split (#970): the agent header + a decoded system block
    // decide the `|sub:` key; an undecoded system vetoes.
    const agentHeaders = claudeHeaders({
        "x-claude-code-agent-id": "agent7",
        "x-claude-code-request-class": "subagent",
    });
    assert.equal(
        discardAllowed(guardInput({
            protocol: "anthropic",
            snapshot: snapshotOf({ system: [{ type: "text", text: "You are Claude Code, Anthropic's official CLI." }] }, []),
            headers: agentHeaders,
            hasLedgerRows: (k) => k === "a1|sub:agent7",
        })),
        true,
        "claude |sub:<agent> key",
    );
    assert.equal(
        discardAllowed(guardInput({
            protocol: "anthropic",
            snapshot: snapshotOf({}, []),
            headers: agentHeaders,
            hasLedgerRows: (k) => k === "a1|sub:agent7",
        })),
        false,
        "undecoded system cannot rule out the split => veto",
    );
    assert.equal(
        discardAllowed(guardInput({
            protocol: "anthropic",
            snapshot: snapshotOf({}, [{ role: "user", content: "plain" }]),
            headers: agentHeaders,
            subagentSplit: false,
            hasLedgerRows: (k) => k === "a1",
        })),
        true,
        "subagentSplit=false keeps the raw id",
    );

    // Claude lane token (#5095): `<id>|sub:<fp>:t:<token>` vs the side-request
    // raw id — the token shape decides two live keys => veto.
    const laneHeaders = claudeHeaders();
    const laneUser = { role: "user", content: LANE_TOKEN_MARKER + "0123456789ab" };
    assert.equal(
        discardAllowed(guardInput({
            protocol: "anthropic",
            snapshot: snapshotOf({ system: [{ type: "text", text: "persona" }] }, [laneUser]),
            headers: laneHeaders,
        })),
        false,
        "a lane token makes the key unprovable mid-stream",
    );
    assert.equal(
        discardAllowed(guardInput({
            protocol: "anthropic",
            snapshot: snapshotOf({ system: [{ type: "text", text: "persona" }] }, [{ role: "user", content: "plain" }]),
            headers: laneHeaders,
            hasLedgerRows: (k) => k === "a1",
        })),
        true,
        "no lane token keeps the raw id",
    );
    assert.equal(
        discardAllowed(guardInput({
            protocol: "anthropic",
            snapshot: snapshotOf({ system: [{ type: "text", text: "persona" }] }, []),
            headers: laneHeaders,
        })),
        false,
        "a not-yet-decoded first user message vetoes",
    );
});

// ------------------------------------------------- discard plumbing (unit)

test("#10119 stream discard: default (no guard) still slides; allow slides; veto retains whole", async () => {
    const bodyStr = discardBody();
    const headers = withConv("s1");

    // Reverse direction: the unit-level default is byte-identical to before
    // (#8991) — this is what tests/egress-stream-discard.test.ts pins too.
    const noGuard = await streamOnce(chunkedReq(bodyStr, headers));
    assert.equal(noGuard.body.discardedBody === true, true, "no guard => today's behavior (discard)");
    assert.ok(noGuard.residentBytes < noGuard.decompressedBytes / 2, "bounded memory preserved");
    noGuard.dispose();

    // A veto skips the slide; bytes stay resident (bounded memory degrades to
    // full retention for THIS request only, never a 400).
    const vetoed = await streamOnce(chunkedReq(bodyStr, headers), "openai", () => false);
    assert.equal(vetoed.body.discardedBody === true, false, "veto keeps the whole body");
    assert.ok(vetoed.residentBytes >= vetoed.decompressedBytes, "nothing was dropped");
    assert.ok((await vetoed.body.fullText()).length > 0, "full text is still readable");
    vetoed.dispose();

    // The real guard would ALLOW here (header id s1 + booked ledger) and the
    // discard must still engage.
    const allowed = await streamOnce(
        chunkedReq(bodyStr, headers),
        "openai",
        (snapshot) => discardAllowed(guardInput({ snapshot, headers, hasLedgerRows: (k) => k === "s1" })),
    );
    assert.equal(allowed.body.discardedBody === true, true, "booked ledger => discard engages");
    assert.ok(allowed.residentBytes < allowed.decompressedBytes / 2, "bounded memory preserved");
    allowed.dispose();
});

test("#10119 permit-list is not over-broad: an unbooked ledger vetoes the real guard", async () => {
    const bodyStr = discardBody();
    const headers = withConv("s1");
    const streamed = await streamOnce(
        chunkedReq(bodyStr, headers),
        "openai",
        (snapshot) => discardAllowed(guardInput({ snapshot, headers, hasLedgerRows: () => false })),
    );
    assert.equal(streamed.body.discardedBody === true, false, "empty ledger => nothing is dropped");
    streamed.dispose();
});

test("#10119 an anchor-less body never slides, guard or not", async () => {
    const bodyStr = openaiBody([
        { role: "system", content: "SYS" },
        { role: "user", content: "x".repeat(1048576) },
        { role: "user", content: "third" },
    ]);
    const streamed = await streamOnce(chunkedReq(bodyStr, withConv("s1")), "openai", () => true);
    assert.equal(streamed.body.discardedBody === true, false, "no anchor => no slide");
    streamed.dispose();
});

test("#10119 fail-closed is untouched: a blocked tag still nulls view and probe", async () => {
    const junk = "<bili-anchor rid=" + Q + "7" + Q + "y".repeat(9000);
    const bodyStr = openaiBody([
        { role: "system", content: "SYS" },
        { role: "user", content: "x".repeat(1048576) },
        { role: "assistant", content: resContent(7, "world") },
        { role: "user", content: junk },
        { role: "user", content: "third" },
    ]);
    const streamed = await streamOnce(chunkedReq(bodyStr, withConv("s1")), "openai", () => true);
    assert.equal(streamed.body.discardedBody === true, true, "the slide happened before the blocked candidate");
    const scan = scanStreamed(streamed);
    assert.equal(scan.view, null, "blocked candidate nulls the view");
    assert.equal(probeStreamedBody(scan, streamed, "openai", baseGate()), null, "probe null => #9633 path unchanged");
    await assert.rejects(streamed.body.materialize(), DiscardedBodyError, "materialize still fails closed");
    streamed.dispose();
});

// ------------------------------------------------------------- e2e (real server)

test("#10119 e2e: anchored body + empty ledger streams to 200; booked ledger keeps discarding", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-10119-test-"));
    for (const key of ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"]) process.env[key] = dir;
    process.env.BILI_CONFIG_FILE = path.join(dir, "no-config.json");
    process.env.BILI_STORAGE_UNIFIED = "full";
    process.env.BILI_TEST_FORCE_FULL_DDL = "1";
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";

    const logLines: Array<{ level: string; msg: string }> = [];
    setLogCapture((level, msg) => logLines.push({ level, msg }));
    setRegistryForTest({});
    const store = new SessionStore({ dir: path.join(dir, "sessions"), enabled: true, debounceMs: 15 });
    _setStoreForTest(store);
    const st = store.egressOpLogStore();
    assert.ok(st, "unified egress op-log store present");

    let upstreamCalls = 0;
    const upstream = http.createServer((req, res) => {
        req.on("data", () => { /* drain */ });
        req.on("end", () => {
            upstreamCalls += 1;
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({
                id: "resp_1", object: "response", model: MODEL,
                output: [{ id: "msg_1", type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }],
                usage: { input_tokens: 10, output_tokens: 3, total_tokens: 13 },
            }));
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamUrl = "http://127.0.0.1:" + (upstream.address() as { port: number }).port;

    _resetSessionsForTest();
    _resetPluginStateForTest();
    const proxy = await startServer({
        port: 0, host: "127.0.0.1", upstream: upstreamUrl,
        routes: { [upstreamUrl]: { models: { [MODEL]: { context: 400000 } } } },
        modelContextLimit: 400000,
        kernelConfig: defaultConfig(400000),
        compress: {
            injectTool: false, injectNudge: false,
            preserveRecentMessages: 1, preserveRecentTokens: 0, minCompressRangeChars: 100,
        },
        promptCache: { routing: "auto" },
        sessionHeader: CONV_HEADER,
        log: false, debug: false, passthrough: false, autoUpdate: false,
        compat: { roles: {} }, streamErrorShape: "protocol", passthroughSource: null,
        autoRestartOnUpdate: false, updateTag: "latest", advisoryCheck: false,
        releaseNotesCheck: false, mitm: { enabled: false, domains: [] },
    } as ProxyOptions);
    await once(proxy, "listening");
    const proxyPort = (proxy.address() as { port: number }).port;

    const anchoredBody = (convId: string, tails: string[]): string =>
        JSON.stringify({
            model: MODEL, stream: false,
            input: [
                { role: "user", content: PAD },
                { role: "assistant", content: resContent(2, "world") },
                ...tails.map((text) => ({ role: "user", content: text })),
            ],
        });

    const postChunked = async (body: string, convId: string): Promise<{ status: number; text: string }> => {
        const buf = Buffer.from(body, "utf8");
        return await new Promise((resolve, reject) => {
            const req = http.request({
                host: "127.0.0.1", port: proxyPort, path: "/v1/responses", method: "POST",
                headers: { "content-type": "application/json", [CONV_HEADER]: convId },
            }, (res) => {
                const chunks: Buffer[] = [];
                res.on("data", (c: Buffer) => chunks.push(c));
                res.on("end", () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }));
            });
            req.on("error", reject);
            let i = 0;
            const step = (): void => {
                if (i >= buf.length) { req.end(); return; }
                req.write(buf.subarray(i, Math.min(i + 4096, buf.length)));
                i += 4096;
                setImmediate(step);
            };
            step();
        });
    };

    const postPlain = async (body: string, convId: string): Promise<{ status: number; text: string }> => {
        const res = await fetch("http://127.0.0.1:" + proxyPort + "/v1/responses", {
            method: "POST",
            headers: { "content-type": "application/json", [CONV_HEADER]: convId },
            body,
        });
        return { status: res.status, text: await res.text() };
    };

    const discardedFaults = (): string[] => logLines
        .filter((line) => /discarded-body|incremental bootstrap/i.test(line.msg))
        .map((line) => line.msg);

    try {
        // T1: EMPTY ledger, chunked 4KiB writes — the reported shape. Before
        // the fix this was 400 `egress_discarded_body` with zero upstream
        // calls; now the prefix is retained and the bootstrap re-books it.
        const convA = "s-10119-chunked";
        assert.equal(st.egressStateMaxSeq(convA), 0, "empty ledger precondition");
        const r1 = await postChunked(anchoredBody(convA, ["tail question"]), convA);
        assert.equal(r1.status, 200, "empty ledger + anchored chunked body must succeed: " + r1.text.slice(0, 300));
        assert.equal(upstreamCalls, 1, "the request reached upstream");
        assert.ok(!r1.text.includes("egress_discarded_body"), "no discarded-body fault in the body");
        assert.deepEqual(discardedFaults(), [], "no discarded-body fault logged");

        // T1b: the same shape with a Content-Length body (no chunking) — #9633
        // retired the size gate, so the streaming read applies here too.
        const convB = "s-10119-plain";
        assert.equal(st.egressStateMaxSeq(convB), 0, "empty ledger precondition");
        const r1b = await postPlain(anchoredBody(convB, ["tail question"]), convB);
        assert.equal(r1b.status, 200, "empty ledger + plain body must succeed: " + r1b.text.slice(0, 300));
        assert.equal(upstreamCalls, 2, "the request reached upstream");
        assert.deepEqual(discardedFaults(), [], "no discarded-body fault logged");

        // T2: the ledger is now booked for convA, so the incremental path owns
        // this resend and the prefix IS discarded (bounded memory unchanged).
        assert.ok(st.egressStateMaxSeq(convA) > 0, "T1 booked the ledger");
        const r2 = await postPlain(anchoredBody(convA, ["tail question", "second question"]), convA);
        assert.equal(r2.status, 200, "booked ledger + anchored resend must succeed: " + r2.text.slice(0, 300));
        assert.equal(upstreamCalls, 3, "the resend reached upstream");
        assert.deepEqual(discardedFaults(), [], "still no discarded-body fault");
    } finally {
        store.cancelAll();
        proxy.close();
        proxy.closeIdleConnections?.();
        upstream.close();
        upstream.closeIdleConnections?.();
    }
});

// ------------------------------------------------- Round #2: qoder lane gate

test("#10119 R2 unit: responses discard needs decoded metadata; a later metadata field vetoes", async () => {
    const input = [
        { role: "user", content: PAD },
        { role: "assistant", content: resContent(2, "world") },
        { role: "user", content: "tail" },
    ];
    const metadataFirst = (metadata: unknown): string =>
        JSON.stringify({ model: MODEL, stream: false, metadata, input });
    const metadataLast = (metadata: unknown): string => {
        const head = JSON.stringify({ model: MODEL, stream: false, input });
        // A filler field keeps metadata more than one 64KiB chunk past the
        // anchor element so it is still undecoded when the element closes.
        const filler = ",\"filler\":\"" + "y".repeat(200000) + "\"";
        return head.slice(0, -1) + filler + "," + JSON.stringify("metadata") + ":" + JSON.stringify(metadata) + "}";
    };
    const headers = { [SID_HEADER]: "s1" };
    const realGuard = (ledger: (k: string) => boolean) => (snapshot: DiscardSnapshot): boolean =>
        discardAllowed(guardInput({ protocol: "responses", snapshot, headers, hasLedgerRows: ledger }));

    // metadata decoded before the anchor + booked raw id => discard engages.
    const booked = await streamOnce(chunkedReq(metadataFirst({}), headers), "responses", realGuard((k) => k === "s1"));
    assert.equal(booked.body.discardedBody === true, true, "booked raw id with decoded metadata discards");
    assert.ok(booked.residentBytes < booked.decompressedBytes / 2, "bounded memory preserved for responses");
    booked.dispose();

    // Same body with metadata AFTER the input array: undecoded at slide time => veto.
    const vetoed = await streamOnce(chunkedReq(metadataLast({}), headers), "responses", realGuard((k) => k === "s1"));
    assert.equal(vetoed.body.discardedBody === true, false, "undecoded metadata vetoes the slide");
    assert.ok(vetoed.residentBytes >= vetoed.decompressedBytes, "nothing was dropped");
    vetoed.dispose();

    // Qoder side-task metadata: the raw id being booked is NOT enough.
    const childVeto = await streamOnce(
        chunkedReq(metadataFirst({ business_type: "hook_prompt" }), headers),
        "responses",
        realGuard((k) => k === "s1"),
    );
    assert.equal(childVeto.body.discardedBody === true, false, "booked parent but empty qoder child lane vetoes");
    childVeto.dispose();

    const childBooked = await streamOnce(
        chunkedReq(metadataFirst({ business_type: "hook_prompt" }), headers),
        "responses",
        realGuard((k) => k === "s1|aux:qoder-hook_prompt"),
    );
    assert.equal(childBooked.body.discardedBody === true, true, "booked child lane discards");
    childBooked.dispose();
});

test("#10119 R3 unit: codex turn body without top-level metadata keeps #8991 sliding", async () => {
    // Real codex Responses bodies carry only `client_metadata` — no top-level
    // `metadata`. The evidence allowlist keys them off the provable codex turn
    // id, so a booked codex thread still discards while generic responses
    // bodies without metadata keep vetoing.
    const input = [
        { role: "user", content: PAD },
        { role: "assistant", content: resContent(2, "world") },
        { role: "user", content: "tail" },
    ];
    const codexBody = JSON.stringify({ model: MODEL, stream: false, client_metadata: { a: 1 }, input });
    const codexHeaders = {
        "x-codex-turn-metadata": JSON.stringify({ thread_source: "subagent", thread_id: "t9" }),
        "thread-id": "t9",
    };
    const codexGuard = (ledger: (k: string) => boolean) => (snapshot: DiscardSnapshot): boolean =>
        discardAllowed(guardInput({ protocol: "responses", snapshot, headers: codexHeaders, hasLedgerRows: ledger }));

    const booked = await streamOnce(chunkedReq(codexBody, codexHeaders), "responses", codexGuard((k) => k === "t9"));
    assert.equal(booked.body.discardedBody === true, true, "booked codex thread discards without metadata");
    assert.ok(booked.residentBytes < booked.decompressedBytes / 2, "#8991 bounded memory restored for codex");
    booked.dispose();

    const unbooked = await streamOnce(chunkedReq(codexBody, codexHeaders), "responses", codexGuard(() => false));
    assert.equal(unbooked.body.discardedBody === true, false, "unbooked codex thread retains the whole body");
    assert.ok(unbooked.residentBytes >= unbooked.decompressedBytes, "nothing was dropped");
    unbooked.dispose();

    // Same body without the codex turn pair: generic responses + missing
    // metadata stays a veto.
    const genericHeaders = { [SID_HEADER]: "s1" };
    const generic = await streamOnce(
        chunkedReq(codexBody, genericHeaders),
        "responses",
        (snapshot) => discardAllowed(guardInput({
            protocol: "responses", snapshot, headers: genericHeaders, hasLedgerRows: () => true,
        })),
    );
    assert.equal(generic.body.discardedBody === true, false, "generic responses without metadata vetoes");
    generic.dispose();
});

test("#10119 R4 unit: codex root turn body (thread_source=user, no metadata) keeps sliding when booked", async () => {
    const input = [
        { role: "user", content: PAD },
        { role: "assistant", content: resContent(2, "world") },
        { role: "user", content: "tail" },
    ];
    const rootBody = JSON.stringify({ model: MODEL, stream: false, client_metadata: { a: 1 }, input });
    const rootHeaders = {
        "session-id": "s-root",
        "thread-id": "t-root",
        "x-codex-turn-metadata": JSON.stringify({ thread_source: "user", thread_id: "t-root" }),
    };
    const rootGuard = (ledger: (k: string) => boolean) => (snapshot: DiscardSnapshot): boolean =>
        discardAllowed(guardInput({ protocol: "responses", snapshot, headers: rootHeaders, hasLedgerRows: ledger }));

    const booked = await streamOnce(chunkedReq(rootBody, rootHeaders), "responses", rootGuard((k) => k === "s-root"));
    assert.equal(booked.body.discardedBody === true, true, "booked codex root thread discards without metadata");
    assert.ok(booked.residentBytes < booked.decompressedBytes / 2, "#8991 bounded memory restored for codex root");
    booked.dispose();

    const unbooked = await streamOnce(chunkedReq(rootBody, rootHeaders), "responses", rootGuard(() => false));
    assert.equal(unbooked.body.discardedBody === true, false, "unbooked codex root thread retains the whole body");
    assert.ok(unbooked.residentBytes >= unbooked.decompressedBytes, "nothing was dropped");
    unbooked.dispose();
});

test("#10119 R2 e2e: qoder metadata lane (no x-request-set-id) on a booked parent streams to 200", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-10119-r2-"));
    for (const key of ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"]) process.env[key] = dir;
    process.env.BILI_CONFIG_FILE = path.join(dir, "no-config.json");
    process.env.BILI_STORAGE_UNIFIED = "full";
    process.env.BILI_TEST_FORCE_FULL_DDL = "1";
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";

    const logLines: Array<{ level: string; msg: string }> = [];
    setLogCapture((level, msg) => logLines.push({ level, msg }));
    setRegistryForTest({});
    const store = new SessionStore({ dir: path.join(dir, "sessions"), enabled: true, debounceMs: 15 });
    _setStoreForTest(store);
    const st = store.egressOpLogStore();
    assert.ok(st, "unified egress op-log store present");

    let upstreamCalls = 0;
    const upstream = http.createServer((req, res) => {
        req.on("data", () => { /* drain */ });
        req.on("end", () => {
            upstreamCalls += 1;
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({
                id: "resp_1", object: "response", model: MODEL,
                output: [{ id: "msg_1", type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }],
                usage: { input_tokens: 10, output_tokens: 3, total_tokens: 13 },
            }));
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamUrl = "http://127.0.0.1:" + (upstream.address() as { port: number }).port;

    _resetSessionsForTest();
    _resetPluginStateForTest();
    const proxy = await startServer({
        port: 0, host: "127.0.0.1", upstream: upstreamUrl,
        routes: { [upstreamUrl]: { models: { [MODEL]: { context: 400000 } } } },
        modelContextLimit: 400000,
        kernelConfig: defaultConfig(400000),
        compress: {
            injectTool: false, injectNudge: false,
            preserveRecentMessages: 1, preserveRecentTokens: 0, minCompressRangeChars: 100,
        },
        promptCache: { routing: "auto" },
        sessionHeader: CONV_HEADER,
        log: false, debug: false, passthrough: false, autoUpdate: false,
        compat: { roles: {} }, streamErrorShape: "protocol", passthroughSource: null,
        autoRestartOnUpdate: false, updateTag: "latest", advisoryCheck: false,
        releaseNotesCheck: false, mitm: { enabled: false, domains: [] },
    } as ProxyOptions);
    await once(proxy, "listening");
    const proxyPort = (proxy.address() as { port: number }).port;

    const anchoredBody = (metadata?: unknown): string => JSON.stringify({
        model: MODEL, stream: false,
        ...(metadata === undefined ? {} : { metadata }),
        input: [
            { role: "user", content: PAD },
            { role: "assistant", content: resContent(2, "world") },
            { role: "user", content: "tail question" },
        ],
    });

    const postChunked = async (body: string, headers: Record<string, string>): Promise<{ status: number; text: string }> => {
        const buf = Buffer.from(body, "utf8");
        return await new Promise((resolve, reject) => {
            const req = http.request({
                host: "127.0.0.1", port: proxyPort, path: "/v1/responses", method: "POST",
                headers: { "content-type": "application/json", ...headers },
            }, (res) => {
                const chunks: Buffer[] = [];
                res.on("data", (c: Buffer) => chunks.push(c));
                res.on("end", () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }));
            });
            req.on("error", reject);
            let i = 0;
            const step = (): void => {
                if (i >= buf.length) { req.end(); return; }
                req.write(buf.subarray(i, Math.min(i + 4096, buf.length)));
                i += 4096;
                setImmediate(step);
            };
            step();
        });
    };

    const discardedFaults = (): string[] => logLines
        .filter((line) => /discarded-body|incremental bootstrap/i.test(line.msg))
        .map((line) => line.msg);

    try {
        const parent = "q-main";
        const parentHeaders = { [SID_HEADER]: parent };
        const hookKey = parent + "|aux:qoder-hook_prompt";
        const subKey = parent + "|sub:agent_sub_explore";

        // T1: book the parent conversation (plain anchored turn, empty ledger).
        const r1 = await postChunked(anchoredBody({}), parentHeaders);
        assert.equal(r1.status, 200, "parent turn must succeed: " + r1.text.slice(0, 300));
        assert.equal(upstreamCalls, 1, "parent request reached upstream");
        assert.ok(st.egressStateMaxSeq(parent) > 0, "parent ledger booked");
        assert.equal(st.egressStateMaxSeq(hookKey), 0, "hook_prompt child lane still empty");
        assert.equal(st.egressStateMaxSeq(subKey), 0, "sub_task child lane still empty");

        // T2: Qoder side task — same parent header, NO x-request-set-id,
        // metadata.business_type=hook_prompt, anchored body. Before the Round #2
        // fix the guard saw only the booked raw id and slid -> child bootstrap 400.
        const r2 = await postChunked(anchoredBody({ business_type: "hook_prompt" }), parentHeaders);
        assert.equal(r2.status, 200, "hook_prompt side task must succeed: " + r2.text.slice(0, 300));
        assert.equal(upstreamCalls, 2, "side task reached upstream");
        assert.ok(!r2.text.includes("egress_discarded_body"), "no discarded-body fault in the body");
        assert.deepEqual(discardedFaults(), [], "no discarded-body fault logged");
        assert.ok(st.egressStateMaxSeq(hookKey) > 0, "hook_prompt child lane booked");

        // T3: Qoder subagent — metadata.sub_task=agent_sub_explore, no header.
        const r3 = await postChunked(anchoredBody({ sub_task: "agent_sub_explore" }), parentHeaders);
        assert.equal(r3.status, 200, "sub_task lane must succeed: " + r3.text.slice(0, 300));
        assert.equal(upstreamCalls, 3, "sub_task request reached upstream");
        assert.deepEqual(discardedFaults(), [], "still no discarded-body fault");
        assert.ok(st.egressStateMaxSeq(subKey) > 0, "sub_task child lane booked");
    } finally {
        store.cancelAll();
        proxy.close();
        proxy.closeIdleConnections?.();
        upstream.close();
        upstream.closeIdleConnections?.();
    }
});
