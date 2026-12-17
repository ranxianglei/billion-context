#!/usr/bin/env node
// ---------------------------------------------------------------------------
// wire-contract-assert.mjs — inbound envelope wire-contract verdict.
//
// The owner spec (2026-12-16): inbound x-bili-env requests must follow the
// envelope protocol — the FIRST carries `create`, EVERY later one carries
// `append`, and each append's anchor (`anchorRid`, echoed from the previous
// ack's base_rid) must line up with a real egress_flow rid. This script reads
// bili's own egress_debug capture (ONE row per forwarded request; the `ids`
// column carries `body.x_bili_env` = {cmd, anchorId, anchorRid, entries} and
// `resp.x-bili-ack` = "<base_rid>,<count>") and reconciles it against the
// egress_flow rid space:
//
//   W1  first inbound envelope is `create` (and at least one envelope exists
//       once the session has turns).
//   W2  every envelope after the first is `append` (never a second create
//       except after a server-side FAULT re-anchor, which is reported).
//   W3  every ack base_rid is a live egress_flow rid (the base the client is
//       told to anchor to actually exists in the op-log).
//   W4  every append's anchorRid equals the PREVIOUS ack base_rid (the anchor
//       chain is unbroken — append N continues exactly where ack N-1 left off).
//   W5  append coverage: a session with T conversation turns needs >= T-1
//       appends (turn 1 = create, turns 2..T = append). ZERO appends against
//       multiple turns is the bug this lane was built to surface: the host id
//       seam bailed, so no envelope was ever attached after the first turn and
//       every later turn was rejected 400 envelope_required (ledger frozen).
//
//   node wire-contract-assert.mjs --bili-db <index.db> --session <ses_...>
//                                 [--oc-db <opencode.db>] [--turns N]
//                                 [--json <out>]
//
// exit 0 = all PASS · 1 = at least one FAIL · 2 = database/session absent.
// ---------------------------------------------------------------------------
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";

const argv = process.argv.slice(2);
const argOf = (name, dflt) => {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : dflt;
};
const biliPath = argOf("--bili-db", null);
const sess = argOf("--session", null);
const ocPath = argOf("--oc-db", null);
const turnsArg = argOf("--turns", null);
const jsonOut = argOf("--json", null);

if (!biliPath || !fs.existsSync(biliPath)) { console.error(`SKIP bili-db absent — ${biliPath || "<no path>"}`); process.exit(2); }
if (!sess) { console.error("FAIL session — --session <ses_...> is required"); process.exit(1); }

const openRo = (p) => new DatabaseSync(`file:${p}?mode=ro`, { readOnly: true });
const bili = openRo(biliPath);

const results = [];
const record = (name, ok, note) => {
  results.push({ name, ok, note: String(note).slice(0, 400) });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${note ? ` — ${String(note).slice(0, 400)}` : ""}`);
};

// ---- egress_debug capture ---------------------------------------------------
let dbg;
try {
  dbg = bili.prepare(
    "SELECT id, ts, status, url, ids FROM egress_debug WHERE session_id = ? ORDER BY id ASC",
  ).all(sess);
} catch (e) {
  console.error(`SKIP egress_debug table absent — ${e}`);
  process.exit(2);
}

const safeJson = (s) => { try { return JSON.parse(s); } catch { return {}; } };
// parse each row's id-channel evidence into { status, env, ack, baseRid, ackCount }
const rows = dbg.map((r) => {
  const j = safeJson(r.ids);
  const env = j["body.x_bili_env"];
  const ack = j["resp.x-bili-ack"];
  let baseRid = null, ackCount = null;
  if (typeof ack === "string" && ack.length) {
    const [b, c] = ack.split(",");
    baseRid = Number.isFinite(Number(b)) ? Number(b) : null;
    ackCount = Number.isFinite(Number(c)) ? Number(c) : null;
  }
  return { id: r.id, ts: r.ts, status: r.status, url: r.url, hasEnv: env !== undefined && env !== null, env, ack, baseRid, ackCount };
});
const envRows = rows.filter((r) => r.hasEnv);
const creates = envRows.filter((r) => r.env && r.env.cmd === "create");
const appends = envRows.filter((r) => r.env && r.env.cmd === "append");

// ---- egress_flow rid space --------------------------------------------------
const flowRids = new Set(
  bili.prepare("SELECT rid FROM egress_flow WHERE session_id = ?").all(sess).map((r) => r.rid),
);
const lastNonSystemRid = (() => {
  const rs = bili.prepare(
    "SELECT rid FROM egress_flow WHERE session_id = ? AND msgid <> 'egress-system' ORDER BY op_seq ASC",
  ).all(sess).map((r) => r.rid);
  return rs.length ? rs[rs.length - 1] : null;
})();

// ---- conversation-turn count (for W5 coverage) ------------------------------
let turns = Number.isFinite(Number(turnsArg)) && turnsArg !== null && turnsArg !== "" ? Number(turnsArg) : null;
let turnsSource = turnsArg ? "--turns" : null;
if (turns === null && ocPath && fs.existsSync(ocPath)) {
  try {
    const oc = openRo(ocPath);
    const c = oc.prepare(
      "SELECT COUNT(*) AS n FROM session_message WHERE session_id = ? AND type = 'user'",
    ).get(sess);
    turns = c ? Number(c.n) : 0;
    oc.close();
    turnsSource = "opencode.db user messages";
  } catch { turns = null; }
}

// ---- W1: first inbound envelope is create -----------------------------------
{
  if (envRows.length === 0) {
    record(
      "W1 first inbound envelope is create",
      false,
      `NO x-bili-env envelope on ANY of the ${rows.length} forwarded request(s) — a session with ${turns ?? "?"} turn(s) must at least carry a create on the first`,
    );
  } else {
    const first = envRows[0];
    const ok = first.env.cmd === "create";
    record(
      "W1 first inbound envelope is create",
      ok,
      `first envelope (egress_debug #${first.id}, status ${first.status}) cmd=${first.env.cmd}${ok ? "" : ` — expected create`}; ${envRows.length} envelope(s) total`,
    );
  }
}

// ---- W2: every envelope after the first is append ---------------------------
{
  const afterFirst = envRows.slice(1);
  const bad = afterFirst.filter((r) => r.env.cmd !== "append");
  const ok = bad.length === 0;
  record(
    "W2 every envelope after the first is append",
    ok,
    afterFirst.length === 0
      ? `no envelopes after the first (0 append, ${creates.length} create) — nothing to mis-order, but see W5 coverage`
      : `${afterFirst.length} envelope(s) after the first; non-append: ${bad.map((r) => `#${r.id}=${r.env.cmd}`).join(", ")}`,
  );
}

// ---- W3: every ack base_rid is a live egress_flow rid -----------------------
{
  const ackRows = envRows.filter((r) => r.baseRid !== null);
  const bad = ackRows.filter((r) => !flowRids.has(r.baseRid));
  const notLast = ackRows.filter((r) => lastNonSystemRid !== null && r.baseRid !== lastNonSystemRid);
  record(
    "W3 every ack base_rid is a live egress_flow rid",
    ackRows.length > 0 && bad.length === 0,
    ackRows.length === 0
      ? "no ack captured (no envelope succeeded end-to-end)"
      : `${ackRows.length} ack(s); base_rid not in flow: ${bad.map((r) => `#${r.id}->${r.baseRid}`).join(",") || "none"}; flow rids=[${[...flowRids].sort((a, b) => a - b).join(",")}]; last non-system rid=${lastNonSystemRid}${notLast.length ? `; base_rid != last-non-system on ${notLast.length} row(s)` : ""}`,
  );
}

// ---- W4: append anchorRid chains to the previous ack base_rid ---------------
{
  // build the ordered ack chain: for each envelope, the base_rid the server acked
  let prevBase = null;
  const breaks = [];
  let checked = 0;
  for (const r of envRows) {
    if (r.env.cmd === "append") {
      const anchor = r.env.anchorRid;
      checked++;
      if (anchor === null || anchor === undefined) {
        breaks.push(`#${r.id} append has no anchorRid captured`);
      } else if (prevBase !== null && anchor !== prevBase) {
        breaks.push(`#${r.id} anchorRid=${anchor} != previous base_rid=${prevBase}`);
      }
    }
    if (r.baseRid !== null) prevBase = r.baseRid;
  }
  record(
    "W4 append anchorRid chains to previous ack base_rid",
    checked > 0 && breaks.length === 0,
    checked === 0
      ? `0 append envelopes — anchor chain untestable (this is the W5 coverage gap made concrete)`
      : `${checked} append(s) checked; chain breaks: ${breaks.join("; ") || "none"}`,
  );
}

// ---- W5: append coverage (the bug detector) ---------------------------------
{
  if (turns === null) {
    record(
      "W5 append coverage (turns-1 appends for a T-turn session)",
      false,
      "no turn count available (pass --turns N or --oc-db) — coverage untestable",
    );
  } else {
    const expected = Math.max(0, turns - 1);
    const ok = appends.length >= expected;
    const missing = expected - appends.length;
    record(
      "W5 append coverage (turns-1 appends for a T-turn session)",
      ok,
      `${turns} conversation turn(s) (${turnsSource}); expected >= ${expected} append envelope(s), got ${appends.length}` +
        (ok ? "" : ` — MISSING ${missing} append(s). The host id seam bailed (entries unavailable on wire), so no envelope was attached after the first turn; every later turn was rejected 400 envelope_required and the egress ledger froze at rid=${[...flowRids].sort((a, b) => a - b).pop()}`),
    );
  }
}

bili.close();
const fails = results.filter((r) => !r.ok).length;
console.log(`# ${fails === 0 ? "ALL PASS" : `${fails}/${results.length} FAILED`} (${results.length} assertions)`);
if (jsonOut) {
  try {
    fs.writeFileSync(jsonOut, JSON.stringify({
      session: sess, biliDb: biliPath, turns, turnsSource,
      envelopeRows: envRows.length, creates: creates.length, appends: appends.length,
      results,
    }, null, 2));
    console.log(`# json written: ${jsonOut}`);
  } catch (e) { console.log(`# json write failed: ${e}`); }
}
process.exit(fails === 0 ? 0 : 1);