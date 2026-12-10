/**
 * Egress serve-from-log — segment 4b of the op-log outbound view (proposal
 * discussions/7398, revised self-contained-bytes design discussions/7439
 * ruling 1, #6785 perf work). Rebuilds the outbound core-message portion
 * from the replayed log and runs it through the SAME legacy chain the
 * pipeline uses, so the output is byte-identical by construction: the
 * recorded bytes ARE the final core JSON (segment 3's recording guarantees
 * it), no content table anywhere.
 *
 * rebuildCoreFromLog is LANE-NEUTRAL (owner ruling 7439-4): it returns the
 * core BiliMessage[] and each lane feeds its own conversion chain
 * (prepare-openai uses the openai wrapper below; anthropic/responses/google
 * join in the same way). prepare-openai (rollout `egressPlane`, default
 * 0) SERVES these elements as the outbound conversation when the rebuild
 * succeeds, and falls back to the legacy path — with the 4a shadow
 * byte-comparison still running on fallback turns — when it cannot (degrade,
 * never guess).
 *
 * Scope (honest, pinned in tests):
 *   - text, tool, and acp_summary rows rebuild (the entire 10w-row
 *     uncompressed workload, coding sessions included); a row is the FULL
 *     core message JSON, so the toolCallId/toolName sidecars are present
 *     and the same legacy chain reproduces the bytes;
 *   - a row whose bytes do not parse / fail the role whitelist → null
 *     (caller stays on the legacy path — degrade, never guess).
 */

import { isRenderedSummaryMessage } from "acp-kernel";
import { coreToOpenai, type BiliMessage } from "acp-kernel/wire";
import { hardenOpenaiAssistantContent, hardenOpenaiToolCallArguments, systemToUser } from "../util.js";
import type { EgressViewRow } from "./egress-state.js";

interface EgressRebuildResult {
    /** The rebuilt outbound elements for the conversation rows (system
     *  block excluded — sysParts are built live and stay live). */
    elements: ReturnType<typeof coreToOpenai>;
}

const CORE_ROLES = ["system", "developer", "user", "assistant", "tool"] as const;

/** Lane-neutral core rebuild: replayed view rows → core BiliMessage[]
 * (system rows excluded — the system block is built live by every lane,
 * never stored in the log). Returns null when ANY row cannot be rebuilt
 * byte-exactly (the caller must stay on the legacy path for the whole turn
 * — a partial rebuild would splice two code paths into one outbound body). */
export function rebuildCoreFromLog(view: readonly EgressViewRow[]): BiliMessage[] | null {
    const msgs: BiliMessage[] = [];
    for (const r of view) {
        if (r.type === "system") continue;
        if (typeof r.bytes !== "string" || r.bytes.length === 0) return null;
        let m: unknown;
        try {
            m = JSON.parse(r.bytes);
        } catch {
            return null;
        }
        if (typeof m !== "object" || m === null) return null;
        const c = m as { id?: unknown; role?: unknown; [k: string]: unknown };
        if (typeof c.id !== "string" || typeof c.role !== "string" || !(CORE_ROLES as readonly string[]).includes(c.role)) return null;
        msgs.push(m as BiliMessage);
    }
    return msgs;
}

/** One materialized core message for a historian reader (export/handoff):
 *  the rebuilt core JSON plus the source log row's message number (`rid`) and
 *  host/client `msgid`, so the dump keeps each message's canonical identity.
 *  `message` is the same final core JSON the wire lanes serve — egress bytes
 *  are self-contained (no content table), so there is nothing left to hydrate. */
export interface EgressExportMessage {
    rid?: number;
    msgid: string;
    role: string;
    message: unknown;
}

/** Materialize an egress op-log session for the JSONL export (#8453).
 *  An egress-only session has no legacy `messages` table (KDD #25), so the
 *  export's `getMessages` read returns [] and the dump would be header-only.
 *  This reuses `rebuildCoreFromLog` — the SAME rebuild the wire lanes serve —
 *  and zips each core message with its source row. The zip is 1:1 by
 *  construction: `rebuildCoreFromLog` emits exactly one message per non-system
 *  row and returns null on any unparseable row, so a length mismatch means the
 *  invariant broke and we degrade to null (export falls through to empty). */
export function rebuildCoreForExport(view: readonly EgressViewRow[]): EgressExportMessage[] | null {
    const core = rebuildCoreFromLog(view);
    if (core === null || core.length === 0) return null;
    const nonSystem = view.filter((r) => r.type !== "system");
    if (core.length !== nonSystem.length) return null;
    return core.map((m, i) => {
        const r = nonSystem[i]!;
        return { rid: r.rid, msgid: r.msgid, role: m.role, message: m };
    });
}

/** Rebuild the outbound core-message portion from a replayed log view.
 * Returns null when ANY row cannot be rebuilt byte-exactly (see
 * rebuildCoreFromLog). */
export function rebuildOutboundFromLog(view: readonly EgressViewRow[]): EgressRebuildResult | null {
    const msgs = rebuildCoreFromLog(view);
    if (msgs === null) return null;
    // Same chain, same predicates as the prepare-openai legacy rebuild
    // (the !egressServedFromLog branch) — identity is the claim, so the
    // chain must be identical, not equivalent.
    const argsHardened = hardenOpenaiToolCallArguments(coreToOpenai(systemToUser(msgs, (m: BiliMessage) => isRenderedSummaryMessage(m))));
    const elements = hardenOpenaiAssistantContent(argsHardened.messages);
    return { elements };
}
