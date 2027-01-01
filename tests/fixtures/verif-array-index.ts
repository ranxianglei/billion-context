/**
 * #10051 regression fixture — array element reads must respect the logical
 * length, not just the physical slot vector.
 * Translated by tests/verif-array-index.test.ts.
 */
export function constIndexPhantom(a: (number | undefined)[]): boolean {
  return a[2] === undefined;
}
export function constIndexPhantomNe(a: (number | undefined)[]): boolean {
  return a[2] !== undefined;
}
export function constIndexInLiveSlot(a: (number | undefined)[]): boolean {
  return a[0] === undefined;
}
export function constIndexInBounds(a: (number | undefined)[]): number | undefined {
  return a[0];
}
export function constIndexNegative(a: (number | undefined)[]): boolean {
  return a[-1] === undefined;
}
export function symbolicIndexRead(a: (number | undefined)[], i: number): boolean {
  return a[i] === undefined;
}
export function symbolicLenRead(a: (number | undefined)[]): boolean {
  return a[0] === undefined;
}
export function literalBeyond(): boolean {
  const xs: (number | undefined)[] = [1];
  return xs[2] === undefined;
}
export function literalNegative(): boolean {
  const xs: (number | undefined)[] = [1];
  return xs[-1] === undefined;
}
export function literalEmpty(): boolean {
  const xs: (number | undefined)[] = [];
  return xs[0] === undefined;
}
