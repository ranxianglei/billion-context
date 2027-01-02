/**
 * #10048 regression fixture — Array.prototype.join phantom tail slots.
 * Translated by tests/verif-array-join.test.ts.
 */
export function joinPhantomTail(a: string[]): string {
  return a.join("");
}
export function joinSeparatorParam(a: string[]): string {
  return a.join("-");
}
export function joinEmpty(): string {
  const a: string[] = [];
  return a.join(",");
}
export function joinSeparator(): string {
  return ["a", "b", "c"].join("-");
}
export function joinNullish(): string {
  return (["a", null, undefined, "b"] as (string | null | undefined)[]).join(",");
}
export function joinDefaultSeparator(): string {
  return ["x", "y"].join();
}
export function joinControl(): string {
  return ["x", "y"].join("");
}
export function joinNumberElement(): string {
  return (["a", 2] as (string | number)[]).join(",");
}
export function joinCondNull(c: boolean): string {
  return ([c ? "a" : null] as (string | null)[]).join(",");
}
export function joinCondNullPair(c: boolean): string {
  return ([c ? "a" : null, "b"] as (string | null)[]).join(",");
}
export function joinCondUndef(c: boolean): string {
  return ([c ? "a" : undefined] as (string | undefined)[]).join(",");
}
export function joinCondNullArray(c: boolean): string {
  return ([c ? ["a"] : null] as (string[] | null)[]).join(",");
}
