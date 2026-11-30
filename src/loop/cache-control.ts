import type { AnthropicRequestBody } from "acp-kernel/wire";
import { noCacheControl as knobNoCacheControl } from "../knobs.js";

/**
 * #1637: Anthropic prompt caching is EXPLICIT — content blocks must carry
 * `cache_control` breakpoints or nothing upstream caches. bili used to emit
 * none, so Anthropic-style upstreams never cached anything bili sent, and
 * relays that breakpoint only the system block left the ENTIRE history
 * re-billing at full price on every request (#1631: cached pinned at the
 * system head, 9–13%, for 40+ requests straight).
 *
 * Both the steady request path (prepareAnthropic) and the compress-loop
 * round-2 rebuild (adapter-anthropic) apply THE SAME marks through the
 * kernel's own `coreToAnthropic(messages, cacheControls)` machinery — one
 * applier, identical bytes on both paths (the dual-builder divergence class
 * the cache matrix pins; see #1554).
 *
 * Cadence: CUMULATIVE incremental breakpoints (Anthropic-recommended). A
 * marked message STAYS marked — removing a mid-history marker mutates that
 * element's bytes on the next request and breaks the byte prefix exactly
 * there. Marks die only by folding (covered messages vanish from the view).
 * Once the cap is reached no NEW marks are added until a fold retires
 * covered ones: a rolling drop would mutate an early element and collapse
 * the LCP. Cap = 3 message marks + 1 system breakpoint = Anthropic's 4-block
 * limit.
 *
 * Client-managed caching wins: any pre-existing cache_control (harvested
 * from the client's messages, present on system blocks, or on tools entries —
 * the 4-breakpoint budget counts all three) suppresses our stamps entirely
 * (pass no marks / return the system unchanged).
 * BILI_NO_CACHE_CONTROL / compat.noCacheControl disables everything.
 */

const MESSAGE_MARK_CAP = 3;

type AnthropicCacheMarks = Map<string, { type: "ephemeral" }>;

export function computeAnthropicMessageMarks(
    processed: { id?: string }[],
    ephemeralTailCount: number,
    session: { metadata: Record<string, unknown> },
): AnthropicCacheMarks {
    const marks = new Map<string, { type: "ephemeral" }>();
    if (knobNoCacheControl()) {
        session.metadata["anthropicCacheMarkIds"] = [];
        return marks;
    }
    if (processed.length === 0 || processed.length <= ephemeralTailCount) {
        session.metadata["anthropicCacheMarkIds"] = [];
        return marks;
    }
    const liveIds = new Set(processed.map((m) => m.id).filter((id): id is string => typeof id === "string" && id.length > 0));
    // Retire marks whose messages folded away; keep the survivors' order.
    const kept = ((session.metadata["anthropicCacheMarkIds"] as string[] | undefined) ?? []).filter((id) => liveIds.has(id));
    const lastIndex = processed.length - 1 - ephemeralTailCount;
    const currentId = processed[lastIndex]?.id;
    if (typeof currentId === "string" && currentId.length > 0 && !kept.includes(currentId) && kept.length < MESSAGE_MARK_CAP) {
        kept.push(currentId);
    }
    session.metadata["anthropicCacheMarkIds"] = kept;
    for (const id of kept) marks.set(id, { type: "ephemeral" });
    return marks;
}

/** WC-010: Anthropic's 4-breakpoint budget spans system blocks + tools entries
 *  + message blocks COMBINED; anthropicToCore only harvests messages, so a
 *  tools-only client mark must suppress ours too or the 5th breakpoint 400s. */
export function anthropicToolsCarryCacheControl(tools: unknown): boolean {
    if (!Array.isArray(tools)) return false;
    return tools.some((t) => typeof t === "object" && t !== null && (t as { cache_control?: unknown }).cache_control !== undefined);
}

/** Count the cache_control breakpoints on a tools array (WC-010's combined
 *  budget counts every one, not just whether any exist). */
export function countAnthropicToolsCacheControls(tools: unknown): number {
    if (!Array.isArray(tools)) return 0;
    let n = 0;
    for (const t of tools) {
        if (typeof t === "object" && t !== null && (t as { cache_control?: unknown }).cache_control !== undefined) n++;
    }
    return n;
}

/** Count the cache_control breakpoints on a top-level system field. */
export function countAnthropicSystemCacheControls(system: unknown): number {
    if (!Array.isArray(system)) return 0;
    let n = 0;
    for (const b of system) {
        if (typeof b === "object" && b !== null && (b as { cache_control?: unknown }).cache_control !== undefined) n++;
    }
    return n;
}

/** #7988: count the client cache_control breakpoints on message block types
 *  that anthropicToCore re-emits VERBATIM via rawAnthropicBlock (image /
 *  redacted_thinking / unknown) but does NOT harvest into its cacheControls
 *  map. Such a mark rides the outbound bytes yet is invisible to the
 *  harvested-map client-managed detection, so bili's own 5m stamps can
 *  precede a client 1h mark in tools→system→messages order and 400 the
 *  whole session (sticky: the client resends its mark every turn).
 *  thinking is excluded: its mark is DROPPED on rebuild (never re-emitted),
 *  so it can never conflict with a proxy stamp. */
export function countAnthropicUnharvestedMessageCacheControls(messages: unknown): number {
    if (!Array.isArray(messages)) return 0;
    let n = 0;
    for (const m of messages) {
        if (!m || typeof m !== "object" || (m as { role?: unknown }).role === "system") continue;
        const content = (m as { content?: unknown }).content;
        if (!Array.isArray(content)) continue;
        for (const b of content) {
            if (!b || typeof b !== "object") continue;
            const t = (b as { type?: unknown }).type;
            if (t === "text" || t === "tool_use" || t === "tool_result" || t === "thinking") continue;
            if ((b as { cache_control?: unknown }).cache_control !== undefined) n++;
        }
    }
    return n;
}

const CLIENT_MARK_IDS_KEY = "anthropicClientCacheMarks";

/** Anthropic's long cache tier: an explicit ttl:'1h' (a bare
 *  {type:"ephemeral"} is the 5m tier). */
function isHourTtl(control: unknown): boolean {
    return !!control && typeof control === "object" && (control as { ttl?: unknown }).ttl === "1h";
}

/** #6861: pin CLIENT-managed message breakpoints cumulatively — the same
 *  discipline as computeAnthropicMessageMarks, applied to the client's own
 *  marks. Claude Code stamps a cache_control breakpoint on its last message
 *  (+ last assistant message) and MOVES it as the conversation grows (#2188),
 *  and anthropicToCore harvests those controls into a per-request map that
 *  coreToAnthropic re-emits verbatim. Re-emitting only the current request's
 *  marks rewrites the old message's bytes on the next request (its breakpoint
 *  is gone) — a mid-history rewrite on EVERY request that breaks the byte
 *  prefix exactly there and collapses the cache to the system-only checkpoint
 *  (one #6861 request hit 8.7%). A marked message STAYS marked: once a client
 *  breakpoint is seen on a message, keep re-emitting it there in later
 *  requests, so the outbound history stays append-stable and the checkpoint
 *  at that position keeps matching. Pinned marks die only by folding (their
 *  message leaves the live view). The client's current marks are always emitted
 *  (they are the client's caching intent); pinning only adds the historical
 *  ones back, within Anthropic's 4-breakpoint budget (system + tools + message
 *  marks combined, WC-010). If the merged set would exceed the budget, the
 *  NEWEST pinned-only marks are evicted until it fits, so any seam lands next
 *  to the tail, never on an early element. When wireOrder (the live ids in
 *  outbound wire order) is given, the merged set is also made legal against
 *  Anthropic's ttl ordering (#7988): no 1h breakpoint may FOLLOW a 5m one in
 *  tools→system→messages order, and pinning resurrects the client's old marks
 *  with their old ttl — a client that moved 5m→1h mid-session leaves a pinned
 *  5m on an earlier message ahead of the current 1h, a violation no single
 *  client request ever sent, sticky until the earlier message folds. Every 5m
 *  mark preceding a 1h mark is upgraded to 1h (in the emitted map AND the pin
 *  ledger, so the one-time byte rewrite stays stable after): the checkpoint
 *  survives; dropping it would lose the caching intent. #7992: the 1h the
 *  scan looks for may be UNHARVESTED — a mark on an image / redacted_thinking
 *  / unknown block that rides the rawAnthropicBlock sidecar verbatim and is
 *  absent from the map; verbatimMarks (core id -> the raw block's own
 *  cache_control, set for EVERY raw-block id, value possibly undefined)
 *  supplies those wire positions, and a raw-block id's map entry is never
 *  upgraded (coreToAnthropic re-emits the raw block, so the map entry never
 *  rides the wire — the undefined value also shadows a pinned map entry that
 *  would otherwise read as a phantom 1h). Returns the merged map for
 *  coreToAnthropic (and for the round-2 adapter via
 *  anthropicClientCacheControls, #2499). */
export function pinClientMessageMarks(
    clientControls: Map<string, unknown>,
    liveIds: Set<string>,
    session: { metadata: Record<string, unknown> },
    messageCap: number,
    wireOrder?: string[],
    verbatimMarks?: Map<string, unknown>,
): Map<string, unknown> {
    const merged = new Map<string, unknown>(clientControls);
    if (knobNoCacheControl()) {
        delete session.metadata[CLIENT_MARK_IDS_KEY];
        return merged;
    }
    const raw = session.metadata[CLIENT_MARK_IDS_KEY];
    const pinned: { id: string; control: unknown }[] = [];
    if (Array.isArray(raw)) {
        for (const entry of raw) {
            if (entry && typeof entry === "object" && typeof (entry as { id?: unknown }).id === "string" && (entry as { id: string }).id.length > 0) {
                pinned.push({ id: (entry as { id: string }).id, control: (entry as { control?: unknown }).control });
            }
        }
    }
    // Retire marks whose messages folded away; keep the survivors' order.
    let kept = pinned.filter((p) => liveIds.has(p.id));
    // Pin the client's current marks (first-marked order) for later requests.
    for (const [id, control] of clientControls) {
        if (!liveIds.has(id)) continue;
        if (kept.some((p) => p.id === id)) continue;
        kept.push({ id, control });
    }
    for (const p of kept) {
        if (!merged.has(p.id)) merged.set(p.id, p.control);
    }
    // #7988/#7992: ttl-ordering repair (see the function doc) — find the
    // LAST 1h mark in wire order and upgrade every 5m mark ahead of it.
    // #7992: the scan reads the EFFECTIVE wire mark per position — a
    // rawAnthropicBlock message re-emits its own block (mark included), so
    // the verbatim table shadows the map for those ids.
    if (wireOrder) {
        const effective = (id: string): unknown =>
            verbatimMarks?.has(id) ? verbatimMarks.get(id) : merged.get(id);
        let last1h = -1;
        for (let i = wireOrder.length - 1; i >= 0; i--) {
            if (isHourTtl(effective(wireOrder[i]!))) {
                last1h = i;
                break;
            }
        }
        for (let i = 0; last1h > 0 && i < last1h; i++) {
            const id = wireOrder[i]!;
            // #7992: a raw-block message's map entry never rides the wire —
            // nothing to upgrade there.
            if (verbatimMarks?.has(id)) continue;
            const c = merged.get(id);
            if (c && typeof c === "object" && !isHourTtl(c)) {
                const up = { ...(c as Record<string, unknown>), ttl: "1h" };
                merged.set(id, up);
                const p = kept.find((k) => k.id === id);
                if (p) p.control = up;
            }
        }
    }
    // WC-010 safety valve: the emitted set (pinned + current) must fit
    // Anthropic's 4-breakpoint budget. The client's current marks are never
    // dropped; evict the NEWEST pinned-only marks until it fits, so any
    // seam lands next to the tail, never on an early element.
    while (merged.size > messageCap) {
        let evicted = false;
        for (let i = kept.length - 1; i >= 0; i--) {
            if (!clientControls.has(kept[i]!.id)) {
                merged.delete(kept[i]!.id);
                kept.splice(i, 1);
                evicted = true;
                break;
            }
        }
        if (!evicted) break;
    }
    session.metadata[CLIENT_MARK_IDS_KEY] = kept;
    return merged;
}

export function stampAnthropicSystemCacheControl(systemOut: AnthropicRequestBody["system"], ours = true): AnthropicRequestBody["system"] {
    if (knobNoCacheControl()) return systemOut;
    if (!ours) return systemOut;
    if (typeof systemOut === "string" && systemOut.length > 0) {
        // Deterministic string→block conversion (semantically identical for
        // Anthropic; stable across turns). A string system can carry no
        // client cache_control, so conversion never discards one.
        return [{ type: "text", text: systemOut, cache_control: { type: "ephemeral" } }];
    }
    if (!Array.isArray(systemOut) || systemOut.length === 0) return systemOut;
    for (const block of systemOut) {
        if ((block as { cache_control?: unknown }).cache_control) return systemOut;
    }
    // Stamp by replacement, never in place: the array may share block
    // references with the frozen client head (parsed.system), which must stay
    // unmarked (#1085).
    const last = systemOut.length - 1;
    systemOut[last] = { ...systemOut[last], cache_control: { type: "ephemeral" } };
    return systemOut;
}
