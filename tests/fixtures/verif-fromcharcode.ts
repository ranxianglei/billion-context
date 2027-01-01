/**
 * #10023 regression fixture — String.fromCharCode / String.fromCodePoint.
 * Translated by tests/verif-fromcharcode.test.ts.
 */
export function fromCharCodeAB(): string {
  return String.fromCharCode(65, 66);
}
export function fromCharCodeEmpty(): string {
  return String.fromCharCode();
}
export function fromCharCodeSurrogateUnits(): string {
  return String.fromCharCode(0xd83d, 0xde00);
}
export function fromCharCodeToUint16(): string {
  return String.fromCharCode(65601, -1);
}
export function fromCharCodeSymbolic(n: number): string {
  return String.fromCharCode(n);
}
export function fromCodePointAB(): string {
  return String.fromCodePoint(65, 66);
}
export function fromCodePointEmpty(): string {
  return String.fromCodePoint();
}
export function fromCodePointAstral(): string {
  return String.fromCodePoint(0x1f600);
}
export function fromCodePointInvalidHigh(): string {
  return String.fromCodePoint(0x110000);
}
export function fromCodePointInvalidFractional(): string {
  return String.fromCodePoint(1.5);
}
export function fromCodePointSymbolic(n: number): string {
  return String.fromCodePoint(n);
}
