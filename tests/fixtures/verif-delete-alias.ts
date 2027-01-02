/**
 * #10187 regression fixture — `delete` must propagate through alias bindings.
 * Translated by tests/verif-delete-alias.test.ts.
 */
export function deleteMemberThroughAlias(): number {
  const o: { a?: number } = { a: 1 };
  const c = o;
  delete c.a;
  return o.a === undefined ? 1 : 2;
}

export function deleteMemberOnOriginalThroughAlias(): number {
  const o: { m1?: string } = { m1: "a" };
  const c = o;
  delete o.m1;
  return c.m1 === undefined ? 1 : 2;
}

export function deleteElementThroughAlias(): number {
  const o: { k?: number } = { k: 1 };
  const c = o;
  delete o["k"];
  return c["k"] === undefined ? 1 : 2;
}

export function deleteChainedAlias(): number {
  const o: { a?: number } = { a: 1 };
  const c1 = o;
  const c2 = c1;
  delete c2.a;
  return o.a === undefined ? 1 : 2;
}

export function deleteMemberInContainer(): number {
  const o: { a?: number } = { a: 1 };
  const box = { o };
  delete o.a;
  return box.o.a === undefined ? 1 : 2;
}

export function deleteMemberInArraySlot(): number {
  const o: { a?: number } = { a: 1 };
  const arr = [o];
  delete o.a;
  return arr[0].a === undefined ? 1 : 2;
}

export function deleteMemberIndependentCopy(): number {
  const o: { a?: number } = { a: 1 };
  const copy = { ...o };
  delete o.a;
  return copy.a === undefined ? 0 : 1;
}

export function conditionalDeleteAlias(c: boolean): number {
  const o: { a?: number; b?: number } = { a: 1, b: 2 };
  const alias = o;
  if (c) delete o.a;
  return alias.a === undefined ? 1 : 2;
}

export function deleteSymbolicKeyAlias(k: string): number {
  const o: Record<string, number | undefined> = { a: 1, b: 2 };
  const c = o;
  delete o[k];
  const seenOnOriginal = o.a === undefined ? 1 : 0;
  const seenOnAlias = c.a === undefined ? 1 : 0;
  return seenOnOriginal * 10 + seenOnAlias;
}

export function deleteScratchAliasShape(): number {
  const byRef: Record<string, string> = { m1: "a", m2: "b" };
  const scratch: { byRef: Record<string, string> } = { byRef };
  const current = "m1";
  delete byRef[current];
  return scratch.byRef["m1"] === undefined ? 1 : 2;
}

export function deleteMapFieldAliasShape(): number {
  const map: { byRaw: Record<string, string>; byRef: Record<string, string> } = {
    byRaw: { r1: "m1" },
    byRef: { m1: "r1" },
  };
  const byRef = map.byRef;
  delete byRef["m1"];
  return map.byRef["m1"] === undefined ? 1 : 2;
}
