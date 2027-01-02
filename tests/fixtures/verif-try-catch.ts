/**
 * #10109 regression fixture — try/catch conditional throw merge.
 * Translated by tests/verif-try-catch.test.ts.
 */
export function conditionalThrowString(c: boolean): string {
  let x = "ok";
  try {
    if (c) throw 1;
    x = "fine";
  } catch {
    x = "err";
  }
  return x;
}

export function conditionalThrowNumber(c: boolean): number {
  let x = 2;
  try {
    if (c) throw 1;
    x = 3;
  } catch {
    x = 4;
  }
  return x;
}

export function noThrowTry(): string {
  let x = "ok";
  try {
    x = "fine";
  } catch {
    x = "err";
  }
  return x;
}

export function unconditionalThrow(): string {
  let x = "ok";
  try {
    throw 1;
  } catch {
    x = "err";
  }
  return x;
}

export function catchOnlyWrite(c: boolean): number {
  let n = 0;
  try {
    if (c) throw 1;
  } catch {
    n = 1;
  }
  return n;
}

export function catchReadsPreThrowValue(c: boolean): string {
  let x = "ok";
  let y = "";
  try {
    if (c) throw 1;
    x = "fine";
  } catch {
    y = x;
  }
  return y;
}

export function nestedTry(c: boolean, d: boolean): string {
  let x = "a";
  try {
    try {
      if (c) throw 1;
      x = "b";
    } catch {
      if (d) throw 2;
      x = "c";
    }
  } catch {
    x = "d";
  }
  return x;
}

export function conditionalThrowFinallyEffect(c: boolean): number {
  let x = 0;
  try {
    if (c) throw 1;
    x = 1;
  } catch {
    x = 2;
  } finally {
    x = x + 10;
  }
  return x;
}

export function conditionalThrowFinallyKeep(c: boolean): number {
  try {
    if (c) throw 1;
    return 1;
  } catch {
    return 2;
  } finally {}
}

export function conditionalThrowRethrow(c: boolean): number {
  let x = 0;
  try {
    if (c) throw 1;
    x = 5;
  } catch {
    throw 2;
  }
  return x;
}

function mayThrow(c: boolean): number {
  if (c) throw 1;
  return 7;
}

export function calleeThrowFallback(c: boolean): number {
  let x = 0;
  try {
    x = mayThrow(c);
  } catch {
    x = 9;
  }
  return x;
}

export function calleeThrowReturn(c: boolean): number {
  try {
    return mayThrow(c);
  } catch {
    return 9;
  }
}
