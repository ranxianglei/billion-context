// Owner report 2027-01-03 (compress-summary-dup): server-side compression booked
// the compress tool-call + tool-result frames IN ADDITION to the fold carrier
// (#10210's acp_frame_tc_*/acp_frame_tr_* rows). The frames carried the SAME
// summary text as the carrier, so every fold stored the summary twice
// ("重复压缩记录重复存储"), every served request paid the full summary a second
// time, and the rows accumulated forever (covered ranges never retire them).
// This test pins the ledger + wire shape: one fold = exactly one summary copy
// (the acp_summary carrier), the durable compress rows are STUB pairs (fixed
// pointer args + the real result — byte-stable tail per #10210, zero summary),
// the no-op text is stored once (its stub tool row — no separate receipt row,
// that was the double-text), and the wire never carries the summary twice: the
// stub pair replaces the full frames on the wire (#9882: the re-request still
// carries the executed compress tool_result, under the model's real callId).
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { defaultConfig } from "acp-kernel";
import { startServer } from "../src/server.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import type { ProxyOptions } from "../src/config.ts";

process.env.BILI_PERSIST_ZSTD = "0";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-compress-single-record-"));
process.env.BILI_CONFIG_FILE = path.join(dir, "no-config.json");
// The regression is ABOUT the unified egress ledger — the booking path only
// runs when the sqlite lane is live (same env shape as egress-fold-delta-9232).
process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_TEST_FORCE_FULL_DDL = "1";

const FILLER = (seed: number, kb: number): string => {
    const para = `Paragraph ${seed}: the build pipeline ran cleanly and the integration suite reported no regressions across all four regions. `;
    const unit = Math.ceil((kb * 1024) / para.length);
    return Array.from({ length: unit }, (_, i) => para.replace(String(seed), `${seed}-${i}`)).join("");
};
const captured: string[] = [];
const FOLD_TURN = 16;
const NOOP_TURN = 18;
const FOLD_RANGE = { startId: "m00002", endId: "m00005" };
const SUMMARY_TEXT = "This fold compresses the first turn exchange";
let foldIssued = false;
let noopIssued = false;

test("one compress fold stores the summary exactly once (durable stub pair, no full frames)", async () => {
    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            const body = Buffer.concat(chunks).toString("utf8");
            captured.push(body);
            let label = "0"; const re = /Turn (\d+):/g; let m;
            while ((m = re.exec(body)) !== null) label = m[1]!;
            const turn = Number(label);
            const reply = `Reply Turn ${label}: done. ` + FILLER(Number(label), 0.2);
            // FOLD_TURN: real fold of m00002-m00005.
            let foldArgs: string | undefined;
            if (turn === FOLD_TURN && !foldIssued) {
                foldIssued = true;
                // The stored summary must EXCEED the receipt fingerprint's reach
                // (head 30 + " … " + tail 100 ≈ 131 chars, src/stream.ts
                // summaryFingerprintLine): above that the fingerprint can never
                // contain it verbatim, so the "summary stored once" assertions
                // below pin a real guarantee — a ≤131-char summary WOULD fit the
                // excerpt (bounded per block, see the core.ts comment).
                foldArgs = JSON.stringify({ content: [{ ...FOLD_RANGE, topic: "turn 1", summary: SUMMARY_TEXT + ": the user request, the assistant reply and the shell tool output, keeping the key decisions, the exact file paths and error strings, and the version numbers and thresholds later turns need to verify the fold was stored intact." }] });
            }
            // NOOP_TURN: re-compress the SAME already-folded range -> idempotent
            // "applied" no-op (#9963 covered retry), folds nothing.
            if (turn === NOOP_TURN && !noopIssued) {
                noopIssued = true;
                foldArgs = JSON.stringify({ content: [{ ...FOLD_RANGE, topic: "turn 1 again", summary: "Re-fold the already-folded first turn exchange; this range is fully covered so it must be an idempotent no-op that folds nothing." }] });
            }
            res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
            const line = (o: unknown) => res.write(`data: ${JSON.stringify(o)}\n\n`);
            if (foldArgs !== undefined) {
                line({ id: `c_${captured.length}`, object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: null, tool_calls: [{ index: 0, id: `call_fold_${turn}`, type: "function", function: { name: "compress", arguments: foldArgs } }] } }] });
                line({ id: `c_${captured.length}`, object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 100, completion_tokens: 2 } });
            } else {
                line({ id: `c_${captured.length}`, object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: reply } }] });
                line({ id: `c_${captured.length}`, object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 5 } });
            }
            res.write("data: [DONE]\n\n");
            res.end();
        });
    });
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
    const upPort = (upstream.address() as { port: number }).port;

    const store = new SessionStore({ dir: path.join(dir, "sessions"), enabled: true, debounceMs: 15 });
    _setStoreForTest(store);
    setRegistryForTest({} as never);
    const ctx = 60 * 1024;
    const server = await startServer({
        port: 0, host: "127.0.0.1", upstream: "http://127.0.0.1",
        routes: { [`http://127.0.0.1:${upPort}`]: { models: { "deepseek-test": { context: ctx } } } },
        modelContextLimit: ctx, kernelConfig: defaultConfig(ctx),
        compress: { injectTool: true, injectNudge: true },
        promptCache: { routing: "auto" }, sessionHeader: "x-acp-session",
        log: false, debug: false, passthrough: false, autoUpdate: false,
        mitm: { enabled: false, domains: [] },
    } as never as ProxyOptions);
    await once(server, "listening");
    const port = (server.address() as { port: number }).port;
    const url = `http://127.0.0.1:${port}/bili/http://127.0.0.1:${upPort}/v1/chat/completions`;

    type TurnMsg = Record<string, unknown>;
    const hist: TurnMsg[] = [{ role: "system", content: "You are a coding agent operating in a sandbox. Follow repo conventions strictly. " + FILLER(1, 7) }];
    const sessionId = "compress-single-record";
    const extractReply = (raw: string): string => {
        let out = "";
        for (const line of raw.split("\n")) {
            if (!line.startsWith("data: ")) continue;
            const d = line.slice(6);
            if (d === "[DONE]") continue;
            try { const j = JSON.parse(d) as { choices?: Array<{ delta?: { content?: unknown } }> }; const c = j.choices?.[0]?.delta?.content; if (typeof c === "string" && !c.includes("[ACP]")) out += c; } catch { /* skip */ }
        }
        return out;
    };
    try {
        for (let t = 1; t <= 20; t++) {
            hist.push({ role: "user", content: `Turn ${t}: please analyze module ${t}. ` + FILLER(t, 5) });
            const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json", "x-acp-session": sessionId }, body: JSON.stringify({ model: "deepseek-test", stream: true, messages: [...hist] }) });
            if (!res.ok) throw new Error(`turn ${t}: HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
            const raw = await res.text();
            const reply = extractReply(raw);
            if (reply.length === 0) throw new Error(`turn ${t}: empty reply`);
            hist.push({ role: "assistant", content: reply });
        }
    } finally {
        server.close(); server.closeIdleConnections?.(); upstream.close(); upstream.closeIdleConnections?.();
        await Promise.allSettled([once(server, "close"), once(upstream, "close")]);
    }

    // --- Ledger shape: ONE summary copy + a durable STUB pair per compress event. ---
    const egStore = store.egressOpLogStore();
    assert.ok(egStore, "unified egress lane must be live for this regression to be meaningful");
    const view = egStore.egressStateView(sessionId);
    assert.ok(view.some((r) => r.bytes.includes(SUMMARY_TEXT)), "the fold carrier must be booked");
    // (1) The booked compress rows are STUBS: the bug's double store was booking
    // the model's FULL arguments (which carry the summary). Stub rows must not.
    const toolRows = view.filter((r) => {
        try { const b = JSON.parse(r.bytes) as { toolName?: string }; return b.toolName === "compress"; } catch { return false; }
    });
    const summaryToolRows = toolRows.filter((r) => r.bytes.includes(SUMMARY_TEXT));
    assert.equal(summaryToolRows.length, 0, `compress tool rows must not carry the fold summary; found rids: ${summaryToolRows.map((r) => r.rid).join(", ")}`);
    // The stub pair IS booked (byte-stable tail, #10210): fold + no-op → ≥2 pairs.
    const stubTcRows = toolRows.filter((r) => r.bytes.includes("archived in the block ledger"));
    assert.ok(stubTcRows.length >= 2, `the durable stub pair must be booked (fold + no-op → ≥2 stub tc rows); found ${stubTcRows.length} of ${toolRows.length} compress rows`);
    // (2) The fold summary lives in exactly ONE ledger row (the acp_summary carrier).
    const summaryRows = view.filter((r) => r.bytes.includes(SUMMARY_TEXT));
    assert.equal(summaryRows.length, 1, `fold summary must be stored once; found in rids: ${summaryRows.map((r) => r.rid).join(", ")}`);
    // (3) The no-op text is stored exactly ONCE — its stub tool row (the real
    // result). No separate receipt row for no-ops anymore: that was the
    // double-text (receipt row + ephemeral tool frame, owner report 2027-01-03).
    const noopRows = view.filter((r) => r.bytes.includes("Compression no-op"));
    assert.equal(noopRows.length, 1, `no-op text must be stored once; found in rids: ${noopRows.map((r) => r.rid).join(", ")}`);

    // --- Wire shape: the stub pair rides the re-request; summary NEVER doubles. ---
    // (#9882: "the re-request carries the executed compress tool_result" — under
    // the model's real callId, as the stub pair.) The summary lives only in the
    // carrier, so NO served body may carry it twice — the accumulation net: the
    // #10210 frame-booking shape would make every body from the fold onward
    // carry it twice, forever.
    const bodies = captured.map((b) => JSON.parse(b) as { messages: Array<Record<string, unknown>> });
    const doubleWire: number[] = [];
    for (let i = 0; i < bodies.length; i++) {
        const hits = bodies[i]!.messages.filter((m) => JSON.stringify(m).includes(SUMMARY_TEXT)).length;
        if (hits > 1) doubleWire.push(i);
    }
    assert.equal(doubleWire.length, 0, `no served body may carry the summary twice (the stub pair replaces the full frames on the wire); bodies: ${doubleWire.join(", ")}`);
    // The exchange rides the wire as the stub pair: real receipt (tool row) +
    // pointer args (assistant tool-call).
    assert.ok(bodies.some((b) => b.messages.some((m) => m.role === "tool" && JSON.stringify(m).includes("[Compressed m00002"))), "the fold receipt must ride the wire as the stub tool row (#9882)");
    assert.ok(bodies.some((b) => b.messages.some((m) => JSON.stringify(m).includes("archived in the block ledger"))), "the stub tool-call (pointer args) must ride the wire");
});
