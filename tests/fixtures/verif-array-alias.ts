/**
 * #10118 regression fixture — array alias writes propagate to every binding.
 * Translated by tests/verif-array-alias.test.ts.
 */
export function aliasElementWriteReadStr(): string {
  const a = ["q"];
  const b = a;
  b[0] = "z";
  return a[0];
}
export function aliasElementWriteReadNum(): number {
  const a = [1, 2];
  const b = a;
  b[1] = 7;
  return a[0] * 10 + a[1];
}
export function aliasPushLength(): number {
  const a = [1];
  const b = a;
  b.push(2);
  return a.length;
}
export function aliasPushElement(): number {
  const a = [1];
  const b = a;
  b.push(5);
  return a[1];
}
export function aliasSpliceLength(): number {
  const a = [1, 2, 3];
  const b = a;
  b.splice(1, 1);
  return a.length * 10 + a[1];
}
export function spreadCopyElementNotShared(): number {
  const a = [1, 2];
  const b = [...a];
  b[0] = 9;
  return a[0];
}
export function spreadCopyPushLengthNotShared(): number {
  const a = [1, 2];
  const b = [...a];
  b.push(9);
  return a.length * 10 + b.length;
}
export function nonAliasedElementWrite(): number {
  const a = [1, 2];
  a[0] = 4;
  return a[0] * 10 + a[1];
}
export function nonAliasedPush(): number {
  const a = [1];
  a.push(3);
  return a.length * 10 + a[1];
}
