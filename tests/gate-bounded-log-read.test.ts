import { test } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  eachLine,
  logFirstMatch,
  logHas,
  logLastMatch,
  logMatches,
  logSize,
  logUnknownTools,
  readLogFrom,
  readTailLines,
} from "../scripts/gate/bounded-read.mjs";

// bounded-read.mjs's LOG helpers replace the gate lanes' whole-file
// bili.log / pin-server-log reads (mirror issue #30): plugin-lanes'
// ctx.readLog() snapshots + mark=str.length slices, cache/restart-lanes'
// foldLog .exec + unknownTool .match, wire-lanes' readLog().slice diffs,
// docker-lanes' split-slice-tail + joined holdTxt regexes. The dsh base
// lane's upstream.jsonl proved the failure mode (537,420,056 B > V8's
// 0x1fffffe8-char single-string ceiling, PR #8656); the same latent shape
// survived in the log readers. These tests pin EXACT equivalence with the
// old whole-file implementations — including the one pattern that can
// legitimately match ACROSS lines (/unknown tool "[^"]+"/ where [^"] spans
// "\n") and chunk-boundary stress with multi-byte characters.
//
// .index divergence (documented, callers-verified): per-line scanning makes
// RegExpExecArray.index LINE-local where the old whole-string scans gave
// FILE-absolute offsets. No switched call site reads .index (they consume
// [0]/captures only) — asserted here by comparing text+captures only.

const CHUNKS = [1, 2, 3, 7, 64, 4096, 4 * 1024 * 1024];

// ---- reference implementations (the OLD whole-file code, mirrored) --------
function refReadLogFrom(text: string, startByte: number): string {
  return Buffer.from(text, "utf8").subarray(startByte).toString("utf8");
}
function expectedLines(text: string): string[] {
  const parts = text.split("\n");
  if (parts.length > 0 && parts[parts.length - 1] === "") parts.pop();
  return parts;
}
function refMatches(text: string, re: RegExp): Array<[string, ...(string | undefined)[]]> {
  return [...text.matchAll(re)].map((m) => [m[0], ...m.slice(1)] as [string, ...(string | undefined)[]]);
}
function refFirst(text: string, re: RegExp): [string, ...(string | undefined)[]] | null {
  re.lastIndex = 0;
  const m = re.exec(text);
  return m ? ([m[0], ...m.slice(1)] as [string, ...(string | undefined)[]]) : null;
}
function refLast(text: string, re: RegExp): [string, ...(string | undefined)[]] | null {
  const all = refMatches(text, re);
  return all.length ? all[all.length - 1] : null;
}

// ---- fixtures --------------------------------------------------------------
const MARK = "[lane-switch]";
const RE_WIRE = /\[window\] model=([^\s]+) source=/g;
const RE_USAGE = /usage=(\d+)% \((\d+)\//g;
const RE_UNKNOWN = () => /unknown tool "[^"]+"/gi;

const LOG_FIXTURES: Array<[string, string]> = [
  ["empty", ""],
  ["single-line-no-trailing-newline", `${MARK} wire changed openai -> anthropic (switch #1)`],
  ["trailing-newline", `${MARK} wire changed openai -> anthropic (switch #1)\n`],
  ["blank-lines", `\n${MARK} a\n\n   \n${MARK} b\n`],
  ["multibyte", `模型 [window] model=qwen3-max source=registry 切换\n中文 🚀 usage=85% (123456/262144) ééé\n`],
  ["window-lines", [
    "[window] model=claude-sonnet-4-5 source=plugin native=200000",
    "noise line without marks",
    "[window] model=claude-haiku-4-5 source=registry-peek",
    "[window] model=claude-sonnet-4-5 source=plugin (repeat dedupe)",
  ].join("\n") + "\n"],
  ["usage-lines", [
    "req1 usage=40% (100000/262144) ok",
    "req2 usage=77% (200000/262144) ok",
    "req3 usage=95% (250000/262144) over",
    "tail line no usage",
  ].join("\n")],
  ["nudge-idle-lines", [
    "nudge idle: usage=30% (80000/262144) fired",
    "nudge idle: usage=91% (240000/262144) fired",
    "nudge idle: usage=55% (140000/262144) fired",
  ].join("\n")],
  ["unknown-tool-single-line", [
    'model echoed: unknown tool "frobnicate" again',
    'two in one line: unknown tool "alpha" and unknown tool "beta"',
    'plain line',
  ].join("\n")],
  ["unknown-tool-cross-line-quote", [
    'pre unknown tool "open',
    'close post"',
    'after unknown tool "second"',
  ].join("\n")],
  ["unknown-tool-case-and-partial", [
    'Unknown Tool "Upper" shouted',
    'ends with partial literal: unknown too',
    'l "completed-by-carry" — no wait, literal was split by \\n so NO match',
    'unknown tool "gamma" then a stray " quote',
  ].join("\n")],
  ["unknown-tool-nested-quote", [
    'unknown tool "x unknown tool " closes at first inner quote',
    'tail after ` b" c',
  ].join("\n")],
  ["many-lines", Array.from({ length: 20000 }, (_, i) =>
    `line ${i}: [window] model=model-${i % 7} source=registry usage=${i % 100}% (${i * 13}/262144)`).join("\n") + "\n"],
];

function fixture(t: { after: (fn: () => void) => void }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gate-bounded-log-read-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// ---- equivalence tests -----------------------------------------------------

test("logSize: file size, missing → 0", (t) => {
  const dir = fixture(t);
  for (const [name, text] of LOG_FIXTURES) {
    const file = path.join(dir, `${name}.log`);
    fs.writeFileSync(file, text);
    assert.equal(logSize(file), Buffer.byteLength(text), name);
  }
  assert.equal(logSize(path.join(dir, "nope.log")), 0);
});

test("readLogFrom: exact byte-range slice across chunk sizes (incl. mid-char marks)", (t) => {
  const dir = fixture(t);
  for (const [name, text] of LOG_FIXTURES) {
    const file = path.join(dir, `${name}.log`);
    fs.writeFileSync(file, text);
    const bytes = Buffer.byteLength(text);
    const marks = [0, 1, Math.floor(bytes / 2), bytes - 1, bytes, bytes + 5];
    for (const chunkBytes of CHUNKS) {
      for (const b of marks) {
        assert.strictEqual(readLogFrom(file, b, { chunkBytes }), refReadLogFrom(text, b),
          `${name} @${b} chunk=${chunkBytes}`);
      }
    }
  }
  assert.strictEqual(readLogFrom(path.join(dir, "nope.log"), 0), "");
});

test("eachLine: split-minus-phantom over the byte range, chunk-invariant", (t) => {
  const dir = fixture(t);
  for (const [name, text] of LOG_FIXTURES) {
    const file = path.join(dir, `${name}.log`);
    fs.writeFileSync(file, text);
    const bytes = Buffer.byteLength(text);
    const marks = [0, 3, Math.floor(bytes / 2), bytes];
    for (const chunkBytes of [1, 3, 17, 4096]) {
      for (const b of marks) {
        const want = expectedLines(refReadLogFrom(text, b));
        const got = [...eachLine(file, { chunkBytes, startByte: b })];
        assert.deepStrictEqual(got, want, `${name} @${b} chunk=${chunkBytes}`);
      }
    }
  }
  assert.deepStrictEqual([...eachLine(path.join(dir, "nope.log"))], []);
});

test("logMatches: whole-file matchAll equivalence (line-local patterns)", (t) => {
  const dir = fixture(t);
  for (const [name, text] of LOG_FIXTURES) {
    const file = path.join(dir, `${name}.log`);
    fs.writeFileSync(file, text);
    for (const re of [RE_WIRE, RE_USAGE]) {
      const fresh = () => new RegExp(re.source, re.flags);
      assert.deepStrictEqual(
        [...logMatches(file, fresh())].map((m) => [m[0], ...m.slice(1)]),
        refMatches(text, fresh()),
        name,
      );
    }
  }
});

test("logFirstMatch / logLastMatch / logHas: exec/test/pop equivalence, from byte marks", (t) => {
  const dir = fixture(t);
  for (const [name, text] of LOG_FIXTURES) {
    const file = path.join(dir, `${name}.log`);
    fs.writeFileSync(file, text);
    const bytes = Buffer.byteLength(text);
    const marks = [0, Math.floor(bytes / 2), bytes];
    for (const b of marks) {
      const range = refReadLogFrom(text, b);
      const proj = (m: RegExpExecArray | null) => (m === null ? null : [m[0], ...m.slice(1)] as (string | undefined)[]);
      assert.deepStrictEqual(
        proj(logFirstMatch(file, new RegExp(RE_WIRE.source, RE_WIRE.flags), b)),
        refFirst(range, new RegExp(RE_WIRE.source, RE_WIRE.flags)),
        `${name} first @${b}`);
      assert.deepStrictEqual(
        proj(logLastMatch(file, new RegExp(RE_USAGE.source, RE_USAGE.flags), b)),
        refLast(range, new RegExp(RE_USAGE.source, RE_USAGE.flags)),
        `${name} last @${b}`);
      assert.strictEqual(
        logHas(file, /pin rejected|unreadable/, b),
        /pin rejected|unreadable/.test(range),
        `${name} has @${b}`);
    }
  }
});

test("logUnknownTools: exact .match(/…/gi).slice equivalence incl. CROSS-LINE quotes", (t) => {
  const dir = fixture(t);
  for (const [name, text] of LOG_FIXTURES) {
    const file = path.join(dir, `${name}.log`);
    fs.writeFileSync(file, text);
    for (const limit of [1, 2, 3, 10]) {
      const want = (text.match(RE_UNKNOWN()) || []).slice(0, limit);
      assert.deepStrictEqual(logUnknownTools(file, limit), want, `${name} limit=${limit}`);
    }
  }
});

test("logUnknownTools: carry survives chunk boundaries (quote split mid-chunk)", (t) => {
  const dir = fixture(t);
  const text = 'lead unknown tool "open quote\nrest of line closes"\nafter\n';
  const file = path.join(dir, "carry.log");
  fs.writeFileSync(file, text);
  const want = (text.match(RE_UNKNOWN()) || []).slice(0, 3);
  assert.deepStrictEqual(want, ['unknown tool "open quote\nrest of line closes"']);
  for (const chunkBytes of [1, 2, 5, 13, 64, 4096]) {
    assert.deepStrictEqual(logUnknownTools(file, 3), want, `chunk=${chunkBytes}`);
  }
});

test("readTailLines: exact split-slice(-n) incl. trailing-newline phantom, missing → []", (t) => {
  const dir = fixture(t);
  for (const [name, text] of LOG_FIXTURES) {
    const file = path.join(dir, `${name}.log`);
    fs.writeFileSync(file, text);
    for (const n of [1, 2, 3, 12]) {
      assert.deepStrictEqual(readTailLines(file, n), text.split("\n").slice(-n), `${name} n=${n}`);
    }
  }
  assert.deepStrictEqual(readTailLines(path.join(dir, "nope.log"), 12), []);
});

test("readTailLines: stream-invariant across file sizes far beyond the chunk (trimming logic)", (t) => {
  const dir = fixture(t);
  const lines = Array.from({ length: 5000 }, (_, i) => `tail-probe line ${i}`);
  const text = lines.join("\n") + "\n"; // trailing newline → phantom "" counts toward n
  const file = path.join(dir, "big.log");
  fs.writeFileSync(file, text);
  for (const n of [1, 12, 50]) {
    assert.deepStrictEqual(readTailLines(file, n), text.split("\n").slice(-n), `n=${n}`);
  }
});

test("lane patterns: the exact regexes the switched call sites use keep their captures", (t) => {
  const dir = fixture(t);
  const text = [
    "[window] model=claude-sonnet-4-5 source=plugin native=200000",
    "nudge idle: usage=91% (240000/262144) fired",
    "nudge idle: usage=30% (80000/262144) fired",
    "acp-compress-obs] shrink 42%",
    "tier-3->2 distillation merged b-range 12345-67890",
    "[plugin] tool compress executed via plugin (session abc)",
    "local-est=12.5 raw=240000 preflight",
    "kernel transform failed (upstream 502)",
    "[lane-switch] wire changed openai -> anthropic (switch #1)",
  ].join("\n") + "\n";
  const file = path.join(dir, "patterns.log");
  fs.writeFileSync(file, text);
  // p1idle (Math.max over ALL captures — NOT last-match semantics; the
  // capture is the paren payload in TOKENS, matching the original pattern)
  let p1idle = 0;
  for (const m of logMatches(file, /nudge idle: usage=\d+% \((\d+)\//g)) p1idle = Math.max(p1idle, Number(m[1]));
  assert.equal(p1idle, 240000);
  // last-match semantics (the t2 um probe): the LAST usage line wins — 30%,
  // not the 91% max above (proves logLastMatch ≠ logMatches+max mixups).
  assert.equal(logLastMatch(file, /usage=(\d+)% \((\d+)\//g)?.[1], "30");
  assert.equal(logLastMatch(file, /local-est=[\d.]+ raw=(\d+)/g)?.[1], "240000");
  assert.equal(logFirstMatch(file, /acp-compress-obs\] shrink (\d+)%/)?.[1], "42");
  const d = logFirstMatch(file, /tier-(\d+)->(\d+) distillation merged b-range (\S+)/);
  assert.ok(d && d[1] === "3" && d[2] === "2" && d[3] === "12345-67890");
  assert.equal(logFirstMatch(file, /\[plugin\] tool (compress|acp_status) executed via plugin/)?.[0],
    "[plugin] tool compress executed via plugin");
  assert.ok(logHas(file, /source=plugin/));
  assert.ok(logHas(file, /kernel transform failed/));
  assert.equal(logFirstMatch(file, /kernel transform failed[^\n(]*\(/)?.[0], "kernel transform failed (");
  // wire-lanes delta marks: logSize → readLogFrom/logHas over the byte delta
  const mark = logSize(file);
  fs.appendFileSync(file, "[lane-switch] wire changed anthropic -> responses (switch #2)\n");
  const delta = readLogFrom(file, mark);
  assert.ok(/openai -> anthropic/.test(delta) === false);
  assert.ok(/\[lane-switch\][^\n]*anthropic\s*->\s*responses/.test(delta));
  assert.ok(logHas(file, /\[lane-switch\][^\n]*openai\s*->\s*anthropic/, 0));
  assert.ok(!logHas(file, /\[lane-switch\][^\n]*openai\s*->\s*anthropic/, mark));
});