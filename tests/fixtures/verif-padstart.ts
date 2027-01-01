/**
 * #10074 regression fixture — String.prototype.padStart semantics.
 * Translated by tests/verif-padstart.test.ts.
 */
export function padStartMultiCharPartial(): string {
  return "7".padStart(4, "ab");
}
export function padStartMultiCharExact(): string {
  return "7".padStart(5, "ab");
}
export function padStartMultiCharThree(): string {
  return "x".padStart(6, "abc");
}
export function padStartDefaultPad(): string {
  return "7".padStart(4);
}
export function padStartUndefinedPad(): string {
  return "7".padStart(3, undefined);
}
export function padStartTargetLE(): string {
  return "abcdef".padStart(4, "0");
}
export function padStartTargetEq(): string {
  return "abcd".padStart(4, "0");
}
export function padStartEmptyPad(): string {
  return "7".padStart(4, "");
}
export function padStartNoArgs(): string {
  return "7".padStart(undefined as unknown as number);
}
export function padStartNumberPad(): string {
  return "7".padStart(3, 0 as unknown as string);
}
export function padStartStringTarget(): string {
  const w: string = "4";
  return "7".padStart(w as unknown as number, "ab");
}
export function padStartConstTargetPad(w: number, pad: string): string {
  return "7".padStart(w, pad);
}
export function padStartSymbolicReceiver(s: string): string {
  return s.padStart(4, "ab");
}
export function padStartSymbolicReceiverDefault(s: string): string {
  return s.padStart(5);
}
export function padStartSymbolicReceiverShort(s: string): string {
  return s.padStart(2, "ab");
}
export function padStartSymbolicReceiverThree(s: string): string {
  return s.padStart(6, "abc");
}
export function padStartSymbolicTarget(s: string, w: number): string {
  return s.padStart(w, "ab");
}
export function padStartConstReceiverSymbolicTarget(w: number): string {
  return "7".padStart(w, "ab");
}
export function padStartSymbolicStringTarget(w: string): string {
  return "7".padStart(w as unknown as number, "ab");
}
export function padStartSymbolicPad(s: string, p: string): string {
  return s.padStart(4, p);
}
export function padEndDegrade(): string {
  return "7".padEnd(4, "ab");
}
