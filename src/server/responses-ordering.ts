/**
 * #564/#2627 producer-owned Responses ordering separators.
 *
 * `repairResponsesAssistantOrdering` inserts a synthetic user marker between
 * assistant runs that the Responses wire would otherwise reject. Because it is
 * outbound-only, the actual-wire invariant judge saw it as client prose "bolted
 * into the middle of history" and filed a `mid-insertion` finding on every
 * folded turn.
 *
 * The judge cannot recognise the marker by inspection: after serialization it
 * is `{type:"message",role:"user",content:"<literal>"}`, byte-identical to the
 * same sentence typed by a client, and `responsesToCore` re-derives core ids
 * from content, so the internal `acp_turn_sep_*` id never reaches the wire.
 *
 * The contract is identity in, index out:
 *
 *  1. THE PRODUCER MINTS IDENTITY. `repairResponsesAssistantOrdering`
 *     records, for each marker, the exact core it pushed AND the exact carrier it
 *     minted for the wire. Those two object identities are the only ownership
 *     record: neither the id prefix nor the separator text decides who owns what,
 *     so client-controlled look-alikes are never exempted.
 *  2. THE CODEC EMITS THAT CARRIER BY REFERENCE. The producer allocates the
 *     canonical wire item (`{type:"message",role:"user",content:<text>}`) and
 *     hangs it on the marker core's existing `rawResponsesItem` sidecar.
 *     `coreToResponses`' single-user-run branch pushes that sidecar object
 *     UNCHANGED when its display text matches the core text, and
 *     `patchResponsesInput`'s new-core insertion reaches the same code path, so
 *     the exact object the producer minted is the exact object on the wire. The
 *     body is built normally, ONCE; this module never renders it again.
 *  3. ONE LINEAR WALK MAPS IDENTITY TO INDEX. At the last index-mutating boundary
 *     before serialization, `resolveSeparatorIndexes` walks the FINAL array once,
 *     looks each item up in a `Map` keyed by carrier object identity, and records
 *     the index where its carrier was found. No codec call, no per-item
 *     serialization, no text/id/prefix matching, no layout guess.
 *  4. THE RELAY RE-ANCHORS BY THE SAME IDENTITY. Relay-level transforms (compat
 *     roles, output steering, `compat.dropFields`, the chain checkpoint) mutate
 *     the parsed body and may change bytes without touching a marker, so the
 *     prepare-time index list can go stale while still being true about the graph.
 *     `reanchorSeparatorManifest` walks the FINAL array once, looks each claim's
 *     carrier up by identity, and re-records the index where it now sits — an
 *     inserted checkpoint moves the claim with its carrier, it never re-points it.
 *     The result binds to the relay's own serialized string.
 *  5. THE JUDGE REVALIDATES BY BODY EQUALITY. A fresh parse may use the claims
 *     only when its source string equals that exact binding; any byte-changing
 *     rewrite fails closed. Canonical shape then validates the already-owned
 *     indexes, not ownership.
 *
 * Only indexes surviving every step are exempt in the judge; every other
 * element — including identical prose at any index — is judged normally. The
 * carrier-shape check is validation of a claim, never evidence of ownership.
 */

import { FLOW_PLACEHOLDER_RE, type BiliMessage, type ResponseInputItem } from "acp-kernel/wire";
import { baseIdOf, coveredMessageIds, coveredRangesOf, isCovered, type CompressionState, type CoreMessage } from "acp-kernel";
import { hasForeignWireData, isVisibleResponsesMessage } from "../responses-tool-output.js";
import { rebuiltRowRid } from "../storage/egress-serve.js";
import { EGRESS_H_ROOT_RE, EGRESS_R_ROOT_RE } from "../storage/egress-state.js";
import { egressStripLeadingTagText } from "../storage/egress-view.js";
import { responsesToolPairEnds } from "../tool-pair-order.js";
import { RESPONSES_TURN_SEPARATOR_ID_PREFIX } from "../turn-separator.js";
import { isSeparatorCarrier, RESPONSES_TURN_SEPARATOR } from "./responses-separator.js";

/**
 * One marker the producer actually inserted: the exact object identities that
 * make it ours.
 *
 * The carrier is the item the producer will put on the wire; the codec emits
 * that very object by reference (see `coreToResponses`' single-user-run branch,
 * which pushes the `rawResponsesItem` sidecar unchanged when its display text
 * matches). Ownership is therefore reference equality against the FINAL array,
 * never a text, id-prefix or position guess.
 */
export interface SeparatorSlot {
  /** The `acp_turn_sep_<n>` core id minted for this marker. */
  id: string;
  /** The core the producer pushed. */
  core: CoreMessage;
  /** The wire carrier carried on that core's `rawResponsesItem` sidecar — the
   *  exact object the codec emits. Reference identity is the ownership proof. */
  carrier: ResponseInputItem;
}

/**
 * A marker confirmed to occupy `index` of the array being serialized.
 *
 * `index` is the FINAL wire index, produced by the single rendering pass in
 * `resolveSeparatorIndexes` — never by searching the array for a match.
 */
interface SeparatorClaim {
  id: string;
  index: number;
  /** The exact wire object the producer minted for this marker. Re-anchoring at
   *  a later boundary is reference equality against this object, never a shape
   *  or text match, so an identical client item can never inherit the claim. */
  carrier: ResponseInputItem;
}

export interface SeparatorManifest {
  /** The separator literal these claims were produced for. */
  text: string;
  /** Producer-owned wire indexes, ascending, in the array these were proven on. */
  claims: readonly SeparatorClaim[];
  /** Total outbound items when the manifest was taken. */
  length: number;
  /**
   * The EXACT serialized body these indexes were proven against.
   *
   * This is the provenance binding, and it is a reference to the caller's own
   * string — never a re-serialization. `JSON.parse` destroys object identity, so
   * a downstream judge re-parses the body and cannot see the producer's carriers;
   * string equality against this field is what proves the body it holds is
   * byte-for-byte the one the claims were derived from. Any byte-changing rewrite
   * (an egress transform, a re-serialize, a patched payload) mismatches and the claims
   * are dropped, which is the safe direction.
   */
  body: string;
}

function sameResponsesRow(row: BiliMessage, wire: BiliMessage): boolean {
    if (hasForeignWireData(row) || hasForeignWireData(wire)) return false;
    // A current, independently carried item must agree with the projection.
    // A ledger copy, in contrast, is never evidence of a current wire item.
    if (row.rawResponsesItem !== undefined && wire.rawResponsesItem !== undefined && row.rawResponsesItem !== wire.rawResponsesItem
        && rebuiltRowRid(row) === undefined && JSON.stringify(row.rawResponsesItem) !== JSON.stringify(wire.rawResponsesItem)) return false;
    return row.role === wire.role && row.contentType === wire.contentType
        && row.toolName === wire.toolName && row.toolCallId === wire.toolCallId
        && row.imagePart === wire.imagePart && row.imageBase64 === wire.imageBase64 && row.imageMediaType === wire.imageMediaType
        // #8856 never tags call arguments. A tag-shaped prefix there is data.
        && (row.text === wire.text || (row.contentType !== "tool-call"
            && egressStripLeadingTagText(row.text ?? "") === egressStripLeadingTagText(wire.text ?? "")));
}

function uniqueRowsById(rows: readonly BiliMessage[]): Map<string, BiliMessage | undefined> {
    const byId = new Map<string, BiliMessage | undefined>();
    for (const row of rows) {
        if (row.id) byId.set(row.id, byId.has(row.id) ? undefined : row);
    }
    return byId;
}

function withWireItem(row: BiliMessage, rawResponsesItem: unknown): BiliMessage {
    return row.rawResponsesItem === rawResponsesItem ? row : { ...row, rawResponsesItem };
}

// Incremental CREATE gets the call from the lane-neutral ledger and only
// its result from the client. Match occurrences before pruning, ignoring
// wire type for this pass: the fresh result is the evidence of that type.
function bindIncrementalCustomCalls(original: BiliMessage[]): void {
    if (!original.some(row => (row.rawResponsesItem as ResponseInputItem | undefined)?.type === "custom_tool_call_output")) return;
    const ends = responsesToolPairEnds(original, row => {
        if (row.role === "assistant" && row.contentType === "tool-call") return { type: "function_call", call_id: row.toolCallId };
        if (row.role === "tool" && row.contentType === "tool-result") return { type: "function_call_output", call_id: row.toolCallId };
    });
    for (const [start, end] of ends) {
        const call = original[start]!;
        const result = original[end]!.rawResponsesItem as ResponseInputItem | undefined;
        if (result?.type !== "custom_tool_call_output" || result.call_id !== call.toolCallId
            || rebuiltRowRid(call) === undefined || call.rawResponsesItem !== undefined
            || !call.toolName || typeof call.text !== "string") continue;
        original[start] = withWireItem(call, {
            type: "custom_tool_call", call_id: call.toolCallId, name: call.toolName, input: call.text,
        });
    }
}

// The authority swap pairs client slots one-to-one, then appends ledger-only
// carriers. Bind the current wire items at those positions BEFORE pruning.
// Only a unique stamped row id can rejoin a survivor: a call_id may be reused
// on a later turn. No rehydrated bytes are recorded back to the ledger.
export function bindResponsesWireItems(
    core: BiliMessage[], baseline: readonly BiliMessage[] | undefined, wire: readonly BiliMessage[] | undefined, tailFrom = 0,
): { core: BiliMessage[]; original?: BiliMessage[] } {
    let offset = 0;
    if (!baseline && wire?.every(row => row.id)) baseline = wire;
    if (!baseline) {
        // Direct adapter calls may only have the full view or the exact
        // CONTINUE tail. Reject partial matches against a folded view.
        if (!wire) return { core };
        offset = wire.length === core.length ? 0 : tailFrom;
        if (offset < 0 || wire.length + offset !== core.length || !wire.every((row, i) => sameResponsesRow(core[i + offset]!, row))) return { core };
        baseline = core;
    }
    const stampedIds = new Map<number, string>();
    const original = baseline.map((row, index) => {
        const rid = rebuiltRowRid(row);
        if (rid !== undefined) stampedIds.set(rid, stampedIds.has(rid) ? "" : row.id);
        // Only a fresh incremental tail carries its own wire item. A sidecar
        // parsed from old ledger JSON cannot prove receipt ownership.
        const item = wire ? wire[index - offset] : rid === undefined ? row : undefined;
        const raw = item && (!item.id || item.id === row.id) && sameResponsesRow(row, item) ? item.rawResponsesItem : undefined;
        return withWireItem(row, raw);
    });
    if (!wire && tailFrom === 0 && stampedIds.size) bindIncrementalCustomCalls(original);
    // The same ledger row may still have its pre-stamp id on the serve leg.
    // Only an actual read of the same rid can bridge it, never a text search.
    const resolved = stampedIds.size ? core.map(row => {
        const rid = rebuiltRowRid(row);
        const id = rid !== undefined ? stampedIds.get(rid) : undefined;
        if (!id || id === row.id) return row;
        const root = baseIdOf(row.id);
        return !root || EGRESS_H_ROOT_RE.test(root) || FLOW_PLACEHOLDER_RE.test(root) ? { ...row, id, rawResponsesItem: undefined } : row;
    }) : core;
    const byId = uniqueRowsById(original);
    const survivors = uniqueRowsById(resolved);
    const rebound = resolved.map(row => {
        if (!byId.has(row.id) && rebuiltRowRid(row) === undefined) return row;
        const source = byId.get(row.id);
        // Repeated private slots must all be filtered before serialization.
        const canBind = source && (survivors.get(row.id) || !isVisibleResponsesMessage(source));
        const raw = canBind && sameResponsesRow(row, source) ? source.rawResponsesItem : undefined;
        return withWireItem(row, raw);
    });
    return { core: rebound, original };
}

// #564: folding + stripKernelSummaries can merge two assistant turns into one
// run, which Responses rejects (run order reasoning* -> message* ->
// function_call*, <=1 reasoning). Rebuild boundaries from the ORIGINAL history
// AFTER dedup: drop a reasoning whose turn body was wholly folded away (keep
// originally-reasoning-only turns), else separate the runs with a user marker.
//
// Markers are recorded in `slots` as they are inserted: that record is the only
// place their provenance exists. It is OUTBOUND-ONLY — no client history
// contains one, so `withoutTurnSeparators` strips them from any analysis pass
// screened against the apply view (#5139).
//
// Returns the repaired array and the markers minted while building it.
export function repairResponsesAssistantOrdering(
    folded: BiliMessage[],
    original: BiliMessage[],
    state?: CompressionState,
): { messages: CoreMessage[]; slots: SeparatorSlot[] } {
    folded = folded.filter(isVisibleResponsesMessage);
    if (state?.blocks.some(block => block.active)) folded = restoreSharedReasoning(folded, original, state);
    const runOf = new Map<string, number>();
    const runHasBody = new Map<number, boolean>();
    let run = 0;
    let inRun = false;
    for (const m of original) {
        if (!isVisibleResponsesMessage(m)) continue;
        if (m.role === "assistant") {
            if (!inRun) { run++; inRun = true; }
            runOf.set(m.id, run);
            if (m.contentType !== "reasoning") runHasBody.set(run, true);
        } else {
            inRun = false;
        }
    }
    const survivorCount = new Map<number, number>();
    for (const m of folded) {
        const r = m.role === "assistant" ? runOf.get(m.id) : undefined;
        if (r !== undefined) survivorCount.set(r, (survivorCount.get(r) ?? 0) + 1);
    }
    const pairEnds = responsesToolPairEnds(folded, m => {
        if (m.contentType !== "tool-call" && m.contentType !== "tool-result") return;
        const raw = m.rawResponsesItem as ResponseInputItem | undefined;
        if (raw && raw.call_id !== m.toolCallId) return;
        const type = raw?.type ?? (m.contentType === "tool-call" ? "function_call" : "function_call_output");
        return { type, call_id: m.toolCallId };
    });

    const out: CoreMessage[] = [];
    const slots: SeparatorSlot[] = [];
    let phase = -1;
    let seenReasoning = false;
    let nativeReasoningRun: number | undefined;
    let pairedThrough = -1;
    let sepSeq = 0;
    const pushSeparator = (): void => {
        sepSeq++;
        const id = `${RESPONSES_TURN_SEPARATOR_ID_PREFIX}${sepSeq}`;
        // The canonical carrier, allocated HERE so the producer — not the codec
        // and not a later reader — is the sole author of this object. It rides
        // the core's existing `rawResponsesItem` sidecar, which `coreToResponses`
        // (single-user-run branch) pushes unchanged once its display text matches
        // the core text, and which `patchResponsesInput` reaches through the same
        // code path for newly inserted cores.
        const carrier: ResponseInputItem = {
            type: "message",
            role: "user",
            content: RESPONSES_TURN_SEPARATOR,
        };
        const marker: BiliMessage = {
            id,
            role: "user",
            contentType: "text",
            text: RESPONSES_TURN_SEPARATOR,
            rawResponsesItem: carrier,
        };
        out.push(marker);
        // Record the marker's identities in the same statement sequence that
        // allocates them. No index is recorded here: the wire index is measured
        // against the final array at send time (see the module header).
        slots.push({ id, core: marker, carrier });
        phase = -1;
        seenReasoning = false;
        nativeReasoningRun = undefined;
        pairedThrough = -1;
    };
    for (const [position, m] of folded.entries()) {
        if (m.role !== "assistant") {
            out.push(m);
            phase = -1;
            seenReasoning = false;
            nativeReasoningRun = undefined;
            pairedThrough = -1;
            continue;
        }
        const kind = m.contentType === "reasoning" ? "reasoning" : m.contentType === "tool-call" ? "tool-call" : "message";
        const r = runOf.get(m.id);
        if (kind === "reasoning" && r !== undefined && runHasBody.get(r) && survivorCount.get(r) === 1) continue;
        // #766 hoists progress trapped inside an answered call group before
        // its calls. A user separator there would strand the native reason.
        const willHoist = r !== undefined && r === nativeReasoningRun && position < pairedThrough;
        if ((kind === "reasoning" && (phase > 0 || seenReasoning)) || (kind === "message" && phase === 2 && !willHoist)) pushSeparator();
        out.push(m);
        if (kind === "reasoning") {
            phase = 0;
            seenReasoning = true;
            if ((m.rawResponsesItem as ResponseInputItem | undefined)?.type === "reasoning") nativeReasoningRun = r;
        } else if (kind === "message") {
            phase = Math.max(phase, 1);
        } else {
            phase = 2;
            if (r !== undefined && r === nativeReasoningRun) {
                pairedThrough = Math.max(pairedThrough, pairEnds.get(position) ?? -1);
            }
        }
    }
    return { messages: out, slots };
}

// Responses puts each sibling call in its own wire slot. Removing the first
// slot can make the generic orphan pass drop their shared reasoning. Restore
// the original item once, only across that gap and before the first surviving
// body item of the same run. A new reasoning or any non-assistant ends it.
function restoreSharedReasoning(folded: BiliMessage[], original: BiliMessage[], state: CompressionState): BiliMessage[] {
    const survivors = uniqueRowsById(folded);
    const sources = uniqueRowsById(original);
    const covered = new Set(Array.from(coveredMessageIds(state), baseIdOf));
    const ranges = state.blocks.filter(block => block.active).flatMap(coveredRangesOf);
    const before = new Map<string, BiliMessage>();
    for (const [i, reason] of original.entries()) {
        if (reason.contentType !== "reasoning" || (reason.rawResponsesItem as ResponseInputItem | undefined)?.type !== "reasoning"
            || !sources.get(reason.id) || survivors.has(reason.id) || !isVisibleResponsesMessage(reason) || isCovered(reason.id, covered)) continue;
        // #9493 synchronizes ids only onto the projection, so an egress
        // message can have the server row id without its ledgerSeq stamp.
        const base = baseIdOf(reason.id);
        const seq = reason.ledgerSeq ?? (EGRESS_R_ROOT_RE.test(base) ? Number(base.slice(1)) : undefined);
        if (seq !== undefined && ranges.some(range => seq >= range.start && seq <= range.end)) continue;
        let first: string | undefined;
        for (let j = i + 1; j < original.length; j++) {
            const sibling = original[j]!;
            if (sibling.role !== "assistant" || (sibling.contentType !== "text" && sibling.contentType !== "tool-call")) break;
            const kept = survivors.get(sibling.id);
            if (!survivors.has(sibling.id)) continue;
            if (j === i + 1 || !kept || !sources.get(sibling.id) || !sameResponsesRow(kept, sibling)) break;
            first ??= sibling.id;
            if (sibling.contentType !== "tool-call") continue;
            const raw = sibling.rawResponsesItem as ResponseInputItem | undefined;
            if ((raw?.type === "function_call" || raw?.type === "custom_tool_call") && kept.rawResponsesItem === raw) before.set(first, reason);
            break;
        }
    }
    if (!before.size) return folded;
    return folded.flatMap(m => {
        const reason = before.get(m.id);
        return reason ? [reason, m] : [m];
    });
}


/**
 * Ownership lookup: the exact carrier object the producer minted → its slot.
 *
 * Built once per body. `Map` keyed by object identity, so nothing about the
 * item's text, its role, an id prefix or its index can ever match.
 */
function carrierOwners(slots: readonly SeparatorSlot[] | null | undefined): Map<ResponseInputItem, SeparatorSlot> {
  const owners = new Map<ResponseInputItem, SeparatorSlot>();
  if (!Array.isArray(slots)) return owners;
  for (const slot of slots) owners.set(slot.carrier, slot);
  return owners;
}

/**
 * Index the producer's carriers in the FINAL wire array by one linear walk.
 *
 * This is the whole mapping: no codec call, no serialization, no comparison of
 * text or ids. The body was built normally, exactly once; the codec emitted each
 * marker's canonical carrier by reference, so a reference hit IS the proof of
 * provenance and its array position IS the wire index.
 *
 * Fail-closed: a carrier that is absent (dropped, replaced, or re-serialized into
 * a new object) produces no claim for that marker, and a claim is recorded only
 * when the item found at the index is still a canonical carrier. Claims are never
 * widened to a neighbour or shifted to compensate for an insertion.
 */
function resolveSeparatorIndexes(
  finalWire: readonly unknown[] | null | undefined,
  slots: readonly SeparatorSlot[] | null | undefined,
): SeparatorClaim[] {
  if (!Array.isArray(finalWire) || !Array.isArray(slots) || slots.length === 0) return [];
  const owners = carrierOwners(slots);
  if (owners.size === 0) return [];
  const claims: SeparatorClaim[] = [];
  for (let index = 0; index < finalWire.length; index++) {
    const slot = owners.get(finalWire[index] as ResponseInputItem);
    if (slot === undefined || !isSeparatorCarrier(finalWire[index])) continue;
    claims.push({ id: slot.id, index, carrier: slot.carrier });
    owners.delete(slot.carrier);
  }
  return claims;
}

/**
 * Does `manifest` still describe `wire` + `body` exactly as the producer left it?
 *
 * Two independent proofs, both required:
 *  1. `manifest.body` is byte-identical to the body being examined — a manifest
 *     for other bytes says nothing about these.
 *  2. every claimed index holds that claim's own carrier object in `wire`, and
 *     that object is still a canonical carrier.
 *
 * This is the entry gate for re-anchoring: a relay may only treat a manifest as
 * live lineage after passing it. Fails closed on any missing array/body.
 */
export function separatorManifestAnchored(
  manifest: SeparatorManifest | undefined,
  wire: readonly unknown[] | null | undefined,
  body: string | null | undefined,
): boolean {
  if (manifest === undefined || typeof body !== "string" || body.length === 0) return false;
  if (manifest.body !== body) return false;
  if (!Array.isArray(wire)) return false;
  for (const claim of manifest.claims) {
    const item = wire[claim.index];
    if (item !== claim.carrier || !isSeparatorCarrier(item, manifest.text)) return false;
  }
  return true;
}

/**
 * Build the manifest the judge consumes, bound to the serialized body.
 *
 * `finalWire` must be the array that becomes `body.input` and `body` the EXACT
 * string the caller is about to send (the one its own single `JSON.stringify`
 * produced — pass that reference, never re-serialize). The binding is what lets a
 * downstream judge, which can only re-parse the bytes, prove the claims belong to
 * the body it is holding: carriers cannot be recovered from a parse, but the body
 * string survives verbatim.
 *
 * `undefined` when this turn produced no marker, when no carrier is present in
 * `finalWire`, or when `body` is not a non-empty string — a marker whose binding
 * cannot be recorded is not exempted at all.
 */
export function collectSeparatorManifest(
  finalWire: readonly unknown[] | null | undefined,
  slots: readonly SeparatorSlot[] | null | undefined,
  body: string | null | undefined,
): SeparatorManifest | undefined {
  if (!Array.isArray(finalWire) || !Array.isArray(slots) || slots.length === 0) return undefined;
  if (typeof body !== "string" || body.length === 0) return undefined;
  const claims = resolveSeparatorIndexes(finalWire, slots);
  if (claims.length === 0) return undefined;
  return { text: RESPONSES_TURN_SEPARATOR, claims, length: finalWire.length, body };
}

/**
 * Re-anchor a manifest's claims onto the FINAL wire array, keeping the binding.
 *
 * The relay sits between prepare and the wire and rewrites the parsed body (compat
 * roles, output steering, `compat.dropFields`, the chain checkpoint). Those
 * transforms can change bytes — a role flip, a stamped checkpoint — without
 * touching any marker, so the prepare-time index list and body string are no
 * longer true statements about the bytes about to leave.
 *
 * The carriers are what make re-anchoring possible: `finalWire` must be the array
 * belonging to `finalBody`, built by those transforms from the SAME parsed graph
 * prepare produced, so every surviving item — marker carriers included — is still
 * the same object reference. Identity, not index, is re-derived:
 *
 *  - a claim survives only when its own `carrier` object is found in `finalWire`
 *    at a canonical carrier position; a transform that replaced, re-serialized or
 *    dropped the item leaves the claim behind;
 *  - indexes are never shifted onto a neighbour, so an inserted checkpoint moves
 *    the claim with its carrier instead of re-pointing it;
 *  - the returned manifest binds to `finalBody` (the caller's own serialized
 *    string, never a re-render), so the judge's byte-equality test still proves
 *    the claims belong to the body it holds.
 *
 * `undefined` when the manifest is absent, `finalBody` is not the exact body the
 * array was serialized to, or no carrier survived — the caller then passes no
 * manifest and the judge exempts nothing (fail closed).
 *
 * One linear walk, one map lookup per item; no codec call, no re-serialization,
 * no per-item `JSON.stringify`.
 */
export function reanchorSeparatorManifest(
  manifest: SeparatorManifest | undefined,
  finalWire: readonly unknown[] | null | undefined,
  finalBody: string | null | undefined,
  origin?: { readonly wire: readonly unknown[] | null | undefined; readonly body: string | null | undefined },
): SeparatorManifest | undefined {
  if (!manifest || !Array.isArray(finalWire)) return undefined;
  if (typeof finalBody !== "string" || finalBody.length === 0) return undefined;
  if (manifest.claims.length === 0) return undefined;
  // When the caller can name the graph this step started from, the manifest must
  // prove itself against THAT graph and body before any claim is carried over.
  // Without the proof, object identity in `finalWire` could belong to a different
  // lineage that merely happens to hold the same references.
  if (origin !== undefined && !separatorManifestAnchored(manifest, origin.wire, origin.body)) return undefined;
  // Provenance of the INPUT to this step: each claim is still its own carrier's
  // claim. Anything else (a forged/synthetic manifest) yields no re-anchor.
  const expected = new Map<unknown, SeparatorClaim>();
  for (const claim of manifest.claims) expected.set(claim.carrier, claim);
  if (expected.size === 0) return undefined;
  const claims: SeparatorClaim[] = [];
  for (let index = 0; index < finalWire.length; index++) {
    const item = finalWire[index];
    const claim = expected.get(item);
    if (claim === undefined) continue;
    if (!isSeparatorCarrier(item, manifest.text)) continue;
    claims.push({ id: claim.id, index, carrier: claim.carrier });
    expected.delete(item);
  }
  if (claims.length === 0) return undefined;
  return { text: manifest.text, claims, length: finalWire.length, body: finalBody };
}

/**
 * The wire indexes a manifest legitimately owns in the body being judged.
 *
 * Provenance here is BODY EQUALITY plus exact index: the caller passes the body
 * string it is about to send (or is parsing), and the claims survive only when
 * that string is byte-for-byte the one the claims were proven against. A rewrite
 * that changed a single byte — an egress transform, a re-serialize, a patched
 * payload — fails this test and no index is exempt.
 *
 * Because carriers cannot be recovered from a parse, the index is then validated
 * by the canonical carrier SHAPE at that exact position. That shape check is
 * validation of an already-proven claim, never evidence of ownership on its own:
 * the claim's existence is established by the body binding above, so identical
 * client text at any other index is not reached by this function at all.
 *
 * A non-string / unmatched body, a shorter array, or a missing carrier at a
 * claimed index drops that index; nothing is widened or shifted.
 */
export function separatorProvenanceSet(
  manifest: SeparatorManifest | undefined,
  wire: readonly unknown[] | null | undefined,
  body: string | null | undefined,
): ReadonlySet<number> {
  const owned = new Set<number>();
  if (!manifest || !Array.isArray(wire)) return owned;
  if (typeof body !== "string" || body.length === 0) return owned;
  if (body !== manifest.body) return owned;
  for (const claim of manifest.claims) {
    if (claim.index >= wire.length) continue;
    if (!isSeparatorCarrier(wire[claim.index], manifest.text)) continue;
    owned.add(claim.index);
  }
  return owned;
}

