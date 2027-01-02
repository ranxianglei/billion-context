/**
 * #10196 regression fixture — verif Array.isArray must honor conditional
 * null/undefined absence tags instead of folding every arr-shaped value true.
 * Translated by tests/verif-array-isarray-nullish.test.ts.
 */
export function constArray(): boolean {
  const a = [1, 2];
  return Array.isArray(a);
}

export function constArrayLiteral(): boolean {
  return Array.isArray([1]);
}

export function constObject(): boolean {
  const a = { x: 1 };
  return Array.isArray(a);
}

export function constNull(): boolean {
  const a: unknown = null;
  return Array.isArray(a);
}

export function constUndefined(): boolean {
  const a: unknown = undefined;
  return Array.isArray(a);
}

export function constString(): boolean {
  const a: unknown = "x";
  return Array.isArray(a);
}

export function maybeNullParam(a: number[] | null): boolean {
  return Array.isArray(a);
}

export function maybeUndefParam(a: number[] | undefined): boolean {
  return Array.isArray(a);
}

export function maybeBothParam(a: number[] | null | undefined): boolean {
  return Array.isArray(a);
}

export function branchMaybeNull(c: boolean): boolean {
  let a: number[] | null = null;
  if (c) a = [1, 2];
  return Array.isArray(a);
}

export function branchMaybeUndef(c: boolean): boolean {
  let a: number[] | undefined = undefined;
  if (c) a = [1];
  return Array.isArray(a);
}

export function ternaryNull(c: boolean): boolean {
  const a: number[] | null = c ? [1, 2] : null;
  return Array.isArray(a);
}

export function ternaryUndef(c: boolean): boolean {
  const a: number[] | undefined = c ? [1] : undefined;
  return Array.isArray(a);
}

export function ternaryInlineNull(c: boolean): boolean {
  return Array.isArray(c ? [1, 2] : null);
}

export function ternaryInlineUndef(c: boolean): boolean {
  return Array.isArray(c ? [1] : undefined);
}
