/**
 * #10231 regression fixture — symbolic fans (array symbolic index / object
 * dynamic key) must preserve undefined/null presence tags across multi-slot
 * merges so `=== undefined`, `??`, truthiness and value-context `&&`/`||`
 * match real JS. Translated by tests/verif-fan-nullish-tag.test.ts.
 */

export function arrayFanUndefCheck(i: number): number {
  const a: Array<number | undefined> = [10, 20, 30];
  return a[i] === undefined ? -1 : 1;
}

export function arrayFanNullishCoalesce(i: number): number {
  const a: Array<number | undefined> = [10, 20, 30];
  return a[i] ?? -1;
}

export function objectFanNullishCoalesce(k: string): string {
  const o: Record<string, string | undefined> = { a: "A", b: "B" };
  return o[k] ?? "MISSING";
}

export function objectFanUndefCheck(k: string): boolean {
  const o: Record<string, string | undefined> = { a: "A", b: "B" };
  return o[k] === undefined;
}

export function valueContextAndUndef(c: boolean): number | undefined {
  let x: number | undefined = 5;
  if (c) x = undefined;
  return x && 2;
}

export function valueContextAndNull(c: boolean): number | null {
  let x: number | null = 5;
  if (c) x = null;
  return x && 2;
}

export function valueContextAndString(c: boolean): string | undefined {
  let s: string | undefined = "hi";
  if (c) s = undefined;
  return s && "yes";
}

export function valueContextOrUndef(c: boolean): number {
  let x: number | undefined = 5;
  if (c) x = undefined;
  return x || 1;
}

interface RefMapLike {
  byRaw: Record<string, string | undefined>;
  byRef: Record<string, string | undefined>;
}

export function refForRawGuard(map: RefMapLike, rawId: string): string | null {
  return map.byRaw[rawId] ?? null;
}

export function rawForRefGuard(map: RefMapLike, ref: string): string | null {
  return map.byRef[ref] ?? null;
}
