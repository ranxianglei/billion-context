#!/usr/bin/env node
// selftest-rid-reconcile.mjs — OFFLINE self-check for the post-#8804
// host/egress ledger reconciliation in review-db-assert.mjs (R1/R5/R6) and the
// unified per-turn window check semantics in plugin-lanes.mjs. No model, no
// network, no npm install, no build: synthetic SQLite fixtures (node:sqlite)
// are pushed through the real review-db-assert.mjs exactly like a lane
// checkpoint.
//
// Why: #8804 made the server rid the row identity — every egress_flow row is
// idless (msgid '' — buildEgressViewRows demotes h_/r<rid> roots to the empty
// sentinel), so the pre-#8804 host-msgid prefix reconciliation (#8778's
// post-#8751 shape) and its capture-tail / tethered-R6 machinery are obsolete:
// the flow msgid set is empty by construction and those lookups can never
// match. The post-#8804 checks (review-db-assert.mjs) and the teeth these legs
// pin:
//   • R1: identity discipline — a real host msgid on any non-sentinel,
//     non-carrier flow row is a leak (FAIL); a fully idless flow reconciles
//     VACUOUSLY with a loud note (the honest post-#8804 shape), identity being
//     validated by R4 (rid density) + R5 (tag==rid) + R2 (state replay) +
//     R7 (no-U).
//   • R5: every STAMPED row (core bytes contentType text/tool-result/
//     reasoning, rid>=1, non-sentinel, non-carrier) carries a LEADING acp tag
//     whose ref === m+pad5(rid); a ref belonging to another rid is a mismatch;
//     an empty stamped set (checked=0) FAILS — the vacuity tooth.
//   • R6: the last recorded ASSISTANT row (role from its core bytes) carries a
//     server-issued rid; a NULL rid or no assistant row at all FAILS.
//
// Legs:
//   A  healthy idless ledger (with one fold)          → R1/R2/R4/R5/R6/R7 PASS,
//                                                       exit 0
//   B  a flow row carries a real host msgid (leak)    → R1 FAIL (leak tooth)
//   C  stamped row without a leading tag              → R5 FAIL (missingTag)
//   D  stamped row tagged with ANOTHER rid's ref      → R5 FAIL (wrongTag)
//   E  foreign tag NOT leading (mid-text)             → R5 FAIL (the ^-anchor
//                                                       tooth, #8856 F3 — an
//                                                       unanchored match would
//                                                       false-pass this row)
//   F  no stamped-type row at all (tool-call only)    → R5 FAIL (checked=0
//                                                       vacuity tooth)
//   G  R6 teeth: last assistant row rid NULL / no
//      assistant row in the flow at all               → R6 FAIL
//   H  proxy smoke (idless rows, --proxy)             → proxy R1/R6/R8 PASS
//   I  identity smoke (lifted wire ids, --identity)   → identity R1/R1b PASS +
//      R1b subset teeth
//
// The pre-#8804 legs (msgid prefix divergence, capture-tail coverage counts,
// role-checked tails, tethered R6 — #8778's shape) are retired WITH the checks
// they locked: those code paths no longer exist in native mode. The per-turn
// window check (plugin-lanes.mjs runReviewLane) lives inside the live lane
// loop and is NOT unit-testable here; it is covered end-to-end by the
// opencode2review / opencode2proxyreview gate lanes.
//
// Usage: node scripts/gate/ledger/selftest-rid-reconcile.mjs
// Exit 0 = all green.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ASSERT_MJS = path.resolve(HERE, "..", "review-db-assert.mjs");

let failures = 0;
const ok = (cond, name, extra) => {
  if (cond) console.log(`  ✅ ${name}`);
  else { failures++; console.error(`  ❌ ${name}${extra ? ` — ${extra}` : ""}`); }
};

const pad5 = (n) => "m" + String(n).padStart(5, "0");
const SESS = "ses_fixture0123456789";

// --------------------------------------------------------------------------
// Fixture builder. ops: {t:"I", rid, msgid, role, after, bytes?} for I rows
// (msgid "" = idless, the post-#8804 shape) and {t:"D", start, end} for fold
// rows. op_seq is assigned sequentially; egress_state is materialized by a
// faithful applyOpsToState replay (mirrors review-db-assert R2).
// --------------------------------------------------------------------------
function buildFixture(dir, { messages, ops, debug = false }) {
  const ocPath = path.join(dir, "opencode.db");
  const biliPath = path.join(dir, "index.db");
  const oc = new DatabaseSync(ocPath);
  const bili = new DatabaseSync(biliPath);
  oc.exec("CREATE TABLE session_message (id TEXT, session_id TEXT, type TEXT, seq INTEGER)");
  bili.exec("CREATE TABLE egress_flow (session_id TEXT, op_seq INTEGER, row_type TEXT, rid INTEGER, msgid TEXT, part_num INTEGER, type TEXT, payload TEXT, bytes TEXT)");
  bili.exec("CREATE TABLE egress_state (session_id TEXT, rid INTEGER, msgid TEXT, part_num INTEGER, pos INTEGER, op_seq INTEGER, role TEXT, type TEXT)");
  bili.exec("CREATE TABLE egress_block_flow (session_id TEXT, op_seq INTEGER, flow_op_seq INTEGER, row_type TEXT, block_id TEXT, payload TEXT)");
  bili.exec("CREATE TABLE egress_block_state (session_id TEXT, block_id TEXT, pos INTEGER, op_seq INTEGER, flow_op_seq INTEGER)");
  if (debug) bili.exec("CREATE TABLE egress_debug (session_id TEXT, url TEXT, status INTEGER, inc_headers TEXT)");

  for (const m of messages) oc.prepare("INSERT INTO session_message VALUES (?,?,?,?)").run(m.id, SESS, m.type, m.seq);

  let opSeq = 0;
  const flow = [];
  for (const op of ops) {
    opSeq++;
    if (op.t === "I") {
      const msgid = op.msgid ?? "";
      const bytes = op.bytes ?? JSON.stringify({ id: op.id ?? (msgid || `h_fixture${op.rid}`), role: op.role, contentType: "text", text: op.text ?? "" });
      flow.push({ op_seq: opSeq, row_type: "I", rid: op.rid, msgid, part_num: op.part ?? null, type: op.type ?? "text", payload: JSON.stringify({ after: op.after ?? null }), bytes });
    } else {
      flow.push({ op_seq: opSeq, row_type: "D", rid: null, msgid: null, part_num: null, type: "text", payload: JSON.stringify({ start: op.start, end: op.end }), bytes: null });
    }
  }
  for (const r of flow) bili.prepare("INSERT INTO egress_flow VALUES (?,?,?,?,?,?,?,?,?)").run(SESS, r.op_seq, r.row_type, r.rid, r.msgid, r.part_num, r.type, r.payload, r.bytes);

  // Faithful replay → egress_state (same algorithm as review-db-assert R2).
  const live = [];
  for (const r of flow) {
    const p = JSON.parse(r.payload);
    if (r.row_type === "I") {
      const entry = { rid: r.rid, msgid: r.msgid, part_num: r.part_num, op_seq: Number(r.op_seq) };
      if (p.after === null || p.after === undefined) live.unshift(entry);
      else {
        const at = live.findIndex((x) => x.rid === p.after);
        if (at < 0) throw new Error(`fixture: anchor rid ${p.after} not live at op ${r.op_seq}`);
        live.splice(at + 1, 0, entry);
      }
    } else if (r.row_type === "D") {
      const si = live.findIndex((x) => x.rid === p.start);
      const ei = live.findIndex((x) => x.rid === p.end);
      if (si < 0 || ei < 0) throw new Error(`fixture: D endpoint not live at op ${r.op_seq}`);
      live.splice(si, ei - si + 1);
    }
  }
  live.forEach((v, pos) => bili.prepare("INSERT INTO egress_state VALUES (?,?,?,?,?,?,?,?)").run(SESS, v.rid, v.msgid, v.part_num, pos, v.op_seq, null, "text"));
  if (debug) bili.prepare("INSERT INTO egress_debug VALUES (?,?,?,?)").run(SESS, "http://127.0.0.1:9/v1/responses", 200, "{}");

  oc.close();
  bili.close();
  return { ocPath, biliPath };
}

// --------------------------------------------------------------------------
// Row builders. A healthy post-#8804 row is idless (msgid "") and carries the
// kernel's LEADING acp tag == m+pad5(rid) in its core text (R5 native). The
// `over` knobs let one leg break exactly one invariant at a time:
//   msgid      — a leaked host msgid (default "" = idless)
//   tag        — the ref inside the leading tag; null = no tag at all
//   text       — replaces the whole core text (e.g. a NON-leading foreign tag)
//   contentType — defaults to "text" (stamped set = text/tool-result/reasoning)
// --------------------------------------------------------------------------
function rowOp({ rid, role, after, msgid = "", contentType = "text", tag, text }) {
  const body = text ?? (tag == null
    ? `payload ${rid}`
    : `<acp tokens="9" type="${contentType}">${tag}</acp> payload ${rid}`);
  return {
    t: "I", rid, msgid, role, after,
    bytes: JSON.stringify({ id: `h_fixture${rid}`, role, contentType, text: body }),
  };
}
// The healthy stamped row: idless, leading tag == m+pad5(rid).
const tagged = (rid, role, after) => rowOp({ rid, role, after, tag: pad5(rid) });
const sysOp = () => ({ t: "I", rid: 0, msgid: "egress-system", role: "system", after: null, bytes: JSON.stringify({ id: "egress-system", role: "system", text: "" }) });

function runAssert({ ocPath, biliPath, proxy = false, identity = false, rolloutPath = null }) {
  const jsonPath = path.join(path.dirname(ocPath), "verdict.json");
  const args = [ASSERT_MJS, "--oc-db", ocPath, "--bili-db", biliPath, "--session", SESS, "--json", jsonPath];
  if (proxy) args.push("--proxy");
  // --identity is mutually exclusive with --proxy (review-db-assert rejects the
  // combination); --rollout only applies with --identity (R1b reconciliation).
  if (identity) { args.push("--identity"); if (rolloutPath) args.push("--rollout", rolloutPath); }
  const r = spawnSync("node", args, { encoding: "utf8", timeout: 30_000 });
  let results = [];
  try { results = JSON.parse(fs.readFileSync(jsonPath, "utf8")).results; } catch {}
  return {
    status: r.status,
    stdout: r.stdout || "",
    stderr: r.stderr || "",
    by: (prefix) => results.find((x) => x.name.startsWith(prefix)),
  };
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "selftest-rid-reconcile-"));
try {
  // ---- leg A: healthy idless ledger (post-#8804 shape) ----------------------
  console.log("leg A: healthy idless ledger (one fold) — R1/R2/R4/R5/R6/R7 must PASS:");
  {
    const dir = path.join(tmp, "a"); fs.mkdirSync(dir);
    const { ocPath, biliPath } = buildFixture(dir, {
      messages: [
        { id: "msg_u1", type: "user", seq: 1 }, { id: "msg_a1", type: "assistant", seq: 2 },
        { id: "msg_u2", type: "user", seq: 3 }, { id: "msg_a2", type: "assistant", seq: 4 },
      ],
      ops: [
        sysOp(),
        tagged(1, "user", 0),
        tagged(2, "assistant", 1),
        { t: "D", start: 2, end: 2 },           // a fold: rid 2 leaves the state (flow keeps it)
        tagged(3, "user", 1),
        tagged(4, "assistant", 3),
      ],
    });
    const r = runAssert({ ocPath, biliPath });
    const r1 = r.by("R1 host/egress"), r5 = r.by("R5 every stamped"), r6 = r.by("R6 last assistant");
    ok(Boolean(r1 && r5 && r6), "R1/R5/R6 checks present", `stdout=${r.stdout.slice(0, 200)}`);
    ok(r1?.ok === true && /VACUOUS/.test(r1?.note ?? "") && /leakedHostMsgids=0/.test(r1?.note ?? "") && /''-rows=4/.test(r1?.note ?? ""), "R1 PASS (idless flow, vacuous with loud note)", r1?.note);
    ok(r5?.ok === true && /checked=4/.test(r5?.note ?? "") && /missingTag=0/.test(r5?.note ?? "") && /wrongTag=0/.test(r5?.note ?? ""), "R5 PASS (all stamped rows tagged == m+rid)", r5?.note);
    ok(r6?.ok === true && /reply at rid=4/.test(r6?.note ?? ""), "R6 PASS (last assistant row carries a rid)", r6?.note);
    ok(r.by("R2 egress_state")?.ok === true, "R2 PASS (fold replay well-formed)", r.by("R2 egress_state")?.note);
    ok(r.by("R4 autoincrement")?.ok === true, "R4 PASS (dense ids)", r.by("R4 autoincrement")?.note);
    ok(r.by("R7 no non-system")?.ok === true, "R7 PASS (no U rows)", r.by("R7 no non-system")?.note);
    ok(r.status === 0, "exit 0 (all pass)", `status=${r.status}`);
  }

  // ---- leg B: a flow row carries a real host msgid (R1 leak tooth) ----------
  console.log("leg B: a flow row carries a real host msgid — R1 must FAIL (leak tooth):");
  {
    const dir = path.join(tmp, "b"); fs.mkdirSync(dir);
    const { ocPath, biliPath } = buildFixture(dir, {
      messages: [
        { id: "msg_u1", type: "user", seq: 1 }, { id: "msg_a1", type: "assistant", seq: 2 },
        { id: "msg_u2", type: "user", seq: 3 }, { id: "msg_a2", type: "assistant", seq: 4 },
      ],
      ops: [
        sysOp(),
        tagged(1, "user", 0),
        rowOp({ rid: 2, role: "assistant", after: 1, msgid: "msg_a1", tag: pad5(2) }), // LEAK: post-#8804 rows are idless
        tagged(3, "user", 2),
        tagged(4, "assistant", 3),
      ],
    });
    const r = runAssert({ ocPath, biliPath });
    const r1 = r.by("R1 host/egress"), r5 = r.by("R5 every stamped"), r6 = r.by("R6 last assistant");
    ok(r1?.ok === false && /leakedHostMsgids=1/.test(r1?.note ?? ""), "R1 FAIL (host msgid leaked into the plane)", r1?.note);
    ok(r5?.ok === true && /checked=4/.test(r5?.note ?? ""), "R5 PASS (the leaked row is still stamped — teeth isolated)", r5?.note);
    ok(r6?.ok === true, "R6 PASS (rid shape intact)", r6?.note);
    ok(r.status === 1, "exit 1", `status=${r.status}`);
  }

  // ---- leg C: stamped row WITHOUT a leading tag (R5 missingTag tooth) -------
  console.log("leg C: a stamped row has no tag — R5 must FAIL (missingTag):");
  {
    const dir = path.join(tmp, "c"); fs.mkdirSync(dir);
    const { ocPath, biliPath } = buildFixture(dir, {
      messages: [
        { id: "msg_u1", type: "user", seq: 1 }, { id: "msg_a1", type: "assistant", seq: 2 },
      ],
      ops: [
        sysOp(),
        tagged(1, "user", 0),
        rowOp({ rid: 2, role: "assistant", after: 1, tag: null }), // untagged reply
      ],
    });
    const r = runAssert({ ocPath, biliPath });
    const r5 = r.by("R5 every stamped"), r1 = r.by("R1 host/egress");
    ok(r5?.ok === false && /missingTag=1/.test(r5?.note ?? "") && /checked=2/.test(r5?.note ?? ""), "R5 FAIL (missingTag=1 of checked=2)", r5?.note);
    ok(r1?.ok === true, "R1 PASS (identity discipline intact — teeth isolated)", r1?.note);
    ok(r.status === 1, "exit 1", `status=${r.status}`);
  }

  // ---- leg D: stamped row tagged with ANOTHER rid's ref (R5 wrongTag tooth) --
  console.log("leg D: a stamped row carries another rid's ref — R5 must FAIL (wrongTag):");
  {
    const dir = path.join(tmp, "d"); fs.mkdirSync(dir);
    const { ocPath, biliPath } = buildFixture(dir, {
      messages: [
        { id: "msg_u1", type: "user", seq: 1 }, { id: "msg_a1", type: "assistant", seq: 2 },
      ],
      ops: [
        sysOp(),
        tagged(1, "user", 0),
        rowOp({ rid: 2, role: "assistant", after: 1, tag: pad5(9) }), // tag m00009 on rid 2
      ],
    });
    const r = runAssert({ ocPath, biliPath });
    const r5 = r.by("R5 every stamped");
    ok(r5?.ok === false && /wrongTag=1/.test(r5?.note ?? "") && /rid=2 tag=m00009/.test(r5?.note ?? ""), "R5 FAIL (wrongTag: rid=2 tagged m00009)", r5?.note);
    ok(r.status === 1, "exit 1", `status=${r.status}`);
  }

  // ---- leg E: foreign tag NOT leading (the ^-anchor tooth, #8856 F3) ---------
  console.log("leg E: tag present but NOT leading — R5 must FAIL (^-anchor tooth):");
  {
    const dir = path.join(tmp, "d2"); fs.mkdirSync(dir);
    const { ocPath, biliPath } = buildFixture(dir, {
      messages: [
        { id: "msg_u1", type: "user", seq: 1 }, { id: "msg_a1", type: "assistant", seq: 2 },
      ],
      ops: [
        sysOp(),
        tagged(1, "user", 0),
        // A foreign tag sitting mid-text: an UNANCHORED tagRe would match it
        // and false-pass this row (that was the pre-#8856-F3 weakness); the
        // check anchors at ^ — same invariant the runtime assertion enforces.
        rowOp({ rid: 2, role: "assistant", after: 1, text: `prefix noise <acp tokens="9" type="text">${pad5(2)}</acp> tail` }),
      ],
    });
    const r = runAssert({ ocPath, biliPath });
    const r5 = r.by("R5 every stamped");
    ok(r5?.ok === false && /missingTag=1/.test(r5?.note ?? ""), "R5 FAIL (non-leading tag does not count)", r5?.note);
    ok(r.status === 1, "exit 1", `status=${r.status}`);
  }

  // ---- leg F: no stamped-type row at all (R5 checked=0 vacuity tooth) --------
  console.log("leg F: only a tool-call row (untagged by design) — R5 must FAIL (checked=0):");
  {
    const dir = path.join(tmp, "f"); fs.mkdirSync(dir);
    const { ocPath, biliPath } = buildFixture(dir, {
      messages: [
        { id: "msg_u1", type: "user", seq: 1 }, { id: "msg_a1", type: "assistant", seq: 2 },
      ],
      ops: [
        sysOp(),
        rowOp({ rid: 1, role: "assistant", after: 0, contentType: "tool-call", tag: null, text: "{\"name\":\"bash\"}" }),
      ],
    });
    const r = runAssert({ ocPath, biliPath });
    const r5 = r.by("R5 every stamped"), r6 = r.by("R6 last assistant");
    ok(r5?.ok === false && /checked=0/.test(r5?.note ?? ""), "R5 FAIL (checked=0 — an empty stamped set is not a green)", r5?.note);
    ok(r6?.ok === true, "R6 PASS (the tool-call row still carries a rid)", r6?.note);
    ok(r.status === 1, "exit 1", `status=${r.status}`);
  }

  // ---- leg G: R6 teeth (NULL rid / no assistant row) -------------------------
  console.log("leg G: R6 teeth — NULL rid / missing assistant row must FAIL:");
  {
    // G1: the last assistant row's rid is NULL (a recorder that dropped the
    // server rid — the one identity post-#8804 has).
    const dir = path.join(tmp, "g1"); fs.mkdirSync(dir);
    const fx1 = buildFixture(dir, {
      messages: [
        { id: "msg_u1", type: "user", seq: 1 }, { id: "msg_a1", type: "assistant", seq: 2 },
      ],
      ops: [
        sysOp(),
        tagged(1, "user", 0),
        rowOp({ rid: null, role: "assistant", after: 1, tag: null }),
      ],
    });
    const r1 = runAssert({ ocPath: fx1.ocPath, biliPath: fx1.biliPath });
    const r6a = r1.by("R6 last assistant");
    ok(r6a?.ok === false && /rid is NULL/.test(r6a?.note ?? ""), "R6 FAIL (last assistant row rid is NULL)", r6a?.note);
    ok(r1.status === 1, "G1 exit 1", `status=${r1.status}`);

    // G2: the host ledger has an assistant message but the flow recorded NO
    // assistant row at all — replies are not being recorded.
    const dir2 = path.join(tmp, "g2"); fs.mkdirSync(dir2);
    const fx2 = buildFixture(dir2, {
      messages: [
        { id: "msg_u1", type: "user", seq: 1 }, { id: "msg_a1", type: "assistant", seq: 2 },
      ],
      ops: [
        sysOp(),
        tagged(1, "user", 0),
      ],
    });
    const r2 = runAssert({ ocPath: fx2.ocPath, biliPath: fx2.biliPath });
    const r6b = r2.by("R6 last assistant");
    ok(r6b?.ok === false && /NO assistant row/.test(r6b?.note ?? ""), "R6 FAIL (no assistant row in the flow)", r6b?.note);
    ok(r2.status === 1, "G2 exit 1", `status=${r2.status}`);
  }

  // ---- leg H: proxy smoke (--proxy path untouched by the fix) ----------------
  console.log("leg H: proxy mode smoke — proxy R1/R6/R8 must PASS:");
  {
    const dir = path.join(tmp, "h"); fs.mkdirSync(dir);
    const { ocPath, biliPath } = buildFixture(dir, {
      messages: [
        { id: "msg_u1", type: "user", seq: 1 }, { id: "msg_a1", type: "assistant", seq: 2 },
      ],
      ops: [
        sysOp(),
        { t: "I", rid: 1, msgid: "", role: "user", after: 0, bytes: JSON.stringify({ id: "h_proxy_u1", role: "user", contentType: "text", text: "review this" }) },
        { t: "I", rid: 2, msgid: "", role: "assistant", after: 1, bytes: JSON.stringify({ id: "h_proxy_a1", role: "assistant", contentType: "text", text: "here is the review" }) },
      ],
      debug: true,
    });
    const r = runAssert({ ocPath, biliPath, proxy: true });
    const r1 = r.by("R1 proxy identity discipline"), r6 = r.by("R6 last assistant"), r8 = r.by("R8 egress_debug");
    ok(r1?.ok === true && /leaked=0/.test(r1?.note ?? ""), "proxy R1 PASS (no host msgid leak)", r1?.note);
    ok(r6?.ok === true, "proxy R6 PASS (last assistant row carries a rid)", r6?.note);
    ok(r8?.ok === true, "proxy R8 PASS (egress_debug evidence, no plugin headers)", r8?.note);
    ok(r.status === 0, "exit 0 (all pass)", `status=${r.status} stderr=${r.stderr.slice(0, 200)}`);
  }

  // ---- leg I: identity mode smoke (--identity / codexreview path) -------------
  // Covers the identity R1 + R1b branches that legs A–G never exercise (they
  // are native or --proxy). Shape mirrors leg H (which passes every shared
  // check R2–R8) but the request row carries a lifted wire id (msgid msg_…)
  // instead of being idless, plus an idless reply row (recorded idless by
  // design, #8514). R1b reconciles the wire ids against a codex rollout JSONL.
  console.log("leg I: identity mode smoke — identity R1 + R1b must PASS (wire ids ride + reconcile):");
  {
    const dir = path.join(tmp, "i"); fs.mkdirSync(dir);
    const { ocPath, biliPath } = buildFixture(dir, {
      messages: [
        { id: "msg_u1", type: "user", seq: 1 }, { id: "msg_a1", type: "assistant", seq: 2 },
      ],
      ops: [
        sysOp(),
        { t: "I", rid: 1, msgid: "msg_codex_u1", role: "user", after: 0, bytes: JSON.stringify({ id: "msg_codex_u1", role: "user", contentType: "text", text: "review this" }) },
        { t: "I", rid: 2, msgid: "", role: "assistant", after: 1, bytes: JSON.stringify({ id: "h_reply_a1", role: "assistant", contentType: "text", text: "here is the review" }) },
      ],
      debug: true,
    });
    // rollout fixture: session_meta carries the THREAD UUID (skipped by R1b) +
    // the wire item id the lift carried.
    const rolloutOk = path.join(dir, "rollout-ok.jsonl");
    fs.writeFileSync(rolloutOk, [
      JSON.stringify({ type: "session_meta", payload: { id: "thread-uuid-0001" } }),
      JSON.stringify({ type: "response_item", payload: { id: "msg_codex_u1", type: "message" } }),
    ].join("\n") + "\n");
    const r = runAssert({ ocPath, biliPath, identity: true, rolloutPath: rolloutOk });
    const r1 = r.by("R1 wire-native identity"), r1b = r.by("R1b rollout reconciliation");
    ok(r1?.ok === true && /wire=1/.test(r1?.note ?? "") && /degraded\(h_\)=0/.test(r1?.note ?? ""), "identity R1 PASS (lifted wire id rides, no h_)", r1?.note);
    ok(r1b?.ok === true, "identity R1b PASS (wire ids ⊆ rollout item ids)", r1b?.note);
    ok(r.status === 0, "exit 0 (all pass)", `status=${r.status} stderr=${r.stderr.slice(0, 200)}`);
    // teeth: a wire id absent from the rollout must fail R1b (subset direction).
    const rolloutMissing = path.join(dir, "rollout-missing.jsonl");
    fs.writeFileSync(rolloutMissing, JSON.stringify({ type: "response_item", payload: { id: "msg_some_other", type: "message" } }) + "\n");
    const r2 = runAssert({ ocPath, biliPath, identity: true, rolloutPath: rolloutMissing });
    const r1b2 = r2.by("R1b rollout reconciliation");
    ok(r1b2?.ok === false && /missing=1/.test(r1b2?.note ?? ""), "identity R1b FAIL (wire id missing from rollout)", r1b2?.note);
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(failures ? `\nselftest-rid-reconcile: ${failures} FAILURE(S)` : "\nselftest-rid-reconcile: all green");
process.exitCode = failures ? 1 : 0;