// #3842 — Outbound-invariant judge (the "attribution layer").
//
// Decides, for ONE request, whether bili rewrote the client's own history on
// the way out. It reconciles the INBOUND core (what the client sent) against
// the OUTBOUND core (what bili forwarded) at the kernel canonical-core level
// (#3658) — wire-neutral, so same-wire and cross-wire share one code path.
//
// Invariants (owner design, #3842):
//   I1 (no fold): every inbound stable message appears at the outbound in
//     order, normalized-equal. Only legal diffs: (a) tail appends, (b) the
//     named, count-bounded exemption list — chain checkpoint / acp_summary
//     carriers (outbound-injected, or inbound-ECHOED by stateful hosts, which
//     match their own twin by identity), policy reasoning drops,
//     CCR-stored tool results (canonical placeholder substitutes
//     the client's full text, #4186), emergency-truncation twins (kernel
//     prefix+marker+suffix clip of the same message, #4186).
//   I2 (fold): all divergence is confined to [earliest-fold-start, end); the
//     bytes before the fold point stay identical, and the fold carrier stays
//     pinned (anchor drift is a violation too).
//   I3 (egress pairing, #4862): the exit body must be protocol-SOUND on its
//     own — every tool-call answered by a same-id tool-result after it, every
//     tool-result preceded by a same-id tool-call. I1/I2 only reconcile
//     entry↔exit continuity, so a fold that eats ONE half of a pair used to
//     judge clean (the folded region is a free zone) right before the upstream
//     answered 400. I3 is exit-internal, fold-split agnostic, and
//     attribution-scoped (a half-pair the client itself sent broken is the
//     host's defect, not bili's).
//   Plugin carrier regime (#4401): in plugin lanes the client's own re-sent
//     compress pair IS the wire carrier (KDD#7/#1567) — while the pair rides,
//     the kernel anchor is stripped, so the exit can carry NO acp_summary
//     marker. A successful compress receipt marks the folded regime; cells
//     covered by active blocks (host state, `coveredIds`) are expected
//     absences, not drops; the zero-carrier anomaly (no anchor AND no pair)
//     stays red.
//
// Single-request independence: the inbound core IS the client ground truth, so
// the judge needs no cross-request state — structurally avoiding the process-
// local seam pairing's restart blindness (#2773).
//
// Division of labor (kept separate on purpose): this judge = attribution
// ("whose fault"); seamLcp (#2131, consecutive outbound-vs-previous-outbound)
// = miss detection ("money lost"). A client restart/id-change passes I1
// correctly yet still breaks the provider prefix cache — that layer owns it.
//
// normalize-on-compare (renderTags=text-only, #2483/#3842): render tags are
// re-stamped onto historical assistant text EVERY request, so they are stripped
// from BOTH sides before comparison. This closes the exemption list WITHOUT
// changing a single outbound byte (zero behavior change).
//
// Pure: no I/O, no mutation. `judgeInboundOutbound` never throws on well-formed
// input; the runtime wrapper records events only and never blocks traffic.

import { createHash } from "node:crypto";
import { parseStoredPlaceholder, type CompressionState, type CoreMessage } from "acp-kernel";
import { openaiToCore, anthropicToCore, responsesToCore, googleToCore } from "acp-kernel/wire";
import { log as loggerLog } from "./logger.js";
import { invariantJudgeEnabled } from "./knobs.js";
import { normalizeEchoArtifacts } from "./loop/tag-echo-filter.js";
import { collectSeparatorManifest, SeparatorManifest, separatorProvenanceSet, type SeparatorSlot } from "./server/responses-ordering.js";
import { isSeparatorCoreShaped, separatorCoreProvenance } from "./server/responses-separator.js";

// `<acp tokens="N" type="T">ref</acp>`; angle brackets hex-escaped per KDD#2.
// An optional leading newline is consumed too — the renderer injects the tag on
// its own line, so leaving it behind would false-positive every re-tagged turn.
const RENDER_TAG_RE = /\n?\x3cacp\s[^>]*\x3e[\s\S]*?\x3c\/acp\x3e/g;
const CHAIN_TAG_PREFIX = "\x3cbili-chain ";
const SUMMARY_MARKER = "[Compressed conversation section]";
// #4401: plugin-lane folds (KDD#7/#1567) ride their summary in the client's own
// re-sent compress pair — while that pair rides, stripKernelSummaries removes
// the kernel anchor, so a steady-state folded plugin session carries ZERO
// acp_summary markers on the wire. The tool-RESULT half of a SUCCESSFUL
// compress call (the receipt built at src/stream.ts:1108) is therefore a summary
// carrier of exactly the same rank as the anchor: it marks the folded regime.
// Gated on the success prefix on purpose — refused/failed receipts
// ("[Compression refused/FAILED…") folded nothing, so they must NOT mark the
// regime (drops behind them stay visible). Every wire codec backfills toolName
// onto paired results (kernel/src/wire/*), so this is wire-neutral.
const COMPRESS_RECEIPT_PREFIX = "[Compressed ";

type ViolationKind =
  | "mid-history-rewrite"
  | "mid-history-drop"
  | "mid-insertion"
  | "fold-boundary-drift"
  | "carrier-drift"
  | "exemption-overflow"
  | "unpaired-tool-call"
  | "unpaired-tool-result";

interface Violation {
  kind: ViolationKind;
  /** Inbound index implicated (-1 when the finding is positional on the exit side). */
  index: number;
  detail: string;
}

export interface JudgeVerdict {
  ok: boolean;
  folded: boolean;
  foldStart?: number;
  matched: number;
  total: number;
  violations: Violation[];
  /** Named-exemption volume consumed this request (#3842 count-bounded list). */
  exempt?: { carrier: number; reasoning: number; ccr: number; truncate: number };
  /** Entry cells excused as fold-covered by host state (#4401). */
  covered?: number;
  /** Egress lane the verdict came from — main first-send vs loop round-2+. */
  lane?: "main" | "loop";
  /** #4241: true when judged in render-lane tail-fidelity mode (outbound prefix was server-rendered). */
  renderLane?: boolean;
  /** #7131: tail-identity observation (advisory, never a violation) — who the
   *  last message on each side is, and whether the last user message survived
   *  entry→exit. Lets a stale INBOUND body (host built the request without the
   *  newest message) be spotted from one line instead of a full body dump. */
  tail?: TailCheck;
}

interface JudgeOptions {
  // Carriers are few per request; a wider gap than this before the next stable
  // match reads as a rewrite, not an injection. Default 4.
  maxCarrierGap?: number;
  // #3842 named exemptions are COUNT-BOUNDED: carrier/reasoning/ccr volume
  // beyond this per request is itself a violation signal (a defect dressing up
  // as exemptions), even when every stable message matched. Default 128 — with
  // host coverage state, legitimate riding-pair volume is bounded out of the
  // ledger by 2 x |coveredIds| (see the exemption ledger below), so only
  // unbounded carrier/reasoning/ccr volume reaches this cap.
  maxExempt?: number;
  // #4241: when set (a finite number >= 0), THIS turn's outbound prefix was
  // server-rendered (snapshot-render lane) — the raw inbound prefix is NOT a
  // valid baseline (the engine intentionally replaced the covered region with
  // transcript rows + summary carriers). Validate only the client tail
  // entry[renderTailStart..] against the outbound; the rendered prefix is exempt
  // from the frozen-prefix requirement. Absent ⇒ legacy full inbound-vs-outbound.
  renderTailStart?: number;
  /** #564/#2627: outbound indexes owned by bili's OWN Responses ordering
   *  separators, resolved by the producer against the exact wire array this
   *  verdict is computed from. An element at one of these indexes is exempt
   *  from insertion/carrier-drift accounting — it is bili's marker, not client
   *  prose. The set is producer-supplied and never inferred from item text or
   *  ids, so identical client prose at any other index stays judgeable.
   *  Absent ⇒ legacy behavior (no separator is exempt). */
  separatorProvenance?: ReadonlySet<number>;
  /** #564/#2627: bili DID mint separator claims for this request, but an opaque
   *  host rewrite (compat/steering/drop/stamp/shed/scrub) destroyed the proof,
   *  so ownership of this send's separators is UNKNOWN — not "no claims exist".
   *  With this set, a separator-shaped outbound element is treated as
   *  unattributable: the separator-ownership rules (insertion / carrier-drift)
   *  skip it instead of accusing the client, and it still grants NO exemption.
   *  Every non-separator check (frozen prefix, drops, rewrites, tool-pair
   *  integrity, the count-bounded ledger) stays armed. Both scans test EXACT
   *  entry/exit equality (stableEqual) BEFORE this skip: an unchanged client
   *  lookalike is fidelity evidence, never proof of producer ownership, so it
   *  must feed the match rather than be judged absent. Absent ⇒ legacy. */
  separatorOwnershipUnknown?: boolean;
  /** #564/#2627 continuity: ENTRY indexes owned by bili's own separators —
   *  the `separatorProvenance` the producer proved for the previous round's
   *  body, which is this verdict's entry side. Such an element is bili's
   *  marker, never a client obligation: it may match the next comparable
   *  outbound element when byte-equal (whether or not this round claims it),
   *  and when bili moved or removed it, its absence is no drop. It grants no
   *  exemption to any other index. Absent ⇒ legacy (every entry element must
   *  be matched). */
  entrySeparatorProvenance?: ReadonlySet<number>;
  // #4401: ids of messages covered by ACTIVE fold blocks (host state). In the
  // plugin carrier regime their absence from the outbound IS the fold — an
  // entry cell whose id is here is expected-absent, not a drop. Only honored
  // when the exit actually carries fold evidence (anchor or success receipt);
  // zero carriers + missing covered cells is the anomaly that must stay red.
  coveredIds?: ReadonlySet<string>;
}

function normText(m: CoreMessage): string {
  // #3938 PR-D closure: normalize by the SAME artifact set the outbound
  // stream filters strip (case-drift #1731, typo drift #673, bare #1881,
  // degen/self-close #2190/#2348, mangled #2066, markers #717, chain carriers
  // #1634, dead ref-close #2862 …) so an echo shape one side legitimately
  // removed can never read as a mid-history rewrite. RENDER_TAG_RE stays as
  // a belt for the kernel's canonical render form.
  return normalizeEchoArtifacts((m.text ?? "").replace(RENDER_TAG_RE, "")).trim();
}

function isReasoning(m: CoreMessage): boolean {
  return m.contentType === "reasoning";
}

// #4401: the re-sent compress pair (KDD#7 plugin-lane carrier) is exempt volume
// like any injected artifact — the call half rides as client history, the
// successful result half marks the folded regime. Name recognition reuses
// isCompressToolName (bare + MCP-dialect, lockstep with I3 / hideConsumed):
// a plugin lane that folds through the MCP shell re-sends its pair under
// mcp__bili__compress, and the carrier regime must read it like the bare form.
function isCompressToolMsg(m: CoreMessage): boolean {
  return (m.contentType === "tool-call" || m.contentType === "tool-result") && isCompressToolName(m.toolName);
}

function isCompressReceipt(m: CoreMessage): boolean {
  // normText (not raw text): with the "text-plus-tool-result" render strategy
  // the exit-side receipt text carries a leading <acp> tag line, so a raw
  // startsWith would miss the carrier and read every post-fold plugin-lane
  // request as unfolded (false-positive I1 storm — the exact failure #4401
  // built this judge to prevent). normText strips the render tag and trims;
  // its echo-artifact pass is a no-op for a clean receipt prefix.
  return isCompressToolMsg(m) && m.contentType === "tool-result" && normText(m).startsWith(COMPRESS_RECEIPT_PREFIX);
}

function isCarrier(m: CoreMessage): boolean {
  if (m.summaryOfBlockId !== undefined) return true;
  const t = m.text ?? "";
  return t.startsWith(CHAIN_TAG_PREFIX) || t.includes(SUMMARY_MARKER) || isCompressToolMsg(m);
}

function isSummaryCarrier(m: CoreMessage): boolean {
  if (m.summaryOfBlockId !== undefined) return true;
  const t = m.text ?? "";
  return t.includes(SUMMARY_MARKER) || m.id.startsWith("acp_summary") || isCompressReceipt(m);
}

// #4186 G2: CCR-stored tool results ride outbound as canonical placeholders
// while the inbound twin is still the client's full text. Recognized via the
// kernel's STRICT whole-body parser (#1456 discipline) — never a substring scan.
function isCcrStoredResult(m: CoreMessage): boolean {
  return m.contentType === "tool-result" && parseStoredPlaceholder(m.text ?? "") !== null;
}

// #4186 G3: emergency truncation (kernel truncateLargeToolOutputs) clips an old
// message to prefix + marker line + suffix. Marker line shape mirrors
// kernel/src/truncate-tools.ts:109 — the token blurb after the marker may drift,
// the "...[truncated for context space]..." line does not. Non-global on purpose:
// at most one marker per message (the kernel skips already-truncated text).
const TRUNCATION_LINE_RE = /\n\.\.\.\[truncated for context space\][^\n]*\n/;

function isTruncationExit(m: CoreMessage): boolean {
  return TRUNCATION_LINE_RE.test(m.text ?? "");
}

// Directional structural proof that b is the sanctioned clip of a: b must be
// prefix(a) + marker + suffix(a), strictly shorter. A fabricated or rewritten
// body containing the marker fails the containment check and stays flagged.
function isTruncatedTwin(a: CoreMessage, b: CoreMessage): boolean {
  const bt = b.text ?? "";
  const m = TRUNCATION_LINE_RE.exec(bt);
  if (!m) return false;
  const at = a.text ?? "";
  if (!at || at.length <= bt.length) return false;
  const strip = (s: string): string => s.replace(RENDER_TAG_RE, "").trim();
  const pre = strip(bt.slice(0, m.index));
  const post = strip(bt.slice(m.index + m[0].length));
  const na = strip(at);
  return pre.length > 0 && post.length > 0 && na.startsWith(pre) && na.endsWith(post);
}

function fp(m: CoreMessage): string {
  const id = m.toolCallId ? `#${m.toolCallId}` : "";
  const name = m.contentType === "tool-call" && m.toolName ? `:${m.toolName}` : "";
  const t = normText(m).replace(/\s+/g, " ").trim().slice(0, 80);
  return `${m.role}/${m.contentType}${name}${id}|${t}`;
}

// #4401/#5866: the kernel rewrites kept compress-call args on the outbound wire
// (kernel/src/hide-consumed.ts): every entry summary longer than 200 chars
// becomes its exact 199-char prefix + U+2026 stub, and entries whose quoted
// range no longer resolves live are dropped (relative order preserved). The
// inbound pair carries the model's verbatim full args, so the two halves of one
// fold legitimately differ byte-for-byte — the judge must read that sanctioned
// rewrite as identity, not mid-history-rewrite. Mirrored here (not imported) so
// the judge stays a leaf; keep LOCKSTEP with SUMMARY_STUB_CHARS / clampPrefix /
// parseCallText / rangeKey in kernel/src/hide-consumed.ts + truncate.ts.
const COMPRESS_STUB_CHARS = 200;

function compressStubOf(summary: string): string {
  let cut = Math.min(COMPRESS_STUB_CHARS - 1, summary.length);
  if (cut > 0 && (summary.charCodeAt(cut - 1) & 0xfc00) === 0xd800) cut -= 1;
  return `${summary.slice(0, cut)}\u2026`;
}

function compressEntryRefs(e: Record<string, unknown>): [string, string] {
  const s = typeof e.startId === "string" ? e.startId : typeof e.messageId === "string" ? e.messageId : "";
  const end = typeof e.endId === "string" ? e.endId : typeof e.messageId === "string" ? e.messageId : "";
  return [s, end];
}

function deepJsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    return a.every((v, i) => deepJsonEqual(v, b[i]));
  }
  const ka = Object.keys(a as Record<string, unknown>);
  const kb = Object.keys(b as Record<string, unknown>);
  if (ka.length !== kb.length) return false;
  return ka.every(
    (k) => k in (b as Record<string, unknown>) && deepJsonEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]),
  );
}

interface ParsedCompressArgs {
  prefix: string;
  obj: Record<string, unknown>;
  content: unknown[];
}

// Mirror of kernel parseCallText (#230 stringified-content shape included).
// Unparseable args fail safe: the caller falls back to plain byte compare.
function parseCompressArgs(text: string | undefined): ParsedCompressArgs | null {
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
  if (Array.isArray(obj.content)) {
    content = obj.content;
  } else if (typeof obj.content === "string") {
    try {
      const inner: unknown = JSON.parse(obj.content);
      if (Array.isArray(inner)) content = inner;
    } catch {
      content = null;
    }
  }
  if (!content || content.length === 0) return null;
  return { prefix: raw.slice(0, start), obj, content };
}

function compressEntrySanctioned(ea: Record<string, unknown>, eb: Record<string, unknown>): boolean {
  const [sa, se] = compressEntryRefs(ea);
  const [ta, te] = compressEntryRefs(eb);
  if (!sa || !se || sa !== ta || se !== te) return false;
  if (ea.summary !== eb.summary) {
    if (typeof ea.summary !== "string" || ea.summary.length <= COMPRESS_STUB_CHARS) return false;
    if (eb.summary !== compressStubOf(ea.summary)) return false;
  }
  const restA = { ...ea };
  delete restA.summary;
  const restB = { ...eb };
  delete restB.summary;
  return deepJsonEqual(restA, restB);
}

// Directional structural proof that b is the sanctioned outbound rewrite of a:
// same raw prefix, same non-content fields, and b's content list is an
// order-preserving subsequence of a's where each surviving entry matches its
// original by exact range key and verbatim-or-exact-stub summary. A fabricated
// or merely similar rewrite fails one of those gates and stays flagged.
function isSanctionedCompressTwin(a: CoreMessage, b: CoreMessage): boolean {
  const pa = parseCompressArgs(a.text);
  const pb = parseCompressArgs(b.text);
  if (!pa || !pb) return false;
  if (pa.prefix !== pb.prefix) return false;
  const objA = { ...pa.obj };
  delete objA.content;
  const objB = { ...pb.obj };
  delete objB.content;
  if (!deepJsonEqual(objA, objB)) return false;
  let i = 0;
  for (const ebRaw of pb.content) {
    if (!ebRaw || typeof ebRaw !== "object") return false;
    const eb = ebRaw as Record<string, unknown>;
    let found = -1;
    for (; i < pa.content.length; i++) {
      const eaRaw = pa.content[i];
      if (eaRaw && typeof eaRaw === "object" && compressEntrySanctioned(eaRaw as Record<string, unknown>, eb)) {
        found = i;
        break;
      }
    }
    if (found < 0) return false;
    i = found + 1;
  }
  return true;
}

// #8153: the kernel retires an AGED successful LINE-FORM fold to a recall
// pointer (kernel/src/hide-consumed.ts staleCallStub/staleResultStub): the
// call's full line-form args (range header + verbatim summary) become a stub
// naming the block ledger, where the summary stays restorable (decompress).
// The stub template is kernel-emitted from no inbound-derived bytes, so
// matching it exactly (plus: a is a genuine line-form fold call) is a
// structural proof that the byte difference is the sanctioned retirement —
// the line-form sibling of isSanctionedCompressTwin above (#4401).
const LINE_FORM_STUB_RE = /^\[stale compress — summary archived(?: in block\(s\) b\d+(?:, b\d+)* ?)?(?:; restore with decompress\(\{ blockId: "b\d+" \}\))?\]$/;

function parsedArgs(text: string | undefined): { prefix: string; obj: Record<string, unknown> } | null {
  const raw = text ?? "";
  const start = raw.indexOf("{");
  if (start < 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.slice(start));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  return { prefix: raw.slice(0, start), obj: parsed as Record<string, unknown> };
}

// Directional: a = inbound original, b = outbound. Returns true iff b is
// EXACTLY a kernel line-form stub of a genuine line-form fold call (same raw
// prefix, same non-content fields, m-ref range header on a). A forged or
// merely similar rewrite fails one of those gates and stays flagged.
function isSanctionedLineFormStubTwin(a: CoreMessage, b: CoreMessage): boolean {
  const pa = parsedArgs(a.text);
  const pb = parsedArgs(b.text);
  if (!pa || !pb) return false;
  if (pa.prefix !== pb.prefix) return false;
  const { content: ca, ...restA } = pa.obj;
  const { content: cb, ...restB } = pb.obj;
  if (!deepJsonEqual(restA, restB)) return false;
  if (typeof cb !== "string" || !LINE_FORM_STUB_RE.test(cb)) return false;
  if (typeof ca !== "string" || ca.trim().length === 0) return false;
  try {
    if (Array.isArray(JSON.parse(ca))) return false; // stringified array = #230 shape, not line form
  } catch {
    // not JSON at all — line-form candidate; the header check below decides.
  }
  // The header line quotes message refs ("m00150–m0220 topic", or a single
  // "m00150 topic" for a one-message fold). B-ref headers are distill calls,
  // which the kernel never stubs — excluded on purpose.
  const header = ca.split("\n")[0] ?? "";
  return /(^|\s)m\d{1,7}(?:[\s–—-]+m\d{1,7})?(\s|$)/.test(header);
}

// Identity is content-primary: tool-call ids are re-minted on re-projection
// (#2821) while bytes stay identical, so a differing toolCallId never vetoes a
// content-equal pair (order-centric, KDD#11). toolName stays a hard gate.
function stableEqual(a: CoreMessage, b: CoreMessage): boolean {
  if (a.role !== b.role || a.contentType !== b.contentType) return false;
  if (a.contentType === "tool-call" && a.toolName && b.toolName && a.toolName !== b.toolName) return false;
  if (a.contentType === "tool-result" && isCcrStoredResult(b)) return true; // #4186 G2
  if (isTruncatedTwin(a, b)) return true; // #4186 G3
  if (a.contentType === "tool-call" && isCompressToolName(a.toolName) && isCompressToolName(b.toolName)) {
    if (isSanctionedCompressTwin(a, b)) return true; // #4401/#5866 array form
    if (isSanctionedLineFormStubTwin(a, b)) return true; // #8153 line-form retirement
  }
  return normText(a) === normText(b);
}

// Lockstep with isMcpBiliCompress (src/config.ts, #2970/#3222): canonical bare
// form + MCP dialect form only. Inlined (not imported) so the judge stays a
// leaf — pure, no I/O, no config dependency.
function isCompressToolName(toolName: string | undefined): boolean {
  return toolName === "compress" || toolName === "mcp__bili__compress";
}

interface PairingState {
  /** ids declared by a tool-call but never answered by a later same-id result. */
  unansweredCallIds: Set<string>;
  /** ids carried by a tool-result but never declared by an earlier same-id call. */
  unopenedResultIds: Set<string>;
}

// Directional pairing walk, kernel-parity (kernel/src/prune.ts
// stripOrphanedToolResults / stripOrphanedToolCalls, #3046): a result is valid
// iff some call with the same id sits EARLIER; a call is valid iff some result
// with the same id sits LATER. Precedence-only — one call answers any number of
// same-id results and vice versa (Agent Teams `name:index` id reuse).
function pairingState(msgs: readonly CoreMessage[]): PairingState {
  const opened = new Set<string>();
  const unopenedResultIds = new Set<string>();
  for (const m of msgs) {
    if (m.contentType === "tool-call" && m.toolCallId) opened.add(m.toolCallId);
    else if (m.contentType === "tool-result" && m.toolCallId && !opened.has(m.toolCallId)) unopenedResultIds.add(m.toolCallId);
  }
  const answered = new Set<string>();
  const unansweredCallIds = new Set<string>();
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i]!;
    if (m.contentType === "tool-result" && m.toolCallId) answered.add(m.toolCallId);
    else if (m.contentType === "tool-call" && m.toolCallId && !answered.has(m.toolCallId)) unansweredCallIds.add(m.toolCallId);
  }
  return { unansweredCallIds, unopenedResultIds };
}

// #4862 I3: egress pairing — see header. Exit-internal, so it applies to every
// mode (legacy full-inbound, render-lane tail) and every lane (main first-send,
// loop rounds 2+): no prefix, rendered or frozen, is exempt from protocol
// soundness. Attribution scoping via the entry pairing state keeps the judge's
// "whose fault" charter: ids the client held paired (or never sent — id
// re-minting renames BOTH halves, #2821, so a re-minted half-pair still fires)
// become bili's the moment the exit ships one side of them alone.
function egressPairingViolations(entry: readonly CoreMessage[], exit: readonly CoreMessage[]): Violation[] {
  const client = pairingState(entry);
  const egress = pairingState(exit);
  const out: Violation[] = [];
  // #4862/#564: the compress exemption is NOT a blanket tool-name skip. Kernel's
  // hideConsumedCompressCalls owns the result of a compress call that is still
  // IN FLIGHT, so an unanswered compress call bili ships legitimately has no
  // result to show. But a compress call the CLIENT already answered feeds no
  // such ownership: if its result disappears outbound, that is bili breaking a
  // complete pair and the upstream 400 that follows is ours. Exempt only ids
  // with no entry-side answer; a completed pair is judged like any other.
  const entryAnswered = new Set<string>();
  for (const m of entry) if (m.contentType === "tool-result" && m.toolCallId) entryAnswered.add(m.toolCallId);
  const compressInFlight = new Set<string>();
  for (const m of exit) {
    if (m.contentType === "tool-call" && m.toolCallId && isCompressToolName(m.toolName) && !entryAnswered.has(m.toolCallId)) compressInFlight.add(m.toolCallId);
  }
  const countUnanswered = (msgs: readonly CoreMessage[], st: PairingState): number =>
    msgs.filter((m) => m.contentType === "tool-call" && m.toolCallId && st.unansweredCallIds.has(m.toolCallId) && !compressInFlight.has(m.toolCallId)).length;
  // Volume guard (#2821): a host that itself ships a half-pair and then has
  // the id re-minted on projection produces exit-unpaired ids the entry never
  // named — per-id indistinguishable from a re-minted pair bili broke. Volume
  // arbitrates: bili can only be at fault for the EXCESS of unanswered calls it
  // ships over the ones the client sent.
  if (countUnanswered(exit, egress) > countUnanswered(entry, client)) {
    exit.forEach((m, i) => {
      if (m.contentType !== "tool-call" || !m.toolCallId || !egress.unansweredCallIds.has(m.toolCallId)) return;
      if (compressInFlight.has(m.toolCallId)) return; // kernel parity: hideConsumedCompressCalls owns an in-flight result
      if (client.unansweredCallIds.has(m.toolCallId)) return; // host-sent broken, not ours to flag
      out.push({ kind: "unpaired-tool-call", index: i, detail: `outbound[${i}] tool-call #${m.toolCallId}${m.toolName ? ` (${m.toolName})` : ""} has no same-id tool-result after it — upstream rejects half-pairs with a 400 (#4862)` });
    });
  }
  const countUnopened = (msgs: readonly CoreMessage[], st: PairingState): number =>
    msgs.filter((m) => m.contentType === "tool-result" && m.toolCallId && st.unopenedResultIds.has(m.toolCallId)).length;
  if (countUnopened(exit, egress) > countUnopened(entry, client)) {
    exit.forEach((m, i) => {
      if (m.contentType !== "tool-result" || !m.toolCallId || !egress.unopenedResultIds.has(m.toolCallId)) return;
      if (client.unopenedResultIds.has(m.toolCallId)) return; // host-sent broken, not ours to flag
      out.push({ kind: "unpaired-tool-result", index: i, detail: `outbound[${i}] tool-result #${m.toolCallId} has no same-id tool-call before it — upstream rejects half-pairs with a 400 (#4862)` });
    });
  }
  return out;
}

// #7131 — tail-identity observation. The judge's I1/I2 already prove outbound
// fidelity to the inbound view, but a CLEAN verdict says nothing about whether
// the INBOUND view itself carried the host's newest message — a host that
// builds the request body from a stale history snapshot (message logged, not
// wired) judges clean and the model answers the PREVIOUS turn. This makes the
// tail readable per request: the last message on each side (role + 8-hex hash
// of its normalized text) and whether the last user message survives. Advisory
// only — never a violation, never blocks, zero extra parse (reuses the cores
// the judge already holds).
interface TailCheck {
  /** Role of the last inbound (entry) message; "-" when entry is empty. */
  inRole: string;
  /** 8-hex sha256 of the last inbound message's normalized text; "-" when empty. */
  inHash: string;
  /** Role of the last outbound (exit) message; "-" when exit is empty. */
  outRole: string;
  /** 8-hex sha256 of the last outbound message's normalized text; "-" when empty. */
  outHash: string;
  /** Last inbound user message normalized-equal to the last outbound user
   *  message (both sides must have one). */
  lastUserMatch: boolean;
}

function tailHash(m: CoreMessage | undefined): string {
  if (!m) return "-";
  return createHash("sha256").update(normText(m), "utf8").digest("hex").slice(0, 8);
}

export function computeTailCheck(entry: readonly CoreMessage[], exit: readonly CoreMessage[]): TailCheck {
  const inLast = entry.length > 0 ? entry[entry.length - 1] : undefined;
  const outLast = exit.length > 0 ? exit[exit.length - 1] : undefined;
  const lastUserOf = (msgs: readonly CoreMessage[]): CoreMessage | undefined => {
    for (let i = msgs.length - 1; i >= 0; i--) {
      if (msgs[i].role === "user") return msgs[i];
    }
    return undefined;
  };
  const inUser = lastUserOf(entry);
  const outUser = lastUserOf(exit);
  return {
    inRole: inLast?.role ?? "-",
    inHash: tailHash(inLast),
    outRole: outLast?.role ?? "-",
    outHash: tailHash(outLast),
    lastUserMatch: inUser !== undefined && outUser !== undefined && normText(inUser) === normText(outUser),
  };
}

/**
 * Reconcile one request's inbound core against its outbound core. Returns a
 * structured verdict; never throws on well-formed input. On a corrupted stream
 * it may report several related violations — `ok` is authoritative, details aid triage.
 */
export function judgeInboundOutbound(
  entry: readonly CoreMessage[],
  exit: readonly CoreMessage[],
  opts: JudgeOptions = {},
): JudgeVerdict {
  const maxGap = opts.maxCarrierGap ?? 4;
  const maxExempt = opts.maxExempt ?? 128;
  // #564/#2627: indexes the PRODUCER owns. Empty ⇒ legacy behavior everywhere
  // below, so non-Responses wires and separator-free turns are byte-identical.
  const ownedSep = opts.separatorProvenance;
  const ownershipUnknown = opts.separatorOwnershipUnknown === true;
  // #564/#2627 unknown-ownership: when an opaque host rewrite destroyed the
  // provenance proof, a separator-shaped element cannot be attributed to bili OR
  // to the client. Skipping it here suppresses exactly the ownership verdict
  // (insertion / carrier-drift for a marker), while every other element keeps
  // being judged — and it grants no exemption to anything.
  const isUnattributableSeparator = (k: number): boolean => ownershipUnknown && isSeparatorCoreShaped(exit[k]!);
  const isProvenOrUnattributableSeparator = (k: number): boolean =>
    (ownedSep !== undefined && ownedSep.has(k)) || isUnattributableSeparator(k);
  // #564/#2627 continuity: an entry marker the producer proved it owned last
  // round is bili's, not the client's. It consumes the NEXT comparable outbound
  // element only when byte-equal — no gap scan, so a lookalike further down can
  // never pull the cursor past real history — and otherwise bili moved or
  // removed its own marker: no finding, cursor unchanged. Returns the consumed
  // outbound index, or -1.
  const entryOwnedSep = opts.entrySeparatorProvenance;
  const matchOwnedEntrySeparator = (e: CoreMessage, from: number, end: number): number => {
    const eCarrier = isCarrier(e);
    for (let k = from; k < end; k++) {
      const x = exit[k]!;
      if (isReasoning(x) || (!eCarrier && isCarrier(x))) continue;
      return stableEqual(e, x) ? k : -1;
    }
    return -1;
  };
  const coveredIds = opts.coveredIds;
  const violations: Violation[] = [];
  let matched = 0;
  let total = 0;
  let covered = 0;

  // The fold point is the first summary carrier; everything before it is the
  // frozen prefix (must match), everything from it on is the fold/tail (free).
  const sumIdx = exit.findIndex(isSummaryCarrier);
  const folded = sumIdx !== -1;
  const freezeEnd = folded ? sumIdx : exit.length;
  let foldStart = -1;

  // #4241 render-lane tail-fidelity: when THIS turn's outbound prefix was
  // server-rendered (snapshot render active), the raw inbound prefix is NOT a
  // valid baseline — the engine intentionally replaced the covered region with
  // transcript rows + summary carriers (defined behavior, not a rewrite). Only
  // the client tail (entry[rts..]) is promised byte-intact, so validate exactly
  // that, in order; the rendered prefix is exempt from the frozen-prefix rule.
  // A real tail corruption/drop/reorder still goes red — I2 stays armed on the
  // part the render owns verbatim. Cross-turn prefix stability is seamLcp's /
  // shadow's job (outbound-vs-previous-outbound), not this inbound-vs-outbound.
  const rts = opts.renderTailStart;
  const renderLane = typeof rts === "number" && Number.isFinite(rts) && rts >= 0;

  let j = 0;
  if (renderLane) {
    let located = false; // have we matched at least one tail message yet?
    for (let i = rts!; i < entry.length; i++) {
      const e = entry[i];
      if (isReasoning(e)) continue;
      if (entryOwnedSep !== undefined && entryOwnedSep.has(i)) {
        const k = located ? matchOwnedEntrySeparator(e, j, exit.length) : -1;
        if (k >= 0) { total++; matched++; j = k + 1; }
        continue;
      }
      total++;
      const eCarrier = isCarrier(e);
      let found = -1;
      let nearTwin = false;
      let scanned = 0;
      // Until the tail is located, the scan spans the whole outbound (it must
      // cross the entire server-rendered prefix); once located, tail messages
      // are contiguous and the normal carrier-gap budget applies again.
      const cap = located ? maxGap : Number.POSITIVE_INFINITY;
      for (let k = j; k < exit.length; k++) {
        const x = exit[k];
        if (isReasoning(x)) continue;
        if (!eCarrier && isCarrier(x)) continue;
        if (ownedSep !== undefined && ownedSep.has(k)) continue;
        // #564/#2627: exact equality is fidelity evidence on its own — it says
        // "this client element is still here, byte for byte" and never that bili
        // produced it. So it is tested BEFORE the unknown-provenance skip: an
        // opaque rewrite that lost producer proof must not hide an UNCHANGED
        // client lookalike and report it as dropped/rewritten. Only an element
        // that fails equality may be treated as unattributable.
        if (stableEqual(e, x)) { found = k; break; }
        if (isUnattributableSeparator(k)) continue;
        scanned++;
        if (scanned > cap) break;
        if (x.role === e.role && x.contentType === e.contentType && (!e.toolCallId || !x.toolCallId || x.toolCallId === e.toolCallId)) nearTwin = true;
      }
      if (found < 0) {
        violations.push({ kind: nearTwin ? "mid-history-rewrite" : "mid-history-drop", index: i, detail: `tail inbound[${i}] ${fp(e)} absent from outbound` });
        j++; // soft resync: one bad cell must not cascade into a total unfold (#2821)
        continue;
      }
      // Insertions count only AFTER the tail is located — the server prefix
      // before the first match is legitimately present, never an insertion.
      if (located) {
        for (let k = j; k < found; k++) {
          const x = exit[k];
          if (isCarrier(x) || isReasoning(x) || isProvenOrUnattributableSeparator(k)) continue;
          violations.push({ kind: "mid-insertion", index: i, detail: `unexplained outbound element before tail inbound[${i}]: ${fp(x)}` });
        }
      }
      matched++;
      j = found + 1;
      located = true;
    }
    foldStart = rts! > 0 ? 0 : -1;
  } else {
    for (let i = 0; i < entry.length; i++) {
      const e = entry[i];
      if (isReasoning(e)) continue;
      if (folded && j >= freezeEnd) { foldStart = i; break; } // remainder is the folded region
      if (entryOwnedSep !== undefined && entryOwnedSep.has(i)) {
        const k = matchOwnedEntrySeparator(e, j, freezeEnd);
        if (k >= 0) { total++; matched++; j = k + 1; }
        continue;
      }
      total++;

      // Stateful hosts re-send previously-injected carriers in their inbound
      // history; such an entry must match its own twin by identity — skipping
      // exit carriers for it would false-positive every steady-state post-fold
      // turn. The gap budget counts NON-carrier elements only: a stack of
      // injected carriers between stable messages is exempt volume, not drift.
      const eCarrier = isCarrier(e);
      let found = -1;
      let nearTwin = false;
      let scanned = 0;
      for (let k = j; k < freezeEnd; k++) {
        const x = exit[k];
        if (isReasoning(x)) continue;
        if (!eCarrier && isCarrier(x)) continue;
        if (ownedSep !== undefined && ownedSep.has(k)) continue;
        // #564/#2627 (see the render-tail scan): byte equality first — an
        // unchanged client element is fidelity evidence even when producer
        // ownership of this send is unknown, so it may never be skipped into a
        // false drop/rewrite finding. Ownership is never inferred from text.
        if (stableEqual(e, x)) { found = k; break; }
        if (isUnattributableSeparator(k)) continue;
        scanned++;
        if (scanned > maxGap) break;
        if (x.role === e.role && x.contentType === e.contentType && (!e.toolCallId || !x.toolCallId || x.toolCallId === e.toolCallId)) nearTwin = true;
      }

      if (found < 0) {
        // #4401: an active block covers this cell — its absence IS the fold, not a
        // drop. Gated on `folded`: no carrier in the exit means the fold left no
        // evidence at all, and that anomaly must stay red. Consumes nothing on the
        // exit side (j stays put — the cell has no outbound twin to resume after).
        if (folded && coveredIds?.has(e.id)) {
          covered++;
          continue;
        }
        violations.push({
          kind: nearTwin ? "mid-history-rewrite" : "mid-history-drop",
          index: i,
          detail: `inbound[${i}] ${fp(e)} absent from outbound frozen prefix`,
        });
        j++; // soft resync: one bad cell must not cascade into a total unfold (#2821)
        continue;
      }

      for (let k = j; k < found; k++) {
        const x = exit[k];
        if (isCarrier(x) || isReasoning(x) || isProvenOrUnattributableSeparator(k)) continue;
        violations.push({ kind: "mid-insertion", index: i, detail: `unexplained outbound element before inbound[${i}]: ${fp(x)}` });
      }
      matched++;
      j = found + 1;
    }

    // Carrier pinning (I2): a non-carrier element sitting before the fold carrier
    // that exceeds the matched frozen prefix means the anchor drifted.
    if (folded && sumIdx > matched) {
      for (let k = matched; k < sumIdx; k++) {
        const x = exit[k];
        if (isCarrier(x) || isReasoning(x) || isProvenOrUnattributableSeparator(k)) continue;
        violations.push({ kind: "carrier-drift", index: -1, detail: `element before fold carrier at outbound[${k}]: ${fp(x)}` });
        break;
      }
    }
  }

  // The named exemptions are COUNT-BOUNDED (#3842): the ledger is the whole
  // outbound exempt volume (carriers + policy reasoning drops + ccr
  // placeholders), independent of matching — a defect mass-producing exempt-
  // looking elements surfaces even when every stable message matched.
  const carrierExempt = exit.filter(isCarrier).length;
  // #4401 review follow-up: riding compress pairs are structurally bounded by
  // host state — one pair per active block, each active block covers >= 1
  // message, so 2 x |coveredIds| is a safe ceiling for legitimate pair volume
  // (a steady session with dozens of active blocks legally carries >128
  // carrier msgs). Only EXCESS pair volume counts toward the cap; without
  // host coverage state the full pair volume counts (safe direction: may
  // over-warn, never under-warns), so a defect mass-producing fake carriers
  // still trips the guard.
  const pairVolume = exit.filter(isCompressToolMsg).length;
  const pairCeiling = coveredIds ? 2 * coveredIds.size : 0;
  const pairExcess = Math.max(0, pairVolume - pairCeiling);
  const reasoningExempt = exit.filter(isReasoning).length;
  const ccrExempt = exit.filter(isCcrStoredResult).length;
  const truncateExempt = exit.filter(isTruncationExit).length;
  const exemptTotal = (carrierExempt - pairVolume) + pairExcess + reasoningExempt + ccrExempt + truncateExempt;
  if (exemptTotal > maxExempt) {
    violations.push({
      kind: "exemption-overflow",
      index: -1,
      detail: `named-exemption volume ${exemptTotal} exceeds cap ${maxExempt} (carrier=${carrierExempt} pairExcess=${pairExcess} reasoning=${reasoningExempt} ccr=${ccrExempt} truncate=${truncateExempt})`,
    });
  }

  // #4862 I3: egress pairing is exit-internal and fold-split agnostic — the
  // folded region stops being a free zone for protocol structure.
  violations.push(...egressPairingViolations(entry, exit));

  return {
    ok: violations.length === 0,
    folded,
    ...(folded && foldStart >= 0 ? { foldStart } : {}),
    matched,
    total,
    ...(covered > 0 ? { covered } : {}),
    violations,
    exempt: { carrier: carrierExempt, reasoning: reasoningExempt, ccr: ccrExempt, truncate: truncateExempt },
    ...(renderLane ? { renderLane: true } : {}),
  };
}

// --- Runtime wiring (advisory, armed by default — #3938 decision ②) --------
// L1 advisory: armed by default (invariantJudgeEnabled knob: env
// BILI_INVARIANT_JUDGE=0/false or config diagnostics.invariantJudge=false to
// disarm). It reconciles every request through the real path, reports verdicts
// to the sink (default: violations at warn, clean verdicts at debug), and
// never mutates the body or throws out. Owner design: #3842, enablement
// decision recorded in #3938.
interface InvariantJudgeInput {
  /** Inbound cores (what the client sent) — already computed by prepare. */
  originalMessages?: readonly CoreMessage[];
  /** Outbound request body (the exact bytes forwarded) — re-parsed to core here. */
  body?: string | Buffer;
  /** #2078 handoff: the caller's pre-parsed form of `body` (same bytes —
   *  projecting it is identical to re-parsing the string). null means the
   *  caller's parse already failed (skip, exactly like an unparseable body);
   *  undefined means parse `body` here (legacy callers). */
  parsed?: Record<string, unknown> | null;
  protocol?: string;
  sessionId?: string;
  /** #4241: set when prepare's snapshot render served this turn's outbound prefix —
   *  the first client index of the live tail; the judge then validates only that
   *  suffix against the outbound (the rendered prefix is exempt). Absent ⇒ legacy. */
  renderTailStart?: number;
  /** Producer-owned claims bound to the exact serialized Responses body.
   *  Validated here against the same parsed wire used for the exit projection. */
  separatorManifest?: SeparatorManifest;
  /** #564/#2627: bili minted separator claims for this request, then an opaque
   *  host rewrite destroyed their proof. Ownership is UNKNOWN (not "absent"), so
   *  the judge must not report separator-ownership findings for this send while
   *  still running every non-separator check. See JudgeOptions. */
  separatorOwnershipUnknown?: boolean;
  /** #4401: active-block coverage from host state (see JudgeOptions.coveredIds). */
  coveredIds?: ReadonlySet<string>;
}

// Host-state side of #4401: the ids an ACTIVE fold block covers. These are the
// exact cells processTurn replaced with carriers THIS request, in the same
// canonical-id namespace as the inbound cores (the ids reconcileFoldCoverage
// already matches against the resent history). undefined when nothing is
// covered — growth-only requests pay no allocation.
export function activeBlockCoveredIds(state: CompressionState | null | undefined): Set<string> | undefined {
  if (!state || state.blocks.length === 0) return undefined;
  let set: Set<string> | undefined;
  for (const b of state.blocks) {
    if (!b.active || b.effectiveMessageIds.length === 0) continue;
    (set ??= new Set());
    for (const id of b.effectiveMessageIds) set.add(id);
  }
  return set;
}

// Re-parse the ACTUAL outbound body through its own wire codec so the exit side
// reflects exactly what crossed the wire. prepare builds the body from
// rebuiltMessages, NOT from processedMessages — comparing those internal
// snapshots diverges for reasons unrelated to the invariant (token estimation,
// ref re-minting, ordering repairs). Same codec on both sides ⇒ directly
// comparable and wire-neutral, which is also what makes cross-wire work.
function parseExitCores(body: string | Buffer | undefined, protocol: string | undefined, parsed?: Record<string, unknown> | null): CoreMessage[] | null {
  if (!body || !protocol) return null;
  let value: unknown = parsed;
  if (value === undefined) {
    const text = typeof body === "string" ? body : body.toString("utf8");
    try { value = JSON.parse(text); } catch { return null; }
  }
  try {
    switch (protocol) {
      case "openai": return openaiToCore(value as Parameters<typeof openaiToCore>[0]).msgs;
      case "anthropic": return anthropicToCore(value as Parameters<typeof anthropicToCore>[0]).msgs;
      case "responses": return responsesToCore(value as Parameters<typeof responsesToCore>[0]).msgs;
      case "google": return googleToCore(value as Parameters<typeof googleToCore>[0]).msgs;
      default: return null;
    }
  } catch { return null; }
}

type Sink = (v: JudgeVerdict) => void;
// Test-only fault injector: simulates a bili defect in the exit core so the
// wired path can be proven to detect it without depending on an unfixed bug.
// It operates on a throwaway copy — the relayed body is never touched.
type Fault = (exitCores: CoreMessage[]) => CoreMessage[];
let armedOverride: boolean | null = null;
let sink: Sink | null = null;
let fault: Fault | null = null;

function defaultSink(sessionId: string | undefined, lane: "main" | "loop"): Sink {
  return (v) => {
    const where = `[${sessionId ?? "unknown"}] [invariant-judge${v.lane ? `/${v.lane}` : ``}]`;
    if (!v.ok) {
      const head = v.violations[0];
      // #4862: label by the invariant that actually fired — an I3 pairing
      // violation on a non-folded request must not read as "I1".
      const inv = head.kind === "unpaired-tool-call" || head.kind === "unpaired-tool-result" ? 3 : v.folded ? 2 : 1;
      loggerLog("warn", `${where} I${inv} violation: ${head.kind} @${head.index} — ${head.detail} (${v.violations.length} finding(s), matched ${v.matched}/${v.total}${v.covered ? `, covered ${v.covered}` : ``}${v.exempt ? `, exempt carrier=${v.exempt.carrier} reasoning=${v.exempt.reasoning} ccr=${v.exempt.ccr} truncate=${v.exempt.truncate}` : ``})`);
    } else {
      loggerLog("debug", `${where} clean ${v.folded ? "fold" : "growth"} verdict: matched ${v.matched}/${v.total}${v.covered ? `, covered ${v.covered}` : ``}${v.exempt ? `, exempt carrier=${v.exempt.carrier} reasoning=${v.exempt.reasoning} ccr=${v.exempt.ccr} truncate=${v.exempt.truncate}` : ``}`);
    }
    if (v.tail) {
      loggerLog("debug", `${where} tail-check: in=${v.tail.inRole} h=${v.tail.inHash} out=${v.tail.outRole} h=${v.tail.outHash} last-user=${v.tail.lastUserMatch ? "yes" : "no"}`);
    }
  };
}

export function _setInvariantJudgeForTest(enabled: boolean, s?: Sink): void {
  armedOverride = enabled ? true : false;
  sink = enabled ? (s ?? null) : null;
}

export function _setInvariantJudgeFaultForTest(fn?: Fault | null): void {
  fault = fn ?? null;
}

function armed(): boolean {
  if (armedOverride !== null) return armedOverride;
  return invariantJudgeEnabled();
}

/** Returns the exit-core indexes the producer proved it owns in `input.body`
 *  (undefined when none were proven or the judge is disarmed) — the caller
 *  keeps them with the sent body so the next loop round's continuity verdict
 *  knows which of its entry markers are bili's own. */
export function maybeRunInvariantJudge(input: InvariantJudgeInput): ReadonlySet<number> | undefined {
  if (!armed()) return undefined;
  try {
    const entry = input.originalMessages ?? [];
    let parsed = input.parsed;
    if (parsed === undefined && input.separatorManifest !== undefined && input.protocol === "responses" && typeof input.body === "string") {
      parsed = JSON.parse(input.body) as Record<string, unknown>;
    }
    const exitCores0 = parseExitCores(input.body, input.protocol, parsed);
    if (!exitCores0) return undefined; // unparseable/unknown wire → skip, never false-positive
    const exitCores = fault ? fault([...exitCores0]) : exitCores0;
    const separatorProvenance = input.separatorManifest !== undefined && input.protocol === "responses" && Array.isArray(parsed?.input)
      ? separatorCoreProvenance(separatorProvenanceSet(input.separatorManifest, parsed.input, typeof input.body === "string" ? input.body : undefined), exitCores)
      : undefined;
    const v = judgeInboundOutbound(entry, exitCores, {
      renderTailStart: input.renderTailStart,
      ...(separatorProvenance !== undefined ? { separatorProvenance } : {}),
      ...(input.separatorOwnershipUnknown === true ? { separatorOwnershipUnknown: true } : {}),
      ...(input.coveredIds !== undefined ? { coveredIds: input.coveredIds } : {}),
    });
    // Every judged request reports its verdict (ok or not): consumers must be
    // able to see folded-but-clean traffic too, not just violations — that is
    // how the live I2 path proves a real fold stayed green (#3842).
    // #7131: the tail observation rides the same verdict — computed from the
    // ACTUAL outbound cores (exitCores0, pre-fault) so a test fault never
    // shadows what the wire really carried.
    (sink ?? defaultSink(input.sessionId, "main"))({ ...v, lane: "main", tail: computeTailCheck(entry, exitCores0) });
    return separatorProvenance !== undefined && separatorProvenance.size > 0 ? separatorProvenance : undefined;
  } catch {
    // advisory layer: a judge failure must never disturb the request
    return undefined;
  }
}

// Loop rounds 2+ rebuild the body from bili's OWN accumulated state, not from
// the client's inbound — the entry ground truth for them is the PREVIOUS
// outbound (I1: only tail appends + named exemptions may differ). `prev` is
// the last sent body's retained full copy (clipped/oversized bodies are
// absent and the check silently skips — no false positives from partial
// forensics). Same-wire by construction; a mid-session wire switch fails the
// parse/pair loudly, which is exactly the #3849 signal.
// Returns the exit-core indexes proven bili-owned in `body` — computed even
// when `prev` is absent — for the caller to hand back as `prevSeparatorProvenance`
// with the next round.
export function maybeJudgeContinuity(
  prev: string | Buffer | null | undefined,
  body: string | Buffer,
  protocol: string | undefined,
  sessionId?: string,
  /** #564/#2627: producer-recorded ordering-separator slots for `body`, the
   *  exact wire array those slots index into, and the core list that array was
   *  rendered from (the lockstep partner that assigns each marker its real wire
   *  index). Absent on non-Responses wires and on rounds whose fold added no
   *  marker — the judge then behaves as before. */
  slots?: readonly SeparatorSlot[],
  bodyArr?: readonly unknown[],
  /** #564/#2627: what this function (or the main-lane judge) returned for
   *  `prev` — the entry markers bili proved it owned when it sent them. */
  prevSeparatorProvenance?: ReadonlySet<number>,
): ReadonlySet<number> | undefined {
  const hasSlots = Array.isArray(slots) && slots.length > 0 && Array.isArray(bodyArr);
  if (!armed() || (!prev && !hasSlots)) return undefined;
  try {
    const exitCores0 = parseExitCores(body, protocol);
    if (!exitCores0) return undefined;
    const exitCores = fault ? fault([...exitCores0]) : exitCores0;
    // #564/#2627: the producer's carrier objects are matched against `bodyArr` —
    // the exact array the sent body was serialized from — by one linear reference
    // walk. The owned wire indexes are then translated to exit-core indexes with
    // the `wireIndex` the codec stamps, so the exemption lands on the parsed core
    // that came from the producer's item and nowhere else. A missing or replaced
    // carrier, or an absent array (shed round), claims nothing.
    const provenance = (() => {
      if (!hasSlots) return undefined;
      const manifest = collectSeparatorManifest(bodyArr!, slots!, typeof body === "string" ? body : undefined);
      if (manifest === undefined) return undefined;
      const owned = separatorCoreProvenance(separatorProvenanceSet(manifest, bodyArr!, typeof body === "string" ? body : undefined), exitCores);
      return owned.size > 0 ? owned : undefined;
    })();
    const entry = prev ? parseExitCores(prev, protocol) : undefined;
    if (!entry) return provenance;
    const v = judgeInboundOutbound(entry, exitCores, {
      ...(provenance !== undefined ? { separatorProvenance: provenance } : {}),
      ...(prevSeparatorProvenance !== undefined && prevSeparatorProvenance.size > 0 ? { entrySeparatorProvenance: prevSeparatorProvenance } : {}),
    });
    (sink ?? defaultSink(sessionId, "loop"))({ ...v, lane: "loop" });
    return provenance;
  } catch {
    // advisory layer: a judge failure must never disturb the request
    return undefined;
  }
}
