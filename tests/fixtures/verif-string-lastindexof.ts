/**
 * #10128 regression fixture — String.prototype.lastIndexOf position argument.
 * Translated by tests/verif-string-lastindexof.test.ts.
 */
export function lastIndexOfOmitted(): number {
  return "abcabc".lastIndexOf("a");
}
export function lastIndexOfPos2(): number {
  return "abcabc".lastIndexOf("a", 2);
}
export function lastIndexOfReproBool(): boolean {
  return "abcabc".lastIndexOf("a", 2) === 0;
}
export function lastIndexOfPosZero(): number {
  return "abcabc".lastIndexOf("a", 0);
}
export function lastIndexOfPosThree(): number {
  return "abcabc".lastIndexOf("a", 3);
}
export function lastIndexOfPosPastEnd(): number {
  return "abcabc".lastIndexOf("a", 99);
}
export function lastIndexOfPosNegative(): number {
  return "abcabc".lastIndexOf("a", -5);
}
export function lastIndexOfPosDecimal(): number {
  return "abcabc".lastIndexOf("a", 2.9);
}
export function lastIndexOfPosUndefined(): number {
  return "abcabc".lastIndexOf("a", undefined);
}
export function lastIndexOfPosNull(): number {
  return "abcabc".lastIndexOf("a", null as unknown as number);
}
export function lastIndexOfPosNumericString(): number {
  return "abcabc".lastIndexOf("a", "2" as unknown as number);
}
export function lastIndexOfPosNonNumericString(): number {
  return "abcabc".lastIndexOf("a", "nope" as unknown as number);
}
export function lastIndexOfPosBoolTrue(): number {
  return "abcabc".lastIndexOf("a", true as unknown as number);
}
export function lastIndexOfPosBoolFalse(): number {
  return "abcabc".lastIndexOf("a", false as unknown as number);
}
export function lastIndexOfEmptySearchOmitted(): number {
  return "abc".lastIndexOf("");
}
export function lastIndexOfEmptySearchPos2(): number {
  return "abc".lastIndexOf("", 2);
}
export function lastIndexOfEmptySearchNegative(): number {
  return "abc".lastIndexOf("", -1);
}
export function lastIndexOfMissing(): number {
  return "abcabc".lastIndexOf("z", 2);
}
export function lastIndexOfParam(pos: number): number {
  return "abcabc".lastIndexOf("a", pos);
}
export function lastIndexOfParamEmpty(pos: number): number {
  return "abc".lastIndexOf("", pos);
}
export function lastIndexOfSymbolicReceiver(s: string, a: string): number {
  return s.lastIndexOf(a);
}
export function lastIndexOfSymbolicReceiverPos(s: string, a: string, pos: number): number {
  return s.lastIndexOf(a, pos);
}
export function lastIndexOfSymbolicPos(pos: number): number {
  return "abcabc".lastIndexOf("a", pos);
}
export function lastIndexOfSymbolicStringPos(pos: string): number {
  return "abcabc".lastIndexOf("a", pos as unknown as number);
}
