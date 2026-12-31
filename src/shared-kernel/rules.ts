export class Problem extends Error {
  constructor(public readonly code: string) {
    super(code);
  }
}
export function assert(ok: unknown, code: string): asserts ok {
  if (!ok) throw new Problem(code);
}
export const requestKeyPattern = /^[a-zA-Z0-9_:-]{8,128}$/;
export const isRequestKey = (key: string) => requestKeyPattern.test(key);
