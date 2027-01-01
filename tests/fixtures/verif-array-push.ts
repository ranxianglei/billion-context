/**
 * #10071 regression fixture — Array.prototype.push extra arguments.
 * Translated by tests/verif-array-push.test.ts.
 */
export function pushExtraLen(): number {
  const a = [1];
  a.push(2, 3);
  return a.length;
}
export function pushExtraContents(): number {
  const a = [1];
  a.push(2, 3);
  return a[0] * 100 + a[1] * 10 + a[2];
}
export function pushReturnsNewLength(): number {
  const a = [1];
  return a.push(2, 3);
}
export function pushThreeArgsLen(): number {
  const a = [1];
  a.push(2, 3, 4);
  return a.length;
}
export function pushThreeArgsContents(): number {
  const a = [1];
  a.push(2, 3, 4);
  return a[1] * 100 + a[2] * 10 + a[3];
}
export function ternaryPushLocal(flag: boolean): number {
  const a = [1];
  const b = [10, 20];
  (flag ? a : b).push(3, 4);
  return a.length * 100 + b.length;
}
export function ternaryPushReturn(flag: boolean): number {
  const a = [1];
  const b = [10, 20];
  return (flag ? a : b).push(3, 4);
}
export function pushExtraSymbolicLen(a: number[]): number {
  a.push(7, 8);
  return a.length;
}
export function pushExtraSymbolicContents(a: number[]): number {
  a.push(7, 8);
  return a[0] * 100 + a[1] * 10 + a[2];
}
export function pushSingleArgControl(): number {
  const a = [1];
  a.push(2);
  return a.length * 10 + a[1];
}

export function pushFullSlotLength(): number {
  const a = [1, 2, 3, 4, 5, 6, 7, 8];
  a.push(9);
  return a.length;
}
export function pushOverflowSlots(): number {
  const a = [1, 2, 3, 4, 5, 6, 7];
  a.push(8, 9);
  return a.length * 100 + a[7];
}
export function ternaryPushFullSlot(flag: boolean): number {
  const a = [1, 2, 3, 4, 5, 6, 7, 8];
  const b = [10];
  const r = (flag ? a : b).push(9);
  return a.length * 100 + r;
}
export function ternaryPushOverflow(flag: boolean): number {
  const a = [1, 2, 3, 4, 5, 6, 7];
  const b = [10];
  (flag ? a : b).push(8, 9);
  return a.length * 100 + (flag ? a[7] : b[2]);
}
export function pushBeyondModeledSlots(a: number[]): number {
  a.push(9);
  return a.length * 10 + a[5];
}
