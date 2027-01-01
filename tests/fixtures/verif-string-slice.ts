/**
 * #10054 regression fixture — String.prototype.slice bounds.
 * Translated by tests/verif-string-slice.test.ts.
 */
export function sliceStringDigitStart(): string {
  const idx: string = "2";
  return "abcdef".slice(idx as unknown as number);
}
export function sliceStringDigitEnd(): string {
  const idx: string = "3";
  return "abcdef".slice(0, idx as unknown as number);
}
export function sliceStringDigitsBoth(): string {
  const start: string = "1";
  const end: string = "4";
  return "abcdef".slice(start as unknown as number, end as unknown as number);
}
export function sliceStringNumericTrunc(): string {
  const idx: string = "2.9";
  return "abcdef".slice(idx as unknown as number);
}
export function sliceStringNegativeDigit(): string {
  const idx: string = "-2";
  return "abcdef".slice(idx as unknown as number);
}
export function sliceStringNaNString(): string {
  const idx: string = "nope";
  return "abcdef".slice(idx as unknown as number);
}
export function sliceStringInfinity(): string {
  const idx: string = "Infinity";
  return "abcdef".slice(idx as unknown as number);
}
export function sliceStringBoolean(): string {
  const flag: boolean = true;
  return "abcdef".slice(flag as unknown as number);
}
export function sliceStringNull(): string {
  return "abcdef".slice(null as unknown as number);
}
export function sliceStringUndefinedStart(): string {
  return "abcdef".slice(undefined as unknown as number, 2);
}
export function sliceStringUndefinedEnd(): string {
  return "abcdef".slice(0, undefined as unknown as number);
}
export function sliceConstNegativeWrap(): string {
  return "abcdef".slice(-2);
}
export function sliceConstNegativeBoth(): string {
  return "abcdef".slice(-3, -1);
}
export function sliceConstClampEnd(): string {
  return "abcdef".slice(2, 100);
}
export function sliceConstStartPastEnd(): string {
  return "abcdef".slice(100);
}
export function sliceConstNegativePastStart(): string {
  return "abcdef".slice(-100);
}
export function sliceConstNegativePastEnd(): string {
  return "abcdef".slice(0, -100);
}
export function sliceConstSwap(): string {
  return "abcdef".slice(4, 1);
}
export function sliceConstFractional(): string {
  return "abcdef".slice(1.9, 4.9);
}
export function sliceConstNoArgs(): string {
  return "abcdef".slice();
}
export function sliceConstReceiverParamStart(i: number): string {
  return "abcdef".slice(i);
}
export function sliceConstReceiverParamBoth(i: number, j: number): string {
  return "abcdef".slice(i, j);
}
export function sliceConstReceiverSymbolicEnd(end: number): string {
  return "hello".slice(0, end);
}
export function sliceConstReceiverSymbolicStart(start: number): string {
  return "hello".slice(start);
}
export function sliceConstReceiverSymbolicBoth(start: number, end: number): string {
  return "hello".slice(start, end);
}
export function sliceSymbolicReceiverStringIndex(s: string): string {
  const idx: string = "2";
  return s.slice(idx as unknown as number);
}
export function sliceSymbolicReceiverStart(s: string, i: number): string {
  return s.slice(i);
}
export function sliceSymbolicReceiverBoth(s: string, i: number, j: number): string {
  return s.slice(i, j);
}
export function sliceConstReceiverSymbolicStringIndex(raw: string): string {
  return "abcdef".slice(raw as unknown as number);
}
export function sliceAnyIndex(raw: unknown): string {
  return "abcdef".slice(raw as unknown as number);
}
