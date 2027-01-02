/**
 * #10188 regression fixture — verif valEq must honor conditional
 * undefined/null presence (undefUnder/nullUnder tags).
 * Translated by tests/verif-val-eq-nullish.test.ts.
 */
export function mapGetMissIncludesUndefined(k: string): boolean {
  const m = new Map([["a", 1]]);
  const arr = [m.get(k)];
  return arr.includes(undefined);
}

export function mapGetMissIndexOfUndefined(k: string): number {
  const m = new Map([["a", 1]]);
  const arr = [m.get(k)];
  return arr.indexOf(undefined);
}

export function mapGetHitIncludesValue(k: string): boolean {
  const m = new Map([["a", 1]]);
  const arr = [m.get(k)];
  return arr.includes(1);
}

export function mapGetHitIndexOfValue(k: string): number {
  const m = new Map([["a", 1]]);
  const arr = [m.get(k)];
  return arr.indexOf(1);
}

export function maybeUndefIncludesUndefined(x: string | undefined): boolean {
  return [x].includes(undefined);
}

export function maybeUndefIncludesValue(x: string | undefined): boolean {
  return [x].includes("s");
}

export function maybeUndefIncludesNumber(x: string | undefined): boolean {
  const arr: Array<string | number | undefined> = [x];
  return arr.includes(1);
}

export function maybeNullIncludesNull(x: string | null): boolean {
  return [x].includes(null);
}

export function maybeNullIncludesUndefined(x: string | null): boolean {
  const arr: Array<string | null | undefined> = [x];
  return arr.includes(undefined);
}

export function maybeNullIncludesValue(x: string | null): boolean {
  return [x].includes("s");
}

export function taggedObjectIncludesObject(x: { tag: string } | null, y: { tag: string }): boolean {
  const arr: Array<{ tag: string } | null> = [x];
  return arr.includes(y);
}

export function maybeUndefPairIncludes(x: string | undefined, y: string | undefined): boolean {
  const arr: Array<string | undefined> = [x];
  return arr.includes(y);
}

export function maybeNullPairIncludes(x: string | null, y: string | null): boolean {
  const arr: Array<string | null> = [x];
  return arr.includes(y);
}

export function crossKindPairIncludes(x: string | undefined, y: number | undefined): boolean {
  const arr: Array<string | number | undefined> = [x];
  return arr.includes(y);
}

export function taggedSelfIncludes(c: string): boolean {
  let x: string | undefined = "s";
  if (c === "a") x = undefined;
  return [x].includes(x);
}

export function mapGetPairIncludes(k1: string, k2: string): boolean {
  const m = new Map([["a", 1]]);
  const arr = [m.get(k1)];
  return arr.includes(m.get(k2));
}
