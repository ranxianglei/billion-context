/**
 * #10073 regression fixture — switch JS semantics.
 * Translated by tests/verif-switch.test.ts.
 */
export function defaultFirst(x: number): number {
  let r = 0;
  switch (x) {
    default:
      r = 9;
      break;
    case 1:
      r = 1;
      break;
  }
  return r;
}

export function defaultLast(x: number): number {
  let r = 0;
  switch (x) {
    case 1:
      r = 1;
      break;
    default:
      r = 9;
      break;
  }
  return r;
}

export function fallthrough(x: number): number {
  let r = 0;
  switch (x) {
    case 1:
      r = 1;
    case 2:
      r = 2;
      break;
    default:
      r = 9;
      break;
  }
  return r;
}

export function groupedCases(x: number): number {
  let r = 0;
  switch (x) {
    case 1:
    case 2:
      r = 5;
      break;
    default:
      r = 9;
      break;
  }
  return r;
}

export function defaultFirstFallthrough(x: number): number {
  let r = 0;
  switch (x) {
    default:
      r = 8;
      break;
    case 1:
      r = 1;
    case 2:
      r = r + 10;
      break;
  }
  return r;
}

export function defaultFallsThrough(x: number): number {
  let r = 0;
  switch (x) {
    case 1:
      r = 1;
      break;
    default:
      r = 8;
    case 2:
      r = r + 1;
      break;
  }
  return r;
}

export function switchReturn(x: number): number {
  switch (x) {
    default:
      return 9;
    case 1:
      return 1;
  }
}

export function conditionalBreak(x: number, y: number): number {
  let r = 0;
  switch (x) {
    case 1:
      r = 1;
      if (y === 1) break;
      r = 2;
      break;
    default:
      r = 9;
      break;
  }
  return r;
}

export function noDefaultNoMatch(x: number): number {
  let r = 4;
  switch (x) {
    case 1:
      r = 1;
      break;
  }
  return r;
}

export function caseSideEffectOrder(x: number): number {
  let n = 0;
  switch (x) {
    case 1:
      break;
    case (n = 5):
      break;
  }
  return n;
}

export function defaultFirstCaseSideEffect(x: number): number {
  let n = 0;
  switch (x) {
    default:
      n = 1;
      break;
    case (n = 5):
      n = 7;
      break;
  }
  return n;
}

export function skipsLaterCaseExpression(): number {
  let r = 0;
  switch (1) {
    default:
      r = 9;
      break;
    case 1:
      r = 1;
      break;
    case (([1] as unknown as string[]).join("-") as unknown as number):
      r = 2;
      break;
  }
  return r;
}

export function degradedCaseComparison(x: number): number {
  switch (x) {
    case (([1] as unknown as string[]).join("-") as unknown as number):
      return 1;
    default:
      return 2;
  }
}
