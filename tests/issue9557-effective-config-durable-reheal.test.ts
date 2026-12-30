// #9557: effectiveConfig must re-resolve the durable policy UNCONDITIONALLY.
//
// The wire path stamps the CLONE-SAFE config BEFORE withDurableProtection
// enriches it (server/handle.ts: storeEffectiveConfig first, then the lane
// classifier + `durable/*`), so a stamp's protectedLatestTools NEVER carries
// the host policy. The fold path applies effectiveConfig a SECOND time over
// the already-enriched config (plugin.ts -> bookEgressCompressFold); the stamp
// merge lets its stale [] data field win over the fallback, and only the
// messagePathOf FUNCTION survives it. The old guard keyed on that function
// (`classifier && !restored.messagePathOf`), skipped re-enrichment, and
// returned the classifier WITHOUT the policy — the kernel then read zero
// protectedLatestTools and a durable baseline silently lost its protection.
//
// #9575 since retired the BLOCKED sentinel (assignRefs always issues a ref;
// protection is enforced at fold time), which removed the original e2e
// symptom (tests/issue9335-egress-midhistory-durable.test.ts, "got m00003").
// The degraded READ persists on master — the fold path still double-applies
// effectiveConfig — so these units pin the reader contract; tests 1 and 4
// fail on unfixed master.
//
// These units pin the reader contract directly:
//   1. second application over a poisoned stamp re-heals durable/* + classifier;
//   2. negative: no lane -> nothing is injected (the unconditional call must
//      not fabricate protection);
//   3. negative: a user durable pattern takes over verbatim — no double
//      injection, classifier still attached;
//   4. stale-stamp path: a non-durable FILE policy replaces the base list
//      (applyCompressSettings `s ?? base`) but durable/* is still merged —
//      same semantics as the non-stale single-application path;
//   5. kernel outcome on the stale path: the old guard's config (file policy
//      alone, classifier present) leaves the baseline's virtual path
//      "durable/agents-md" matching NO pattern -> not latest-protected; the
//      merged config pins it. Pins WHY test 4's shape matters, via the same
//      kernel predicates the fold-time protection check
//      (collectLatestProtected / isMessageLatestProtected) runs.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { collectLatestProtected, defaultConfig, isMessageLatestProtected, type Config, type CoreMessage } from "acp-kernel";
import { effectiveConfig, storeEffectiveConfig, type Session } from "../src/session.ts";
import { withDurableProtection, durableMessageToolPaths } from "../src/durable-message-guards.ts";

const instr = (id: string): CoreMessage => ({
  id, role: "user", contentType: "text",
  text: "\x3csystem-reminder\x3e\nInstructions from: AGENTS.md\nrepo policy: always run tests before pushing (marker X7Q).\n\x3c/system-reminder\x3e",
});

test("#9557: second effectiveConfig application over the pre-enrichment stamp re-heals durable/* (the fold path)", () => {
  const session = { metadata: { pluginAgent: "dsh" } } as unknown as Session;
  // Wire path shape: stamp the clone-safe config (protectedLatestTools = the
  // kernel default [], functions stripped), THEN enrich.
  storeEffectiveConfig(session, defaultConfig(200_000));
  const wire = effectiveConfig(session, defaultConfig(200_000));
  assert.deepEqual(wire.protectedLatestTools, ["durable/*"], "first application enriches");
  assert.equal(wire.messagePathOf, durableMessageToolPaths["dsh"], "first application attaches the classifier");

  // Fold path shape: plugin.ts hands bookEgressCompressFold the ALREADY
  // enriched config; the merge lets the stamp's [] win, only the function
  // survives — the read-time re-resolution must put the policy back.
  const fold = effectiveConfig(session, wire);
  assert.ok(fold.protectedLatestTools?.includes("durable/*"),
    `durable/* must survive the second application, got ${JSON.stringify(fold.protectedLatestTools)}`);
  assert.equal(fold.messagePathOf, durableMessageToolPaths["dsh"], "classifier attached");
  assert.equal(fold.messagePathOf?.(instr("r3")), "durable/agents-md", "classifier still fires on the baseline");
});

test("#9557 negative: no lane classifier -> the unconditional re-resolution injects nothing", () => {
  const session = { metadata: {} } as unknown as Session;
  storeEffectiveConfig(session, defaultConfig(200_000));
  const cfg = effectiveConfig(session, defaultConfig(200_000));
  assert.deepEqual(cfg.protectedLatestTools, [], "no lane -> no durable/* injection");
  assert.equal(cfg.messagePathOf, undefined, "no lane -> no classifier");
});

test("#9557 negative: a user durable pattern takes over — no double injection, classifier still attached", () => {
  const session = { metadata: { pluginAgent: "dsh" } } as unknown as Session;
  storeEffectiveConfig(session, { ...defaultConfig(200_000), protectedLatestTools: ["durable/my-rule"] } as Config);
  const wire = effectiveConfig(session, defaultConfig(200_000));
  const fold = effectiveConfig(session, wire);
  assert.deepEqual(fold.protectedLatestTools, ["durable/my-rule"], "user policy wins verbatim, no durable/* appended");
  assert.equal(fold.messagePathOf, durableMessageToolPaths["dsh"], "classifier still attached under takeover");
});

test("#9557: stale-stamp path — a non-durable file policy replaces the base list but durable/* is still merged", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "bili-9557-"));
  const file = path.join(dir, "config.json");
  writeFileSync(file, JSON.stringify({ compress: { protectedLatestTools: ["Read"] } }));
  const prev = process.env.BILI_CONFIG_FILE;
  process.env.BILI_CONFIG_FILE = file;
  try {
    // Stale epoch -> the reader refuses the stamp and re-resolves the live
    // file tier onto the fallback (which here is already enriched — the
    // double-application shape).
    const session = { metadata: { pluginAgent: "dsh", effectiveConfigEpoch: "bogus-stale-epoch" } } as unknown as Session;
    const fallback = withDurableProtection(defaultConfig(200_000), durableMessageToolPaths["dsh"]!);
    const cfg = effectiveConfig(session, fallback);
    // applyCompressSettings writes `s.protectedLatestTools ?? base...` — the
    // file REPLACES the base's ["durable/*"]; the read-time re-resolution then
    // merges the host default back (a non-durable file policy is NOT a
    // takeover), matching the non-stale single-application semantics.
    assert.deepEqual(cfg.protectedLatestTools, ["Read", "durable/*"], "file policy merges with the host default");
    assert.equal(cfg.messagePathOf, durableMessageToolPaths["dsh"], "classifier attached");
  } finally {
    if (prev === undefined) delete process.env.BILI_CONFIG_FILE;
    else process.env.BILI_CONFIG_FILE = prev;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("#9557: stale-path kernel outcome — file policy alone leaves the baseline unprotected; the merged host default pins it", () => {
  const baseline = instr("r3");
  const classifier = durableMessageToolPaths["dsh"]!;
  // The OLD stale guard's output: the file policy ["Read"] REPLACED the base
  // list and the surviving messagePathOf function skipped re-enrichment.
  // hasProtection is still TRUE (protectedLatestTools.length > 0) — the hole
  // is not the gate but the pattern match: the baseline's virtual path
  // "durable/agents-md" (messagePathOf) matches no pattern in ["Read"]
  // (matchToolPath: single-segment pattern vs two-segment path).
  const oldGuardCfg: Config = {
    ...withDurableProtection(defaultConfig(200_000), classifier),
    protectedLatestTools: ["Read"],
  };
  const oldLatest = collectLatestProtected([baseline], oldGuardCfg);
  assert.equal(isMessageLatestProtected(baseline, oldLatest), false,
    "old-guard config: the durable baseline is NOT latest-protected — fold-time protection would silently drop it");
  // The healed read (what effectiveConfig now returns on this path): the host
  // default merged back on top of the file policy — "durable/*" matches the
  // baseline's virtual path and pins its latest instance.
  const healedCfg: Config = { ...oldGuardCfg, protectedLatestTools: ["Read", "durable/*"] };
  const healedLatest = collectLatestProtected([baseline], healedCfg);
  assert.equal(isMessageLatestProtected(baseline, healedLatest), true,
    "healed config: the baseline's latest instance is pinned");
});
