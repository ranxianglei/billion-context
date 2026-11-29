// #4491 pi host wiring (plugin-lane server history): resolve the pi session's
// stable message ids (SessionEntry.id — randomUUID first 8 hex, stable across
// every host operation) for the OUTGOING wire messages of a provider request,
// so the incremental lane can pin the client's own ids onto its server
// canonical (`msgIds`, parallel to the lane body's `messages`).
//
// The wire messages are NOT the session messages: pi converts the branch
// through buildContextEntries → convertToLlm → transformMessages →
// convertMessages (drop empty texts, merge consecutive tool results into one
// user message, sanitize lone surrogates, cross-model thinking rules). This
// walker never re-implements that pipeline — it walks wire messages and branch
// entries in lockstep and accepts an id only when the pair provably denotes
// the same message:
//   - each step compares an order-preserving content fingerprint (text,
//     image bytes, thinking text, redacted payload, tool-call ids) — exact
//     equality modulo pi's OWN cross-model transforms (see partsLowerThrough:
//     thinking flattened to text, redacted thinking dropped, non-vision image
//     downgrade, tool-call id normalization), never similarity, never
//     position alone;
//   - entries that provably produce no wire message (empty text) are skipped;
//   - anything the walker cannot prove (agent-message roles with derived
//     text, compaction/branch summaries, alien block types, any other
//     mismatch) aborts the whole resolution — all-or-nothing: one
//     unresolvable message and the turn ships WITHOUT msgIds, so the lane
//     falls back to content-derived ids, exactly today's behavior.
//
// Why tolerate the cross-model transforms at all: the host id is the stable
// identity of the message — a model switch rewrites the WIRE bytes (thinking
// flattening, image placeholders, tool-id normalization) but the entry id
// stays the same. Treating those rewrites as mismatches dropped the id field
// on the first turn after every switch, forcing content-derived ids back on
// and re-minting identity for messages whose host id never changed — the
// churn family (#4390 D4-1). The transforms accepted here are exactly the
// ones pi-stable-ai's transformMessages performs (verified against its
// dist); alignment is still proven by role, order and the non-tool parts'
// byte equality, so a dropped/inserted message still fails the walk.
//
// Fingerprint mirroring (verified against pi 0.99.1 dist): text blocks drop
// when whitespace-only on BOTH sides; thinking blocks ride verbatim on the
// same model (empty text kept iff a signature exists) and lower onto text
// parts cross-model (never a bail); tool_use/tool_result match by call id
// (unique within a branch path — ids are minted once per call) with
// cross-model renumbering tolerated positionally; lone surrogates are
// stripped with pi's own regex; cache_control decorations are ignored (the
// wire may add them; they never change identity).

// #6525: the core-alignment proof below runs the KERNEL's own wire→core
// projection (the same one the proxy runs before pinning), so a stamp that
// passes it is guaranteed to be the exact array the server will validate.

type FpPart = { t: "text" | "img" | "tooluse" | "toolres" | "think" | "redact" | "reason"; v: string };

/** Mirror of pi's sanitizeSurrogates (utils/sanitize-unicode.js): strips
 *  unpaired surrogates so both sides of a comparison normalize identically. */
function stripLoneSurrogates(text: string): string {
    return text.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "");
}

function textPart(text: unknown): FpPart | undefined {
    if (typeof text !== "string") return undefined;
    if (text.trim().length === 0) return undefined; // dropped by the conversion
    return { t: "text", v: stripLoneSurrogates(text) };
}

/** Fingerprint of a user-like content (string | text/image blocks) — the
 *  shape pi's user messages AND custom messages share on the wire. An empty
 *  result means the conversion provably drops the message. */
function userLikeParts(content: unknown): FpPart[] | undefined {
    if (content === null || content === undefined) return [];
    if (typeof content === "string") {
        const p = textPart(content);
        return p === undefined ? [] : [p];
    }
    if (!Array.isArray(content)) return undefined;
    const parts: FpPart[] = [];
    for (const raw of content) {
        if (raw === null || typeof raw !== "object") return undefined;
        const block = raw as Record<string, unknown>;
        if (block.type === "text") {
            const p = textPart(block.text);
            if (p !== undefined) parts.push(p);
        } else if (block.type === "image") {
            if (typeof block.data !== "string") return undefined;
            parts.push({ t: "img", v: block.data });
        } else {
            return undefined;
        }
    }
    return parts;
}

/** Fingerprint of an assistant AgentMessage content (text / thinking /
 *  toolCall blocks). undefined = shape this walker refuses to reason about. */
function assistantParts(content: unknown): FpPart[] | undefined {
    if (content === null || content === undefined) return [];
    if (!Array.isArray(content)) return undefined;
    const parts: FpPart[] = [];
    for (const raw of content) {
        if (raw === null || typeof raw !== "object") return undefined;
        const block = raw as Record<string, unknown>;
        if (block.type === "text") {
            const p = textPart(block.text);
            if (p !== undefined) parts.push(p);
        } else if (block.type === "thinking") {
            if (block.redacted === true) {
                if (typeof block.thinkingSignature !== "string") return undefined;
                parts.push({ t: "redact", v: block.thinkingSignature });
                continue;
            }
            if (typeof block.thinking !== "string") return undefined;
            const hasSignature = typeof block.thinkingSignature === "string" && block.thinkingSignature.trim().length > 0;
            // The conversion keeps an empty-text thinking block iff a
            // signature exists — mirror that, else the block is dropped.
            if (block.thinking.trim().length > 0 || hasSignature) parts.push({ t: "think", v: stripLoneSurrogates(block.thinking) });
        } else if (block.type === "reasoning") {
            // pi's openai-family storage form ({"type":"reasoning","text":…}).
            if (typeof block.text !== "string") return undefined;
            // The conversion keeps a reasoning block iff it is non-empty —
            // mirror that, else the block is dropped.
            if (block.text.trim().length > 0) parts.push({ t: "think", v: stripLoneSurrogates(block.text) });
        } else if (block.type === "toolCall") {
            if (typeof block.id !== "string" || block.id.length === 0) return undefined;
            parts.push({ t: "tooluse", v: block.id });
        } else {
            return undefined;
        }
    }
    return parts;
}

/** Fingerprint of one OUTGOING wire message (anthropic shape). undefined =
 *  unprovable (alien role/block); [] = cannot happen on the wire (the
 *  conversion drops empty messages) — treated as unprovable by the caller. */
function wireFingerprint(msg: unknown): FpPart[] | undefined {
    if (msg === null || typeof msg !== "object" || Array.isArray(msg)) return undefined;
    const role = (msg as Record<string, unknown>).role;
    const content = (msg as Record<string, unknown>).content;
    if (role !== "user" && role !== "assistant") return undefined;
    if (typeof content === "string") {
        if (role !== "assistant") {
            const p = textPart(content);
            return p === undefined ? [] : [p];
        }
        return undefined; // pi never sends assistant string content
    }
    if (!Array.isArray(content)) return undefined;
    const parts: FpPart[] = [];
    for (const raw of content) {
        if (raw === null || typeof raw !== "object") return undefined;
        const block = raw as Record<string, unknown>;
        if (block.type === "text") {
            const p = textPart(block.text);
            if (p !== undefined) parts.push(p);
        } else if (block.type === "thinking") {
            if (typeof block.thinking !== "string") return undefined;
            parts.push({ t: "think", v: stripLoneSurrogates(block.thinking) });
        } else if (block.type === "redacted_thinking") {
            if (typeof block.data !== "string") return undefined;
            parts.push({ t: "redact", v: block.data });
        } else if (block.type === "tool_use") {
            if (typeof block.id !== "string" || block.id.length === 0) return undefined;
            parts.push({ t: "tooluse", v: block.id });
        } else if (block.type === "tool_result") {
            if (typeof block.tool_use_id !== "string" || block.tool_use_id.length === 0) return undefined;
            parts.push({ t: "toolres", v: block.tool_use_id });
        } else if (block.type === "image") {
            const source = block.source;
            if (source === null || typeof source !== "object" || Array.isArray(source)) return undefined;
            const data = (source as Record<string, unknown>).data;
            if (typeof data !== "string") return undefined;
            parts.push({ t: "img", v: data });
        } else {
            return undefined;
        }
    }
    return parts;
}

/** Fingerprint of one branch entry's context contribution. undefined =
 *  unprovable (unsupported entry/message shape); [] = provably produces no
 *  wire message. */
export function entryFingerprint(entry: Record<string, unknown>): FpPart[] | undefined {
    if (entry.type === "message") {
        const raw = entry.message;
        if (raw === null || typeof raw !== "object") return undefined;
        const msg = raw as Record<string, unknown>;
        if (msg.role === "user" || msg.role === "custom") return userLikeParts(msg.content);
        if (msg.role === "assistant") return assistantParts(msg.content);
        if (msg.role === "toolResult") {
            if (typeof msg.toolCallId !== "string" || msg.toolCallId.length === 0) return undefined;
            return [{ t: "toolres", v: msg.toolCallId }];
        }
        return undefined; // bashExecution / branchSummary / compactionSummary / …
    }
    if (entry.type === "custom_message") return userLikeParts(entry.content);
    return undefined;
}

/** Session entry types that never contribute to the LLM context. */
const CONTEXT_SILENT_ENTRY_TYPES = new Set(["thinking_level_change", "model_change", "label", "session_info", "custom"]);

/** pi's non-vision image downgrade text (transform-messages.js), verbatim —
 *  entry image parts lower onto this placeholder when the target model has
 *  no image input. */
const NON_VISION_USER_IMAGE_PLACEHOLDER = "(image omitted: model does not support images)";

/** Can `eParts` (branch-entry fingerprint) lower onto `wParts` (wire
 *  fingerprint) through pi's own transform set? Two-pointer walk: every wire
 *  part must be consumed by an entry part, exactly, or through one of the
 *  documented cross-model rewrites (thinking → text, redacted dropped,
 *  image → placeholder, consecutive images collapsing onto one placeholder,
 *  tool-call id renumbering). Anything else — different text bytes, different
 *  block order beyond the transforms, leftover parts — is a mismatch. */
function partsLowerThrough(eParts: FpPart[], wParts: FpPart[]): boolean {
    let wi = 0;
    let placeholderOpen = false; // one wire placeholder may absorb N consecutive entry images
    for (const ep of eParts) {
        if (wi < wParts.length) {
            const wp = wParts[wi];
            if (ep.t === wp.t && ep.v === wp.v) {
                wi++;
                placeholderOpen = false;
                continue;
            }
            // cross-model: thinking blocks flatten to plain text blocks
            if (ep.t === "think" && wp.t === "text" && wp.v === ep.v) {
                wi++;
                placeholderOpen = false;
                continue;
            }
            // cross-model: non-vision target downgrades images to a text placeholder
            if (ep.t === "img" && wp.t === "text" && wp.v === NON_VISION_USER_IMAGE_PLACEHOLDER) {
                if (!placeholderOpen) {
                    wi++;
                    placeholderOpen = true;
                }
                continue;
            }
            // cross-model: normalizeToolCallId may renumber call ids; the
            // pinned id is the ENTRY id, so the value drift never reaches
            // the ledger — accept the pairing when shape and position hold.
            if (ep.t === "tooluse" && wp.t === "tooluse") {
                wi++;
                placeholderOpen = false;
                continue;
            }
            if (ep.t === "toolres" && wp.t === "toolres") {
                wi++;
                placeholderOpen = false;
                continue;
            }
        }
        // cross-model: redacted thinking is dropped entirely
        if (ep.t === "redact") continue;
        // extra entry images collapsing onto the LAST placeholder consumed
        if (ep.t === "img" && placeholderOpen) continue;
        return false;
    }
    return wi === wParts.length;
}

/** Shared lockstep iterator over the branch's VISIBLE entries (next
 *  wire-producing entry past every provably silent one; "bail" = unprovable
 *  shape, "exhausted" = no entries left). */
function makeEntryTake(branch: unknown[]): () => { id: string; parts: FpPart[] } | "bail" | "exhausted" {
    const entries = branch as unknown[];
    let ei = 0;
    return (): { id: string; parts: FpPart[] } | "bail" | "exhausted" => {
        while (ei < entries.length) {
            const raw = entries[ei];
            ei += 1;
            if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return "bail";
            const entry = raw as Record<string, unknown>;
            if (typeof entry.type !== "string") return "bail";
            if (entry.type === "message" || entry.type === "custom_message") {
                const parts = entryFingerprint(entry);
                if (parts === undefined) return "bail";
                if (parts.length === 0) continue; // provably invisible on the wire
                if (typeof entry.id !== "string" || entry.id.length === 0) return "bail";
                return { id: entry.id, parts };
            }
            if (CONTEXT_SILENT_ENTRY_TYPES.has(entry.type)) continue;
            // compaction / branch_summary / unknown types: the context shape
            // (compaction-aware prefix replacement) is not derivable here.
            return "bail";
        }
        return "exhausted";
    };
}

/** Walk the outgoing wire messages and the branch entries in lockstep; return
 *  the entry id for every wire message (aligned by index), or undefined when
 *  the alignment cannot be proven end-to-end (all-or-nothing). */
export function laneMsgIdsForWire(wire: unknown, branch: unknown): string[] | undefined {
    if (!Array.isArray(wire) || !Array.isArray(branch)) return undefined;
    const take = makeEntryTake(branch);
    const ids: string[] = [];
    for (const w of wire) {
        const wParts = wireFingerprint(w);
        if (wParts === undefined || wParts.length === 0) return undefined;
        if (wParts.every((p) => p.t === "toolres")) {
            // Merged consecutive tool results: ONE wire message, N entries.
            // Call-id values may drift cross-model (normalizeToolCallId) — the
            // pairing is positional here, which the transform preserves.
            for (const part of wParts) {
                const n = take();
                if (typeof n === "string" || n.parts.length !== 1 || n.parts[0].t !== "toolres") return undefined;
                ids.push(n.id);
            }
            continue;
        }
        const n = take();
        if (typeof n === "string") return undefined;
        if (!partsLowerThrough(n.parts, wParts)) return undefined;
        ids.push(n.id);
    }
    // A visible entry surviving past the wire's end means the request dropped
    // a message this walk cannot explain — refuse rather than guess.
    const leftover = take();
    return leftover === "exhausted" ? ids : undefined;
}

/** #4491 lane contract: `msgIds` pins 1:1 onto the FLATTENED core messages
 *  (the kernel's anthropicToCore maps every block to its own message), and
 *  the lane hard-fails (400) when the id count matches the wire count but the
 *  flattened count differs. A delta message is pinnable only when it flattens
 *  to exactly one core message: a string, or a single-block content array. */
export function lanePinnableContent(content: unknown): boolean {
    return typeof content === "string" || (Array.isArray(content) && content.length === 1);
}

/* ------------------------------------------------------------------ */
/* #5403/#5418 unified watermark channel — OpenAI CHAT-family resolver.  */
/* ------------------------------------------------------------------ */

/** Fingerprint of one OUTGOING openai-chat wire element. undefined =
 *  unprovable (alien role/segment/shape) — the caller bails. */
function oaiWireFingerprint(role: string, content: unknown, toolCalls: unknown, toolCallId: unknown, reasoningContent: unknown): FpPart[] | undefined {
    if (role === "tool") {
        if (typeof toolCallId !== "string" || toolCallId.length === 0) return undefined;
        return [{ t: "toolres", v: toolCallId }];
    }
    if (role !== "user" && role !== "assistant") return undefined;
    const parts: FpPart[] = [];
    // pi's openai-compat serializer puts the assistant's thinking into this
    // field (joined with "\n"), ahead of the text — mirror that ordering.
    // Empty string (the requiresReasoningContentOnAssistantMessages pad) is
    // no content: the conversion drops it.
    if (typeof reasoningContent === "string" && reasoningContent.trim().length > 0) {
        parts.push({ t: "reason", v: stripLoneSurrogates(reasoningContent) });
    }
    if (typeof content === "string") {
        const p = textPart(content);
        if (p !== undefined) parts.push(p);
    } else if (content !== null && content !== undefined) {
        if (!Array.isArray(content)) return undefined;
        for (const raw of content) {
            if (raw === null || typeof raw !== "object") return undefined;
            const seg = raw as Record<string, unknown>;
            if (seg.type === "text") {
                const p = textPart(seg.text);
                if (p !== undefined) parts.push(p);
            } else if (seg.type === "image_url") {
                const u = seg.image_url;
                const url = (u !== null && typeof u === "object" ? (u as Record<string, unknown>).url : u);
                if (typeof url !== "string") return undefined;
                parts.push({ t: "img", v: url });
            } else {
                return undefined;
            }
        }
    }
    if (toolCalls !== undefined) {
        if (!Array.isArray(toolCalls)) return undefined;
        for (const raw of toolCalls) {
            const tc = raw === null || typeof raw !== "object" ? undefined : (raw as Record<string, unknown>);
            if (tc === undefined || typeof tc.id !== "string" || tc.id.length === 0) return undefined;
            parts.push({ t: "tooluse", v: tc.id });
        }
    }
    // An empty result means the conversion provably drops the message — that
    // cannot happen for a message that IS on the wire; refuse instead of
    // silently misaligning the rest of the list.
    return parts.length > 0 ? parts : undefined;
}

/** Can `eParts` (branch-entry fingerprint) lower onto `wParts` (openai-chat
 *  wire fingerprint)? Same documented transform set as partsLowerThrough,
 *  MINUS the cross-model thinking→text tolerance (that shape bails), with
 *  ONE accepted reasoning lowering: thinking entry parts onto a
 *  `reasoning_content` field part — the conversion there is statically
 *  provable (pi joins consecutive thinking blocks with "\n" into the one
 *  field; any byte drift bails). `redact` stays unprovable. */
function oaiPartsAlign(eParts: FpPart[], wParts: FpPart[]): boolean {
    let wi = 0;
    let placeholderOpen = false;
    let i = 0;
    while (i < eParts.length) {
        const ep = eParts[i];
        if (ep.t === "redact") return false;
        if (wi < wParts.length) {
            const wp = wParts[wi];
            if (ep.t === wp.t && ep.v === wp.v) {
                wi++;
                i++;
                placeholderOpen = false;
                continue;
            }
            if (ep.t === "think" && wp.t === "reason") {
                // Consecutive thinking blocks join into the one field —
                // consume the whole run and compare the joined bytes.
                let j = i;
                const vals: string[] = [ep.v];
                while (j + 1 < eParts.length && eParts[j + 1].t === "think") {
                    j++;
                    vals.push(eParts[j].v);
                }
                if (vals.join("\n") !== wp.v) return false;
                wi++;
                i = j + 1;
                placeholderOpen = false;
                continue;
            }
            if (ep.t === "img" && wp.t === "text" && wp.v === NON_VISION_USER_IMAGE_PLACEHOLDER) {
                if (!placeholderOpen) {
                    wi++;
                    placeholderOpen = true;
                }
                i++;
                continue;
            }
            if (ep.t === "tooluse" && wp.t === "tooluse") {
                wi++;
                i++;
                placeholderOpen = false;
                continue;
            }
            if (ep.t === "toolres" && wp.t === "toolres") {
                wi++;
                i++;
                placeholderOpen = false;
                continue;
            }
        }
        if (ep.t === "img" && placeholderOpen) {
            i++;
            continue;
        }
        return false;
    }
    return wi === wParts.length;
}

/** Resolve the pi branch-entry id for EVERY element of an openai-chat
 *  (chat-completions) outgoing request — 1:1 with the ELEMENT COUNT, which
 *  is exactly what the watermark tail-ids contract slices on. Differences
 *  from the anthropic resolver:
 *   - the LEADING run of system|developer elements is assembled from
 *     config/state and has no branch entry; it is covered by POSITION-PINNED
 *     synthetic tokens (`bili-ps-<i>`, stable per slot, charset-safe, never
 *     confused with uuid entry ids) — the chain stays alive instead of dying
 *     on its first system element, and a moved slot still breaks the anchor
 *     honestly (uncredited reseed, same as a real edit);
 *   - ANY non-leading system|developer element, or any reasoning-family
 *     field (`thinking`/`redacted_thinking`/`function_call`) anywhere, bails
 *     the whole list — the conversion rules there are not statically
 *     provable, and an absent list costs one count-mode turn. The ONE
 *     accepted reasoning field is `reasoning_content`: its entry-side source
 *     (thinking blocks) and its wire bytes are both statically provable —
 *     pi joins consecutive thinking blocks with "\n" into the single field,
 *     so a drifted byte bails exactly like any other content drift;
 *   - everything else walks the SHARED entry iterator with the same
 *     order-preserving proof (never similarity, never position alone).
 * All-or-nothing: undefined ⇒ the caller sends nothing (cleared, never stale). */
export function laneMsgIdsForOpenAiWire(wire: unknown, branch: unknown): string[] | undefined {
    if (!Array.isArray(wire) || !Array.isArray(branch)) return undefined;
    const els = wire as Array<Record<string, unknown> | null>;
    let lead = 0;
    while (lead < els.length) {
        const r = els[lead] === null || typeof els[lead] !== "object" ? undefined : (els[lead] as Record<string, unknown>).role;
        if (r !== "system" && r !== "developer") break;
        lead += 1;
    }
    const take = makeEntryTake(branch);
    const ids: string[] = [];
    for (let i = 0; i < lead; i++) ids.push(`bili-ps-${i}`);
    for (let i = lead; i < els.length; i++) {
        const el = els[i];
        if (el === null || typeof el !== "object") return undefined;
        if (
            el.thinking !== undefined ||
            el.redacted_thinking !== undefined ||
            el.function_call !== undefined
        ) return undefined;
        const role = typeof el.role === "string" ? el.role : "";
        if (role === "system" || role === "developer") return undefined; // non-leading: ambiguous placement
        const wParts = oaiWireFingerprint(role, el.content, el.tool_calls, el.tool_call_id, el.reasoning_content);
        if (wParts === undefined) return undefined;
        if (wParts.every((p) => p.t === "toolres")) {
            for (let j = 0; j < wParts.length; j++) {
                const n = take();
                if (typeof n === "string" || n.parts.length !== 1 || n.parts[0].t !== "toolres") return undefined;
                ids.push(n.id);
            }
            continue;
        }
        const n = take();
        if (typeof n === "string") return undefined;
        if (!oaiPartsAlign(n.parts, wParts)) return undefined;
        ids.push(n.id);
    }
    const leftover = take();
    return leftover === "exhausted" ? ids : undefined;
}

/** Fingerprint of a responses-wire USER content (string | input_text/
 *  output_text / input_image parts). undefined = unprovable shape; [] = the
 *  conversion provably drops the message. */
function respUserParts(content: unknown): FpPart[] | undefined {
    if (content === null || content === undefined) return [];
    if (typeof content === "string") {
        const p = textPart(content);
        return p === undefined ? [] : [p];
    }
    if (!Array.isArray(content)) return undefined;
    const parts: FpPart[] = [];
    for (const raw of content) {
        if (raw === null || typeof raw !== "object") return undefined;
        const part = raw as Record<string, unknown>;
        if (part.type === "input_text" || part.type === "output_text") {
            const p = textPart(part.text);
            if (p !== undefined) parts.push(p);
        } else if (part.type === "input_image") {
            if (typeof part.image_url !== "string") return undefined;
            parts.push({ t: "img", v: part.image_url });
        } else {
            return undefined; // unknown part type — refuse
        }
    }
    return parts;
}

/** Fingerprint of one OUTGOING responses-wire input item. undefined =
 *  unprovable (opaque / reasoning / unknown item type — the caller bails).
 *  system|developer message items are handled by the caller (leading run →
 *  hoist slots, mid-history → bail) and return undefined here. */
function respWireFingerprint(item: unknown): FpPart[] | undefined {
    if (item === null || typeof item !== "object" || Array.isArray(item)) return undefined;
    const it = item as Record<string, unknown>;
    switch (it.type) {
        case "message": {
            const msg = it as { role?: string; content?: unknown };
            if (msg.role === "user") return respUserParts(msg.content);
            if (msg.role === "assistant") {
                // Text only — tool calls ride as SEPARATE function_call items,
                // so an assistant message item that would split (text + a call)
                // never appears here; anything but plain text is unprovable.
                if (typeof msg.content === "string") {
                    const p = textPart(msg.content);
                    return p === undefined ? undefined : [p];
                }
                if (!Array.isArray(msg.content)) return undefined;
                const parts: FpPart[] = [];
                for (const raw of msg.content) {
                    if (raw === null || typeof raw !== "object") return undefined;
                    const part = raw as Record<string, unknown>;
                    if (part.type === "input_text" || part.type === "output_text") {
                        const p = textPart(part.text);
                        if (p !== undefined) parts.push(p);
                    } else {
                        return undefined;
                    }
                }
                return parts.length > 0 ? parts : undefined;
            }
            return undefined; // system / developer — caller's job
        }
        case "function_call":
            if (typeof it.call_id !== "string" || it.call_id.length === 0) return undefined;
            return [{ t: "tooluse", v: it.call_id }];
        case "function_call_output":
            if (typeof it.call_id !== "string" || it.call_id.length === 0) return undefined;
            return [{ t: "toolres", v: it.call_id }];
        default:
            return undefined; // reasoning / additional_tools / item_reference / … — bail
    }
}

/** Resolve the branch-entry id for EVERY item of a responses-wire outgoing
 *  request — 1:1 with the INPUT-ITEM COUNT — or undefined when the alignment
 *  cannot be proven end-to-end (all-or-nothing). The LEADING run of
 *  system|developer message items takes position-pinned bili-ps-N slots (==
 *  the kernel's hoisted head, responsesToCore sysDevHead). ANY non-leading
 *  system|developer item, reasoning item, or opaque item bails: those
 *  placements are not statically provable here, and an absent list costs one
 *  count-mode turn. Every other item walks the SHARED entry iterator with
 *  the same order-preserving proof (never similarity, never position alone).
 *  All-or-nothing: undefined ⇒ the caller sends nothing. */
export function laneMsgIdsForResponsesWire(input: unknown, branch: unknown): string[] | undefined {
    if (!Array.isArray(input) || !Array.isArray(branch)) return undefined;
    const items = input as Array<Record<string, unknown> | null>;
    const isSysDev = (it: unknown): boolean => {
        if (it === null || typeof it !== "object") return false;
        const o = it as Record<string, unknown>;
        return o.type === "message" && (o.role === "system" || o.role === "developer");
    };
    let lead = 0;
    while (lead < items.length && isSysDev(items[lead])) lead += 1;
    const take = makeEntryTake(branch);
    const ids: string[] = [];
    for (let i = 0; i < lead; i++) ids.push(`bili-ps-${i}`);
    for (let i = lead; i < items.length; i++) {
        if (isSysDev(items[i])) return undefined; // mid-history system/dev — ambiguous placement
        const wParts = respWireFingerprint(items[i]);
        if (wParts === undefined || wParts.length === 0) return undefined;
        const n = take();
        if (typeof n === "string") return undefined;
        if (!partsLowerThrough(n.parts, wParts)) return undefined;
        ids.push(n.id);
    }
    const leftover = take();
    return leftover === "exhausted" ? ids : undefined;
}

// #6525 (send): full-resend msgid envelope alignment shared by every
// client's stamp (dsh #6532 reuses this; pi/omp call it directly). Input =
// the WALKER's wire-aligned output (openai/responses wires keep their
// leading bili-ps-N hoist slots) + the wire elements. Returns the
// PER-WIRE-ELEMENT id array (leading hoist slots dropped) — or undefined
// when the pairing is not provable and the caller must send NO envelope
// (byte-identical to before, never a misaligned array).
//
// #7439 follow-up (cross-lane switching): the array is ELEMENT-aligned, not
// core-aligned. The kernel splits one wire element into N cores (agentic
// text+tool_calls, multi-part user) — the old per-element core-count proof
// bailed those turns to content-derived ids. The server now dual-modes:
// all-1:1 (element count == core count) pins per-core exactly as before;
// a split envelope (element count == wire-element groups) pins the group
// head to the host id with deterministic derived sibling ids. The host
// therefore stamps whenever the WALKER's element⇄host-message pairing holds
// — no kernel re-conversion needed here (also one fewer converter run per
// stamp). Duplicates are refused locally (validateMsgIds/validateWireMsgIds
// would reject them server-side anyway).
export function coreAlignEnvelopeIds(
    wireAligned: string[],
    wire: unknown,
): string[] | undefined {
    if (!Array.isArray(wire)) return undefined;
    // The walk's contract is 1:1 with the element count — a mismatched pair
    // here would silently misalign the envelope, so refuse it outright.
    if (wireAligned.length !== wire.length) return undefined;
    // OpenAI/Responses wire only: the leading system/developer run becomes synthetic
    // bili-ps-N slots (== the kernel's hoisted prefix) — drop them; the
    // envelope must be CORE-aligned (the server validates against the
    // post-hoist core count). Anthropic has no hoist (system is a separate
    // field), so lead stays 0 there. A bili-ps- slot anywhere PAST the lead
    // run means a mid-body system the walker could not place → bail.
    let lead = 0;
    while (lead < wireAligned.length && (wireAligned[lead] as string).startsWith("bili-ps-")) lead += 1;
    for (let i = lead; i < wireAligned.length; i++) {
        if ((wireAligned[i] as string).startsWith("bili-ps-")) return undefined;
    }
    const elementAligned = wireAligned.slice(lead);
    if (elementAligned.length === 0) return undefined;
    if (new Set(elementAligned).size !== elementAligned.length) return undefined;
    return elementAligned;
}
