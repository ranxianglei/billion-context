/**
 * #10123 regression fixture — object/array binding patterns must follow exact
 * JS semantics (defaults on undefined, rest = remaining own enumerable keys,
 * nested patterns) or degrade loudly. Translated by
 * tests/verif-destructuring.test.ts.
 */
export function plainDestructure(): number {
  const { a, b } = { a: 4, b: 6 };
  return a + b;
}

export function renamedSimple(): number {
  const { a: x } = { a: 8 };
  return x;
}

export function defaultPresent(): number {
  const { a = 7 } = { a: 3 };
  return a;
}

export function defaultMissing(): number {
  const { a = 7 } = {};
  return a;
}

export function defaultUndefined(): number {
  const { a = 7 } = { a: undefined };
  return a;
}

export function defaultNull(): number {
  const { a = 7 } = { a: null };
  return a === null ? 1 : 0;
}

export function renamedDefault(): number {
  const { a: b = 9 } = {};
  return b;
}

export function defaultAndRest(): number {
  const { a = 7, ...rest } = { b: 2 };
  return a + (rest.b as number);
}

export function restExcludesKeys(): number {
  const { a, ...rest } = { a: 1, b: 2, c: 3 };
  return ("a" in rest ? 100 : 0) + (rest.b as number) * 10 + (rest.c as number);
}

export function nestedDefaultRest(): number {
  const src: { a: { b?: number; c?: number } } = { a: { c: 4 } };
  const { a: { b = 5, ...inner } = {} } = src;
  return b + (inner.c as number);
}

export function arrayNested(): number {
  const { a: [x = 1, y = 2, ...more] } = { a: [10] };
  return x + y + (more.length as number);
}

export function forOfDestructuring(): number {
  let total = 0;
  for (const { v = 2, ...rest } of [{ w: 3 }, { v: 1, w: 4 }]) {
    total += v;
    total += "v" in rest ? 100 : (rest.w as number);
  }
  return total;
}

export function degradeComputedKey(): number {
  const key = "a";
  const { [key]: v } = { a: 1 };
  return v as number;
}

export function degradeComputedWithRest(): number {
  const key = "a";
  const { [key]: v, ...rest } = { a: 1, b: 2 };
  return v as number;
}

export function degradeNonObject(): number {
  const { a } = 5 as unknown as { a: number };
  return a;
}

export function conditionalDefault(c: boolean): number {
  const o = c ? { a: 1 } : {};
  const { a = 7 } = o;
  return a;
}
