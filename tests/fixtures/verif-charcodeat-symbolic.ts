/**
 * #10270 regression fixture — charCodeAt with a symbolic index or a symbolic
 * receiver length must degrade loudly instead of pushing an unproven
 * in-range assumption. Translated by tests/verif-charcodeat-symbolic.test.ts.
 */
export function constReceiverConstInRange(): number {
  return "abc".charCodeAt(1);
}
export function constReceiverConstOutOfRange(): number {
  return "abc".charCodeAt(9);
}
export function constReceiverConstNegative(): number {
  return "abc".charCodeAt(-1);
}
export function constReceiverSymbolicIndex(i: number): number {
  return "abc".charCodeAt(i);
}
export function symbolicReceiverConstIndex(s: string): number {
  return s.charCodeAt(0);
}
export function symbolicReceiverSymbolicIndex(s: string, i: number): number {
  return s.charCodeAt(i);
}
export function constReceiverSymbolicIndexEquals(i: number): boolean {
  return "abc".charCodeAt(i) === 98;
}
export function symbolicReceiverConstIndexEquals(s: string): boolean {
  return s.charCodeAt(0) === 97;
}
