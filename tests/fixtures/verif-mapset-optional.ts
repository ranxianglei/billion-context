/**
 * #10255 regression fixture — optional calls on Map/Set receivers.
 * Translated by tests/verif-mapset-optional.test.ts.
 *
 * Nullable receivers are built with a guard branch (`let m; if (c) m = ...;
 * else m = null;`) so the absence is carried as a branch-merge tag that both
 * the pristine verif baseline and the dept evaluator represent.
 */
export function mapGetConst(): number {
  const m = new Map<string, number>([["a", 5]]);
  return m?.get("a") ?? -1;
}

export function mapHasPresentConst(): boolean {
  const m = new Map<string, number>([["a", 5]]);
  return m?.has("a") ?? false;
}

export function mapHasMissingConst(): boolean {
  const m = new Map<string, number>([["a", 5]]);
  return m?.has("b") ?? true;
}

export function setHasPresentConst(): boolean {
  const s = new Set<string>(["a"]);
  return s?.has("a") ?? false;
}

export function setHasMissingConst(): boolean {
  const s = new Set<string>(["a"]);
  return s?.has("b") ?? true;
}

export function mapGetLiteralReceiver(): number | undefined {
  return new Map<string, number>([["a", 5]])?.get("a");
}

export function mapGetNullable(cond: boolean): number {
  let m: Map<string, number> | null;
  if (cond) m = new Map<string, number>([["a", 5]]);
  else m = null;
  return m?.get("a") ?? -1;
}

export function mapGetNullableNoFallback(cond: boolean): number | undefined {
  let m: Map<string, number> | null;
  if (cond) m = new Map<string, number>([["a", 5]]);
  else m = null;
  const v = m?.get("a");
  return v;
}

export function mapGetNullableGuard(cond: boolean): number {
  let m: Map<string, number> | null;
  if (cond) m = new Map<string, number>([["a", 5]]);
  else m = null;
  const v = m?.get("a");
  return v === undefined ? -1 : v;
}

export function setHasNullable(cond: boolean): boolean {
  let s: Set<string> | null;
  if (cond) s = new Set<string>(["a"]);
  else s = null;
  return s?.has("a") ?? false;
}

export function setHasNullableMissFallback(cond: boolean): boolean {
  let s: Set<string> | null;
  if (cond) s = new Set<string>(["a"]);
  else s = null;
  return s?.has("b") ?? true;
}

export function setHasNullableMissGuard(cond: boolean): boolean {
  let s: Set<string> | null;
  if (cond) s = new Set<string>(["a"]);
  else s = null;
  const v = s?.has("b");
  return v === undefined ? true : v;
}

export function mapSetOptionalPresent(): number {
  const m = new Map<string, number>();
  m?.set("a", 7);
  return m.get("a") ?? -1;
}

export function mapSetOptionalNullable(cond: boolean): number {
  let m: Map<string, number> | null;
  if (cond) m = new Map<string, number>();
  else m = null;
  m?.set("a", 7);
  return m?.get("a") ?? -1;
}

export function mapSetOptionalNullableGuard(cond: boolean): number {
  let m: Map<string, number> | null;
  if (cond) m = new Map<string, number>();
  else m = null;
  m?.set("a", 7);
  const v = m?.get("a");
  return v === undefined ? -1 : v;
}

export function setAddOptionalPresent(): boolean {
  const s = new Set<string>();
  s?.add("x");
  return s.has("x");
}

export function mapSetOptionalMemberFieldRead(cond: boolean): number {
  let m: Map<string, number> | null;
  if (cond) m = new Map<string, number>();
  else m = null;
  const o = { m, k: 1 };
  o.m?.set("a", 7);
  return o.k;
}

export function mapSetOptionalMemberReadBack(cond: boolean): number {
  let m: Map<string, number> | null;
  if (cond) m = new Map<string, number>();
  else m = null;
  const o = { m, k: 1 };
  o.m?.set("a", 7);
  return o.m?.get("a") ?? -1;
}

export function mapSetOptionalMemberReadBackGuard(cond: boolean): number {
  let m: Map<string, number> | null;
  if (cond) m = new Map<string, number>();
  else m = null;
  const o = { m, k: 1 };
  o.m?.set("a", 7);
  const v = o.m?.get("a");
  return v === undefined ? -1 : v;
}

export function mapSetMemberPresentFieldRead(): number {
  const o = { m: new Map<string, number>(), k: 1 };
  o.m.set("a", 7);
  return o.k;
}
