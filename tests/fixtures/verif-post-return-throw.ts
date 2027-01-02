/**
 * #10193 regression fixture — conditional return followed by throw.
 * Translated by tests/verif-post-return-throw.test.ts.
 */
export function conditionalReturnThenThrow(c: boolean): number {
  if (c) return 1;
  throw new Error("boom");
}

export function twoConditionalReturnsThenThrow(c: boolean, d: boolean): number {
  if (c) return 1;
  if (d) return 2;
  throw new Error("boom");
}

export function conditionalReturnSideEffectThenThrow(c: boolean): number {
  let x = 0;
  if (c) return 1;
  x = 5;
  throw new Error("boom");
}

export function conditionalReturnThenReturnThenThrow(c: boolean): number {
  if (c) return 1;
  return 2;
  throw new Error("boom");
}

export function unconditionalReturnThenThrow(): number {
  return 3;
  throw new Error("boom");
}

export function ifElseBothReturnThenThrow(c: boolean): number {
  if (c) return 1;
  else return 2;
  throw new Error("boom");
}

export function blockConditionalReturnThenThrow(c: boolean): number {
  {
    if (c) return 4;
  }
  throw new Error("boom");
}

export function loopConditionalReturnThenThrow(c: boolean): number {
  for (const v of [1, 2]) {
    if (c) return 7;
    if (v === 3) return 8;
  }
  throw new Error("boom");
}
