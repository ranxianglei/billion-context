/**
 * #10256 regression fixture — Math.round boundary constants and symbolic forms.
 * Translated by tests/verif-math-round-boundary.test.ts.
 */
export function roundBelowHalf(): number {
  return Math.round(0.49999999999999994);
}
export function roundHalfUp(): number {
  return Math.round(0.5);
}
export function roundTwoPointFive(): number {
  return Math.round(2.5);
}
export function roundHalfDownNegative(): number {
  return Math.round(-2.5);
}
export function roundNegOnePointFive(): number {
  return Math.round(-1.5);
}
export function roundNegZeroHalf(): number {
  return Math.round(-0.5);
}
export function roundLargeInt(): number {
  return Math.round(4503599627370497);
}
export function roundLargeIntNegative(): number {
  return Math.round(-4503599627370497);
}
export function roundMaxSafeInteger(): number {
  return Math.round(9007199254740991);
}
export function roundTinyDenormal(): number {
  return Math.round(5e-324);
}
export function roundHugeConstant(): number {
  return Math.round(1e300);
}
export function roundSymbolicReal(x: number): number {
  return Math.round(x);
}
export function roundSymbolicInt(x: number): number {
  return Math.round(x);
}
