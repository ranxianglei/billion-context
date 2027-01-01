/**
 * #10025 regression fixture — Array.prototype.slice bounds.
 * Translated by tests/verif-array-slice.test.ts.
 */
export function sliceClampEnd(): number[] {
  return [1, 2, 3].slice(0, 10);
}
export function sliceClampEndLength(): number {
  return [1, 2, 3].slice(0, 10).length;
}
export function sliceNegativeStart(): number[] {
  return [1, 2, 3].slice(-2);
}
export function sliceStartAfterEnd(): number[] {
  return [1, 2, 3].slice(2, 1);
}
export function sliceStartPastLength(): number[] {
  return [1, 2, 3].slice(5);
}
export function sliceSymbolicEnd(n: number): number {
  return [1, 2, 3].slice(0, n).length;
}
export function sliceSymbolicStart(n: number): number {
  return [1, 2, 3].slice(n).length;
}
export function sliceNonNumeric(): number[] {
  const raw: unknown = "1";
  return [1, 2, 3].slice(raw as unknown as number);
}
export function stringSliceNegative(): string {
  return "abcdef".slice(-2);
}
export function stringSliceSwap(): string {
  return "abcdef".slice(4, 1);
}
export function stringSliceOneArg(): string {
  return "abcdef".slice(2);
}
