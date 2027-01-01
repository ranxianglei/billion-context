/**
 * #10046 regression fixture — verif parseInt/parseFloat string→number.
 * Translated by tests/verif-parseint.test.ts.
 */
export function parseIntCanonical(): number {
  return Number.parseInt("42");
}
export function parseIntRadix10(): number {
  return Number.parseInt("42", 10);
}
export function parseIntNegative(): number {
  return Number.parseInt("-17", 10);
}
export function parseIntPlus(): number {
  return Number.parseInt("+7");
}
export function parseIntFolded(): number {
  return Number.parseInt("7", 10) * 1.5;
}
export function parseIntFractionGarbage(): number {
  return Number.parseInt("7.9") * 1.5;
}
export function parseIntLeadingGarbage(): number {
  return Number.parseInt("12px", 10);
}
export function parseIntRadix16(): number {
  return Number.parseInt("ff", 16);
}
export function parseIntWhitespace(): number {
  return Number.parseInt(" 7", 10);
}
export function parseIntHex(): number {
  return Number.parseInt("0x10");
}
export function parseIntSymbolic(s: string): number {
  return Number.parseInt(s, 10);
}
export function parseIntSymbolicRadix(r: number): number {
  return Number.parseInt("7", r);
}
export function parseFloatCanonical(): number {
  return Number.parseFloat("7.9") * 1.5;
}
export function parseFloatInteger(): number {
  return Number.parseFloat("42");
}
export function parseFloatNegative(): number {
  return Number.parseFloat("-2.5");
}
export function parseFloatDot(): number {
  return Number.parseFloat(".5");
}
export function parseFloatScientific(): number {
  return Number.parseFloat("1e3");
}
export function parseFloatWhitespace(): number {
  return Number.parseFloat(" 2.5");
}
export function parseFloatTrailingGarbage(): number {
  return Number.parseFloat("2.5px");
}
export function parseFloatHex(): number {
  return Number.parseFloat("0x10");
}
export function parseFloatSymbolic(s: string): number {
  return Number.parseFloat(s);
}
export function localParseIntWins(): number {
  const parseInt = (s: string) => 99;
  return parseInt("42");
}
export function localParseFloatWins(): number {
  const parseFloat = (s: string) => 77;
  return parseFloat("1.5");
}
export function moduleParseIntShadow(): number {
  return parseInt("42");
}
export function moduleParseFloatShadow(): number {
  return parseFloat("1.5");
}
export function localParseIntBeatsModule(): number {
  const parseInt = (s: string) => 123;
  return parseInt("42");
}
export function localParseFloatBeatsModule(): number {
  const parseFloat = (s: string) => 45;
  return parseFloat("1.5");
}
const parseInt = (s: string) => 99;
const parseFloat = (s: string) => 77;
