export function truncNegInt(): number { return Math.trunc(-2); }
export function truncNegOne(): number { return Math.trunc(-1); }
export function truncNegFrac(): number { return Math.trunc(-2.7); }
export function truncPosFrac(): number { return Math.trunc(2.7); }
export function truncPosInt(): number { return Math.trunc(3); }
export function truncNegHalf(): number { return Math.trunc(-0.5); }
export function truncSymbolic(x: number): number { return Math.trunc(x); }
