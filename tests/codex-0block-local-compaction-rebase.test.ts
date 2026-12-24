import assert from "node:assert/strict";
import test from "node:test";
import { carriesNewCodexLocalCompactionSummary, CODEX_LOCAL_COMPACTION_SUMMARY_PREFIX } from "../src/codex-compact.ts";

test("carriesNewCodexLocalCompactionSummary detects a newly landed Codex local compaction summary once and does not re-trigger", () => {
    const summaryMsg = {
        id: "msg_compact_new",
        text: `${CODEX_LOCAL_COMPACTION_SUMMARY_PREFIX}\nCompacted handoff of prior turns.`,
    };
    const normalMsg = { id: "msg_user_1", text: "Continue the task" };

    assert.equal(carriesNewCodexLocalCompactionSummary([summaryMsg, normalMsg], new Set(["msg_old_1", "msg_old_2"])), true);
    assert.equal(carriesNewCodexLocalCompactionSummary([summaryMsg, normalMsg], new Set(["msg_compact_new"])), false);
    assert.equal(carriesNewCodexLocalCompactionSummary([normalMsg], new Set(["msg_old_1"])), false);
});
