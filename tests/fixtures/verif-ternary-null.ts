export function constTrueNull(): boolean {
  return (true ? null : 5) === null;
}

export function constFalseNull(): boolean {
  return (false ? null : 5) === null;
}

export function constTrueUndef(): boolean {
  return (true ? undefined : 5) === undefined;
}

export function constFalseUndef(): boolean {
  return (false ? undefined : 5) === undefined;
}

export function pickNull(c: boolean): number | null {
  return c ? null : 5;
}

export function pickUndef(c: boolean): number | undefined {
  return c ? undefined : 5;
}

export function nullEqNull(c: boolean): boolean {
  return (c ? null : 5) === null;
}

export function nullNeNull(c: boolean): boolean {
  return (c ? null : 5) !== null;
}

export function undefEqUndef(c: boolean): boolean {
  return (c ? undefined : 5) === undefined;
}

export function undefNeUndef(c: boolean): boolean {
  return (c ? undefined : 5) !== undefined;
}

export function nullEqUndef(c: boolean): boolean {
  return (c ? null : 5) === undefined;
}

export function undefEqNull(c: boolean): boolean {
  return (c ? undefined : 5) === null;
}

export function arrVsUndefPick(c: boolean): number[] | undefined {
  return c ? [1] : undefined;
}

export function arrVsUndefEqUndef(c: boolean): boolean {
  return (c ? [1] : undefined) === undefined;
}

export function arrVsNullPick(c: boolean): number[] | null {
  return c ? [1] : null;
}

export function arrVsNullEqNull(c: boolean): boolean {
  return (c ? [1] : null) === null;
}

export function plainMerge(c: boolean): number {
  return c ? 1 : 2;
}

export function plainMergeEq(c: boolean): boolean {
  return (c ? 1 : 2) === 2;
}

export function plainObjMerge(c: boolean): number {
  return (c ? { a: 1 } : { a: 2 }).a;
}

export function nestedNull(c: boolean, d: boolean): boolean {
  return (c ? (d ? null : 5) : 7) === null;
}

export function nullVsUndefPick(c: boolean): null | undefined {
  return c ? null : undefined;
}

export function nullVsUndefEqUndef(c: boolean): boolean {
  return (c ? null : undefined) === undefined;
}

export function nullTruthy(c: boolean): boolean {
  return (c ? null : 5) ? true : false;
}

export function undefStrTruthy(c: boolean): boolean {
  return (c ? undefined : "x") ? true : false;
}

export function nullStrTruthy(c: boolean): boolean {
  return (c ? null : "x") ? true : false;
}

export function bothNull(c: boolean): null {
  return c ? null : null;
}

export function dualPick(c: boolean, d: boolean): number | null | undefined {
  return c ? (d ? null : 5) : undefined;
}

export function dualEqNull(c: boolean, d: boolean): boolean {
  return (c ? (d ? null : 5) : undefined) === null;
}

export function dualEqUndef(c: boolean, d: boolean): boolean {
  return (c ? (d ? null : 5) : undefined) === undefined;
}

export function dualNeNull(c: boolean, d: boolean): boolean {
  return (c ? (d ? null : 5) : undefined) !== null;
}

export function dualLooseEqNull(c: boolean, d: boolean): boolean {
  return (c ? (d ? null : 5) : undefined) == null;
}

export function dualTripleEqNull(c: boolean, d: boolean, e: boolean): boolean {
  return (c ? (d ? null : 5) : (e ? undefined : 7)) === null;
}

export function dualTripleEqUndef(c: boolean, d: boolean, e: boolean): boolean {
  return (c ? (d ? null : 5) : (e ? undefined : 7)) === undefined;
}
