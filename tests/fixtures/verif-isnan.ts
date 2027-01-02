/**
 * #10242 regression fixture — verif global `isNaN` ToNumber folding.
 * Translated by tests/verif-isnan.test.ts.
 */
export function isNanAbcString(): boolean {
  return isNaN("abc" as unknown as number);
}
export function isNanEmptyString(): boolean {
  return isNaN("" as unknown as number);
}
export function isNanNumericString(): boolean {
  return isNaN("12" as unknown as number);
}
export function isNanWhitespaceString(): boolean {
  return isNaN("  " as unknown as number);
}
export function isNanHexString(): boolean {
  return isNaN("0x10" as unknown as number);
}
export function isNanInfinityString(): boolean {
  return isNaN("Infinity" as unknown as number);
}
export function isNanTrailingGarbageString(): boolean {
  return isNaN("12px" as unknown as number);
}
export function isNanUndefined(): boolean {
  return isNaN(undefined as unknown as number);
}
export function isNanNull(): boolean {
  return isNaN(null as unknown as number);
}
export function isNanTrue(): boolean {
  return isNaN(true as unknown as number);
}
export function isNanFalse(): boolean {
  return isNaN(false as unknown as number);
}
export function isNanNumber(): boolean {
  return isNaN(5);
}
export function isNanNaN(): boolean {
  return isNaN(NaN);
}
export function isNanSymbolicString(s: string): boolean {
  return isNaN(s as unknown as number);
}
export function isNanSymbolicNumber(x: number): boolean {
  return isNaN(x);
}
export function isNanSymbolicBoolean(b: boolean): boolean {
  return isNaN(b as unknown as number);
}
export function isNanArray(): boolean {
  return isNaN([] as unknown as number);
}
export function isNanObject(): boolean {
  return isNaN({} as unknown as number);
}
export function isNanConditionalNullish(cond: boolean): boolean {
  const v = cond ? 5 : (undefined as unknown as number);
  return isNaN(v);
}
export function isNanDegradedArgument(): boolean {
  const v = Number("abc");
  return isNaN(v as unknown as number);
}
