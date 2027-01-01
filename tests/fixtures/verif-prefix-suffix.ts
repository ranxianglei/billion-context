/**
 * #9917 regression fixture — String.prototype.startsWith / endsWith.
 * Translated by tests/verif-prefix-suffix.test.ts.
 */
export function startsWithConst(s: string, a: string): boolean {
  return s.startsWith(a);
}
export function endsWithConst(s: string, a: string): boolean {
  return s.endsWith(a);
}
export function startsWithSymbolicArg(s: string, a: string): boolean {
  return s.startsWith(a);
}
export function endsWithSymbolicArg(s: string, a: string): boolean {
  return s.endsWith(a);
}
export function anchoredRegexTest(s: string): boolean {
  return new RegExp("^acp_").test(s);
}
