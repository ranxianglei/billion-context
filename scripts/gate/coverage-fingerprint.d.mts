export function coverageEntryHash(id: string, payload: string): string;

export function coverageFingerprint(blockEntries: Iterable<[string, { payload: string }]>): string;