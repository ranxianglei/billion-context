/**
 * #10191 regression fixture — loop iterations after a conditional return/throw.
 * Translated by tests/verif-loop-conditional-return.test.ts.
 */
export function hasFlagForOf(arr: string[], flag: string): boolean {
  for (const x of arr) {
    if (x === flag) return true;
  }
  return false;
}

export function hasFlagFor(arr: string[], flag: string): boolean {
  for (let i = 0; i < arr.length; i++) {
    if (arr[i] === flag) return true;
  }
  return false;
}

export function hasFlagWhile(arr: string[], flag: string): boolean {
  let i = 0;
  while (i < arr.length) {
    if (arr[i] === flag) return true;
    i++;
  }
  return false;
}

export function hasFlagLiteral(flag: string): boolean {
  for (const x of ["a", "b", "c"]) {
    if (x === flag) return true;
  }
  return false;
}

export function throwOnFlagForOf(arr: string[], flag: string): boolean {
  for (const x of arr) {
    if (x === flag) throw new Error("flag found");
  }
  return false;
}

export function throwOnFlagFor(arr: string[], flag: string): boolean {
  for (let i = 0; i < arr.length; i++) {
    if (arr[i] === flag) throw new Error("flag found");
  }
  return false;
}
