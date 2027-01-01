/**
 * #9918 — verif translator String.prototype.replace regex flag/global semantics.
 *
 * The symbolic-receiver × const regex-literal × "" replacement path always
 * emitted `str.replace_re_all` (global replace), even when the literal had no
 * `g` flag (real JS `s.replace(/a/, "")` replaces only the FIRST match), and
 * flags (i/m/s/u/y/d) were silently ignored. The const-receiver path evaluates
 * real RegExp and stays exact.
 *
 * Solver-free: direct translateFunction probes + term inspection.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { translateFunction, type SymVal } from "../verif/symbolic.js";
import { newCtx, type Context } from "../verif/terms.js";

const file = resolve(import.meta.dirname, "fixtures/verif-regex-replace-flags.ts");

type StrTerm = { c?: unknown; toString(): string };
type Probe = { kind: string; t?: StrTerm; degradations: string[] };

function probe(fn: string, params: (ctx: Context) => Record<string, SymVal> = () => ({})): Probe {
  const ctx = newCtx();
  const r = translateFunction({ file, function: fn, params: params(ctx), ctx }).exec();
  const ret = r.ret;
  assert.ok(ret, `${fn} exposes a return value`);
  return {
    kind: ret.kind,
    t: ret.kind === "str" ? (ret.t as unknown as StrTerm) : undefined,
    degradations: r.degradations.filter((d) => !d.startsWith("template")),
  };
}

function symbolic(fn: string): Probe {
  return probe(fn, (ctx) => ({ s: { kind: "str", t: ctx.String.const("s") } }));
}

test("verif #9918: symbolic receiver with /a/g models global removal via str.replace_re_all", () => {
  const p = symbolic("stripGlobal");
  assert.deepEqual(p.degradations, [], "global /a/g is modeled without degradation");
  assert.equal(p.kind, "str");
  assert.match(p.t!.toString(), /str\.replace_re_all/, "/g must model all-occurrence removal");
});

test("verif #9918: symbolic receiver with non-global /a/ never silently replaces all", () => {
  const p = symbolic("stripFirst");
  if (p.degradations.length > 0) {
    assert.ok(
      p.degradations.some((d) => d.includes("non-global")),
      `degradation must name the non-global case (got: ${p.degradations.join("; ")})`,
    );
    assert.equal(p.kind, "any", "degraded non-global replace yields an opaque value");
    return;
  }
  assert.equal(p.kind, "str", "modeled non-global replace must yield a string term");
  assert.ok(
    !/str\.replace_re_all/.test(p.t!.toString()),
    `non-global replace must not fold as replace-all (term: ${p.t!.toString()})`,
  );
});

test("verif #9918: unsupported flags degrade loudly on symbolic receivers", () => {
  const cases: [string, string][] = [
    ["stripIgnoreCase", "i"],
    ["stripMultiline", "m"],
    ["stripDotAll", "s"],
    ["stripSticky", "y"],
    ["stripUnicode", "u"],
    ["stripHasIndices", "d"],
    ["stripGlobalIgnoreCase", "gi"],
  ];
  for (const [fn, flag] of cases) {
    const p = symbolic(fn);
    assert.equal(p.kind, "any", `${fn} must degrade to an opaque value`);
    assert.ok(
      p.degradations.some((d) => d.includes("unsupported flags") && d.includes(flag)),
      `${fn}: expected an unsupported-flags degradation mentioning '${flag}' (got: ${p.degradations.join("; ") || "none"})`,
    );
  }
});

test("verif #9918: const receiver matches real JS for every flag case", () => {
  const cases: { fn: string; real: () => string; expected: string }[] = [
    { fn: "stripConstGlobal", real: () => "banana".replace(/a/g, ""), expected: "bnn" },
    { fn: "stripConstFirst", real: () => "banana".replace(/a/, ""), expected: "bnana" },
    { fn: "stripConstIgnoreCase", real: () => "BANANA".replace(/a/i, ""), expected: "BNANA" },
    { fn: "stripConstGlobalIgnoreCase", real: () => "BANANA".replace(/a/gi, ""), expected: "BNN" },
    { fn: "stripConstSticky", real: () => "banana".replace(/a/y, ""), expected: "banana" },
  ];
  for (const c of cases) {
    assert.equal(c.real(), c.expected, `sanity: real JS agrees for ${c.fn}`);
    const p = probe(c.fn);
    assert.deepEqual(p.degradations, [], `${c.fn}: no degradations`);
    assert.equal(p.kind, "str", `${c.fn}: folds to a string constant`);
    assert.equal(p.t?.c, c.expected, `${c.fn}: folded constant must equal real JS`);
  }
});

test("verif #9918: const-pattern regex without g degrades loudly, never replace-all", () => {
  const p = symbolic("stripDynConstPattern");
  if (p.degradations.length > 0) {
    assert.ok(
      p.degradations.some((d) => d.includes("non-global")),
      `expected a non-global degradation (got: ${p.degradations.join("; ")})`,
    );
    assert.equal(p.kind, "any");
    return;
  }
  assert.equal(p.kind, "str");
  assert.ok(
    !/str\.replace_re_all/.test(p.t!.toString()),
    `non-global const-pattern replace must not fold as replace-all (term: ${p.t!.toString()})`,
  );
});

test("verif #9918: dynamic anchored-regex replace over-approx records its degradation", () => {
  const ctx = newCtx();
  const r = translateFunction({
    file,
    function: "stripDynAnchored",
    params: {
      s: { kind: "str", t: ctx.String.const("s") },
      suffix: { kind: "str", t: ctx.String.const("suf") },
    },
    ctx,
  }).exec();
  const degradations = r.degradations.filter((d) => !d.startsWith("template"));
  assert.ok(
    degradations.some((d) => d.includes("dynamic regex .replace over-approx")),
    `expected the dynamic over-approx degradation (got: ${degradations.join("; ") || "none"})`,
  );
  assert.equal(r.ret?.kind, "str", "over-approx still returns a string term");
});
