// #8013: the public CompressionCore.retrieve surface must accept the same
// opts applyRetrieve supports (exportDir / inlineTokenLimit). This is a
// type-level guard: the runtime assertion is trivial, the value is that
// `tsc` fails if the interface drops or narrows the third parameter again.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { CompressionCore } from "acp-kernel";

test("CompressionCore.retrieve exposes the retrieve opts (#8013)", () => {
  const opts: NonNullable<Parameters<CompressionCore["retrieve"]>[2]> = {
    exportDir: "virtual-export-dir",
    inlineTokenLimit: 1,
  };
  assert.equal(opts.exportDir, "virtual-export-dir");
  assert.equal(opts.inlineTokenLimit, 1);
});
