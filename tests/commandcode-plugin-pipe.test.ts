// #9484: the tag-echo machine is disarmed by default under the egress plane
// (eg mode — the server holds exact message identities there, so the
// shape-guessing strip is retired behind a switch). This file pins the
// machine's ARMED behavior: declare the armed environment explicitly
// (switch on; the plane stays at its default).
process.env.BILI_ROLLOUT_TAG_ECHO_IN_EGRESS = "1";
// #1295 review F9: coverage for the commandcode plugin pipe
// (pipePluginJsonlWithStrip), the commandcode branches of the three
// stream-error emitters, and settleToolCalls' duplicate-name raw-line replay.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { ReadableStream } from "node:stream/web";
import { pipePluginJsonlWithStrip } from "../src/plugin.ts";
import { emitStreamError, emitUpstreamTruncation, emitPreflightError } from "../src/stream-error.ts";

const LT = "\x3c";
const TAG = (ref: string) => `${LT}acp dir="req" tokens="2" type="text">${ref}${LT}/acp>`;

function makeCollector(): { res: http.ServerResponse; out(): string } {
    const chunks: Buffer[] = [];
    const res = {
        destroyed: false,
        writableEnded: false,
        write(chunk: string | Buffer) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
            return true;
        },
        end() {
            return this;
        },
        once() {
            return this;
        },
        on() {
            return this;
        },
    } as unknown as http.ServerResponse;
    return { res, out: () => Buffer.concat(chunks).toString("utf8") };
}

function jsonlStream(lines: string[]): ReadableStream<Uint8Array> {
    const enc = new TextEncoder();
    return new ReadableStream<Uint8Array>({
        start(c) {
            for (const l of lines) c.enqueue(enc.encode(l + "\n"));
            c.close();
        },
    });
}

test("plugin JSONL pipe: prose tag-echo is stripped, everything else is byte-verbatim", async () => {
    const clean = "hello ";
    const dirty = JSON.stringify({ type: "text-delta", text: clean + TAG("m00001") });
    const usage = JSON.stringify({ type: "usage", inputTokens: 5 });
    const finish = JSON.stringify({ type: "finish", finishReason: "stop", totalUsage: { inputTokens: 11, outputTokens: 7 } });
    const junk = "not json at all";
    const { res, out } = makeCollector();
    await pipePluginJsonlWithStrip(jsonlStream([dirty, usage, junk, finish]), res);
    const lines = out().split("\n").filter((l) => l.length > 0);
    assert.equal(lines.length, 4, "four lines out for four in");
    const textEv = JSON.parse(lines[0]) as { type: string; text: string };
    assert.equal(textEv.type, "text-delta");
    assert.equal(textEv.text, clean, "render tag stripped from prose");
    assert.equal(lines[1], usage, "non-prose line passes byte-verbatim");
    assert.equal(lines[2], junk, "malformed JSON line before the terminal passes byte-verbatim");
    assert.equal(lines[3], finish, "finish passes byte-verbatim");
});

test("plugin JSONL pipe: clean prose survives to a terminal finish; unresolvable tag fragment is dropped", async () => {
    // An unterminated tag prefix: the filter holds it back waiting for more
    // prose; at the terminal frame the unresolvable fragment is dropped (the
    // tag-echo filter's documented policy), clean prose + finish survive
    // byte-verbatim — partial prose is never silently lost.
    const tail = `partial ${LT}acp to`;
    const finish = JSON.stringify({ type: "finish", finishReason: "stop" });
    const { res, out } = makeCollector();
    await pipePluginJsonlWithStrip(jsonlStream([JSON.stringify({ type: "text-delta", text: tail }), finish]), res);
    const lines = out().split("\n").filter((l) => l.length > 0);
    assert.equal(lines.length, 2, "cleaned text-delta + finish");
    const textEv = JSON.parse(lines[0]) as { type: string; text: string };
    assert.equal(textEv.type, "text-delta");
    assert.equal(textEv.text, "partial ", "prose before the fragment preserved");
    assert.ok(!out().includes(`${LT}acp`), "unresolvable fragment dropped, never relayed");
    assert.equal(lines[1], finish, "finish passes byte-verbatim");
});

test("plugin JSONL pipe: a render tag split across deltas is stripped as one unit", async () => {
    // The tag-echo filter's held state must survive delta boundaries — a per-line
    // flush would release the held tail mid-tag and leak the ref into prose.
    const finish = JSON.stringify({ type: "finish", finishReason: "stop" });
    const { res, out } = makeCollector();
    await pipePluginJsonlWithStrip(jsonlStream([
        JSON.stringify({ type: "text-delta", text: `hi ${LT}acp dir="req" tokens="2" type="text">m0` }),
        JSON.stringify({ type: "text-delta", text: `0001${LT}/acp> there` }),
        finish,
    ]), res);
    const o = out();
    assert.ok(!o.includes(`${LT}acp`), "no tag fragment leaks to the client");
    assert.ok(!o.includes("m00001"), "the ref body never reaches visible prose");
    const lines = o.split("\n").filter((l) => l.length > 0);
    const text = lines
        .map((l) => { try { return (JSON.parse(l) as { type?: string; text?: string }).text ?? ""; } catch { return ""; } })
        .join("");
    assert.equal(text, "hi  there", "tag stripped as a unit across the delta boundary");
    assert.equal(lines[lines.length - 1], finish, "finish last, byte-verbatim");
});

test("plugin JSONL pipe: a held prose prefix survives to the terminal frame", async () => {
    // A non-ASCII marker-like prefix is held by the forged-marker state machine
    // waiting for the next chunk; at the terminal frame it must be released to
    // the client (content preservation), not dropped with the flush.
    const finish = JSON.stringify({ type: "finish", finishReason: "stop" });
    const { res, out } = makeCollector();
    await pipePluginJsonlWithStrip(jsonlStream([
        JSON.stringify({ type: "text-delta", text: "\u{1F4E6} [" }),
        finish,
    ]), res);
    const lines = out().split("\n").filter((l) => l.length > 0);
    const text = lines
        .map((l) => { try { return (JSON.parse(l) as { type?: string; text?: string }).text ?? ""; } catch { return ""; } })
        .filter((t) => t.length > 0)
        .join("");
    assert.ok(text.includes("\u{1F4E6} ["), "held prefix written back before the terminal frame");
    assert.equal(lines[lines.length - 1], finish, "finish still last");
});

test("plugin JSONL pipe: a forged marker completed across deltas is fully stripped", async () => {
    const finish = JSON.stringify({ type: "finish", finishReason: "stop" });
    const { res, out } = makeCollector();
    await pipePluginJsonlWithStrip(jsonlStream([
        JSON.stringify({ type: "text-delta", text: "\u{1F4E6} [" }),
        JSON.stringify({ type: "text-delta", text: "ACP] fake compression." }),
        finish,
    ]), res);
    const o = out();
    assert.ok(!o.includes("[ACP]"), "marker head never relayed");
    assert.ok(!o.includes("fake compression"), "completed forged marker stripped, not leaked as prose");
});

test("plugin JSONL pipe: read failure mid-stream synthesizes an in-band truncation event", async () => {
    const enc = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
        start(c) {
            c.enqueue(enc.encode(JSON.stringify({ type: "text-delta", text: "partial output" }) + "\n"));
            // Error on a LATER tick: enqueue-then-error in the same tick makes
            // the very first read() reject and the queued chunk is discarded
            // by the stream spec — we need one delivered chunk first.
            setTimeout(() => c.error(new Error("socket reset")), 10);
        },
    });
    const { res, out } = makeCollector();
    await pipePluginJsonlWithStrip(stream, res);
    const out_ = out();
    assert.match(out_, /text-delta/, "pre-failure prose relayed");
    assert.match(out_, /type.*error|acp_proxy_error|truncat/, "in-band truncation/error signal emitted");
});

test("stream-error emitters: commandcode branches speak bare JSONL", () => {
    const a = makeCollector();
    emitStreamError(a.res, "commandcode", "boom");
    const aOut = a.out();
    assert.match(aOut, /"type":"error"/);
    assert.match(aOut, /boom/);
    assert.ok(!aOut.includes("data:"), "no SSE framing on the JSONL wire");
    assert.ok(!aOut.includes("\n\n"), "error record ends with exactly one newline");
    assert.ok(aOut.endsWith("}\n"), "bare JSONL record terminator");

    const b = makeCollector();
    emitUpstreamTruncation(b.res, "commandcode", false, undefined);
    const bOut = b.out();
    assert.match(bOut, /"type"/, "truncation event is a JSONL line");
    // Every record on this wire is single-newline terminated (the pipe writes
    // `line + "\n"`); a blank line is not a valid JSONL record and would choke
    // strict consumers at exactly the moment the stream already failed.
    assert.ok(!bOut.includes("\n\n"), "truncation record carries no blank line");
    assert.ok(bOut.endsWith("}\n"), "truncation record ends with exactly one newline");

    const c = makeCollector();
    emitPreflightError(c.res, "commandcode", { message: "too big", retryable: false }, undefined);
    const cOut = c.out();
    assert.match(cOut, /too big/);
    assert.ok(!cOut.includes("event:"), "no SSE event framing");
    assert.ok(!cOut.includes("\n\n"), "preflight error record ends with exactly one newline");
});

// F9c: duplicate tool names must not corrupt settleToolCalls' verbatim replay.
// Drive the adapter directly with two same-name tool events + one real call.
test("adapter: duplicate tool names replay raw lines without cross-wiring", async () => {
    const { createCommandcodeAdapter } = await import("../src/loop/adapter-commandcode.ts");
    const adapter = createCommandcodeAdapter({ model: "m", messages: [], stream: true });
    const enc = new TextEncoder();
    const mk = (id: string, cmd: string) => JSON.stringify({ type: "tool-call", toolCallId: id, toolName: "shell", input: { command: cmd } });
    const lines = [
        JSON.stringify({ type: "text-delta", text: "running " }),
        mk("call-1", "ls"),
        mk("call-2", "pwd"),
        JSON.stringify({ type: "finish", finishReason: "tool_use" }),
    ];
    const events: Array<Record<string, unknown>> = [];
    for await (const ev of adapter.parseStream(
        new ReadableStream<Uint8Array>({ start(c) { for (const l of lines) c.enqueue(enc.encode(l + "\n")); c.close(); } }),
        0,
    )) {
        events.push(ev as Record<string, unknown>);
    }
    const calls = events.filter((e) => e.kind === "tool_call") as Array<{ name: string; callId: string; arguments: string; passthrough?: boolean }>;
    assert.equal(calls.length, 2, "both same-name calls emitted");
    assert.ok(calls.every((c) => c.passthrough === true), "real (non-proxy) calls replay verbatim");
    assert.deepEqual(calls.map((c) => c.callId), ["call-1", "call-2"], "ids preserved in order");
    const argsById = new Map(calls.map((c) => [c.callId, JSON.stringify(c.arguments)]));
    assert.match(argsById.get("call-1") ?? "", /ls/);
    assert.match(argsById.get("call-2") ?? "", /pwd/, "duplicate name did not cross-wire arguments");
});
