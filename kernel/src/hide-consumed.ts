import { clampPrefix } from "./truncate.js";
import { BLOCKED_REF } from "./refs.js";
import { COMPRESS_TOOL_NAME } from "./compress-tools.js";
import { parseCompressArgs } from "./parse-compress-input.js";
import type { CompressionState, CoreMessage } from "./types.js";

// Orphaned compress calls (no matching block — failed attempts, or historical
// calls whose blocks predate compressCallId recording) stay visible until a REAL
// fold gives a cache-safe place to remove them (#3769). Failures must remain
// observable or a deterministic model re-issues the same no-op compress forever
// (billion-context-pi #9: 3,849 identical calls over 5h13m under keep=0), AND a
// quiet turn must never move the cached prefix breakpoint forward just to delete
// a few hundred chars of old failure residue — the old keep-last-two rotation did
// exactly that (hid the oldest failure on EVERY turn, seam cost far exceeding the
// bytes removed). Now: between folds nothing is swept; on a fold the node sweeps
// orphans at/after the fold's earliest start ref onto the persistent
// sweptOrphanCallIds set (they stay hidden forever), leaving orphans before it
// visible. Residue is bounded by fold cadence, not a fixed pair count.

export interface HideConsumedResult {
  messages: CoreMessage[];
  hidden: number;
  /** Padded refs of ALL currently-hidden orphan compress call/result messages
   *  (the persistent swept set, not just this pass). Consumed by boundary
   *  resolution to snap a range endpoint onto a hidden-but-intact orphan (#396). */
  hiddenOrphanRefs: string[];
  /** Orphan call ids newly swept by THIS pass (only when a fold was pending);
   *  the node unions these into state.sweptOrphanCallIds. Empty on quiet turns. */
  newlySweptCallIds: string[];
}

function rangeKey(startRef: string, endRef: string): string {
  return `${startRef}::${endRef}`;
}

// #3769: does this call's args quote the folded range of an ACTIVE block? Such a
// re-sent pair IS that block's summary carrier — the host strips the in-place
// anchor only while it rides the history (stripKernelSummaries, #1567/#2042) —
// so the fold-gated sweep must leave it alone. Recognition delegates to
// quotedRangeKeys, whose canonical-parser leg covers the current line form
// ("m00150–m00220 topic\n<summary>") that the legacy field extraction cannot
// see — a call the kernel will execute is a call the sweep recognizes.
// Unparseable args fail safe as NOT a carrier (under-sweep is safe,
// over-sweep is not).
function quotesActiveBlock(
  text: string | undefined,
  activeRangeKeys: Set<string>,
): boolean {
  for (const key of quotedRangeKeys(text)) {
    if (activeRangeKeys.has(key)) return true;
  }
  return false;
}

// Numeric position of a padded ref (mNNNNN -> NNNNN); null when unmapped/blocked
// so the caller treats it as "position unknown" and never sweeps on a guess.
// Exported: applyCompression derives the fold sweep marker from covered message
// refs through the same helper so both sides agree on "unknown" (#3769).
export function refNum(ref: string | undefined): number | null {
  if (!ref || ref === BLOCKED_REF) return null;
  const n = Number(ref.replace(/\D/g, ""));
  return Number.isFinite(n) ? n : null;
}

// Named return type (not inline): with the object literal in the signature,
// prettier's layout heuristic was not idempotent here (#416).
interface ParsedCallText {
  prefix: string;
  obj: Record<string, unknown>;
  content: unknown[];
  contentWasString: boolean;
}

// Adapters (pi) persist the rendered ref tag in front of the tool-call text,
// so the JSON args no longer start at index 0. Locate the first "{" instead of
// parsing the raw text — the prefix is preserved on output.
function parseCallText(text: string | undefined): ParsedCallText | null {
  const raw = text ?? "";
  const start = raw.indexOf("{");
  if (start < 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.slice(start));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const obj = parsed as Record<string, unknown>;
  let content: unknown[] | null = null;
  let contentWasString = false;
  if (Array.isArray(obj.content)) {
    content = obj.content;
  } else if (typeof obj.content === "string") {
    // Non-strict-tool providers (qwen etc.) sometimes stringify the content
    // array inside the JSON args; the compress tool accepts it, so the
    // rewrite must too. Measured: ALL 52 calls in the billion-context-pi
    // #336 storm session used this form (#230).
    contentWasString = true;
    try {
      const inner: unknown = JSON.parse(obj.content);
      if (Array.isArray(inner)) content = inner;
    } catch {
      content = null;
    }
  }
  if (!content || content.length === 0) return null;
  return { prefix: raw.slice(0, start), obj, content, contentWasString };
}

// Range keys a compress call's args quote. Two recognizers, unioned:
// the field extraction (startId/endId, messageId fallback) covers exactly
// what rewriteCompressText consumes, and the canonical compress-args parser
// covers every wire shape applyCompression accepts — including the current
// line form ("m00150–m00220 topic\n<summary>") that field extraction cannot
// see. Reusing the eligibility grammar keeps quote recognition from drifting
// off what the kernel will actually execute (#7487: the dsh line-form call
// was invisible here, so a carrier could be swept into a zero-carrier fold).
function quotedRangeKeys(text: string | undefined): Set<string> {
  const out = new Set<string>();
  const parsed = parseCallText(text);
  if (parsed) {
    for (const entry of parsed.content) {
      if (!entry || typeof entry !== "object") continue;
      const e = entry as Record<string, unknown>;
      const s =
        typeof e.startId === "string"
          ? e.startId
          : typeof e.messageId === "string"
            ? e.messageId
            : "";
      const end =
        typeof e.endId === "string"
          ? e.endId
          : typeof e.messageId === "string"
            ? e.messageId
            : "";
      if (s && end) out.add(rangeKey(s, end));
    }
  }
  if (text !== undefined && text.length > 0) {
    try {
      // Adapters (pi) persist the rendered ref tag in front of the tool-call
      // text; the args start at the first "{".
      const start = text.indexOf("{");
      const { ranges } = parseCompressArgs(start >= 0 ? text.slice(start) : text);
      for (const range of ranges) out.add(rangeKey(range.startRef, range.endRef));
    } catch {
      // Unparseable: the field extraction above already ran; recognizing
      // nothing more keeps the fail-safe direction (under-sweep).
    }
  }
  return out;
}

function rewriteCompressText(
  text: string | undefined,
  liveKeys: Set<string>,
  stub: boolean,
): string | null {
  const parsed = parseCallText(text);
  if (!parsed) return null;
  const { prefix, obj, content, contentWasString } = parsed;

  const kept = content.filter((entry): entry is Record<string, unknown> => {
    if (!entry || typeof entry !== "object") return false;
    const e = entry as Record<string, unknown>;
    const s =
      typeof e.startId === "string"
        ? e.startId
        : typeof e.messageId === "string"
          ? e.messageId
          : "";
    const end =
      typeof e.endId === "string"
        ? e.endId
        : typeof e.messageId === "string"
          ? e.messageId
          : "";
    return liveKeys.has(rangeKey(s, end));
  });

  if (kept.length === 0) return null;

  // Nothing filtered and no stub: re-serializing would at best be a no-op and
  // at worst normalize bytes the provider already cached — keep the original.
  if (kept.length === content.length && !stub) return null;

  return prefix +
    serializeCompacted(obj, kept, contentWasString, stub).text;
}

// Long-summary compaction of kept compress-call args (#336): where a RENDERED
// acp_summary anchor rides the wire next to the call, the args duplicate the
// block's full summary (measured ~22K tokens on long sessions, #336) and a
// leading stub is enough for recall — the block remains the durable record.
//
// Scope (re-scoped by #6965): #4311 suppresses the anchor render exactly while
// the ORIGINATING bare-name call is visible in the view, so for that call the
// stub no longer deduplicates against anything — it deletes the summary's ONLY
// wire carrier (plain-string args, which parseCallText cannot touch, always
// kept the full text; the JSON-array shape lost it). Bare-name calls therefore
// keep full summaries in their kept args. Foreign-name carriers (whose host
// call id never enters prune's visibleCompressCallIds, so the anchor DOES
// render beside them) and orphan calls (no block ⇒ no anchor ⇒ nothing but
// tokens at stake) keep the stub.
const SUMMARY_STUB_CHARS = 200;

function compactEntry(entry: unknown, stub: boolean): unknown {
  if (!entry || typeof entry !== "object") return entry;
  const e = entry as Record<string, unknown>;
  if (!stub) return entry;
  if (typeof e.summary !== "string" || e.summary.length <= SUMMARY_STUB_CHARS)
    return entry;
  return {
    ...e,
    summary: `${clampPrefix(e.summary, SUMMARY_STUB_CHARS - 1)}…`,
  };
}

function serializeCompacted(
  obj: Record<string, unknown>,
  content: unknown[],
  contentWasString: boolean,
  stub: boolean,
): { text: string; changed: boolean } {
  let changed = false;
  const compacted = content.map((entry) => {
    const out = compactEntry(entry, stub);
    if (out !== entry) changed = true;
    return out;
  });
  // Preserve the original shape: a stringified content array stays a string
  // so downstream text comparisons and replays are unaffected.
  const outContent = contentWasString ? JSON.stringify(compacted) : compacted;
  return { text: JSON.stringify({ ...obj, content: outContent }), changed };
}

function compactCompressText(
  text: string | undefined,
  stub: boolean,
): string | null {
  const parsed = parseCallText(text);
  if (!parsed) return null;
  const { prefix, obj, content, contentWasString } = parsed;
  const { text: out, changed } = serializeCompacted(
    obj,
    content,
    contentWasString,
    stub,
  );
  return changed ? prefix + out : null;
}

// #8122: true when the tool-call at index i is the SIGNATURE ANCHOR of its
// parallel-call group — the FIRST consecutive tool-call, carrying a thought
// signature, with at least one sibling tool-call following it.
//
// Gemini (and the signed-thinking family generally) verifies the turn's
// thought signature on the FIRST functionCall part of a model turn. Hiding
// that anchor while an unsigned sibling survives orphans the signature: the
// surviving group now starts at an unsigned call and the next native-Gemini
// request 400s ("Function call is missing a thought_signature"). The hide pass
// must therefore keep the anchor visible. The signature sidecar rides the core
// verbatim (the BiliMessage contract — the kernel's `{ ...message }` copies
// carry it through) and is read STRUCTURALLY here, the same way protected.ts
// reads the media sidecars, so the kernel stays free of a src/wire/ import.
function isSignatureAnchorAt(
  messages: CoreMessage[],
  i: number,
): boolean {
  // Not the first of its consecutive tool-call group: an earlier call already
  // fronts the group, so hiding this one cannot orphan the leading signature.
  if (i > 0 && messages[i - 1]!.contentType === "tool-call") return false;
  const m = messages[i]! as CoreMessage & {
    googleThoughtSignature?: string;
    thinkingSignature?: string;
  };
  const signed =
    (typeof m.googleThoughtSignature === "string" &&
      m.googleThoughtSignature.length > 0) ||
    (typeof m.thinkingSignature === "string" &&
      m.thinkingSignature.length > 0);
  if (!signed) return false;
  // A sibling tool-call follows: with none, the group is empty after the hide
  // and there is nothing to orphan (a standalone compress exchange still hides).
  return (
    i + 1 < messages.length && messages[i + 1]!.contentType === "tool-call"
  );
}

// #8153: the LINE FORM is the current compress contract ("m00150–m0220 topic\n
// <summary>" as one `content` string). It is a fold's SUMMARY CARRIER exactly
// like the array form, but every legacy path in this file (parseCallText,
// rewrite/compact) only sees the array form — so a successful line-form pair
// lands in history verbatim and stays there for the life of the session:
// the cached prefix ratchets ~10-45KB per fold (measured: 44 pairs, 172KB of
// args + 49KB of receipts standing in one session's every outgoing request).
// Recognition MUST use the canonical compress-args grammar (parseCompressArgs)
// so carrier recognition cannot drift off what the kernel executes (#7487),
// and unparseable args fail safe as NOT a carrier (under-retire is safe,
// over-retire is not — a retired pair the model still needs is content loss).
function isLineFormCall(text: string | undefined): boolean {
  const raw = text ?? "";
  const start = raw.indexOf("{");
  if (start < 0) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.slice(start));
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.content !== "string") return false;
  const content = obj.content;
  if (content.trim().length === 0) return false;
  // A stringified JSON array is the qwen #230 shape, not the line form.
  try {
    if (Array.isArray(JSON.parse(content))) return false;
  } catch {
    // not JSON at all — line-form candidate; the grammar below decides.
  }
  try {
    // The grammar takes the FULL args text (same input shape as
    // quotedRangeKeys' canonical leg), not the bare content string.
    // MESSAGE refs only: a b-ref range ("b1–b3 topic") is a TIER-DISTILL
    // call, not a raw-range summary carrier — its args summarize blocks, and
    // retiring one would strip a record this ledger view cannot map to a
    // fold. Under-retire is the safe direction (see header).
    const ranges = parseCompressArgs(raw.slice(start)).ranges;
    return (
      ranges.length > 0 &&
      ranges.every((r) => r.startRef.startsWith("m") && r.endRef.startsWith("m"))
    );
  } catch {
    return false;
  }
}

// #8153: recall-pointer rewrites for an AGED successful line-form pair. The
// call args become a stub pointing at the block ledger (decompress restores
// the exact summary text), and the receipt keeps the success prefix the
// carrier regime reads (invariant-judge COMPRESS_RECEIPT_PREFIX, #4401) while
// dropping the per-block lines that duplicate the block ledger. Both stubs
// are byte-stable: a stub is not re-recognized as a line-form carrier (its
// content quotes no refs), so the next pass leaves it untouched.
function staleCallStub(blockIds: string): string {
  const first = blockIds.split(", ")[0] ?? "";
  return JSON.stringify({
    content: `[stale compress — summary archived${blockIds ? ` in block(s) ${blockIds}` : ""}${first ? `; restore with decompress({ blockId: "${first}" })` : ""}]`,
  });
}

function staleResultStub(blockIds: string): string {
  return `[Compressed — stale pair retired to a recall pointer; summary archived${blockIds ? ` in block(s) ${blockIds}` : ""}, restore with decompress; see the block ledger above for the full record`;
}

export function hideConsumedCompressCalls(
  state: CompressionState,
  messages: CoreMessage[],
  isCompressTool: (toolName: string) => boolean = (name) =>
    name === COMPRESS_TOOL_NAME,
): HideConsumedResult {
  const allBlockCallIds = new Set<string>();
  const activeCallIds = new Set<string>();
  const liveRangeKeysByCallId = new Map<string, Set<string>>();
  const legacyLiveByCallId = new Set<string>();
  // Range keys over ALL blocks / ACTIVE blocks only — identity-by-range for
  // foreign-name carriers whose synthetic block id never equals the re-sent
  // host call id (#2970). Only consulted for non-bare-name calls, so the
  // proxy / in-process path is untouched.
  const anyBlockRangeKeys = new Set<string>();
  const activeRangeKeys = new Set<string>();
  for (const block of state.blocks) {
    if (!block.compressCallId) continue;
    allBlockCallIds.add(block.compressCallId);
    if (block.startRef !== undefined && block.endRef !== undefined) {
      anyBlockRangeKeys.add(rangeKey(block.startRef, block.endRef));
    }
    if (!block.active) continue;
    activeCallIds.add(block.compressCallId);
    if (block.startRef === undefined || block.endRef === undefined) {
      legacyLiveByCallId.add(block.compressCallId);
      continue;
    }
    activeRangeKeys.add(rangeKey(block.startRef, block.endRef));
    let keys = liveRangeKeysByCallId.get(block.compressCallId);
    if (!keys) {
      keys = new Set<string>();
      liveRangeKeysByCallId.set(block.compressCallId, keys);
    }
    keys.add(rangeKey(block.startRef, block.endRef));
  }

  // #8312 (refined): which blocks were CONSUMED by a higher tier — i.e. appear
  // in some block's directBlockIds (distilled into a parent). Mirrors sync.ts's
  // consumedBlockIds. A compress call whose block is consumed is a REDUNDANT
  // carrier: the summary now lives in the distill block, and the distill call is
  // the visible receipt. A block that is merely presence-lost / expanded /
  // retired is NOT consumed; hiding its call is the #8319 one-way ratchet (the
  // call is the block's only reactivation signal), so those stay visible.
  const consumedBlockIds = new Set<string>();
  for (const block of state.blocks) {
    for (const consumedId of block.directBlockIds) consumedBlockIds.add(consumedId);
  }
  // callId -> true only when EVERY block it claims is consumed (hide only then;
  // a single presence-lost claim keeps the call visible to protect #8319).
  const consumedCarrierByCallId = new Map<string, boolean>();
  for (const block of state.blocks) {
    if (!block.compressCallId) continue;
    const consumed = consumedBlockIds.has(block.blockId);
    const prev = consumedCarrierByCallId.get(block.compressCallId);
    consumedCarrierByCallId.set(
      block.compressCallId,
      prev === undefined ? consumed : prev && consumed,
    );
  }

  type Fate = "active" | "inactive" | "orphan";
  const resolveFate = (message: CoreMessage): Fate => {
    const id = message.toolCallId;
    if (id && activeCallIds.has(id)) return "active";
    if (id && allBlockCallIds.has(id)) return "inactive";
    // Foreign-name carriers resolve by the range they quote (their block's
    // startRef/endRef). Bare-name is always id-matched, so this branch is
    // unreachable for it — stated explicitly so it cannot drift onto that path.
    if (!id || message.toolName === COMPRESS_TOOL_NAME) return "orphan";
    const quoted = quotedRangeKeys(message.text);
    for (const k of quoted) if (activeRangeKeys.has(k)) return "active";
    for (const k of quoted) if (anyBlockRangeKeys.has(k)) return "inactive";
    return "orphan";
  };

  const infos: { isCompressCall: boolean; fate: Fate }[] = messages.map(
    (message) => {
      const isCompressCall =
        !!message.toolName &&
        isCompressTool(message.toolName) &&
        message.contentType === "tool-call";
      return {
        isCompressCall,
        fate: isCompressCall ? resolveFate(message) : "orphan",
      };
    },
  );

  // #3769: orphans are removed only where a real fold already moved the cached
  // breakpoint. sweptSet holds orphans removed on earlier folds (persistent +
  // monotonic across turns/restarts/upgrades); pendingOrphanSweepMinRef carries
  // this fold's earliest start ref so we additionally sweep orphans at/after it.
  // Orphans before it sit in the still-cached prefix and stay visible; with no
  // fold pending nothing new is swept, so a quiet turn never breaks the prefix.
  // Orphans quoting an ACTIVE block's folded range are that block's summary
  // carrier (#1567) and are exempt from the sweep (quotesActiveBlock).
  const sweptSet = new Set(state.sweptOrphanCallIds ?? []);
  const foldMinRef = state.pendingOrphanSweepMinRef;
  const newlySweptCallIds: string[] = [];

  const keepCallIds = new Set<string>();
  const hiddenCallIds = new Set<string>();
  for (let i = 0; i < messages.length; i++) {
    const info = infos[i]!;
    const callId = messages[i]!.toolCallId;
    if (!info.isCompressCall || !callId) continue;
    let hide = false;
    // #8312 (refined): a compress call whose block was CONSUMED by a higher
    // tier (distilled into a parent block) is a redundant carrier — its summary
    // now lives in the distill block and the distill call is the visible
    // receipt, so the aged pair is pure context noise. Hide it (this is the
    // t1-distilled-into-t2 cleanup; master hid ALL inactive calls here, which
    // also hid presence-lost carriers and caused the #8319 ratchet). A block
    // that is merely presence-lost / expanded / retired is NOT consumed: hiding
    // its call drops hasVisibleCompressCall(view) to false, syncBlocks' freshFold
    // exemption lapses and the block can never recover its activity, leaving the
    // summary only in an inactive block decompress refuses to read (#8319). So
    // keep those visible. Orphans (#3769 — a failed / re-issued compress with no
    // block behind it) are swept below. #8153 still retires AGED line-form pairs
    // to recall pointers, and it only ever sees calls that are NOT in
    // hiddenCallIds.
    if (info.fate === "inactive" && consumedCarrierByCallId.get(callId) === true) {
      hide = true;
    } else if (info.fate === "orphan") {
      const ref = state.messageRefs.byRaw[messages[i]!.id];
      const rememberedHidden: string[] = state.hiddenOrphanRefs ?? [];
      if (sweptSet.has(callId)) {
        hide = true;
      } else if (ref && rememberedHidden.includes(ref)) {
        // Pre-#3769 states persisted the rotation's hidden set as message refs
        // (hiddenOrphanRefs). Honor it on upgrade: resurrecting a pair the old
        // kernel already removed would re-insert it mid-history and break the
        // cached prefix again. The set self-perpetuates — rememberHiddenRef
        // re-records these refs on every pass they stay hidden.
        hide = true;
      } else if (foldMinRef !== undefined && !quotesActiveBlock(messages[i]!.text, activeRangeKeys)) {
        const num = refNum(ref);
        if (num !== null && num >= foldMinRef) {
          hide = true;
          newlySweptCallIds.push(callId);
        }
      }
    }
    if (hide) hiddenCallIds.add(callId);
    else keepCallIds.add(callId);
  }

  // #8122: a hidden compress call that fronts its parallel group AND carries
  // the turn's thought signature is the signature anchor — hiding it orphans
  // the signature and 400s the next native-Gemini request. Move such anchors
  // back to the kept set so the signed call (and its result) stay visible and
  // the signature replays on its original part.
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i]!;
    if (message.contentType !== "tool-call" || !message.toolCallId) continue;
    if (!hiddenCallIds.has(message.toolCallId)) continue;
    if (!isSignatureAnchorAt(messages, i)) continue;
    hiddenCallIds.delete(message.toolCallId);
    keepCallIds.add(message.toolCallId);
  }

  const fateByCallId = new Map<string, Fate>();
  for (let i = 0; i < messages.length; i++) {
    const info = infos[i]!;
    const callId = messages[i]!.toolCallId;
    if (info.isCompressCall && callId) fateByCallId.set(callId, info.fate);
  }

  // #8153: recall-pointer retirement of AGED successful line-form pairs.
  // The LATEST successful pair stays intact — its receipt is how the model
  // confirms its own compress worked, and stripping it makes the next model
  // turn re-issue the call believing it failed. A pair is stubbed ONLY when
  // its claim on every block is UNIQUE: the call is the sole claimant of each
  // block it touches, whether by the ledger's direct id (block.compressCallId,
  // recorded from the call's toolCallId in every lane — proxy and plugin,
  // #2970) or by the block's quoted range. #8082 invariant: two visible calls
  // can quote the same range (a legacy fold the host resends twice) — then
  // nothing is guessed and the record is left alone, even if the ledger has
  // since attributed the block to the first of them. Under-stubbing only
  // costs the savings on those rare pairs.
  const blockIdsByCallId = new Map<string, string[]>();
  const blockIdsByRangeKey = new Map<string, string[]>();
  const activeBlockIds = new Set<string>();
  for (const block of state.blocks) {
    if (!block.blockId) continue;
    if (block.active) activeBlockIds.add(block.blockId);
    if (block.compressCallId) {
      const byId = blockIdsByCallId.get(block.compressCallId) ?? [];
      byId.push(block.blockId);
      blockIdsByCallId.set(block.compressCallId, byId);
    }
    if (block.startRef !== undefined && block.endRef !== undefined) {
      const k = rangeKey(block.startRef, block.endRef);
      const byRange = blockIdsByRangeKey.get(k) ?? [];
      byRange.push(block.blockId);
      blockIdsByRangeKey.set(k, byRange);
    }
  }
  // Pointers name LIVE blocks first: a range key can carry a superseded
  // (inactive) block beside the one that replaced it, and a recall pointer
  // leading with the dead row is recoverable-but-wrong. The inactive fallback
  // keeps the pointer when the ledger holds nothing active for the claim.
  const preferActive = (ids: string[]): string[] => {
    const act = ids.filter((bid) => activeBlockIds.has(bid));
    return act.length > 0 ? act : ids;
  };
  const pairedResultText = (
    index: number,
    callId: string,
  ): string | undefined => {
    // The pair's result carries the call's unique toolCallId; the search is
    // over the whole remainder of the view, so no early-break is needed.
    for (let j = index + 1; j < messages.length; j++) {
      const m = messages[j]!;
      if (m.contentType !== "tool-result") continue;
      if (m.toolCallId === callId) return m.text;
    }
    return undefined;
  };
  // Bare-name only: foreign-name (MCP-dialect) receipts are host-shaped and
  // stay under the existing array-form/visibility rules.
  const isSuccessfulLineForm = (
    index: number,
    message: CoreMessage,
  ): boolean =>
    message.toolName === COMPRESS_TOOL_NAME &&
    !!message.toolCallId &&
    isLineFormCall(message.text) &&
    (pairedResultText(index, message.toolCallId!) ?? "").startsWith(
      "[Compressed ",
    );
  const staleBlockIds = (callId: string): string => {
    const direct = blockIdsByCallId.get(callId);
    return direct && direct.length > 0 ? preferActive(direct).join(", ") : "";
  };
  const claimedBlocks = (index: number, callId: string): string[] => {
    const out: string[] = [];
    const direct = blockIdsByCallId.get(callId);
    if (direct) for (const bid of direct) if (!out.includes(bid)) out.push(bid);
    for (const k of quotedRangeKeys(messages[index]!.text)) {
      const byRange = blockIdsByRangeKey.get(k);
      if (byRange) for (const bid of byRange) if (!out.includes(bid)) out.push(bid);
    }
    return out;
  };
  let newestLineFormSuccess = -1;
  const successLineFormIndices: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    const info = infos[i]!;
    if (!info.isCompressCall || hiddenCallIds.has(messages[i]!.toolCallId ?? ""))
      continue;
    if (isSuccessfulLineForm(i, messages[i]!)) {
      newestLineFormSuccess = i;
      successLineFormIndices.push(i);
    }
  }
  // Per-block claimants across ALL visible successful line-form calls (direct
  // ledger id or quoted block range), used for the #8082 uniqueness gate.
  const claimants = new Map<string, Set<string>>();
  for (const i of successLineFormIndices) {
    const callId = messages[i]!.toolCallId!;
    for (const bid of claimedBlocks(i, callId)) {
      const s = claimants.get(bid) ?? new Set<string>();
      s.add(callId);
      claimants.set(bid, s);
    }
  }
  const staleLineFormCallIds = new Set<string>();
  const staleBlockIdsByCall = new Map<string, string>();
  if (newestLineFormSuccess >= 0) {
    for (let i = 0; i < newestLineFormSuccess; i++) {
      const info = infos[i]!;
      const message = messages[i]!;
      if (!info.isCompressCall || hiddenCallIds.has(message.toolCallId ?? ""))
        continue;
      if (!isSuccessfulLineForm(i, message)) continue;
      // #8122/#8153: never rewrite the args of a SIGNED call (KDD#10).
      // Gemini verifies the turn's thought signature on the first
      // functionCall part; whether it also binds the argument bytes is
      // unknown, so the conservative rule is to leave signed calls full
      // (same posture as #8124's anchor-keep: signed calls are not the
      // place to burn cache bytes).
      const signed = message as CoreMessage & {
        googleThoughtSignature?: string;
        thinkingSignature?: string;
      };
      if (
        (typeof signed.googleThoughtSignature === "string" &&
          signed.googleThoughtSignature.length > 0) ||
        (typeof signed.thinkingSignature === "string" &&
          signed.thinkingSignature.length > 0)
      )
        continue;
      const callId = message.toolCallId!;
      const blocks = claimedBlocks(i, callId);
      // #8082: stub only when this call is the SOLE claimant of every block it
      // claims — a shared claimant (e.g. a clone quoting the same range of a
      // resent legacy fold) means the record is left alone.
      if (blocks.length === 0) continue;
      const unique = blocks.every((bid) => {
        const s = claimants.get(bid);
        return s !== undefined && s.size === 1 && s.has(callId);
      });
      if (!unique) continue;
      staleLineFormCallIds.add(callId);
      staleBlockIdsByCall.set(callId, staleBlockIds(callId) || preferActive(blocks).join(", "));
    }
  }

  let hidden = 0;
  const hiddenOrphanRefs: string[] = [];
  const rememberHiddenRef = (message: CoreMessage): void => {
    const fate = message.toolCallId
      ? fateByCallId.get(message.toolCallId)
      : undefined;
    if (fate !== "orphan") return;
    const ref = state.messageRefs.byRaw[message.id];
    if (ref && ref !== BLOCKED_REF && !hiddenOrphanRefs.includes(ref)) {
      hiddenOrphanRefs.push(ref);
    }
  };
  const result: CoreMessage[] = [];
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i]!;
    const info = infos[i]!;
    if (
      info.isCompressCall &&
      (!message.toolCallId || hiddenCallIds.has(message.toolCallId))
    ) {
      hidden++;
      rememberHiddenRef(message);
      continue;
    }
    if (
      message.contentType === "tool-result" &&
      message.toolCallId &&
      hiddenCallIds.has(message.toolCallId)
    ) {
      hidden++;
      rememberHiddenRef(message);
      continue;
    }
    // #8153: retire an AGED successful line-form pair to a recall pointer
    // (boundary and recognition above). The call's args become a stub; the
    // receipt keeps the "[Compressed " success prefix the carrier regime
    // reads (invariant-judge, #4401) so the fold's regime marking survives.
    if (
      info.isCompressCall &&
      message.toolCallId &&
      staleLineFormCallIds.has(message.toolCallId)
    ) {
      // Preserve any pre-JSON prefix (adapters persist the rendered ref tag
      // in front of the args, same as parseCallText's prefix handling).
      const raw = message.text ?? "";
      const start = raw.indexOf("{");
      const prefix = start > 0 ? raw.slice(0, start) : "";
      result.push({
        ...message,
        text: prefix + staleCallStub(staleBlockIdsByCall.get(message.toolCallId) ?? ""),
      });
      continue;
    }
    if (
      message.contentType === "tool-result" &&
      message.toolCallId &&
      staleLineFormCallIds.has(message.toolCallId)
    ) {
      result.push({
        ...message,
        text: staleResultStub(staleBlockIdsByCall.get(message.toolCallId) ?? ""),
      });
      continue;
    }
    if (
      info.isCompressCall &&
      message.toolCallId &&
      keepCallIds.has(message.toolCallId)
    ) {
      let liveKeys = liveRangeKeysByCallId.get(message.toolCallId);
      if (
        !liveKeys &&
        !legacyLiveByCallId.has(message.toolCallId) &&
        message.toolName !== COMPRESS_TOOL_NAME
      ) {
        // Foreign-name carrier: derive live ranges from what it quotes (its own
        // block's active ranges) — the by-callId index is keyed on the synthetic
        // block id, not the host call id.
        const derived = new Set<string>();
        for (const k of quotedRangeKeys(message.text)) {
          if (activeRangeKeys.has(k)) derived.add(k);
        }
        liveKeys = derived;
      }
      // #6965: only stub where a rendered anchor rides beside the call (see
      // the SUMMARY_STUB_CHARS note above): foreign-name carriers and orphan
      // calls. A visible bare-name call is its block's SOLE full-summary
      // carrier on the wire — #4311 suppresses the anchor render while it is
      // visible, so stubbing its args would leave the summary nowhere.
      const stub =
        message.toolName !== COMPRESS_TOOL_NAME || info.fate === "orphan";
      if (
        liveKeys &&
        liveKeys.size > 0 &&
        !legacyLiveByCallId.has(message.toolCallId)
      ) {
        const rewritten = rewriteCompressText(message.text, liveKeys, stub);
        if (rewritten !== null) {
          result.push({ ...message, text: rewritten });
          continue;
        }
      }
      const compacted = compactCompressText(message.text, stub);
      if (compacted !== null) {
        result.push({ ...message, text: compacted });
        continue;
      }
    }
    result.push(message);
  }

  return { messages: result, hidden, hiddenOrphanRefs, newlySweptCallIds };
}
