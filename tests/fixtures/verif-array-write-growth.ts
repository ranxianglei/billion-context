/**
 * #10189 regression fixture — array element-write length semantics.
 * `a[a.length] = v` appends (length grows); `a[i] = v` with i > length
 * extends with holes; indexes that cannot be modeled exactly degrade loudly.
 * Translated by tests/verif-array-write-growth.test.ts.
 */
export function appendAtLength(): number {
  const a = [1, 2];
  a[a.length] = 9;
  return a.length;
}
export function appendAtLengthValue(): number {
  const a = [1, 2];
  a[a.length] = 9;
  return a[2] as number;
}
export function overwriteLength(): number {
  const a = [1, 2];
  a[0] = 5;
  return a.length;
}
export function overwriteValue(): number {
  const a = [1, 2];
  a[1] = 7;
  return a[1] as number;
}
export function extendHolesLength(): number {
  const a = [1, 2];
  a[4] = 9;
  return a.length;
}
export function extendHolesValue(): number {
  const a = [1, 2];
  a[4] = 9;
  return a[4] as number;
}
export function extendHoleIsUndefined(): number {
  const a = [1, 2];
  a[4] = 9;
  return a[2] === undefined && a[3] === undefined ? 1 : 0;
}
export function appendEmpty(): number {
  const a: number[] = [];
  a[0] = 5;
  return a.length * 10 + (a[0] as number);
}
export function extendToCapacity(): number {
  const a = [1, 2];
  a[7] = 9;
  return a.length;
}
export function appendSymbolic(a: number[]): number {
  a[a.length] = 9;
  return a.length;
}
export function appendMergedConditional(flag: boolean): number {
  const a = flag ? [1, 2] : [1, 2, 3];
  a[a.length] = 9;
  return a[3] === undefined ? 1 : 0;
}
export function beyondCapacity(): number {
  const a = [1, 2];
  a[8] = 9;
  return a.length;
}
export function negativeIndex(): number {
  const a = [1, 2];
  a[-1] = 9;
  return a.length;
}
export function fractionalIndex(): number {
  const a = [1, 2];
  a[1.5] = 9;
  return a.length;
}
export function symbolicIndex(a: number[], i: number): number {
  a[i] = 9;
  return a.length;
}
