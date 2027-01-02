/**
 * #10238 regression fixture — verif typeof must honor conditional
 * null/undefined absence tags (nullUnder/undefUnder) instead of folding the
 * payload's base type constant. Translated by tests/verif-typeof-nullish.test.ts.
 */
export function branchNumNull(c: boolean): string {
  let x: number | null = 5;
  if (c) x = null;
  return typeof x;
}

export function branchNumNullEqNumber(c: boolean): boolean {
  let x: number | null = 5;
  if (c) x = null;
  return typeof x === "number";
}

export function branchStrUndef(c: boolean): string {
  let x: string | undefined = "s";
  if (c) x = undefined;
  return typeof x;
}

export function branchStrUndefEqString(c: boolean): boolean {
  let x: string | undefined = "s";
  if (c) x = undefined;
  return typeof x === "string";
}

export function paramTypeof(x: number | null): string {
  return typeof x;
}

export function knownNumber(x: number): string {
  return typeof x;
}

export function knownString(x: string): string {
  return typeof x;
}

export function knownNull(): string {
  const x: null = null;
  return typeof x;
}

export function knownUndefined(): string {
  const x: undefined = undefined;
  return typeof x;
}

export function knownObject(): string {
  const x = { a: 1 };
  return typeof x;
}

export function knownArray(): string {
  const x = [1, 2];
  return typeof x;
}
