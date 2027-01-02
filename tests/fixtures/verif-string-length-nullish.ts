/**
 * #10240 regression fixture — verif string `.length` / `?.length` must honor
 * conditional null/undefined absence tags (nullUnder/undefUnder) instead of
 * folding the payload length constant. Translated by
 * tests/verif-string-length-nullish.test.ts.
 */
export function branchStrNullLength(c: boolean): number {
  let s: string | null = "ab";
  if (c) s = null;
  return (s as string).length;
}

export function branchStrNullOptLength(c: boolean): number | undefined {
  let s: string | null = "ab";
  if (c) s = null;
  return s?.length;
}

export function branchStrUndefLength(c: boolean): number {
  let s: string | undefined = "abc";
  if (c) s = undefined;
  return (s as string).length;
}

export function branchStrUndefOptLength(c: boolean): number | undefined {
  let s: string | undefined = "abc";
  if (c) s = undefined;
  return s?.length;
}

export function paramStrNullLength(s: string | null): number {
  return (s as string).length;
}

export function paramStrNullOptLength(s: string | null): number | undefined {
  return s?.length;
}

export function paramStrLength(s: string): number {
  return s.length;
}

export function guardedStrNullLength(r: string | null): boolean {
  return r !== null && (r as string).length > 0;
}

export function constStrLength(): number {
  const s = "abc";
  return s.length;
}

export function constStrOptLength(): number | undefined {
  const s: string | null = "abc";
  return s?.length;
}

export function definiteNullOptLength(): number | undefined {
  const s = null as string | null;
  return s?.length;
}
