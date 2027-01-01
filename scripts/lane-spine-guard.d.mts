export function stripComments(src: string): string;
export function scanSpine(code: string): string[];
export function checkFrozenAnchors(text: string): string[];
export function runChecks(): { violations: string[]; approved: boolean };
export const FROZEN_ANCHORS: string[];
