#!/usr/bin/env node
// selftest-rid-reconcile.mjs — #8778: OFFLINE self-check for the post-#8751
// host/egress ledger reconciliation in review-db-assert.mjs (R1/R6) and the
// unified per-turn window check semantics in plugin-lanes.mjs. No model, no
// network, no npm install, no build: synthetic SQLite fixtures (node:sqlite)
// are pushed through the real review-db-assert.mjs exactly like a lane
// checkpoint.
//
// Why: since #8751 every mode records the server reply into egress_flow at
// GENERATION time with msgid="" (the client has not minted an id yet); the
// reply's host msgid only appears in the NEXT request's echo rows. The
// pre-#8751 checks looked the reply up BY HOST MSGID 1.5s after the response
// — a lookup that can never see the current turn's reply — so every native
// review lane failed R1/per-turn/R6 on a healthy run (issue #8778). The fix
// keeps the teeth of both directions:
//   • R1: the flow msgid set must be an exact PREFIX of the host ledger
//     (converged messages echoed in order, nothing extra) and the pending
//     tail must be assistant messages covered by idless capture rows after
//     every real row.
//   • R6: the last host reply is converged (echo row with a rid) OR pending
//     behind an idless capture tail (the normal final-turn shape — no next
//     request ever comes). A reply with neither is the honest failure.
//
// Legs:
//   A  fully converged ledger (pre-#8751 shape)      → R1/R6 PASS, exit 0
//   B  pending tail = generation-time captures      → R1/R6 PASS, exit 0
//      (with a real capture→D→echo fold cycle, measured shape)
//   C  pending tail WITHOUT capture coverage        → R1/R6 FAIL (teeth)
//   D  missing middle message (prefix diverges)     → R1 FAIL, R6 PASS (teeth)
//   E  pending tail contains a USER message         → R1 FAIL (teeth)
//   F  capture tail covers FEWER pending messages   → R1/R6 FAIL (count
//      than exist (1 capture, 2 pending)              teeth — review round 1, A#2)
//   G  tail is ONLY a tool-result row (silent       → R1/R6 FAIL (role teeth —
//      capture failure for the pending reply)         review round 1, B F2;
//                                                    pre-fix code false-passed)
//   H  flow has an EXTRA row not in the host ledger → R1 FAIL (prefix diverges,
//      review round 1, B F4d — the "nothing extra" direction)
//   I  proxy smoke (idless rows, --proxy)           → proxy R1/R6/R8 PASS
//   J  identity smoke (lifted wire ids, --identity) → identity R1/R1b PASS +
//      R1b subset teeth (review round 1, A F4 — identity mode had zero
//      committed coverage before this leg)
//
// Review round 1 (A#1–A#5 / B F1–F3) tightened the checks these legs pin:
// ordering-repair carriers (acp_summary_ AND acp_turn_sep_) are excluded
// from the flow side; capture-tail coverage is counted by assistant-role
// rows (a tool-result row cannot masquerade as a reply capture); R6 is
// tethered to R1's prefix+pending set; the per-turn window (plugin-lanes,
// end-to-end only) requires an idless assistant capture so a stale echo
// row cannot masquerade as this turn's reply.
//
// The per-turn window check (plugin-lanes.mjs runReviewLane) lives inside the
// live lane loop and is NOT unit-testable here; it is covered end-to-end by
// the opencode2review / opencode2proxyreview gate lanes.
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
// Fixture builder. ops: {t:"I", rid, msgid, role, text, after, id?, bytes?}
// for I rows (msgid "" = idless capture row) and {t:"D", start, end} for
// fold rows. op_seq is assigned sequentially; egress_state is materialized
// by a faithful applyOpsToState replay (mirrors review-db-assert R2).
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

// A converged ("echo") row carries the kernel's acp citation tag == m+pad5(rid)
// in its bytes text (R5 native); idless capture rows do NOT carry tags.
const echoOp = (rid, msgid, role, after) => ({
  t: "I", rid, msgid, role, after,
  bytes: JSON.stringify({ id: msgid, role, contentType: "text", text: `payload <acp tokens="9" type="text">${pad5(rid)}</acp>` }),
});
const captureOp = (rid, role, after) => ({
  t: "I", rid, msgid: "", role, after,
  bytes: JSON.stringify({ id: `h_fixture${rid}`, role, contentType: "text", text: "generated reply part" }),
});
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
  // ---- leg A: fully converged ledger (pre-#8751 shape) ----------------------
  console.log("leg A: fully converged — R1/R6 must PASS (converged path untouched):");
  {
    const dir = path.join(tmp, "a"); fs.mkdirSync(dir);
    const { ocPath, biliPath } = buildFixture(dir, {
      messages: [
        { id: "msg_u1", type: "user", seq: 1 }, { id: "msg_a1", type: "assistant", seq: 2 },
        { id: "msg_u2", type: "user", seq: 3 }, { id: "msg_a2", type: "assistant", seq: 4 },
      ],
      ops: [
        sysOp(),
        echoOp(1, "msg_u1", "user", 0),
        echoOp(2, "msg_a1", "assistant", 1),
        echoOp(3, "msg_u2", "user", 2),
        echoOp(4, "msg_a2", "assistant", 3),
      ],
    });
    const r = runAssert({ ocPath, biliPath });
    const r1 = r.by("R1 opencode.db"), r6 = r.by("R6 last opencode");
    ok(Boolean(r1 && r6), "R1/R6 checks present", `stdout=${r.stdout.slice(0, 200)}`);
    ok(r1?.ok === true, "R1 PASS (flowAll == ocIds, no pending)", r1?.note);
    ok(r6?.ok === true && /at rid=4/.test(r6.note ?? ""), "R6 PASS via echo row", r6?.note);
    ok(r.by("R2 egress_state")?.ok === true, "R2 PASS (fixture well-formed)", r.by("R2 egress_state")?.note);
    ok(r.by("R4 autoincrement")?.ok === true, "R4 PASS (dense ids)", r.by("R4 autoincrement")?.note);
    ok(r.by("R5 every real")?.ok === true, "R5 PASS (echo rows tagged)", r.by("R5 every real")?.note);
    ok(r.by("R7 no non-system")?.ok === true, "R7 PASS (no U rows)", r.by("R7 no non-system")?.note);
    ok(r.status === 0, "exit 0 (all pass)", `status=${r.status}`);
  }

  // ---- leg B: pending tail = generation-time captures (#8751 healthy shape) -
  console.log("leg B: pending capture tail (capture→D→echo folds + trailing capture) — R1/R6 must PASS:");
  {
    const dir = path.join(tmp, "b"); fs.mkdirSync(dir);
    const { ocPath, biliPath } = buildFixture(dir, {
      messages: [
        { id: "msg_u1", type: "user", seq: 1 }, { id: "msg_a1", type: "assistant", seq: 2 },
        { id: "msg_u2", type: "user", seq: 3 }, { id: "msg_a2", type: "assistant", seq: 4 },
        { id: "msg_a3", type: "assistant", seq: 5 },
      ],
      ops: [
        sysOp(),
        echoOp(1, "msg_u1", "user", 0),
        captureOp(2, "assistant", 1),          // a1 generated (idless)
        { t: "D", start: 2, end: 2 },           // next request folds it
        echoOp(3, "msg_a1", "assistant", 1),    // a1 echoed with host msgid
        echoOp(4, "msg_u2", "user", 3),
        captureOp(5, "assistant", 4),
        { t: "D", start: 5, end: 5 },
        echoOp(6, "msg_a2", "assistant", 4),
        captureOp(7, "assistant", 6),           // a3 generated — NO next request
      ],
    });
    const r = runAssert({ ocPath, biliPath });
    const r1 = r.by("R1 opencode.db"), r6 = r.by("R6 last opencode");
    ok(r1?.ok === true, "R1 PASS (prefix + pending=1 covered by capture tail)", r1?.note);
    ok(/pending=1/.test(r1?.note ?? "") && /capture-tail=1/.test(r1?.note ?? ""), "R1 note reports pending=1 capture-tail=1", r1?.note);
    ok(r6?.ok === true && /pending echo/.test(r6?.note ?? ""), "R6 PASS via capture tail (pending echo)", r6?.note);
    ok(r.by("R2 egress_state")?.ok === true, "R2 PASS (fold replay well-formed)", r.by("R2 egress_state")?.note);
    ok(r.by("R5 every real")?.ok === true, "R5 PASS (capture rows excluded, echoes tagged)", r.by("R5 every real")?.note);
    ok(r.status === 0, "exit 0 (all pass)", `status=${r.status}`);
  }

  // ---- leg C: pending tail WITHOUT capture coverage (regression teeth) ------
  console.log("leg C: pending tail with NO capture rows — R1/R6 must FAIL (teeth kept):");
  {
    const dir = path.join(tmp, "c"); fs.mkdirSync(dir);
    const { ocPath, biliPath } = buildFixture(dir, {
      messages: [
        { id: "msg_u1", type: "user", seq: 1 }, { id: "msg_a1", type: "assistant", seq: 2 },
        { id: "msg_u2", type: "user", seq: 3 }, { id: "msg_a2", type: "assistant", seq: 4 },
        { id: "msg_a3", type: "assistant", seq: 5 },
      ],
      ops: [
        sysOp(),
        echoOp(1, "msg_u1", "user", 0),
        captureOp(2, "assistant", 1),
        { t: "D", start: 2, end: 2 },
        echoOp(3, "msg_a1", "assistant", 1),
        echoOp(4, "msg_u2", "user", 3),
        captureOp(5, "assistant", 4),
        { t: "D", start: 5, end: 5 },
        echoOp(6, "msg_a2", "assistant", 4),
        // a3 (seq 5) exists in the host ledger but NOTHING recorded it —
        // the honest failure: no echo row, no capture tail.
      ],
    });
    const r = runAssert({ ocPath, biliPath });
    const r1 = r.by("R1 opencode.db"), r6 = r.by("R6 last opencode");
    ok(r1?.ok === false && /capture-tail=0/.test(r1?.note ?? ""), "R1 FAIL (pending uncovered: capture-tail=0)", r1?.note);
    ok(r6?.ok === false && /no idless capture tail/.test(r6?.note ?? ""), "R6 FAIL (reply neither echoed nor captured)", r6?.note);
    ok(r.status === 1, "exit 1", `status=${r.status}`);
  }

  // ---- leg D: missing middle message (regression teeth) ---------------------
  console.log("leg D: middle message missing from the flow — R1 must FAIL (prefix diverges):");
  {
    const dir = path.join(tmp, "d"); fs.mkdirSync(dir);
    const { ocPath, biliPath } = buildFixture(dir, {
      messages: [
        { id: "msg_u1", type: "user", seq: 1 }, { id: "msg_a1", type: "assistant", seq: 2 },
        { id: "msg_u2", type: "user", seq: 3 }, { id: "msg_a2", type: "assistant", seq: 4 },
      ],
      ops: [
        sysOp(),
        echoOp(1, "msg_u1", "user", 0),
        // msg_a1 NEVER recorded — the flow jumps straight to msg_a2.
        echoOp(2, "msg_a2", "assistant", 1),
      ],
    });
    const r = runAssert({ ocPath, biliPath });
    const r1 = r.by("R1 opencode.db"), r6 = r.by("R6 last opencode");
    ok(r1?.ok === false && /PREFIX DIVERGED/.test(r1?.note ?? ""), "R1 FAIL (prefix diverges at the missing message)", r1?.note);
    ok(r6?.ok === true, "R6 PASS (last reply msg_a2 IS converged)", r6?.note);
    ok(r.status === 1, "exit 1", `status=${r.status}`);
  }

  // ---- leg E: pending tail contains a USER message (regression teeth) -------
  console.log("leg E: pending tail contains a user message — R1 must FAIL even with a capture tail:");
  {
    const dir = path.join(tmp, "e"); fs.mkdirSync(dir);
    const { ocPath, biliPath } = buildFixture(dir, {
      messages: [
        { id: "msg_u1", type: "user", seq: 1 }, { id: "msg_a1", type: "assistant", seq: 2 },
        { id: "msg_u2", type: "user", seq: 3 },
      ],
      ops: [
        sysOp(),
        echoOp(1, "msg_u1", "user", 0),
        echoOp(2, "msg_a1", "assistant", 1),
        captureOp(3, "assistant", 2), // a capture tail exists...
        // ...but the uncovered pending message is msg_u2 — a USER message.
        // Generation-time captures cover assistant replies only; a pending
        // user row means the ledger lost a host message (the check must not
        // wave it through just because SOME capture tail exists).
      ],
    });
    const r = runAssert({ ocPath, biliPath });
    const r1 = r.by("R1 opencode.db"), r6 = r.by("R6 last opencode");
    ok(r1?.ok === false && /non-assistant=1/.test(r1?.note ?? ""), "R1 FAIL (pending non-assistant=1)", r1?.note);
    ok(r6?.ok === true, "R6 PASS (last assistant msg_a1 converged)", r6?.note);
    ok(r.status === 1, "exit 1", `status=${r.status}`);
  }

  // ---- leg F: capture tail covers FEWER pending messages than exist (A#2) ----
  console.log("leg F: 1 capture tail vs 2 pending — R1/R6 must FAIL (count teeth):");
  {
    const dir = path.join(tmp, "f"); fs.mkdirSync(dir);
    const { ocPath, biliPath } = buildFixture(dir, {
      messages: [
        { id: "msg_u1", type: "user", seq: 1 }, { id: "msg_a1", type: "assistant", seq: 2 },
        { id: "msg_u2", type: "user", seq: 3 }, { id: "msg_a2", type: "assistant", seq: 4 },
        { id: "msg_a3", type: "assistant", seq: 5 },
      ],
      ops: [
        sysOp(),
        echoOp(1, "msg_u1", "user", 0),
        captureOp(2, "assistant", 1),
        { t: "D", start: 2, end: 2 },
        echoOp(3, "msg_a1", "assistant", 1),
        echoOp(4, "msg_u2", "user", 3),
        captureOp(5, "assistant", 4),           // a2 captured...
        // ...but a3 (seq 5) has NO capture and NO echo — one tail row cannot
        // cover two pending messages.
      ],
    });
    const r = runAssert({ ocPath, biliPath });
    const r1 = r.by("R1 opencode.db"), r6 = r.by("R6 last opencode");
    ok(r1?.ok === false && /pending=2/.test(r1?.note ?? "") && /capture-tail=1\(1-asst\)/.test(r1?.note ?? "") && /covers 1 of 2 pending/.test(r1?.note ?? ""), "R1 FAIL (tail covers 1 of 2 pending)", r1?.note);
    ok(r6?.ok === false && /no idless capture tail coverage/.test(r6?.note ?? "") && /tail 1-asst vs pending=2/.test(r6?.note ?? ""), "R6 FAIL (last reply uncovered)", r6?.note);
    ok(r.status === 1, "exit 1", `status=${r.status}`);
  }

  // ---- leg G: tool-result row masquerading as the capture tail (B F2) --------
  console.log("leg G: tail is ONLY a tool-result row — R1/R6 must FAIL (role teeth):");
  {
    const dir = path.join(tmp, "g"); fs.mkdirSync(dir);
    const { ocPath, biliPath } = buildFixture(dir, {
      messages: [
        { id: "msg_u1", type: "user", seq: 1 }, { id: "msg_a1", type: "assistant", seq: 2 },
        { id: "msg_a2", type: "assistant", seq: 3 },
      ],
      ops: [
        sysOp(),
        echoOp(1, "msg_u1", "user", 0),
        captureOp(2, "assistant", 1),
        { t: "D", start: 2, end: 2 },
        echoOp(3, "msg_a1", "assistant", 1),
        // a2's generation-time capture FAILS SILENTLY (handoff-response.ts:158
        // try/catch swallows; the fallback recordEgressReply returns false for
        // host sessions) — the only tail row is the client's tool result,
        // which is idless too. Pre-fix ("any idless rid-bearing row") this
        // false-passed; the role-checked tail must reject it.
        { t: "I", rid: 4, msgid: "", role: "tool", after: 3, bytes: JSON.stringify({ id: "h_toolresult", role: "tool", contentType: "tool-result", text: "tool result payload" }) },
      ],
    });
    const r = runAssert({ ocPath, biliPath });
    const r1 = r.by("R1 opencode.db"), r6 = r.by("R6 last opencode");
    ok(r1?.ok === false && /capture-tail=1\(0-asst\)/.test(r1?.note ?? "") && /covers 0 of 1 pending/.test(r1?.note ?? ""), "R1 FAIL (tool row is not a reply capture)", r1?.note);
    ok(r6?.ok === false && /no idless capture tail coverage/.test(r6?.note ?? "") && /tail 0-asst vs pending=1/.test(r6?.note ?? ""), "R6 FAIL (reply never recorded)", r6?.note);
    ok(r.status === 1, "exit 1", `status=${r.status}`);
  }

  // ---- leg H: extra flow row not in the host ledger (B F4d) ------------------
  console.log("leg H: flow has an EXTRA row — R1 must FAIL (prefix diverges):");
  {
    const dir = path.join(tmp, "h"); fs.mkdirSync(dir);
    const { ocPath, biliPath } = buildFixture(dir, {
      messages: [
        { id: "msg_u1", type: "user", seq: 1 }, { id: "msg_a1", type: "assistant", seq: 2 },
      ],
      ops: [
        sysOp(),
        echoOp(1, "msg_u1", "user", 0),
        echoOp(2, "msg_a1", "assistant", 1),
        echoOp(3, "msg_ghost", "assistant", 2), // flow row the host never had
      ],
    });
    const r = runAssert({ ocPath, biliPath });
    const r1 = r.by("R1 opencode.db"), r6 = r.by("R6 last opencode");
    ok(r1?.ok === false && /PREFIX DIVERGED/.test(r1?.note ?? "") && /position 2/.test(r1?.note ?? ""), "R1 FAIL (extra flow row breaks the exact prefix)", r1?.note);
    ok(r6?.ok === true, "R6 PASS (last reply msg_a1 IS converged)", r6?.note);
    ok(r.status === 1, "exit 1", `status=${r.status}`);
  }

  // ---- leg I: proxy smoke (--proxy path untouched by the fix) ----------------
  console.log("leg I: proxy mode smoke — proxy R1/R6/R8 must PASS:");
  {
    const dir = path.join(tmp, "i"); fs.mkdirSync(dir);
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
    const r1 = r.by("R1 proxy identity discipline"), r6 = r.by("R6 last assistant reply"), r8 = r.by("R8 egress_debug");
    ok(r1?.ok === true && /leaked=0/.test(r1?.note ?? ""), "proxy R1 PASS (no host msgid leak)", r1?.note);
    ok(r6?.ok === true, "proxy R6 PASS (last assistant row carries a rid)", r6?.note);
    ok(r8?.ok === true, "proxy R8 PASS (egress_debug evidence, no plugin headers)", r8?.note);
    ok(r.status === 0, "exit 0 (all pass)", `status=${r.status} stderr=${r.stderr.slice(0, 200)}`);
  }

  // ---- leg J: identity mode smoke (--identity / codexreview path) -------------
  // Covers the identity R1 + R1b branches that legs A–I never exercise (they
  // are native or --proxy). Shape mirrors leg I (which passes every shared
  // check R2–R8) but the request row carries a lifted wire id (msgid msg_…)
  // instead of being idless, plus an idless reply row (recorded idless by
  // design, #8514). R1b reconciles the wire ids against a codex rollout JSONL.
  console.log("leg J: identity mode smoke — identity R1 + R1b must PASS (wire ids ride + reconcile):");
  {
    const dir = path.join(tmp, "j"); fs.mkdirSync(dir);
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