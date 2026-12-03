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

  return prefix + serializeCompacted(obj, kept, contentWasString).text;
}

// Live compress-call args duplicate every range's full summary text while the
// rendered acp_summary message already carries it — on long sessions the
// duplication alone measured ~22K tokens (billion-context-pi #336). Keep a
// leading stub for recall; the block remains the durable record.
const SUMMARY_STUB_CHARS = 200;

function compactEntry(entry: unknown): unknown {
  if (!entry || typeof entry !== "object") return entry;
  const e = entry as Record<string, unknown>;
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
): { text: string; changed: boolean } {
  let changed = false;
  const compacted = content.map((entry) => {
    const out = compactEntry(entry);
    if (out !== entry) changed = true;
    return out;
  });
  // Preserve the original shape: a stringified content array stays a string
  // so downstream text comparisons and replays are unaffected.
  const outContent = contentWasString ? JSON.stringify(compacted) : compacted;
  return { text: JSON.stringify({ ...obj, content: outContent }), changed };
}

function compactCompressText(text: string | undefined): string | null {
  const parsed = parseCallText(text);
  if (!parsed) return null;
  const { prefix, obj, content, contentWasString } = parsed;
  const { text: out, changed } = serializeCompacted(
    obj,
    content,
    contentWasString,
  );
  return changed ? prefix + out : null;
}

// #8153 mechanism 3 — line-form carrier retirement.
//
// The current tool contract sends compress args as a LINE form
// ({"content": "m00150–m0220 topic\n<summary>"} — a single plain string, not a
// JSON array). The legacy array-form stub path (parseCallText) cannot see it,
// so every successful fold left a full-args call+receipt pair in the outbound
// context forever (#8118: 29 pairs ≈ 113KB ≈ 40% of a 131k-token session).
// Retire the OLDER successful line-form exchanges: the newest one keeps full
// args + receipt (a missing receipt reads as a failure to the model), the rest
// get a short pointer carrying the REAL block id(s) the fold created + a short
// success line. Failed receipts, pending exchanges (no success receipt), and
// the legacy JSON array form (#6965 territory) are untouched.

/** Successful compress receipts start with this prefix (failure receipts use
 *  "[Compression …" — note the 'i' — so this prefix is unambiguous). */
const COMPRESS_SUCCESS_PREFIX = "[Compressed";

/** True when a compress call's text is the current LINE form: `content` is a
 *  plain string (not a JSON array, not a stringified array) that the canonical
 *  compress-args grammar parses into at least one range. Recognition goes
 *  through parseCompressArgs so the stub never drifts off what the kernel will
 *  actually execute (#7487). The legacy array form returns false. */
function isLineFormCall(text: string | undefined): boolean {
  if (text === undefined || text.length === 0) return false;
  const start = text.indexOf("{");
  if (start < 0) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.slice(start));
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
  const obj = parsed as Record<string, unknown>;
  if (Array.isArray(obj.content) || typeof obj.content !== "string") return false;
  try {
    const inner: unknown = JSON.parse(obj.content);
    if (Array.isArray(inner)) return false; // stringified array form
  } catch {
    // not a JSON array → candidate line form
  }
  const { ranges } = parseCompressArgs(text.slice(start));
  return ranges.length > 0;
}

/** Stub an older successful line-form compress call's args into a short
 *  pointer carrying the REAL block id(s) the fold created — the model can
 *  decompress the block to recall the full summary. Byte-stable: the same
 *  (text, blockIds) always yields the same stub. Null when not a line form or
 *  the ranges can't be recovered. */
function stubLineFormCall(
  text: string | undefined,
  blockIds: string[],
): string | null {
  if (text === undefined || text.length === 0) return null;
  const start = text.indexOf("{");
  if (start < 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.slice(start));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.content !== "string") return null;
  const { ranges } = parseCompressArgs(text.slice(start));
  if (ranges.length === 0) return null;
  const rangeStr = ranges.map((r) => `${r.startRef}–${r.endRef}`).join(", ");
  const blockStr = blockIds.length > 0 ? blockIds.join(", ") : "the block";
  const stubContent = `${rangeStr} [stubbed — full summary in ${blockStr}; decompress to recall]`;
  return text.slice(0, start) + JSON.stringify({ ...obj, content: stubContent });
}

/** Stub an older successful line-form compress receipt into a short success
 *  line preserving the "[Compressed " prefix (the model reads it as a
 *  successful fold; a missing receipt would read as a failure). Byte-stable. */
function stubCompressReceipt(
  text: string | undefined,
  rangeStr: string,
  blockIds: string[],
): string | null {
  if (text === undefined || !text.startsWith(COMPRESS_SUCCESS_PREFIX)) return null;
  const blockStr = blockIds.length > 0 ? blockIds.join(", ") : "the block";
  return `[Compressed ${rangeStr} → ${blockIds.length} block(s) · ${blockStr}]`;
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
    if (info.fate === "inactive") {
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

  // #8153 mechanism 3: identify the older successful LINE-FORM compress
  // exchanges to stub. The newest successful exchange keeps full args + receipt
  // (a missing receipt reads as a failure to the model); the rest get a short
  // pointer (real block id) + a short success line. Only exchanges with a known
  // block id are stubbed (no block id → no decompress anchor → keep full).
  // Failed receipts, pending exchanges (no success receipt), and the array form
  // stay untouched.
  const receiptByCallId = new Map<string, string>();
  const callTextByCallId = new Map<string, string>();
  for (const m of messages) {
    if (m.toolCallId && m.text) {
      if (m.contentType === "tool-result") receiptByCallId.set(m.toolCallId, m.text);
      else if (m.contentType === "tool-call") callTextByCallId.set(m.toolCallId, m.text);
    }
  }
  const blockIdsByCallId = new Map<string, string[]>();
  for (const block of state.blocks) {
    if (!block.compressCallId) continue;
    let ids = blockIdsByCallId.get(block.compressCallId);
    if (!ids) {
      ids = [];
      blockIdsByCallId.set(block.compressCallId, ids);
    }
    ids.push(block.blockId);
  }
  // Successful compress exchanges (call + success receipt), in message order.
  // Only VISIBLE (kept) exchanges count: a hidden exchange's receipt is not
  // seen by the model, so the "latest" that must keep a full receipt is the
  // latest one that actually rides the wire.
  const successCallIds: string[] = [];
  for (const m of messages) {
    if (m.contentType !== "tool-call" || !m.toolCallId || !m.toolName) continue;
    if (!isCompressTool(m.toolName)) continue;
    if (!keepCallIds.has(m.toolCallId)) continue;
    const receipt = receiptByCallId.get(m.toolCallId);
    if (receipt !== undefined && receipt.startsWith(COMPRESS_SUCCESS_PREFIX)) {
      successCallIds.push(m.toolCallId);
    }
  }
  const latestSuccessCallId =
    successCallIds.length > 0 ? successCallIds[successCallIds.length - 1] : null;
  // Older successful LINE-FORM exchanges (not the latest) with a known block id
  // → stub. rangeStr is cached so the call and its receipt stub agree.
  const stubInfoByCallId = new Map<
    string,
    { rangeStr: string; blockIds: string[] }
  >();
  if (latestSuccessCallId !== null) {
    for (const callId of successCallIds) {
      if (callId === latestSuccessCallId) continue;
      const blockIds = blockIdsByCallId.get(callId);
      if (!blockIds || blockIds.length === 0) continue;
      const callText = callTextByCallId.get(callId);
      if (callText === undefined || !isLineFormCall(callText)) continue;
      const { ranges } = parseCompressArgs(callText.slice(callText.indexOf("{")));
      if (ranges.length === 0) continue;
      const rangeStr = ranges.map((r) => `${r.startRef}–${r.endRef}`).join(", ");
      stubInfoByCallId.set(callId, { rangeStr, blockIds });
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
    // #8153 mechanism 3: stub the receipt of an older successful line-form
    // exchange into a short success line (the "[Compressed " prefix is kept so
    // the model still reads a successful fold).
    if (
      message.contentType === "tool-result" &&
      message.toolCallId &&
      stubInfoByCallId.has(message.toolCallId)
    ) {
      const stubInfo = stubInfoByCallId.get(message.toolCallId)!;
      const stubbed = stubCompressReceipt(
        message.text,
        stubInfo.rangeStr,
        stubInfo.blockIds,
      );
      if (stubbed !== null) {
        result.push({ ...message, text: stubbed });
        continue;
      }
    }
    if (
      info.isCompressCall &&
      message.toolCallId &&
      keepCallIds.has(message.toolCallId)
    ) {
      // #8153 mechanism 3: stub the args of an older successful line-form
      // exchange into a short pointer carrying the real block id(s).
      const stubInfo = stubInfoByCallId.get(message.toolCallId);
      if (stubInfo !== undefined) {
        const stubbed = stubLineFormCall(message.text, stubInfo.blockIds);
        if (stubbed !== null) {
          result.push({ ...message, text: stubbed });
          continue;
        }
      }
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
      if (
        liveKeys &&
        liveKeys.size > 0 &&
        !legacyLiveByCallId.has(message.toolCallId)
      ) {
        const rewritten = rewriteCompressText(message.text, liveKeys);
        if (rewritten !== null) {
          result.push({ ...message, text: rewritten });
          continue;
        }
      }
      const compacted = compactCompressText(message.text);
      if (compacted !== null) {
        result.push({ ...message, text: compacted });
        continue;
      }
    }
    result.push(message);
  }

  return { messages: result, hidden, hiddenOrphanRefs, newlySweptCallIds };
}
