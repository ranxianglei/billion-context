// Session-continuity proof: the TWO-SCENARIO contract for how a bili plugin
// lane (dsh) keeps compression state across the two ways a conversation can
// branch (#2601 lineage / #2676 fork adoption).
//
//   SCENARIO A — a model switch is ONE session. dsh switches models
//   mid-conversation: the system's model-identity line changes AND the
//   host stamps a new x-bili-plugin-model header. When the resent history
//   ALSO stops continuing the stored chain (dsh local compaction rewrote
//   the recorded bytes in the same window — the #2601 residual
//   conjunction), the lane must still ABSORB the switch: the persona
//   anchor migrates, the session keeps its RAW conversation key, no
//   `|sub:<fp>` fork is minted, and the kernel machinery on that session
//   keeps working (compress → decompress round-trip after the switch).
//   Control: the same system drift WITHOUT the header corroborating
//   (header still names the old model) still forks — absorption is a
//   two-declaration rule, not a blanket one.
//
//   SCENARIO B — a fork (subagent/branch WITH context) is a NEW session
//   that COPIES the parent's state. The child inherits the parent's fold
//   blocks (ids + summaries + original content), the seeded raw→ref map
//   (parent's exact refs), and the durable-guard lane stays adoptable when
//   the parent's history carries dsh durable-state messages (AGENTS.md
//   workspace instructions → kernel BLOCKED sentinel refs, #2676): the
//   child decompresses the parent's folded block, and the parent is
//   untouched (copy-on-fork).
//
// Teeth (verified by A/B worktrees when authored): scenario B fails on
// pre-#2625 master with HTTP 409 SNAPSHOT_UNAVAILABLE (the #2676 silent
// degrade); scenario A fails on pre-#2719/#2727 master by minting a
// `|sub:<fp>` fork and stranding the compression state on the stale parent.
//
// WIRE MATRIX: both scenarios run on chat (/v1/chat/completions), anthropic
// (/v1/messages, system as a top-level field) and responses (/v1/responses,
// instructions) — the persona wiring is per-call-site in src/server/handle.ts
// and each site has its own system-text extractor, so the contract is proven
// per wire, not assumed protocol-neutral (#377 lesson: correct-in-one-lane is
// not correct-in-all).
// google is deliberately absent: the google lane has NO persona call site
// (issue #2730 — wire it or document the exclusion before proving it).
//
// 2026-11-23, #7525 GA: the content-forecasting |sub: fork ladder (and its
// BILI_ROLLOUT_TRUST_STAMPED_ID=0 escape hatch) is retired — scenario A's
// control now asserts the GA contract (uncorroborated system drift STILL
// rides the raw key, no fork) instead of the pre-retirement fork it used to
// pin. Scenario A's absorb path and scenario B's host-driven fork API are
// untouched by the retirement.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import path from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";

// Hermetic state dirs BEFORE importing the server modules (prefix-affinity
// chain snapshots persist across runs otherwise — #2719 idiom).
const testRoot = mkdtempSync(path.join(tmpdir(), "bc-continuity-proof-"));
for (const key of ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"]) process.env[key] = testRoot;
process.env.NODE_ENV = "test";
// #9526 store-enable template: the egress plane is DEFAULT-ON (owner ruling
// 2026-12-09) and #9434 turned "plane ON + no op-log store" into a loud 500
// (egress_store_missing) instead of a silent degrade — so this suite opens a
// REAL unified store per harness (below) instead of pinning the plane off.
// Pinning BILI_ROLLOUT_EGRESS_PLANE=0 is forbidden here: it would hide the
// very #9434 refusal this suite's contract runs under.
process.env.BILI_STORAGE_UNIFIED = "full";
process.env.BILI_TEST_FORCE_FULL_DDL = "1";
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";
test.after(() => rmSync(testRoot, { recursive: true, force: true }));

const { defaultConfig } = await import("acp-kernel");
const { startServer } = await import("../src/server.ts");
const { SessionStore, _setStoreForTest, _resetStoreForTest } = await import("../src/persist.ts");
const { _resetSessionsForTest, getSession, listSessions } = await import("../src/session.ts");
const { _resetPluginStateForTest, resolveConversation } = await import("../src/plugin.ts");
const { _setForTest: setRegistryForTest } = await import("../src/registry.ts");

const SYSTEM_A = "You are DeepSeek Harness, the main coding agent.\nModel: GLM-4.6.\nWorkspace: /tmp.";
const SYSTEM_B = "You are DeepSeek Harness, the main coding agent.\nModel: GLM-5.3.\nWorkspace: /tmp.";
// #7153: the durable baseline carrier is classified on the shape dsh-agent-instructions
// actually emits — the complete \x3csystem-reminder\x3e frame around the section label.
// A bare label is now ordinary history (a human paste must not be pinned).
const GUARD_TEXT = "\x3csystem-reminder\x3e\nInstructions from: /repo/AGENTS.md\n# repo rules\nbehave conservatively and keep diffs minimal.\n\x3c/system-reminder\x3e";

const FILLER = "the quick brown fox jumps over the lazy dog, again and again, folding context away. ";

type Wire = "chat" | "anthropic" | "responses";
const WIRES: readonly Wire[] = ["chat", "anthropic", "responses"];

function userText(run: string, i: number): string {
    return `${run} user turn ${i}: ${FILLER.repeat(6)}`;
}

type ChatMsg = { role: string; content: string };

/** The probe anchor the wire stamps on a reply (#9036), echoed back on a warm
 *  resend so the incremental probe seeds from the ledger instead of the retired
 *  full-history path (#9633). Same rendered form as the product renderAnchorTag(). */
const anchorTag = (rid: number): string => `\x3cbili-anchor rid="${rid}"\x3e\x3c/bili-anchor\x3e`;

/** Parse the stamped anchor rid back out of a response. Each wire carries it on a
 *  REASONING channel: chat → message.reasoning_content, anthropic → a thinking
 *  block, responses → a reasoning summary item. */
function parseReplyAnchor(wire: Wire, text: string): string | null {
    let j: any;
    try { j = JSON.parse(text); } catch { return null; }
    const ridOf = (t: string): number | null => {
        const m = /<bili-anchor rid="(\d+)"><\/bili-anchor>/.exec(t);
        return m ? Number(m[1]) : null;
    };
    if (wire === "anthropic") {
        for (const c of j.content ?? []) if (c?.type === "thinking") { const r = ridOf(c.thinking); if (r !== null) return String(r); }
        return null;
    }
    if (wire === "responses") {
        for (const item of j.output ?? []) if (item?.type === "reasoning")
            for (const sm of item.summary ?? []) { const r = ridOf(sm.text); if (r !== null) return String(r); }
        return null;
    }
    const r = ridOf(j.choices?.[0]?.message?.reasoning_content ?? "");
    return r === null ? null : String(r);
}

/** Attach the anchor to the LAST assistant element of a request body — the
 *  server-reply slot a warm resend echoes (#9633). The probe reads the anchor from
 *  the raw body bytes and requires the carrying element to be a server reply. */
function withEchoAnchor<T extends { role: string; content: string }>(messages: T[], anchor: string): T[] {
    const out = messages.slice();
    let idx = -1;
    for (let i = out.length - 1; i >= 0; i--) if (out[i]!.role === "assistant") { idx = i; break; }
    if (idx < 0) throw new Error("withEchoAnchor: body has no assistant element to carry the anchor");
    out[idx] = { ...out[idx]!, content: out[idx]!.content + " " + anchor };
    return out;
}

interface SnapshotMessage { rawId: string; ref: string; identityHash: string }
interface SnapshotBody { sessionId: string; parentRevision: string; orderedMessages: SnapshotMessage[]; orderedRids?: number[]; timestamps?: Record<string, number> }

async function harness(wire: Wire) {
    const dir = mkdtempSync(path.join(testRoot, "run-"));
    for (const key of ["XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"]) process.env[key] = dir;
    _resetSessionsForTest();
    _resetPluginStateForTest();
    setRegistryForTest({});
    // #9526: a REAL enabled store (unified full DDL via the env block above) —
    // the egress plane's identity/ref machinery requires the op-log backend
    // (#9434 "no store, no plane"); debounceMs 0 so every commit lands at once.
    const store = new SessionStore({ dir: dir + "/sessions", enabled: true, debounceMs: 0 });
    _setStoreForTest(store);
    const forwarded: string[] = [];
    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            const body = Buffer.concat(chunks).toString("utf8");
            forwarded.push(body);
            res.writeHead(200, { "content-type": "application/json" });
            if (req.url?.endsWith("/v1/messages")) {
                res.end(JSON.stringify({ id: "msg_test", type: "message", role: "assistant", model: "glm-test", content: [{ type: "text", text: "answer" }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 10000, output_tokens: 10 } }));
            } else if (req.url?.endsWith("/v1/responses")) {
                res.end(JSON.stringify({ id: "resp_test", object: "response", created_at: 0, status: "completed", model: "glm-test", output: [{ type: "message", id: "msg_1", status: "completed", role: "assistant", content: [{ type: "output_text", text: "answer", annotations: [] }] }], usage: { input_tokens: 10000, input_tokens_details: { cached_tokens: 0 }, output_tokens: 10, total_tokens: 10010 } }));
            } else {
                res.end(JSON.stringify({ id: "chat_test", object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: "answer" }, finish_reason: "stop" }], usage: { prompt_tokens: 10000, completion_tokens: 10, total_tokens: 10010 } }));
            }
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamUrl = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
    const proxy = await startServer({
        port: 0, host: "127.0.0.1", upstream: upstreamUrl, routes: {},
        modelContextLimit: 400_000, kernelConfig: defaultConfig(400_000),
        compress: { injectTool: true, injectNudge: false, preserveRecentMessages: 1, preserveRecentTokens: 0, minCompressRangeChars: 100 },
        promptCache: { routing: "auto" }, sessionHeader: "x-acp-session",
        log: false, debug: false, passthrough: false, autoUpdate: false, mitm: { enabled: false, domains: [] },
    } as Parameters<typeof startServer>[0]);
    await once(proxy, "listening");
    const origin = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;
    const wireUrl = wire === "anthropic" ? `${origin}/bili/${upstreamUrl}/v1/messages` : wire === "responses" ? `${origin}/bili/${upstreamUrl}/v1/responses` : `${origin}/bili/${upstreamUrl}/v1/chat/completions`;

    /** A dsh-lane model request on `wire`: plugin announce + conversation +
     * model header; the system rides each wire's native slot. */
    const dshChat = async (conv: string, model: string | undefined, system: string, messages: ChatMsg[]): Promise<string> => {
        const headers: Record<string, string> = { "content-type": "application/json", "x-acp-session": conv, "x-bili-plugin": "dsh", "x-bili-plugin-conversation": conv };
        if (model !== undefined) headers["x-bili-plugin-model"] = model;
        const body = wire === "anthropic"
            ? { model: "glm-test", max_tokens: 4096, system, messages, stream: false }
            : wire === "responses"
              ? { model: "glm-test", max_output_tokens: 64_000, instructions: system, input: messages, stream: false }
              : { model: "glm-test", stream: false, messages: [{ role: "system", content: system }, ...messages] };
        const r = await fetch(wireUrl, { method: "POST", headers, body: JSON.stringify(body) });
        const text = await r.text();
        assert.equal(r.status, 200, `dsh ${wire} failed: ${text}`);
        return text;
    };
    const pluginTool = async <T>(conv: string, tool: string, args: unknown): Promise<{ status: number; body: T & { result?: string } }> => {
        const r = await fetch(`${origin}/__bili/plugin/tool`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ conversationId: conv, tool, args }) });
        return { status: r.status, body: (await r.json()) as T & { result?: string } };
    };
    const snapshot = async (conv: string): Promise<{ status: number; body: SnapshotBody & { error?: string } }> => {
        const r = await fetch(`${origin}/__bili/plugin/snapshot?conversationId=${conv}`);
        return { status: r.status, body: (await r.json()) as SnapshotBody & { error?: string } };
    };
    const fork = async (parent: string, child: string, snap: SnapshotBody) => {
        // #9355 v3 fork: the client anchors a forkPoint (rid wins over time);
        // the server positions the cut from its OWN ledger flow — there is no
        // client-claimed prefix to send. Fork-to-now anchors the conversation's
        // LAST rid so the child inherits the whole conversation. After a fold
        // that rid is the CARRIER's, not the last body message's: the fold books
        // a fresh rid above the tail cell, and the handler compares the anchor
        // against the conversation's last rid (the carrier's), so a tail anchor
        // would cut before the fold (#9514). The real client anchors on the
        // receipt's re-cast anchor (#9076) — this same carrier rid.
        let idx = snap.orderedMessages.length - 1;
        let bestRid = -1;
        for (let i = 0; i < snap.orderedMessages.length; i++) {
            const r = snap.orderedRids![i]!;
            if (r > bestRid) { bestRid = r; idx = i; }
        }
        const rid = bestRid;
        const rawId = snap.orderedMessages[idx]?.rawId;
        const time = rawId === undefined ? undefined : snap.timestamps?.[rawId];
        const forkPoint = time === undefined ? { rid } : { rid, time };
        const body = { parentConversationId: parent, childConversationId: child, idempotencyKey: `proof-${child}`, forkPoint };
        const r = await fetch(`${origin}/__bili/plugin/fork`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
        return { status: r.status, body: (await r.json()) as { childConversationId?: string; inheritedBlocks?: { id: string; active: boolean }[]; error?: string } };
    };
    return {
        dshChat, pluginTool, snapshot, fork, forwarded, store,
        close: async () => { _resetStoreForTest(); proxy.close(); proxy.closeIdleConnections?.(); upstream.close(); upstream.closeIdleConnections?.(); await Promise.all([once(proxy, "close"), once(upstream, "close")]); },
    };
}

const subForkOf = (conv: string): string[] => listSessions().map((s) => s.id).filter((id) => id.startsWith(`${conv}|sub:`));

for (const wire of WIRES) test(`scenario A (${wire}): a model switch (header + system line) stays ONE session despite a compacted history (#2601/#2719/#2727)`, async () => {
    const h = await harness(wire);
    try {
        const run = `sw-${Date.now()}`;
        const conv = `${run}-main`;
        // Phase 1 — establish the persona anchor on the raw key with model A.
        const turns: ChatMsg[] = [];
        for (let i = 1; i <= 6; i++) {
            turns.push({ role: "user", content: userText(run, i) });
            turns.push({ role: "assistant", content: `${run} reply ${i}: ${FILLER.repeat(4)}` });
        }
        const phase1Text = await h.dshChat(conv, "glm-4.6", SYSTEM_A, turns);
        const anchor = parseReplyAnchor(wire, phase1Text);
        assert.ok(anchor, `phase 1 must stamp a probe anchor on its reply, got: ${phase1Text.slice(0, 200)}`);
        assert.equal(resolveConversation(conv).session!.id, conv, "phase 1 must key the raw conversation");
        assert.deepEqual(subForkOf(conv), [], "no fork before the switch");

        // Phase 2 — SWITCH THE MODEL in the same window as a dsh local
        // compaction: the resent history no longer continues the stored
        // chain (mid-list bytes replaced by a carrier, fresh tail). The
        // system's model line changes AND the header names the new model:
        // both host declarations corroborate → absorb (migrate-model).
        const carrier = `${run} session summary of folded early turns: the user asked numbered questions; the assistant answered with filler prose. No decisions were made.`;
        const compacted: ChatMsg[] = [
            turns[0]!,
            { role: "user", content: carrier },
            turns[4]!, turns[5]!,
            { role: "user", content: userText(run, 7) },
        ];
        // #9633: the full-history path is retired — a warm resend must echo the probe
        // anchor on the last server-reply element so the probe seeds from the ledger
        // and books only the post-anchor tail. Harness approximation: the anchor is
        // attached to the last assistant element of the COMPACTED history (turns[5]),
        // not to the reply it was stamped on — after compaction that element is the
        // last server reply the client still has, and the probe validates rid +
        // server-reply shape, not positional identity.
        await h.dshChat(conv, "glm-5.3", SYSTEM_B, withEchoAnchor(compacted, anchorTag(Number(anchor))));
        assert.equal(resolveConversation(conv).session!.id, conv, "the absorbed switch must keep the RAW key");
        assert.deepEqual(subForkOf(conv), [], "no |sub: fork may be minted by a corroborated model switch");

        // Phase 3 — the SAME session still owns working kernel machinery:
        // fold a block now, then decompress it back.
        const snap1 = await h.snapshot(conv);
        assert.equal(snap1.status, 200, snap1.body.error ?? JSON.stringify(snap1.body));
        const refs = snap1.body.orderedMessages.map((m) => m.ref);
        const mRefs = refs.filter((r) => /^m\d+$/.test(r));
        assert.ok(mRefs.length >= 4, `need compressible refs, got ${JSON.stringify(refs)}`);
        const startId = mRefs[1]!;
        const endId = mRefs[4]!;
        const foldedTexts = snap1.body.orderedMessages.slice(1, 5).map((m) => m.rawId);
        const compressed = await h.pluginTool(conv, "compress", { content: [{ startId, endId, topic: "proof topic A", summary: "folded for the continuity proof: numbered questions and filler answers." }] });
        assert.equal(compressed.status, 200);
        assert.ok(!compressed.body.result?.includes("FAILED"), compressed.body.result);
        const dec = await h.pluginTool<{ result: string }>(conv, "decompress", { blockId: "b1", full: true });
        assert.equal(dec.status, 200, JSON.stringify(dec.body));
        const session = getSession(conv);
        for (const raw of foldedTexts) {
            const stored = session.state.messageRefs.byRaw[raw];
            if (stored === undefined) continue;
            assert.ok(dec.body.result!.includes(stored), `decompress must return the folded original ${stored}`);
        }
        assert.ok(session.state.blocks.some((b) => b.active), "the post-switch session folds blocks");
        assert.deepEqual(subForkOf(conv), [], "still no fork after post-switch compression");
    } finally {
        await h.close();
    }
});

for (const wire of WIRES) test(`scenario A control (${wire}): system drift WITHOUT header corroboration stays on the raw key (GA)`, async () => {
    const h = await harness(wire);
    try {
        const run = `ctl-${Date.now()}`;
        const conv = `${run}-main`;
        const turns: ChatMsg[] = [];
        for (let i = 1; i <= 6; i++) {
            turns.push({ role: "user", content: userText(run, i) });
            turns.push({ role: "assistant", content: `${run} reply ${i}: ${FILLER.repeat(4)}` });
        }
        const ctlPhase1 = await h.dshChat(conv, "glm-4.6", SYSTEM_A, turns);
        const ctlAnchor = parseReplyAnchor(wire, ctlPhase1);
        assert.ok(ctlAnchor, "control phase 1 must stamp a probe anchor");
        // Same compacted shape and the same changed system line, but the
        // header still names the OLD model: pre-GA this was "genuine persona
        // drift → fork"; under the #7525 GA contract the client-stamped id
        // rides verbatim either way — uncorroborated system drift no longer
        // mints a fork at all.
        const carrier = `${run} session summary of folded early turns: uncorroborated drift control.`;
        await h.dshChat(conv, "glm-4.6", SYSTEM_B, withEchoAnchor([
            turns[0]!,
            { role: "user", content: carrier },
            turns[4]!, turns[5]!,
            { role: "user", content: userText(run, 9) },
        ], anchorTag(Number(ctlAnchor))));
        assert.equal(resolveConversation(conv).session!.id, conv, "the stamped id rides verbatim regardless of corroboration");
        assert.deepEqual(subForkOf(conv), [], `uncorroborated drift mints no fork under GA (got ${JSON.stringify(subForkOf(conv))})`);
        assert.ok(listSessions().some((s) => s.id === conv), "the raw-key session is the single live session");
    } finally {
        await h.close();
    }
});

for (const wire of WIRES) test(`scenario B (${wire}): a fork with context COPIES the parent's compression state, guards included (#629/#2620/#2625/#2676)`, async () => {
    const h = await harness(wire);
    try {
        const run = `fk-${Date.now()}`;
        const parent = `${run}-parent`;
        const child = `${run}-child`;
        const history: ChatMsg[] = [
            { role: "user", content: `${run} opener: ${FILLER.repeat(3)}` },
            { role: "user", content: GUARD_TEXT },
            { role: "assistant", content: `${run} ack: ${FILLER.repeat(3)}` },
        ];
        for (let i = 1; i <= 6; i++) {
            history.push({ role: "user", content: userText(`${run}-p`, i) });
            history.push({ role: "assistant", content: `${run} reply ${i}: ${FILLER.repeat(3)}` });
        }
        const phase1Text = await h.dshChat(parent, "glm-4.6", SYSTEM_A, history);
        const parentAnchor = parseReplyAnchor(wire, phase1Text);
        assert.ok(parentAnchor, "parent phase 1 must stamp a probe anchor");

        // #9575: the BLOCKED sentinel is retired — every message carries a numeric
        // ref, and the durable guard's protection is no longer observable at
        // assignment time. It is enforced at FOLD time: a covering range carves the
        // guard out of the block (the #9335-2 idiom), proven below.
        const snap = await h.snapshot(parent);
        assert.equal(snap.status, 200, snap.body.error ?? JSON.stringify(snap1Error(snap.body)));
        const refs = snap.body.orderedMessages.map((m) => m.ref);
        assert.equal(refs.length, history.length, "conversation messages (the system rides outside the ref space)");
        const guardRaw = snap.body.orderedMessages[1]!.rawId;
        assert.match(String(refs[1]), /^m\d+$/, `durable guard must carry a numeric ref now (#9575), got ${JSON.stringify(refs[1])}`);
        assert.ok(!refs.includes("BLOCKED"), "the sentinel must never cross the wire");
        // Covering fold: the range positionally COVERS the guard (refs[1]) — the
        // kernel must carve the durable guard out of the block, not fold it away.
        const foldFrom = refs[0]!;
        const foldTo = refs[8]!;
        const compressed = await h.pluginTool(parent, "compress", { content: [{ startId: foldFrom, endId: foldTo, topic: "proof topic B", summary: "folded mid-history turns for the fork-copy proof: numbered user questions and filler assistant answers, no decisions made." }] });
        assert.equal(compressed.status, 200);
        assert.ok(!compressed.body.result?.includes("FAILED"), compressed.body.result);
        const foldBlock = getSession(parent).state.blocks[0]!;
        const foldedRawIds = foldBlock.effectiveMessageIds;
        assert.ok(!foldedRawIds.includes(guardRaw), `the covering fold must carve the durable guard out, got ${JSON.stringify(foldedRawIds)}`);
        assert.ok(foldedRawIds.length > 0, `the fold must still cover the foldable messages, got ${JSON.stringify(foldedRawIds)}`);
        const parentBlocks = getSession(parent).state.blocks.map((b) => b.blockId);
        assert.ok(parentBlocks.length >= 1, "parent must hold a fold block");

        // FORK the full conversation from the post-fold revision: the child
        // must inherit everything.
        const snap2 = await h.snapshot(parent);
        assert.equal(snap2.status, 200, snap2.body.error ?? JSON.stringify(snap2.body));
        const forkRes = await h.fork(parent, child, snap2.body);
        assert.equal(forkRes.status, 201, forkRes.body.error ?? JSON.stringify(forkRes.body));
        const inherited = forkRes.body.inheritedBlocks ?? [];
        for (const id of parentBlocks) assert.ok(inherited.some((b) => b.id === id && b.active), `child must inherit active block ${id} (got ${JSON.stringify(inherited)})`);

        const childSession = resolveConversation(child).session!;
        assert.notEqual(childSession.id, getSession(parent).id, "the child is a NEW session");
        // #9575: the child inherits the guard's NUMERIC ref like any other message —
        // protection lives in the fold carve-out above, not in a sentinel ref.
        assert.equal(childSession.state.messageRefs.byRaw[guardRaw], refs[1], `child must carry the guard's numeric ref, got ${JSON.stringify(childSession.state.messageRefs.byRaw[guardRaw])}`);
        // Seeded refs: the child's mapping for every inherited raw id must
        // equal the parent's exact ref (#629 copy-on-fork).
        const parentSession = getSession(parent);
        for (const b of childSession.state.blocks.filter((x) => x.active)) {
            for (const raw of b.effectiveMessageIds) {
                assert.equal(childSession.state.messageRefs.byRaw[raw], parentSession.state.messageRefs.byRaw[raw], `child ref for ${raw} must equal the parent's seeded ref`);
            }
            assert.ok(childSession.blockContents.has(b.blockId), `child must carry the summary for ${b.blockId}`);
        }

        // The child DECOMPRESSES the parent's folded block — the copied
        // state must include the ORIGINAL content, not just the summary.
        const dec = await h.pluginTool<{ result: string }>(child, "decompress", { blockId: inherited[0]!.id, full: true });
        assert.equal(dec.status, 200, JSON.stringify(dec.body));
        for (const raw of foldedRawIds) {
            const ref = childSession.state.messageRefs.byRaw[raw];
            if (ref === undefined || ref === "BLOCKED") continue;
            assert.ok(dec.body.result!.includes(ref), `child decompress must return parent original ${ref}`);
        }

        // The child keeps talking on its own lane — refs stay stable and no
        // new session appears for it.
        const childHistory: ChatMsg[] = [...history, { role: "assistant", content: `${run} child continuation` }];
        // #9633: the fork copied the parent's egress ledger verbatim, so the child's
        // first request faces a NON-EMPTY ledger. A real forked client knows the last
        // booked point and echoes its anchor; without one the incremental probe reads a
        // bootstrap hit and refuses to re-book a diverged conversation.
        await h.dshChat(child, "glm-4.6", SYSTEM_A, withEchoAnchor(
            [...childHistory, { role: "user", content: userText(`${run}-c`, 1) }],
            anchorTag(Number(parentAnchor)),
        ));
        assert.equal(resolveConversation(child).session!.id, childSession.id, "child continuation must stay on the child session");

        // Copy-on-fork: the parent is untouched by everything the child did.
        const parentAfter = getSession(parent);
        assert.deepEqual(parentAfter.state.blocks.map((b) => b.blockId), parentBlocks, "parent blocks must be untouched");
        const parentDec = await h.pluginTool<{ result: string }>(parent, "decompress", { blockId: parentBlocks[0]!, full: true });
        assert.equal(parentDec.status, 200, "parent decompress still works after the fork");
    } finally {
        await h.close();
    }
});

function snap1Error(body: unknown): string {
    return JSON.stringify(body);
}
