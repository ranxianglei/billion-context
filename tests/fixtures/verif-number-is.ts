/**
 * #10070 regression fixture — Number.isFinite / Number.isInteger semantics.
 * Translated by tests/verif-number-is.test.ts.
 */
export function finiteConstInt(): boolean {
  return Number.isFinite(5);
}
export function finiteConstFraction(): boolean {
  return Number.isFinite(0.5);
}
export function integerConstInt(): boolean {
  return Number.isInteger(7);
}
export function integerConstFraction(): boolean {
  return Number.isInteger(2.5);
}
export function finiteStringConst(): boolean {
  const v: unknown = "12";
  return Number.isFinite(v as number);
}
export function integerStringConst(): boolean {
  const v: unknown = "12";
  return Number.isInteger(v as number);
}
export function finiteNull(): boolean {
  const v: unknown = null;
  return Number.isFinite(v as number);
}
export function finiteUndefined(): boolean {
  return Number.isFinite(undefined);
}
export function integerBool(): boolean {
  const v: unknown = true;
  return Number.isInteger(v as number);
}
export function finiteSymbolicString(s: string): boolean {
  return Number.isFinite(s as unknown as number);
}
export function integerSymbolicString(s: string): boolean {
  return Number.isInteger(s as unknown as number);
}
export function finiteSymbolicNumber(x: number): boolean {
  return Number.isFinite(x);
}
export function integerSymbolicNumber(x: number): boolean {
  return Number.isInteger(x);
}
export function finiteNumberFromSymbolicString(s: string): boolean {
  return Number.isFinite(Number(s));
}
export function integerNumberFromSymbolicString(s: string): boolean {
  return Number.isInteger(Number(s));
}
export function finiteMaybeUndef(cond: boolean): boolean {
  const v: number | undefined = cond ? 5 : undefined;
  return Number.isFinite(v);
}
export function integerMaybeNull(cond: boolean): boolean {
  let v: number | null = null;
  if (cond) v = 5;
  return Number.isInteger(v as number);
}
