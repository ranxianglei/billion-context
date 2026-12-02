import { clampPrefix } from "./truncate.js";
import { BLOCKED_REF } from "./refs.js";
import { COMPRESS_TOOL_NAME } from "./compress-tools.js";
import {
  parseCompressArgs,
  parseLineFormContent,
} from "./parse-compress-input.js";
import { collectAgedCompressCallIds } from "./protected.js";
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

// --- Line-form (plain-string content) carrier retirement (#8118) ----------
//
// The current wire shape for compress calls is a single plain-string content
// ("m00150–m00220 topic\n<summary>"), which parseCallText (the JSON-array
// parser) cannot see — so the #336 stub never applied and every successful
// fold left a full-arg pair on the wire forever (measured ~40% of a long
// session's outbound context, #8118). This path recognizes the line form
// through the SAME canonical grammar parseCompressArgs uses (parseLineForm-
// Content) and retires the summary bodies of AGED exchanges: the newest
// COMPRESS_EXCHANGE_KEEP_RECENT keep their full args (the model's working
// memory), older ones are stubbed to a 200-char prefix plus a recall pointer
// naming the REAL block id. The rewrite is a one-time byte change at the
// moment a call turns aged (same model as the #3769 orphan sweep) and is
// idempotent thereafter: an already-stubbed body sits in the #2749 structural
// band (199/200 chars ending in U+2026) and is left byte-stable.
//
// MODEL-FACING TEXT CHANGE: the pointer is prompt surface. It carries only the
// real block id of the entry's active block — never a fabricated ref. Entries
// whose range maps to no active block get the bare 200-char stub (no pointer),
// so no phantom ref can be introduced. The pointer is embedded BEFORE the
// terminal U+2026 so the stub stays inside the #2749 structural band and the
// host's stub-resubmission guard harvests it exactly like the JSON-array stub.

const lineStubPointer = (blockId: string): string =>
  ` (full summary in block ${blockId} — decompress ${blockId})`;

function parseLineFormCallText(
  text: string | undefined,
): { prefix: string; obj: Record<string, unknown>; content: string } | null {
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
  const content = obj.content;
  if (typeof content !== "string") return null;
  // The stringified-JSON-array shape belongs to the JSON-array path
  // (parseCallText); only a bare line-form string reaches the stub here.
  try {
    const inner: unknown = JSON.parse(content);
    if (Array.isArray(inner)) return null;
  } catch {
    // not JSON → line-form candidate
  }
  return { prefix: raw.slice(0, start), obj, content };
}

function stubLineFormCompressText(
  text: string | undefined,
  liveKeys: Set<string> | null,
  blockIdByRangeKey: Map<string, string>,
  aged: boolean,
): string | null {
  if (!aged) return null; // newest exchanges keep their full args
  const parsed = parseLineFormCallText(text);
  if (!parsed) return null;
  const { prefix, obj, content } = parsed;
  const entries = parseLineFormContent(content);
  if (entries.length === 0) return null; // not line-form → leave untouched
  const kept: string[] = [];
  let changed = false;
  for (const e of entries) {
    const key =
      e.startRef !== undefined && e.endRef !== undefined
        ? rangeKey(e.startRef, e.endRef)
        : undefined;
    // A non-legacy call with live ranges drops entries whose range is no
    // longer live (consistent with the JSON-array rewriteCompressText); a
    // legacy call (liveKeys null) keeps every entry.
    if (liveKeys !== null && (key === undefined || !liveKeys.has(key))) {
      changed = true;
      continue;
    }
    // A body at or under the stub window is either a legitimate short summary
    // or a kernel-emitted stub from an earlier pass (stubs are always ≤
    // SUMMARY_STUB_CHARS, sitting in the #2749 199/200-char U+2026 band) —
    // leave it byte-stable (idempotency).
    if (e.summary.length <= SUMMARY_STUB_CHARS) {
      kept.push(`${e.header}\n${e.summary}`);
      continue;
    }
    const blockId = key !== undefined ? blockIdByRangeKey.get(key) : undefined;
    const pointer = blockId !== undefined ? lineStubPointer(blockId) : "";
    const stub =
      clampPrefix(e.summary, SUMMARY_STUB_CHARS - pointer.length - 1) +
      pointer +
      "\u2026";
    changed = true;
    kept.push(`${e.header}\n${stub}`);
  }
  if (!changed || kept.length === 0) return null;
  return prefix + JSON.stringify({ ...obj, content: kept.join("\n") });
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

  // #8118: active block id by range key — the line-form stub's recall pointer
  // must name the REAL block the entry's range maps to (never a fabricated
  // ref). First active block wins on a (should-not-happen) range collision.
  const blockIdByRangeKey = new Map<string, string>();
  for (const block of state.blocks) {
    if (!block.active) continue;
    if (block.startRef === undefined || block.endRef === undefined) continue;
    const key = rangeKey(block.startRef, block.endRef);
    if (!blockIdByRangeKey.has(key)) blockIdByRangeKey.set(key, block.blockId);
  }
  // #8118: aged compress exchanges (all but the newest
  // COMPRESS_EXCHANGE_KEEP_RECENT, #4348) — only their line-form args are
  // retired; the newest keep their full args as the model's working memory.
  const agedCallIds = collectAgedCompressCallIds(messages, { isCompressTool });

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

  const fateByCallId = new Map<string, Fate>();
  for (let i = 0; i < messages.length; i++) {
    const info = infos[i]!;
    const callId = messages[i]!.toolCallId;
    if (info.isCompressCall && callId) fateByCallId.set(callId, info.fate);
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
      // #8118: line-form (plain-string content) carrier retirement — the
      // JSON-array parser above cannot see it. Aged exchanges only; the newest
      // COMPRESS_EXCHANGE_KEEP_RECENT keep their full args.
      const effectiveLiveKeys =
        liveKeys &&
        liveKeys.size > 0 &&
        !legacyLiveByCallId.has(message.toolCallId)
          ? liveKeys
          : null;
      const lineStubbed = stubLineFormCompressText(
        message.text,
        effectiveLiveKeys,
        blockIdByRangeKey,
        agedCallIds.has(message.toolCallId),
      );
      if (lineStubbed !== null) {
        result.push({ ...message, text: lineStubbed });
        continue;
      }
    }
    result.push(message);
  }

  return { messages: result, hidden, hiddenOrphanRefs, newlySweptCallIds };
}
