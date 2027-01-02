/**
 * #10076 regression fixture — Math.min / Math.max semantics.
 * Translated by tests/verif-math-minmax.test.ts.
 */
export function minZeroArg(): number {
  return Math.min();
}
export function maxZeroArg(): number {
  return Math.max();
}
export function minSingle(): number {
  return Math.min(5);
}
export function maxSingle(): number {
  return Math.max(5);
}
export function minMulti(): number {
  return Math.min(3, 1, 2);
}
export function maxMulti(): number {
  return Math.max(3, 1, 2);
}
export function minSymbolic(x: number): number {
  return Math.min(x, 5);
}
export function maxSymbolic(x: number): number {
  return Math.max(x, 5);
}
export function minSingleSymbolic(x: number): number {
  return Math.min(x);
}
export function minUndefined(): number {
  const v: unknown = undefined;
  return Math.min(1, v as number);
}
export function maxUndefined(): number {
  const v: unknown = undefined;
  return Math.max(1, v as number);
}
export function minNull(): number {
  const v: unknown = null;
  return Math.min(1, v as number);
}
export function maxNull(): number {
  const v: unknown = null;
  return Math.max(1, v as number);
}
export function minStringNumeric(): number {
  const v: unknown = "2";
  return Math.min(1, v as number);
}
export function maxStringNumeric(): number {
  const v: unknown = "2";
  return Math.max(1, v as number);
}
export function minEmptyString(): number {
  const v: unknown = "";
  return Math.min(2, v as number);
}
export function maxBoolFalse(): number {
  const v: unknown = false;
  return Math.max(-1, v as number);
}
export function minNaNString(): number {
  const v: unknown = "abc";
  return Math.min(1, v as number);
}
export function maxInfinityString(): number {
  const v: unknown = "Infinity";
  return Math.max(1, v as number);
}
export function minSymbolicNull(x: number): number {
  const v: unknown = null;
  return Math.min(x, v as number);
}
export function minNegZero(): number {
  return Math.min(-0, 0);
}
export function maxNegZero(): number {
  return Math.max(-0, 0);
}
export function minNegZeroSingle(): number {
  return Math.min(-0);
}
