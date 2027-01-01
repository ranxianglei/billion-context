/**
 * #10078 regression fixture — try/finally completion semantics.
 * Translated by tests/verif-try-finally.test.ts.
 */
export function finallyReturnOverrides(): number {
  try {
    return 1;
  } finally {
    return 2;
  }
}

export function finallyReturnKeepsValue(observe: (n: number) => void): number {
  let s = 0;
  try {
    return 7;
  } finally {
    s = 10;
    observe(s);
  }
}

export function catchReturnOverriddenByFinally(): number {
  try {
    throw 1;
  } catch {
    return 5;
  } finally {
    return 9;
  }
}

export function controlReturnWithEmptyFinally(): number {
  try {
    return 3;
  } finally {}
}

export function catchReturnKeptWithFinally(): number {
  try {
    throw 1;
  } catch {
    return 5;
  } finally {}
}

export function finallyThrowsAfterTryReturn(observe: (n: number) => void): number {
  try {
    return 4;
  } finally {
    observe(6);
    throw 1;
  }
}

export function conditionalFinallyReturn(flag: boolean): number {
  try {
    return 1;
  } finally {
    if (flag) {
      return 2;
    }
  }
}
