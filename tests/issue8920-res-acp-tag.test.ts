/**
 * #8920 — the res response carries the record-time acp tag back to the client.
 *
 * #8915 needs the client to position messages by rid instead of branch length.
 * The prerequisite is that the client can read each message's rid off the
 * response. The server already mints an acp tag per message at RECORD time
 * (stampEgressOpCitations — tag rid == flow-row rid), but #8751/#8759 retired
 * the serve-time wire stamp, so the res went out as raw model output with no
 * rid. This pins the fix: the tag is EXTRACTED from the stamped flow-table bytes
 * (never recomputed — no serve-time re-stamp) and prepended VERBATIM at the head
 * of the reply content on both res paths — the non-streaming JSON path (the
 * relay splices it into the protocol's text content) and the streaming path (the
 * compress loop buffers the turn and flushes the tag ahead of the first text
 * chunk). Per the owner's decision the tag rides in the content, not a side
 * field; the host strips it when rendering.
 *
 * Source rule: literal <acp / </acp> are written as \x3c / \x3e escapes.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createCore, createInitialState } from "acp-kernel";
import type { Config, CoreMessage } from "acp-kernel";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import {
    recordEgressTurn,
    recordEgressGenerationOrphan,
    recordEgressGenerationOrphanEx,
    LEADING_ACP_TAG_RE,
    type EgressOpLogStore,
    type EgressSourceMsg,
} from "../src/storage/egress-record.ts";
import { openSqliteDatabase } from "../src/storage/driver.ts";
import { createSession } from "../src/session.ts";
import type { Session } from "../src/session.ts";
import { createHandoffReply } from "../src/server/handoff-response.ts";
import { prependAcpTagToWire } from "../src/server/acp-tag-wire.ts";
import { runCompressLoop, createOpenaiAdapter } from "../src/loop/index.ts";
import { buildCompressSystemPrompt } from "../src/compress-tool.ts";

process.env.BILI_PERSIST_ZSTD = "0";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-issue8920-res-acp-tag-"));
process.env.BILI_CONFIG_FILE = path.join(dir, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_TEST_FORCE_FULL_DDL = "1";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";

setRegistryForTest({});
const stores: SessionStore[] = [];
function openStore(): EgressOpLogStore {
    const s = new SessionStore({ dir: path.join(dir, "sessions"), enabled: true, debounceMs: 15 });
    stores.push(s);
    _setStoreForTest(s);
    const st = s.egressOpLogStore();
    assert.ok(st, "unified egress op-log store present");
    return st;
}
const dbOf = (st: EgressOpLogStore) => (st as unknown as { db: ReturnType<typeof openSqliteDatabase>["db"] }).db;

const M = (id: string, text: string, role: "user" | "assistant" | "tool" = "user", contentType = "text") =>
    ({ id, role, contentType, text }) as EgressSourceMsg;
const orphan = (id: string, text: string, role: "assistant" = "assistant") =>
    ({ ...M(id, text, role), orphan: true }) as EgressSourceMsg;
const H = (n: number) => `h_${n.toString(16).padStart(16, "0")}`;
let now = 1_000;
function turn(st: EgressOpLogStore, sid: string, msgs: EgressSourceMsg[], opts: { systemText?: string; armed?: boolean } = {}): void {
    recordEgressTurn({
        store: st,
        sessionId: sid,
        prev: st.egressStateView(sid),
        baseSeq: st.egressStateMaxSeq(sid),
        conversation: msgs,
        systemText: opts.systemText ?? "SYS",
        nowMs: (now += 1_000),
        armed: opts.armed ?? false,
    });
}
const flowRows = (st: EgressOpLogStore, sid: string) =>
    dbOf(st)
        .prepare("SELECT op_seq, row_type, rid, msgid, bytes FROM egress_flow WHERE session_id = ? ORDER BY op_seq")
        .all(sid) as Array<{ op_seq: number; row_type: string; rid: number; msgid: string; bytes: string }>;

/** The rid declared by an acp TAG string (not bytes): `<acp ...>m00007</acp>` → 7. */
function tagRid(tag: string): number | null {
    const m = LEADING_ACP_TAG_RE.exec(tag);
    if (m === null) return null;
    const mm = /^m0*(\d{1,7})$/.exec(m[1].trim().toLowerCase());
    return mm === null ? null : Number(mm[1]);
}

// A representative record-time tag, written with \x3c/\x3e escapes per the source rule.
const CITATION = '\x3cacp tokens="42" type="text"\x3em00007\x3c/acp\x3e';

// --- record path: the tag is extracted from the stamped bytes, not recomputed ----

test("#8920-1: recordEgressGenerationOrphanEx returns the minted rid AND the record-time tag from the stamped bytes", () => {
    const st = openStore();
    const sid = "s-8920-ex";
    turn(st, sid, [M("u1", "q")]);
    const recorded = recordEgressGenerationOrphanEx({
        store: st,
        sessionId: sid,
        message: orphan(H(9), "the answer"),
        nowMs: (now += 1_000),
    });
    assert.ok(recorded !== null, "the orphan was recorded");
    assert.ok(recorded.rid > 0, `a rid was minted, got ${recorded.rid}`);
    assert.ok(recorded.tag !== null, "the record-time tag was extracted");
    // The tag is a full leading acp tag whose declared rid equals the minted rid.
    assert.match(recorded.tag!, LEADING_ACP_TAG_RE, "the tag is a full leading acp tag");
    assert.equal(tagRid(recorded.tag!), recorded.rid, "the tag's rid equals the minted rid");
    // And it is byte-identical to the tag stamped into the persisted flow row.
    const row = flowRows(st, sid).find((r) => r.row_type === "I" && r.msgid === "" && r.rid === recorded.rid);
    assert.ok(row !== undefined, `the orphan row (empty msgid, rid ${recorded.rid}) landed`);
    const rowText = JSON.parse(row!.bytes).text as string;
    assert.ok(rowText.startsWith(recorded.tag!), `the row's text starts with the extracted tag:\n${rowText.slice(0, 160)}`);
});

test("#8920-3: recordEgressGenerationOrphan (wrapper) still returns number | null — the #8759/#8856 API is intact", () => {
    const st = openStore();
    const sid = "s-8920-wrapper";
    turn(st, sid, [M("u1", "q")]);
    const rid = recordEgressGenerationOrphan({
        store: st,
        sessionId: sid,
        message: orphan(H(9), "the answer"),
        nowMs: (now += 1_000),
    });
    assert.equal(typeof rid, "number", "the wrapper still returns a number");
    assert.ok((rid as number) > 0, `a positive rid, got ${rid}`);
});

// --- end-to-end through reply.save(): citation() is what both res paths consume ---

test("#8920-2: reply.save() captures the record-time tag; citation() surfaces it for the res wire", () => {
    const st = openStore();
    const sid = "s-8920-citation";
    const session = createSession(sid);
    session.stats.requests = 1;
    turn(st, sid, [M(H(5), "q")]);
    const reply = createHandoffReply(session);
    assert.equal(reply.citation(), null, "citation() is null before save()");
    reply.append("0", "text", "the answer");
    const captureRid = reply.save();
    assert.ok(typeof captureRid === "number" && captureRid > 0, `save() returns the capture rid, got ${captureRid}`);
    const tag = reply.citation();
    assert.ok(tag !== null, "citation() returns the tag after save()");
    assert.equal(tagRid(tag!), captureRid, "the citation tag's rid equals save()'s capture rid");
    // The tag is the one stamped into the recorded flow row (byte-identical).
    const row = flowRows(st, sid).find((r) => r.row_type === "I" && r.rid === captureRid);
    assert.ok(row !== undefined, `the recorded row (rid ${captureRid}) landed`);
    const rowText = JSON.parse(row!.bytes).text as string;
    assert.ok(rowText.startsWith(tag!), `the recorded row's text starts with citation()'s tag:\n${rowText.slice(0, 160)}`);
});

// --- JSON wire: the tag is spliced onto the head of the protocol's text content ---

test("#8920-4: prependAcpTagToWire splices the tag onto the head of the content (every protocol)", () => {
    // openai — string content
    {
        const json = { choices: [{ message: { role: "assistant", content: "Hello" } }] };
        prependAcpTagToWire(json, "openai", CITATION);
        assert.equal((json.choices[0].message as { content: string }).content, CITATION + "Hello");
    }
    // openai — array content (first text part)
    {
        const json = { choices: [{ message: { role: "assistant", content: [{ type: "text", text: "Hi" }] } }] };
        prependAcpTagToWire(json, "openai", CITATION);
        const parts = json.choices[0].message.content as Array<{ type: string; text: string }>;
        assert.equal(parts[0].text, CITATION + "Hi");
    }
    // anthropic — content[] blocks
    {
        const json = { role: "assistant", content: [{ type: "text", text: "Bonjour" }] };
        prependAcpTagToWire(json, "anthropic", CITATION);
        assert.equal((json.content[0] as { text: string }).text, CITATION + "Bonjour");
    }
    // responses — output[] items with output_text
    {
        const json = { output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Salut" }] }] };
        prependAcpTagToWire(json, "responses", CITATION);
        assert.equal(((json.output[0] as { content: Array<{ text: string }> }).content[0]).text, CITATION + "Salut");
    }
    // google — candidates[0].content.parts[]
    {
        const json = { candidates: [{ content: { role: "model", parts: [{ text: "Hola" }] } }] };
        prependAcpTagToWire(json, "google", CITATION);
        assert.equal(((json.candidates[0] as { content: { parts: Array<{ text: string }> } }).content.parts[0]).text, CITATION + "Hola");
    }
    // missing field → no-op (does not throw, does not corrupt)
    {
        const json = { choices: [] };
        prependAcpTagToWire(json, "openai", CITATION);
        assert.deepEqual(json, { choices: [] });
    }
});

// --- streaming wire: the loop buffers the turn and flushes the tag ahead of text --

type MockReply = ReturnType<typeof createHandoffReply>;

function makeCtx(id: string, reply: MockReply | undefined): {
    core: ReturnType<typeof createCore>;
    config: Config;
    messages: CoreMessage[];
    session: Session;
    log: (m: string) => void;
    reply: MockReply | undefined;
} {
    return {
        core: createCore(),
        config: { modelContextLimit: 200000 } as Config,
        messages: [],
        session: {
            id,
            meta: {},
            stats: { requests: 0, tokensSaved: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, cacheSamples: 0, lastInputTokens: 0, contextTokens: 0, compressCreditTokens: 0, retrieveCalls: 0, retrieveHits: 0, retrieveMisses: 0, storedBytes: 0, storeBytesSaved: 0, rangeRestores: 0 },
            metadata: {},
            state: createInitialState(),
            createdAt: Date.now(),
            lastSeen: Date.now(),
            blockContents: new Map(),
            inFlight: 0,
            persisted: false,
            pendingRetrievals: [],
        },
        log: () => {},
        reply,
    };
}

/** A minimal openai-wire SSE stream: role chunk, one content delta, finish, [DONE]. */
function openaiSse(text: string): ReadableStream<Uint8Array> {
    const frame = (obj: unknown) => `data: ${JSON.stringify(obj)}\n\n`;
    const sse = [
        frame({ id: "c1", object: "chat.completion.chunk", created: 1, model: "gpt", choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] }),
        frame({ id: "c1", object: "chat.completion.chunk", created: 1, model: "gpt", choices: [{ index: 0, delta: { content: text }, finish_reason: null }] }),
        frame({ id: "c1", object: "chat.completion.chunk", created: 1, model: "gpt", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 1 } }),
        `data: [DONE]\n\n`,
    ].join("");
    return new Response(sse, { status: 200 }).body!;
}

async function drainStream(ctx: ReturnType<typeof makeCtx>, text: string): Promise<string> {
    const chunks: Buffer[] = [];
    for await (const chunk of runCompressLoop(openaiSse(text), ctx, { model: "gpt", messages: [], stream: true }, { url: "http://mock", headers: {} }, createOpenaiAdapter({ model: "gpt" }), buildCompressSystemPrompt())) {
        chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString("utf8");
}

test("#8920-5: streaming — the record-time tag is flushed ahead of the first text chunk", async () => {
    const reply = { append: () => {}, tool: () => {}, replace: () => {}, discard: () => {}, save: () => 1, citation: () => CITATION } as unknown as MockReply;
    const out = await drainStream(makeCtx("s-8920-stream", reply), "Hello");
    // The tag rides as a JSON string value, so its quotes are escaped in the frame.
    const tagFrame = JSON.stringify(CITATION);
    const tagPos = out.indexOf(tagFrame);
    const textPos = out.indexOf(JSON.stringify("Hello"));
    assert.ok(tagPos >= 0, `the record-time tag is on the wire:\n${out.slice(0, 200)}`);
    assert.ok(textPos >= 0, "the text content is on the wire");
    assert.ok(tagPos < textPos, `the tag precedes the text content (tag@${tagPos} < text@${textPos})`);
});

test("#8920-6: streaming — no tag is prepended when citation() is null (wire unchanged)", async () => {
    const reply = { append: () => {}, tool: () => {}, replace: () => {}, discard: () => {}, save: () => 1, citation: () => null } as unknown as MockReply;
    const out = await drainStream(makeCtx("s-8920-stream-null", reply), "Hello");
    assert.ok(!out.includes(JSON.stringify(CITATION)), "no record-time tag when citation() is null");
    assert.ok(out.includes(JSON.stringify("Hello")), "the text content still streams");
});