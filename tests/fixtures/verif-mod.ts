/**
 * #10052 regression fixture — `%` translation.
 * Translated by tests/verif-mod.test.ts.
 */
export function remNegPos(): number { return -5 % 3; }
export function remPosNeg(): number { return 5 % -3; }
export function remNegNeg(): number { return -5 % -3; }
export function remPosPos(): number { return 5 % 3; }
export function remZeroDividend(): number { return 0 % 3; }
export function remFracDividend(): number { return 5.5 % 2; }
export function remFracDivisor(): number { return 5 % 2.5; }
export function remZeroDivisor(): number { return 5 % 0; }
export function remSymbolicConst(x: number): number { return x % 3; }
export function remSymbolicBoth(x: number, y: number): number { return x % y; }
