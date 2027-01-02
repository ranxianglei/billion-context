/**
 * #10131 regression fixture — sync array callbacks propagate object-field
 * writes to the receiver's elements.
 * Translated by tests/verif-callback-object-write.test.ts.
 */

export function forEachDirectFieldWrite(): number {
  const items = [{ x: 1 }];
  items.forEach((it) => { it.x = 5; });
  return items[0]!.x;
}

export function forEachConditionalFieldWrite(c: boolean): number {
  const items = [{ x: 1 }];
  items.forEach((it) => { if (c) { it.x = 5; } });
  return items[0]!.x;
}

export function forEachNestedFieldWrite(): number {
  const items = [{ nested: { y: 1 } }];
  items.forEach((it) => { it.nested.y = 5; });
  return items[0]!.nested.y;
}

export function forEachUntouchedElementNotPolluted(): number {
  const items = [{ x: 1 }, { x: 2 }];
  items.forEach((it) => { if (it.x === 1) { it.x = 9; } });
  return items[0]!.x * 10 + items[1]!.x;
}

export function forEachReadOnlyUnchanged(): number {
  const items = [{ x: 3 }];
  items.forEach((it) => {
    if (it.x > 2) {
      return;
    }
  });
  return items[0]!.x;
}

export function mapCallbackFieldWrite(): number {
  const items = [{ x: 1 }];
  const out = items.map((it) => { it.x = 7; return it.x; });
  return items[0]!.x * 10 + out[0]!;
}

export function filterCallbackFieldWrite(): number {
  const items = [{ x: 1 }, { x: 2 }];
  const out = items.filter((it) => { it.x = it.x + 10; return true; });
  return out[0]!.x * 100 + items[1]!.x;
}

export function findCallbackFieldWrite(): number {
  const items = [{ x: 1 }, { x: 2 }];
  const found = items.find((it) => { it.x = 9; return it.x === 9; });
  return found!.x * 10 + items[0]!.x;
}

export function aliasReceiverFieldWrite(): number {
  const items = [{ x: 1 }];
  const alias = items;
  items.forEach((it) => { it.x = 5; });
  return alias[0]!.x;
}

export function aliasElementFieldWrite(): number {
  const items = [{ x: 1 }];
  const first = items[0]!;
  items.forEach((it) => { it.x = 5; });
  return first.x;
}

function applyFieldWrite(items: { x: number }[]): void {
  items.forEach((it) => { it.x = 5; });
}

export function helperCallbackFieldWrite(): number {
  const items = [{ x: 1 }];
  applyFieldWrite(items);
  return items[0]!.x;
}

export function forEachSymbolicLengthWrite(items: { x: number }[]): number {
  items.forEach((it) => { it.x = 5; });
  return items[0]!.x;
}

export function forEachCallbackParam(
  items: { x: number }[],
  cb: (it: { x: number }) => void,
): number {
  items.forEach(cb);
  return items[0]!.x;
}

export function forEachParamReassign(): number {
  const items = [{ x: 1 }];
  items.forEach((it) => { it = { x: 7 }; });
  return items[0]!.x;
}

export function forEachReassignThenField(): number {
  const items = [{ x: 1 }];
  items.forEach((it) => { it.x = 5; it = { x: 7 }; });
  return items[0]!.x;
}

export function filterParamReassign(): number {
  const items = [{ x: 1 }, { x: 2 }];
  const out = items.filter((it) => { it = { x: 7 }; return true; });
  return out[0]!.x * 10 + items[0]!.x;
}

export function mapParamReassign(): number {
  const items = [{ x: 1 }];
  const out = items.map((it) => { it = { x: 7 }; return it; });
  return out[0]!.x * 10 + items[0]!.x;
}

export function someUnvisitedElementWrite(): number {
  const items = [{ x: 1 }, { x: 2 }];
  items.some((it) => {
    if (it.x === 1) return true;
    it.x = 9;
    return false;
  });
  return items[1]!.x;
}

export function everyUnvisitedElementWrite(): number {
  const items = [{ x: 1 }, { x: 2 }];
  items.every((it) => {
    if (it.x === 1) return false;
    it.x = 9;
    return true;
  });
  return items[1]!.x;
}

export function findUnvisitedElementWrite(): number {
  const items = [{ x: 1 }, { x: 2 }];
  items.find((it) => {
    if (it.x === 1) return true;
    it.x = 9;
    return false;
  });
  return items[1]!.x;
}

export function findIndexUnvisitedElementWrite(): number {
  const items = [{ x: 1 }, { x: 2 }];
  items.findIndex((it) => {
    if (it.x === 1) return true;
    it.x = 9;
    return false;
  });
  return items[1]!.x;
}

export function findVisitedElementWrite(): number {
  const items = [{ x: 1 }, { x: 2 }];
  const found = items.find((it) => {
    it.x = it.x + 10;
    return it.x > 10;
  });
  return found!.x * 100 + items[0]!.x * 10 + items[1]!.x;
}

export function findSymbolicReachWrite(flag: boolean): number {
  const items = [{ x: 1 }, { x: 2 }];
  items.find((it) => {
    if (flag) return true;
    it.x = 9;
    return false;
  });
  return items[1]!.x;
}
