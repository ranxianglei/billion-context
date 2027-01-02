/**
 * #9846 regression fixture — concrete Map/Set cases translated by
 * tests/verif-map-set.test.ts. Concrete literals let the symbolic term fold
 * to a constant so the judge needs no SMT solver; every model result is
 * compared against the real JS replay of these functions.
 */
export function mapSetOverwrite(): string {
  const m = new Map();
  m.set("a", "one");
  m.set("a", "two");
  return (m.get("a") as string | undefined) ?? "none";
}

export function mapSetOverwriteSize(): number {
  const m = new Map();
  m.set("a", "one");
  m.set("a", "two");
  return m.size;
}

export function mapSetOverwriteThenNew(): string {
  const m = new Map();
  m.set("a", "one");
  m.set("a", "two");
  m.set("b", "three");
  return (m.get("a") as string | undefined) ?? "none";
}

export function mapSetDistinctKeys(): string {
  const m = new Map();
  m.set("a", "one");
  m.set("b", "two");
  return (m.get("b") as string | undefined) ?? "none";
}

export function mapSetMissingKey(): string {
  const m = new Map();
  m.set("a", "one");
  return (m.get("b") as string | undefined) ?? "none";
}

export function setAddDedupSize(): number {
  const s = new Set();
  s.add("x");
  s.add("x");
  s.add("y");
  return s.size;
}
