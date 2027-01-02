/**
 * #10186 regression fixture — object keys with numeric / non-string indices.
 * JS ToPropertyKey: obj[1] = 10 is obj["1"] = 10 (Number→String), so numeric
 * constant keys read/write the string field exactly and enumerate through
 * Object.keys/values. Symbolic numeric keys and non-string/non-number keys
 * (bool/null/undefined) have no exact model and must degrade loudly.
 * Translated by tests/verif-object-numeric-key.test.ts.
 */
export function writeReadNumericKey(): number {
  const o: Record<number, number> = {};
  o[1] = 10;
  o[2] = 20;
  return o[2];
}

export function numericKeyObjectKeysLen(): number {
  const o: Record<number, number> = {};
  o[1] = 10;
  o[2] = 20;
  return Object.keys(o).length;
}

export function numericKeyObjectKeysFirst(): string {
  const o: Record<number, number> = {};
  o[1] = 10;
  return Object.keys(o)[0];
}

export function numericKeyObjectValuesSecond(): number {
  const o: Record<number, number> = {};
  o[1] = 10;
  o[2] = 20;
  return Object.values(o)[1];
}

export function numericWrittenStringRead(): number {
  const o: Record<number, number> = {};
  o[1] = 10;
  return o["1"];
}

export function stringWrittenNumericRead(): number {
  const o: Record<string, number> = {};
  o["1"] = 10;
  return o[1];
}

export function zeroKeyRead(): number {
  const o: Record<number, number> = {};
  o[0] = 3;
  return o[0];
}

export function negativeKeyRead(): number {
  const o: Record<number, number> = {};
  o[-1] = 5;
  return o[-1];
}

export function fractionalKeyRead(): number {
  const o: Record<number, number> = {};
  o[1.5] = 7;
  return o[1.5];
}

export function symbolicNumericKeyRead(k: number): number {
  const o: Record<number, number> = {};
  o[1] = 10;
  return o[k];
}

export function symbolicNumericKeyWrite(k: number): number {
  const o: Record<number, number> = {};
  o[k] = 5;
  return o[1] ?? 0;
}

export function booleanKeyRead(o: Record<string, number>): number {
  return o[true as unknown as string];
}

export function nullKeyWrite(): number {
  const o: Record<string, number> = {};
  o[null as unknown as string] = 1;
  return Object.keys(o).length;
}

export function undefinedKeyRead(o: Record<string, number>): number {
  return o[undefined as unknown as string];
}

export function stringKeyWriteRead(): number {
  const o: Record<string, number> = {};
  o["a"] = 3;
  return o["a"];
}

export function symbolicStringKeyWriteRead(k: string): number {
  const o: Record<string, number> = {};
  o[k] = 5;
  return o[k] ?? 0;
}

export function symbolicStringKeyRead(o: Record<string, number>, k: string): number {
  return o[k] ?? -1;
}
