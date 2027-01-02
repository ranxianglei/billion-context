/**
 * #10047 regression fixture — Array.prototype.every/some visit only indices < length.
 * Translated by tests/verif-array-every.test.ts.
 */
export function everyEmptyLiteral(): boolean {
  const a: number[] = [];
  return a.every(() => true);
}
export function everySliceEmpty(): boolean {
  return [1, 2, 3].slice(2, 1).every(() => true);
}
export function everySlicePartial(): boolean {
  return [1, 2, 3].slice(0, 1).every((x) => x > 0);
}
export function everyAllPass(): boolean {
  return [1, 2, 3].every((x) => x > 0);
}
export function everyOneFails(): boolean {
  return [1, 2, 3].every((x) => x > 2);
}
export function everySymbolicLen(xs: number[]): boolean {
  return xs.every((x) => x > 0);
}
export function someEmptyLiteral(): boolean {
  const a: number[] = [];
  return a.some(() => true);
}
export function someSlicePartial(): boolean {
  return [1, 2, 3].slice(0, 1).some(() => true);
}
export function someOnePasses(): boolean {
  return [1, 2, 3].some((x) => x > 2);
}
export function someAllFail(): boolean {
  return [1, 2, 3].some((x) => x > 5);
}
export function someSymbolicLen(xs: number[]): boolean {
  return xs.some((x) => x > 0);
}
