/**
 * #10110 regression fixture — Array.prototype.sort in-place write-back.
 * Translated by tests/verif-array-sort.test.ts.
 */
export function sortAscResult(): number {
  const a = [3, 1, 2];
  a.sort((x, y) => x - y);
  return a[0];
}
export function sortNumericAsc(): number {
  const a = [3, 1, 2];
  a.sort((x, y) => x - y);
  return a[0] * 100 + a[1] * 10 + a[2];
}
export function sortNumericDesc(): number {
  const a = [3, 1, 2];
  a.sort((x, y) => y - x);
  return a[0] * 100 + a[1] * 10 + a[2];
}
export function sortStrings(): string {
  const a = ["b", "a", "c"];
  a.sort((x, y) => (x === y ? 0 : x === "a" ? -1 : y === "a" ? 1 : x === "b" ? -1 : 1));
  return a[0] + a[1] + a[2];
}
export function sortReturnIdentity(): number {
  const a = [3, 1, 2];
  const b = a.sort((x, y) => x - y);
  return b[0] * 1000 + a[0] * 100 + b.length * 10 + a.length;
}
export function sortNestedField(): number {
  const o = { xs: [3, 1, 2] };
  o.xs.sort((x, y) => x - y);
  return o.xs[0] * 100 + o.xs[2];
}
export function sortEmpty(): number {
  const a: number[] = [];
  a.sort((x, y) => x - y);
  return a.length;
}
export function sortSingle(): number {
  const a = [7];
  a.sort((x, y) => x - y);
  return a[0] * 10 + a.length;
}
export function sortSymbolicComparator(c: number): number {
  const a = [3, 1, 2];
  a.sort((x, y) => x - y + c);
  return a[0];
}
export function sortSymbolicElements(a: number[]): number {
  a.sort((x, y) => x - y);
  return a[0];
}
export function sortSymbolicElementsDesc(a: number[]): number {
  a.sort((x, y) => y - x);
  return a[0];
}
export function sortSymbolicElementsAlias(a: number[]): number {
  const b = a;
  a.sort((x, y) => x - y);
  return b[0];
}
export function sortSymbolicLength(a: number[]): number {
  a.sort((x, y) => x - y);
  return a[0];
}
export function sortNoComparator(): number {
  const a = [3, 1, 2];
  a.sort();
  return a[0];
}
export function sortUnmodeledSlots(a: number[]): number {
  a.sort((x, y) => x - y);
  return a[0];
}
export function sortElementMiddleChain(): number {
  const m = [[3, 1, 2]];
  m[0].sort((x, y) => x - y);
  return m[0][0];
}
export function sortNonIdentifierChain(): number {
  return ({ xs: [3, 1, 2] }).xs.sort((x, y) => x - y)[0];
}
export function sortValueAlias(): number {
  const a = [3, 1, 2];
  const b = a;
  a.sort((x, y) => x - y);
  return b[0];
}
