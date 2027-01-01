/**
 * #10075 regression fixture — JSON.parse of a constant string.
 * Translated by tests/verif-json-parse.test.ts.
 */
export function invalidConstant(): unknown {
  return JSON.parse("{bad");
}

export function invalidConstantNullCheck(): boolean {
  return JSON.parse("{bad") === null;
}

export function parsesNull(): unknown {
  return JSON.parse("null");
}

export function parsesBool(): boolean {
  return JSON.parse("true");
}

export function parsesObjectField(): number {
  const o = JSON.parse('{"a":1,"b":2}');
  return o.a + o.b;
}

export function parsesNestedObject(): number {
  const o = JSON.parse('{"a":{"b":2}}');
  return o.a.b;
}

export function parsesArrayElement(): number {
  const a = JSON.parse("[10,20,30]");
  return a[1];
}

export function parsesNestedOverLimit(): unknown {
  return JSON.parse('{"a":[1,2,3,4,5,6,7,8,9]}').a;
}

export function parsesOverLimitExplicit(): unknown {
  return JSON.parse("[1,2,3,4,5]");
}

export function parsesWithinExplicitLimit(): number {
  const a = JSON.parse("[1,2,3]");
  return a[2];
}

export function symbolicTemplate(id: string, text: string): string {
  const row = JSON.parse('{"id":"' + id + '","role":"' + 'user' + '","contentType":"' + 'text' + '","text":"' + text + '"}');
  return row.id;
}
