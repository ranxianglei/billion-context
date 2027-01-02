/**
 * #10115 regression fixture — verif logical `&&`/`||` value semantics.
 * Translated by tests/verif-logical-and.test.ts.
 */
export function andTypeofString(c: string): string {
  return typeof (c && "text");
}

export function andTypeofBool(c: boolean): string {
  return typeof (c && "text");
}

export function andValue(c: string): string {
  return c && "text";
}

export function andNumber(n: number): number {
  return n && 5;
}

export function andCondition(a: boolean, b: boolean): number {
  if (a && b) return 1;
  return 0;
}

export function andConditionMixed(c: boolean): number {
  if (c && "text") return 1;
  return 0;
}

export function andBool(a: boolean, b: boolean): boolean {
  return a && b;
}

export function orValue(c: string): string {
  return c || "fallback";
}
