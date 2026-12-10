import { test } from "node:test";
import assert from "node:assert/strict";
import {
    claudeInstructionCarrierPath,
    durableMessageToolPaths,
    oneShotCarrierPaths,
    withDurableProtection,
} from "../src/durable-message-guards.ts";
import { collectLatestProtected, defaultConfig, isMessageLatestProtected, type Config, type CoreMessage } from "acp-kernel";

// #8427: Claude Code appends a user-role carrier at each engine (re)start when
// the instruction files (CLAUDE.md / MEMORY.md / project AGENTS.md) changed
// since the copies it last sent. The carrier states the new copy REPLACES the
// earlier one. bili did not recognise it, folded it like ordinary history, and
// left the session's first message (the ORIGINAL copy) rendered verbatim — so
// the model obeyed the stalest instructions for the rest of the session.
//
// The classifier projects the carrier to a `durable/claude-instructions/<paths>`
// identity so the newest instance per path set is protected latest-per-identity
// while superseded instances fold normally.

function msg(role: CoreMessage["role"], text: string, id = "m1"): CoreMessage {
    return { id, role, contentType: "text", text };
}

const CLAUDE_MD = "/home/user/.claude/CLAUDE.md";
const MEMORY_MD = "/home/user/.claude/projects/proj/memory/MEMORY.md";

// The re-read variant carries the "Instruction files were re-read …" header and
// can carry SEVERAL files in one message.
const RERED_CARRIER = [
    "\x3csystem-reminder\x3e",
    "Instruction files were re-read when this session started; these differ from their earlier copies — each replaces its earlier copy, and the instructions preamble above still applies:",
    "",
    `Contents of ${CLAUDE_MD} (user's private global instructions for all projects):`,
    "Be concise.",
    "",
    `Contents of ${MEMORY_MD} (user's auto-memory, persists across conversations):`,
    "Remember X.",
    "\x3c/system-reminder\x3e",
].join("\n");

// The bare variant has no re-read header — a single `Contents of <path>:`.
const BARE_CARRIER = [
    "\x3csystem-reminder\x3e",
    `Contents of ${CLAUDE_MD}:`,
    "Be concise.",
    "\x3c/system-reminder\x3e",
].join("\n");

test("Path: the re-read carrier projects to its sorted path-set identity (#8427)", () => {
    assert.equal(
        claudeInstructionCarrierPath(msg("user", RERED_CARRIER)),
        `durable/claude-instructions/${[CLAUDE_MD, MEMORY_MD].sort().join("|")}`,
    );
});

test("Path: the bare carrier projects to its single-path identity (#8427)", () => {
    assert.equal(
        claudeInstructionCarrierPath(msg("user", BARE_CARRIER)),
        `durable/claude-instructions/${CLAUDE_MD}`,
    );
});

test("Path: the path set is order-independent — same files in any order share one identity (#8427)", () => {
    const swapped = [
        "\x3csystem-reminder\x3e",
        `Contents of ${MEMORY_MD} (user's auto-memory, persists across conversations):`,
        "Remember X.",
        "",
        `Contents of ${CLAUDE_MD} (user's private global instructions for all projects):`,
        "Be concise.",
        "\x3c/system-reminder\x3e",
    ].join("\n");
    assert.equal(
        claudeInstructionCarrierPath(msg("user", swapped)),
        claudeInstructionCarrierPath(msg("user", RERED_CARRIER)),
        "a reordered multi-file carrier keeps the same identity",
    );
});

test("Path: a model echo of the carrier never projects (#8427, #2766 role gate)", () => {
    assert.equal(claudeInstructionCarrierPath(msg("assistant", RERED_CARRIER)), undefined);
    assert.equal(durableMessageToolPaths["mcp"]!(msg("assistant", RERED_CARRIER)), undefined, "the lane entry refuses it too");
});

test("Path: a non-frame message quoting Contents of never projects (#8427, #7153 frame gate)", () => {
    // A human paste / subagent report that merely quotes the carrier shape but
    // does NOT open the <system-reminder> frame must not take the identity.
    const quoted = `I looked at the file. ${RERED_CARRIER.replace(/^\x3csystem-reminder\x3e\n/, "")}`;
    assert.equal(claudeInstructionCarrierPath(msg("user", quoted)), undefined);
});

test("Path: a frame message without any Contents-of section never projects (#8427)", () => {
    assert.equal(claudeInstructionCarrierPath(msg("user", "\x3csystem-reminder\x3e\nnothing to see here\n\x3c/system-reminder\x3e")), undefined);
});

test("Path: non-text content types never project (#8427)", () => {
    const toolCall: CoreMessage = { id: "m1", role: "user", contentType: "tool-call", text: RERED_CARRIER };
    assert.equal(claudeInstructionCarrierPath(toolCall), undefined);
});

test("kernel: the newest carrier per path set is the pinned one, superseded instances fold (#8427)", () => {
    const config: Config = withDurableProtection(defaultConfig(200_000), durableMessageToolPaths["mcp"]!);
    assert.deepEqual(config.protectedLatestTools, ["durable/*"], "default policy is latest-per-identity");
    const v1 = msg("user", RERED_CARRIER, "m00001");
    const filler = msg("user", "some ordinary work", "m00002");
    const v2 = msg("user", RERED_CARRIER.replace("Be concise.", "Be even more concise."), "m00003");
    const latest = collectLatestProtected([v1, filler, v2], config);
    assert.ok(latest.msgIds.has("m00003"), "the newest carrier keeps the durable/claude-instructions identity");
    assert.ok(!latest.msgIds.has("m00001"), "the superseded carrier is not the latest instance");
    assert.equal(isMessageLatestProtected(v2, latest), true, "the newest carrier stays pinned");
    assert.equal(isMessageLatestProtected(v1, latest), false, "the superseded carrier stays foldable");
});

test("kernel: a CLAUDE.md-only update does not demote the carrier that still holds the newest MEMORY.md (#8427)", () => {
    const config: Config = withDurableProtection(defaultConfig(200_000), durableMessageToolPaths["mcp"]!);
    const both = msg("user", RERED_CARRIER, "m00001");
    const claudeOnly = msg("user", [
        "\x3csystem-reminder\x3e",
        `Contents of ${CLAUDE_MD} (user's private global instructions for all projects):`,
        "Be even more concise.",
        "\x3c/system-reminder\x3e",
    ].join("\n"), "m00002");
    const latest = collectLatestProtected([both, claudeOnly], config);
    assert.ok(latest.msgIds.has("m00001"), "the two-file carrier keeps its own identity (newest MEMORY.md)");
    assert.ok(latest.msgIds.has("m00002"), "the CLAUDE.md-only carrier keeps its own identity");
});

test("registry: the mcp lane is registered for both protection and drift accounting (#8427)", () => {
    assert.ok(durableMessageToolPaths["mcp"], "the mcp lane is registered");
    assert.equal(durableMessageToolPaths["mcp"]!(msg("user", RERED_CARRIER)), `durable/claude-instructions/${[CLAUDE_MD, MEMORY_MD].sort().join("|")}`);
    assert.ok(oneShotCarrierPaths["mcp"], "the mcp lane is registered for drift accounting");
    assert.equal(oneShotCarrierPaths["mcp"]!(msg("user", RERED_CARRIER)), `durable/claude-instructions/${[CLAUDE_MD, MEMORY_MD].sort().join("|")}`);
});