/**
 * #10129 regression fixture — Array.prototype.indexOf/includes fromIndex.
 * Translated by tests/verif-array-indexof.test.ts.
 */
export function reproIndexOfFrom(): boolean {
  return [1, 2, 1].indexOf(1, 1) === 2;
}

export function indexOfOmitted(): number {
  return [1, 2, 1].indexOf(1);
}

export function indexOfFrom(from: number): number {
  return [1, 2, 1].indexOf(1, from);
}

export function indexOfUndefined(): number {
  return [1, 2, 1].indexOf(1, undefined);
}

export function includesOmitted(): boolean {
  return [1, 2, 1].includes(2);
}

export function includesUndefined(): boolean {
  return [1, 2, 1].includes(2, undefined);
}

export function includesFrom(from: number): boolean {
  return [1, 2, 1].includes(2, from);
}

export function arrayIndexOfSymbolic(arr: number[], needle: number, from: number): number {
  return arr.indexOf(needle, from);
}

export function arrayIncludesSymbolic(arr: number[], needle: number, from: number): boolean {
  return arr.includes(needle, from);
}
