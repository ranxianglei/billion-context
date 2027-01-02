/**
 * #10027 regression fixture — Array.prototype.splice removed element.
 * Translated by tests/verif-array-splice.test.ts.
 */
export function spliceConst0(): number {
  return [10, 20, 30].splice(0, 1)[0];
}
export function spliceConst1(): number {
  return [10, 20, 30].splice(1, 1)[0];
}
export function spliceConst2(): number {
  return [10, 20, 30].splice(2, 1)[0];
}
export function spliceSymbolic(a: number[], i: number): number {
  return a.splice(i, 1)[0];
}
export function spliceOutOfRangeLen(): number {
  return [10, 20, 30].splice(3, 1).length;
}
export function spliceArrayAfterLen(): number {
  const a = [10, 20, 30];
  a.splice(1, 1);
  return a.length;
}
export function spliceArrayAfterContents(): number {
  const a = [10, 20, 30];
  a.splice(1, 1);
  return a[0] * 100 + a[1];
}
export function spliceSymbolicLen(a: number[], i: number): number {
  return a.splice(i, 1).length;
}
