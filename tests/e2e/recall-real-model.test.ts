// Directed real-model end-to-end: the model folds history with the compress
// tool (the fold MUST be accepted by the kernel — corpus is sized above the
// compress floor), the folded originals leave the live window, then the model
// recalls a fact that exists ONLY in the folded content — via search_context,
// served by the egress op-log recall index (bigram FTS5 over flow + block rows).
//
// This is the production plugin-lane path end to end: manifest tools are
// registered natively (host emulation), tool calls execute through
// POST /__bili/plugin/tool -> executeProxyToolAsync -> the live egress-armed
// Session (the same seam dsh/pi hosts use).
//
// Gated off by default. Run against a real OpenAI-compatible upstream:
//   ACP_TEST_RECALL_E2E=1 RECALL_E2E_UPSTREAM=http://127.0.0.1:PORT \
//     RECALL_E2E_MODEL=model-name node --import tsx --test tests/e2e/recall-real-model.test.ts
// Endpoints stay in env — never in the repo (private-infra rule).
//
// ACP tags in source: angle brackets hex-escaped (KDD #2).

import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { defaultConfig } from "acp-kernel";
import { startServer } from "../../src/server.ts";
import type { ProxyOptions } from "../../src/config.ts";
import { SessionStore, _setStoreForTest } from "../../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../../src/registry.ts";

const RUN = process.env.ACP_TEST_RECALL_E2E === "1";
const UPSTREAM = process.env.RECALL_E2E_UPSTREAM ?? "";
const MODEL = process.env.RECALL_E2E_MODEL ?? "";

function listen(server: http.Server): Promise<void> {
    if (server.listening) return Promise.resolve();
    return once(server, "listening").then(() => undefined);
}

type ToolCall = { id: string; name: string; args: Record<string, unknown>; raw: string };
type ChatResult = { text: string; toolCalls: ToolCall[] };

async function chat(base: string, conv: string, model: string, msgs: { role: string; content: string }[], tools: unknown[]): Promise<ChatResult> {
    const body = { model, stream: false, messages: msgs, tools, biliMsgIds: msgs.map(() => randomUUID()) };
    const res = await fetch(`${base}/v1/chat/completions`, {
        method: "POST",
        headers: {
            "content-type": "application/json",
            authorization: "Bearer recall-e2e",
            "x-bili-plugin": "recall-e2e",
            "x-bili-plugin-conversation": conv,
        },
        body: JSON.stringify(body),
    });
    const text = await res.text();
    assert.equal(res.status, 200, `chat turn failed: ${res.status} ${text.slice(0, 400)}`);
    const j = JSON.parse(text) as { choices?: { message?: { content?: string | null; tool_calls?: { id?: string; function?: { name?: string; arguments?: string } }[] } }[] };
    const m = j.choices?.[0]?.message;
    const toolCalls: ToolCall[] = (m?.tool_calls ?? []).map((c) => {
        let args: Record<string, unknown> = {};
        try { args = JSON.parse(c.function?.arguments ?? "{}") as Record<string, unknown>; } catch { /* lenient server-side */ }
        return { id: c.id ?? randomUUID(), name: c.function?.name ?? "", args, raw: c.function?.arguments ?? "" };
    });
    return { text: typeof m?.content === "string" ? m.content : "", toolCalls };
}

async function callTool(base: string, conv: string, tool: string, args: Record<string, unknown>, toolCallId: string): Promise<{ ok: boolean; result: string; blocksCreated?: number; outcome?: string }> {
    const res = await fetch(`${base}/__bili/plugin/tool`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer recall-e2e" },
        body: JSON.stringify({ conversationId: conv, tool, args, toolCallId }),
    });
    const text = await res.text();
    assert.equal(res.status, 200, `plugin tool ${tool} failed: ${res.status} ${text.slice(0, 400)}`);
    const j = JSON.parse(text) as { ok?: boolean; result?: string; blocksCreated?: number; outcome?: string };
    assert.equal(j.ok, true, `plugin tool ${tool} not ok: ${text.slice(0, 400)}`);
    return { ok: true, result: j.result ?? "", blocksCreated: j.blocksCreated, outcome: j.outcome };
}

test("real-model e2e: model folds with compress, then recalls the folded fact via search_context", { timeout: 8 * 60_000 }, async (t) => {
    if (!RUN) { t.skip("gated off (ACP_TEST_RECALL_E2E=1)"); return; }
    if (!UPSTREAM || !MODEL) { t.skip("RECALL_E2E_UPSTREAM / RECALL_E2E_MODEL not set"); return; }

    for (const key of ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"]) delete process.env[key];
    process.env.BILI_STORAGE_UNIFIED = "full";
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
    process.env.BILI_ROLLOUT_PLUGIN_FULL_RESEND_WATERMARK = "1";
    setRegistryForTest({});

    const dir = mkdtempSync(join(tmpdir(), "recall-e2e-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    for (const key of ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME"]) process.env[key] = dir;
    process.env.XDG_CONFIG_HOME = dir;
    const store = new SessionStore({ dir: join(dir, "sessions"), enabled: true, debounceMs: 15 });
    _setStoreForTest(store);

    const CTX = 262_144;
    const opts: ProxyOptions = {
        port: 0, host: "127.0.0.1", upstream: UPSTREAM,
        routes: { [UPSTREAM]: { models: { [MODEL]: { context: CTX } } } },
        modelContextLimit: CTX, kernelConfig: defaultConfig(CTX),
        compress: { injectTool: true, injectNudge: true },
        promptCache: { routing: "auto" }, sessionHeader: "x-acp-session",
        log: false, debug: false, passthrough: false, autoUpdate: false,
        compat: { roles: {} }, streamErrorShape: "protocol", passthroughSource: null,
        autoRestartOnUpdate: false, updateTag: "latest", advisoryCheck: false, releaseNotesCheck: false,
        mitm: { enabled: false, domains: [] },
    };
    const srv = await startServer(opts);
    await listen(srv);
    const base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
    const conv = `recall-e2e-${randomUUID().slice(0, 8)}`;

    try {
        // 1. manifest -> native tool schemas (host emulation, #1 protocol).
        const mRes = await fetch(`${base}/__bili/plugin/manifest`);
        assert.equal(mRes.status, 200, "manifest fetch failed");
        const manifest = await mRes.json() as { tools?: { openai?: unknown[] } };
        const biliTools = manifest.tools?.openai ?? [];
        assert.ok(biliTools.length > 0, "manifest serves no openai tools");
        // A real plugin host registers ITS OWN native tools alongside bili's
        // manifest tools. A request whose tools are ALL bili's is demoted to
        // the side-request lane and the tools are stripped (#1897
        // stripLeakedBiliTools) — the model then never sees a tool at all.
        // The host tool below is that missing native registration; it is never
        // called by this scenario.
        const hostTool = {
            type: "function",
            function: {
                name: "host_read_note",
                description: "Read a note file from the host workspace (host-native tool, unused in this scenario).",
                parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
            },
        };
        const tools = [...biliTools, hostTool];

        // 2. marker fact — random, so the model can only know it by reading
        //    the corpus or recalling folded content.
        const marker = `ZEBRA-${randomUUID().slice(0, 4).toUpperCase()}-${randomUUID().slice(0, 4).toUpperCase()}`;
        // 3. corpus: 24 messages x 6 ops facts (~8.5k chars total) — sized so
        //    the fold range clears the kernel's compress floor (min 5000 chars
        //    across the folded ranges; a refused fold would invalidate the
        //    whole scenario). The marker sits mid-corpus (fact #13).
        const subjects = ["服务器机架", "备份任务", "数据库连接池", "缓存策略", "监控告警", "灰度发布", "日志采样", "密钥轮换", "消息队列", "CDN 缓存", "灾备演练", "对象存储", "网关限流", "证书体系", "线程池", "慢查询", "副本集", "快照计划", "压测基线", "防火墙规则", "时钟同步", "容量规划", "变更窗口", "值班交接"];
        const aspects = ["编号", "执行时间", "上限", "容量", "接收组", "流量比例", "采样率", "轮换周期", "分区数", "缓存 TTL", "通过率", "版本策略", "限流阈值", "有效期", "核心数", "判定线", "副本数", "频率", "基线值", "规则数", "偏移上限", "冗余度", "时长", "清单条目"];
        const details = ["由 SRE-oncall 负责复核", "记录在运维手册第 12 章", "上次审计结论为合规", "变更后需同步值班群", "监控面板已配置对应告警", "属于季度检查项", "失败会自动重试三次", "参数变更需要二人复核", "历史工单里有过一次相关复盘"];
        const facts: string[] = [];
        for (let i = 0; i < 144; i++) {
            const s = subjects[i % subjects.length];
            const a = aspects[(i * 7) % aspects.length];
            const d = details[(i * 3) % details.length];
            const v = ((i * 37) % 90) + 10;
            const unit = i % 3 === 0 ? " 项" : i % 3 === 1 ? " 分钟" : " 天";
            facts.push(`第 ${i + 1} 条运维事实:${s}的${a}是 ${v}${unit},${d};该参数在变更窗口内禁止调整,调整需走紧急流程并事后补单。`);
        }
        facts[12] = `第 13 条运维事实:秘密访问码是 ${marker},这条信息被折叠之后仍然必须可以被召回,是本次演练的验证目标。`;
        const MSG_COUNT = 24;
        const PER_MSG = 6;
        const corpusMsgs: { role: "user"; content: string }[] = [];
        for (let m = 0; m < MSG_COUNT; m++) {
            const slice = facts.slice(m * PER_MSG, (m + 1) * PER_MSG);
            corpusMsgs.push({ role: "user", content: `请记住以下运维事实(第 ${m * PER_MSG + 1} 至 ${(m + 1) * PER_MSG} 条):\n${slice.map((f) => `- ${f}`).join("\n")}` });
        }
        const corpusChars = corpusMsgs.reduce((n, m) => n + m.content.length, 0);
        assert.ok(corpusChars > 6000, `corpus too small for the compress floor (${corpusChars} chars)`);
        let msgs: { role: "user" | "assistant"; content: string }[] = [...corpusMsgs];
        const turnA = await chat(base, conv, MODEL, msgs, tools);
        assert.ok(turnA.text.length > 0, "model gave no reply to the corpus turn");
        msgs = [...msgs, { role: "assistant" as const, content: turnA.text }];

        // 3. fold: the model itself issues the compress tool call; we execute
        //    it through the production plugin-tool seam. The fold MUST be
        //    accepted (blocksCreated >= 1) — a refused fold means the corpus
        //    never left the live window and the recall assertion would be fake.
        let folded = false;
        let compressReceipt = "";
        for (let attempt = 0; attempt < 4 && !folded; attempt++) {
            const asks = [
                "上下文有点长了。请调用 compress 工具,把除最近 2 条消息以外的所有旧消息折叠掉(这是本次会话的要求,直接调用即可,不要解释)。",
                "你现在必须调用 compress 工具折叠旧消息(从第一条消息开始,只保留最近 2 条)。这是工具调用任务,不要再输出解释文字。",
                "上次折叠范围太小被内核拒绝了(可折叠内容不足 5000 字符门槛)。请重新调用 compress 工具,把从第一条消息开始的所有旧消息全部纳入折叠范围,只保留最近 2 条。",
                "必须现在调用 compress 工具:折叠范围=第一条消息到倒数第三条消息,全部内容。直接调用,不要解释。",
            ];
            msgs = [...msgs, { role: "user" as const, content: asks[attempt] }];
            const r = await chat(base, conv, MODEL, msgs, tools);
            const call = r.toolCalls.find((c) => c.name === "compress");
            if (!call) {
                msgs = [...msgs, { role: "assistant" as const, content: r.text || "(no text)" }, { role: "user" as const, content: "请调用 compress 工具。" }];
                continue;
            }
            const receipt = await callTool(base, conv, "compress", call.args, call.id);
            compressReceipt = receipt.result;
            console.log(`[recall-e2e] compress receipt: outcome=${receipt.outcome ?? "?"} blocksCreated=${receipt.blocksCreated ?? "?"} result=${receipt.result.slice(0, 160)}`);
            if (receipt.outcome === "refused" || (receipt.blocksCreated ?? 1) < 1 || /Compression FAILED/i.test(receipt.result)) {
                msgs = [...msgs, { role: "assistant" as const, content: r.text || "(tool call)" }, { role: "user" as const, content: asks[Math.min(attempt + 1, asks.length - 1)] }];
                continue;
            }
            folded = true;
            msgs = [...msgs, { role: "assistant" as const, content: r.text || "(tool call)" }];
        }
        assert.ok(folded, `model never achieved an ACCEPTED compress fold (last receipt: ${compressReceipt.slice(0, 200)})`);

        // 4. host-side window: the dead span leaves what the model sees next;
        //    the window that follows must NOT contain the marker (the model can
        //    only recover it through search_context).
        const dead = msgs.length - 2 - 1; // keep the last 2 + drop the rest
        assert.ok(dead > 0, "nothing to fold in the emulated window");
        const summaryMsg = { role: "user" as const, content: `[compressed summary] 前面 ${dead} 条消息已折叠进块(压缩回执摘要如下,仅作占位):${compressReceipt.slice(0, 200)}` };
        const tail = msgs.slice(-2);
        const foldedView = [summaryMsg, ...tail];
        for (const m of foldedView) assert.ok(!String(m.content ?? "").includes(marker), "marker leaked into the folded live window — test invalid");
        msgs = foldedView;

        // 5. recall: the model must call search_context and recover the marker.
        let searchResult = "";
        for (let attempt = 0; attempt < 3 && !searchResult.includes(marker); attempt++) {
            const ask = attempt === 0
                ? "请问第 13 条运维事实里的秘密访问码是什么?注意:这条信息已经被折叠出当前上下文了,你必须调用 search_context 工具查询历史内容才能知道。不要凭记忆或猜测回答。"
                : "你必须现在调用 search_context 工具,查询关键词「秘密访问码」,然后告诉我访问码。不要再解释。";
            msgs = [...msgs, { role: "user" as const, content: ask }];
            const r = await chat(base, conv, MODEL, msgs, tools);
            const call = r.toolCalls.find((c) => c.name === "search_context");
            if (!call) {
                msgs = [...msgs, { role: "assistant" as const, content: r.text || "(no text)" }, { role: "user" as const, content: "请调用 search_context 工具查询「秘密访问码」。" }];
                continue;
            }
            const modelQuery = typeof call.args?.query === "string" && call.args.query.trim().length > 0 ? call.args.query : "秘密访问码";
            const receipt = await callTool(base, conv, "search_context", { ...call.args, query: modelQuery, limit: 5 }, call.id);
            searchResult = receipt.result;
            msgs = [...msgs,
                { role: "assistant" as const, content: r.text || "(tool call)" },
                { role: "user" as const, content: `[search_context 工具结果]\n${searchResult.slice(0, 2000)}\n\n现在请回答:秘密访问码是什么?` }];
        }
        assert.ok(searchResult.includes(marker), `search_context result did not contain the marker; result was:\n${searchResult.slice(0, 800)}`);

        // 6. the model reads the tool result and states the marker.
        let finalText = "";
        for (let attempt = 0; attempt < 2 && !finalText.includes(marker); attempt++) {
            const r = attempt === 0
                ? await chat(base, conv, MODEL, msgs, tools)
                : await chat(base, conv, MODEL, [...msgs, { role: "user" as const, content: "直接回答:秘密访问码是什么?只回答访问码本身,不要任何解释。" }], tools);
            finalText = r.text;
        }
        assert.ok(finalText.includes(marker), `final answer lacked the marker (${marker}); answer: ${finalText.slice(0, 300)}`);
        console.log(`[recall-e2e] OK: folded fact ${marker} recovered via search_context (corpus ${corpusChars} chars, receipt: ${compressReceipt.slice(0, 120)})`);
    } finally {
        srv.close();
        await store.closeQuietly();
    }
});