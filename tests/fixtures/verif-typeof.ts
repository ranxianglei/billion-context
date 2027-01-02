/**
 * #10050 regression fixture — verif typeof on degraded/unknown values.
 * Translated by tests/verif-typeof.test.ts.
 */
export function typeofUndef(): string {
  return typeof undefined;
}
export function typeofNull(): string {
  return typeof null;
}
export function typeofBool(): string {
  return typeof true;
}
export function typeofNum(): string {
  return typeof 1;
}
export function typeofStr(): string {
  return typeof "x";
}
export function typeofArr(): string {
  return typeof [1, 2];
}
export function typeofObj(): string {
  return typeof { a: 1 };
}
export function typeofFn(): string {
  return typeof (() => 1);
}
export function typeofParam(x: unknown): string {
  return typeof x;
}
export function typeofDegraded(): string {
  const x = ([1, 2] as number[]).keys();
  return typeof x;
}
export function typeofCondition(x: unknown): number {
  if (typeof x === "string") return 1;
  return 0;
}
