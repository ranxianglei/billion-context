/**
 * #10241 regression fixture — verif String() with conditional nullish tags.
 * Translated by tests/verif-string-nullish-tag.test.ts.
 */
export function branchStrUndefIf(c: boolean): string {
  let x: string | undefined = "a";
  if (c) x = undefined;
  return String(x);
}

export function branchStrNullIf(c: boolean): string {
  let x: string | null = "a";
  if (c) x = null;
  return String(x);
}

export function branchStrUndefTern(c: boolean): string {
  const x: string | undefined = c ? "a" : undefined;
  return String(x);
}

export function branchNumUndefIf(c: boolean): string {
  let x: number | undefined = 7;
  if (c) x = undefined;
  return String(x);
}

export function branchNumNullIf(c: boolean): string {
  let x: number | null = 7;
  if (c) x = null;
  return String(x);
}

export function branchBoolUndefIf(c: boolean): string {
  let x: boolean | undefined = true;
  if (c) x = undefined;
  return String(x);
}

export function branchBoolNullIf(c: boolean): string {
  let x: boolean | null = false;
  if (c) x = null;
  return String(x);
}

export function constNull(): string {
  return String(null);
}

export function constUndefined(): string {
  return String(undefined);
}

export function constTrue(): string {
  return String(true);
}

export function constFalse(): string {
  return String(false);
}

export function constPositiveInt(): string {
  return String(42);
}

export function constNegativeDecimal(): string {
  return String(-2.5);
}

export function constString(): string {
  return String("hi");
}

export function noArg(): string {
  return String();
}

export function paramString(x: string): string {
  return String(x);
}

export function paramBool(x: boolean): string {
  return String(x);
}

export function paramNum(x: number): string {
  return String(x);
}

export function taggedObjectNull(c: boolean): string {
  let o: { a: number } | null = { a: 1 };
  if (c) o = null;
  return String(o);
}

export function taggedArrayUndef(c: boolean): string {
  let a: number[] | undefined = [1, 2];
  if (c) a = undefined;
  return String(a);
}
