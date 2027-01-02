export function branchForEach(c: boolean): number {
  let s = 0;
  const a = [1, 2, 3];
  if (c) {
    a.forEach((v) => { s += v; });
  }
  return s;
}

export function topForEach(): number {
  let s = 0;
  const a = [1, 2, 3];
  a.forEach((v) => { s += v; });
  return s;
}

export function branchForEachWithIndex(c: boolean): number {
  let s = 0;
  const a = [1, 2, 3];
  if (c) {
    a.forEach((v, i) => { s += v + i; });
  }
  return s;
}

export function ifElseForEach(c: boolean): number {
  let s = 0;
  const a = [1, 2, 3];
  if (c) {
    a.forEach((v) => { s += v; });
  } else {
    a.forEach((v) => { s += v * 10; });
  }
  return s;
}

export function branchWriteBeforeForEach(c: boolean): number {
  let s = 0;
  const a = [1, 2, 3];
  if (c) {
    s = 10;
    a.forEach((v) => { s += v; });
  }
  return s;
}

export function namedCallbackBranch(c: boolean): number {
  let s = 0;
  const a = [1, 2, 3];
  const add = (v: number): void => { s += v; };
  if (c) {
    a.forEach(add);
  }
  return s;
}

export function branchDefinedCallback(c: boolean): number {
  let s = 0;
  const a = [1, 2, 3];
  if (c) {
    const add = (v: number): void => { s += v; };
    a.forEach(add);
  }
  return s;
}

export function nestedForEachBranch(c: boolean): number {
  let s = 0;
  const a = [1, 2];
  const b = [10, 20];
  if (c) {
    a.forEach((v) => { b.forEach((w) => { s += v + w; }); });
  }
  return s;
}

export function branchLocalCallback(c: boolean): number {
  const a = [1, 2, 3];
  let out = 0;
  if (c) {
    let local = 0;
    a.forEach((v) => { local += v; });
    out = local;
  }
  return out;
}

export function callbackLocalNotCaptured(c: boolean): number {
  let s = 0;
  const a = [1, 2, 3];
  if (c) {
    a.forEach((v) => {
      const local = v * 10;
      s += local;
    });
  }
  return s;
}

export function outerLocalUntouched(c: boolean): number {
  let s = 0;
  const local = 7;
  const a = [1, 2, 3];
  if (c) {
    a.forEach((v) => { s += v; });
  }
  return s + local;
}

export function branchMapPick(c: boolean): number {
  const a = [1, 2, 3];
  let s = 0;
  if (c) {
    const b = a.map((v) => v * 2);
    s = b[2] ?? 0;
  }
  return s;
}

export function branchMapWithWrite(c: boolean): number {
  let s = 0;
  const a = [1, 2, 3];
  if (c) {
    a.map((v) => { s += v; return v; });
  }
  return s;
}

export function branchEvery(c: boolean): boolean {
  const a = [2, 4, 6];
  let ok = false;
  if (c) {
    ok = a.every((v) => v % 2 === 0);
  }
  return ok;
}

export function branchFilterLength(c: boolean): number {
  const a = [1, 2, 3, 4];
  let n = 0;
  if (c) {
    n = a.filter((v) => v > 2).length;
  }
  return n;
}

export function branchCallbackConditional(c: boolean, d: boolean): number {
  let s = 0;
  const a = [1, 2, 3];
  if (c) {
    a.forEach((v) => { if (d) { s += v; } });
  }
  return s;
}

export function unknownCallback(x: unknown): number {
  let s = 0;
  const a = [1, 2, 3];
  a.forEach(x as (v: number) => void);
  return s;
}

export function unknownCallbackInBranch(c: boolean, x: unknown): number {
  let s = 0;
  const a = [1, 2, 3];
  if (c) {
    a.forEach(x as (v: number) => void);
  }
  return s;
}
