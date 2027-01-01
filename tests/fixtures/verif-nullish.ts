/**
 * #10053 regression fixture — verif `??` must respect conditional absence
 * tags (undefUnder/nullUnder) instead of folding to the left value.
 * Translated by tests/verif-nullish.test.ts.
 */
export function undefConst(u: string | undefined, fallback: string): string {
  return u ?? fallback;
}

export function nullConst(n: string | null, fallback: string): string {
  return n ?? fallback;
}

export function presentConst(keep: string | undefined, fallback: string): string {
  return keep ?? fallback;
}

export function presentSkipsRight(keep: string | undefined): string {
  return keep ?? (([1, 2] as number[]).keys() as unknown as string);
}

export function mapGet(k: string): number {
  const m = new Map([["k", 2]]);
  return m.get(k) ?? 7;
}

export function maybeUndefParam(x: string | undefined, fallback: string): string {
  return x ?? fallback;
}

export function maybeNullParam(x: string | null, fallback: string): string {
  return x ?? fallback;
}

export function maybeUndefChain(x: string | undefined, fallback: string | undefined): string | undefined {
  return x ?? fallback;
}

export function maybeUndefUndefined(x: string | undefined, fallback: string | undefined): boolean {
  return (x ?? fallback) === undefined;
}

export function maybeUndefToNull(x: string | undefined): string | null {
  return x ?? null;
}

export function maybeUndefToNullEqNull(x: string | undefined): boolean {
  return (x ?? null) === null;
}

export function maybeNullToUndefined(x: string | null): string | undefined {
  return x ?? undefined;
}

export function maybeNullToUndefinedEqUndefined(x: string | null): boolean {
  return (x ?? undefined) === undefined;
}

export function maybeNullObj(o: { tag: string } | null, fallback: { tag: string }): { tag: string } {
  return o ?? fallback;
}
