// Type declarations for scripts/egress-dupwrite-guard.mjs (same pattern as
// scripts/lane-spine-guard.d.mts): the guard is plain JS, the tests and any
// other TS consumer get the types from here.

export function stripComments(src: string): string;
export function normalize(text: string): string;
export function findFunctionBody(stripped: string, fnName: string): { signature: string; body: string } | null;
export function findBlocks(stripped: string, header: string): string[];
export function runChecks(text: string): { violations: string[] };
export function scanFrozenRegion(text: string, beginToken: string, endToken: string): { slice?: string; error?: string };
export function regionHash(slice: string): string;
export function checkFrozenHashes(text: string): string[];

export const FROZEN_SIGNATURE: string;
export const FROZEN_BODY: string;
export const FROZEN_BLOCK: string;
