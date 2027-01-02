/**
 * #10239 regression fixture — numeric operators, Math.*, unary minus and
 * update expressions must honor conditional nullish tags (nullUnder /
 * undefUnder) instead of silently folding the present-arm value.
 * Translated by tests/verif-numeric-nullish.test.ts.
 */
export function nullMul(c: boolean): number {
  let x: number = 5;
  if (c) x = null as unknown as number;
  return x * 2;
}

export function nullGt(c: boolean): boolean {
  let x: number = 5;
  if (c) x = null as unknown as number;
  return x > 3;
}

export function nullAbs(c: boolean): number {
  let x: number = -5;
  if (c) x = null as unknown as number;
  return Math.abs(x);
}

export function nullMin(c: boolean): number {
  let x: number = 5;
  if (c) x = null as unknown as number;
  return Math.min(2, x);
}

export function nullPostInc(c: boolean): number {
  let x: number = 5;
  if (c) x = null as unknown as number;
  return x++;
}

export function nullIncRead(c: boolean): number {
  let x: number = 5;
  if (c) x = null as unknown as number;
  x++;
  return x;
}

export function nullMod(c: boolean): number {
  let x: number = 5;
  if (c) x = null as unknown as number;
  return x % 2;
}

export function undefAdd(c: boolean): number {
  let x: number = 5;
  if (c) x = undefined as unknown as number;
  return x + 1;
}

export function undefNeg(c: boolean): number {
  let x: number = 5;
  if (c) x = undefined as unknown as number;
  return -x;
}

export function undefPostInc(c: boolean): number {
  let x: number = 5;
  if (c) x = undefined as unknown as number;
  return x++;
}

export function undefIncRead(c: boolean): number {
  let x: number = 5;
  if (c) x = undefined as unknown as number;
  x++;
  return x;
}

export function plainMul(): number {
  return 5 * 2;
}

export function plainGt(): boolean {
  return 5 > 3;
}

export function plainAbs(): number {
  return Math.abs(-5);
}

export function plainPostInc(): number {
  let x: number = 5;
  return x++;
}

export function plainIncRead(): number {
  let x: number = 5;
  x++;
  return x;
}
