# Egress block flow/state: block canonical history + checkpoint retirement

> #7577 (follow-up to #7439 / #6785). Adds two new tables (`egress_block_flow`, `egress_block_state`) that make the block set a first-class op-log citizen alongside the message view (`egress_flow`/`egress_state`). Retires checkpoints (fork_base/replica/auto) for egress-on sessions in favor of point-fork (4-table copy). Trims the kstate column for egress-on sessions (tokenSnapshot/lastPassIds derivable from flow replay; `tsStamps` is a growth set — #9332: never persisted, never re-derived).

## Tables

| Table | Role | PK |
|---|---|---|
| `egress_block_flow` | Append-only block canonical history (I/U/D rows) | `(session_id, op_seq)` |
| `egress_block_state` | Read replica: latest snapshot per block | `(session_id, block_id)` |

**The block tables never decide what the model sees** (owner ruling 2026-12-31). They are the fold's lifecycle ledger (birth / supersede / reap) and the store of the covered originals' full text for on-demand `decompress`. The serving view the model reads is `egress_state` — a compressed-away message that is no longer in `egress_state` is invisible to the model, i.e. lost to it, even though `egress_flow` still records its row and the block tables still hold its text. **Recorded ≠ not lost.**

**Dual clocks** (owner ruling 2026-11-24 — the original shared-clock design was
rejected because it broke `egress_flow`'s density invariant: a fold's block rows
land at SAVE time, after the same turn's message rows, so the next message append
would start two op_seqs past the last flow row and every egress read's
`op_seq === prevSeq + 1` check would throw):

- The block tables number **themselves**: `egress_block_flow.op_seq` is dense
  within its own table, issued from `MAX(egress_block_flow) + 1`. What the
  block table does internally (compress, transform, renumber) is
  self-contained; it never touches the flow number pool.
- `egress_flow` keeps its **exclusive** number pool and its density invariant,
  untouched.
- Every block row carries **`flow_op_seq`** — a pointer to the flow clock:
  `egress_flow`'s `MAX(op_seq)` at the moment the row was written (it never
  decreases, so the rows with `flow_op_seq <= X` form a prefix). A point fork
  at flow watermark `X` copies flow rows with `op_seq <= X` and block rows
  with `flow_op_seq <= X`, aligning the message view with the block set at
  that moment.

### Row types

| row_type | Meaning |
|---|---|
| `I` | Block born (one fold). Payload = full snapshot. |
| `U` | State change (superseded / content revision). Payload = full snapshot (no diff). |
| `D` | Block reaped — the row carries the block's **full terminal snapshot** (`reaped: true`), and the `egress_block_state` row is physically deleted in the same transaction (#7773). The retired `B` compaction-base row no longer exists. |

### Snapshot shape

```json
{
  "tier": 1,
  "coveredRanges": [{ "start": 1, "end": 5 }],
  "supersedesBlockId": null,
  "active": true,
  "reaped": false,
  "one": "{\"text\":\"...\",\"count\":3}",
  "full": "{\"text\":\"...\",\"count\":5}",
  "compressResult": { "code": "applied", "blocksCreated": 1, "tokensCompressed": 120, "toolCallId": "call_abc", "reason": null, "at": 1735286400000 }
}
```

Self-contained bytes (D2): zero content-CAS refs in both tables.

`compressResult` (#9570) is the fold's machine-readable verdict — `{code: applied|partial|refused, blocksCreated, tokensCompressed, toolCallId?, reason?, at}` — carried **only on the birth blocks**; it rides across turn pickups as a birth fact and is never re-stamped. Success/failure is a **table read**, never a receipt-text match.

Coverage is the kernel's multi-interval rid proof (#9120): `coveredRanges` holds one `{start, end}` rid interval per contiguous covered stretch — a protected message or a host-deleted stretch inside the fold range stays a HOLE, never a swallowed span. `[]` = the fold could not prove its coverage (the kernel's honest gap). Pre-#9120 rows carrying the retired `startMsgid`/`startSeq`/`endMsgid`/`endSeq` shape lift to a one-element array on read; a `0/0` row reads as `[]`.

## kstate sidecar

Every I/U/D row carries a `kstate_json` column: the bounded residual snapshot at write time (<2KB). The 13 residual fields: `viewLatches`, `emergencyTruncateLatch`, `absorbed`, `rules`, `nudge`, `stats`, `terminalStreak`, `nextRuleId`, `deadRefs`, `sweptOrphanCallIds`, `renderDeferredRefs`, `refLedgerAligned`, `timestampsHighWaterRefSeq`. `lastPassIds` is excluded (self-heal field).

Replay takes the last sidecar at or before the watermark (else fresh default).

## Checkpoint retirement (D5)

For egress-on sessions:
- `maybeCutForkBaseAsync` / `createReplica` skip (no fork_base/replica/auto rows).
- Admin `POST /__bili/replicas` takes the point-fork path for an egress-on parent: `201 {ok, pointFork, sessionId, opSeq, restoredFrom}` — a fresh, independent child session (the parent is never mutated, and the child is a snapshot, not a live alias). Egress-off parents keep the checkpoint behavior; a below-high-water `opSeq` is rejected (400) because it needs the point-reconstruction materializer (follow-up).
- `persistForkSession` / `cloneSessionRows` use `egressPointFork` (the four tables `egress_state`, `egress_flow`, `egress_block_state`, `egress_block_flow`). Fork-to-now copies all four directly (SQL `INSERT…SELECT`). A true point fork (#9355) cuts the message ledger at a single **op_seq watermark**: the client's `forkPoint{rid,time}` anchor resolves server-side to one op_seq `W` (`egressResolveForkOpSeq`), the child's `egress_flow` is the parent's own `I`/`U`/`D` ops copied **verbatim** at `op_seq <= W` (parent op_seqs kept, no re-issuing), `egress_state` is regenerated by replaying that flow, and block rows are cut on `flow_op_seq <= W` (the pointer into the flow clock, **not** the block table's own `op_seq` — filtering by the block clock would align two unrelated clocks), then `egress_block_state` is replayed from the copied block flow — no `LAG` re-anchor, no `ROW_NUMBER` densification, no gen-2 block remap.

## kstate trim (D4)

For egress-on sessions, `tsStamps`, `tokenSnapshot`, and `lastPassIds` are excluded from the `sessions.kstate_json` column. The legacy path is byte-identical. `tsStamps` in particular is a growth set (#9332): never persisted, never re-derived from the ledger clock — the kernel re-fills it from each row's carried `bytes.ts` on the first pass.

On load, the store derives no `tsStamps` at all (#9332). The old re-derivation keyed each I row's `msgid` to its `ts` — the ledger clock (the append's `nowMs`), which disagrees with the render clock frozen into the row's `bytes.ts`. The kernel's stamp node then re-stamped every live row above the persisted high-water mark, emitting byte-changing U ops on frozen rows: the first compress after every restart died on the egress invariant gate. The load now leaves the field cleared, and the kernel's carried branch re-fills each stamp from the message's own frozen `bytes.ts` (byte-identical) on the first pass.

## Gating

Everything is under the `egressPlane` master switch. Zero new config items. The egress dual tables were never shipped (dev-DB DROP-recreate precedent); the block tables follow the same pattern. The shipped tables (`blocks`, `orphan_blocks`, `checkpoints`) get write-stop + read-path switch only (no DROP; physical DROP is a follow-up with version bump + 100% rollout).
