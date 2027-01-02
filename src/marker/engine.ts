// Raw-stage inbound marker stripping — one engine, four wire protocols
// (issue #2811 plan B). Replaces the per-prepare three-call wiring
// (stripAcpPanel* → stripAcpStatusMarkers → stripEmbeddedChainCarriers) with
// a single ordered pipeline every protocol walks the same way:
//
//   per text slot (user/assistant text):  status body → stripAcpTags
//   whole message:                        panels → nudge echoes → carriers
//
// The google walk is NEW (#2798): the old generic walk only recognized
// `content: string | part[]` and google's `content.parts` objects were
// invisible to it, so panels/status lines/nudge echoes rode the rebuild.
//
// Counts are returned per class so prepares log recognizable lines and
// tests/marker-lane-coverage.test.ts can assert every spec id fires on
// every protocol.

import { isAcpPanelText, stripAcpPanelMessages, stripAcpPanelResponsesInput } from "../acp-panel.js";
import { stripEmbeddedChainCarriers } from "../chain-checkpoint.js";
import { MARKER_LINE, stripMarkerLines } from "../loop/tag-echo-filter.js";
import type { WireProtocol } from "../util.js";
import { isNudgeEchoText } from "./anchors.js";
import { consumeAcpStatusBody, type StatusBodyResult } from "./status-body.js";
import { ANCHOR_OPEN, ANCHOR_TAG_STRIP_RE, renderAnchorTag, scanAnchorTags } from "../server/egress-anchor.js";

export interface RawStripCounts {
    panels: number;
    statusBodies: number;
    statusBodyLines: number;
    markerLines: number;
    nudges: number;
    carriers: number;
    // #6018: wall time of this pass (ms, one decimal). The O(history) inbound
    // walk resends every turn; field reports must be able to attribute its
    // share of per-turn latency from the log instead of subtracting phase
    // residuals (the #5792 host-json-parse pattern).
    strippedMs: number;
}

function emptyCounts(): RawStripCounts {
    return { panels: 0, statusBodies: 0, statusBodyLines: 0, markerLines: 0, nudges: 0, carriers: 0, strippedMs: 0 };
}

// #6018: log threshold for the raw-strip wall-time line. A normal session
// strips in <1ms; ≥10ms means this walk costs as much as a small network hop
// and deserves an attributable line next to the request-cost line.
const RAW_STRIP_SLOW_MS = 10;

function countMarkerLines(text: string): number {
    let n = 0;
    for (const _ of text.matchAll(MARKER_LINE)) n++;
    return n;
}

// Shared per-text-slot pipeline. Mirrors stripAcpStatusMarkers semantics:
// status-body blocks, then marker LINES only. Render-tag spans (\x3cacp …\x3e) are
// deliberately NOT touched at this layer — a foreign literal tag is user
// data (#1357 advisory processing keeps it byte-intact) and bili's own tag
// echoes are handled at the projection layer (tag-echo-filter render walk).
// A slot that becomes empty degrades to a single space (an assistant message
// may still carry tool_calls whose results must not be orphaned). The ONE
// exception is the latest user turn (#5812): there the slot is live user
// input, and bili's own injected markers never land in the client's latest
// user message, so total blanking means the user pasted a marker-shaped line
// (a bug report) — fail open to the original bytes rather than hand the model
// a single space.
function stripTextSlot(text: string, counts: RawStripCounts, opts?: { latestUserTurn?: boolean; responses?: string; annotated?: boolean }): string {
    let t = text;
    // #9036: the egress anchor is a bili wire artifact that rides in echoed
    // assistant history. The incremental path never decodes it (seed = ledger
    // bytes, the decoded tail starts AFTER the anchor element); this strip is
    // the FULL-parse path's counterpart (bodies < 1MiB and every probe miss
    // parse the whole echoed body), keeping the anchor out of the model
    // context (issue #9036 "到不了模型"). Only the exact rendered form
    // matches; look-alikes (partial / foreign attrs / quoted fragments) are
    // left byte-intact — the probe's role and uniqueness gates reject those.
    // Not counted in RawStripCounts: the fastpath stamp serialization (#7884)
    // and addStripCounts would both need the field, and an anchor is an
    // invisible wire artifact whose absence from clean history is the normal
    // state, not a marker anomaly worth a log line.
    // Deliberately NOT deferred behind the #5812 latestUserTurn paste guard
    // below: an anchor is a bili wire artifact, not user data, and issue
    // #9036's "到不了模型" is unconditional -- even an anchor pasted into the
    // latest user message must not ride into the model context.
    if (t.includes(ANCHOR_OPEN)) {
        t = t.replace(ANCHOR_TAG_STRIP_RE, "");
    }
    if (opts?.annotated) return t;
    if (!opts?.latestUserTurn) {
        const body: StatusBodyResult = consumeAcpStatusBody(t);
        if (body.bodies > 0) {
            t = body.text.trim().length > 0 ? body.text : " ";
            counts.statusBodies += body.bodies;
            counts.statusBodyLines += body.lines;
        }
    }
    // #6018: every MARKER_LINE match contains the literal "[ACP]" — clean
    // history (the common case on long sessions) cannot match, so gate the
    // global regex scan behind a SIMD literal check instead of rescanning all
    // resent bytes with the regex every turn (measured: ~6.5ms → ~1.5ms over
    // a 23MiB / 12,846-slot anthropic body).
    if (t.includes("[ACP]")) {
        const receipts = opts?.responses ? stripProxyReceiptLines(t, opts.responses === "assistant") : undefined;
        const out = receipts?.text ?? stripMarkerLines(t);
        if (out !== t) {
            const stripped = out.trim();
            // #5812: a latest-user-turn slot that collapses to whitespace was the
            // user's only content (a pasted marker-shaped error line) — restore the
            // original instead of blanking it. Nothing is counted as stripped.
            if (stripped.length === 0 && opts?.latestUserTurn) return text;
            counts.markerLines += receipts?.removed ?? countMarkerLines(t);
            t = stripped.length > 0 ? out : " ";
        }
    }
    return t;
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
    return v !== null && typeof v === "object" && !Array.isArray(v);
}

/** #9470: anchor-only strip for the reasoning channel. The thought channel is
 *  never cosmetically scrubbed (KDD #10 symmetry — marker echoes inside a
 *  thought pane are accepted); only bili's OWN control artifact (the #9036
 *  wire anchor, which #9470 moved onto reasoning carriers) is removed, and
 *  only from carriers bili itself mints: unsigned anthropic thinking blocks,
 *  unsigned google thought parts, responses reasoning items, openai
 *  message.reasoning_content. Signed carriers ride byte-for-byte and never
 *  see this. */
function stripAnchorOnly(text: string): string {
    return text.replace(ANCHOR_TAG_STRIP_RE, "");
}

/** #9470: anchor-only strip for one responses reasoning item. Summary parts
 *  ({type:"summary_text", text}) and content parts both carry text; strip the
 *  anchor form from each, splice emptied parts. Returns true when every
 *  carrier the item had was anchor-only (the caller then splices the whole
 *  item out — an anchor-less empty reasoning item serves nothing). Upstream
 *  reasoning items never carry the anchor form; a match is bili's own
 *  artifact (or a look-alike the probe's gates already reject). */
function stripReasoningItemAnchor(rec: Record<string, unknown>): boolean {
    // KDD #10 symmetry: an item carrying encrypted_content holds provider
    // signature-equivalent material — never rewrite it (mirrors the anthropic
    // signature===undefined / google thoughtSignature===undefined gates).
    if (typeof rec.encrypted_content === "string" && rec.encrypted_content.length > 0) return false;
    let changed = false;
    for (const key of ["summary", "content"] as const) {
        const arr = rec[key];
        if (!Array.isArray(arr)) continue;
        for (let pi = arr.length - 1; pi >= 0; pi--) {
            const part = arr[pi];
            if (!isPlainRecord(part) || typeof part.text !== "string") continue;
            const original = part.text as string;
            const stripped = stripAnchorOnly(original);
            if (stripped === original) continue;
            changed = true;
            if (stripped.trim().length === 0) arr.splice(pi, 1);
            else part.text = stripped;
        }
    }
    if (!changed) return false;
    const summaryEmpty = !Array.isArray(rec.summary) || rec.summary.length === 0;
    const contentEmpty = !Array.isArray(rec.content) || rec.content.length === 0;
    return summaryEmpty && contentEmpty;
}

// anthropic / openai chat `messages` walk.
function stripMessagesArray(messages: unknown, counts: RawStripCounts): void {
    if (!Array.isArray(messages)) return;
    counts.panels += stripAcpPanelMessages(messages);
    // #2815 / #5812: the latest user message is the CURRENT turn — live user
    // input, not echoed history. A pasted acp_status report or a marker-shaped
    // error line (bug-report scenario) must not be eaten or blanked (#5812
    // fail-open). Older user messages are resent history: consume.
    let lastUserIdx = -1;
    for (let i = 0; i < messages.length; i++) {
        const r = messages[i];
        if (isPlainRecord(r) && r.role === "user") lastUserIdx = i;
    }
    // reverse index: nudge splices remove the current element, and a forward
    // for..of would silently skip the next message after each splice
    for (let i = messages.length - 1; i >= 0; i--) {
        const rec = messages[i];
        if (!isPlainRecord(rec)) continue;
        const role = rec.role;
        if (role !== "user" && role !== "assistant") continue;
        const latestUserTurn = i === lastUserIdx;
        if (typeof rec.content === "string") {
            rec.content = stripTextSlot(rec.content, counts, { latestUserTurn });
        } else if (Array.isArray(rec.content)) {
            // #9470: reverse index — an unsigned thinking block that carried
            // ONLY the wire anchor is spliced out whole.
            for (let pi = rec.content.length - 1; pi >= 0; pi--) {
                const part = rec.content[pi];
                if (!isPlainRecord(part)) continue;
                // #9470: bili's own anchor may ride an UNSIGNED thinking
                // block (the anchor's anthropic home). Anchor-only strip;
                // splice the block out when the anchor was all it carried (an
                // empty/anchor-less unsigned block is invalid upstream).
                // SIGNED blocks ride byte-for-byte (KDD #10) — the anchor
                // never legitimately rides them; a match there is a
                // look-alike the probe's gates already reject.
                if (part.type === "thinking" && part.signature === undefined && typeof part.thinking === "string") {
                    const original = part.thinking as string;
                    const stripped = stripAnchorOnly(original);
                    if (stripped !== original) {
                        if (stripped.trim().length === 0) rec.content.splice(pi, 1);
                        else part.thinking = stripped;
                    }
                    continue;
                }
                // KDD #10 / #1882: signed thinking blocks ride byte-for-byte —
                // their text lives in `.thinking` (never `.text`), and this
                // explicit gate keeps a future shape change from silently
                // wiring them into the strip walk.
                if (part.type === "thinking" || part.type === "redacted_thinking") continue;
                if (typeof part.text === "string") part.text = stripTextSlot(part.text, counts, { latestUserTurn });
            }
        }
        // #9470: openai message-level reasoning_content — the chat wire's
        // reasoning carrier (kernel/src/wire/openai.ts reads exactly this
        // field). Anchor-only strip. When the anchor WAS the whole carrier,
        // the field is REMOVED, not blanked: a leftover "" would trip the
        // kernel's blankEcho path (reasoningPresent on the text core) and the
        // echoed line would diff against the frozen ledger row as an
        // unauthorized U (the #9176 reclaim exemption is fold-only). Removing
        // the field restores the exact pre-#9470 echo shape. A carrier that
        // was ALREADY "" is left untouched — that is the #9176 blankEcho
        // signal, not ours to reclaim.
        if (typeof rec.reasoning_content === "string") {
            const original = rec.reasoning_content;
            const stripped = stripAnchorOnly(original);
            if (stripped !== original) {
                if (stripped.length === 0) delete rec.reasoning_content;
                else rec.reasoning_content = stripped;
            }
        }
        // nudge echoes: whole user message (exact tail match); an assistant
        // echo degrades to a space so tool_calls survive
        if (typeof rec.content === "string" && isNudgeEchoText(rec.content)) {
            if (role === "user") {
                messages.splice(i, 1);
                counts.nudges++;
            } else {
                rec.content = " ";
            }
        }
    }
}

// google `contents` walk (#2798 fix): text parts live at content.parts[].text.
function stripGoogleContents(parsed: unknown, counts: RawStripCounts): void {
    if (!isPlainRecord(parsed) || !Array.isArray(parsed.contents)) return;
    const contents = parsed.contents;
    // #2815 review: same latest-user-turn paste guard as the messages walk.
    let lastUserIdx = -1;
    for (let i = 0; i < contents.length; i++) {
        const c = contents[i];
        if (isPlainRecord(c) && c.role === "user") lastUserIdx = i;
    }
    for (let i = contents.length - 1; i >= 0; i--) {
        const c = contents[i];
        if (!isPlainRecord(c)) continue;
        const role = typeof c.role === "string" ? c.role : "user";
        if (role !== "user" && role !== "model") continue;
        const parts = c.parts;
        if (!Array.isArray(parts)) continue;
        const latestUserTurn = i === lastUserIdx;
        // #9470: reverse index — an unsigned thought part that carried ONLY
        // the wire anchor is spliced out whole.
        for (let pi = parts.length - 1; pi >= 0; pi--) {
            const p = parts[pi];
            if (!isPlainRecord(p)) continue;
            // #9470: bili's own anchor may ride an UNSIGNED thought part
            // (thought:true, no thoughtSignature — the anchor's google home;
            // upstream Gemini thought parts ALWAYS carry thoughtSignature).
            // Anchor-only strip; splice the part out when the anchor was all
            // it carried.
            if (p.thought === true && p.thoughtSignature === undefined && typeof p.text === "string") {
                const original = p.text as string;
                const stripped = stripAnchorOnly(original);
                if (stripped !== original) {
                    if (stripped.trim().length === 0) parts.splice(pi, 1);
                    else p.text = stripped;
                }
                continue;
            }
            // KDD #10 / #1960: thought text is signed (thoughtSignature is
            // verified byte-for-byte on replay) — any rewrite desyncs text
            // from signature and bricks the session. Thought parts ride
            // verbatim; cosmetic marker echoes inside a thought pane are
            // accepted, same verdict as the outbound walk (adapter-google).
            if (p.thought === true || p.thoughtSignature !== undefined) continue;
            if (typeof p.text === "string") p.text = stripTextSlot(p.text, counts, { latestUserTurn });
        }
        // whole-content removal only under carrier strictness: every part is
        // a single-key {text} and the joined text matches a panel / nudge.
        const allPlain = parts.every(
            (p) => isPlainRecord(p) && Object.keys(p).length === 1 && typeof p.text === "string",
        );
        if (allPlain) {
            const joined = parts.map((p) => (p as Record<string, unknown>).text as string).join("");
            if (isAcpPanelText(joined) || isNudgeEchoText(joined)) {
                contents.splice(i, 1);
                counts.panels += isAcpPanelText(joined) ? 1 : 0;
                counts.nudges += isNudgeEchoText(joined) && !isAcpPanelText(joined) ? 1 : 0;
            }
        }
    }
}

// Older proxy receipts may already own refs. Keep their slots in the
// projection, but suppress them on the wire by raw-item identity only.
const proxyReceiptItems = new WeakSet<object>();

export function isProxyReceiptItem(raw: unknown): boolean {
    return typeof raw === "object" && raw !== null && proxyReceiptItems.has(raw);
}

// Only the producer's receipt grammar can hide a preceding opaque reason.
// In particular, the shared streaming filter is not evidence of ownership:
// quoted lines and arbitrary emoji-prefixed labels can carry ordinary data.
function isProxyReceiptLine(icon: string, body: string): boolean {
    switch (icon) {
        case "📦": return /^Compressed [mb]\d+(?:[–-][mb]\d+)?(?:, [mb]\d+[–-][mb]\d+)* → (?:b\d+|\d+ block\(s\), ~[\d,]+ tokens saved\.(?:.*\] folded at \d{4}-\d\d-\d\d \d\d:\d\d:\d\d)?)$/.test(body);
        case "📤": return /^Block b\d+ content — \d+ item\(s\)(?:, full)?(?: · read-only from derived session .+)?$/.test(body);
        case "🔍": return /^Found \d+ (?:summary )?block\(s\) for ".*".*:$/.test(body);
        case "🗄": return /^acp_retire: b\d+(?:, b\d+)* (?:already )?retired(?:; |$)/.test(body);
        case "♻": return /^acp_restore: b\d+(?:, b\d+)* (?:restored|already active)(?:; |$)/.test(body);
        case "✂": return /^acp_rewrite: b\d+ summary replaced \(\d+ → \d+ chars\)(?:; |$)/.test(body);
        case "🫧": return /^absorbed m\d+ \(~[\d,.KM]+ tokens → summary ~[\d,.KM]+\)(?:\. The original tool output |$)/.test(body);
        default: return /^(?:Compression|compress|decompress|search_context|acp_retire|acp_restore|acp_rewrite|absorb) FAILED: /.test(body);
    }
}

function stripProxyReceiptLines(text: string, assistant: boolean): { text: string; removed: number } {
    let removed = 0;
    const clean = text.replace(/^([📦📤🔍🗄♻✂🫧❌])\uFE0F? \[ACP\] ([^\r\n]+)\r?\n?/gmu, (line, icon: string, body: string) => {
        if (!assistant && line.startsWith(icon + "\uFE0F")) return line;
        if (!isProxyReceiptLine(icon, body)) return line;
        removed++;
        return "";
    });
    return { text: clean, removed };
}

function hasAnnotations(part: Record<string, unknown>): boolean {
    return part.annotations != null && (!Array.isArray(part.annotations) || part.annotations.length > 0);
}

function rememberProxyReceipt(item: Record<string, unknown>, previous: unknown): void {
    if (hasAnnotations(item)) return;
    let text = item.content;
    if (Array.isArray(text)) {
        if (!text.every(part => isPlainRecord(part) && !hasAnnotations(part) && typeof part.text === "string"
            && (part.type === "text" || part.type === "input_text" || part.type === "output_text"))) return;
        text = text.map(part => part.text).join("\n");
    }
    if (typeof text !== "string" || !text.includes("[ACP]")) return;
    // #9963: some histories retain the receipt's final ledger stamp. Match
    // one canonical line before normal anchor stripping loses its position.
    let candidate = text;
    const pos = text.indexOf(ANCHOR_OPEN);
    if (pos >= 0) {
        if (text[pos - 1] !== "\n") return;
        const stamp = text.slice(pos).trimEnd();
        const tag = scanAnchorTags(stamp)[0];
        if (!tag || stamp !== renderAnchorTag(tag.rid)) return;
        candidate = text.slice(0, pos);
    }
    if (stripProxyReceiptLines(consumeAcpStatusBody(candidate).text, true).text.trim()) return;
    // The codec otherwise normalizes a type-less EasyInputMessage by copy.
    item.type ??= "message";
    proxyReceiptItems.add(item);
    if (!isPlainRecord(previous) || previous.type !== "reasoning" || hasAnnotations(previous)
        || typeof previous.encrypted_content !== "string" || !previous.encrypted_content) return;
    const empty = (parts: unknown) => parts == null || (Array.isArray(parts) && parts.length === 0);
    if (empty(previous.summary) && empty(previous.content)) proxyReceiptItems.add(previous);
}

// Responses `input` walk: message items (plus the type-less omp wire form).
function stripResponsesInput(input: unknown, counts: RawStripCounts): void {
    if (!Array.isArray(input)) return;
    counts.panels += stripAcpPanelResponsesInput(input);
    // #2815 review: same latest-user-turn paste guard as the messages walk.
    let lastUserIdx = -1;
    for (let i = 0; i < input.length; i++) {
        const r = input[i];
        if (isPlainRecord(r) && r.role === "user" && (r.type === "message" || r.type === undefined)) lastUserIdx = i;
    }
    for (let i = input.length - 1; i >= 0; i--) {
        const rec = input[i];
        if (!isPlainRecord(rec)) continue;
        const type = rec.type;
        // #9470: reasoning summary items — the responses wire's reasoning
        // carrier; the #9036 wire anchor rides them. Anchor-only strip
        // (never a cosmetic scrub — KDD #10 symmetry); splice the item out
        // whole when the anchor was all it carried. The reverse index makes
        // the splice safe.
        if (type === "reasoning") {
            if (stripReasoningItemAnchor(rec)) input.splice(i, 1);
            continue;
        }
        if (type !== "message" && type !== undefined) continue;
        const role = typeof rec.role === "string" ? rec.role : "";
        if (role !== "user" && role !== "assistant") continue;
        if (role === "assistant") rememberProxyReceipt(rec, input[i - 1]);
        const slotOpts = { latestUserTurn: i === lastUserIdx, responses: role, annotated: hasAnnotations(rec) };
        if (typeof rec.content === "string") {
            rec.content = stripTextSlot(rec.content, counts, slotOpts);
            if (role === "user" && isNudgeEchoText(rec.content as string)) {
                input.splice(i, 1);
                counts.nudges++;
            }
        } else if (Array.isArray(rec.content)) {
            for (const part of rec.content) {
                if (!isPlainRecord(part)) continue;
                // KDD #10 symmetry with the anthropic/openai walk: signed
                // reasoning rides byte-for-byte, never through the strip walk.
                if (part.type === "thinking" || part.type === "redacted_thinking" || part.type === "reasoning") continue;
                if (typeof part.text === "string") part.text = stripTextSlot(part.text, counts, hasAnnotations(part) ? { ...slotOpts, annotated: true } : slotOpts);
            }
        }
    }
}

// One raw stage for every wire protocol. `parsed` is the decoded request
// body (mutated in place). Carrier stripping runs FIRST and stays in
// chain-checkpoint.ts — it is whole-PART exact per protocol, and running it
// after the text-slot pass would hide its strict semantics behind the
// lenient tag stripper (whitespace zombies instead of message splices,
// #1542's log line starved).
export function stripRawStage(parsed: unknown, wire: WireProtocol): RawStripCounts {
    const counts = emptyCounts();
    if (!isPlainRecord(parsed)) return counts;
    const t0 = performance.now();
    counts.carriers = stripEmbeddedChainCarriers(parsed, wire);
    if (wire === "google") {
        stripGoogleContents(parsed, counts);
    } else if (wire === "responses") {
        stripResponsesInput(parsed.input, counts);
    } else {
        stripMessagesArray(parsed.messages, counts);
    }
    counts.strippedMs = Number((performance.now() - t0).toFixed(1));
    return counts;
}

/** Total raw-stage artifact removals in a pass (every class). Feeds
 *  ReconcileOptions.markerStripped: a pass that stripped bili's own echoes
 *  proves the resent history carried artifacts, so covered ids minted from
 *  artifact-laden bytes churning under clean-byte minting is explained —
 *  fold-reconcile must not misread it as substrate destruction (#2815). */
export function markerArtifactCount(c: RawStripCounts): number {
    return c.panels + c.statusBodies + c.markerLines + c.nudges + c.carriers;
}

// Uniform prepare-side logging for the raw stage. Phrases stay compatible
// with the per-prepare lines this engine replaced (#359 / #1029 / #1542),
// plus the two classes that are new at this layer (#2789 / nudge echoes).
export function logRawStripCounts(
    counts: RawStripCounts,
    log: (level: "info" | "warn", msg: string) => void,
    sessionId: string,
): void {
    if (counts.panels > 0) {
        log("info", `[${sessionId}] stripped ${counts.panels} ACP panel message(s) before projection (UI-only, issue #359)`);
    }
    if (counts.markerLines > 0) {
        log("info", `[${sessionId}] stripped ${counts.markerLines} ACP status marker line(s) from incoming history (ephemeral proxy status, issue #1029)`);
    }
    if (counts.statusBodies > 0) {
        log("info", `[${sessionId}] stripped ${counts.statusBodies} acp_status report bod${counts.statusBodies === 1 ? "y" : "ies"} (${counts.statusBodyLines} line(s)) from incoming history (orphaned report body, issue #2789)`);
    }
    if (counts.nudges > 0) {
        log("info", `[${sessionId}] stripped ${counts.nudges} nudge echo message(s) from incoming history (persisted proxy nudge)`);
    }
    if (counts.carriers > 0) {
        log("info", `[${sessionId}] stripped ${counts.carriers} embedded chain checkpoint(s) from incoming history (leaked egress control data, issue #1542)`);
    }
    // Emitted independently of artifact counts: a pass over a huge CLEAN
    // history strips nothing yet still costs wall time — that is exactly the
    // slice a field report needs to attribute (#6018).
    if (counts.strippedMs >= RAW_STRIP_SLOW_MS) {
        log("info", `[${sessionId}] raw-strip: ${counts.strippedMs}ms — O(history) inbound marker walk over the resent body (issue #6018)`);
    }
}
