/**
 * #10072 regression fixture — Array.prototype.concat argument flattening.
 * Translated by tests/verif-array-concat.test.ts.
 */
export function concatScalars(): number[] {
  return [1].concat(2, 3);
}
export function concatScalarsLength(): number {
  return [1].concat(2, 3).length;
}
export function concatScalarRead(): number {
  return [1].concat(2, 3)[2];
}
export function concatArrays(): number[] {
  return [1].concat([2, 3], [4]);
}
export function concatArraysLength(): number {
  return [1].concat([2, 3], [4]).length;
}
export function concatMixed(): number[] {
  return [1].concat(2, [3, 4], 5);
}
export function concatMixedLength(): number {
  return [1].concat(2, [3, 4], 5).length;
}
export function concatFromEmpty(): number[] {
  return ([] as number[]).concat([1], [2], 3);
}
export function concatNoArgs(): number[] {
  return [1, 2].concat();
}
export function concatUndefinedNull(): (number | undefined | null)[] {
  const a: (number | undefined | null)[] = [1];
  return a.concat(undefined, null);
}
export function concatPhantomTail(): number[] {
  return [1, 2, 3].slice(0, 1).concat([4]);
}
export function concatPhantomTailRead(): number {
  return [1, 2, 3].slice(0, 1).concat([4])[1];
}
export function concatSymbolicScalar(x: number): number[] {
  return [1].concat(x);
}
export function concatDynamicArrayLast(xs: number[]): number {
  return [1, 2].concat(xs).length;
}
export function concatDynamicBeforeScalar(xs: number[]): number[] {
  return [1].concat(xs, 2);
}
export function concatUnknownArg(a: number[], x: unknown): number[] {
  return a.concat(x as number);
}
