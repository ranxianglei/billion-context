/**
 * #9916 regression fixture — a while loop whose condition folds to constant
 * false must terminate after ONE condition evaluation (whose side effects are
 * preserved), not unroll K iterations of the body.
 */
export function restart(): number {
  let i = 0;
  let count = 0;
  while ((i = i === 0 ? -1 : 0) !== -1) {
    count++;
    i = 0;
  }
  return count;
}

export function restartPosition(): number {
  let i = 0;
  let count = 0;
  while ((i = i === 0 ? -1 : 0) !== -1) {
    count++;
    i = 0;
  }
  return i;
}

export function whileFalse(): number {
  let count = 0;
  while (false) {
    count++;
  }
  return count;
}

export function countToThree(): number {
  let i = 0;
  while (i < 3) {
    i++;
  }
  return i;
}

export function loopUntilParam(n: number): number {
  let i = 0;
  while (i < n) {
    i++;
  }
  return i;
}
