/**
 * #10116 regression fixture — verif unary plus applies JS ToNumber.
 * Translated by tests/verif-unary-plus.test.ts.
 */
export function typeofPlusString(s: string): string {
  return typeof +s;
}
export function plusNumericString(): number {
  return +"42";
}
export function plusEmptyString(): number {
  return +"";
}
export function plusNull(): number {
  return +(null as unknown as number);
}
export function plusTrue(): number {
  return +true;
}
export function plusFalse(): number {
  return +false;
}
export function plusNonNumericString(): number {
  return +"abc";
}
export function plusNumber(): number {
  return +42;
}
export function plusNumberParam(x: number): number {
  return +x;
}
export function typeofPlusNumberParam(x: number): string {
  return typeof +x;
}
export function plusUndefined(): number {
  return +(undefined as unknown as number);
}
export function plusArray(): number {
  return +[1, 2];
}
export function plusObject(): number {
  return +({});
}
export function plusBooleanParam(b: boolean): number {
  return +b;
}
export function plusSymbolicString(s: string): number {
  return +s;
}
