// Fixtures for #10190 — block-scoped let/const shadowing in verif/symbolic.ts.
// Every function is a JS oracle: the real runtime result is asserted in the
// test and mirrored against the symbolic translator's folded return value.

export function blockShadowRestore(): number {
  let x = 1;
  if (true) {
    let x = 2;
    x = x + 1;
  }
  return x;
}

export function blockShadowSymbolic(flag: boolean): number {
  let x = 1;
  if (flag) {
    let x = 2;
    x = x + 1;
  }
  return x;
}

export function blockShadowThenOuterMutation(): number {
  let x = 1;
  {
    let x = 2;
    x = x + 1;
  }
  x = x + 1;
  return x;
}

export function assignmentToOuterUpdates(): number {
  let x = 1;
  {
    x = 5;
  }
  return x;
}

export function nestedBlockShadowRestore(): number {
  let x = 1;
  {
    let x = 2;
    x = x + 10;
    {
      let x = 3;
      x = x + 100;
    }
    x = x + 1;
  }
  return x;
}

export function nestedOuterAssignment(): number {
  let x = 1;
  {
    let y = 2;
    {
      x = x + y;
    }
  }
  return x;
}

export function forHeadShadowRestore(): number {
  let i = 10;
  for (let i = 0; i < 3; i++) {
    // empty body — only the loop head binding is under test
  }
  return i;
}

export function forOfHeadShadowRestore(): number {
  let x = 1;
  for (const x of [2, 3]) {
    // empty body — only the loop head binding is under test
  }
  return x;
}
