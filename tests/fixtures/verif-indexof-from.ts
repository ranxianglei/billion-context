/**
 * #9899 regression fixture — String.indexOf with an explicit `from` at.
 * Translated by tests/verif-indexof-from.test.ts.
 */
export function indexOfFrom(haystack: string, needle: string, from: number): number {
  return haystack.indexOf(needle, from);
}

export function indexOfSingle(haystack: string, needle: string): number {
  return haystack.indexOf(needle);
}
