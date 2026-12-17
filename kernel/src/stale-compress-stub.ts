// #8153 replay guard: hideConsumedCompressCalls retires an aged successful
// line-form pair by replacing the call args with a kernel-emitted recall
// pointer (staleCallStub). That stub is historical context — not a fold
// request — but a model can copy it back into a fresh compress call. Keep the
// exact template here so the parser, the host receipt and the invariant judge
// all recognize the same bytes instead of drifting three regex copies apart.

export interface StaleCompressStub {
  /** Block ids named in "summary archived in block(s) …". */
  blockIds: string[];
  /** Block id offered by "restore with decompress({ blockId: ... })", if any. */
  restoreBlockId?: string;
}

export const STALE_COMPRESS_STUB_RE =
  /^\[stale compress — summary archived(?: in block\(s\) (b\d+(?:, b\d+)*) ?)?(?:; restore with decompress\(\{ blockId: "(b\d+)" \}\))?\]$/;

export function parseStaleCompressStub(content: string): StaleCompressStub | null {
  const match = STALE_COMPRESS_STUB_RE.exec(content);
  if (match === null) return null;
  const blockIds = (match[1] ?? "").split(", ").filter((id) => id.length > 0);
  const restoreBlockId = match[2];
  return restoreBlockId !== undefined
    ? { blockIds, restoreBlockId }
    : { blockIds };
}
