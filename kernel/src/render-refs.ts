import type { CoreMessage, CompressionState, MessageRefMap } from "./types.js";
import { refForRaw } from "./refs.js";
import { thinkingTokenValue } from "./tokenize.js";
import type { PipelineNode, PipelineContext, NodeIO } from "./pipeline.js";

/**
 * Controls which messages get an <acp> ref tag injected into their text.
 * Ref assignment (assignRefsNode) is unconditional — every message always
 * receives a ref in state.messageRefs regardless of this setting. This only
 * governs text rendering:
 *  - "all": tag every mapped message (in-process hosts like pai-acp)
 *  - "text-only": tag only user/assistant text; leave tool-call args and
 *    tool-result content pristine (legacy proxy default — structured content
 *    must not be polluted)
 *  - "text-plus-tool-result": tag user/assistant text AND tool-result
 *    content (current proxy default). Tool results are plain string content
 *    on every wire (openai `content`, google text part, anthropic
 *    `tool_result.content`), so a leading <acp> line is wire-safe — unlike
 *    tool-call args, which stay pristine. The model-facing system prompt
 *    already promises "User/tool messages carry hidden <acp> refs"; this
 *    strategy makes that promise true for tool results, so the model can
 *    cite the ref of its most recent work instead of extrapolating refs it
 *    can only see on its own calls.
 *  - "none": leave all text untouched (hosts that read the ref map directly)
 */
export type RenderStrategy = "all" | "text-only" | "text-plus-tool-result" | "none";

/** Format token count: <1K raw, <10K "X.YK", >=10K "XK". */
function formatTokens(tokens: number): string {
  if (tokens < 1000) return String(tokens);
  if (tokens < 10000) return (tokens / 1000).toFixed(1) + "K";
  return Math.round(tokens / 1000) + "K";
}

/** #4313: epoch ms -> LOCAL wall-clock string "yyyy-mm-dd hh:mm:ss" for the
 *  <acp> tag's time attribute. The stored value is always epoch ms (stable
 *  across TZ), only the DISPLAY is local. Uses Date methods (getFullYear,
 *  getMonth, ...) NOT a wall-clock read of "now" — it formats a persisted
 *  timestamp, so prefix-cache is unaffected: re-formatting the same ms in the
 *  same TZ yields byte-identical output. */
export function formatTagTime(ms: number): string {
  const d = new Date(ms);
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  return (
    p(d.getFullYear(), 4) +
    "-" + p(d.getMonth() + 1) +
    "-" + p(d.getDate()) +
    " " + p(d.getHours()) +
    ":" + p(d.getMinutes()) +
    ":" + p(d.getSeconds())
  );
}

export function classifyType(message: CoreMessage): string {
  if (
    message.contentType === "tool-call" ||
    message.contentType === "tool-result"
  ) {
    return message.toolName || "tool";
  }
  return message.contentType;
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const LT = "\x3c";
const GT = "\x3e";
const TAG_OPEN = LT + "acp ";
const TAG_CLOSE = LT + "/acp" + GT;

export function acpTag(ref: string, tokens: number, type: string, ts?: number, dir?: "req" | "res"): string {
  return (
    TAG_OPEN +
    'dir="' +
    (dir ?? "req") +
    '" tokens="' +
    formatTokens(tokens) +
    '" type="' +
    type +
    '"' +
    (typeof ts === "number" ? ' time="' + formatTagTime(ts) + '"' : "") +
    GT +
    ref +
    TAG_CLOSE
  );
}

function renderMessage(
  message: CoreMessage,
  map: MessageRefMap,
  countTokens: (text: string) => number,
  strategy: RenderStrategy,
  snapshot: Record<string, number> | null = null,
  deferred: ReadonlySet<string> | null = null,
  timestamps = false,
): CoreMessage {
  const ref = refForRaw(map, message.id);
  if (!ref) return message;

  // #3939 ②/#3805: refs minted by the BLOCKED→numeric migration keep their
  // pre-migration UNTAGGED bytes until the next fold boundary — stamping the
  // tag now would rewrite an old message mid-history on a quiet turn.
  if (deferred?.has(ref)) return message;

  // "none": host reads the ref map directly — never pollute text.
  if (strategy === "none") return message;

  // text-only: never tag structured tool content. Refs are still assigned.
  if (strategy === "text-only" && message.contentType !== "text") {
    return message;
  }

  // text-plus-tool-result: tag text and tool results, but never tool-call
  // args (those are structured JSON that must not be polluted).
  if (
    strategy === "text-plus-tool-result" &&
    message.contentType !== "text" &&
    message.contentType !== "tool-result"
  ) {
    return message;
  }

  // Strip own stale tag BEFORE computing tokens (idempotency).
  // Match the message's own ref only — foreign tags survive (content-corruption fix).
  const ownTagRe = new RegExp(
    "^" +
      escapeRegex(TAG_OPEN) +
      "[^>]*" +
      GT +
      escapeRegex(ref) +
      escapeRegex(TAG_CLOSE) +
      "\\n?",
  );
  // #10210: preserve the row's egress direction across a re-render. The steady
  // serve leg books reply rows with dir="res" (egress-record stampedText); a
  // secondary processTurn re-render (refreshFolded on a fold / no-op) used to
  // strip the tag and re-stamp the default dir="req", flipping EVERY reply row
  // mid-history and breaking the provider prefix cache on each fold/no-op round.
  // Carry the existing own-tag dir forward so the re-render is byte-identical.
  const ownTag = (message.text || "").match(ownTagRe)?.[0];
  const preservedDir = ownTag
    ? (/dir="(req|res)"/.exec(ownTag)?.[1] as "req" | "res" | undefined)
    : undefined;
  const cleanText = (message.text || "").replace(ownTagRe, "");

  // Snapshot mode: token count is fixed at first render (stable prefix cache).
  // Live mode (snapshot = null): recompute every render — legacy behavior.
  // The tag carries the metered total (text + host-projected thinking), so the
  // size the model sees per message matches block/range/breakdown accounting.
  const textTokens = snapshot
    ? (snapshot[ref] ?? (snapshot[ref] = countTokens(cleanText)))
    : countTokens(cleanText);
  const tokens = textTokens + thinkingTokenValue(message.thinkingTokens);
  const type = classifyType(message);
  // #4313 (toggle, PR #5236): render the message's immutable first-sight
  // timestamp into the tag ONLY when the host opted in (compress.
  // messageTimestamps / BILI_MESSAGE_TIMESTAMPS) — absent for pre-feature
  // messages AND for every message while the flag is off, so off renders
  // byte-identical to pre-#4313 masters even when ts values are hydrated.
  const prefix = acpTag(ref, tokens, type, timestamps ? message.ts : undefined, preservedDir) + "\n";

  if (!cleanText) return { ...message, text: prefix };
  return { ...message, text: prefix + cleanText };
}

export function renderVisibleRefs(
  messages: CoreMessage[],
  state: CompressionState,
  countTokens: (text: string) => number = (text) => Math.ceil(text.length / 4),
  strategy: RenderStrategy = "all",
  timestamps = false,
): CoreMessage[] {
  // Legacy behavior: recompute tokens every render (snapshot = null).
  const map = state.messageRefs;
  const deferred = state.renderDeferredRefs
    ? new Set(state.renderDeferredRefs)
    : null;
  return messages.map((message) =>
    renderMessage(message, map, countTokens, strategy, null, deferred, timestamps),
  );
}

export interface RenderWithSnapshotResult {
  messages: CoreMessage[];
  tokenSnapshot: Record<string, number>;
}

/** Render with a stable token snapshot: token counts are written on first
 *  render and reused forever (keyed by ref). The snapshot starts as a shallow
 *  copy of the persisted state so old entries survive; new entries are added
 *  during this render. */
export function renderWithSnapshot(
  messages: CoreMessage[],
  state: CompressionState,
  countTokens: (text: string) => number = (text) => Math.ceil(text.length / 4),
  strategy: RenderStrategy = "all",
  timestamps = false,
): RenderWithSnapshotResult {
  const map = state.messageRefs;
  const snapshot = { ...(state.tokenSnapshot ?? {}) };
  const deferred = state.renderDeferredRefs
    ? new Set(state.renderDeferredRefs)
    : null;
  const rendered = messages.map((message) =>
    renderMessage(message, map, countTokens, strategy, snapshot, deferred, timestamps),
  );
  return { messages: rendered, tokenSnapshot: snapshot };
}

/** Factory: build a render-refs node bound to a specific render strategy and
 *  timestamp flag (#4313 toggle — `timestamps` gates the <acp> time attribute;
 *  default false renders legacy bytes). */
export function createRenderRefsNode(
  strategy: RenderStrategy,
  options?: { timestamps?: boolean },
): PipelineNode {
  const timestamps = options?.timestamps === true;
  return {
    name: "render-refs",
    run(io: NodeIO, ctx: PipelineContext): NodeIO {
      const { messages, tokenSnapshot } = renderWithSnapshot(
        io.messages,
        io.state,
        ctx.countTokens,
        strategy,
        timestamps,
      );
      // Write the snapshot back only when it grew: steady-state (all hits)
      // must not churn the state object and force an adapter save every turn.
      const prev = io.state.tokenSnapshot;
      const changed =
        !prev || Object.keys(tokenSnapshot).length !== Object.keys(prev).length;
      return changed
        ? { ...io, messages, state: { ...io.state, tokenSnapshot } }
        : { ...io, messages };
    },
  };
}

/** Backward compat: default render-refs node using strategy "all". */
export const renderRefsNode: PipelineNode = createRenderRefsNode("all");
