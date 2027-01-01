/**
 * #10084 regression fixture — nested const number/string/expression bindings
 * must not leak into module scope. Translated by tests/verif-const-scope.test.ts.
 */
export const value = 1;
export const label = "module";
export const computed = 10 + 5;
export const arrowPick = () => 7;

export function callModuleValue(): number {
  return value;
}

export function callModuleLabel(): string {
  return label;
}

export function callModuleComputed(): number {
  return computed;
}

export function callModuleArrow(): number {
  return arrowPick();
}

export function nestedSameName(): number {
  const value = 2;
  const label = "nested";
  const computed = 99;
  return value;
}

export function nestedOwnLabel(): string {
  const value = 2;
  const label = "nested";
  return label;
}

export function nestedOwnComputed(): number {
  const computed = 3 + 4;
  return computed;
}
