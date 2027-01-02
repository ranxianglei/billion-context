/**
 * #10232 regression fixture — unsupported lvalue writes must degrade loudly.
 * Translated by tests/verif-length-write.test.ts.
 */

export function truncateArrayLength(): number {
  const a = [10, 20, 30];
  a.length = 1;
  return a.length;
}

export function truncateDropsTail(): number {
  const a = [10, 20, 30];
  a.length = 1;
  return a[1] === undefined ? 1 : 0;
}

export function extendArrayLength(): number {
  const a = [1, 2];
  a.length = 4;
  return a.length;
}

export function extendCreatesHoles(): number {
  const a = [1, 2];
  a.length = 4;
  return a[2] === undefined && a[3] === undefined ? 1 : 0;
}

export function writeSymbolicLength(a: number[], n: number): number {
  a.length = n;
  return a.length;
}

export function writeStringLength(): number {
  const s = "abc";
  (s as unknown as { length: number }).length = 1;
  return s.length;
}

export function writeNumberProperty(): number {
  const n = 7;
  (n as unknown as { extra: number }).extra = 1;
  return n;
}

export function writeBooleanProperty(): number {
  const b = true;
  (b as unknown as { extra: number }).extra = 1;
  return b ? 1 : 0;
}

export function writeNullishProperty(): number {
  const x: { extra: number } | null = null;
  (x as unknown as { extra: number }).extra = 1;
  return x === null ? 1 : 0;
}

export function writeOpaqueProperty(u: unknown): number {
  (u as unknown as { extra: number }).extra = 1;
  return 1;
}

export function writeArrayElement(): number {
  const a = [10, 20, 30];
  a[0] = 5;
  return a[0] as number;
}

export function writeArrayElementLength(): number {
  const a = [10, 20, 30];
  a[0] = 5;
  return a.length;
}

export function writeObjectField(): number {
  const o = { x: 1 };
  o.x = 9;
  return o.x;
}
