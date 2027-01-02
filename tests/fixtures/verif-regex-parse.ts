/**
 * #9919 regression fixture — regex literal translation (verif/symbolic.ts regexToRe).
 * Translated by tests/verif-regex-parse.test.ts.
 */
export function replaceNewline(s: string): string {
  return s.replace(/\n/g, "");
}
export function replaceTab(s: string): string {
  return s.replace(/\t/g, "");
}
export function replaceCr(s: string): string {
  return s.replace(/\r/g, "");
}
export function replaceFormFeed(s: string): string {
  return s.replace(/\f/g, "");
}
export function replaceVerticalTab(s: string): string {
  return s.replace(/\v/g, "");
}
export function replaceClassControlEscapes(s: string): string {
  return s.replace(/[\n\t]/g, "");
}
export function replaceStar(s: string): string {
  return s.replace(/a*/g, "");
}
export function replaceRunQuantifier(s: string): string {
  return s.replace(/ab*c/g, "");
}
export function replaceBounded(s: string): string {
  return s.replace(/a{1,3}/g, "");
}
export function replaceBounded23(s: string): string {
  return s.replace(/a{2,3}/g, "");
}
export function replaceLazyBounded(s: string): string {
  return s.replace(/a{2,3}?/g, "");
}
export function replaceAstralStar(s: string): string {
  return s.replace(/😀*/g, "");
}
export function replaceCaret(s: string): string {
  return s.replace(/^a/g, "");
}
export function replaceDollar(s: string): string {
  return s.replace(/a$/g, "");
}
export function replaceUnknownEscape(s: string): string {
  return s.replace(/\p{L}/gu, "");
}
export function testCaret(s: string): boolean {
  return /^a/.test(s);
}
