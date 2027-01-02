/**
 * #10195 regression fixture — static member reads must honor symbolic-key
 * bindings (`o[k] = v; return o.a`) and degrade loudly when the merged
 * value shape cannot be represented exactly.
 * Translated by tests/verif-symbolic-key-read.test.ts.
 */

export function symKeyWriteStaticRead(k: string, v: string): string {
  const o: Record<string, string> = {};
  o[k] = v;
  return o.a;
}

export function symKeyWriteStaticReadOther(k: string, v: string): string {
  const o: Record<string, string> = {};
  o[k] = v;
  return o.b;
}

export function symKeyWriteStaticReadUndefCheck(k: string): boolean {
  const o: Record<string, string> = {};
  o[k] = "v";
  return o.a === undefined;
}

export function symKeyWriteStaticReadValue(k: string): string {
  const o: Record<string, string> = {};
  o[k] = "v";
  if (k === "a") return o.a;
  return "none";
}

export function symKeyWriteTwoKeysRead(k1: string, k2: string, v: string, w: string): string {
  const o: Record<string, string> = {};
  o[k1] = v;
  o[k2] = w;
  return o.a;
}

export function symKeyWriteOverwriteBase(k: string, v: string): string {
  const o: Record<string, string> = { a: "base" };
  o[k] = v;
  return o.a;
}

export function symKeyWriteConstKeyControl(): string {
  const o: Record<string, string> = {};
  o["a"] = "v";
  return o.a;
}

export function symKeyWriteNoSymFieldsControl(): string {
  const o: Record<string, string> = { a: "x" };
  return o.a;
}

export function symKeyWriteTaggedValue(k: string, c: boolean): boolean {
  const v: string | undefined = c ? "x" : undefined;
  const o: Record<string, string | undefined> = {};
  o[k] = v;
  return o.a === undefined;
}

export function symKeyWriteMixedKind(k: string): string {
  const o: Record<string, unknown> = { a: "base" };
  o[k] = 42;
  return o.a as string;
}

export function symKeyWriteObjectValue(k: string): unknown {
  const o: Record<string, unknown> = {};
  o[k] = { x: 1 };
  return o.a;
}

export function symKeyWriteNullValue(k: string): unknown {
  const o: Record<string, unknown> = {};
  o[k] = null;
  return o.a;
}

export function symKeyConcreteWriteAfterSymbolic(k: string, v: string, w: string): string {
  const o: Record<string, string> = {};
  o[k] = v;
  o.a = w;
  return o.a;
}

export function symKeyConcreteWriteOtherRead(k: string, v: string, w: string): string | undefined {
  const o: Record<string, string> = {};
  o[k] = v;
  o.a = w;
  return o.b;
}

export function symKeyDeleteAfterSymbolic(k: string, v: string): string | undefined {
  const o: Record<string, string | undefined> = {};
  o[k] = v;
  delete o.a;
  return o.a;
}

export function symKeyDeleteOtherRead(k: string, v: string): string | undefined {
  const o: Record<string, string | undefined> = {};
  o[k] = v;
  delete o.a;
  return o.b;
}

export function symKeyTwoSymbolicConcreteWrite(
  k1: string,
  k2: string,
  v: string,
  w: string,
  z: string,
): string {
  const o: Record<string, string> = {};
  o[k1] = v;
  o[k2] = w;
  o.a = z;
  return o.a;
}

export function symKeyConstKeyWriteAfterSymbolic(k: string, v: string, w: string): string | undefined {
  const o: Record<string, string> = {};
  o[k] = v;
  o["a"] = w;
  return o.b;
}

export function symKeyConstKeyWriteReadWritten(k: string, v: string, w: string): string {
  const o: Record<string, string> = {};
  o[k] = v;
  o["a"] = w;
  return o.a;
}

export function symKeySymbolicDeleteAfterSymbolic(k1: string, k2: string, v: string): string | undefined {
  const o: Record<string, string | undefined> = {};
  o[k1] = v;
  delete o[k2];
  return o.a;
}
