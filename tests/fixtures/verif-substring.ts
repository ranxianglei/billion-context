/**
 * #9898 regression fixture — String.prototype.substring vs slice semantics.
 * Translated by tests/verif-substring.test.ts.
 */
export function substringSwap(): string {
  return "abcdef".substring(4, 1);
}
export function substringNegative(): string {
  return "abcdef".substring(-1);
}
export function substringOneArg(): string {
  return "abcdef".substring(2);
}
export function substringClampEnd(): string {
  return "abcdef".substring(0, 100);
}
export function substringStartPastEnd(): string {
  return "abcdef".substring(10);
}
export function substringNonNumeric(): string {
  const idx: string = "2";
  return "abcdef".substring(idx as unknown as number);
}
export function sliceNegative(): string {
  return "abcdef".slice(-2);
}
export function sliceSwap(): string {
  return "abcdef".slice(4, 1);
}
export function sliceOneArg(): string {
  return "abcdef".slice(2);
}
export function substringSymbolic(i: number): string {
  return "abcdef".substring(i);
}
export function substringFractionalStart(s: string): string {
  return s.substring(1.5, 3);
}
export function substringFractionalBoth(s: string): string {
  return s.substring(1.9, 4.1);
}
export function substringNegativeStart(s: string): string {
  return s.substring(-2, 3);
}
export function substringFractionalOneArg(s: string): string {
  return s.substring(1.9);
}
export function substringSymbolicStart(s: string, i: number): string {
  return s.substring(i);
}
export function substringSymbolicBoth(s: string, i: number, j: number): string {
  return s.substring(i, j);
}
