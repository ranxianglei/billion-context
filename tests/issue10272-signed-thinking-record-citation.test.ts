// #10272: signed-family reasoning rows (Anthropic thinkingSignature, Google
// googleThoughtSignature, redacted_thinking) are verified byte-for-byte on
// replay (KDD #10). The egress record layer must NEVER prepend its <acp>
// citation tag to their text — it is exempt like tool-call arguments, while
// unsigned reasoning rows keep getting tagged.
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";

process.env.NODE_ENV = "test";
process.env.BILI_CONFIG_FILE = "/nonexistent/bili-10272-no-config.json";
delete process.env.BILI_ROLLOUT_EGRESS_PLANE;

import { defaultConfig } from "acp-kernel";
import { startServer } from "../src/server.ts";
import type { ProxyOptions } from "../src/config.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { _resetSessionsForTest } from "../src/session.ts";
import { assertEgressCitationInvariant, mintEgressResTag, stampEgressOpCitations, EgressInvariantFaultError, type EgressSourceMsg, type EgressOpLogStore } from "../src/storage/egress-record.ts";
import { egressEchoContentEq, egressStripLeadingTagText, LEADING_ACP_TAG_RE } from "../src/storage/egress-view.ts";
import type { EgressOp } from "../src/storage/egress-state.ts";

const THINK = "I should compress the old turns first before continuing.";
const SIG = "sig-signed-thinking-10272";
const GOOGLE_THOUGHT = "google thought that must replay byte-exact";
const GOOGLE_SIG = "gsig-signed-thought-10272";

function sse(event: string, data: unknown): string {
    return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function anthropicTextStream(): string {
    return (
        sse("message_start", { type: "message_start", message: { id: "m1", role: "assistant", usage: { input_tokens: 42 } } }) +
        sse("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }) +
        sse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } }) +
        sse("content_block_stop", { type: "content_block_stop", index: 0 }) +
        sse("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } }) +
        sse("message_stop", { type: "message_stop" })
    );
}

function googleTextStream(): string {
    const frame = {
        candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, index: 0, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 42, candidatesTokenCount: 2, totalTokenCount: 44 },
    };
    return `data: ${JSON.stringify(frame)}\n\n`;
}

function extractAnthropicReply(raw: string): string {
    let reply = "";
    for (const line of raw.split("\n")) {
        if (!line.startsWith("data: ")) continue;
        const ev = JSON.parse(line.slice(6)) as { type?: string; delta?: { type?: string; text?: string } };
        if (ev.type === "content_block_delta" && ev.delta?.type === "text_delta") reply += ev.delta.text ?? "";
    }
    return reply;
}

function extractGoogleReply(raw: string): string {
    let reply = "";
    for (const line of raw.split("\n")) {
        if (!line.startsWith("data: ")) continue;
        const ev = JSON.parse(line.slice(6)) as { candidates?: Array<{ content?: { parts?: Array<{ text?: string; thought?: boolean }> } }> };
        for (const part of ev.candidates?.[0]?.content?.parts ?? []) {
            if (part.thought !== true && typeof part.text === "string") reply += part.text;
        }
    }
    return reply;
}

function declaredRidOf(bytes: string): number | null {
    let rec: { text?: unknown };
    try {
        rec = JSON.parse(bytes) as { text?: unknown };
    } catch {
        return null;
    }
    const text = typeof rec.text === "string" ? rec.text : "";
    const m = LEADING_ACP_TAG_RE.exec(text);
    if (m === null) return null;
    const mm = /^m0*(\d{1,7})$/.exec(m[1].trim().toLowerCase());
    return mm === null ? null : Number(mm[1]);
}

function recordOf(row: { bytes: string }): Record<string, unknown> {
    try {
        const parsed = JSON.parse(row.bytes) as unknown;
        return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
    } catch {
        return {};
    }
}

function thinkingBlocks(raw: string): Array<Record<string, unknown>> {
    const p = JSON.parse(raw) as { messages?: Array<{ role?: string; content?: unknown }> };
    const out: Array<Record<string, unknown>> = [];
    for (const m of p.messages ?? []) {
        if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
        for (const b of m.content as Array<Record<string, unknown>>) {
            if (b.type === "thinking") out.push(b);
        }
    }
    return out;
}

function googleThoughtParts(raw: string): Array<Record<string, unknown>> {
    const p = JSON.parse(raw) as { contents?: Array<{ role?: string; parts?: Array<Record<string, unknown>> }> };
    const out: Array<Record<string, unknown>> = [];
    for (const c of p.contents ?? []) {
        for (const part of c.parts ?? []) {
            if (part.thought === true) out.push(part);
        }
    }
    return out;
}

interface Rig {
    baseUrl: string;
    upstreamBodies: string[];
    store: SessionStore;
    close(): Promise<void>;
}

async function startRig(kind: "anthropic" | "google"): Promise<Rig> {
    const upstreamBodies: string[] = [];
    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            upstreamBodies.push(Buffer.concat(chunks).toString("utf8"));
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.end(kind === "anthropic" ? anthropicTextStream() : googleTextStream());
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upPort = (upstream.address() as { port: number }).port;

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-10272-"));
    _resetSessionsForTest();
    const store = new SessionStore({ dir, enabled: true });
    _setStoreForTest(store);
    setRegistryForTest({});
    const opts: ProxyOptions = {
        port: 0,
        host: "127.0.0.1",
        upstream: "http://127.0.0.1",
        routes: {
            [`http://127.0.0.1:${upPort}`]: {
                models: {
                    "claude-test": { context: 100_000 },
                    "gemini-test": { context: 100_000 },
                },
            },
        },
        modelContextLimit: 100_000,
        kernelConfig: defaultConfig(100_000),
        compress: { injectTool: true, injectNudge: true },
        promptCache: { routing: "auto" },
        log: false,
        sessionHeader: "x-acp-session",
        debug: false,
        passthrough: false,
        autoUpdate: false,
        mitm: { enabled: false, domains: [] },
        compat: { roles: {} },
        streamErrorShape: "protocol",
        passthroughSource: null,
        autoRestartOnUpdate: false,
        updateTag: "latest",
        advisoryCheck: false,
        releaseNotesCheck: false,
    };
    const proxy = await startServer(opts);
    await once(proxy, "listening");
    const proxyPort = (proxy.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${proxyPort}/bili/http://127.0.0.1:${upPort}`;
    return {
        baseUrl,
        upstreamBodies,
        store,
        async close(): Promise<void> {
            proxy.closeAllConnections();
            await new Promise<void>((resolve, reject) => proxy.close((e) => (e ? reject(e) : resolve())));
            upstream.closeAllConnections();
            await new Promise<void>((resolve, reject) => upstream.close((e) => (e ? reject(e) : resolve())));
            store.closeQuietly();
            fs.rmSync(dir, { recursive: true, force: true });
        },
    };
}

async function postJson(url: string, sid: string, body: unknown): Promise<{ status: number; text: string }> {
    const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": "[REDACTED]", "x-acp-session": sid },
        body: JSON.stringify(body),
    });
    return { status: res.status, text: await res.text() };
}

function anthropicBody(sid: string, assistantContent: unknown[], reply?: string): Record<string, unknown> {
    const messages: unknown[] = [
        { role: "user", content: "seed" },
        { role: "assistant", content: assistantContent },
        { role: "user", content: "continue" },
    ];
    if (reply !== undefined) messages.push({ role: "assistant", content: [{ type: "text", text: reply }] }, { role: "user", content: "next" });
    return { model: "claude-test", max_tokens: 1024, stream: true, prompt_cache_key: sid, messages };
}

function googleBody(assistantParts: unknown[], reply?: string): Record<string, unknown> {
    const contents: unknown[] = [
        { role: "user", parts: [{ text: "seed" }] },
        { role: "model", parts: assistantParts },
        { role: "user", parts: [{ text: "continue" }] },
    ];
    if (reply !== undefined) contents.push({ role: "model", parts: [{ text: reply }] }, { role: "user", parts: [{ text: "next" }] });
    return { contents, generationConfig: { maxOutputTokens: 4096 } };
}

test("#10272 record layer: signed-family rows bypass citation tags; unsigned reasoning keeps its tag", () => {
    const mk = (rid: number, rec: Record<string, unknown>, direction?: "req" | "res"): Extract<EgressOp, { type: "I" }> => ({
        type: "I",
        msgid: `m${rid}`,
        rid,
        after: rid - 1,
        tokens: 1,
        typeTag: String(rec.contentType ?? "text"),
        bytes: JSON.stringify(rec),
        ...(direction !== undefined ? { direction } : {}),
    });
    const signed = mk(1, { id: "r1", role: "assistant", contentType: "reasoning", text: THINK, anthropicThinking: true, thinkingSignature: SIG });
    const unsigned = mk(2, { id: "m2", role: "assistant", contentType: "reasoning", text: "unsigned CoT", anthropicThinking: true });
    const redacted = mk(3, { id: "m3", role: "assistant", contentType: "text", text: "[redacted_thinking]" });
    const googleSigned = mk(4, { id: "m4", role: "assistant", contentType: "reasoning", text: GOOGLE_THOUGHT, googleThoughtSignature: GOOGLE_SIG });
    const textRow = mk(5, { id: "m5", role: "user", contentType: "text", text: "hello" });
    const ops: EgressOp[] = [signed, unsigned, redacted, googleSigned, textRow];

    stampEgressOpCitations("s-10272-unit", ops);
    assert.doesNotThrow(() => assertEgressCitationInvariant("s-10272-unit", ops));

    const signedRec = JSON.parse(signed.bytes) as Record<string, unknown>;
    assert.equal(signedRec.text, THINK, "signed Anthropic thinking text stays byte-identical");
    assert.equal(signedRec.thinkingSignature, SIG, "signature stays byte-identical");
    assert.equal(declaredRidOf(signed.bytes), null, "signed reasoning carries no citation tag");

    const unsignedRec = JSON.parse(unsigned.bytes) as Record<string, unknown>;
    assert.equal(declaredRidOf(unsigned.bytes), 2, "unsigned reasoning is still tagged with its rid");
    assert.ok(String(unsignedRec.text).endsWith("\nunsigned CoT"), "unsigned reasoning keeps its body after the tag");

    assert.equal(JSON.parse(redacted.bytes).text, "[redacted_thinking]", "redacted_thinking placeholder stays untagged");
    assert.equal(declaredRidOf(redacted.bytes), null, "redacted_thinking row is exempt");

    const googleRec = JSON.parse(googleSigned.bytes) as Record<string, unknown>;
    assert.equal(googleRec.text, GOOGLE_THOUGHT, "signed Google thought text stays byte-identical");
    assert.equal(googleRec.googleThoughtSignature, GOOGLE_SIG, "Google signature stays byte-identical");
    assert.equal(declaredRidOf(googleSigned.bytes), null, "signed Google thought carries no citation tag");

    assert.equal(declaredRidOf(textRow.bytes), 5, "ordinary text still gets its citation tag");

    // A res signed row must still get its owner-directive id rewrite (r<rid>),
    // but never a citation tag.
    const resSigned = mk(7, { id: "h_0123456789abcdef", role: "assistant", contentType: "reasoning", text: THINK, thinkingSignature: SIG }, "res");
    const resOps: EgressOp[] = [resSigned];
    stampEgressOpCitations("s-10272-res", resOps);
    const resRec = JSON.parse(resSigned.bytes) as Record<string, unknown>;
    assert.equal(resRec.id, "r7", "res signed row still rewrites id to r<rid>");
    assert.equal(resRec.text, THINK, "res signed text stays byte-identical");
    assert.equal(declaredRidOf(resSigned.bytes), null, "res signed row carries no tag");
    assert.doesNotThrow(() => assertEgressCitationInvariant("s-10272-res", resOps));

    // Unsigned rows remain governed by the owner assertion.
    const untaggedUnsigned = mk(8, { id: "m8", role: "assistant", contentType: "reasoning", text: "unsigned CoT" });
    assert.throws(() => assertEgressCitationInvariant("s-10272-negative", [untaggedUnsigned]), EgressInvariantFaultError);
});

test("#10272 record layer: mintEgressResTag is null for signed rows, present for unsigned reasoning", () => {
    type SourceWithSidecars = EgressSourceMsg & Record<string, unknown>;
    const signedMsg: SourceWithSidecars = { id: "h_0000000000000001", role: "assistant", contentType: "reasoning", text: THINK, anthropicThinking: true, thinkingSignature: SIG };
    const googleMsg: SourceWithSidecars = { id: "h_0000000000000002", role: "assistant", contentType: "reasoning", text: GOOGLE_THOUGHT, googleThoughtSignature: GOOGLE_SIG };
    const redactedMsg: SourceWithSidecars = { id: "h_0000000000000003", role: "assistant", contentType: "text", text: "[redacted_thinking]", rawAnthropicBlock: { type: "redacted_thinking", data: "ZGF0YQ==" } };
    const unsignedMsg: SourceWithSidecars = { id: "h_0000000000000004", role: "assistant", contentType: "reasoning", text: "unsigned CoT", anthropicThinking: true };

    assert.equal(mintEgressResTag(signedMsg, 9), null, "signed Anthropic thinking gets no res tag");
    assert.equal(mintEgressResTag(googleMsg, 10), null, "signed Google thought gets no res tag");
    assert.equal(mintEgressResTag(redactedMsg, 11), null, "redacted_thinking gets no res tag");
    const tag = mintEgressResTag(unsignedMsg, 12);
    assert.ok(tag !== null && tag.includes('type="reasoning"') && tag.includes('dir="res"') && tag.includes("m00012"), `unsigned reasoning keeps a normal res tag, got ${tag}`);
});

test("#10272 echo comparison: tag/signature comparisons stay equal without stripping content from signed rows", () => {
    const ledger = JSON.stringify({ id: "r2", role: "assistant", contentType: "reasoning", text: THINK, anthropicThinking: true, thinkingSignature: SIG });
    const echo = JSON.stringify({ id: "h_00000000000000aa", role: "assistant", contentType: "reasoning", text: THINK, anthropicThinking: true, thinkingSignature: SIG, ts: 123 });
    assert.equal(egressEchoContentEq(ledger, echo), true);
    assert.equal(egressStripLeadingTagText(THINK), THINK);
});

test("#10272 HTTP anthropic: signed thinking text+signature stay byte-exact across T1→T2 and the ledger row is untagged", async () => {
    const rig = await startRig("anthropic");
    try {
        const sid = "sess-10272-anthropic-signed";
        const url = `${rig.baseUrl}/v1/messages`;
        const t1 = await postJson(url, sid, anthropicBody(sid, [
            { type: "thinking", thinking: THINK, signature: SIG },
            { type: "text", text: "hello" },
        ]));
        assert.equal(t1.status, 200, t1.text.slice(0, 300));
        const reply = extractAnthropicReply(t1.text);
        assert.ok(reply.length > 0, "T1 response carries a reply to echo");
        const t2 = await postJson(url, sid, anthropicBody(sid, [
            { type: "thinking", thinking: THINK, signature: SIG },
            { type: "text", text: "hello" },
        ], reply));
        assert.equal(t2.status, 200, t2.text.slice(0, 300));

        assert.equal(rig.upstreamBodies.length, 2);
        for (const [i, raw] of rig.upstreamBodies.entries()) {
            const blocks = thinkingBlocks(raw);
            const signedBlock = blocks.find((b) => b.signature === SIG);
            assert.ok(signedBlock !== undefined, `turn ${i + 1}: signed thinking reached upstream`);
            assert.equal(signedBlock!.thinking, THINK, `turn ${i + 1}: thinking text has no citation prefix`);
            assert.equal(signedBlock!.signature, SIG, `turn ${i + 1}: signature is byte-identical`);
            assert.equal(signedBlock!.thinking.startsWith("\x3cacp"), false, `turn ${i + 1}: no tag on signed thinking`);
        }

        const opStore = rig.store.egressOpLogStore();
        assert.ok(opStore, "egress op-log store present with default egress ON");
        const rows = opStore.egressStateView(sid);
        const signedRows = rows.filter((r) => {
            const rec = recordOf(r);
            return rec.contentType === "reasoning" && rec.thinkingSignature === SIG;
        });
        assert.equal(signedRows.length, 1, "echoing the signed row does not duplicate its rid");
        const rec = recordOf(signedRows[0]!);
        assert.equal(rec.text, THINK, "record-layer bytes keep signed thinking text byte-exact");
        assert.equal(rec.thinkingSignature, SIG);
        assert.equal(declaredRidOf(signedRows[0]!.bytes), null, "ledger signed row carries no leading acp tag");
        assert.equal(rec.id, `r${signedRows[0]!.rid}`, "identity still rides bytes.id r<rid>");
        const ordinary = rows.filter((r) => {
            const x = recordOf(r);
            return x.contentType === "text" && x.role === "user" && typeof x.text === "string" && x.text.includes("seed");
        });
        assert.ok(ordinary.some((r) => declaredRidOf(r.bytes) !== null), "ordinary text rows stay tagged");
    } finally {
        await rig.close();
    }
});

test("#10272 HTTP anthropic: unsigned reasoning still receives the citation tag (bidirectional control)", async () => {
    const rig = await startRig("anthropic");
    try {
        const sid = "sess-10272-anthropic-unsigned";
        const url = `${rig.baseUrl}/v1/messages`;
        const assistantContent = [{ type: "thinking", thinking: "unsigned CoT" }, { type: "text", text: "hello" }];
        const t1 = await postJson(url, sid, anthropicBody(sid, assistantContent));
        assert.equal(t1.status, 200, t1.text.slice(0, 300));
        const reply = extractAnthropicReply(t1.text);
        const t2 = await postJson(url, sid, anthropicBody(sid, assistantContent, reply));
        assert.equal(t2.status, 200, t2.text.slice(0, 300));

        assert.equal(rig.upstreamBodies.length, 2);
        const t2Blocks = thinkingBlocks(rig.upstreamBodies[1]!);
        assert.equal(t2Blocks.length, 1);
        const t2Text = String(t2Blocks[0]!.thinking ?? "");
        assert.match(t2Text, /^\x3cacp dir="req"[^>]*type="reasoning"[^>]*\x3em\d+\x3c\/acp\x3e\nunsigned CoT$/, "unsigned reasoning is still tagged on replay");

        const opStore = rig.store.egressOpLogStore();
        assert.ok(opStore);
        const rows = opStore.egressStateView(sid);
        const unsignedRow = rows.find((r) => {
            const rec = recordOf(r);
            return rec.contentType === "reasoning" && typeof rec.text === "string" && rec.text.includes("unsigned CoT");
        });
        assert.ok(unsignedRow !== undefined, "unsigned reasoning row was recorded");
        assert.equal(declaredRidOf(unsignedRow!.bytes), unsignedRow!.rid, "unsigned reasoning row keeps its citation tag");
    } finally {
        await rig.close();
    }
});

test("#10272 HTTP google: signed thought text+signature stay byte-exact across T1→T2 and the ledger row is untagged", async () => {
    const rig = await startRig("google");
    try {
        const sid = "sess-10272-google-signed";
        const url = `${rig.baseUrl}/v1beta/models/gemini-test:streamGenerateContent?alt=sse`;
        const thoughtPart = { text: GOOGLE_THOUGHT, thought: true, thoughtSignature: GOOGLE_SIG };
        const assistantParts = [thoughtPart, { text: "hello" }];
        const t1 = await postJson(url, sid, googleBody(assistantParts));
        assert.equal(t1.status, 200, t1.text.slice(0, 300));
        const reply = extractGoogleReply(t1.text);
        assert.ok(reply.length > 0, "T1 response carries a reply to echo");
        const t2 = await postJson(url, sid, googleBody(assistantParts, reply));
        assert.equal(t2.status, 200, t2.text.slice(0, 300));

        assert.equal(rig.upstreamBodies.length, 2);
        for (const [i, raw] of rig.upstreamBodies.entries()) {
            const parts = googleThoughtParts(raw);
            const signed = parts.find((p) => p.thoughtSignature === GOOGLE_SIG);
            assert.ok(signed !== undefined, `turn ${i + 1}: signed thought reached upstream`);
            assert.equal(signed!.text, GOOGLE_THOUGHT, `turn ${i + 1}: thought text is byte-exact (no tag)`);
            assert.equal(signed!.thoughtSignature, GOOGLE_SIG, `turn ${i + 1}: signature is byte-identical`);
            assert.equal(signed!.thought, true);
        }

        const opStore = rig.store.egressOpLogStore();
        assert.ok(opStore);
        const rows = opStore.egressStateView(sid);
        const signedRows = rows.filter((r) => {
            const rec = recordOf(r);
            return rec.contentType === "reasoning" && rec.googleThoughtSignature === GOOGLE_SIG;
        });
        assert.equal(signedRows.length, 1, "echoing the signed Google thought does not duplicate its rid");
        const rec = recordOf(signedRows[0]!);
        assert.equal(rec.text, GOOGLE_THOUGHT, "record-layer bytes keep Google thought text byte-exact");
        assert.equal(rec.googleThoughtSignature, GOOGLE_SIG);
        assert.equal(declaredRidOf(signedRows[0]!.bytes), null, "ledger signed thought row carries no leading acp tag");
    } finally {
        await rig.close();
    }
});

test("#10272 HTTP egress OFF control: signed thinking stays byte-exact without the egress plane", async () => {
    const previous = process.env.BILI_ROLLOUT_EGRESS_PLANE;
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "0";
    let rig: Rig | undefined;
    try {
        rig = await startRig("anthropic");
        const sid = "sess-10272-egress-off";
        const url = `${rig.baseUrl}/v1/messages`;
        const assistantContent = [{ type: "thinking", thinking: THINK, signature: SIG }, { type: "text", text: "hello" }];
        const t1 = await postJson(url, sid, anthropicBody(sid, assistantContent));
        assert.equal(t1.status, 200, t1.text.slice(0, 300));
        const reply = extractAnthropicReply(t1.text);
        const t2 = await postJson(url, sid, anthropicBody(sid, assistantContent, reply));
        assert.equal(t2.status, 200, t2.text.slice(0, 300));

        assert.equal(rig.upstreamBodies.length, 2);
        for (const [i, raw] of rig.upstreamBodies.entries()) {
            const signedBlock = thinkingBlocks(raw).find((b) => b.signature === SIG);
            assert.ok(signedBlock !== undefined, `turn ${i + 1}: signed thinking reached upstream`);
            assert.equal(signedBlock!.thinking, THINK, `turn ${i + 1}: egress OFF behavior unchanged`);
            assert.equal(signedBlock!.signature, SIG);
        }
        const opStore = rig.store.egressOpLogStore();
        const rows = opStore?.egressStateView(sid) ?? [];
        assert.equal(rows.length, 0, "egress OFF writes no egress plane rows");
    } finally {
        if (rig !== undefined) await rig.close();
        if (previous === undefined) delete process.env.BILI_ROLLOUT_EGRESS_PLANE;
        else process.env.BILI_ROLLOUT_EGRESS_PLANE = previous;
    }
});
