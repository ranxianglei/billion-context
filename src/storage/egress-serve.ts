/**
 * Egress serve-from-log — segment 4b of the op-log outbound view (proposal
 * discussions/7398, revised self-contained-bytes design discussions/7439
 * ruling 1, #6785 perf work). Rebuilds the outbound core-message portion
 * from the replayed log — lane-neutral; each lane then applies its own
 * core→wire chain, so the output is byte-identical by construction: the
 * recorded bytes ARE the final core JSON (segment 3's recording guarantees
 * it), no content table anywhere.
 *
 * rebuildCoreFromLog is LANE-NEUTRAL (owner ruling 7439-4): it returns the
 * core BiliMessage[] and each lane feeds its own conversion chain
 * (prepare-openai's serveOpenaiOutbound runs the openai chain;
 * anthropic/responses/google apply theirs). prepare-openai (rollout `egressPlane`, default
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

import { type BiliMessage } from "acp-kernel/wire";
import { EGRESS_TOOLS_MSGID, type EgressViewRow } from "./egress-state.js";

const CORE_ROLES = ["system", "developer", "user", "assistant", "tool"] as const;

// A legacy bytes.id can be empty or a content hash. The ingress stamp may
// replace it in place while the next ledger read still yields the old id.
// Keep the source row number out of message bytes and kernel ledgerSeq.
const rebuiltRids = new WeakMap<BiliMessage, number>();

export function rebuiltRowRid(message: BiliMessage): number | undefined {
    return rebuiltRids.get(message);
}

/** Lane-neutral core rebuild: replayed view rows → core BiliMessage[]
 * (system rows excluded — the system block is built live by every lane,
 * never stored in the log). Returns null when ANY row cannot be rebuilt
 * byte-exactly (the caller must stay on the legacy path for the whole turn
 * — a partial rebuild would splice two code paths into one outbound body). */
export function rebuildCoreFromLog(view: readonly EgressViewRow[]): BiliMessage[] | null {
    const msgs: BiliMessage[] = [];
    for (const r of view) {
        // #9801: the tools head row is a declaration, not a conversation
        // message — skip it like the system row (its bytes are the tools JSON,
        // not a BiliMessage; parsing it as one would null the whole rebuild).
        if (r.type === "system" || r.msgid === EGRESS_TOOLS_MSGID) continue;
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
        const message = m as BiliMessage;
        if (typeof r.rid === "number" && r.rid > 0) rebuiltRids.set(message, r.rid);
        msgs.push(message);
    }
    return msgs;
}

/** #9229 system-row READ: the state view's system row (rid 0) IS the
 *  outbound system prompt — serving reads the materialized state view, so the
 *  view decides the rendered prompt (owner ruling 2026-12-31; #9229 "flow 表是啥
 *  渲染啥" — the booked row is the render source, the twin invariant keeps the
 *  flow and state rows identical). Matched on the #9013 sentinel — the system row IS rid 0 (the
 *  U-gate exemptions key on the same sentinel, and op validation only lets
 *  the system row carry rid 0). The row's bytes ARE the system text
 *  (EgressViewRow.bytes);
 *  rebuildCoreFromLog skips system rows because the CORE rebuild is
 *  message-only, and this is the companion read the wire lanes use for the
 *  system head. Returns the booked text, or undefined when the view carries
 *  no system row (empty system / title-gen / record gate off) — the caller
 *  then renders its legacy assembly. */
export function readFlowSystem(view: readonly EgressViewRow[]): string | undefined {
    const row = view.find((r) => r.rid === 0);
    return row === undefined ? undefined : row.bytes;
}

/** #9801 flow-authority READ (tools twin of readFlowSystem): the flow table's
 *  tools head row IS the client's tool declaration — the table is the
 *  authority. Matched on the EGRESS_TOOLS_MSGID sentinel (rid -1, the negative
 *  head sentinel; the system row owns rid 0). The row's bytes ARE the recorded
 *  declaration JSON. Returns undefined when the view carries no tools row
 *  (the client declared none) — the caller then has nothing to re-emit. */
export function readFlowTools(view: readonly EgressViewRow[]): string | undefined {
    const row = view.find((r) => r.msgid === EGRESS_TOOLS_MSGID);
    return row === undefined ? undefined : row.bytes;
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
    const nonSystem = view.filter((r) => r.type !== "system" && r.msgid !== EGRESS_TOOLS_MSGID);
    if (core.length !== nonSystem.length) return null;
    return core.map((m, i) => {
        const r = nonSystem[i]!;
        return { rid: r.rid, msgid: r.msgid, role: m.role, message: m };
    });
}

