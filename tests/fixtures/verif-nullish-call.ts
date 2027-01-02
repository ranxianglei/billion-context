/**
 * #10254 regression fixture — verif receiver method calls must honor
 * conditional null/undefined absence tags (nullUnder/undefUnder) on the
 * receiver. Translated by tests/verif-nullish-call.test.ts.
 */
export function branchStrNullOpt(c: boolean): boolean | undefined {
  let s: string | null = "ab";
  if (c) s = null;
  return s?.startsWith("a");
}

export function branchStrNullPlain(c: boolean): boolean {
  let s: string | null = "ab";
  if (c) s = null;
  return (s as string).startsWith("a");
}

export function branchStrUndefOpt(c: boolean): string | undefined {
  let s: string | undefined = "ab";
  if (c) s = undefined;
  return s?.trim();
}

export function branchStrUndefPlain(c: boolean): string {
  let s: string | undefined = "ab";
  if (c) s = undefined;
  return (s as string).trim();
}

export function branchArrNullOpt(c: boolean): string | undefined {
  let a: string[] | null = ["a", "b"];
  if (c) a = null;
  return a?.join("-");
}

export function branchArrNullPlain(c: boolean): string {
  let a: string[] | null = ["a", "b"];
  if (c) a = null;
  return (a as string[]).join("-");
}

export function branchArrUndefOpt(c: boolean): boolean | undefined {
  let a: string[] | undefined = ["a", "b"];
  if (c) a = undefined;
  return a?.includes("a");
}

export function branchArrUndefPlain(c: boolean): boolean {
  let a: string[] | undefined = ["a", "b"];
  if (c) a = undefined;
  return (a as string[]).includes("a");
}

export function branchObjNullOpt(c: boolean): boolean | undefined {
  let o: { ping(): boolean } | null = { ping: () => true };
  if (c) o = null;
  return o?.ping();
}

export function branchObjNullPlain(c: boolean): boolean {
  let o: { ping(): boolean } | null = { ping: () => true };
  if (c) o = null;
  return (o as { ping(): boolean }).ping();
}

export function paramStrOpt(s: string | null): boolean | undefined {
  return s?.startsWith("a");
}

export function paramStrPlain(s: string | null): boolean {
  return (s as string).startsWith("a");
}

export function paramArrOpt(a: string[] | null): string | undefined {
  return a?.join("-");
}

export function paramArrPlain(a: string[] | null): string {
  return (a as string[]).join("-");
}

export function constNullOpt(): boolean | undefined {
  const s = null as string | null;
  return s?.startsWith("a");
}

export function constNullPlain(): boolean {
  const s = null as string | null;
  return (s as string).startsWith("a");
}

export function definiteStrOpt(): boolean | undefined {
  const s = "ab";
  return s?.startsWith("a");
}

export function definiteStrPlain(): boolean {
  const s = "ab";
  return s.startsWith("a");
}

export function definiteArrOpt(): string | undefined {
  const a = ["a", "b"];
  return a?.join("-");
}

export function definiteArrPlain(): string {
  const a = ["a", "b"];
  return a.join("-");
}

export function definiteObjOpt(): boolean | undefined {
  const o = { ping: () => true };
  return o?.ping();
}
