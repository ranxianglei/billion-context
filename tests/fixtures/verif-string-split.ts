/**
 * #10257 regression fixture — String.prototype.split length / indexing.
 * Translated by tests/verif-string-split.test.ts.
 */

export function splitCommaLength(): number {
  return "a,b".split(",").length;
}
export function splitTrailingEmptyLength(): number {
  return "a,b,".split(",").length;
}
export function splitLeadingEmptyLength(): number {
  return ",a".split(",").length;
}
export function splitDoubleSepLength(): number {
  return "a,,b".split(",").length;
}
export function splitEmptyReceiverLength(): number {
  return "".split(",").length;
}
export function splitEmptyReceiverEmptySepLength(): number {
  return "".split("").length;
}
export function splitCharsLength(): number {
  return "abc".split("").length;
}
export function splitNoMatchLength(): number {
  return "abc".split("x").length;
}
export function splitNoArgsLength(): number {
  const s = "abc";
  return (s as unknown as { split(): string[] }).split().length;
}
export function splitUndefinedSepLength(): number {
  return "abc".split(undefined as unknown as string).length;
}
export function splitLimitLength(): number {
  return "a,b,c".split(",", 2).length;
}
export function splitLimitZeroLength(): number {
  return "a,b,c".split(",", 0).length;
}
export function splitLimitFractionLength(): number {
  return "a,b,c".split(",", 1.9).length;
}
export function splitNumberSepLength(): number {
  return "a1b".split(1 as unknown as string).length;
}
export function splitNullSepLength(): number {
  return "anullb".split(null as unknown as string).length;
}
export function splitRegexSepLength(): number {
  return "a  b".split(/\s+/).length;
}
export function splitRegexFlagsLength(): number {
  return "aAbA".split(/a/i).length;
}
export function splitCtorRegexLength(): number {
  return "a/a/".split(new RegExp("/a/")).length;
}
export function splitIndexFirst(): string {
  return "a,b".split(",")[0]!;
}
export function splitIndexSecond(): string {
  return "a,b".split(",")[1]!;
}
export function splitConstReceiverConstArgs(s: string, sep: string, limit?: number): number {
  return s.split(sep, limit).length;
}
export function splitSymbolicReceiverLength(s: string): number {
  return s.split(",").length;
}
export function splitSymbolicSeparatorLength(sep: string): number {
  return "a,b".split(sep).length;
}
export function splitSymbolicLimitLength(n: number): number {
  return "a,b,c".split(",", n).length;
}
export function splitSymbolicResultIndexOf(s: string): number {
  return s.split(",").indexOf("b");
}
