export function condNullTernary(c: boolean): number {
  let x: number | null = 5;
  if (c) x = null;
  return x ? 1 : 0;
}

export function condUndefTernary(c: boolean): number {
  let x: number | undefined = 5;
  if (c) x = undefined;
  return x ? 1 : 0;
}

export function condNullNot(c: boolean): boolean {
  let x: number | null = 5;
  if (c) x = null;
  return !x;
}

export function condUndefNot(c: boolean): boolean {
  let x: string | undefined = "s";
  if (c) x = undefined;
  return !x;
}

export function condNullOr(c: boolean): number {
  let x: number | null = 5;
  if (c) x = null;
  return x || 2;
}

export function condUndefOr(c: boolean): number {
  let x: number | undefined = 5;
  if (c) x = undefined;
  return x || 2;
}

export function condNullAnd(c: boolean): boolean {
  let x: number | null = 5;
  if (c) x = null;
  return x && 2 ? true : false;
}

export function condUndefAnd(c: boolean): boolean {
  let x: number | undefined = 5;
  if (c) x = undefined;
  return x && 2 ? true : false;
}

export function condNullBoolTernary(c: boolean, b: boolean): number {
  let x: boolean | null = b;
  if (c) x = null;
  return x ? 1 : 0;
}

export function condUndefNumTernary(c: boolean, n: number): number {
  let x: number | undefined = n;
  if (c) x = undefined;
  return x ? 1 : 0;
}

export function condNullStrTernary(c: boolean, s: string): number {
  let x: string | null = s;
  if (c) x = null;
  return x ? 1 : 0;
}

export function condObjTernary(c: boolean): number {
  let o: { a: number } | null = { a: 1 };
  if (c) o = null;
  return o ? 1 : 0;
}

export function condArrTernary(c: boolean): number {
  let a: number[] | null = [1];
  if (c) a = null;
  return a ? 1 : 0;
}

export function condZeroTernary(c: boolean): number {
  let x: number | null = 0;
  if (c) x = null;
  return x ? 1 : 0;
}

export function condNullOrBool(c: boolean): boolean {
  let x: number | null = 5;
  if (c) x = null;
  return (x || 2) === 2;
}

export function defNullTernary(): number {
  const x = null;
  return x ? 1 : 0;
}

export function defUndefTernary(): number {
  const x = undefined;
  return x ? 1 : 0;
}

export function defZeroTernary(): number {
  const x = 0;
  return x ? 1 : 0;
}

export function defEmptyStrTernary(): number {
  const x = "";
  return x ? 1 : 0;
}

export function defFalseTernary(): number {
  const x = false;
  return x ? 1 : 0;
}

export function defObjTernary(): number {
  const x = { a: 1 };
  return x ? 1 : 0;
}

export function defArrTernary(): number {
  const x = [1];
  return x ? 1 : 0;
}

export function defNumTernary(): number {
  const x = 7;
  return x ? 1 : 0;
}

export function defStrTernary(): number {
  const x = "s";
  return x ? 1 : 0;
}

export function defTrueTernary(): number {
  const x = true;
  return x ? 1 : 0;
}

export function defNullNot(): boolean {
  const x = null;
  return !x;
}

export function defZeroNot(): boolean {
  const x = 0;
  return !x;
}

export function defEmptyStrNot(): boolean {
  const x = "";
  return !x;
}

export function defFalseNot(): boolean {
  const x = false;
  return !x;
}

export function defObjNot(): boolean {
  const x = { a: 1 };
  return !x;
}

export function defZeroOr(): number {
  const x = 0;
  return x || 2;
}

export function defEmptyStrOr(): string {
  const x = "";
  return x || "f";
}

export function defFalseOr(): boolean {
  const x = false;
  return x || true;
}

export function defObjOrTernary(): number {
  const x = { a: 1 };
  return x || 2 ? 1 : 0;
}

export function defZeroAnd(): boolean {
  const x = 0;
  return x && 2 ? true : false;
}

export function defObjAnd(): boolean {
  const x = { a: 1 };
  return x && 2 ? true : false;
}

export function notUnknown(x: unknown): boolean {
  return !x;
}

export function orUnknown(x: unknown): unknown {
  return x || 2;
}

export function andUnknown(x: unknown): boolean {
  return x && 2 ? true : false;
}
