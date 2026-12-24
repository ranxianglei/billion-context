import assert from "node:assert/strict";
import test from "node:test";
import { observeWireTools, hasCodexExecTools } from "../src/server/tool-surface.ts";

test("observeWireTools: recursively observes Codex namespace tools, mcp__bili namespace, and additional_tools items", () => {
    const body = {
        tools: [
            { type: "namespace", name: "functions", tools: [{ type: "function", name: "exec" }] },
            { type: "namespace", name: "mcp__bili", tools: [{ type: "function", name: "compress" }, { type: "function", name: "acp_status" }] },
        ],
        input: [
            { type: "additional_tools", tools: [{ type: "function", name: "extra_helper" }] },
        ],
    };
    const obs = observeWireTools(body, "responses");
    assert.equal(obs.hasCodexExec, true);
    assert.equal(obs.declaresMcpBili, true);
    assert.equal(hasCodexExecTools(body), true);
    assert.ok(obs.entries.some((e) => e.qualifiedName === "functions.exec"));
    assert.ok(obs.entries.some((e) => e.qualifiedName === "mcp__bili.compress" && e.isMcpBili));
    assert.ok(obs.entries.some((e) => e.name === "extra_helper"));
});
