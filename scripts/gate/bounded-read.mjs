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
// Boundary note: a SINGLE line larger than the ceiling would still grow the
// carry buffer without bound — but such a line could never have been parsed
// by the old whole-file readers either (the file string itself would have
// thrown first), so this is never a regression.
// ---------------------------------------------------------------------------
import fs from "node:fs";
import { StringDecoder } from "node:string_decoder";

const DEFAULT_CHUNK_BYTES = 4 * 1024 * 1024;

function* lineChunks(file, chunkBytes) {
  const fd = fs.openSync(file, "r");
  try {
    const dec = new StringDecoder("utf8");
    const buf = Buffer.alloc(chunkBytes);
    let carry = "";
    let n;
    while ((n = fs.readSync(fd, buf, 0, chunkBytes, null)) > 0) {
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