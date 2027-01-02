/**
 * #10194 regression fixture — a for-loop update expression must not run on
 * paths that leave the body via `break` (or return/throw); `continue` still
 * runs the update. Translated by tests/verif-for-break-increment.test.ts.
 */
export function breakFirst(flag: boolean): number {
  let i = 0;
  for (; i < 2; i++) {
    if (flag) break;
  }
  return i;
}

export function noBreak(): number {
  let i = 0;
  for (; i < 2; i++) {}
  return i;
}

export function continueStillIncrements(flag: boolean): number {
  let i = 0;
  let s = 0;
  for (; i < 3; i++) {
    if (i === 1 && flag) continue;
    s++;
  }
  return s;
}

export function breakSecond(flag: boolean): number {
  let i = 0;
  for (; i < 3; i++) {
    if (i === 1 && flag) break;
  }
  return i;
}

export function breakImmediate(): number {
  let i = 0;
  for (; i < 5; i++) {
    break;
  }
  return i;
}

export function breakBeforeWrite(flag: boolean): number {
  let i = 0;
  let s = 0;
  for (; i < 3; i++) {
    if (flag) break;
    s++;
  }
  return s;
}

export function continueFirst(flag: boolean): number {
  let i = 0;
  for (; i < 2; i++) {
    if (flag) continue;
  }
  return i;
}
