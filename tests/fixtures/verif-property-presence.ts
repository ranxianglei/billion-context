/**
 * #10192 regression fixture — object field presence conditions must survive
 * branch merges, spread copies and member/bracket reads. A field present only
 * under a branch condition reads as `undefined` on the other arm, so
 * `=== undefined`, `typeof` and truthiness follow the condition (JS oracle).
 */
export function isAbsent(c: boolean): boolean {
  const o = c ? { a: "x" } : {};
  return o.a === undefined;
}

export function isPresent(c: boolean): boolean {
  const o = c ? { a: "x" } : {};
  return o.a !== undefined;
}

export function typeofAbsent(c: boolean): boolean {
  const o = c ? { a: "x" } : {};
  return typeof o.a === "undefined";
}

export function truthyField(c: boolean): boolean {
  const o = c ? { a: "x" } : {};
  return !!o.a;
}

export function inOperator(c: boolean): boolean {
  const o = c ? { a: "x" } : {};
  return "a" in o;
}

export function bracketAbsent(c: boolean): boolean {
  const o = c ? { a: "x" } : {};
  return o["a"] === undefined;
}

export function spreadAbsent(c: boolean): boolean {
  const o = { ...(c ? { a: "x" } : {}) };
  return o.a === undefined;
}

export function spreadPresent(c: boolean): boolean {
  const o = { ...(c ? { a: "x" } : {}) };
  return o.a !== undefined;
}

export function spreadTypeof(c: boolean): boolean {
  const o = { ...(c ? { a: "x" } : {}) };
  return typeof o.a === "undefined";
}

export function spreadValue(c: boolean): boolean {
  const o = { ...(c ? { a: "x" } : {}) };
  return o.a === "x";
}

export function spreadOverwrite(c: boolean): boolean {
  const o = { ...(c ? { a: "x" } : {}), a: "y" };
  return o.a === "y";
}

export function bothArmsPresent(c: boolean): boolean {
  const o = c ? { a: "x" } : { a: "y" };
  return o.a === "x";
}

export function objectFieldAbsent(c: boolean): boolean {
  const o = c ? { a: { v: 1 } } : {};
  return o.a === undefined;
}

export function objectFieldPresent(c: boolean): boolean {
  const o = c ? { a: { v: 1 } } : {};
  return o.a !== undefined;
}

export function objectFieldTypeof(c: boolean): boolean {
  const o = c ? { a: { v: 1 } } : {};
  return typeof o.a === "undefined";
}

export function objectFieldTruthy(c: boolean): boolean {
  const o = c ? { a: { v: 1 } } : {};
  return !!o.a;
}

export function nestedFieldGuard(c: boolean): boolean {
  const o = c ? { a: { v: 1 } } : {};
  return o.a === undefined ? true : o.a.v === 1;
}

export function arrayFieldAbsent(c: boolean): boolean {
  const o = c ? { xs: [1, 2] } : {};
  return o.xs === undefined;
}

export function arrayFieldGuard(c: boolean): boolean {
  const o = c ? { xs: [1, 2] } : {};
  const xs = o.xs;
  return xs !== undefined && xs.length === 2;
}
