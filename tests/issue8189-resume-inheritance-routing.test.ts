// #8189 resume-inheritance tool routing: after #1486 resume-inheritance mints
// a NEW session key that inherits the parent's refs, the native tool caller
// (dsh) keeps stamping the ORIGINAL host id. The routing ladder must follow the
// VERIFIED derived child (metadata.derivedFromSessionId) instead of dying on
// the frozen parent ledger. Regression for the "startId above highest
// allocated ref" failure: the model mints new refs in the child, but compress
// resolved them under the parent's (shorter) ref space.
import assert from "node:assert/strict";
import http from "node:http";
import { beforeEach, describe, it } from "node:test";

import { createCore, defaultConfig } from "acp-kernel";
import { type PluginToolDeps, _resetPluginStateForTest, handlePluginTool } from "../src/plugin.ts";
import { getSession, type Session } from "../src/session.ts";
import {
    recordToolWitness,
    resetToolRingForTest,
} from "../src/tool-ring.ts";

function mockRes(): { res: http.ServerResponse; status(): number; body(): string } {
    let body = "";
    let status = 0;
    const res = {
        writeHead: (code: number) => { status = code; return undefined; },
        end: (chunk: unknown) => { body = String(chunk ?? ""); },
    } as unknown as http.ServerResponse;
    return { res, status: () => status, body: () => body };
}

describe("#8189 resume-inheritance tool routing", () => {
    let deps: PluginToolDeps;
    let logs: string[];

    beforeEach(() => {
        _resetPluginStateForTest();
        resetToolRingForTest();
        logs = [];
        deps = { core: createCore(), config: defaultConfig(400_000), log: (_lvl: string, msg: string) => { logs.push(msg); } };
    });

    async function post(body: Record<string, unknown>): Promise<{ status: number; json: Record<string, unknown> }> {
        const out = mockRes();
        await handlePluginTool(JSON.stringify(body), out.res, deps);
        return { status: out.status(), json: JSON.parse(out.body()) as Record<string, unknown> };
    }

    function executedOn(): string[] {
        return logs.filter((m) => m.includes("executed via plugin")).map((m) => m.split("]")[0]?.slice(1) ?? "");
    }

    /** Set up a parent (the original host id, frozen before the child was
     *  born) + a VERIFIED derived child (the #1486 resume-inheritance key)
     *  that inherited the parent's refs and minted new refs above the
     *  parent's frontier. */
    function setupLineage(prefix: string): { parent: Session; child: Session } {
        const parentId = `${prefix}-parent-${Math.random().toString(36).slice(2)}`;
        const childId = `${prefix}-child-${Math.random().toString(36).slice(2)}`;
        const parent = getSession(parentId);
        const child = getSession(childId);
        // parent: the original host id, frozen before the child was born
        parent.lastSeen = Date.now() - 10_000;
        parent.createdAt = Date.now() - 20_000;
        parent.stats.requests = 1;
        parent.state.messageRefs.byRef = { m00001: "raw-p1", m00002: "raw-p2" };
        // child: the resume-inheritance key, fresh, holds refs, minted above
        // the parent's frontier (m00003..m00004 are child-only refs)
        child.metadata.derivedFromSessionId = parentId;
        child.lastSeen = Date.now();
        child.createdAt = Date.now();
        child.stats.requests = 1;
        child.state.messageRefs.byRef = { m00001: "raw-p1", m00002: "raw-p2", m00003: "raw-c3", m00004: "raw-c4" };
        return { parent, child };
    }

    it("witness case: native caller on the frozen parent follows the verified derived child", async () => {
        const { parent, child } = setupLineage("t-8189-w");
        // the model's compress call was minted in the child's ref space
        const args = { startId: "m00003", endId: "m00004", summary: "child refs" };
        recordToolWitness(child.id, "compress", JSON.stringify(args));
        const r = await post({ conversationId: parent.id, nativeCaller: true, tool: "compress", args });
        assert.equal(r.status, 200);
        assert.deepEqual(executedOn(), [child.id], "the tool must execute on the child, not the frozen parent");
        assert.match(logs.join("\n"), /following live lineage witness/);
        assert.ok(!executedOn().includes(parent.id), "the parent ledger must not be used");
    });

    it("no-witness case: host-initiated acp_status on the frozen parent follows the verified derived child", async () => {
        const { parent, child } = setupLineage("t-8189-n");
        const r = await post({ conversationId: parent.id, nativeCaller: true, tool: "acp_status", args: {} });
        assert.equal(r.status, 200);
        assert.deepEqual(executedOn(), [child.id], "the tool must execute on the child, not the frozen parent");
        assert.match(logs.join("\n"), /following live lineage/);
        assert.ok(!executedOn().includes(parent.id), "the parent ledger must not be used");
    });

    it("negative control: a FOREIGN witness (no verified link) keeps the #2024 refusal", async () => {
        const { parent } = setupLineage("t-8189-x");
        const foreignId = `t-8189-foreign-${Math.random().toString(36).slice(2)}`;
        const foreign = getSession(foreignId);
        foreign.lastSeen = Date.now();
        foreign.stats.requests = 1;
        foreign.state.messageRefs.byRef = { m00001: "raw-f1" };
        // NO derivedFromSessionId link — a foreign witness
        const args = { startId: "m00001", endId: "m00001", summary: "foreign" };
        recordToolWitness(foreign.id, "compress", JSON.stringify(args));
        const r = await post({ conversationId: parent.id, nativeCaller: true, tool: "compress", args });
        // native caller → #2024 honor-native-caller (refuse the foreign witness)
        assert.equal(r.status, 200);
        assert.deepEqual(executedOn(), [parent.id], "the native caller must stay on the parent for a foreign witness");
        assert.match(logs.join("\n"), /honoring the native caller, refusing the witness/);
    });

    it("negative control: a ref-less derived child is not a routing target (#2948)", async () => {
        const { parent, child } = setupLineage("t-8189-r");
        // strip the child's refs — a ref-less child is not a routing target
        child.state.messageRefs.byRef = {};
        const r = await post({ conversationId: parent.id, nativeCaller: true, tool: "acp_status", args: {} });
        assert.equal(r.status, 200);
        assert.deepEqual(executedOn(), [parent.id], "a ref-less child must not be followed");
    });

    it("negative control: a stale derived child (past the freshness window) is not followed", async () => {
        const { parent, child } = setupLineage("t-8189-s");
        // age the child past the 10-min freshness window
        child.lastSeen = Date.now() - 11 * 60 * 1000;
        const r = await post({ conversationId: parent.id, nativeCaller: true, tool: "acp_status", args: {} });
        assert.equal(r.status, 200);
        assert.deepEqual(executedOn(), [parent.id], "a stale child must not be followed");
    });
});
