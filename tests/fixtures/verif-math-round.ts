/**
 * #10028 regression fixture — Math floor/ceil/trunc/round constant folding.
 * Translated by tests/verif-math-round.test.ts.
 */
export function floorPos(): number {
  return Math.floor(10000.5);
}
export function floorNeg(): number {
  return Math.floor(-2.1);
}
export function ceilPos(): number {
  return Math.ceil(2.1);
}
export function ceilNeg(): number {
  return Math.ceil(-2.1);
}
export function truncPos(): number {
  return Math.trunc(2.1);
}
export function truncNeg(): number {
  return Math.trunc(-2.7);
}
export function roundHalfUp(): number {
  return Math.round(2.5);
}
export function roundHalfDownNegative(): number {
  return Math.round(-2.5);
}
export function nestedMath(): number {
  return Math.ceil(Math.floor(2.7) + 0.3);
}
export function floorSymbolic(x: number): number {
  return Math.floor(x);
}
export function ceilSymbolic(x: number): number {
  return Math.ceil(x);
}
export function truncSymbolic(x: number): number {
  return Math.trunc(x);
}
export function roundSymbolic(x: number): number {
  return Math.round(x);
}
