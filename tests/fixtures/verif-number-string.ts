/**
 * #10122 regression fixture — verif number→string conversion.
 * Translated by tests/verif-number-string.test.ts.
 */
export function templateNegativeInt(): string {
  return `${-5}`;
}
export function templatePositiveInt(): string {
  return `${7}`;
}
export function templateDecimal(): string {
  return `${1.5}`;
}
export function templateNegativeDecimal(): string {
  return `${-2.25}`;
}
export function templateNegZero(): string {
  return `${-0}`;
}
export function templateExprFold(): string {
  return `${2 + 3}`;
}
export function stringLiteralInt(): string {
  return String(7);
}
export function stringLiteralNegative(): string {
  return String(-5);
}
export function stringLiteralNegZero(): string {
  return String(-0);
}
export function stringLiteralDecimal(): string {
  return String(1.5);
}
export function stringLiteralExponent(): string {
  return String(1e21);
}
export function stringParam(x: number): string {
  return String(x);
}
export function templateParam(x: number): string {
  return `${x}`;
}
export function concatNumString(): string {
  return -5 + "";
}
export function stringConcatNum(): string {
  return "" + 1.5;
}
export function startsWithMinus(x: number): boolean {
  return String(x).startsWith("-");
}
export function templateTaggedNumberNull(c: boolean): string {
  let x: number | null = 5;
  if (c) x = null;
  return `v=${x}`;
}
export function templateTaggedNumberUndef(c: boolean): string {
  let x: number | undefined = 7;
  if (c) x = undefined;
  return `v=${x}`;
}
export function concatTaggedNumberLeft(c: boolean): string {
  let x: number | null = 5;
  if (c) x = null;
  return "v=" + x;
}
export function concatTaggedNumberRight(c: boolean): string {
  let x: number | undefined = 5;
  if (c) x = undefined;
  return x + "!";
}
export function stringCallTaggedNumber(c: boolean): string {
  let x: number | null = 5;
  if (c) x = null;
  return String(x);
}
export function templateTaggedStringUndef(c: boolean): string {
  let s: string | undefined = "hi";
  if (c) s = undefined;
  return `v=${s}`;
}
export function templateTaggedObjectNull(c: boolean): string {
  let o: { a: number } | null = { a: 1 };
  if (c) o = null;
  return `v=${o}`;
}
