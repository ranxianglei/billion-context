// ---------------------------------------------------------------------------
// bounded-read.mjs — bounded-chunk readers for the gate lane recorder files.
//
// A lane's upstream recorder (upstream.jsonl) grows with the session it
// records: the dsh base lane's hit 537,420,056 bytes on the 2026-12-14 gate
// run, past V8's ~512MB single-string ceiling (0x1fffffe8 chars). A
// whole-file `readFileSync(file, "utf8")` on such a file throws
// "Cannot create a string longer than 0x1fffffe8 characters" — which escaped
// the lane driver as an opaque `FAIL [dsh] lane — Error: ...` with no
// assertion result (the DB verdict never ran; no egress-assert.json).
//
// These helpers read the file in fixed-size chunks and decode incrementally
// (StringDecoder keeps multi-byte characters that straddle a chunk boundary
// intact), so no intermediate string ever approaches the ceiling. Results
// are identical to the old whole-file implementations for well-formed JSONL
// — unit-tested against a reference implementation in
// tests/gate-bounded-read.test.ts, including chunk-boundary stress.
//
// The log helpers (logSize/readLogFrom/eachLine/logMatches/logFirstMatch/
// logLastMatch/logHas/logUnknownTools/readTailLines) extend the same
// discipline to the gate lane's bili.log / pin-server log reads: the lanes
// used to snapshot the WHOLE log into one string per probe (mark =
// str.length slices, .exec/.test over the frozen text). They now stream:
// byte-offset marks (logSize + readLogFrom/eachLine startByte), one-pass
// line scans (eachLine), early-exit predicates (logHas/logFirstMatch), and
// a carry state machine for the one pattern that can legitimately match
// ACROSS lines (logUnknownTools — /unknown tool "[^"]+"/ where [^"] spans
// "\n"). Equivalence with the old whole-string implementations is pinned in
// tests/gate-bounded-log-read.test.ts.
//
// Boundary note: a SINGLE line larger than the ceiling would still grow the
// carry buffer without bound — but such a line could never have been parsed
// by the old whole-file readers either (the file string itself would have
// thrown first), so this is never a regression.
// ---------------------------------------------------------------------------
import fs from "node:fs";
import { StringDecoder } from "node:string_decoder";

const DEFAULT_CHUNK_BYTES = 4 * 1024 * 1024;

function* lineChunks(file, chunkBytes, startByte = 0) {
  const fd = fs.openSync(file, "r");
  try {
    const dec = new StringDecoder("utf8");
    const buf = Buffer.alloc(chunkBytes);
    let carry = "";
    let pos = startByte;
    let n;
    while ((n = fs.readSync(fd, buf, 0, chunkBytes, pos)) > 0) {
      pos += n;
      carry += dec.write(buf.subarray(0, n));
      let nl;
      while ((nl = carry.indexOf("\n")) !== -1) {
        yield carry.slice(0, nl);
        carry = carry.slice(nl + 1);
      }
    }
    carry += dec.end();
    // A trailing newline does NOT produce a phantom empty last element (the
    // old `split("\n")` did); every consumer filtered empties anyway.
    if (carry !== "") yield carry;
  } finally {
    fs.closeSync(fd);
  }
}

// Raw lines, in order, without a trailing phantom element. Missing file → [].
export function readLines(file, opts = {}) {
  if (!fs.existsSync(file)) return [];
  const out = [];
  for (const line of lineChunks(file, opts.chunkBytes || DEFAULT_CHUNK_BYTES)) out.push(line);
  return out;
}

// Parsed JSON records, in order; empty and unparseable lines are skipped
// (same semantics as the old `split("\n").filter(Boolean).map(parse||null)
// .filter(Boolean)`). Missing file → [].
export function readJsonl(file, opts = {}) {
  if (!fs.existsSync(file)) return [];
  const out = [];
  for (const line of lineChunks(file, opts.chunkBytes || DEFAULT_CHUNK_BYTES)) {
    if (!line) continue;
    try { out.push(JSON.parse(line)); } catch { /* skip invalid line */ }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Log helpers — bounded replacements for the gate lanes' whole-file
// bili.log / pin-server-log reads. All stream through lineChunks (fixed
// chunks + StringDecoder), so none materializes a string approaching the
// V8 ceiling regardless of file size.
// ---------------------------------------------------------------------------

// Current byte size of the log — the append-only mark the lanes take right
// before a turn, then diff with readLogFrom/eachLine/logHas(startByte).
// Missing file → 0 (the old `readLog().length` on a missing log was 0 too).
export function logSize(file) {
  try { return fs.statSync(file).size; } catch { return 0; }
}

// The log text from byte offset `startByte` to EOF — exact replacement for
// `fullText.slice(mark)`. CALLERS MUST PASS A RECENT MARK: this materializes
// the whole delta, so reading from 0 on a huge log re-creates the ceiling
// risk the module exists to remove (lane probes take marks immediately
// before the turn they diff, keeping deltas one-turn-sized). A startByte
// that lands mid-UTF8-sequence yields U+FFFD for the broken lead bytes —
// the old character-slice semantics cut mid-line anyway; regexes here are
// line-local and never straddle the cut.
export function readLogFrom(file, startByte, opts = {}) {
  if (!fs.existsSync(file)) return "";
  const chunkBytes = opts.chunkBytes || DEFAULT_CHUNK_BYTES;
  const fd = fs.openSync(file, "r");
  try {
    const dec = new StringDecoder("utf8");
    const buf = Buffer.alloc(chunkBytes);
    let pos = startByte;
    let out = "";
    let n;
    while ((n = fs.readSync(fd, buf, 0, chunkBytes, pos)) > 0) {
      pos += n;
      out += dec.write(buf.subarray(0, n));
    }
    return out + dec.end();
  } finally {
    fs.closeSync(fd);
  }
}

// Lines of the log from `opts.startByte` (default 0), no trailing phantom
// element for a file ending in "\n" (same contract as readLines). Missing
// file → yields nothing.
export function* eachLine(file, opts = {}) {
  if (!fs.existsSync(file)) return;
  yield* lineChunks(file, opts.chunkBytes || DEFAULT_CHUNK_BYTES, opts.startByte || 0);
}

// Every match of a LINE-LOCAL pattern (it must not be able to contain "\n" —
// no (?s), no [^"]-style classes that span newlines), in file order, without
// materializing the log. Replacement for `wholeText.matchAll(re)`.
export function* logMatches(file, re) {
  for (const line of eachLine(file)) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(line)) !== null) {
      yield m;
      if (m[0] === "") re.lastIndex++; // zero-length guard (no known pattern needs it)
    }
  }
}

// First match in file order, early-exit — replacement for `re.exec(wholeText)`.
export function logFirstMatch(file, re, startByte = 0) {
  for (const line of eachLine(file, { startByte })) {
    re.lastIndex = 0;
    const m = re.exec(line);
    if (m) return m;
  }
  return null;
}

// Last match in file order (full scan, no early exit) — replacement for
// `[...wholeText.matchAll(re)].pop()`.
export function logLastMatch(file, re, startByte = 0) {
  let last = null;
  for (const line of eachLine(file, { startByte })) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(line)) !== null) {
      last = m;
      if (m[0] === "") re.lastIndex++;
    }
  }
  return last;
}

// True when the pattern occurs anywhere in the log (early-exit) —
// replacement for `re.test(wholeText)`.
export function logHas(file, re, startByte = 0) {
  return logFirstMatch(file, re, startByte) !== null;
}

const UNKNOWN_TOOL_LIT = "unknown tool \"";

// Longest tail of `text` that could still grow into an `unknown tool "…"`
// match once more lines arrive: an unterminated `unknown tool "` opening
// (case a — carries the opening quote state across the newline), else a
// proper prefix of the literal split across the line end (case b), else "".
// Sound because the scan emits EVERY complete match it sees, so a carry
// candidate never contains one; and a match's literal part can never itself
// contain "\n", so the rejoin "\n" only ever lands inside the [^"]* part —
// exactly where the old whole-string regex allowed it too.
function unknownToolCarry(text) {
  const lower = text.toLowerCase();
  const i = lower.lastIndexOf(UNKNOWN_TOOL_LIT);
  if (i !== -1 && !text.slice(i + UNKNOWN_TOOL_LIT.length).includes("\"")) return text.slice(i);
  for (let k = Math.min(UNKNOWN_TOOL_LIT.length - 1, text.length); k >= 1; k--) {
    if (lower.endsWith(UNKNOWN_TOOL_LIT.slice(0, k))) return text.slice(text.length - k);
  }
  return "";
}

// First `limit` matches of /unknown tool "[^"]+"/gi — replacement for
// `(wholeText.match(re) || []).slice(0, limit)`, INCLUDING the cross-line
// case ([^"] spans "\n", so an unterminated opening quote on one line can
// close on a later one): the carry state machine reproduces the
// whole-string regex's match spans exactly. Early-exits at `limit`.
export function logUnknownTools(file, limit) {
  const out = [];
  const re = /unknown tool "[^"]+"/gi;
  let carry = "";
  for (const line of eachLine(file)) {
    const text = carry === "" ? line : carry + "\n" + line;
    re.lastIndex = 0;
    let lastEnd = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      out.push(m[0]);
      lastEnd = m.index + m[0].length;
      if (out.length >= limit) return out;
      if (m[0] === "") re.lastIndex++;
    }
    carry = unknownToolCarry(text.slice(lastEnd));
  }
  return out;
}

// The last n lines as `split("\n").slice(-n)` would return them — EXACT,
// including the phantom trailing "" element when the file ends in "\n"
// (the docker lane's log-tail diagnostics depend on the join("\n") shape).
// Streams chunks and trims to n segments, so memory stays O(n). Missing
// file → [].
export function readTailLines(file, n) {
  if (!fs.existsSync(file)) return [];
  const segs = [];
  let carry = "";
  const fd = fs.openSync(file, "r");
  try {
    const dec = new StringDecoder("utf8");
    const buf = Buffer.alloc(DEFAULT_CHUNK_BYTES);
    let out;
    while ((out = fs.readSync(fd, buf, 0, DEFAULT_CHUNK_BYTES, null)) > 0) {
      const parts = (carry + dec.write(buf.subarray(0, out))).split("\n");
      carry = parts.pop();
      for (const p of parts) {
        segs.push(p);
        if (segs.length > n) segs.splice(0, segs.length - n);
      }
    }
    carry += dec.end();
  } finally {
    fs.closeSync(fd);
  }
  segs.push(carry);
  while (segs.length > n) segs.splice(0, segs.length - n);
  return segs;
}