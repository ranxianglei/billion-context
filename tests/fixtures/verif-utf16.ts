import { clampPrefix } from "../../kernel/src/truncate.js";

export function constAstralLength(): number {
  return "😀".length;
}

export function constAstralSlice(): string {
  return "😀x".slice(0, 2);
}

export function constAstralSliceUnits(): string {
  return "😀x".slice(1, 2);
}

export function constAstralAt(): string | undefined {
  return "😀x".at(1);
}

export function constAstralCharCodeAt(): number {
  return "😀x".charCodeAt(0);
}

export function symbolicLength(s: string): number {
  return s.length;
}

export function symbolicSlice(s: string, i: number): string {
  return s.slice(0, i);
}

export function symbolicSubstring(s: string, i: number): string {
  return s.substring(0, i);
}

export function symbolicCharCodeAt(s: string, i: number): number {
  return s.charCodeAt(i);
}

export function symbolicAt(s: string, i: number): string | undefined {
  return s.at(i);
}

export function symbolicIncludes(s: string, t: string): boolean {
  return s.includes(t);
}

export function symbolicConcat(s: string): string {
  return s + "x";
}

export function symbolicConcatLength(s: string): number {
  return (s + "x").length;
}

export function astralConstantSymbolicSlice(i: number): string {
  return "😀x".slice(0, i);
}

export function astralConstantSymbolicSubstring(i: number): string {
  return "😀x".substring(0, i);
}

export function astralConstantSymbolicAt(i: number): string | undefined {
  return "😀x".at(i);
}

export function concatAstral(s: string): string {
  return s + "😀";
}

export function clampPrefixWrapper(text: string, maxUnits: number): string {
  return clampPrefix(text, maxUnits);
}

export function clampPrefixConst(): string {
  return clampPrefix("😀x", 1);
}
