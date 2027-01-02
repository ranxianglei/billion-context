/**
 * #10133: fixture for subset-guard method allowlist alignment tests.
 * Every export is referenced from tests/verif-subset-guard-methods.test.ts.
 */

export function removedNamespaceMethods(x: number): number {
  const sign = Math.sign(x);
  const pow = Math.pow(x, 2);
  const sqrt = Math.sqrt(x);
  const own = Object.hasOwn({ a: 1 }, "a") ? 1 : 0;
  const arr = Array.isArray([1]) ? 1 : 0;
  const from = Array.from([1]).length;
  const of = Array.of(1).length;
  const safe = Number.isSafeInteger(x) ? 1 : 0;
  const finite = isFinite(x) ? 1 : 0;
  const bool = Boolean(x) ? 1 : 0;
  const obj = Object(x);
  const arrCoerce = Array(x);
  return sign + pow + sqrt + own + arr + from + of + safe + finite + bool + (obj ? 1 : 0) + arrCoerce.length;
}

export function removedValueMethods(items: number[], text: string): number {
  const findLast = items.findLast((v) => v > 0) ?? 0;
  const findLastIndex = items.findLastIndex((v) => v > 0);
  const reduceRight = items.reduceRight((acc, v) => acc + v, 0);
  const pop = items.pop() ?? 0;
  const shift = items.shift() ?? 0;
  const unshift = items.unshift(1);
  const flat = items.flat().length;
  const reverse = items.reverse().length;
  const replaceAll = text.replaceAll("a", "b").length;
  const trimStart = text.trimStart().length;
  const trimEnd = text.trimEnd().length;
  const normalize = text.normalize().length;
  const padEnd = text.padEnd(2, " ").length;
  const repeat = text.repeat(2).length;
  const codePointAt = text.codePointAt(0) ?? 0;
  const search = text.search("a");
  const mp = new Map<string, number>();
  mp.clear();
  const clear = mp.size;
  const keys = mp.keys();
  return findLast + findLastIndex + reduceRight + pop + shift + unshift + flat + reverse + replaceAll + trimStart + trimEnd + normalize + padEnd + repeat + codePointAt + search + clear + (keys ? 1 : 0);
}

export function jsonStringifyLoud(): string {
  return JSON.stringify({ a: 1 });
}

export function arrayReduceLoud(): number {
  return [1, 2].reduce((acc, v) => acc + v, 0);
}

export function arrayFlatMapLoud(): number[] {
  return [1, 2].flatMap((v) => [v]);
}

export function stringMatchLoud(): string[] | null {
  return "abc".match("a");
}

export function regexExecLoud(): string[] | null {
  return /a/.exec("abc");
}

export function mapDeleteLoud(): boolean {
  const mp = new Map<string, number>();
  return mp.delete("a");
}

export function mapValuesLoud(): number {
  const mp = new Map<string, number>();
  const values = mp.values();
  return values ? 1 : 0;
}

export function supportedMethods(items: number[], text: string): number {
  const kept = items.filter((v) => v > 0).map((v) => v * 2);
  let total = 0;
  kept.forEach((v) => {
    total += v;
  });
  const found = items.find((v) => v === 1) ?? 0;
  const idx = items.findIndex((v) => v === 1);
  const ok = items.every((v) => v >= 0) && items.some((v) => v > 0);
  const sorted = items.slice().sort((a, b) => a - b);
  const has = items.includes(1) && items.indexOf(1) >= 0;
  const joined = items.concat([1]).join(",");
  const math = Math.min(1, 2) + Math.max(1, 2) + Math.abs(-1) + Math.round(1.2) + Math.floor(1.2) + Math.ceil(1.2) + Math.trunc(1.2);
  const keys = Object.keys({ a: 1 }).length + Object.values({ a: 1 }).length + Object.entries({ a: 1 }).length;
  const parsed = JSON.parse("1") as number;
  const isArr = Array.isArray(items) ? 1 : 0;
  const finite = Number.isFinite(1) ? 1 : 0;
  const notNan = Number.isNaN(1) ? 1 : 0;
  const ch = String.fromCharCode(65);
  const cp = String.fromCodePoint(65).length;
  const pf = parseFloat("1");
  const pi = parseInt("1", 10);
  const s = text.slice(0, 1).length + text.substring(0, 1).length + text.indexOf("a") + text.lastIndexOf("a") + (text.includes("a") ? 1 : 0) + (text.startsWith("a") ? 1 : 0) + (text.endsWith("a") ? 1 : 0) + text.replace("a", "b").length + text.split("a").length + text.trim().length + text.toLowerCase().length + text.toUpperCase().length + text.padStart(2).length + text.charAt(0).length + text.charCodeAt(0) + (text.at(0) ?? "").length + text.length;
  const mp = new Map<string, number>();
  mp.set("a", 1);
  const mv = (mp.get("a") ?? 0) + (mp.has("a") ? 1 : 0);
  const st = new Set<number>();
  st.add(1);
  const re = /a/;
  const matched = re.test("a") ? 1 : 0;
  return total + found + idx + (ok ? 1 : 0) + sorted.length + (has ? 1 : 0) + joined.length + math + keys + parsed + isArr + finite + notNan + ch.length + cp + pf + pi + s + mv + st.size + matched;
}
