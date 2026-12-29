// #7439 worklist — Qoder side-task sidecar (src/session-id.ts qoderSideTaskConversation).
// Qoder's side tasks reuse the parent x-session-id and carry their task type
// only in the Responses body metadata.business_type. The verified wire values
// (worker-runtime 1.1.112, minified source inspected 2026-12-20) are webfetch_summary /
// hook_prompt / prompt_suggestion; the server gives each its own
// `|aux:qoder-<type>` lane (the zcode-memory pattern) so a side task does not
// merge into the parent conversation. #8974: the same runtime stamps every
// request a subagent makes with metadata.sub_task="agent_sub_<type>" (parent
// x-session-id unchanged) — those get a `|sub:` lane (the #970 claude
// convention) instead of merging into the parent.
//
// Hermetic roots mirror tests/trust-stamped-id.test.ts: a directly-invoked single
// file does NOT get tests/preload-test-env.mjs, and session-id.ts pulls in the
// prefix-affinity / store modules which touch XDG paths at load.
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const XDG = fs.mkdtempSync(path.join(os.tmpdir(), "bili-qoder-"));
process.env.XDG_DATA_HOME = path.join(XDG, "data");
process.env.XDG_STATE_HOME = path.join(XDG, "state");
process.env.XDG_CACHE_HOME = path.join(XDG, "cache");
process.env.XDG_CONFIG_HOME = path.join(XDG, "config");
process.env.BILI_PERSIST = "0";
process.env.NODE_ENV = "test";

const { qoderSideTaskConversation } = await import("../src/session-id.ts");

test("qoder side task keys its own |aux: lane off body metadata.business_type", () => {
    // The three verified business_type values (worker-runtime 1.1.112).
    assert.equal(qoderSideTaskConversation("q", { metadata: { business_type: "webfetch_summary" } }), "q|aux:qoder-webfetch_summary");
    assert.equal(qoderSideTaskConversation("q", { metadata: { business_type: "hook_prompt" } }), "q|aux:qoder-hook_prompt");
    assert.equal(qoderSideTaskConversation("q", { metadata: { business_type: "prompt_suggestion" } }), "q|aux:qoder-prompt_suggestion");
});

test("#8974: agent_summary is a task_id value, never a business_type — not in the side set", () => {
    // worker-runtime 1.1.112 (minified source): "agent_summary" only ever
    // appears as a task_id (the routing id the runtime attaches to
    // prompt_suggestion / webfetch side tasks). The old set member was a field
    // conflation from the 1.1.95 survey — no capture showed it on the wire as
    // business_type, and the no-fallback rule forbids keeping speculative
    // members "for older versions".
    assert.equal(qoderSideTaskConversation("q", { metadata: { business_type: "agent_summary" } }), undefined);
    // The verified default main-task business_type must not key a side lane.
    assert.equal(qoderSideTaskConversation("q", { metadata: { business_type: "agent" } }), undefined);
});

test("qoder side task of the SAME business_type disambiguates by body metadata.task_id", () => {
    // Two same-type side tasks under one parent are distinct conversations; with
    // GA-on (which retires the in-lane content-guessed split) the per-task id
    // keeps them apart (zcode x-query-id pattern). Without it they'd merge +
    // cross-bleed compression state.
    assert.equal(
        qoderSideTaskConversation("q", { metadata: { business_type: "prompt_suggestion", task_id: "t-1" } }),
        "q|aux:qoder-prompt_suggestion:t-1",
    );
    assert.equal(
        qoderSideTaskConversation("q", { metadata: { business_type: "prompt_suggestion", task_id: "t-2" } }),
        "q|aux:qoder-prompt_suggestion:t-2",
    );
    assert.notEqual(
        qoderSideTaskConversation("q", { metadata: { business_type: "prompt_suggestion", task_id: "t-1" } }),
        qoderSideTaskConversation("q", { metadata: { business_type: "prompt_suggestion", task_id: "t-2" } }),
    );
    // The verified routing shape: prompt_suggestion tasks carry task_id
    // "agent_summary" (taskRouting) — it disambiguates like any id.
    assert.equal(
        qoderSideTaskConversation("q", { metadata: { business_type: "prompt_suggestion", task_id: "agent_summary" } }),
        "q|aux:qoder-prompt_suggestion:agent_summary",
    );
    // Malformed task_id (path-traversal charset) is ignored → type-only lane.
    assert.equal(
        qoderSideTaskConversation("q", { metadata: { business_type: "prompt_suggestion", task_id: "../evil" } }),
        "q|aux:qoder-prompt_suggestion",
    );
});

test("#8974: qoder subagent (metadata.sub_task=agent_sub_*) gets its own |sub: lane", () => {
    // Verified worker-runtime 1.1.112: createForSubagent writes the mapped
    // agent type into metadata.sub_task ("agent_sub_<type>") while reusing the
    // parent x-session-id — pre-fix these merged into the parent conversation.
    assert.equal(qoderSideTaskConversation("q", { metadata: { sub_task: "agent_sub_explore" } }), "q|sub:agent_sub_explore");
    assert.equal(qoderSideTaskConversation("q", { metadata: { sub_task: "agent_sub_general_purpose" } }), "q|sub:agent_sub_general_purpose");
    // The default main-task business_type plus the subagent marker is the real
    // wire shape: the lane comes from sub_task, not business_type.
    assert.equal(qoderSideTaskConversation("q", { metadata: { business_type: "agent", sub_task: "agent_sub_plan" } }), "q|sub:agent_sub_plan");
    // Distinct subagent types stay on distinct lanes.
    assert.notEqual(
        qoderSideTaskConversation("q", { metadata: { sub_task: "agent_sub_explore" } }),
        qoderSideTaskConversation("q", { metadata: { sub_task: "agent_sub_plan" } }),
    );
    // Negative direction (#3617): a value outside the agent_sub_* marker is
    // not consumed, and the marker with no type slug or a traversal charset is
    // malformed.
    assert.equal(qoderSideTaskConversation("q", { metadata: { sub_task: "sec_scan" } }), undefined);
    assert.equal(qoderSideTaskConversation("q", { metadata: { sub_task: "agent_sub_" } }), undefined);
    assert.equal(qoderSideTaskConversation("q", { metadata: { sub_task: "agent_sub_../../evil" } }), undefined);
    assert.equal(qoderSideTaskConversation("q", { metadata: { sub_task: 42 } }), undefined);
});

test("#8974 review F1: same-type qoder subagents disambiguate by X-Request-Set-Id, not just type", () => {
    // Two `explore` subagents under one parent — concurrent (parallel Task calls)
    // or sequential — are distinct logical conversations. Qoder stamps each
    // execution with a fresh X-Request-Set-Id (randomUUID at createForSubagent,
    // stable across that execution's rounds), so the lane disambiguates by it;
    // a type-only key would merge them (the #8974 bug class, sub-vs-sub).
    const exploreA = qoderSideTaskConversation("q", { metadata: { sub_task: "agent_sub_explore" } }, "rs-exec-aaa");
    const exploreB = qoderSideTaskConversation("q", { metadata: { sub_task: "agent_sub_explore" } }, "rs-exec-bbb");
    assert.equal(exploreA, "q|sub:agent_sub_explore:rs-exec-aaa");
    assert.equal(exploreB, "q|sub:agent_sub_explore:rs-exec-bbb");
    assert.notEqual(exploreA, exploreB, "two same-type subagents must not share a lane");
    // The SAME execution (same request-set-id) stays on one lane across rounds.
    assert.equal(
        qoderSideTaskConversation("q", { metadata: { sub_task: "agent_sub_explore" } }, "rs-exec-aaa"),
        exploreA,
    );
    // Malformed / absent request-set-id → type-only lane (the verified runtime
    // always sends it for subagent executions; the fallback only covers a
    // malformed or absent header).
    assert.equal(qoderSideTaskConversation("q", { metadata: { sub_task: "agent_sub_explore" } }, "../evil"), "q|sub:agent_sub_explore");
    assert.equal(qoderSideTaskConversation("q", { metadata: { sub_task: "agent_sub_explore" } }), "q|sub:agent_sub_explore");
});

test("non-qoder type / missing marker / non-object body → no sidecar", () => {
    assert.equal(qoderSideTaskConversation("q", { metadata: { business_type: "main" } }), undefined);
    assert.equal(qoderSideTaskConversation("q", { metadata: {} }), undefined);
    assert.equal(qoderSideTaskConversation("q", { metadata: { business_type: 123 } }), undefined);
    assert.equal(qoderSideTaskConversation("q", { input: "hi" }), undefined);
    assert.equal(qoderSideTaskConversation("q", null), undefined);
    assert.equal(qoderSideTaskConversation("q", undefined), undefined);
});
