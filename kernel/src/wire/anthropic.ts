import type { BiliMessage } from "./bili-message.js";
import {
  CANONICAL_IMAGE_TEXT,
  CANONICAL_REDACTED_THINKING_TEXT,
  canonicalToolArgs,
  deriveCanonicalMessageId,
  imageMediaFingerprint,
} from "./identity.js";
import { hashId } from "./util.js";
import { ClusterCounter } from "./message-id.js";
import { isPlainTextSystemMessage } from "../protected.js";

export type AnthropicTextBlock = {
  type: "text";
  text: string;
  cache_control?: unknown;
};
export type AnthropicToolUse = {
  type: "tool_use";
  id: string;
  name: string;
  input: unknown;
  cache_control?: unknown;
};
export type AnthropicToolResult = {
  type: "tool_result";
  tool_use_id: string;
  content: string | (AnthropicTextBlock | AnthropicImage)[];
  is_error?: boolean;
  cache_control?: unknown;
};
export type AnthropicImage = { type: "image"; source: unknown };
export type AnthropicThinking = {
  type: "thinking";
  thinking: string;
  signature?: string;
};
export type AnthropicRedactedThinking = {
  type: "redacted_thinking";
  data: string;
  cache_control?: unknown;
};
export type AnthropicBlock =
  | AnthropicTextBlock
  | AnthropicToolUse
  | AnthropicToolResult
  | AnthropicImage
  | AnthropicThinking
  | AnthropicRedactedThinking;

export type AnthropicMessage = {
  role: "user" | "assistant";
  content: string | AnthropicBlock[];
};

export type AnthropicSystemMessage = {
  role: "system";
  content: string | AnthropicBlock[];
  [key: string]: unknown;
};

export type AnthropicWireMessage = AnthropicMessage | AnthropicSystemMessage;

export type AnthropicRequestBody = {
  model?: string;
  max_tokens?: number;
  system?: string | AnthropicTextBlock[];
  messages: AnthropicWireMessage[];
  tools?: unknown[];
  stream?: boolean;
  temperature?: number;
  [key: string]: unknown;
};

export function extractSystem(system: AnthropicRequestBody["system"]): string {
  if (!system) return "";
  if (typeof system === "string") return system;
  return system.map((b) => b.text).join("\n\n");
}

export function buildSystem(
  text: string,
  original: AnthropicRequestBody["system"],
): string | AnthropicTextBlock[] {
  if (Array.isArray(original) && original.length > 0) {
    const ccBlock = original.find((b) => b.cache_control);
    return [
      {
        type: "text",
        text,
        ...(ccBlock ? { cache_control: ccBlock.cache_control } : {}),
      },
    ];
  }
  return text;
}

type Flat = { msgs: BiliMessage[]; cacheControls: Map<string, unknown> };

export function anthropicToCore(body: AnthropicRequestBody): Flat {
  const msgs: BiliMessage[] = [];
  const cacheControls = new Map<string, unknown>();
  const clusters = new ClusterCounter();
  // Backfill toolName onto tool-results from their paired tool_use: the wire
  // format only carries the call id on results, but kernel guards
  // (excludeTools / protectedTools / isNeverPreserveRecent) are name-based.
  // Not part of the result identity seed — ids must stay stable across versions.
  const toolNames = new Map<string, string>();
  for (const [wireIndex, m] of body.messages.entries()) {
    // #1995: record the source wire ordinal so host-side strip anchoring can
    // map fold coverage (core-message space) back to wire positions without
    // re-deriving the converter's block-split behavior.
    const before = msgs.length;
    if (m.role === "system") {
      const core = systemMessageCore(m, clusters);
      core.wireIndex = wireIndex;
      msgs.push(core);
      // Harvest the client's breakpoint like any text block's: the host's
      // client-managed-caching detection (#1637) and WC-010's 4-mark budget
      // both read this map, not the verbatim sidecar.
      const mark = systemMessageMark(m);
      if (mark) cacheControls.set(core.id, mark);
      continue;
    }
    const blocks =
      typeof m.content === "string"
        ? [{ type: "text" as const, text: m.content }]
        : m.content;
    for (const b of blocks) {
      switch (b.type) {
        case "text": {
          // #3642 canonical identity: the 5-slot seed keeps its layout with
          // the toolCallId slot empty, so text ids are byte-identical to the
          // legacy derivation (zero churn on the busiest lane).
          const base = deriveCanonicalMessageId(m.role, "text", b.text);
          const id = clusters.next(base);
          msgs.push({ id, role: m.role, contentType: "text", text: b.text });
          if (b.cache_control) cacheControls.set(id, b.cache_control);
          break;
        }
        case "tool_use": {
          // #3642: the seed uses canonical (key-sorted, compact) args and
          // drops the wire toolCallId from the seed — it is transport
          // plumbing, not content; the ClusterCounter's `_N` keeps duplicate
          // calls distinct. `text` KEEPS the host's insertion order so
          // coreToAnthropic rebuilds byte-stable input objects.
          const base = deriveCanonicalMessageId(
            "assistant",
            "tool-call",
            canonicalToolArgs(safeStringify(b.input)),
            { toolName: b.name },
          );
          const id = clusters.next(base);
          msgs.push({
            id,
            role: "assistant",
            contentType: "tool-call",
            toolName: b.name,
            toolCallId: b.id,
            text: safeStringify(b.input),
          });
          toolNames.set(b.id, b.name);
          if (b.cache_control) cacheControls.set(id, b.cache_control);
          break;
        }
        case "tool_result": {
          // Non-text blocks (image) carry bytes outside msg.text; ride
          // the sidecar so coreToAnthropic re-emits them verbatim (#366).
          const hasNonText =
            Array.isArray(b.content) &&
            b.content.some((c) => c.type !== "text");
          const text =
            typeof b.content === "string"
              ? b.content
              : b.content
                  .map((c) => (c.type === "text" ? c.text : ""))
                  .join("\n");
          // #3642: canonical result identity = toolName + text (the wire
          // tool_use_id is transport plumbing). toolName is backfilled from
          // the paired tool_use above; a result whose call is not in this
          // pass keeps an empty toolName slot.
          const name = toolNames.get(b.tool_use_id);
          const base = deriveCanonicalMessageId("tool", "tool-result", text, {
            toolName: name,
          });
          const id = clusters.next(base);
          msgs.push({
            id,
            role: "tool",
            contentType: "tool-result",
            toolCallId: b.tool_use_id,
            text,
            ...(name ? { toolName: name } : {}),
            ...(b.is_error === true ? { toolIsError: true } : {}),
            ...(hasNonText ? { rawAnthropicBlock: b } : {}),
          });
          if (b.cache_control) cacheControls.set(id, b.cache_control);
          break;
        }
        case "thinking": {
          const base = deriveCanonicalMessageId(
            "assistant",
            "reasoning",
            b.thinking,
          );
          msgs.push({
            id: clusters.next(base),
            role: "assistant",
            contentType: "reasoning",
            text: b.thinking,
            anthropicThinking: true,
            ...(b.signature ? { thinkingSignature: b.signature } : {}),
          });
          break;
        }
        case "image": {
          const source =
            b.source &&
            typeof b.source === "object" &&
            !Array.isArray(b.source)
              ? (b.source as { type?: unknown; media_type?: unknown; data?: unknown; url?: unknown })
              : undefined;
          const mediaSidecar =
            source?.type === "base64" &&
            typeof source.media_type === "string" &&
            typeof source.data === "string"
              ? {
                  imageMediaType: source.media_type,
                  imageBase64: source.data,
                }
              : {};
          const base = deriveCanonicalMessageId(m.role, "text", CANONICAL_IMAGE_TEXT, {
            // #3751: payload-addressed ids — base64 source hashes its bytes,
            // URL source degrades to the URL string, unknown shapes keep the
            // shared legacy base.
            mediaFingerprint:
              source?.type === "base64" && typeof source.data === "string"
                ? imageMediaFingerprint(source.data)
                : typeof source?.url === "string"
                  ? imageMediaFingerprint(source.url)
                  : undefined,
          });
          msgs.push({
            id: clusters.next(base),
            role: m.role,
            contentType: "text",
            text: CANONICAL_IMAGE_TEXT,
            imagePart: true,
            rawAnthropicBlock: b,
            ...mediaSidecar,
          });
          break;
        }
        case "redacted_thinking": {
          // Opaque payload (base64). Anthropic verifies it verbatim on replay
          // and rejects any modification of the latest assistant message that
          // carries thinking-family blocks ("thinking blocks ... cannot be
          // modified"). Dropping it here silently rewrites that message, so it
          // rides the sidecar exactly like images (#366) — coreToAnthropic
          // re-emits rawAnthropicBlock verbatim.
          const base = deriveCanonicalMessageId(
            m.role,
            "text",
            CANONICAL_REDACTED_THINKING_TEXT,
          );
          msgs.push({
            id: clusters.next(base),
            role: m.role,
            contentType: "text",
            text: "[redacted_thinking]",
            rawAnthropicBlock: b,
          });
          break;
        }
        default: {
          // #3410: unknown top-level block types (in the wild today:
          // document/PDF) used to fall out of this switch silently — the
          // payload vanished on every rebuild with no warning. Ride the
          // sidecar like image/redacted_thinking: coreToAnthropic re-emits
          // rawAnthropicBlock verbatim (cache_control included) and never
          // renders the label text, so the round trip is byte-exact.
          const unknownType = (b as { type?: unknown }).type;
          const label =
            typeof unknownType === "string" ? `[${unknownType}]` : "[unknown]";
          const base = deriveCanonicalMessageId(m.role, "text", label);
          msgs.push({
            id: clusters.next(base),
            role: m.role,
            contentType: "text",
            text: label,
            rawAnthropicBlock: b,
          });
          break;
        }
      }
    }
    for (let k = before; k < msgs.length; k++) {
      (msgs[k] as BiliMessage).wireIndex = wireIndex;
    }
  }
  return { msgs, cacheControls };
}

// Mid-conversation system messages (Pi's tool_addition / tool_removal
// deltas, message-level output_config) are host control-plane state: one
// core per wire message, re-emitted verbatim, never split into the
// user/assistant block stream.
function systemMessageCore(
  m: AnthropicSystemMessage,
  clusters: ClusterCounter,
): BiliMessage {
  const label = systemMessageText(m);
  // A single-text-block message keeps the legacy per-block id (zero churn
  // for Claude Code's trailing environment message).
  const base = deriveCanonicalMessageId("system", "text", label);
  return {
    id: clusters.next(base),
    role: "system",
    contentType: "text",
    text: label,
    rawAnthropicMessage: m,
  };
}

function systemMessageText(m: AnthropicSystemMessage): string {
  const text =
    typeof m.content === "string"
      ? m.content
      : m.content
          .map((b) => (b.type === "text" ? b.text : `[${b.type}]`))
          .join("\n");
  return text.length > 0 ? text : "[system]";
}

function systemMessageMark(m: AnthropicSystemMessage): unknown {
  if (typeof m.content === "string") return undefined;
  let mark: unknown;
  for (const b of m.content as { cache_control?: unknown }[])
    if (b.cache_control) mark = b.cache_control;
  return mark;
}

// Verbatim unless the kernel rewrote the text (e.g. emergency truncation of
// a plain-text message) — re-emitting the original would undo it. A mark the
// original lacks (host-stamped, #1637) lands on the last block.
function rebuildSystemMessage(
  m: BiliMessage,
  mark: unknown,
): AnthropicSystemMessage {
  const raw = m.rawAnthropicMessage as AnthropicSystemMessage;
  const cc = mark ? { cache_control: mark } : {};
  const text = m.text ?? "";
  if (text !== systemMessageText(raw) && isPlainTextSystemMessage(raw)) {
    return { role: "system", content: [{ type: "text", text, ...cc }] };
  }
  if (!mark || systemMessageMark(raw) || typeof raw.content === "string") {
    return raw;
  }
  const last = raw.content.length - 1;
  if (last < 0) return raw;
  return {
    ...raw,
    content: raw.content.map((b, i) => (i === last ? { ...b, ...cc } : b)),
  };
}

// #4292 hardening, kept for #4457's backstop: a directive-only system
// (empty content + output_config) carries effort/tool-control semantics that
// a user re-voice would destroy (demoting mints an empty-content user message
// that 400s on its own). #7270: the "accepted at ANY position" assumption does
// NOT hold on every upstream — a real Anthropic endpoint rejected
// `system(content:[]+output_config) → user` adjacency with the same
// 'must precede an assistant' 400 as content-bearing systems. healIllegalSystemPositions
// therefore no longer skips these unconditionally: it moves a directive-only
// system to the trailing run when its PRECEDE side is illegal, preserving the
// directive semantics while landing it in a legal position.
function isDirectiveOnlySystem(e: AnthropicWireMessage): boolean {
  return (
    e.role === "system" &&
    Array.isArray(e.content) &&
    e.content.length === 0 &&
    (e as { output_config?: unknown }).output_config != null
  );
}

// #4457/#5438: Anthropic accepts a mid-conversation system only in BOTH of
// these positions at once — it must FOLLOW a user message (or an assistant
// message ending in a server tool_result), AND PRECEDE an assistant message
// or end the array — any violation 400s the whole request, permanently
// killing the session (a run of consecutive systems is judged by the run's
// first non-system follower: Pi's trailing tool-delta + effort-marker runs
// are legal at array end; the follow side is judged per entry against the
// nearest non-system predecessor, and an earlier demotion in the same pass
// re-legitimizes a later member of the run).
// The fold layer keeps sidecar systems OUT of folds (kernel/src/protected.ts
// never-fold carve): their tool deltas are FUNCTIONAL under Anthropic's
// mid-conversation-tool-changes contract — tools[] stays static for cache
// stability and the deltas control which tools are offered (defer_loading
// surfacing, by-value definitions, removals, MCP toolsets) — so folding them
// would silently alter the effective tool set. Orphans still arise when a
// fold covers the turn that legitimized one on either side (#4457: the
// preceding assistant disappears → 'must precede an assistant'; #5438: the
// preceding USER disappears → 'must follow a user'); this position-based
// backstop heals whatever still arrives illegal: sessions folded by older
// builds and positionally-illegal client input. A system with NO non-system
// predecessor (array start) follows the existing contract and is untouched.
// Demotion re-voices to user with tool_addition/tool_removal blocks stripped
// first (WC-022 forbids them outside system) and drops the entry when
// nothing remains. A directive-only system (empty content + output_config) is
// never re-voiced — a demotion would mint an empty-content user message that
// 400s on its own — but per #7270 it is no longer exempt at illegal PRECEDE
// positions: it is moved to the trailing run there instead (see
// isDirectiveOnlySystem above). #4818: carriers of functional tool deltas are
// RELOCATED instead of demoted (settleToolDeltaPositions): stripping their
// blocks splits paired chains — a stripped tool_addition leaves a later
// tool_removal referencing an unknown tool (hard 400
// tool_reference_unresolved), and an addition-only carrier silently
// deactivates deferred-load tools for the rest of the session. Demotion stays
// their last resort when no legal slot exists. Fresh objects only — sidecars
// stay intact for future verbatim emission once re-legitimized.
function isToolUpdateBlock(b: { type?: unknown }): boolean {
  return b.type === "tool_addition" || b.type === "tool_removal";
}

/** #4818: does this wire message carry a functional tool delta? */
function carriesToolDelta(e: AnthropicWireMessage): boolean {
  return (
    Array.isArray(e.content) &&
    e.content.some((b) => isToolUpdateBlock(b as { type?: unknown }))
  );
}

/** #4818: are BOTH position halves legal for the system run containing
 *  index j? Mirrors the demote pass's judgment exactly (run-aware precede
 *  half; nearest non-system predecessor for the follow half; no predecessor
 *  at array start is legal by contract). */
function isLegalSystemSlot(out: AnthropicWireMessage[], j: number): boolean {
  let k = j + 1;
  while (k < out.length && out[k]!.role === "system") k++;
  const next = out[k];
  if (next && next.role !== "assistant") return false;
  let p = j - 1;
  while (p >= 0 && out[p]!.role === "system") p--;
  return legitimatesFollowSide(p >= 0 ? out[p] : undefined);
}

/** #4818: relocate misplaced tool-delta carriers instead of demoting them.
 *  When any carrier sits in an illegal position, remove ALL carriers (order
 *  preserved) and reinsert them contiguously at the earliest slot at or
 *  after the first carrier's original index where the whole group is legal.
 *  Moving system messages never changes any other message's position
 *  judgment (systems are transparent to both halves), so one group move
 *  settles the whole set; the search starts at (never before) the first
 *  carrier's original index so a delta never takes effect earlier than the
 *  host placed it. Only when NO forward slot exists (nothing but
 *  assistant-text turns follows, e.g. a trailing run behind a plain
 *  assistant) do the carriers go back to their original indices and the
 *  demote pass below handles them per the owner-approved #5438 semantics —
 *  with a warn naming the dropped tools so silent tool loss stays
 *  diagnosable. */
function settleToolDeltaPositions(out: AnthropicWireMessage[]): void {
  const deltaIdx: number[] = [];
  let anyIllegal = false;
  for (let j = 0; j < out.length; j++) {
    const e = out[j]!;
    if (e.role !== "system" || isDirectiveOnlySystem(e)) continue;
    if (!carriesToolDelta(e)) continue;
    deltaIdx.push(j);
    if (!isLegalSystemSlot(out, j)) anyIllegal = true;
  }
  if (!anyIllegal) return; // cache-safe no-op on healthy sessions
  const group = deltaIdx.map((i) => out[i]!);
  for (let d = deltaIdx.length - 1; d >= 0; d--) out.splice(deltaIdx[d]!, 1);
  let slot = -1;
  for (let pos = deltaIdx[0]!; pos <= out.length; pos++) {
    // The group lands at pos..pos+len-1; whatever currently sits at pos in
    // the reduced array becomes its first non-group follower.
    if (pos === 0 || !legitimatesFollowSide(out[pos - 1])) continue;
    let k = pos;
    while (k < out.length && out[k]!.role === "system") k++;
    if (out[k] && out[k]!.role !== "assistant") continue;
    slot = pos;
    break;
  }
  if (slot === -1) {
    const names = group.flatMap((g) =>
      (g.content as Array<Record<string, unknown>>).flatMap((b) => {
        if (b.type === "tool_addition") {
          const t = b.tool as { definition?: { name?: string } } | undefined;
          return [t?.definition?.name ?? (b.name as string | undefined) ?? "unknown"];
        }
        if (b.type === "tool_removal") {
          const t = b.tool as { name?: string } | undefined;
          return [
            t?.name ??
              (b.tool_reference as string | undefined) ??
              (b.tool_name as string | undefined) ??
              "unknown",
          ];
        }
        return [];
      }),
    );
    console.warn(
      `[acp-kernel] healIllegalSystemPositions: no legal position for tool-delta system(s); demoting and dropping tool_addition/tool_removal block(s) for: ${names.join(", ")}`,
    );
    for (let d = 0; d < group.length; d++) out.splice(deltaIdx[d]!, 0, group[d]!);
    return;
  }
  out.splice(slot, 0, ...group);
}

/** #5438: does this wire message legitimize a following mid-conversation
 *  system? Per Anthropic's error wording ("an 'assistant' message ending in
 *  a server tool result"): a user message always does; an assistant message
 *  does when its LAST content block ends a tool result. On the real wire
 *  those results ride INSIDE assistant messages as the <name>_tool_result
 *  family (web_search_tool_result, code_execution_tool_result, … — plain
 *  tool_result is user-role only, paired with tool_use), so the check takes
 *  the whole family by suffix: every member shares the convention, future
 *  server tools inherit it, and no non-result block type ends in
 *  "tool_result". */
function legitimatesFollowSide(m: AnthropicWireMessage | undefined): boolean {
  if (!m) return true;
  if (m.role === "user") return true;
  if (m.role !== "assistant" || !Array.isArray(m.content) || m.content.length === 0)
    return false;
  const lastType = m.content[m.content.length - 1]!.type;
  return typeof lastType === "string" && lastType.endsWith("tool_result");
}

function healIllegalSystemPositions(out: AnthropicWireMessage[]): void {
  // #4818: tool-delta carriers relocate instead of demoting; everything else
  // keeps the demote semantics below.
  settleToolDeltaPositions(out);
  let prevNonSystem = -1;
  // #7270: directive-only systems in an illegal PRECEDE position are moved to
  // the trailing run (preserving effort/tool-control semantics) instead of
  // being skipped unconditionally.
  const movedDirectives: AnthropicWireMessage[] = [];
  for (let j = 0; j < out.length; j++) {
    const e = out[j];
    if (!e) continue;
    if (e.role !== "system") {
      prevNonSystem = j;
      continue;
    }
    if (isDirectiveOnlySystem(e)) {
      let k = j + 1;
      while (k < out.length && out[k]!.role === "system") k++;
      const next = out[k];
      const badPrecede = !!next && next.role !== "assistant";
      if (badPrecede) {
        out.splice(j, 1);
        movedDirectives.push(e);
        j--;
      }
      continue;
    }
    // #4818: a carrier the settle pass relocated into a legal slot is done;
    // an illegal one here is the fallback re-insertion above, which falls
    // through to the demote below exactly as before.
    if (carriesToolDelta(e) && isLegalSystemSlot(out, j)) continue;
    let k = j + 1;
    while (k < out.length && out[k]!.role === "system") k++;
    const next = out[k];
    const badPrecede = !!next && next.role !== "assistant";
    const badFollow = !legitimatesFollowSide(out[prevNonSystem]);
    if (!badPrecede && !badFollow) continue;
    if (typeof e.content === "string") {
      if (e.content === "") {
        out.splice(j, 1);
        j--;
      } else {
        out[j] = { role: "user", content: e.content };
        prevNonSystem = j;
      }
      continue;
    }
    const kept = e.content.filter(
      (b) => !isToolUpdateBlock(b as { type?: unknown }),
    );
    if (kept.length === 0) {
      out.splice(j, 1);
      j--;
      continue;
    }
    out[j] = { role: "user", content: kept };
    prevNonSystem = j;
  }
  for (const d of movedDirectives) {
    out.push(d);
  }
}

/** #5438/#5432 kernel-side insertion helper (single source of truth for the
 *  rule; the host's ephemeral-tail injection routes through it — the host's
 *  interim copy lands in #5441 and is deleted in the small follow-up PR
 *  after both merge). Insert ephemeral tail additions BEFORE any trailing
 *  run of system messages instead of after it: appending after a trailing
 *  run puts users behind systems Anthropic only allows before an assistant
 *  or at the array end ('messages.N: role 'system' must precede an 'assistant'
 *  message or end the array'). Without a trailing run the
 *  result is byte-identical to a plain append (guard for legal shapes);
 *  empty additions return the SAME array reference — zero allocation, zero
 *  prefix-cache churn on requests that need no repair. */
export function insertBeforeTrailingSystemRun(
  messages: AnthropicWireMessage[],
  additions: readonly AnthropicWireMessage[],
): AnthropicWireMessage[] {
  if (additions.length === 0) return messages;
  let i = messages.length;
  while (i > 0 && messages[i - 1]!.role === "system") i--;
  return [...messages.slice(0, i), ...additions, ...messages.slice(i)];
}

/** #4570: the position backstop as a standalone pass over a FINAL Anthropic
 *  messages array — hosts that append messages after coreToAnthropic (notes,
 *  nudges, side-call prompts) run it on the array they actually send. Same
 *  heal as coreToAnthropic's internal pass (#5438); fresh objects only. */
export function healAnthropicSystemPositions(
  messages: readonly AnthropicWireMessage[],
): AnthropicWireMessage[] {
  const out = [...messages];
  healIllegalSystemPositions(out);
  return out;
}

/** Server-tool pairing backstop. Server-side tools (advisor, web_search,
 *  code_execution, …) put BOTH halves of an exchange inside one assistant
 *  message: a `server_tool_use` block and its `<name>_tool_result` block
 *  (paired by `tool_use_id` → `id`). anthropicToCore splits every block into
 *  its own BiliMessage (unknown types ride the rawAnthropicBlock sidecar), so
 *  a fold can cover one half and leave the other. Anthropic then rejects the
 *  WHOLE request, permanently, e.g.
 *  'messages.5.content.0: unexpected tool_use_id found in advisor_tool_result
 *  blocks: srvtoolu_… Each advisor_tool_result block must have a
 *  corresponding server_tool_use block in the same message'.
 *  Field repro: claude-code + advisor tool, bili v0.1.213 / acp-kernel 0.0.195.
 *
 *  Heal: per assistant message, drop a `*_tool_result` whose `tool_use_id`
 *  has no `server_tool_use` in the same message, and a `server_tool_use`
 *  without its result — except in the LAST message, where an open server
 *  call is legal client state. Plain `tool_use`/`tool_result` are never
 *  touched (their pairing spans user/assistant and has its own contract).
 *  A message emptied by the heal gets a placeholder text block so roles stay
 *  alternating. Legal messages are left as the same object (no churn for the
 *  prefix cache); only messages that would 400 anyway are rewritten, so the
 *  thinking-signature rule (KDD #10) never loses a request that would have
 *  succeeded. Returns the number of dropped blocks. */
function isServerToolResultBlock(b: { type?: unknown }): boolean {
  return (
    typeof b.type === "string" &&
    b.type !== "tool_result" &&
    b.type.endsWith("_tool_result")
  );
}

const SERVER_TOOL_FOLDED_PLACEHOLDER = "(server tool exchange folded)";

function healUnpairedServerToolBlocks(out: AnthropicWireMessage[]): number {
  let dropped = 0;
  for (let mi = 0; mi < out.length; mi++) {
    const msg = out[mi]!;
    if (msg.role !== "assistant" || !Array.isArray(msg.content)) continue;
    const blocks = msg.content as unknown as Array<Record<string, unknown>>;
    const uses = new Set<string>();
    const results = new Set<string>();
    for (const b of blocks) {
      if (!b || typeof b !== "object") continue;
      if (b.type === "server_tool_use" && typeof b.id === "string")
        uses.add(b.id);
      else if (isServerToolResultBlock(b) && typeof b.tool_use_id === "string")
        results.add(b.tool_use_id);
    }
    if (uses.size === 0 && results.size === 0) continue;
    const isLast = mi === out.length - 1;
    const kept = blocks.filter((b) => {
      if (!b || typeof b !== "object") return true;
      if (
        b.type === "server_tool_use" &&
        typeof b.id === "string" &&
        !results.has(b.id) &&
        !isLast
      )
        return false;
      if (
        isServerToolResultBlock(b) &&
        typeof b.tool_use_id === "string" &&
        !uses.has(b.tool_use_id)
      )
        return false;
      return true;
    });
    if (kept.length === blocks.length) continue;
    dropped += blocks.length - kept.length;
    out[mi] = {
      role: "assistant",
      content:
        kept.length > 0
          ? (kept as unknown as AnthropicBlock[])
          : [{ type: "text", text: SERVER_TOOL_FOLDED_PLACEHOLDER }],
    };
  }
  return dropped;
}

export function coreToAnthropic(
  messages: BiliMessage[],
  cacheControls?: Map<string, unknown>,
): AnthropicWireMessage[] {
  const out: AnthropicWireMessage[] = [];
  let current: { role: "user" | "assistant"; blocks: AnthropicBlock[] } | null =
    null;
  const flush = () => {
    if (current && current.blocks.length > 0) {
      out.push({ role: current.role, content: current.blocks });
    }
    current = null;
  };
  const cc = (id: string): { cache_control?: unknown } => {
    const v = cacheControls?.get(id);
    return v ? { cache_control: v } : {};
  };
  for (const m of messages) {
    if (m.rawAnthropicMessage) {
      flush();
      out.push(rebuildSystemMessage(m, cacheControls?.get(m.id)));
      continue;
    }
    // #4292/#4457: fold-orphaned and client-illegal system positions are
    // healed by the position-based backstop after assembly (see below) —
    // no shape matching here.
    const target: "user" | "assistant" =
      m.role === "assistant" ? "assistant" : "user";
    if (!current || current.role !== target) {
      flush();
      current = { role: target, blocks: [] };
    }
    switch (m.contentType) {
      case "text": {
        if (m.rawAnthropicBlock) {
          current.blocks.push(m.rawAnthropicBlock as AnthropicBlock);
          break;
        }
        // Cross-lane image: no foreign raw block to reuse — rebuild the
        // native block from the media sidecars (never the "[image]" text).
        if (m.imageBase64 && m.imageMediaType) {
          current.blocks.push({
            type: "image",
            source: {
              type: "base64",
              media_type: m.imageMediaType,
              data: m.imageBase64,
            },
            ...cc(m.id),
          });
          break;
        }
        current.blocks.push({ type: "text", text: m.text ?? "", ...cc(m.id) });
        break;
      }
      case "tool-call":
        current.blocks.push({
          type: "tool_use",
          id: m.toolCallId ?? `call_${m.id}`,
          name: m.toolName ?? "unknown",
          input: safeParse(m.text),
          ...cc(m.id),
        });
        break;
      case "tool-result":
        if (m.rawAnthropicBlock) {
          current.blocks.push(m.rawAnthropicBlock as AnthropicBlock);
          break;
        }
        current.blocks.push({
          type: "tool_result",
          tool_use_id: m.toolCallId ?? "",
          content: m.text ?? "",
          ...(m.toolIsError ? { is_error: true } : {}),
          ...cc(m.id),
        });
        break;
      case "reasoning":
        if (m.thinkingSignature) {
          current.blocks.push({
            type: "thinking",
            thinking: m.text ?? "",
            signature: m.thinkingSignature,
          });
        } else if (m.anthropicThinking && (m.text ?? "").length > 0) {
          // Same-lane round-trip (#5495): this core came from an Anthropic
          // wire thinking block — an unsigned upstream (DeepSeek /anthropic)
          // accepted it without a signature and REQUIRES it passed back
          // verbatim ("content[].thinking ... must be passed back"). Re-emit
          // as a thinking block, never as text.
          current.blocks.push({ type: "thinking", thinking: m.text ?? "" });
        } else if ((m.text ?? "").length > 0) {
          // Unsigned reasoning of FOREIGN origin (cross-lane re-render,
          // e.g. openai reasoning_content after a model switch): the
          // Anthropic API rejects unsigned thinking blocks it did not issue,
          // so degrade to a visible text block — pi's requiresThinkingAsText
          // parity. Same-lane signed behavior is unchanged.
          current.blocks.push({ type: "text", text: m.text ?? "" });
        }
        break;
    }
  }
  flush();
  healUnpairedServerToolBlocks(out);
  healIllegalSystemPositions(out);
  return out;
}

/** Extract the conversation dimension for Anthropic: a client-provided
 *  session header if present, else a content fingerprint of the first user
 *  message. The protocol+upstream+key dimensions are mixed in by the caller
 *  (server.ts) via deriveSessionId() — this function contributes only the
 *  conversation axis. */
export function conversationSignalAnthropic(
  body: AnthropicRequestBody,
  headerValue?: string,
): string {
  if (headerValue && headerValue.trim()) return headerValue.trim();
  const msgs = Array.isArray(body?.messages) ? body.messages : [];
  const firstUser = msgs.find((m) => m?.role === "user");
  const seed = firstUser ? JSON.stringify(firstUser.content) : "default";
  return hashId(seed);
}

function safeStringify(v: unknown): string {
  try {
    return JSON.stringify(v ?? {});
  } catch {
    return "{}";
  }
}

function safeParse(s: string | undefined): unknown {
  if (!s) return {};
  try {
    return JSON.parse(s);
  } catch {
    return {};
  }
}
