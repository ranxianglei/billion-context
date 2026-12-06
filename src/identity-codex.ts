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

import type { BiliMessage } from "acp-kernel/wire";
import { wirePinGroups, validateWireMsgIds } from "./msgid-pin.js";

/** Lift the per-wire-element ids off a responses `input[]`, aligned to the
 *  kernel projection's wire groups. Returns `undefined` (⇒ whole-turn degrade
 *  to content-derived ids) when the grouping can't express the envelope, any
 *  element lacks a usable id, or the lifted list fails strict validation. */
export function extractResponsesWireIds(
    input: unknown,
    msgs: BiliMessage[],
): string[] | undefined {
    if (!Array.isArray(input)) return undefined;
    const groups = wirePinGroups(msgs);
    if (groups === null) return undefined;
    // wireIndex == input[] index (kernel/src/wire/responses.ts stamps each
    // surviving core with the index it was projected from). The groups' keys
    // are exactly the input elements that own ≥1 core, in projection order.
    const indices = [...groups.groups.keys()].sort((a, b) => a - b);
    const ids: string[] = [];
    for (const w of indices) {
        const item: unknown = input[w];
        const id =
            item !== null && typeof item === "object"
                ? (item as { id?: unknown }).id
                : undefined;
        if (typeof id !== "string" || id.length === 0) return undefined; // all-or-nothing
        ids.push(id);
    }
    if (ids.length !== groups.size) return undefined;
    const validation = validateWireMsgIds(ids, groups);
    return validation.ok ? validation.ids : undefined;
}
