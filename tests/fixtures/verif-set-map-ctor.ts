/**
 * #10113 regression fixture — verif new Set(iterable) / new Map(entries)
 * constructor dedupe (JS semantics: Set keeps the first occurrence in
 * insertion order; Map keeps the first position with the LAST value winning).
 * Translated by tests/verif-set-map-ctor.test.ts.
 */
export function setDupSize(): number {
  return new Set([1, 2, 2]).size;
}
export function setDupSpreadLength(): number {
  return [...new Set(["a", "a", "b"])].length;
}
export function setDupSpreadValues(): string[] {
  return [...new Set(["a", "a", "b"])];
}
export function setOrderPreserved(): number {
  return [...new Set([3, 1, 3, 2])][1];
}
export function setDupHas(): boolean {
  return new Set(["a", "a", "b"]).has("b");
}
export function setDupHasMissing(): boolean {
  return new Set(["a", "a", "b"]).has("c");
}
export function setDistinctSize(): number {
  return new Set([1, 2, 3]).size;
}
export function setEmptySize(): number {
  return new Set().size;
}
export function setEmptyIterableSize(): number {
  return new Set([]).size;
}
export function mapDupSize(): number {
  return new Map([["a", 1], ["a", 2]]).size;
}
export function mapDupLastValueWins(): number {
  return new Map([["a", 1], ["a", 2]]).get("a")!;
}
export function mapDistinctSize(): number {
  return new Map([["a", 1], ["b", 2]]).size;
}
export function mapDistinctGet(): number {
  return new Map([["a", 1], ["b", 2]]).get("b")!;
}
export function mapEmptySize(): number {
  return new Map().size;
}
export function mapEmptyIterableSize(): number {
  return new Map([]).size;
}
export function deadRefsDedupedLength(): number {
  const deadRefs: string[] = ["m2", "m1", "m2"];
  return [...new Set(deadRefs)].length;
}
export function renderDeferredMergedLength(): number {
  const renderDeferredRefs: string[] | undefined = undefined;
  const migratedRefs: string[] = ["m3", "m4", "m3"];
  return [...new Set([...(renderDeferredRefs ?? []), ...migratedRefs])].length;
}
export function setSymbolicValue(x: string): Set<string> {
  return new Set(["a", x]);
}
export function setSymbolicIterable(xs: string[]): Set<string> {
  return new Set(xs);
}
export function setSpreadParamIterable(xs: string[]): Set<string> {
  const ys = [...xs];
  return new Set(ys);
}
export function mapFromIterable(es: [string, number][]): Map<string, number> {
  return new Map(es);
}
export function mapSymbolicKey(k: string): Map<string, number> {
  return new Map([["a", 1], [k, 2]]);
}
export function setNonArrayIterable(s: string): Set<string> {
  return new Set(s);
}
export function mapFromPair(p: [string, number]): Map<string, number> {
  return new Map([p]);
}
export function mapFromSpreadPair(sa: string[]): Map<string, number> {
  const p = [...sa];
  return new Map([p as unknown as [string, number]]);
}
export function mapFromTwoPairs(a: [string, number], b: [string, number]): Map<string, number> {
  return new Map([a, b]);
}
