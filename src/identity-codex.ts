// Mode 2 — responses-lane WIRE-NATIVE identity (#8276, proposal
// docs/proposals/msgid-protocol-convergence.zh-CN.md §6.2).
//
// codex (and any native responses client) is a compiled binary with NO
// in-process JS seam, so it can never push an envelope / `biliMsgIds` the way
// the JS hosts (pi/omp/opencode/dsh) do. But the responses wire it sends
// already carries a stable id on EVERY element: codex mints `msg_<uuidv7>` /
// `fco_<uuidv7>` for its own items and replays the provider-issued `rs_*` /
// `fc_*` ids verbatim, and probe-verified those ids are byte-stable across
// turns AND process resumes (store:false, present on the very first request).
//
// So the server can lift them straight off the wire — ZERO client change —
// instead of falling back to content-derived `h_` ids (content change ⇒
// identity change ⇒ every prefix cache invalidated). This is the same
// stage0→pin→ledger consumption chain the envelope feeds (the lifted ids ride
// `incomingMsgIds` into runStage0 exactly like a client-pushed list).
//
// Not a harvest source: identity-claude.ts & co. READ the client's local
// transcript files; this reads the WIRE BODY the request already carries, so
// it lives here (called from prepare-responses), not in the identity-sources
// roster. Owner ruling 2026-12-05 (#8279): codex is wire-native-primary,
// harvest-reading-rollout-JSONL is explicitly NOT done for codex.
//
// Alignment is WIRE-granular and hoist-safe: the kernel projection stamps each
// surviving core with `wireIndex` = its `input[]` index and hoists the leading
// system/developer run (those elements own no core). So the declared list is
// built from exactly the input elements that own a wire group, in wireIndex
// order — which is what validateWireMsgIds / applyWireMsgIdPin expect.
//
// ALL-OR-NOTHING (#242/#1474 discipline): any group element missing a usable
// id → undefined → the WHOLE turn degrades to content-derived h_. Never a
// partial pin; bili never rewrites an upstream id.

import { createHash } from "node:crypto";
import type { BiliMessage } from "acp-kernel/wire";
import { wirePinGroups, validateWireMsgIds } from "./msgid-pin.js";

// Preserves proxy-minted item ids stripped before upstream forwarding so
// responses wire-native identity can still lift a stable host id per item.
export const strippedBiliMessageIds = new WeakMap<object, string>();

const ZERO_CORE_OPAQUE_TYPES = new Set([
    "compaction",
    "compaction_summary",
    "additional_tools",
    "mcp_list_tools",
    "configuration_update",
    "item_reference",
    "reasoning",
]);

function assistant_content_digest(content: unknown): string {
    let material = "";
    if (typeof content === "string") {
        material = content;
    } else if (Array.isArray(content)) {
        const text_parts: string[] = [];
        let all_text = true;
        for (const part of content) {
            if (part !== null && typeof part === "object" && typeof (part as { text?: unknown }).text === "string") {
                text_parts.push((part as { text: string }).text);
            } else {
                all_text = false;
                break;
            }
        }
        material = all_text ? text_parts.join("\n") : JSON.stringify(content);
    } else {
        material = JSON.stringify(content ?? "");
    }
    return createHash("sha256").update(material).digest("hex").slice(0, 16);
}

function isZeroCoreGapItem(item: unknown): boolean {
    if (item === null || typeof item !== "object") return false;
    const rec = item as Record<string, unknown>;
    const type = rec.type;
    if (typeof type === "string" && ZERO_CORE_OPAQUE_TYPES.has(type)) return true;
    if (type !== "message" && type !== undefined) return false;
    const role = rec.role;
    if (role === "system" || role === "developer") return true;
    if (role !== "assistant" && role !== "user") return false;
    const content = rec.content;
    if (typeof content === "string") return content.trim().length === 0;
    if (!Array.isArray(content)) return content === undefined || content === null;
    for (const part of content) {
        if (part === null || typeof part !== "object") return false;
        const p = part as Record<string, unknown>;
        if (p.type === "input_image") return false;
        if (typeof p.text === "string" && p.text.trim().length > 0) return false;
    }
    return true;
}

export function extractResponsesWireIds(
    input: unknown,
    msgs: BiliMessage[],
): string[] | undefined {
    if (!Array.isArray(input)) return undefined;
    const groups = wirePinGroups(msgs, { allowSparse: true });
    if (groups === null) return undefined;
    const indices = groups.order;
    const max = indices[indices.length - 1]!;
    if (max >= input.length) return undefined;
    for (let g = groups.min + 1; g < max; g++) {
        if (groups.groups.has(g)) continue;
        if (!isZeroCoreGapItem(input[g])) return undefined;
    }
    const ids: (string | undefined)[] = [];
    const fallback_slots: { slot: number; content: unknown }[] = [];
    let has_explicit_id = false;
    for (const w of indices) {
        const item: unknown = input[w];
        let id: unknown;
        if (item !== null && typeof item === "object") {
            const rec = item as Record<string, unknown>;
            const raw_id = rec.id;
            if (typeof raw_id === "string" && raw_id.length > 0) {
                id = raw_id;
                has_explicit_id = true;
            } else {
                const preserved = strippedBiliMessageIds.get(item);
                if (typeof preserved === "string" && preserved.length > 0) {
                    id = preserved;
                    has_explicit_id = true;
                } else if (
                    (raw_id === undefined || raw_id === null)
                    && rec.type === "message"
                    && rec.role === "assistant"
                ) {
                    // Codex strips non-`msg_` ids (such as bili's round-2 `msg-proxy-*`)
                    // before sending input[]; synthesize a deterministic host id so one
                    // stripped assistant message does not degrade the entire turn to h_.
                    fallback_slots.push({ slot: ids.length, content: rec.content });
                    ids.push(undefined);
                    continue;
                }
            }
        }
        if (typeof id !== "string" || id.length === 0) return undefined;
        ids.push(id);
    }
    if (!has_explicit_id) return undefined;
    if (fallback_slots.length > 0) {
        const seen_fallback = new Map<string, number>();
        for (const entry of fallback_slots) {
            const base_id = `msg_bili_anon_${assistant_content_digest(entry.content)}`;
            const count = (seen_fallback.get(base_id) ?? 0) + 1;
            seen_fallback.set(base_id, count);
            ids[entry.slot] = count === 1 ? base_id : `${base_id}_${count}`;
        }
    }
    if (ids.length !== groups.size) return undefined;
    const validation = validateWireMsgIds(ids, groups);
    return validation.ok ? validation.ids : undefined;
}
