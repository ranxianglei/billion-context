/**
 * #10069 regression fixture — String.prototype.toLowerCase / toUpperCase
 * case mapping (full Unicode, never the identity fold).
 * Translated by tests/verif-string-case.test.ts.
 */
export function lowerAscii(): string {
  return "ABC".toLowerCase();
}
export function lowerAccented(): string {
  return "ÉX".toLowerCase();
}
export function upperAccented(): string {
  return "éx".toUpperCase();
}
export function upperSharpS(): string {
  return "ß".toUpperCase();
}
export function lowerDottedI(): string {
  return "İ".toLowerCase();
}
export function upperFinalSigma(): string {
  return "σας".toUpperCase();
}
export function lowerDeseret(): string {
  return "𐐀".toLowerCase();
}
export function upperLigature(): string {
  return "ﬀ".toUpperCase();
}
export function lowerViaNullish(): string {
  const topic: string | undefined = "ABC";
  return (topic ?? "").toLowerCase();
}
export function lowerMixedProse(): string {
  return "Prompt Compression ß".toLowerCase();
}
export function lowerAbcIsAbc(): boolean {
  return "ABC".toLowerCase() === "abc";
}
export function lowerAbcIsNotAbc(): boolean {
  return "ABC".toLowerCase() === "ABC";
}
export function upperAccentedIsUpperAccented(): boolean {
  return "éx".toUpperCase() === "ÉX";
}
export function upperAccentedIsReceiver(): boolean {
  return "éx".toUpperCase() === "éx";
}
export function topicHitScoresPositive(): number {
  const topic: string = "ABC".toLowerCase();
  return topic === "abc" ? 0.15 : 0;
}
export function topicMissScoresZero(): number {
  const topic: string = "XYZ".toLowerCase();
  return topic === "abc" ? 0.15 : 0;
}
export function lowerSymbolic(s: string): string {
  return s.toLowerCase();
}
export function upperSymbolic(s: string): string {
  return s.toUpperCase();
}
export function lowerSymbolicEqualsReceiver(s: string): boolean {
  return s.toLowerCase() === s;
}
