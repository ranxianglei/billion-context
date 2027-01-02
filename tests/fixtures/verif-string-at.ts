/**
 * #10077 regression fixture — String.prototype.at / charCodeAt index
 * semantics (out-of-range, negative wrap, ToIntegerOrInfinity).
 * Translated by tests/verif-string-at.test.ts.
 */
export function atOutOfRangeIsUndef(): boolean {
  return "abc".at(9) === undefined;
}
export function atOutOfRangeValue(): string | undefined {
  return "abc".at(9);
}
export function atNegativeWrap(): string | undefined {
  return "abc".at(-1);
}
export function atNegativeOutOfRangeIsUndef(): boolean {
  return "abc".at(-9) === undefined;
}
export function atInRange(): string | undefined {
  return "abc".at(1);
}
export function atInRangeEqualsB(): boolean {
  return "abc".at(1) === "b";
}
export function atNegativeWrapEqualsC(): boolean {
  return "abc".at(-1) === "c";
}
export function atFractionalIndex(): string | undefined {
  return "abc".at(1.9);
}
export function atNegativeFractionalIndex(): string | undefined {
  return "abc".at(-1.9);
}
export function atStringIndex(): string | undefined {
  const idx: string = "1";
  return "abc".at(idx as unknown as number);
}
export function atSymbolicIndexIsUndef(i: number): boolean {
  return "abc".at(i) === undefined;
}
export function atSymbolicIndexValue(i: number): string | undefined {
  return "abc".at(i);
}
export function atSymbolicReceiverIsUndef(s: string, i: number): boolean {
  return s.at(i) === undefined;
}
export function atSymbolicReceiverConstIndexIsUndef(s: string): boolean {
  return s.at(-1) === undefined;
}
export function atSymbolicReceiverValue(s: string, i: number): string | undefined {
  return s.at(i);
}
export function atNonNumericIndex(raw: string): string | undefined {
  return "abc".at(raw as unknown as number);
}
export function charCodeAtOutOfRange(): number {
  return "abc".charCodeAt(9);
}
export function charCodeAtOutOfRangeIsNaN(): boolean {
  return Number.isNaN("abc".charCodeAt(9));
}
export function charCodeAtNegative(): number {
  return "abc".charCodeAt(-1);
}
export function charCodeAtInRange(): number {
  return "abc".charCodeAt(1);
}
export function charCodeAtInRangeEquals98(): boolean {
  return "abc".charCodeAt(1) === 98;
}
export function charCodeAtInRangeIsNaN(): boolean {
  return Number.isNaN("abc".charCodeAt(1));
}
export function charCodeAtFractional(): number {
  return "abc".charCodeAt(1.9);
}
export function charCodeAtStringIndex(): number {
  const idx: string = "1";
  return "abc".charCodeAt(idx as unknown as number);
}
export function charCodeAtSymbolicIndex(i: number): number {
  return "abc".charCodeAt(i);
}
export function charCodeAtSymbolicReceiver(s: string): number {
  return s.charCodeAt(0);
}
export function charCodeAtNonNumericIndex(raw: string): number {
  return "abc".charCodeAt(raw as unknown as number);
}
