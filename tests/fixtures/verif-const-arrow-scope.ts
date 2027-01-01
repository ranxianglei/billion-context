/**
 * #10065 regression fixture — nested const arrows must not leak into module scope.
 * Translated by tests/verif-const-arrow-scope.test.ts.
 */
declare const ghost: () => number;

export const pick = () => 2;

export function nestedSameName(): number {
  const pick = () => 1;
  return pick();
}

export function modulePick(): number {
  return pick();
}

export function siblingA(): number {
  const helper = () => 11;
  return helper();
}

export function siblingB(): number {
  const helper = () => 22;
  return helper();
}

export const outerArrow = () => 5;

export function moduleArrowWithNestedOther(): number {
  const innerArrow = () => 7;
  return outerArrow() + innerArrow();
}

export function definesGhost(): number {
  const ghost = () => 3;
  return ghost();
}

export function callsGhost(): number {
  return ghost();
}
