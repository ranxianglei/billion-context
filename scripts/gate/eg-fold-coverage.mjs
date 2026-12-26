#!/usr/bin/env node
// ---------------------------------------------------------------------------
// eg-fold-coverage.mjs - the "every fold block is retired by a D batch"
// contract, extracted verbatim from egress-db-assert.mjs so BOTH the marathon
// verdict (egress-db-assert.mjs) and the generic eg-on assertions
// (eg-mode-assert.mjs) enforce one rule from one source of truth.
//
// A fold block's covered rids must be retired by a D batch, or each deletion
// must fall under a designed-retirement exemption (flanked carrier insert,
// acp_summary carrier replacement, compress-exchange receipt, part-trim,
// residue retirement). Every coverage group (a coverage-fingerprint change
// point) must be claimed by a D batch. This is the assertion that catches
// #9414: folds that book a summary block but never delete the folded messages.
//
//   checkFoldCoverage(flowRows, blockFlow) -> { pass, bad, badIds, note }
//     flowRows  = egress_flow rows       (session-scoped, ORDER BY op_seq ASC)
//     blockFlow = egress_block_flow rows (session-scoped, ORDER BY op_seq ASC)
// ---------------------------------------------------------------------------
import { coverageFingerprint } from "./coverage-fingerprint.mjs";

// #9368: same truncation discipline as egress-db-assert.mjs — collect up to
// DETAIL_CAP failure entries and mark the overflow instead of silently
// dropping everything past entry 4.
const DETAIL_CAP = 20;
const fmtList = (items, total, sep) => {
  const shown = items.slice(0, DETAIL_CAP).join(sep);
  const rest = total - Math.min(items.length, DETAIL_CAP);
  return rest > 0 ? `${shown} …(+${rest} more)` : shown;
};

export function checkFoldCoverage(flowRows, blockFlow) {
  const flowByKey = new Map();
  const flowByElement = new Map();
  for (const r of flowRows) {
    if (r.row_type !== "I" || r.msgid === null) continue;
    const key = `${r.msgid}\u0000${r.part_num ?? ""}`;
    if (!flowByKey.has(key)) flowByKey.set(key, []);
    flowByKey.get(key).push(r.rid);
    if (!flowByElement.has(r.msgid)) flowByElement.set(r.msgid, []);
    flowByElement.get(r.msgid).push(r.rid);
  }
  const targetRids = (ids) => {
    const out = new Set();
    for (const id of ids) {
      const part = /^(.*)#p(\d+)$/.exec(id);
      if (part) {
        const key = `${part[1]}\u0000${part[2]}`;
        for (const rid of flowByKey.get(key) ?? []) out.add(rid);
        // The product D-gate covers the whole element when any part is folded:
        // the rendered carrier replaces the element, so uncovered sibling parts
        // retire with it (#8152).
        for (const rid of flowByElement.get(part[1]) ?? []) out.add(rid);
      } else {
        for (const rid of flowByElement.get(id) ?? []) out.add(rid);
      }
    }
    return out;
  };

  // Replay block I/U rows in flow order. A refold keeps its block id but can
  // replace summary and coverage in place, so each D must be checked against
  // the block set live at its own flow op — not against the final snapshots.
  const blockEventsByFlow = new Map();
  for (const r of blockFlow) {
    if ((r.row_type !== "I" && r.row_type !== "U") || r.block_id === "b0") continue;
    if (r.flow_op_seq === null || r.flow_op_seq === undefined) continue;
    if (!blockEventsByFlow.has(r.flow_op_seq)) blockEventsByFlow.set(r.flow_op_seq, []);
    blockEventsByFlow.get(r.flow_op_seq).push(r);
  }
  const liveBlocks = new Map();
  const blockGroups = new Map();
  const coverageGroups = new Set();
  let previousCoverage = "";
  for (const flowOp of [...blockEventsByFlow.keys()].sort((a, b) => a - b)) {
    for (const r of blockEventsByFlow.get(flowOp)) liveBlocks.set(r.block_id, r);
    const target = new Set();
    for (const r of liveBlocks.values()) {
      let p;
      try { p = JSON.parse(r.payload); } catch { continue; }
      for (const rid of targetRids(Array.isArray(p.effectiveMessageIds) ? p.effectiveMessageIds : [])) target.add(rid);
    }
    blockGroups.set(flowOp, target);
    // Bounded sha256 fingerprint (scripts/gate/coverage-fingerprint.mjs) —
    // retirement proof only: coveredRanges/coords (#9327 dropped
    // effectiveMessageIds from the hash — distill U rows grow ids without
    // changing coverage and must NOT open a coverage group here; #9361
    // dropped active — decompress (#5765) and syncBlocks (#3844/#3845)
    // flip it out-of-band with no fold and no D batch). 64 chars per block.
    const coverage = coverageFingerprint(liveBlocks.entries());
    if (coverage !== previousCoverage) coverageGroups.add(flowOp);
    previousCoverage = coverage;
  }
  const groupSeqs = [...blockGroups.keys()].sort((a, b) => a - b);

  const safeJson = (s) => { try { return JSON.parse(s); } catch { return {}; } };
  const carrierInsertAfterRids = new Set();
  // Product D-gate (src/storage/egress-record.ts:464-484) builds `insertAfter`
  // from ALL I ops in the transaction and exempts any D batch whose anchor is
  // in that set ("flanked by the fold carrier"). The gate assertion mirrors
  // this with a global set — `after` values are unique rids, so cross-transaction
  // false positives are negligible.
  const allInsertAfter = new Set();
  for (const r of flowRows) {
    if (r.row_type !== "I") continue;
    const p = safeJson(r.payload);
    if (typeof r.msgid === "string" && r.msgid.startsWith("acp_summary_") && typeof p.after === "number") {
      carrierInsertAfterRids.add(p.after);
    }
    allInsertAfter.add(p.after ?? -1);
  }
  const live = [];
  const removedByOp = new Map();
  const liveMsgidCountsByOp = new Map();
  const liveMsgidCounts = () => {
    const counts = new Map();
    for (const r of live) counts.set(r.msgid, (counts.get(r.msgid) ?? 0) + 1);
    return counts;
  };
  for (const r of flowRows) {
    const p = safeJson(r.payload);
    if (r.row_type === "I") {
      const entry = { rid: r.rid, msgid: r.msgid, part_num: r.part_num };
      if (p.after === null || p.after === undefined) live.unshift(entry);
      else {
        const at = live.findIndex((x) => x.rid === p.after);
        if (at >= 0) live.splice(at + 1, 0, entry);
      }
    } else if (r.row_type === "D") {
      const si = live.findIndex((x) => x.rid === p.start);
      const ei = live.findIndex((x) => x.rid === p.end);
      if (si >= 0 && ei >= 0 && si <= ei) {
        const removed = live.slice(si, ei + 1);
        removedByOp.set(r.op_seq, {
          rows: removed,
          rids: removed.map((x) => x.rid),
          msgids: removed.map((x) => x.msgid),
          anchorRid: si > 0 ? live[si - 1].rid : null,
        });
        live.splice(si, ei - si + 1);
      }
    }
    liveMsgidCountsByOp.set(r.op_seq, liveMsgidCounts());
  }
  const compressReceiptPrefixes = ["[Compressed", "[Compression FAILED", "[Compression refused", "[Compression no-op"];
  // Product D-gate (src/storage/egress-record.ts, exemption (f), #8439): the
  // kernel hides a consumed compress exchange (call + receipt) in an earlier
  // batch; a SPLIT element's non-tool head survives that hide as head-only
  // residue and is retired later (proxy drops closed compress-turn reasoning;
  // hosts trim volatile reasoning). The product probes the element's flow
  // history for a compress tool-call row; the mirror builds the same set once.
  const residueElements = new Set();
  for (const r of flowRows) {
    if (r.row_type !== "I" || r.msgid === null) continue;
    const core = safeJson(r.bytes);
    if (core.contentType !== "tool-call") continue;
    const name = core.toolName;
    if (name !== "compress" && !/^mcp__[a-z0-9]+__compress$/i.test(String(name))) continue;
    residueElements.add(r.msgid);
  }
  const compressExchangeOf = (rows) => {
    const callMsgids = new Set();
    const callToolIds = new Set();
    for (const r of rows) {
      const core = safeJson(r.bytes);
      if (core.contentType !== "tool-call") continue;
      const name = core.toolName;
      if (name !== "compress" && !/^mcp__[a-z0-9]+__compress$/i.test(String(name))) continue;
      callMsgids.add(r.msgid);
      if (typeof core.toolCallId === "string" && core.toolCallId) callToolIds.add(core.toolCallId);
    }
    return { callMsgids, callToolIds };
  };
  const isCompressExchangeRow = (r, exchange) => {
    if (exchange.callMsgids.has(r.msgid)) return true;
    const core = safeJson(r.bytes);
    if (core.contentType !== "tool-result") return false;
    if (typeof core.text === "string" && compressReceiptPrefixes.some((p) => core.text.startsWith(p))) return true;
    return typeof core.toolCallId === "string" && exchange.callToolIds.has(core.toolCallId);
  };

  const dRows = flowRows.filter((r) => r.row_type === "D");
  let bad = 0;
  let covered = 0;
  let flanked = 0;
  let carrierReplacements = 0;
  let partTrims = 0;
  let compressExchanges = 0;
  let residueRetirements = 0;
  const badIds = [];
  for (const r of dRows) {
    const groupSeq = groupSeqs.find((seq) => seq >= r.op_seq);
    const removed = removedByOp.get(r.op_seq);
    if (!removed) {
      bad++;
      if (badIds.length < DETAIL_CAP) badIds.push(`D op ${r.op_seq}: endpoints do not resolve in replay`);
      continue;
    }
    const target = groupSeq === undefined ? new Set() : blockGroups.get(groupSeq) ?? new Set();
    const nextMsgidCount = liveMsgidCountsByOp.get(r.op_seq) ?? new Map();
    const exchange = compressExchangeOf(removed.rows);
    // Product D-gate (src/storage/egress-record.ts:484): a D batch whose anchor
    // is flanked by a carrier insertion in the same transaction is legitimate —
    // the fold carrier replaces the retired run exactly where it stood.
    const anchorKey = removed.anchorRid ?? 0;
    if (allInsertAfter.has(anchorKey)) {
      flanked += removed.rows.length;
      continue;
    }
    let payload;
    try { payload = JSON.parse(r.payload); } catch { payload = {}; }
    const outside = [];
    for (const row of removed.rows) {
      if (target.has(row.rid)) {
        covered++;
        continue;
      }
      // Kernel summary carriers are reserved projections. The gate keeps the
      // stricter product shape: the replacement carrier must flank the retired
      // run and an old carrier must be inside it.
      if (typeof row.msgid === "string" && row.msgid.startsWith("acp_summary_")) {
        if (removed.anchorRid !== null && carrierInsertAfterRids.has(removed.anchorRid)) {
          carrierReplacements++;
          continue;
        }
        outside.push(row);
        continue;
      }
      if (isCompressExchangeRow(row, exchange)) {
        compressExchanges++;
        continue;
      }
      if ((nextMsgidCount.get(row.msgid) ?? 0) > 0) {
        partTrims++;
        continue;
      }
      if (residueElements.has(row.msgid)) {
        residueRetirements++;
        continue;
      }
      outside.push(row);
    }
    if (outside.length > 0) {
      bad++;
      if (badIds.length < DETAIL_CAP) {
        badIds.push(`D op ${r.op_seq}: rids outside target ${fmtList(outside.map((x) => x.rid), outside.length, ",")}`);
      }
    }
  }
  // #9361: a D batch claims the first COVERAGE GROUP at/after its op — not
  // the first block event. Periodic survivedCount U rows are block events
  // but never coverage groups, so they can no longer absorb a D's claim and
  // leave the group unclaimed (wide-gate dsh: D@1758 claimed periodic row
  // 1760, coverage group 1766 stayed unclaimed even though D@1758 and
  // D@1772 flank it). The claimed set is a SUPERSET of the old rule's:
  // whenever the old rule claimed group G, its first block event WAS G, so
  // G is also the first coverage group >= that D's op — this only removes
  // theft-victim reds, it never adds one. Absorption boundary (pre-existing
  // semantics, unchanged in kind): the FIRST coverage group after the last
  // D stays claimable by that last D — master did the same whenever that
  // group was the first block event >= the last D; this rule only extends
  // the same absorption to the case where a fingerprint-neutral block event
  // (e.g., a periodic row) intervenes. What
  // the issue's option-B interval form ("all group points between two D
  // batches", last D unbounded) would have added is absorption of EVERY
  // group after the last D — deciding frozen #9362 (the assertion must not
  // move before the birth-without-D verdict) and breaking the merged
  // control test in tests/gate-egress-db-assert-9327.test.ts.
  // #9414 / rebase retirement: a D batch — often a later "rebase" batch —
  // retires a fold block's covered rids. The proximity claim below assigns each
  // D to the FIRST coverage group at/after its op, so a rebase D that retires an
  // EARLIER coverage group's rids is not credited there. That leaves the earlier
  // group "no D batch" even though its messages ARE retired — a false positive
  // (compress-health gate: coverage group 467 = fold b19 covering rids 412/413,
  // retired by the rebase D at op 471, which proximity-claim assigns to group
  // 472 instead). Credit such a group when its OWN fold-birth covered rids were
  // all retired by some D at/after the group's op. Additive — claims MORE groups,
  // never fewer — so the #9414 canary holds: a fold whose rids are never retired
  // (or retired only BEFORE the group) still fails. Fold-birth (block I) rids
  // only: a U row carries the block's CUMULATIVE coverage (most already retired
  // by earlier Ds), so it must not feed this check.
  const retireOpByRid = new Map();
  for (const [opSeq, removed] of removedByOp) {
    for (const rid of removed.rids) retireOpByRid.set(rid, opSeq);
  }
  // effectiveMessageIds carry the canonical server-issued message id: "r<rid>"
  // for server-issued rows (their msgid column is empty — #9013 identity=rid),
  // optionally with a "#p<partNum>" suffix for a split element (egress-block.ts
  // mints "r<rid>#p<N>"; a D retires the whole element regardless, #8152), or a
  // legacy msgid. targetRids only resolves the msgid form, so parse "r<rid>"
  // (and "r<rid>#p<N>") directly, guarded on the rid existing in the flow.
  const flowRids = new Set();
  for (const r of flowRows) if (r.row_type === "I") flowRids.add(r.rid);
  // Resolve effectiveMessageIds to flow rids. r-form ids ("r<rid>", optionally
  // with a "#p<N>" split-element suffix) must point at a rid present in the
  // flow; a group carrying an r-form id that does NOT resolve (truncated or
  // cross-session flow) is unverifiable — we cannot prove every covered rid was
  // retired — so we fail closed: record it and withhold rebase credit below.
  // That keeps the every() subset check below from silently dropping an
  // unresolvable id (which would let a never-retired fold slip the canary).
  // Legacy msgid-form ids keep the old targetRids lookup unchanged.
  const foldBirthRidsByOp = new Map();
  const foldBirthUnresolved = new Set();
  for (const [flowOp, rows] of blockEventsByFlow) {
    const s = new Set();
    let unresolved = false;
    for (const r of rows) {
      if (r.row_type !== "I") continue;
      let p;
      try { p = JSON.parse(r.payload); } catch { continue; }
      for (const id of (Array.isArray(p.effectiveMessageIds) ? p.effectiveMessageIds : [])) {
        const str = String(id);
        if (/^r\d/.test(str)) {
          const m = /^r(\d+)(?:#p\d+)?$/.exec(str);
          const rid = m ? Number(m[1]) : NaN;
          if (m && flowRids.has(rid)) s.add(rid);
          else unresolved = true;
        } else {
          for (const rid of targetRids([str])) s.add(rid);
        }
      }
    }
    if (s.size > 0) foldBirthRidsByOp.set(flowOp, s);
    if (unresolved) foldBirthUnresolved.add(flowOp);
  }
  const coverageGroupSeqs = [...coverageGroups].sort((a, b) => a - b);
  for (const seq of coverageGroups) {
    const proximityClaimed = dRows.some((r) => {
      const groupSeq = coverageGroupSeqs.find((s) => s >= r.op_seq);
      return groupSeq === seq;
    });
    if (proximityClaimed) continue;
    // Rebase retirement: this group's fold block was born with a set of rids and
    // EVERY one of them was retired by some D at op >= seq. This is an existence
    // check, not a causality check — a fold retired by an unrelated later D is
    // still credited here. That is deliberate: proximity-causality is exactly
    // what produced the false positive, and the D-loop above still independently
    // constrains every D batch (a deleted rid must be in-target or a designed
    // exemption). The property this guards — "folded messages do not stay live" —
    // holds regardless of WHICH D retired them. A fold whose rids are NEVER
    // retired (or only retired before the group existed) still fails: the #9414
    // canary is intact.
    const birthRids = foldBirthRidsByOp.get(seq);
    const rebaseRetired = !foldBirthUnresolved.has(seq) && !!birthRids && birthRids.size > 0 && [...birthRids].every((rid) => {
      const op = retireOpByRid.get(rid);
      return op !== undefined && op >= seq;
    });
    if (rebaseRetired) continue;
    bad++;
    if (badIds.length < DETAIL_CAP) badIds.push(`block group flow_op_seq ${seq}: no D batch`);
  }
  return {
    pass: bad === 0 && dRows.length > 0,
    bad,
    badIds,
    note:
    bad === 0
      ? `D batches=${dRows.length} coverage groups=${coverageGroups.size} covered=${covered} flanked=${flanked} carrier=${carrierReplacements} compress=${compressExchanges} part-trim=${partTrims} residue=${residueRetirements}`
      : fmtList(badIds, bad, " ; "),
  };
}
