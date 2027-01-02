/**
 * #10132: the subset guard must enforce operator and statement allowlists
 * matching verif/symbolic.ts — unsupported operators (instanceof, **, bitwise,
 * comma, logical assignment) and statements (do-while) are violations.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { checkGuardedFile } from "../verif/subset-guard.js";

function check(source: string) {
  return checkGuardedFile({
    file: "kernel/src/refs.ts",
    source,
    excludedFunctions: new Set(),
  });
}

test("supported operators pass the subset guard", () => {
  const source = `
function ops(a: number, b: number, flag: boolean, obj: { k: number }) {
  let x = a + b - a * b / b % 2;
  x += 1;
  x -= 1;
  x = a;
  const cmp = x < a && x <= b || x > a && x >= b && x == a || x != b && x === a || x !== b;
  const logic = !flag && flag || flag ?? flag;
  const tern = flag ? x : a;
  const key = "k" in obj;
  const pos = +a;
  const neg = -a;
  x++;
  x--;
  const t = typeof x;
  const opt = obj?.k;
  return { cmp, logic, tern, key, pos, neg, t, opt };
}
`;
  assert.deepEqual(check(source), []);
});

test("supported statements pass the subset guard", () => {
  const source = `
interface Row { n: number }
type Alias = number;
function stmts(xs: number[]) {
  let total: Alias = 0;
  for (let i = 0; i < xs.length; i++) total += xs[i] ?? 0;
  for (const x of xs) {
    if (x === 0) continue;
    if (x < 0) break;
    total += x;
  }
  while (total > 100) total--;
  switch (total) {
    case 1: total = 2; break;
    default: break;
  }
  try {
    if (total < 0) throw new Error("x");
  } catch (e) {
    total = 0;
  }
  return total;
}
`;
  assert.deepEqual(check(source), []);
});

const unsupportedBinary: Array<[string, string]> = [
  ["instanceof", "return e instanceof Error;"],
  ["**", "return a ** 2;"],
  ["&", "return a & b;"],
  ["|", "return a | b;"],
  ["^", "return a ^ b;"],
  ["<<", "return a << b;"],
  [">>", "return a >> b;"],
  [">>>", "return a >>> b;"],
  [",", "const x = (a, b); return x;"],
  ["&&=", "a &&= b; return a;"],
  ["||=", "a ||= b; return a;"],
  ["??=", "a ??= b; return a;"],
  ["*=", "a *= b; return a;"],
  ["/=", "a /= b; return a;"],
  ["%=", "a %= b; return a;"],
];

for (const [op, body] of unsupportedBinary) {
  test(`unsupported binary operator ${op} is a violation`, () => {
    const violations = check(`function f(a: number, b: number, e: unknown) { ${body} }`);
    const found = violations.filter((v) => v.code === "UNSUPPORTED_OPERATOR");
    assert.equal(found.length, 1, `expected one UNSUPPORTED_OPERATOR, got ${JSON.stringify(violations)}`);
    assert.equal(found[0].detail, `binary operator ${op}`);
  });
}

test("unsupported prefix operator ~ is a violation", () => {
  const violations = check("function f(a: number) { return ~a; }");
  assert.deepEqual(
    violations.map((v) => [v.code, v.detail]),
    [["UNSUPPORTED_OPERATOR", "prefix operator ~"]],
  );
});

test("prefix ++/-- are violations (symbolic.ts does not translate them)", () => {
  for (const op of ["++", "--"]) {
    const violations = check(`function f(a: number) { let x = a; return ${op}x; }`);
    assert.deepEqual(
      violations.map((v) => [v.code, v.detail]),
      [["UNSUPPORTED_OPERATOR", `prefix operator ${op}`]],
    );
  }
});

test("do-while is an unsupported statement violation", () => {
  const violations = check(`
function f(n: number) {
  let total = 0;
  do { total++; } while (total < n);
  return total;
}
`);
  assert.deepEqual(
    violations.map((v) => [v.code, v.detail]),
    [["UNSUPPORTED_STMT", "statement DoStatement"]],
  );
});

test("operator violation does not suppress other checks", () => {
  const violations = check(`
async function f(e: unknown) {
  await Promise.resolve();
  return e instanceof Error;
}
`);
  const codes = new Set(violations.map((v) => v.code));
  assert.ok(codes.has("UNSUPPORTED_OPERATOR"), `expected UNSUPPORTED_OPERATOR, got ${[...codes]}`);
  assert.ok(codes.has("ASYNC"), `expected ASYNC, got ${[...codes]}`);
});
