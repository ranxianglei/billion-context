export function eqNull(x: unknown): boolean {
  return x == null;
}

export function neNull(x: unknown): boolean {
  return x != null;
}

export function eqUndef(x: unknown): boolean {
  return x == undefined;
}

export function neUndef(x: unknown): boolean {
  return x != undefined;
}

export function strictEqNull(x: unknown): boolean {
  return x === null;
}

export function strictNeNull(x: unknown): boolean {
  return x !== null;
}

export function strictEqUndef(x: unknown): boolean {
  return x === undefined;
}

export function strictNeUndef(x: unknown): boolean {
  return x !== undefined;
}

export function nullLooseUndef(): boolean {
  return null == undefined;
}

export function undefLooseNull(): boolean {
  return undefined == null;
}

export function nullStrictUndef(): boolean {
  return null === undefined;
}

export function nullLooseNull(): boolean {
  return null == null;
}

export function undefLooseUndef(): boolean {
  return undefined == undefined;
}

export function nullNeUndef(): boolean {
  return null != undefined;
}
