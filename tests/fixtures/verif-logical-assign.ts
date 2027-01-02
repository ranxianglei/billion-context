export function orAssign(x: number, y: number): number {
  let v: number = x;
  v ||= y;
  return v;
}

export function andAssign(x: number, y: number): number {
  let v: number = x;
  v &&= y;
  return v;
}

export function nullishAssign(x: number, y: number): number {
  let v: number = x;
  v ??= y;
  return v;
}

export function orAssignLazy(x: number): number {
  let calls = 0;
  let v: number = x;
  v ||= (calls = 9);
  return calls;
}

export function andAssignLazy(x: number): number {
  let calls = 0;
  let v: number = x;
  v &&= (calls = 9);
  return calls;
}

export function nullishAssignLazy(x: number): number {
  let calls = 0;
  let v: number = x;
  v ??= (calls = 9);
  return calls;
}

export function propNullishAssign(x: number, y: number): number {
  const box = { a: x };
  box.a ??= y;
  return box.a;
}

export function nullishAssignString(s: string, d: string): string {
  let v: string = s;
  v ??= d;
  return v;
}

export function nullishAssignObj(o: { a: number }, d: { a: number }): { a: number } {
  let v: { a: number } = o;
  v ??= d;
  return v;
}

export function orAssignImpure(x: number, y: number): number {
  let calls = 0;
  let v: number = x;
  v ||= (calls = y);
  return calls;
}

export function andAssignImpure(x: number, y: number): number {
  let calls = 0;
  let v: number = x;
  v &&= (calls = y);
  return calls;
}

export function nullishAssignImpure(x: number, y: number): number {
  let calls = 0;
  let v: number = x;
  v ??= (calls = y);
  return calls;
}
