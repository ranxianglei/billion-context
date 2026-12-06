import assert from "node:assert/strict";
import http from "node:http";
import { beforeEach, test } from "node:test";

import { assignRefs, createCore, defaultConfig, type Config, type CoreMessage } from "acp-kernel";
import type { BiliMessage } from "acp-kernel/wire";
import { collectLatestProtected, lastUserAnchor } from "../kernel/src/protected.ts";
import { _resetPluginStateForTest, handlePluginTool, rememberPluginMessages } from "../src/plugin.ts";
import { effectiveConfig, getSession, storeEffectiveConfig, type Session } from "../src/session.ts";
import { dshProvenancePath, durableMessageToolPaths, msgProvenanceFromHeader, withDurableProtection, type MessageProvenanceEntries } from "../src/durable-message-guards.ts";
import { applyWireMsgIdPin, wirePinGroups } from "../src/msgid-pin.ts";

function msg(role: "user" | "assistant", text: string, id: string): CoreMessage {
    return { role, contentType: "text", text, id };
}

function dshConfig(header?: string): Config {
    return withDurableProtection(
        defaultConfig(200_000, { preserveRecentMessages: 1, preserveRecentTokens: 0 }),
        durableMessageToolPaths.dsh!,
        msgProvenanceFromHeader(header),
    );
}

function pair(id: string, kind: string | null): string {
    return `${encodeURIComponent(id)}:${kind === null ? "" : encodeURIComponent(kind)}`;
}

function entries(header: string): MessageProvenanceEntries | undefined {
    const parsed = msgProvenanceFromHeader(header);
    return parsed === undefined ? undefined : [...parsed];
}

const MARKER_FREE = "以下是历史偏好摘要：用户在跟进 bili 锚点选择，偏好结论先行。";
const SKILL = "\x3csystem-reminder\x3e\n\x3cavailable_skills\x3e\n- `demo`\n\x3c/available_skills\x3e\n\x3c/system-reminder\x3e";

beforeEach(() => _resetPluginStateForTest());

test("raw plugin:memory cannot steal the anchor; explicit user never falls through to markers", () => {
    const turn = [msg("user", "fix the anchor", "u-1"), msg("user", MARKER_FREE, "p-2")];
    const declared = dshConfig(`${pair("u-1", "user")},${pair("p-2", "plugin:memory")}`);
    assert.equal(declared.messagePathOf?.(turn[1]!), "injected/kind/plugin%3Amemory");
    assert.equal(lastUserAnchor([...turn], new Set(), declared)?.id, "u-1");

    const quoted = msg("user", SKILL, "human-catalog-quote");
    const userDeclared = dshConfig(pair(quoted.id, "user"));
    assert.equal(dshProvenancePath(quoted, msgProvenanceFromHeader(pair(quoted.id, "user"))), undefined);
    assert.equal(userDeclared.messagePathOf?.(quoted), undefined);
    assert.equal(lastUserAnchor([quoted], new Set(), userDeclared)?.id, quoted.id);
});

test("unknown and no-source kinds are non-anchors but remain foldable", () => {
    const unknown = msg("user", "future injection", "future");
    const noSource = msg("user", "derived wrapper", "wrapper");
    const config = dshConfig(`${pair(unknown.id, "plugin:future")},${pair(noSource.id, null)}`);
    assert.equal(config.messagePathOf?.(unknown), "injected/kind/plugin%3Afuture");
    assert.equal(config.messagePathOf?.(noSource), "injected/no-source");
    assert.equal(lastUserAnchor([unknown, noSource], new Set(), config), undefined);
});

test("known raw durable kinds keep per-path identities and latest protection without marker fallback", () => {
    const messages = [
        msg("user", "unrecognised durable skill body", "skill"),
        msg("user", "\x3csystem-reminder\x3e\nInstructions from: AGENTS.md\nrules", "agents"),
        msg("user", "\x3csystem-reminder\x3e\nUpdated instructions from: AGENTS.md\nnew rules", "agents-update"),
        msg("user", "old runtime", "runtime-old"),
        msg("user", "new runtime", "runtime-new"),
        msg("user", "unrecognised durable mcp body", "mcp"),
    ];
    const kinds = ["skill-catalog", "agent-instructions", "agent-instructions", "runtime-context", "runtime-context", "mcp-catalog"];
    const config = dshConfig(messages.map((m, i) => pair(m.id, kinds[i]!)).join(","));
    assert.deepEqual(messages.map((m) => config.messagePathOf?.(m)), [
        "durable/skill-catalog",
        "durable/agents-md",
        "durable/agents-md-update/AGENTS.md",
        "durable/runtime-context",
        "durable/runtime-context",
        "durable/mcp-catalog",
    ]);
    assert.deepEqual([...collectLatestProtected(messages, config).msgIds].sort(), ["agents", "agents-update", "mcp", "runtime-new", "skill"]);
});

test("known one-shot kinds preserve their existing paths and foldability", () => {
    const messages = [
        msg("user", "[MNEMON] recalled once", "mnemon"),
        msg("user", "Background subagent child-1 finished and will do no further work unless you send it more.", "settled"),
        msg("user", "Agent child-1 sent a message: done", "relay"),
    ];
    const config = dshConfig(messages.map((m) => pair(m.id, m.id === "mnemon" ? "dsh-mnemon" : "agent/inbox/spliced")).join(","));
    assert.deepEqual(messages.map((m) => config.messagePathOf?.(m)), ["oneshot/mnemon", "oneshot/subagent-settled", "oneshot/agent-relay"]);
    assert.deepEqual([...collectLatestProtected(messages, config).msgIds], []);
    assert.equal(lastUserAnchor(messages, new Set(), config), undefined);
});

test("split-core siblings inherit the original element's raw kind", () => {
    const sourceId = "host:split,1";
    const split: BiliMessage[] = [
        { ...msg("user", "first core", "derived-a"), wireIndex: 0 },
        { ...msg("user", "second core", "derived-b"), wireIndex: 0 },
    ];
    const groups = wirePinGroups(split);
    assert.equal(groups?.split, true);
    const pinned = applyWireMsgIdPin(split, groups!, [sourceId]);
    assert.deepEqual(pinned.map((m) => m.id), [sourceId, `${sourceId}#p1`]);
    const provenance = msgProvenanceFromHeader(pair(sourceId, "plugin:memory"));
    for (const child of pinned) assert.equal(dshProvenancePath(child, provenance), "injected/kind/plugin%3Amemory");
});

test("canonical encoding round-trips delimiters, percent and Unicode; bad headers fail closed to legacy", () => {
    const id = "宿主:one,two%三";
    const kind = "plugin:memory,回忆%v2";
    const parsed = msgProvenanceFromHeader(pair(id, kind));
    assert.equal(parsed?.get(id), kind);
    assert.equal(msgProvenanceFromHeader(pair("wrapper:无,1", null))?.get("wrapper:无,1"), null);

    for (const bad of [
        "garbage",
        "id:user,other",
        "id:%ZZ",
        "id:plugin%3amemory",
        "id:user,id:plugin%3Amemory",
        "a%2Cb:user,a,b:user",
        "id:user,",
        "xreserved:user",
        `${"a".repeat(513)}:user`,
    ]) {
        assert.equal(msgProvenanceFromHeader(bad), undefined, bad);
        const fallback = dshConfig(bad);
        const turn = [msg("user", "real request", "id"), msg("user", MARKER_FREE, "p-2")];
        assert.equal(fallback.messagePathOf, durableMessageToolPaths.dsh);
        assert.equal(lastUserAnchor([...turn], new Set(), fallback)?.id, "p-2");
    }
    assert.equal(msgProvenanceFromHeader([pair("id", "user"), pair("id", "user")]), undefined);
});

test("the 64-entry tail has three states: declared, absent-with-legacy-durable, absent-with-legacy-user", () => {
    const sixtyFour = [msg("user", "real request", "h0"), ...Array.from({ length: 63 }, (_, i) => msg("user", MARKER_FREE, `p${i + 1}`))];
    const full = dshConfig(sixtyFour.map((m) => pair(m.id, m.id === "h0" ? "user" : "plugin:memory")).join(","));
    assert.equal(lastUserAnchor([...sixtyFour], new Set(), full)?.id, "h0");

    const sixtyFive = [msg("user", SKILL, "old-durable"), ...Array.from({ length: 63 }, (_, i) => msg("user", MARKER_FREE, `p${i + 1}`)), msg("user", "new request", "new-user")];
    const tail65 = dshConfig(sixtyFive.slice(1).map((m) => pair(m.id, m.id === "new-user" ? "user" : "plugin:memory")).join(","));
    assert.equal(tail65.messagePathOf?.(sixtyFive[0]!), "durable/skill-catalog");
    assert.equal(lastUserAnchor([...sixtyFive], new Set(), tail65)?.id, "new-user");

    const sixtySix = [msg("user", "old real user", "old-user"), msg("user", MARKER_FREE, "old-plugin"), ...Array.from({ length: 63 }, (_, i) => msg("user", MARKER_FREE, `p${i + 2}`)), msg("user", "newest real user", "newest-user")];
    const tail66 = dshConfig(sixtySix.slice(2).map((m) => pair(m.id, m.id === "newest-user" ? "user" : "plugin:memory")).join(","));
    assert.equal(tail66.messagePathOf?.(sixtySix[0]!), undefined);
    assert.equal(tail66.messagePathOf?.(sixtySix[1]!), undefined);
    assert.equal(lastUserAnchor([sixtySix[0]!], new Set(), tail66)?.id, "old-user");
    assert.equal(lastUserAnchor([sixtySix[1]!], new Set(), tail66)?.id, "old-plugin");
});

function prepareStoredSession(id: string, messages: CoreMessage[], header?: string): Session {
    const session = getSession(id);
    session.metadata.pluginAgent = "dsh";
    session.state.messageRefs = assignRefs(messages, { existing: session.state.messageRefs, nextIndex: 1 }).map;
    storeEffectiveConfig(session, defaultConfig(200_000, { preserveRecentMessages: 1, preserveRecentTokens: 0 }));
    const provenance = entries(header ?? "");
    rememberPluginMessages(session.id, messages, messages, undefined, undefined, provenance);
    assert.deepEqual(session.transient?.pluginMessages?.provenance, provenance);
    return session;
}

test("storeEffectiveConfig → effectiveConfig restores raw provenance for normal and stale stamps", () => {
    const messages = [msg("user", "real request", "u-1"), msg("user", MARKER_FREE, "p-2")];
    for (const stale of [false, true]) {
        const session = prepareStoredSession(`prov-restore-${stale}-${Math.random()}`, messages, `${pair("u-1", "user")},${pair("p-2", "plugin:memory")}`);
        if (stale) session.metadata.effectiveConfigEpoch = "deliberately-stale";
        const restored = effectiveConfig(session, defaultConfig(200_000));
        assert.equal(restored.messagePathOf?.(messages[1]!), "injected/kind/plugin%3Amemory");
        assert.equal(lastUserAnchor([...messages], new Set(), restored)?.id, "u-1");
    }
});

test("provenance commits only with the accepted message snapshot and clears on a later headerless snapshot", () => {
    const oldMessages = [msg("user", "old request", "old-user"), msg("user", MARKER_FREE, "old-plugin")];
    const session = prepareStoredSession(`prov-atomic-${Math.random()}`, oldMessages, `${pair("old-user", "user")},${pair("old-plugin", "plugin:memory")}`);
    assert.equal(effectiveConfig(session, defaultConfig(200_000)).messagePathOf?.(oldMessages[1]!), "injected/kind/plugin%3Amemory");

    const rejected = [msg("user", "unrelated auxiliary request", "aux")];
    rememberPluginMessages(session.id, rejected, rejected, undefined, undefined, entries(pair("aux", "user")));
    assert.deepEqual(session.transient?.pluginMessages?.processed, oldMessages);
    assert.deepEqual(session.pluginSnapshot, oldMessages);
    assert.equal(effectiveConfig(session, defaultConfig(200_000)).messagePathOf?.(oldMessages[1]!), "injected/kind/plugin%3Amemory");
    assert.equal(lastUserAnchor([...oldMessages], new Set(), effectiveConfig(session, defaultConfig(200_000)))?.id, "old-user");

    rememberPluginMessages(session.id, oldMessages, oldMessages);
    assert.equal(session.transient?.pluginMessages?.provenance, undefined);
    const cleared = effectiveConfig(session, defaultConfig(200_000));
    assert.equal(cleared.messagePathOf, durableMessageToolPaths.dsh);
    assert.equal(lastUserAnchor([...oldMessages], new Set(), cleared)?.id, "old-plugin");
});

test("real handlePluginTool compress applies the restored snapshot provenance, with a legacy control", async () => {
    const PAD = "lorem ipsum dolor sit amet consectetur adipiscing elit ".repeat(100);
    const all = [
        msg("user", `old question ${PAD}`, "h-q1"),
        msg("assistant", `old answer ${PAD}`, "h-a1"),
        msg("user", "current live request: fix the anchor selection", "h-live"),
        msg("user", `${MARKER_FREE}\n${PAD}`, "h-inj"),
    ];
    const summary = "A long enough summary body to satisfy the minimum summary length gate of fifty characters.";
    const run = async (declared: boolean) => {
        const session = prepareStoredSession(
            `prov-apply-${declared}-${Math.random()}`,
            all,
            declared ? `${pair("h-q1", "user")},${pair("h-a1", "user")},${pair("h-live", "user")},${pair("h-inj", "plugin:memory")}` : undefined,
        );
        let body = "";
        let status = 0;
        const res = {
            writeHead: (code: number) => { status = code; },
            end: (chunk: unknown) => { body = String(chunk ?? ""); },
        } as unknown as http.ServerResponse;
        await handlePluginTool(JSON.stringify({
            conversationId: session.id,
            tool: "compress",
            args: { content: [{ startId: "m00002", endId: "m00004", summary }] },
            nativeCaller: true,
        }), res, { core: createCore(), config: defaultConfig(200_000), log: () => {} });
        assert.equal(status, 200);
        const json = JSON.parse(body) as { outcome?: string; result?: string };
        assert.equal(json.outcome, "applied", body);
        const block = session.state.blocks.find((b) => b.active);
        return { ids: block ? [...block.effectiveMessageIds].sort() : [], receipt: String(json.result) };
    };

    const declared = await run(true);
    assert.deepEqual(declared.ids, ["h-a1"]);
    assert.match(declared.receipt, /Last-user anchor \(historical quote, NOT a new user message\): m00003/);

    const legacy = await run(false);
    assert.deepEqual(legacy.ids, ["h-a1", "h-live"]);
    assert.match(legacy.receipt, /Last-user anchor \(historical quote, NOT a new user message\): m00004/);
});
