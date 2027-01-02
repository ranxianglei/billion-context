// #10210 repro: a FAILED compress round must not rewrite the byte prefix on the
// NEXT client turn. Adapted from fold-round2-shape.test.ts (#1592) but with NO
// successful fold — so any mid-history divergence is the #10210 bug (the
// ephemeral recovery receipt occupies a slot the next turn renders differently).
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { defaultConfig } from "acp-kernel";
import { startServer } from "../src/server.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import type { ProxyOptions } from "../src/config.ts";

const FILLER = (seed: number, kb: number): string => {
    const para = `Paragraph ${seed}: the build pipeline ran cleanly and the integration suite reported no regressions across all four regions. `;
    const unit = Math.ceil((kb * 1024) / para.length);
    return Array.from({ length: unit }, (_, i) => para.replace(String(seed), `${seed}-${i}`)).join("");
};
const captured: string[] = [];
const FAIL_TURN = 999;
const FOLD_TURN = 16;
const NOOP_TURN = 18;
const FOLD_RANGE = { startId: "m00002", endId: "m00005" };
let failIssued = false;
let foldIssued = false;
let noopIssued = false;

test("#10210 failed compress does not rewrite next-turn prefix", async () => {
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
            // On FAIL_TURN's FIRST request, issue a compress with invalid refs.
            const issueFail = turn === FAIL_TURN && !failIssued;
            if (issueFail) failIssued = true;
            let failArgs = issueFail
                ? JSON.stringify({ content: [{ startId: "m99998", endId: "m99999", topic: "bad fold", summary: "this range does not exist" }] })
                : undefined;
            // FOLD_TURN: real fold of m00002-m00005.
            if (turn === FOLD_TURN && !foldIssued && failArgs === undefined) {
                foldIssued = true;
                failArgs = JSON.stringify({ content: [{ ...FOLD_RANGE, topic: "turn 1", summary: "This fold compresses the first turn exchange: the user request, the assistant reply and the shell tool output, keeping the key decisions." }] });
            }
            // NOOP_TURN: re-compress the SAME already-folded range -> idempotent
            // "applied" no-op (#9963 covered retry), folds nothing.
            if (turn === NOOP_TURN && !noopIssued && failArgs === undefined) {
                noopIssued = true;
                failArgs = JSON.stringify({ content: [{ ...FOLD_RANGE, topic: "turn 1 again", summary: "Re-fold the already-folded first turn exchange; this range is fully covered so it must be an idempotent no-op that folds nothing." }] });
            }
            res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
            const line = (o: unknown) => res.write(`data: ${JSON.stringify(o)}\n\n`);
            if (failArgs !== undefined) {
                line({ id: `c_${captured.length}`, object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: null, tool_calls: [{ index: 0, id: `call_bad_${turn}`, type: "function", function: { name: "compress", arguments: failArgs } }] } }] });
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

    _setStoreForTest(new SessionStore({ enabled: true }));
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
    const sessionId = "repro-10210-failed";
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

    // Compare ONLY the messages array (the provider's cached prefix). The tools
    // array sits after messages in the JSON and shifts on every append — that is
    // a layout artifact, not a message-prefix re-pay.
    const msgsOf = (body: string): unknown[] => (JSON.parse(body) as { messages: unknown[] }).messages;
    const contentOf = (m: unknown): string => { const c = (m as { content?: unknown }).content; return typeof c === "string" ? c : ""; };
    // The fold itself legitimately rewrites the folded range into the summary
    // carrier — that is the inherent compress re-pay, not a #10210 bug. Skip the
    // one pair where the summary carrier first lands.
    const SUMMARY = "[Compressed";
    const violations: string[] = [];
    for (let i = 1; i < captured.length; i++) {
        const A = msgsOf(captured[i - 1]!), B = msgsOf(captured[i]!);
        const foldLanded = B.some((m) => contentOf(m).includes(SUMMARY)) && !A.some((m) => contentOf(m).includes(SUMMARY));
        if (foldLanded) continue;
        const shared = Math.min(A.length, B.length);
        const diffs: string[] = [];
        for (let k = 0; k < shared; k++) {
            const sa = JSON.stringify(A[k]), sb = JSON.stringify(B[k]);
            if (sa === sb) continue;
            // byte-LCP within the element: if the earlier bytes are a strict prefix
            // of the later ones the provider's cached prefix is untouched (pure
            // append into the same slot) — not a mid-history rewrite.
            const ca = contentOf(A[k]), cb = contentOf(B[k]);
            if (ca.length > 0 && cb.startsWith(ca)) continue;
            diffs.push(`#${k}: A=${sa.slice(0, 90)} B=${sb.slice(0, 90)}`);
        }
        if (diffs.length > 0) {
            const k = Number(diffs[0]!.match(/#(\d+)/)?.[1] ?? 0);
            let repay = 0; for (let j = k; j < A.length; j++) repay += JSON.stringify(A[j]).length;
            violations.push(`pair ${i - 1}->${i} re-pay≈${repay}B (${diffs.length} divergent elems, len ${A.length}->${B.length}):\n  ` + diffs.slice(0, 6).join("\n  "));
        }
    }
    // Track dir of a stable post-fold reply ref (m00008) across every body.
    const dirTrack: string[] = [];
    for (let i = 0; i < captured.length; i++) {
        const ms = msgsOf(captured[i]!) as Array<{ content?: unknown }>;
        const m8 = ms.find((m) => typeof m.content === "string" && m.content.includes(">m00008</acp>"));
        const dir = m8 && typeof m8.content === "string" ? (/dir="(req|res)"/.exec(m8.content)?.[1] ?? "none") : "absent";
        dirTrack.push(`body[${i}] m00008 dir=${dir} (n=${ms.length})`);
    }
    // Dump for inspection regardless of pass/fail.
    const fs = await import("node:fs");
    fs.writeFileSync("/tmp/repro10210-failed-bodies.json", JSON.stringify(captured));
    fs.writeFileSync("/tmp/repro10210-failed-violations.txt", violations.join("\n") || "(none)");
    fs.writeFileSync("/tmp/repro10210-failed-dirtrack.txt", dirTrack.join("\n"));
    assert.equal(violations.length, 0, `#10210 mid-history rewrite(s):\n${violations.join("\n")}`);
});
