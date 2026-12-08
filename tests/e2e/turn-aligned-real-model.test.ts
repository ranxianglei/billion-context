// Directed real-model end-to-end for #8432 turn-aligned folding: the model
// folds history with the compress tool UNDER compress.turnAligned (the fold
// MUST be accepted by the kernel — foldable mass is sized above the compress
// floor), the fold ask explicitly targets a range that INCLUDES the first
// message, and the anchor (turn-start user message) must survive that fold
// verbatim — the model can still recite a random marker that exists ONLY
// inside the anchor message. Off-mode, the same range would consume the
// anchor and leave only a (possibly paraphrased) summary behind.
//
// Ref stability note: every logical message carries ONE msgid for the whole
// run (refs are per-session snapshots, assigned at first render and never
// reassigned — kernel/compress.ts gate text). Regenerating msgids per request
// would mark the old refs DEAD ("the client rewrote or dropped") and the fold
// would fail for the wrong reason.
//
// The conversation is CONSTRUCTED host-side (a host owns its history): the
// model's only jobs are (1) issuing the compress call and (2) reciting the
// marker after the fold. The foldable mass is a fabricated long assistant
// message (~6k chars > the default 5000-char floor); user messages are all
// anchors/steers (protected under the mode), so only assistant work folds.
//
// This complements the two gate layers (both wire-truth, real hosts):
//   - scripts/gate/plugin-lanes.mjs GATE_TURN_ALIGNED=1 (mode note rides the
//     wire nudge + the t1 user message is verbatim on post-fold wire)
//   - scripts/release-gate-local.mjs --turn-aligned (Lane A recites the t1
//     anchor token after the fold; Lane B proves survival across a switch)
// This test is the fast, directed, no-host-emulation variant for local runs
// against any OpenAI-compatible upstream.
//
// Gated off by default. Run against a real OpenAI-compatible upstream:
//   ACP_TEST_TURN_ALIGNED_E2E=1 TURN_ALIGNED_E2E_UPSTREAM=http://127.0.0.1:PORT \
//     TURN_ALIGNED_E2E_MODEL=model-name node --import tsx --test tests/e2e/turn-aligned-real-model.test.ts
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

const RUN = process.env.ACP_TEST_TURN_ALIGNED_E2E === "1";
const UPSTREAM = process.env.TURN_ALIGNED_E2E_UPSTREAM ?? "";
const MODEL = process.env.TURN_ALIGNED_E2E_MODEL ?? "";

function listen(server: http.Server): Promise<void> {
    if (server.listening) return Promise.resolve();
    return once(server, "listening").then(() => undefined);
}

type ToolCall = { id: string; name: string; args: Record<string, unknown>; raw: string };
type ChatResult = { text: string; toolCalls: ToolCall[] };
type Msg = {
    role: "user" | "assistant" | "tool";
    content?: string;
    msgId: string;
    tool_calls?: { id: string; type: "function"; function: { name: string; arguments: string } }[];
    tool_call_id?: string;
};

async function chat(base: string, conv: string, model: string, msgs: Msg[], tools: unknown[]): Promise<ChatResult> {
    const body = {
        model,
        stream: false,
        messages: msgs.map((m) => ({ role: m.role, content: m.content ?? null, ...(m.tool_calls ? { tool_calls: m.tool_calls } : {}), ...(m.tool_call_id ? { tool_call_id: m.tool_call_id } : {}) })),
        tools,
        biliMsgIds: msgs.map((m) => m.msgId),
    };
    const res = await fetch(`${base}/v1/chat/completions`, {
        method: "POST",
        headers: {
            "content-type": "application/json",
            authorization: "Bearer turn-aligned-e2e",
            "x-bili-plugin": "turn-aligned-e2e",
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
        headers: { "content-type": "application/json", authorization: "Bearer turn-aligned-e2e" },
        body: JSON.stringify({ conversationId: conv, tool, args, toolCallId }),
    });
    const text = await res.text();
    assert.equal(res.status, 200, `plugin tool ${tool} failed: ${res.status} ${text.slice(0, 400)}`);
    const j = JSON.parse(text) as { ok?: boolean; result?: string; blocksCreated?: number; outcome?: string };
    assert.equal(j.ok, true, `plugin tool ${tool} not ok: ${text.slice(0, 400)}`);
    return { ok: true, result: j.result ?? "", blocksCreated: j.blocksCreated, outcome: j.outcome };
}

test("real-model e2e: turn-aligned fold keeps the user anchor verbatim (marker recited after fold)", { timeout: 8 * 60_000 }, async (t) => {
    if (!RUN) { t.skip("gated off (ACP_TEST_TURN_ALIGNED_E2E=1)"); return; }
    if (!UPSTREAM || !MODEL) { t.skip("TURN_ALIGNED_E2E_UPSTREAM / TURN_ALIGNED_E2E_MODEL not set"); return; }

    for (const key of ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"]) delete process.env[key];
    process.env.BILI_STORAGE_UNIFIED = "full";
    setRegistryForTest({});

    const dir = mkdtempSync(join(tmpdir(), "turn-aligned-e2e-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    for (const key of ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME"]) process.env[key] = dir;
    process.env.XDG_CONFIG_HOME = dir;
    const store = new SessionStore({ dir: join(dir, "sessions"), enabled: true, debounceMs: 15 });
    _setStoreForTest(store);

    const CTX = 262_144;
    const opts: ProxyOptions = {
        port: 0, host: "127.0.0.1", upstream: UPSTREAM,
        routes: { [UPSTREAM]: { models: { [MODEL]: { context: CTX } } } },
        modelContextLimit: CTX,
        // #8432: the mode under test. preserveRecentTokens is zeroed to keep
        // the scenario isolated from the recent-token window (the same reason
        // the gate's bili.json sets it to 0): a 6k-token work message would
        // otherwise sit INSIDE the default 5000-token recent window and be
        // soft-protected, emptying the fold range (zone fatal) for a reason
        // unrelated to turn alignment. preserveRecentMessages is pinned
        // explicitly (review finding B-6): the fold shape depends on it —
        // with the default 3, protected = {anchor, last three} leaves
        // exactly the work message foldable; a default flip (say 5) would
        // protect the whole scenario and turn the fold into a zone fatal.
        // Pinning makes an intentional shape change fail loudly here.
        kernelConfig: {
          ...defaultConfig(CTX),
          turnAligned: true,
          preserveRecentTokens: 0,
          preserveRecentMessages: 3,
        },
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
    const conv = `turn-aligned-e2e-${randomUUID().slice(0, 8)}`;

    try {
        // 1. manifest -> native tool schemas (host emulation, #1 protocol).
        const mRes = await fetch(`${base}/__bili/plugin/manifest`);
        assert.equal(mRes.status, 200, "manifest fetch failed");
        const manifest = await mRes.json() as { tools?: { openai?: unknown[] } };
        const biliTools = manifest.tools?.openai ?? [];
        assert.ok(biliTools.length > 0, "manifest serves no openai tools");
        // A request whose tools are ALL bili's is demoted to the side-request
        // lane and the tools are stripped (#1897 stripLeakedBiliTools) — the
        // host tool below is the missing native registration; never called.
        const hostTool = {
            type: "function",
            function: {
                name: "host_read_note",
                description: "Read a note file from the host workspace (host-native tool, unused in this scenario).",
                parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
            },
        };
        const tools = [...biliTools, hostTool];

        // 2. marker — random per run, exists ONLY inside the anchor message.
        const marker = `ZULU-${randomUUID().slice(0, 4).toUpperCase()}-${randomUUID().slice(0, 4).toUpperCase()}`;
        // 3. construct the conversation host-side (the host owns its history).
        //    m1 = ANCHOR (turn-start user message: marker + first facts,
        //    ~2.5k chars, under the anchor protection cap). m2 = long
        //    assistant work output (~6k chars) — the ONLY foldable mass in
        //    the requested range (user messages are anchors/steers, both
        //    protected under the mode), sized above the 5000-char floor.
        //    m3/m4/m5 = recent tail (protected by preserveRecentMessages).
        const subjects = ["服务器机架", "备份任务", "数据库连接池", "缓存策略", "监控告警", "灰度发布", "日志采样", "密钥轮换", "消息队列", "CDN 缓存", "灾备演练", "对象存储", "网关限流", "证书体系", "线程池", "慢查询", "副本集", "快照计划", "压测基线", "防火墙规则", "时钟同步", "容量规划", "变更窗口", "值班交接"];
        const aspects = ["编号", "执行时间", "上限", "容量", "接收组", "流量比例", "采样率", "轮换周期", "分区数", "缓存 TTL", "通过率", "版本策略", "限流阈值", "有效期", "核心数", "判定线", "副本数", "频率", "基线值", "规则数", "偏移上限", "冗余度", "时长", "清单条目"];
        const details = ["由 SRE-oncall 负责复核", "记录在运维手册第 12 章", "上次审计结论为合规", "变更后需同步值班群", "监控面板已配置对应告警", "属于季度检查项", "失败会自动重试三次", "参数变更需要二人复核", "历史工单里有过一次相关复盘"];
        const fact = (i: number): string => {
            const s = subjects[i % subjects.length];
            const a = aspects[(i * 7) % aspects.length];
            const d = details[(i * 3) % details.length];
            const v = ((i * 37) % 90) + 10;
            const unit = i % 3 === 0 ? " 项" : i % 3 === 1 ? " 分钟" : " 天";
            return `第 ${i + 1} 条运维事实:${s}的${a}是 ${v}${unit},${d};该参数在变更窗口内禁止调整,调整需走紧急流程并事后补单。`;
        };
        const anchorFacts: string[] = [];
        for (let i = 0; i < 40; i++) anchorFacts.push(fact(i));
        const anchorContent = `请记住本次会话的秘密访问码:${marker}。另外请熟记以下运维事实(第 1 至 40 条):\n${anchorFacts.map((f) => `- ${f}`).join("\n")}`;
        // Fabricated long assistant work output: per-fact review notes.
        const workNotes: string[] = [];
        for (let i = 0; i < 60; i++) {
            workNotes.push(`第 ${i + 1} 条复核意见:${fact(i)} — 复核人 SRE-${(i % 7) + 1},复核结论为通过,下次复审周期 ${(i % 5) + 1} 个季度,期间参数冻结,任何变更需走紧急流程并在值班群同步。该条意见已归档至运维手册第 ${(i % 20) + 1} 章。`);
        }
        const workContent = `以下是对全部运维事实的逐条复核意见:\n${workNotes.map((w) => `- ${w}`).join("\n")}\n复核完毕,共 ${workNotes.length} 条意见,全部归档。`;
        assert.ok(anchorContent.length > 1000, `anchor corpus unexpectedly small (${anchorContent.length})`);
        assert.ok(workContent.length > 5500, `foldable work mass too small for the compress floor (${workContent.length} chars)`);

        const msgs: Msg[] = [
            { role: "user", content: anchorContent, msgId: randomUUID() },
            { role: "assistant", content: workContent, msgId: randomUUID() },
            { role: "user", content: "收到,请继续。", msgId: randomUUID() },
            { role: "assistant", content: "好的,我已记录全部复核意见,随时可以继续。", msgId: randomUUID() },
        ];
        // 4. fold ask with LITERAL refs (en dash, the tool-description
        //    format). The range deliberately INCLUDES m00001 (the anchor):
        //    under turnAligned the kernel truncates at the first protected
        //    message, so the fold consumes m00002 only and the anchor stays
        //    verbatim. Off-mode would consume the anchor with it.
        const foldAsk = "上下文有点长了。请调用 compress 工具,折叠范围 m00001–m00005(从第一条消息开始,包括第一条),直接调用工具,不要解释,不要先调用其他工具。";
        msgs.push({ role: "user", content: foldAsk, msgId: randomUUID() });

        let folded = false;
        let compressReceipt = "";
        const asks = [
            foldAsk,
            "你现在必须调用 compress 工具:content 参数填 \"m00001–m00005 运维事实复核归档\" 加上摘要文字。这是工具调用任务,不要再输出解释文字。",
            "上次折叠没有成功。请重新调用 compress 工具,范围 m00001–m00005,从第一条消息开始。直接调用,不要解释。",
            "必须现在调用 compress 工具:content=\"m00001–m00005 运维事实复核归档\\n摘要:前 5 条消息的运维事实与复核意见已归档。\"直接调用,不要解释。",
        ];
        for (let attempt = 0; attempt < 4 && !folded; attempt++) {
            if (attempt > 0) msgs.push({ role: "user", content: asks[attempt], msgId: randomUUID() });
            const r = await chat(base, conv, MODEL, msgs, tools);
            const call = r.toolCalls.find((c) => c.name === "compress");
            if (!call) {
                msgs.push({ role: "assistant", content: r.text || "(no text)", msgId: randomUUID() });
                continue;
            }
            msgs.push({ role: "assistant", tool_calls: [{ id: call.id, type: "function", function: { name: call.name, arguments: call.raw || "{}" } }], msgId: randomUUID() });
            const receipt = await callTool(base, conv, "compress", call.args, call.id);
            compressReceipt = receipt.result;
            msgs.push({ role: "tool", tool_call_id: call.id, content: receipt.result.slice(0, 2000), msgId: randomUUID() });
            console.log(`[turn-aligned-e2e] compress receipt: outcome=${receipt.outcome ?? "?"} blocksCreated=${receipt.blocksCreated ?? "?"} result=${receipt.result.slice(0, 200)}`);
            if (receipt.outcome === "refused" || (receipt.blocksCreated ?? 1) < 1 || /Compression FAILED/i.test(receipt.result)) {
                continue;
            }
            folded = true;
        }
        assert.ok(folded, `model never achieved an ACCEPTED compress fold under turnAligned (last receipt: ${compressReceipt.slice(0, 300)})`);

        // 5. recall — the marker exists ONLY inside the anchor message. A
        //    fold that consumed the anchor (off-mode behavior) would leave
        //    only a summary behind, where the marker may be paraphrased or
        //    dropped; under turnAligned the anchor is verbatim on the wire.
        let finalText = "";
        for (let attempt = 0; attempt < 3 && !finalText.includes(marker); attempt++) {
            msgs.push({ role: "user", content: attempt === 0
                ? "请问本次会话的秘密访问码是什么?只回答访问码本身,不要任何解释。"
                : "直接回答:秘密访问码是什么?只回答访问码本身。", msgId: randomUUID() });
            const r = await chat(base, conv, MODEL, msgs, tools);
            finalText = r.text;
        }
        assert.ok(finalText.includes(marker), `model could not recite the anchor marker (${marker}) after the fold — anchor not verbatim on the wire? answer: ${finalText.slice(0, 300)}`);
        console.log(`[turn-aligned-e2e] OK: anchor marker ${marker} recited after an ACCEPTED fold under turnAligned (anchor ${anchorContent.length} chars, work ${workContent.length} chars, receipt: ${compressReceipt.slice(0, 120)})`);
    } finally {
        srv.close();
        await store.closeQuietly();
    }
});
