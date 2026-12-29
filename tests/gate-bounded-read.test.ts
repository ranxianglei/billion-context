import { test } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readJsonl, readLines } from "../scripts/gate/bounded-read.mjs";

// bounded-read.mjs replaces the whole-file `readFileSync(file, "utf8")`
// readers in the gate lane scripts: the dsh base lane's upstream.jsonl hit
// 537,420,056 bytes on the 2026-12-14 gate run — past V8's ~512MB
// single-string ceiling — and the read threw "Cannot create a string longer
// than 0x1fffffe8 characters", killing the lane driver before the DB verdict
// (opaque FAIL, no egress-assert.json). These tests pin the replacement's
// EXACT equivalence with the old whole-file implementations (reference
// implementations below, mirrored line-for-line from the deleted copies),
// including chunk-boundary stress with multi-byte characters.

// Reference = the old plugin-lanes/cache-lanes/restart-lanes readJsonl.
function refReadJsonl(text: string): unknown[] {
  return text.split("\n").filter(Boolean)
    .map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}

// Reference = the old wire-lanes readRecLines body (filter variant).
function refRecLines(text: string): string[] {
  return text.split("\n").filter((l) => l.trim() !== "");
}

// readLines emits no trailing phantom element for a file ending in "\n"
// (the old split("\n") did; every consumer filtered empties).
function expectedLines(text: string): string[] {
  const parts = text.split("\n");
  if (parts.length > 0 && parts[parts.length - 1] === "") parts.pop();
  return parts;
}

interface Rec {
  tag: string;
  seq: number;
  body?: Record<string, unknown>;
  path?: string;
}

function fixture(t: { after: (fn: () => void) => void }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gate-bounded-read-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const JSONL_FIXTURES: Array<[string, string]> = [
  ["empty", ""],
  ["single-line-no-trailing-newline", '{"tag":"req","seq":1}'],
  ["trailing-newline", '{"tag":"req","seq":1}\n'],
  ["blank-and-whitespace-lines", '\n{"tag":"req","seq":1}\n\n   \n{"tag":"resp","seq":2}\n'],
  ["invalid-lines-skipped", '{"tag":"req","seq":1}\nnot json\n{broken\n{"tag":"resp","seq":2}\n'],
  ["multibyte-content", '{"tag":"req","seq":1,"body":{"text":"中文 🚀 ééé\n"}}\n{"tag":"resp","seq":2,"body":{"text":"你好"}}\n'],
  ["crlf-free-mixed-sizes", [
    ...Array.from({ length: 50 }, (_, i) => JSON.stringify({ tag: i % 2 ? "resp" : "req", seq: i, body: { n: "x".repeat(i * 7) } })),
  ].join("\n") + "\n"],
  ["many-records", Array.from({ length: 20000 }, (_, i) => JSON.stringify({ tag: "req", seq: i, body: { i } })).join("\n")],
];

test("readJsonl: equivalence with the old whole-file reader across chunk sizes", (t) => {
  const dir = fixture(t);
  for (const [name, text] of JSONL_FIXTURES) {
    const file = path.join(dir, `${name}.jsonl`);
    fs.writeFileSync(file, text);
    const want = refReadJsonl(text);
    for (const chunkBytes of [1, 2, 3, 5, 7, 64, 4096, 4 * 1024 * 1024]) {
      const got = readJsonl(file, { chunkBytes });
      assert.deepStrictEqual(got, want, `${name} @ chunkBytes=${chunkBytes}`);
    }
  }
});

test("readJsonl: missing file → [] (both readers)", (t) => {
  const dir = fixture(t);
  assert.deepStrictEqual(readJsonl(path.join(dir, "nope.jsonl")), []);
});

test("readLines: equivalence with split-minus-trailing-phantom across chunk sizes", (t) => {
  const dir = fixture(t);
  for (const [name, text] of JSONL_FIXTURES) {
    const file = path.join(dir, `${name}.jsonl`);
    fs.writeFileSync(file, text);
    const want = expectedLines(text);
    for (const chunkBytes of [1, 3, 17, 4096]) {
      assert.deepStrictEqual(readLines(file, { chunkBytes }), want, `${name} @ chunkBytes=${chunkBytes}`);
    }
  }
});

test("readLines: wire-lanes readRecLines filter equivalence", (t) => {
  const dir = fixture(t);
  for (const [name, text] of JSONL_FIXTURES) {
    const file = path.join(dir, `${name}.jsonl`);
    fs.writeFileSync(file, text);
    assert.deepStrictEqual(
      readLines(file, { chunkBytes: 7 }).filter((l) => l.trim() !== ""),
      refRecLines(text),
      name,
    );
  }
});

test("readJsonl: a single line far larger than the chunk survives (carry across chunks)", (t) => {
  const dir = fixture(t);
  const big = JSON.stringify({ tag: "req", seq: 1, body: { blob: "字".repeat(300000) } }); // ~1MB+ line, multibyte
  const file = path.join(dir, "huge-line.jsonl");
  fs.writeFileSync(file, `${big}\n{"tag":"resp","seq":2}\n`);
  for (const chunkBytes of [64, 4096, 65536]) {
    const got = readJsonl<Rec>(file, { chunkBytes });
    assert.deepStrictEqual(got, refReadJsonl(`${big}\n{"tag":"resp","seq":2}\n`), `chunkBytes=${chunkBytes}`);
    const blob = got[0]?.body?.blob as string | undefined;
    assert.equal(blob?.length, 300000);
  }
});

test("readJsonl: typed records keep field access shape (p1wire/reqMax call pattern)", (t) => {
  const dir = fixture(t);
  const file = path.join(dir, "typed.jsonl");
  const lines = [
    { tag: "req", seq: 1, path: "/v1/chat/completions", body: { messages: ["a".repeat(100)] } },
    { tag: "error", seq: 2 },
    { tag: "req", seq: 3, path: "/v1/messages", body: { messages: ["b".repeat(500)] } },
    { tag: "resp", seq: 3, status: 200 },
  ];
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  const recs = readJsonl<Rec>(file, { chunkBytes: 128 });
  const reqs = recs.filter((r) => r.tag === "req");
  assert.equal(reqs.length, 2);
  const maxBody = reqs.reduce((m, r) => Math.max(m, JSON.stringify(r.body ?? {}).length), 0);
  assert.ok(maxBody > 500);
  const respBySeq = new Map(recs.filter((r) => r.tag === "resp").map((r) => [r.seq, r]));
  assert.equal(respBySeq.get(3)?.tag, "resp");
});