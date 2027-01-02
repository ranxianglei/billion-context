/**
 * #10117 regression fixture — String.prototype.startsWith/endsWith/includes
 * position / endPosition argument. Translated by
 * tests/verif-string-match-pos.test.ts.
 */
export function startsWithPos(s: string, a: string, pos: number): boolean {
  return s.startsWith(a, pos);
}
export function startsWithNoArg(s: string, a: string): boolean {
  return s.startsWith(a);
}
export function endsWithPos(s: string, a: string, end: number): boolean {
  return s.endsWith(a, end);
}
export function endsWithNoArg(s: string, a: string): boolean {
  return s.endsWith(a);
}
export function includesPos(s: string, a: string, pos: number): boolean {
  return s.includes(a, pos);
}
export function includesNoArg(s: string, a: string): boolean {
  return s.includes(a);
}
export function literalStartsWithShifted(): boolean {
  return "abc".startsWith("b", 1);
}
export function literalStartsWithShiftedMiss(): boolean {
  return "abc".startsWith("a", 1);
}
export function literalEndsWithWindow(): boolean {
  return "abc".endsWith("b", 2);
}
export function literalEndsWithWindowMiss(): boolean {
  return "abc".endsWith("c", 2);
}
export function literalIncludesShifted(): boolean {
  return "abc".includes("b", 2);
}
export function literalIncludesShiftedHit(): boolean {
  return "abc".includes("b", 1);
}
export function literalNegativePos(): boolean {
  return "abc".startsWith("a", -5);
}
export function literalEndsWithNegative(): boolean {
  return "abc".endsWith("a", -1);
}
export function literalUndefinedStartsWith(): boolean {
  return "abc".startsWith("b", undefined);
}
export function literalUndefinedEndsWith(): boolean {
  return "abc".endsWith("c", undefined);
}
export function literalUndefinedIncludes(): boolean {
  return "abc".includes("b", undefined);
}
