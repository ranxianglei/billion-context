import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { defaultConfig } from "acp-kernel";
import type { BiliMessage } from "acp-kernel/wire";
import { startServer } from "../src/server.ts";
import type { ProxyOptions } from "../src/config.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { setLogCapture } from "../src/logger.ts";
import {
    buildEgressViewRows,
    recordEgressTurn,
    stampEgressOpCitations,
    type EgressSourceMsg,
} from "../src/storage/egress-record.ts";
import type { EgressOp, EgressViewRow } from "../src/storage/egress-state.ts";
import { stampEgressRids } from "../src/server/egress-lane-io.ts";
import { buildAck, currentBaseRid, lastReqRidInView } from "../src/server/envelope.ts";

function listen(server: http.Server): Promise<void> {
    if (server.listening) return Promise.resolve();
    return once(server, "listening").then(() => undefined);
}

const RES_TAG = (rid: number, tokens = 5, type = "text") =>
    `\x3cacp dir="res" tokens="${tokens}" type="${type}"\x3em${String(rid).padStart(5, "0")}\x3c/acp\x3e\n`;

const REQ_TAG = (rid: number, tokens = 5, type = "text") =>
    `\x3cacp dir="req" tokens="${tokens}" type="${type}"\x3em${String(rid).padStart(5, "0")}\x3c/acp\x3e\n`;

test("buildEgressViewRows never mutates caller msg.id on dir=res without sidecars and respects existing server r<rid>", () => {
    const rawMsg: EgressSourceMsg = {
        id: "",
        role: "assistant",
        contentType: "text",
        text: `${RES_TAG(10)}hello from model`,
    };
    const rows = buildEgressViewRows([rawMsg], "sys");
    assert.equal(rawMsg.id, "", "caller message object must not be mutated in place");
    assert.equal(rows.length, 2);
    assert.equal(rows[1]!.declaredRid, 10);
    assert.equal(rows[1]!.direction, "res");
    assert.equal((JSON.parse(rows[1]!.bytes) as { id?: string }).id, "r10");

    // Once ingress has stamped an authoritative server rid (r18), buildEgressViewRows
    // must NOT downgrade bytes.id back to the stale declared res rid (r10).
    const stampedMsg: EgressSourceMsg = {
        id: "r18",
        role: "assistant",
        contentType: "text",
        text: `${RES_TAG(10)}hello from model`,
    };
    const stampedRows = buildEgressViewRows([stampedMsg], "sys");
    assert.equal(stampedRows[1]!.rid, 18);
    assert.equal((JSON.parse(stampedRows[1]!.bytes) as { id?: string }).id, "r18");
    assert.equal(stampedMsg.id, "r18");
});

test("stampEgressRids rewrites stale r<old> and keeps id aligned with ledgerSeq when dir=res bind is rejected", () => {
    const dir = mkdtempSync(join(tmpdir(), "bili-issue9087-stale-r-"));
    test.after(() => rmSync(dir, { recursive: true, force: true }));
    const prevEnv = {
        BILI_CONFIG_FILE: process.env.BILI_CONFIG_FILE,
        BILI_STORAGE_UNIFIED: process.env.BILI_STORAGE_UNIFIED,
        BILI_TEST_FORCE_FULL_DDL: process.env.BILI_TEST_FORCE_FULL_DDL,
        BILI_ROLLOUT_EGRESS_PLANE: process.env.BILI_ROLLOUT_EGRESS_PLANE,
        BILI_PERSIST_ZSTD: process.env.BILI_PERSIST_ZSTD,
    };
    process.env.BILI_CONFIG_FILE = join(dir, "no-config.json");
    process.env.BILI_STORAGE_UNIFIED = "full";
    process.env.BILI_TEST_FORCE_FULL_DDL = "1";
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
    process.env.BILI_PERSIST_ZSTD = "0";

    const store = new SessionStore({ dir: join(dir, "sessions"), enabled: true, debounceMs: 15 });
    _setStoreForTest(store);
    try {
        const st = store.egressOpLogStore()!;
        const sid = "sess-stale-r-rewrite";
        recordEgressTurn({
            store: st,
            sessionId: sid,
            prev: undefined,
            conversation: [
                { id: "r1", role: "user", contentType: "text", text: "q1" },
                { id: "r2", role: "assistant", contentType: "text", text: "a1" },
            ],
            systemText: "SYS",
            nowMs: 1000,
        });

        const echoedRaw: BiliMessage = {
            id: "",
            role: "assistant",
            contentType: "text",
            text: `${RES_TAG(2)}a1`,
        };
        const staleR: BiliMessage = {
            id: "r2#p1",
            role: "assistant",
            contentType: "text",
            text: `${RES_TAG(2)}a1 part 2`,
        };
        const stamped = stampEgressRids(st, sid, [
            { id: "r1", role: "user", contentType: "text", text: "q1" },
            echoedRaw,
            staleR,
        ], "SYS");

        assert.equal(echoedRaw.id, "", "raw caller msg must stay unmutated");
        assert.equal(stamped[0]!.ledgerSeq, 1);
        assert.equal(stamped[0]!.id, "r1");
        assert.equal(stamped[1]!.ledgerSeq, 3);
        assert.equal(stamped[1]!.id, "r3", "rejected res echo must get id=r<ledgerSeq>, never stale r2");
        assert.equal(stamped[2]!.ledgerSeq, 4);
        assert.equal(stamped[2]!.id, "r4#p1", "stale server r<old>#pN must rewrite to r<ledgerSeq>#pN");
    } finally {
        store.closeQuietly();
        for (const [k, v] of Object.entries(prevEnv)) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
    }
});

test("stampEgressOpCitations canonicalizes stale r<old> on fresh req I ops (text + canonical-skip + tool-call + #pN) without touching client/h_ ids", () => {
    const ops: EgressOp[] = [
        {
            type: "I",
            msgid: "",
            rid: 18,
            after: 9,
            tokens: 4,
            typeTag: "text",
            role: "assistant",
            direction: "req",
            bytes: JSON.stringify({ id: "r10", role: "assistant", contentType: "text", text: "hello" }),
        },
        {
            type: "I",
            msgid: "",
            rid: 19,
            after: 18,
            tokens: 4,
            typeTag: "text",
            role: "assistant",
            direction: "req",
            bytes: JSON.stringify({ id: "r10#p2", role: "assistant", contentType: "tool-call", toolName: "read", toolCallId: "c1", text: "{}" }),
        },
        {
            type: "I",
            msgid: "",
            rid: 20,
            after: 19,
            tokens: 4,
            typeTag: "text",
            role: "assistant",
            direction: "req",
            bytes: JSON.stringify({ id: "r10", role: "assistant", contentType: "text", text: `${REQ_TAG(20, 2)}already tagged` }),
        },
        {
            type: "I",
            msgid: "host-msg-1",
            rid: 21,
            after: 20,
            tokens: 4,
            typeTag: "text",
            role: "user",
            direction: "req",
            bytes: JSON.stringify({ id: "host-msg-1", role: "user", contentType: "text", text: "keep host id" }),
        },
        {
            type: "I",
            msgid: "",
            rid: 22,
            after: 21,
            tokens: 4,
            typeTag: "text",
            role: "user",
            direction: "req",
            bytes: JSON.stringify({ id: "h_0123456789abcdef", role: "user", contentType: "text", text: "keep legacy h_" }),
        },
    ];
    stampEgressOpCitations("sess-stamp-stale-r", ops);
    const b18 = JSON.parse((ops[0] as Extract<EgressOp, { type: "I" }>).bytes) as { id: string; text: string };
    const b19 = JSON.parse((ops[1] as Extract<EgressOp, { type: "I" }>).bytes) as { id: string; text: string };
    const b20 = JSON.parse((ops[2] as Extract<EgressOp, { type: "I" }>).bytes) as { id: string; text: string };
    const b21 = JSON.parse((ops[3] as Extract<EgressOp, { type: "I" }>).bytes) as { id: string };
    const b22 = JSON.parse((ops[4] as Extract<EgressOp, { type: "I" }>).bytes) as { id: string };
    assert.equal(b18.id, "r18");
    assert.ok(b18.text.startsWith(REQ_TAG(18, 2).slice(0, -1)));
    assert.equal(b19.id, "r19#p2");
    assert.equal(b19.text, "{}", "tool-call arguments remain untagged");
    assert.equal(b20.id, "r20", "canonical-skip path must still persist stale r<old> id rewrite");
    assert.equal(b20.text, `${REQ_TAG(20, 2)}already tagged`);
    assert.equal(b21.id, "host-msg-1");
    assert.equal(b22.id, "h_0123456789abcdef");
});

test("lastReqRidInView and buildAck follow view order and never truncate egress_base_rid on a mid-view high rid", () => {
    const dir = mkdtempSync(join(tmpdir(), "bili-issue9087-base-rid-"));
    test.after(() => rmSync(dir, { recursive: true, force: true }));
    const prevEnv = {
        BILI_CONFIG_FILE: process.env.BILI_CONFIG_FILE,
        BILI_STORAGE_UNIFIED: process.env.BILI_STORAGE_UNIFIED,
        BILI_TEST_FORCE_FULL_DDL: process.env.BILI_TEST_FORCE_FULL_DDL,
        BILI_ROLLOUT_EGRESS_PLANE: process.env.BILI_ROLLOUT_EGRESS_PLANE,
        BILI_PERSIST_ZSTD: process.env.BILI_PERSIST_ZSTD,
    };
    process.env.BILI_CONFIG_FILE = join(dir, "no-config.json");
    process.env.BILI_STORAGE_UNIFIED = "full";
    process.env.BILI_TEST_FORCE_FULL_DDL = "1";
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
    process.env.BILI_PERSIST_ZSTD = "0";

    const store = new SessionStore({ dir: join(dir, "sessions"), enabled: true, debounceMs: 15 });
    _setStoreForTest(store);
    try {
        const st = store.egressOpLogStore()!;
        const sid = "sess-view-order-base-rid";
        st.ensureEgressIdentity?.({
            sessionId: sid,
            parentSessionId: null,
            protocol: "google",
            label: null,
            title: null,
            hostTitle: null,
            namespace: "proxy",
            origin: null,
            createdAt: 1000,
            updatedAt: 1000,
            metaJson: "{}",
            metadataJson: "{}",
        });

        const midHighView: EgressViewRow[] = [
            { rid: 0, msgid: "egress-system", tokens: 1, type: "system", role: "system", direction: "req", bytes: "SYS" },
            { rid: 1, msgid: "", tokens: 1, type: "text", role: "user", direction: "req", bytes: "{}" },
            { rid: 49, msgid: "", tokens: 1, type: "text", role: "assistant", direction: "req", bytes: "{}" },
            { rid: 11, msgid: "", tokens: 1, type: "text", role: "user", direction: "req", bytes: "{}" },
            { rid: 12, msgid: "", tokens: 1, type: "text", role: "assistant", direction: "req", bytes: "{}" },
            { rid: 50, msgid: "", tokens: 1, type: "text", role: "assistant", direction: "res", bytes: "{}" },
        ];
        assert.equal(lastReqRidInView(midHighView), 12, "must pick last req rid in view order, ignoring mid-view 49 and trailing res 50");

        recordEgressTurn({
            store: st,
            sessionId: sid,
            prev: undefined,
            conversation: [
                { id: "r1", role: "user", contentType: "text", text: "m1" },
                { id: "r2", role: "assistant", contentType: "text", text: "m2" },
                { id: "r3", role: "user", contentType: "text", text: "m3" },
            ],
            systemText: "SYS",
            nowMs: 1000,
        });
        assert.equal(currentBaseRid(sid), 3);

        let pendingBaseRid: number | undefined;
        let deferredBatch: Parameters<NonNullable<Parameters<typeof recordEgressTurn>[0]["deferTo"]>>[0] | undefined;
        recordEgressTurn({
            store: st,
            sessionId: sid,
            prev: undefined,
            conversation: [
                { id: "r1", role: "user", contentType: "text", text: "m1" },
                { id: "", role: "assistant", contentType: "text", text: "mid-inserted" },
                { id: "r2", role: "assistant", contentType: "text", text: "m2" },
                { id: "r3", role: "user", contentType: "text", text: "m3" },
            ],
            systemText: "SYS",
            nowMs: 2000,
            deferTo: (batch) => {
                deferredBatch = batch;
                const rid = lastReqRidInView(batch.projected);
                pendingBaseRid = rid > 0 ? rid : undefined;
            },
        });
        assert.ok(deferredBatch !== undefined);
        assert.ok(deferredBatch!.ops.some((op) => op.type === "I" && op.rid === 4));
        assert.equal(pendingBaseRid, 3, "pendingBaseRid must be tail r3, NOT mid-view max op rid 4");
        assert.equal(buildAck(sid, pendingBaseRid), "3");
        assert.equal(st.getEgressBaseRid?.(sid), 3);

        // Even when live view has a higher tail rid, buildAck honours the
        // deferred projected baseRid rather than Math.max'ing with live view.
        assert.equal(buildAck(sid, 2), "2");
        assert.equal(st.getEgressBaseRid?.(sid), 2);
    } finally {
        store.closeQuietly();
        for (const [k, v] of Object.entries(prevEnv)) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
    }
});

function parseGoogleSseText(sse: string): string {
    let out = "";
    for (const line of sse.split("\n")) {
        if (!line.startsWith("data:")) continue;
        const raw = line.slice(5).trim();
        if (!raw || raw === "[DONE]") continue;
        const parsed = JSON.parse(raw) as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> };
        for (const p of parsed.candidates?.[0]?.content?.parts ?? []) {
            if (typeof p.text === "string") out += p.text;
        }
    }
    return out;
}

test("multi-turn Google SSE echoing dir=res tags keeps egress_state rids aligned with zero stacked tags", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bili-issue9087-e2e-"));
    test.after(() => rmSync(dir, { recursive: true, force: true }));
    const savedEnv: Record<string, string | undefined> = {};
    for (const k of ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "BILI_CONFIG_FILE", "BILI_STORAGE_UNIFIED", "BILI_TEST_FORCE_FULL_DDL", "BILI_ROLLOUT_EGRESS_PLANE", "BILI_PERSIST_ZSTD"]) {
        savedEnv[k] = process.env[k];
    }
    for (const k of ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"]) process.env[k] = dir;
    process.env.BILI_CONFIG_FILE = join(dir, "no-config.json");
    process.env.BILI_STORAGE_UNIFIED = "full";
    process.env.BILI_TEST_FORCE_FULL_DDL = "1";
    process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
    process.env.BILI_PERSIST_ZSTD = "0";

    const logs: string[] = [];
    setLogCapture((_lvl, m) => { logs.push(m); });

    let store: SessionStore | null = null;
    let srv: http.Server | null = null;
    let upstream: http.Server | null = null;
    try {
        setRegistryForTest({});
        store = new SessionStore({ dir: join(dir, "sessions"), enabled: true, debounceMs: 15 });
        _setStoreForTest(store);

        const seenContents: Array<Array<{ role?: string; parts: Array<Record<string, unknown>> }>> = [];
        let callNum = 0;
        upstream = http.createServer((req, res) => {
            const chunks: Buffer[] = [];
            req.on("data", (c) => chunks.push(c));
            req.on("end", () => {
                const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { contents: Array<{ role?: string; parts: Array<Record<string, unknown>> }> };
                seenContents.push(body.contents);
                callNum++;
                res.writeHead(200, { "content-type": "text/event-stream" });
                const frame = {
                    candidates: [{ content: { role: "model", parts: [{ text: `reply turn ${callNum}` }] }, finishReason: "STOP" }],
                    usageMetadata: { promptTokenCount: 100 + callNum * 40, candidatesTokenCount: 15, totalTokenCount: 115 + callNum * 40 },
                };
                res.end(`data: ${JSON.stringify(frame)}\n\n`);
            });
        });
        upstream.listen(0, "127.0.0.1");
        await listen(upstream);
        const llmUrl = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;

        const opts: ProxyOptions = {
            port: 0, host: "127.0.0.1", upstream: llmUrl,
            routes: { [llmUrl]: { models: { "gemini-2.5-pro": { context: 300_000 } } } },
            modelContextLimit: 300_000, kernelConfig: defaultConfig(300_000),
            compress: { injectTool: true, injectNudge: false },
            promptCache: { routing: "auto" }, sessionHeader: "x-acp-session",
            log: true, debug: true, passthrough: false, autoUpdate: false,
            compat: { roles: {} }, streamErrorShape: "protocol", passthroughSource: null,
            autoRestartOnUpdate: false, updateTag: "latest", advisoryCheck: false, releaseNotesCheck: false,
            mitm: { enabled: false, domains: [] },
        };
        srv = await startServer(opts);
        await listen(srv);
        const base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
        const url = `${base}/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse`;
        const sid = "issue9087-echoed-res-e2e";

        const history: Array<{ role: string; parts: Array<{ text: string }> }> = [
            { role: "user", parts: [{ text: "turn 1 prompt" }] },
        ];
        for (let turn = 1; turn <= 3; turn++) {
            const resp = await fetch(url, {
                method: "POST",
                headers: { "content-type": "application/json", "x-acp-session": sid },
                body: JSON.stringify({
                    systemInstruction: { parts: [{ text: "system prompt" }] },
                    contents: history,
                }),
                signal: AbortSignal.timeout(30_000),
            });
            const sse = await resp.text();
            assert.equal(resp.status, 200, `Turn ${turn} failed: ${sse}`);
            const replyText = parseGoogleSseText(sse);
            assert.ok(replyText.includes(`reply turn ${turn}`));
            // Echo the raw wire reply (including any dir="res" tag) verbatim on the next turn.
            history.push({ role: "model", parts: [{ text: replyText }] });
            history.push({ role: "user", parts: [{ text: `turn ${turn + 1} prompt` }] });
        }

        await new Promise((r) => setTimeout(r, 80));

        const db = new DatabaseSync(join(dir, "sessions", "index.db"), { readOnly: true });
        const stateRows = db.prepare("SELECT pos, rid, direction, bytes FROM egress_state WHERE session_id = ? ORDER BY pos").all(sid) as Array<{ pos: number; rid: number; direction: string; bytes: string }>;
        const flowStacked = db.prepare("SELECT count(*) AS cnt FROM egress_flow WHERE session_id = ? AND bytes LIKE '%\x3cacp%\x3cacp%'").get(sid) as { cnt: number };
        const sessRow = db.prepare("SELECT egress_base_rid FROM sessions WHERE session_id = ?").get(sid) as { egress_base_rid: number | null } | undefined;
        db.close();

        assert.ok(stateRows.length >= 6);
        for (const r of stateRows) {
            if (r.rid === 0) continue;
            const parsed = JSON.parse(r.bytes) as { id?: string };
            const m = /^r(\d+)(?:#p\d+)?$/.exec(parsed.id ?? "");
            if (m) {
                assert.equal(Number(m[1]), r.rid, `egress_state row rid=${r.rid} has mismatched bytes.id=${parsed.id}`);
            }
        }
        assert.equal(flowStacked.cnt, 0, "no stacked <acp> tags allowed in egress_flow");
        const expectedBaseRid = lastReqRidInView(stateRows.map((r) => ({ msgid: r.rid === 0 ? "egress-system" : "", rid: r.rid, direction: r.direction as "req" | "res" })));
        assert.ok(expectedBaseRid > 0);
        assert.equal(sessRow?.egress_base_rid, expectedBaseRid);
        assert.equal(seenContents.length, 3);
        assert.equal(seenContents[2]!.length, seenContents[1]!.length + 2, "Turn 3 must append cleanly without mid-view duplication");
        assert.equal(logs.some((l) => l.includes("I1 violation") || l.includes("I3 violation")), false, `unexpected invariant violations: ${logs.filter((l) => l.includes("violation")).join(" | ")}`);
    } finally {
        setLogCapture(null);
        store?.closeQuietly();
        srv?.closeAllConnections?.();
        await new Promise<void>((resolve) => { if (srv) srv.close(() => resolve()); else resolve(); });
        upstream?.closeAllConnections?.();
        await new Promise<void>((resolve) => { if (upstream) upstream.close(() => resolve()); else resolve(); });
        for (const [k, v] of Object.entries(savedEnv)) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
    }
});
