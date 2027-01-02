/**
 * #10111 regression fixture — Object.keys/values/entries enumeration must
 * honor the property presence map (branch-merged adds, delete).
 * Translated by tests/verif-object-enum.test.ts.
 */
export function conditionalAddLen(c: boolean): number {
  const o: { a: number; b?: number } = { a: 1 };
  if (c) o.b = 2;
  return Object.keys(o).length;
}

export function conditionalAddFirstKey(c: boolean): string {
  const o: { a: number; b?: number } = { a: 1 };
  if (c) o.b = 2;
  return Object.keys(o)[0];
}

export function conditionalAddValuesLen(c: boolean): number {
  const o: { a: number; b?: number } = { a: 1 };
  if (c) o.b = 2;
  return Object.values(o).length;
}

export function conditionalAddEntriesLen(c: boolean): number {
  const o: { a: number; b?: number } = { a: 1 };
  if (c) o.b = 2;
  return Object.entries(o).length;
}

export function deleteExistingLen(): number {
  const o: { a: number; b?: number } = { a: 1, b: 2 };
  delete o.b;
  return Object.keys(o).length;
}

export function deleteExistingValuesLen(): number {
  const o: { a: number; b?: number } = { a: 1, b: 2 };
  delete o.b;
  return Object.values(o).length;
}

export function conditionalDeleteLen(c: boolean): number {
  const o: { a: number; b?: number } = { a: 1, b: 2 };
  if (c) delete o.b;
  return Object.keys(o).length;
}

export function deleteThenReaddLen(): number {
  const o: { a: number; b?: number } = { a: 1, b: 2 };
  delete o.b;
  o.b = 5;
  return Object.keys(o).length;
}

export function deleteThenReaddValue(): number {
  const o: { a: number; b?: number } = { a: 1, b: 2 };
  delete o.b;
  o.b = 5;
  return Object.values(o)[1];
}

export function plainKeysLen(): number {
  return Object.keys({ a: 1, b: 2 }).length;
}

export function plainValuesSecond(): number {
  return Object.values({ a: 1, b: 2 })[1];
}

export function plainEntriesLen(): number {
  return Object.entries({ a: 1, b: 2 }).length;
}

export function overLimitKeys(a: boolean, b: boolean, c: boolean, d: boolean, e: boolean): string[] {
  const o: { a: number; b?: number; c?: number; d?: number; e?: number; f?: number } = { a: 1 };
  if (a) o.b = 2;
  if (b) o.c = 3;
  if (c) o.d = 4;
  if (d) o.e = 5;
  if (e) o.f = 6;
  return Object.keys(o);
}
