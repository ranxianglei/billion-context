// Probes for tests/verif-regex-replace-flags.test.ts (#9918):
// regex .replace flag and global-semantics coverage.

export function stripGlobal(s: string): string {
  return s.replace(/a/g, "");
}

export function stripFirst(s: string): string {
  return s.replace(/a/, "");
}

export function stripIgnoreCase(s: string): string {
  return s.replace(/a/i, "");
}

export function stripMultiline(s: string): string {
  return s.replace(/a/m, "");
}

export function stripDotAll(s: string): string {
  return s.replace(/a/s, "");
}

export function stripSticky(s: string): string {
  return s.replace(/a/y, "");
}

export function stripUnicode(s: string): string {
  return s.replace(/a/u, "");
}

export function stripHasIndices(s: string): string {
  return s.replace(/a/d, "");
}

export function stripGlobalIgnoreCase(s: string): string {
  return s.replace(/a/gi, "");
}

export function stripConstGlobal(): string {
  return "banana".replace(/a/g, "");
}

export function stripConstFirst(): string {
  return "banana".replace(/a/, "");
}

export function stripConstIgnoreCase(): string {
  return "BANANA".replace(/a/i, "");
}

export function stripConstGlobalIgnoreCase(): string {
  return "BANANA".replace(/a/gi, "");
}

export function stripConstSticky(): string {
  return "banana".replace(/a/y, "");
}

export function stripDynAnchored(s: string, suffix: string): string {
  return s.replace(new RegExp("^ab" + suffix), "");
}

export function stripDynConstPattern(s: string): string {
  return s.replace(new RegExp("^ab"), "");
}
