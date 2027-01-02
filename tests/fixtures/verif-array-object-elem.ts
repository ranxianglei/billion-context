/**
 * #10127 regression fixture — the object/array element presence guard must
 * survive symbolic indexing and `.find`: out-of-range reads and no-match
 * searches yield `undefined` (conditional ite), never an unconditional
 * object. Translated by tests/verif-array-object-elem.test.ts.
 */
interface Elem {
  v: number;
}

export function indexUndef(i: number): boolean {
  const a: Elem[] = [{ v: 1 }];
  return a[i] === undefined;
}

export function indexNeUndef(i: number): boolean {
  const a: Elem[] = [{ v: 1 }];
  return a[i] !== undefined;
}

export function indexTruthy(i: number): boolean {
  const a: Elem[] = [{ v: 1 }];
  return !!a[i];
}

export function indexTypeof(i: number): boolean {
  const a: Elem[] = [{ v: 1 }];
  return typeof a[i] === "object";
}

export function indexFieldOptionalUndef(i: number): boolean {
  const a: Elem[] = [{ v: 1 }];
  return a[i]?.v === undefined;
}

export function indexFieldValue(i: number): number {
  const a: Elem[] = [{ v: 1 }];
  const e = a[i];
  return e ? e.v : -1;
}

export function findNoMatch(): boolean {
  const a: Elem[] = [{ v: 1 }];
  const e = a.find((x) => x.v === 2);
  return !!e;
}

export function findMatch(): boolean {
  const a: Elem[] = [{ v: 1 }];
  const e = a.find((x) => x.v === 1);
  return !!e;
}

export function findSymUndef(t: number): boolean {
  const a: Elem[] = [{ v: 1 }];
  const e = a.find((x) => x.v === t);
  return e === undefined;
}

export function findSymTruthy(t: number): boolean {
  const a: Elem[] = [{ v: 1 }];
  const e = a.find((x) => x.v === t);
  return !!e;
}

export function findSymValue(t: number): number {
  const a: Elem[] = [{ v: 1 }];
  const e = a.find((x) => x.v === t);
  return e ? e.v : -1;
}

export function findIndexSym(t: number): number {
  const a: Elem[] = [{ v: 1 }];
  return a.findIndex((x) => x.v === t);
}

export function findSliceUndef(n: number, t: number): boolean {
  const a: Elem[] = [{ v: 1 }];
  const xs = a.slice(0, n);
  const e = xs.find((x) => x.v === t);
  return e === undefined;
}

export function findElemUndef(): boolean {
  const a: Elem[] = [{ v: 1 }];
  const e = a.find((x) => x === undefined);
  return e === undefined;
}

export function findElemTruthy(): boolean {
  const a: Elem[] = [{ v: 1 }];
  const e = a.find((x) => x === undefined);
  return !!e;
}

export function filterLen(): number {
  const a: Elem[] = [{ v: 1 }, { v: 2 }];
  return a.filter((x) => x.v > 1).length;
}

export function mapField(): number {
  const a: Elem[] = [{ v: 1 }];
  const m = a.map((x) => x.v);
  return m[0];
}

export function indexStrKeyUndef(k: string): boolean {
  const o: Record<string, Elem> = { a: { v: 1 } };
  return o[k] === undefined;
}

export function indexStrKeyTruthy(k: string): boolean {
  const o: Record<string, Elem> = { a: { v: 1 } };
  return !!o[k];
}

export function objOrUndef(c: boolean): Elem | undefined {
  if (c) return undefined;
  return { v: 1 };
}

export function objOrNull(c: boolean): Elem | null {
  if (c) return null;
  return { v: 1 };
}

export function objOrUndefStrictUndef(c: boolean): boolean {
  const o = objOrUndef(c);
  return o === undefined;
}

export function objOrNullStrictUndef(c: boolean): boolean {
  const o = objOrNull(c);
  return o === undefined;
}

export function mergedNullishEqNull(a: boolean, b: boolean): boolean {
  let o: Elem | null | undefined = { v: 1 };
  if (a) o = null;
  if (b) o = undefined;
  return o === null;
}

export function mergedNullishEqUndef(a: boolean, b: boolean): boolean {
  let o: Elem | null | undefined = { v: 1 };
  if (a) o = null;
  if (b) o = undefined;
  return o === undefined;
}

export function mergedNullishLooseNull(a: boolean, b: boolean): boolean {
  let o: Elem | null | undefined = { v: 1 };
  if (a) o = null;
  if (b) o = undefined;
  return o == null;
}

export function mkNullish(a: boolean, b: boolean): Elem | null | undefined {
  if (a) return null;
  if (b) return undefined;
  return { v: 1 };
}

export function mkNullishEqNull(a: boolean, b: boolean): boolean {
  const o = mkNullish(a, b);
  return o === null;
}

export function mkNullishLooseNull(a: boolean, b: boolean): boolean {
  const o = mkNullish(a, b);
  return o == null;
}
