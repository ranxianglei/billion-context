/**
 * #10114 regression fixture — silent `any` must record a degradation.
 * Translated by tests/verif-degrade-recording.test.ts.
 */

export function splitCommaFirst(): string {
  return "a,b".split(",")[0]!;
}
export function stringOfNull(): string {
  return String(null);
}
export function numberEmpty(): number {
  return Number("");
}
export function indexStringByVar(s: string, i: number): string {
  return s[i]!;
}
export function charAtSymbolic(s: string): string {
  return s.charAt(0);
}
export function replaceRegexSymbolic(s: string): string {
  return s.replace(/a/g, "b");
}
export function rebindNonObjChain(arrs: number[][]): number[] {
  arrs[0].push(2);
  return arrs[0];
}
export function rebindElementMiddle(obj: { arr: number[] }): number[] {
  obj["arr"].push(2);
  return obj["arr"];
}

export function splitEmptyConst(): string {
  return "abc".split("")[1]!;
}
export function stringConst(): string {
  return String("x");
}
export function numberConst(): number {
  return Number("42");
}
export function lengthConst(): number {
  return "hello".length;
}
export function charAtConst(): string {
  return "abc".charAt(1);
}
export function includesConst(): boolean {
  return [1, 2].includes(2);
}
export function sliceConst(): string {
  return "abcdef".slice(1, 3);
}
export function templateConst(): string {
  const a = "x";
  return `pre-${a}`;
}
