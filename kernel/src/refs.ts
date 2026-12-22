import type { CompressionState,  CoreMessage, MessageRefMap } from "./types.js";

// Ref tags render zero-padded to REF_WIDTH digits up to 99,999 ("m00001");
// above that they widen naturally ("m100000" … "m9999999") so every tag ever
// issued below the old cap stays byte-identical while the ceiling lifts
// (acp-kernel#483, the #191-sanctioned fix). REF_WIDTH is a padding floor,
// not a fixed width — indexToRef's padStart is a no-op for indices ≥ 10^5.
const REF_WIDTH = 5;
const MIN_INDEX = 1;
const MAX_INDEX = 9_999_999;
const REF_PATTERN = /^m0*(\d{1,7})$/;

// The kernel's transient content-hash id shape (mirrors CONTENT_HASH_ROOT in
// instance-reid.ts: h_ + 16 hex, optional cluster suffix, optional #pN part).
// On the egress rid channel a row's identity is its server-issued ledger
// number, never a content hash — see the tripwire in assignRefs below.
const CONTENT_HASH_ID_RE = /^h_[0-9a-f]{16}(?:_\d+)?(?:#.*)?$/;

export const BLOCKED_REF = "BLOCKED";

export function emptyRefMap(): MessageRefMap {
  return { byRaw: {}, byRef: {} };
}

export function indexToRef(index: number): string {
  if (!Number.isInteger(index) || index < MIN_INDEX || index > MAX_INDEX) {
    throw new RangeError(
      `ref index out of bounds: ${index} (allowed ${MIN_INDEX}-${MAX_INDEX})`,
    );
  }
  return `m${String(index).padStart(REF_WIDTH, "0")}`;
}

export function refToIndex(ref: string): number | null {
  const match = REF_PATTERN.exec(ref.trim().toLowerCase());
  if (!match) return null;
  const index = Number(match[1]);
  if (index < MIN_INDEX || index > MAX_INDEX) return null;
  return index;
}

export function refForRaw(map: MessageRefMap, rawId: string): string | null {
  return map.byRaw[rawId] ?? null;
}

/** Canonical DISPLAY order for a positional ref pair. Direction is
 *  notational — resolveBoundaries swaps reversed pairs, so both orders select
 *  the same region and rendering may canonicalize to ascending numeric order.
 *  Under non-monotonic refs (client history rewrite #1001, subagent
 *  interleaving) a positional span's endpoint labels can be numerically
 *  descending; printing them as-is reads as a malformed range, and copy-
 *  pasted reversed pairs trip validators that reject startId > endId (#2168).
 *  Pairs with an unparseable side ("BLOCKED", bN specs) pass through. */
export function orderedRefPair(
  startRef: string,
  endRef: string,
): [string, string] {
  const a = refToIndex(startRef);
  const b = refToIndex(endRef);
  if (a !== null && b !== null && b < a) return [endRef, startRef];
  return [startRef, endRef];
}

export function rawForRef(map: MessageRefMap, ref: string): string | null {
  return map.byRef[ref] ?? null;
}

export interface AssignRefsResult {
  map: MessageRefMap;
  nextIndex: number;
  newlyAssigned: number;
  /** Ids whose stale BLOCKED entry migrated to a fresh numeric ref this pass
   *  (#2607). The caller defers their carrier re-render (#3939 ②/#3805). */
  migratedIds: string[];
}

export interface AssignRefsOptions {
  existing: MessageRefMap;
  nextIndex: number;
  /** #8797: egress plane ON this pass (Config.egressPlaneOn). Arms the
   *  content-hash tripwire below; unset/false keeps it dormant. */
  egressPlaneOn?: boolean;
  isProtected?: (message: CoreMessage) => boolean;
  shouldSkip?: (message: CoreMessage) => boolean;
}

export function assignRefs(
  messages: CoreMessage[],
  options: AssignRefsOptions,
): AssignRefsResult {
  const map: MessageRefMap = {
    byRaw: { ...options.existing.byRaw },
    byRef: { ...options.existing.byRef },
  };
  let cursor =
    Number.isInteger(options.nextIndex) && options.nextIndex >= MIN_INDEX
      ? options.nextIndex
      : MIN_INDEX;
  let newlyAssigned = 0;
  const migratedIds: string[] = [];

  // #3945: a BLOCKED binding is keyed by id but SHARED by every message
  // carrying that id, while protection is decided per message. Migrating the
  // binding the moment ONE sibling loses protection would re-tag a
  // still-protected sibling's already-sent bytes. Migration requires that NO
  // message with that id is protected this pass.
  const siblingProtected = new Set<string>();
  for (const message of messages) {
    if (!message.id || options.shouldSkip?.(message)) continue;
    if (options.isProtected?.(message)) siblingProtected.add(message.id);
  }

  for (const message of messages) {
    if (!message.id || options.shouldSkip?.(message)) continue;

    // #8797 tripwire: while the egress plane is ON, a row's identity is the
    // rid/ledger number stamped by the egress lane, never a content hash. An
    // h_ id reaching the kernel on this plane means a content-derived id rode
    // the rid channel — keying the ref map by it would drift citations on any
    // content churn. Fail loud instead (the egress lane must stamp rid
    // identity upstream). Gated on egressPlaneOn: ledgerSeq is ALSO stamped
    // off-plane (incremental lane, msgid pin), where h_ + ledgerSeq is the
    // normal state, not a violation — only the plane being ON makes these ids
    // a violation here. (#8949 retired the sibling acp_flow-placeholder arm:
    // the codec now emits "" on the plane, and an unstamped "" row simply
    // carries no ref this turn instead of being a violation.)
    if (options.egressPlaneOn === true && CONTENT_HASH_ID_RE.test(message.id)) {
      throw new Error(
        `rid-channel identity violation: message id ${message.id} is a content hash on the egress plane; the egress plane must stamp rid identity (not h_) (#8797)`,
      );
    }

    const protectedNow = options.isProtected?.(message) ?? false;
    const prev = map.byRaw[message.id];
    if (prev) {
      // Stale BLOCKED entries migrate to a fresh numeric ref once protection
      // is lifted (#2607: #1188 pinned all media; archivable images now fold
      // and must be citable via decompress({ imageRef })). Fresh number only —
      // the id-never-reused contract holds.
      if (
        prev === BLOCKED_REF &&
        !protectedNow &&
        !siblingProtected.has(message.id)
      ) {
        delete map.byRaw[message.id];
        migratedIds.push(message.id);
      } else {
        // #9062 (off-plane coverage): a re-sent row whose id is already in the
        // ref map carries no fresh ledgerSeq (the counter path below stamps only
        // newly-reffed rows). #9062 made the rid interval the ONLY coverage
        // record and retired the msgid fallback; resolveCoverageInterval refuses
        // to guess an unstamped row. On the egress plane the flow table stamps
        // every row upstream (#9029), so this never arises there; OFF-plane a
        // full-resend client's re-sent rows would silently lose coverage and the
        // fold summary would never re-enter the forwarded view (issue1908). The
        // ref IS the ledger number (#9029), so back-fill ledgerSeq from it.
        // System rows (sentinel rid 0) and BLOCKED refs are skipped — a
        // never-fold sidecar must survive the fold (issue4457). Off-plane only:
        // the host always sets egressPlaneOn (egressPlaneGateOn returns a
        // boolean), so this fires solely on the explicit false (plane off). On
        // undefined (kernel-standalone / test harness) it stays dormant —
        // stamping there would mutate source cores in place, breaking the
        // never-stamp-source contract (the flow table is the sole stamper).
        if (
          options.egressPlaneOn === false &&
          message.role !== "system" &&
          prev !== BLOCKED_REF &&
          typeof message.ledgerSeq !== "number"
        ) {
          const idx = refToIndex(prev);
          if (idx !== null) message.ledgerSeq = idx;
        }
        continue;
      }
    }

    if (protectedNow) {
      map.byRaw[message.id] = BLOCKED_REF;
      continue;
    }

    // #4316 layer 3: store-served views stamp ledgerSeq — the unified
    // transcript position, assigned once and never re-minted. The ref IS the
    // ledger number (direct display), so byte churn cannot renumber
    // citations. Collisions (should be impossible — (session, seq) is a PK)
    // fall through to the counter path off-plane; on the egress plane a missing
    // or colliding ledgerSeq is a fault (#9029 below). The cursor advances past
    // the stamp so later counter-allocated refs never collide with future stamps
    // either.
    const ledgerSeq: number | undefined = message.ledgerSeq;
    if (
      typeof ledgerSeq === "number" &&
      Number.isInteger(ledgerSeq) &&
      ledgerSeq >= MIN_INDEX &&
      ledgerSeq <= MAX_INDEX
    ) {
      const text = indexToRef(ledgerSeq);
      if (!map.byRef[text]) {
        map.byRaw[message.id] = text;
        map.byRef[text] = message.id;
        newlyAssigned++;
        if (ledgerSeq >= cursor) cursor = ledgerSeq + 1;
        continue;
      }
    }

    // #9029 (kernel purity): on the egress plane the flow-table rid is the SOLE
    // numbering authority — the kernel must never mint its own ref number. A row
    // reaching here has no usable ledgerSeq stamp (the egress lane failed to
    // stamp its rid), so a counter-allocated ref would diverge from the flow
    // table and reintroduce the two-issuer split #9029 removes. Fail loud (the
    // #8797 tripwire's sibling): the egress lane must stamp every row's rid
    // before the kernel sees it. Off-plane the counter path stays — the unified
    // lane (incremental lane, msgid pin) mints ledgerSeq differently and relies
    // on the counter for unbacked rows.
    if (options.egressPlaneOn === true) {
      throw new Error(
        `rid-channel identity violation: message ${message.id} reached the kernel ref allocator without a usable ledgerSeq on the egress plane (ledgerSeq=${String(ledgerSeq)}); the flow-table rid is the sole numbering authority and the kernel must never mint its own ref number (#9029)`,
      );
    }
    const ref = allocateFreeRef(map, cursor);
    cursor = ref.index + 1;
    map.byRaw[message.id] = ref.text;
    map.byRef[ref.text] = message.id;
    newlyAssigned++;
    // #9062 (off-plane coverage): #9062 made a block's rid interval
    // [startSeq,endSeq] the ONLY coverage record and retired the msgid-list
    // fallback, and resolveCoverageInterval refuses to guess an unstamped row's
    // position. On the egress plane the flow table is the sole numbering
    // authority and stamps every row's rid upstream (#9029), so an unbacked row
    // never reaches here. OFF-plane it does: with no ledgerSeq a fold could not
    // prove coverage and silently stopped folding (issue1908 "trigger did not
    // fire"). Give an unbacked OFF-plane row its ref position as ledgerSeq so
    // rid-interval coverage stays provable off-plane exactly as the flow table
    // makes it on the plane. System rows are the sentinel rid 0 — never
    // addressable, never ledger members — so they are skipped: stamping one
    // would punch a hole the interval math honestly refuses to guess across
    // (it splits at the hole rather than bridging it), and a never-fold sidecar
    // must survive the fold (issue4457). The counter path is
    // reachable off-plane (the egressPlaneOn === true case threw above), but the
    // stamp fires solely on the explicit false (plane off): on undefined
    // (kernel-standalone / test harness) it stays dormant, because stamping
    // there would mutate source cores in place (never-stamp-source contract).
    if (
      options.egressPlaneOn === false &&
      message.role !== "system" &&
      typeof message.ledgerSeq !== "number"
    ) {
      message.ledgerSeq = ref.index;
    }
  }

  return { map, nextIndex: cursor, newlyAssigned, migratedIds };
}

function allocateFreeRef(
  map: MessageRefMap,
  start: number,
): { text: string; index: number } {
  let candidate = Math.max(start, MIN_INDEX);
  while (candidate <= MAX_INDEX) {
    const text = indexToRef(candidate);
    if (!map.byRef[text]) {
      return { text, index: candidate };
    }
    candidate++;
  }
  throw new Error(
    `ref capacity exhausted: cannot allocate beyond ${indexToRef(MAX_INDEX)}`,
  );
}

export function rebuildRefIndex(map: MessageRefMap): MessageRefMap {
  const byRef: Record<string, string> = {};
  for (const [rawId, ref] of Object.entries(map.byRaw)) {
    if (ref !== BLOCKED_REF) byRef[ref] = rawId;
  }
  return { byRaw: { ...map.byRaw }, byRef };
}

export interface RefRestampOutcome {
  /** Row-backed refs that already equalled seq+1 — untouched. */
  kept: number;
  /** Row-backed refs re-pointed onto seq+1. */
  restamped: number;
  /** Unbacked refs displaced by a stamp and re-homed onto fresh numbers. */
  rehomed: number;
  /** BLOCKED entries — protected messages keep taking no number. */
  blocked: number;
  /** Old ref → rawId for EVERY mapping that changed hands. Hosts keep this
   *  for the process lifetime so a compress call replaying pre-restart refs
   *  (a resent in-flight tool call) is honestly rejected instead of silently
   *  folding whatever message now owns the number. */
  superseded: Map<string, string>;
}

/** #4316 layer 3 PR3/3 — align the existing citation space with the unified
 *  ledger, exactly once per state. The counter path numbers messages in
 *  arrival order but skips protected messages (BLOCKED takes no number) while
 *  the store still gives them a row seq, so refs minted after a protected
 *  message drift ahead of seq+1; edits and churn widen the gap. After this
 *  call every row-backed, currently-mapped raw id holds ref = seq+1 — the
 *  same numbers the stamped lanes (assignRefs' ledgerSeq path) mint — so the
 *  model citation space and the storage truth agree and churn cannot renumber
 *  citations anymore.
 *
 *  Scope honesty: raw ids with NO current mapping are left to assignRefs (the
 *  stamp path aligns them on next sight); BLOCKED entries stay BLOCKED; dead
 *  refs stay reserved; an unbacked ref displaced by a stamp is re-homed onto a
 *  fresh number (the id-never-reused contract holds — it keeps A ref).
 *
 *  Slot retirement (#5196): a stamp permanently retires the vacated slot — no
 *  other message may take it during this pass (or ever: the slot sits below
 *  the allocation cursor). Without this, message A vacating m7 earlier in the
 *  same loop lets message B stamp onto m7 while superseded[m7] still names A:
 *  one number carries two identities, and the host's live-first resolver
 *  (src/stream.ts supersededRefRejection) then silently re-targets any
 *  pre-restart citation of m7 at B instead of translating it back to A.
 *  Retiring the slot breaks the alias permanently: A keeps superseded[m7]=A
 *  as a pure translation, B parks on a fresh high number (allocateFreeRef),
 *  and the citation space may carry a sparse gap — refs are display labels,
 *  sparseness has no functional cost, and the #4316 invariant survives as
 *  "one stable pass": every aligned id holds seq+1, every parked id holds a
 *  fresh number that assignRefs' ledgerSeq path will never mint over, so the
 *  next cold load finds nothing to move. */
export function restampRefsToLedger(
  state: CompressionState,
  seqByRawId: Map<string, number>,
): RefRestampOutcome {
  const out: RefRestampOutcome = {
    kept: 0,
    restamped: 0,
    rehomed: 0,
    blocked: 0,
    superseded: new Map(),
  };
  if (state.refLedgerAligned === true) return out;
  const refs = state.messageRefs;
  if (!refs || !refs.byRaw || !refs.byRef) return out;

  // Scratch copies — the state is swapped only after the full pass computes
  // without throwing (a mid-way failure must not leave a half-renumbered map).
  const byRaw: Record<string, string> = { ...refs.byRaw };
  const byRef: Record<string, string> = { ...refs.byRef };
  const scratch: MessageRefMap = { byRaw, byRef };
  const displaced: string[] = [];
  const retiredThisPass = new Set<string>();
  const leftovers: string[] = [];
  // MessageRefMap carries no cursor field — the caller recomputes it from the
  // highest used index (compress.ts:1047 pattern). We still track a local
  // cursor for free-number allocation during this pass.
  let nextIndex = highestUsedIndex(refs) + 1;

  for (const [rawId, seq] of seqByRawId) {
    const current = byRaw[rawId];
    // Unmapped ids (never rendered, or already dead) are assignRefs'
    // business, not ours.
    if (current === undefined) continue;
    if (current === BLOCKED_REF) {
      out.blocked++;
      continue;
    }
    const targetIndex = seq + 1;
    if (targetIndex < MIN_INDEX || targetIndex > MAX_INDEX) continue;
    const target = indexToRef(targetIndex);
    if (current === target) {
      out.kept++;
      if (targetIndex + 1 > nextIndex) nextIndex = targetIndex + 1;
      continue;
    }
    // #5196: if this pass already retired the target slot (another mover
    // vacated it into its own seq+1), stamping here would put us in a slot
    // whose superseded mapping still names its previous occupant — a stale
    // citation would resolve live-first to US. Park on a fresh number instead
    // and retire nothing extra: our own from-slot simply goes live-free and
    // below the cursor, exactly like every normal move.
    if (retiredThisPass.has(target)) {
      leftovers.push(rawId);
      continue;
    }
    const occupant = byRef[target];
    if (occupant !== undefined && occupant !== rawId) displaced.push(occupant);
    if (byRef[current] === rawId) delete byRef[current];
    out.superseded.set(current, rawId);
    byRaw[rawId] = target;
    byRef[target] = rawId;
    out.restamped++;
    retiredThisPass.add(current);
    if (targetIndex + 1 > nextIndex) nextIndex = targetIndex + 1;
  }

  // #5196 two-phase settlement: first restore MASTER'S EXACT displaced
  // semantics (a stamped-over occupant loses its number; note master never
  // cleared byRef[held] here because `held` may have been re-occupied by a
  // new owner this very pass — S13c relies on that: deleting it would
  // destroy the mover that just stamped). Parked ids dedupe via `parked`
  // (a rawId could in principle be named in both lists); leftovers are
  // movers who STILL hold their pre-pass numbers (their park happened in
  // memory only) — for them `held` is authoritative, and clearing
  // byRef[held] is safe: their own slot cannot be any other row's ledger
  // seat (seq+1), so nobody stamped onto it.
  const parked = new Set<string>();
  for (const rawId of displaced) {
    const held = byRaw[rawId];
    if (held === undefined) continue;
    if (byRef[held] === rawId) continue; // back where we found it (no-op guard)
    const free = allocateFreeRef(scratch, nextIndex);
    out.superseded.set(held, rawId);
    byRaw[rawId] = free.text;
    byRef[free.text] = rawId;
    nextIndex = free.index + 1;
    out.rehomed++;
    parked.add(rawId);
  }
  for (const rawId of leftovers) {
    if (parked.has(rawId)) continue;
    const held = byRaw[rawId];
    if (held === undefined) continue;
    if (byRef[held] === rawId) delete byRef[held];
    const free = allocateFreeRef(scratch, nextIndex);
    out.superseded.set(held, rawId);
    byRaw[rawId] = free.text;
    byRef[free.text] = rawId;
    nextIndex = free.index + 1;
    out.rehomed++;
    parked.add(rawId);
  }

  state.messageRefs = { byRaw, byRef };
  state.refLedgerAligned = true;
  // #5608-C: alignment moves OLD refs up onto higher ledger seats (seq+1);
  // raise the visibility mark so none of them suddenly gains a time attribute
  // without a real fold (that would rewrite cached prefix bytes — exactly the
  // class of cliff #5608 eliminates).
  const alignedMax = highestUsedIndex({ byRaw, byRef });
  if (alignedMax > (state.timestampsHighWaterRefSeq ?? 0)) {
    state.timestampsHighWaterRefSeq = alignedMax;
  }
  return out;
}

export function highestUsedIndex(map: MessageRefMap): number {
  let highest = 0;
  for (const ref of Object.values(map.byRaw)) {
    const index = ref === BLOCKED_REF ? null : refToIndex(ref);
    if (index !== null && index > highest) highest = index;
  }
  return highest;
}
