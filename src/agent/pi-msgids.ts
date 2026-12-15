// #4491 pi host wiring (plugin-lane server history): resolve the pi session's
// stable message ids (SessionEntry.id — randomUUID first 8 hex, stable across
// every host operation) for the OUTGOING wire messages of a provider request,
// so the incremental lane can pin the client's own ids onto its server
// canonical (`msgIds` / the #6525 envelope's per-entry ids).
//
// #8098 REWRITE — the walkers are now POSITIONAL, not content-proof.
//
// The old design compared an order-preserving content fingerprint per pair
// (text bytes, image placeholders, thinking flattening, tool-call id
// renumbering) and bailed all-or-nothing on anything it could not PROVE
// equal. Every bail shipped the turn without ids → content-derived (h_) ids
// on the server → and for an egress-on session that is exactly the identity
// swap the ledger cannot undo: the whole history is re-recorded under new
// hashes, the KV prefix breaks, and the session degrades until the next
// turn re-pins. The bails the old design could not survive were precisely
// the incidents: a truncated stream (the client never received the last
// model response, so its journal tail stops matching), a client-side
// rewrite of a message's bytes, model-switch wire transforms the fingerprint
// list had not enumerated.
//
// Owner ruling (#8098): the client must NOT compare content at all — it
// sends its msgids directly, aligned by POSITION against the wire the
// converter provably produces (each branch entry → 1 element on the openai
// chat wire; merged tool_result elements → K; responses function_call items
// → the same entry as their message item). The server-side ledger gates
// (the #8098 freeze + h_/U/D invariants in src/storage/egress-record.ts)
// now make a residual misalignment LOUD (400 reanchor / 500) instead of
// silent — a wrong stamp can no longer overwrite a live row.
//
// What still bails (returns undefined → the lane ships without ids for that
// turn only, and the next turn converges): a non-array input, a slot the
// walk cannot fill at all (a journal entry that produced no id — e.g. a
// foreign host that left `id` empty), a wire element with no journal
// source (a mid-body system/developer message no journal entry produced,
// a local-shell item), or a pool exhausted before the walk ended. Each is
// structural, not content-based — no byte comparison anywhere.

import { createHash } from "node:crypto";

/** #IR-CB: deterministic, stable wire id for a server-side opaque item
 *  (web_search_call / computer_call / file_search_call / image_generation_call
 *  / code_interpreter_call / mcp_call and their *_output forms). These items
 *  have NO journal source, so the walker used to bail the WHOLE turn — which
 *  degraded every host id to content-derived h_ (the #8452 egress gate then
 *  rejects), and the next turn's anchor failed (IR-CB stub crash). The
 *  envelope must stay 1:1 with the wire (zipWireEntries), so instead of
 *  bailing we stamp a client-derived id; the server pins it positionally
 *  exactly as it would its own canonicalOpaqueSeed-derived coreId
 *  (kernel/src/wire/responses.ts). Seed = item minus the volatile `id`
 *  (provider-minted, changes on every replay) and `status` (lifecycle) — the
 *  same fields the server strips — so the id is byte-stable across resends.
 *  The `bilisrv-` prefix keeps it out of the h_ (content-hash), `bili-ps-`
 *  (hoisted system), `acp_summary_` (fold carrier) and SIBMARK `x` namespaces,
 *  and it carries no whitespace/control/# so validateIdEntries accepts it. */
function serverItemWireId(item: Record<string, unknown>): string {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(item)) {
        if (k === "id" || k === "status") continue;
        out[k] = item[k];
    }
    return "bilisrv-" + createHash("sha256").update(JSON.stringify(out), "utf8").digest("hex").slice(0, 24);
}

type CandidateCls = "user" | "asst" | "toolres";

/** One stampable journal entry. `id` null = the entry produced a wire
 *  element but carries no usable host id → its slot stamps null → bail
 *  (alignment is preserved so the failure is caught HERE, not by a silent
 *  re-alignment of every later element). `calls` is a structural fact
 *  about an assistant entry (toolCall block count) — used ONLY to place the
 *  responses wire's function_call items onto the entry they came from,
 *  never compared against bytes. */
/** Journal-entry provenance for candidates whose wire role is not fixed by
 *  class alone (#8584): a `custom_message` entry renders as a `user`
 *  element on pi's openai wire but as a mid-body `developer` element on
 *  omp's, and a real `developer`/`system` message entry renders as a
 *  sysdev element of its own role. The openai classifier uses provenance
 *  so a sysdev element can only claim a candidate that could have
 *  produced it — never a plain user entry, and a `system` element never
 *  a `custom_message` (no converter renders one as system). */
type CandidateFrom = "custom_message" | "developer_message" | "system_message";

interface Candidate {
    id: string | null;
    cls: CandidateCls;
    calls?: number;
    from?: CandidateFrom;
    /** #8452-restart orphaned-toolCall mirror (flushSyntheticToolResults).
     *  Derived, not a journal entry: the openai chat wire carries inline
     *  tool_calls with no separate tool element, so these go unconsumed
     *  there and must NOT trigger the walk's leftover bail. The pi/responses/
     *  anthropic wires DO carry the synthesized tool element, so the candidate
     *  is consumed positionally exactly as before. */
    synthetic?: boolean;
}

function isObj(v: unknown): v is Record<string, unknown> {
    return v !== null && typeof v === "object" && !Array.isArray(v);
}

function entryId(e: Record<string, unknown>): string | null {
    return typeof e.id === "string" && e.id.length > 0 ? e.id : null;
}

/** #8098: project the branch into the ordered candidate list, mirroring
 *  pi's buildContextEntries (compaction-aware):
 *    - no compaction: every entry, in path order;
 *    - a compaction at index k: [compaction, entries from its
 *      firstKeptEntryId up to k, entries after k] — the summarized prefix
 *      is replaced by the summary (the wire the client sends is exactly
 *      this projection, so the candidates must be too).
 *  Classification (verified against pi-stable dist + pi-stable-ai
 *  openai-completions.js / openai-responses-shared.js /
 *  anthropic-messages.js):
 *    - message: user|custom → "user"; assistant → "asst"; toolResult →
 *      "toolres" (needs a toolCallId); other roles → no wire element;
 *    - custom_message → "user"; branch_summary (with a summary) → "user";
 *    - compaction → "user" (the summary carrier);
 *    - EVERY other entry type (bashExecution, thinking_level_change,
 *      model_change, label, session_info, unknown…) produces no wire
 *      message → skipped silently. The old walker bailed on these — the
 *      incident that motivated #8098.
 *  Empty-content mirrors of the converter's drop rules (openai-completions
 *  skips a user element with no parts and an assistant element with neither
 *  content nor tool calls): such entries push no candidate. */
function branchCandidates(
    branch: unknown,
    degenerate: "skip" | "keepSigned" | "keepAll" = "skip",
    opts?: { sysdevMessageCandidates?: boolean },
): Candidate[] | undefined {
    if (!Array.isArray(branch)) return undefined;
    let compIdx = -1;
    for (let i = branch.length - 1; i >= 0; i--) {
        if (isObj(branch[i]) && branch[i].type === "compaction") { compIdx = i; break; }
    }
    let proj: unknown[];
    if (compIdx < 0) {
        proj = branch;
    } else {
        const comp = branch[compIdx] as Record<string, unknown>;
        const firstKept = typeof comp.firstKeptEntryId === "string" ? comp.firstKeptEntryId : null;
        let keptIdx = compIdx;
        if (firstKept !== null) {
            const k = branch.findIndex(
                (e, i) => i < compIdx && isObj(e) && e.id === firstKept,
            );
            if (k >= 0) keptIdx = k;
        }
        proj = [branch[compIdx], ...branch.slice(keptIdx, compIdx), ...branch.slice(compIdx + 1)];
    }
    const out: Candidate[] = [];
    // #8452-restart (pi mid-turn kill): mirror pi's transformMessages second
    // pass "insert synthetic empty tool results for orphaned tool calls"
    // (pi-ai dist/api/transform-messages.js:125-184). A turn killed while a
    // tool call is in flight leaves the journal with an assistant toolCall and
    // NO toolResult; the converter synthesizes a "No result provided"
    // toolResult so the wire carries it, but a candidate pool built from the
    // journal alone has no such entry → the walk bails the WHOLE turn to
    // no-ids → h_ re-base → a hard 400 under #8452 (the session is bricked,
    // the restart lane's P0/P1/P2). The pool must carry the synthesized result
    // too, stamped with a stable derived id — positional alignment, no content
    // comparison (the #8098 contract is preserved).
    let pendingToolCalls: { id: unknown; ordinal: number }[] = [];
    let pendingOwner: string | null = null;
    let fulfilledToolCallIds = new Set<string>();
    const flushSyntheticToolResults = (): void => {
        for (const tc of pendingToolCalls) {
            if (typeof tc.id !== "string" || tc.id.length === 0 || fulfilledToolCallIds.has(tc.id)) continue;
            // Derived msgid = owning entry id + "-sr" + the call's ordinal.
            // Entry ids are hex (never the "x" SIBMARK / "acp_summary_"
            // reserved prefixes, no whitespace) and the suffix is short, so the
            // id passes validateIdEntries. Deterministic across resumes; unique
            // per (assistant entry, call ordinal).
            if (pendingOwner === null) continue; // no owner id → cannot stamp → let the walk bail
            out.push({ id: `${pendingOwner}-sr${tc.ordinal}`, cls: "toolres", synthetic: true });
        }
        pendingToolCalls = [];
        pendingOwner = null;
        fulfilledToolCallIds = new Set();
    };
    for (const e of proj) {
        if (!isObj(e)) continue; // no wire element
        const id = entryId(e);
        const type = e.type;
        if (type === "message") {
            const msg = e.message;
            if (!isObj(msg)) continue;
            if (msg.role === "user" || msg.role === "custom") {
                flushSyntheticToolResults(); // pi flushes orphaned calls at every user boundary
                const c = msg.content;
                if (c == null) continue; // converter drops empty user messages
                if (typeof c === "string" && c.length === 0) continue;
                if (Array.isArray(c) && c.length === 0) continue;
                out.push({ id, cls: "user" });
            } else if (msg.role === "assistant") {
                flushSyntheticToolResults(); // pi :152 — flush the previous assistant's orphans first
                // pi :159-160 — errored/aborted assistants are incomplete turns
                // the converter skips entirely: no wire element → no candidate.
                if (msg.stopReason === "error" || msg.stopReason === "aborted") continue;
                const c = msg.content;
                if (c == null) continue; // no content, no tool calls → dropped
                if (typeof c === "string" && c.length === 0) continue;
                let calls = 0;
                if (Array.isArray(c)) {
                    // #8098 (T1 field finding F-DEGEN): mirror each lane's
                    // converter element-emission rule for assistant entries
                    // with NO text and NO tool calls (a thinking block is
                    // not "content" in any of the three converters):
                    //   openai-completions.js: skipped UNCONDITIONALLY
                    //     ("skip assistant messages that have no content
                    //      and no tool calls" — content !== null is the
                    //     test; a signature fills reasoning_content, not
                    //     content) → "skip"
                    //   anthropic-messages.js: a thinking block with
                    //     non-empty thinking AND/OR a signature becomes a
                    //     thinking/redacted/text block → wire element exists
                    //     → "keepAll"
                    //   openai-responses-shared.js: a thinkingSignature
                    //     yields a reasoning item (the ONLY block type that
                    //     can rescue an otherwise-empty entry) →
                    //     "keepSigned"
                    // A candidate for an entry the converter DROPS would sit
                    // in the pool unclaimed and the walk's leftover check
                    // would bail the WHOLE turn to no-ids → the kernel mints
                    // h_ for the entire history (the exact #8098-2 re-base,
                    // silent on the legacy lane).
                    const has = c.some(
                        (b) =>
                            isObj(b) &&
                            (b.type === "toolCall" ||
                                (b.type === "text" && typeof b.text === "string" && b.text.length > 0)),
                    );
                    if (!has) {
                        const hasSigBlock = c.some(
                            (b) =>
                                isObj(b) &&
                                b.type === "thinking" &&
                                typeof b.thinkingSignature === "string" &&
                                b.thinkingSignature.length > 0,
                        );
                        const hasNonEmptyThinking = c.some(
                            (b) =>
                                isObj(b) &&
                                b.type === "thinking" &&
                                typeof b.thinking === "string" &&
                                b.thinking.trim().length > 0,
                        );
                        // anthropic: a block survives when (non-empty
                        // thinking) OR (signature); responses: a reasoning
                        // item is pushed iff a signature exists (JSON.parse
                        // of the signature, thinking text irrelevant);
                        // openai: nothing survives (the "skip" default).
                        const keep =
                            degenerate === "keepAll" ? hasSigBlock || hasNonEmptyThinking
                            : degenerate === "keepSigned" ? hasSigBlock
                            : false;
                        if (!keep) continue; // no wire element → no candidate
                        out.push({ id, cls: "asst", calls: 0 });
                        continue;
                    }
                    let callOrdinal = 0;
                    for (const b of c) {
                        if (!isObj(b)) continue;
                        if (b.type === "toolCall") {
                            calls += 1;
                            pendingToolCalls.push({ id: b.id, ordinal: callOrdinal });
                            callOrdinal += 1;
                        }
                    }
                    pendingOwner = id;
                }
                out.push({ id, cls: "asst", calls });
            } else if (msg.role === "toolResult") {
                // The converter always emits a tool element (empty output
                // rides as "(no tool output)"), so the candidate exists even
                // without a toolCallId — with a null id when the call id is
                // missing, which stamps null and bails.
                const tc = typeof msg.toolCallId === "string" && msg.toolCallId.length > 0
                    ? msg.toolCallId
                    : null;
                if (tc !== null) fulfilledToolCallIds.add(tc); // pi :171 — the call is answered
                if (tc === null) out.push({ id: null, cls: "toolres" });
                else out.push({ id, cls: "toolres" });
            } else if (opts?.sysdevMessageCandidates && (msg.role === "developer" || msg.role === "system")) {
                // #8584: a real sysdev message entry DOES produce a wire
                // element on the openai lane (mid-body, or in the leading
                // run the ps slots cover). Mint a provenance-tagged
                // candidate so that element stamps this entry's id instead
                // of bailing — or worse, claiming a neighbouring
                // custom_message candidate. Openai-lane only: the
                // anthropic/responses converters give such entries no
                // element of their own, so a candidate there would sit
                // unclaimed and bail the turn. Empty content mirrors the
                // converter's drop rule, as for user entries.
                const c = msg.content;
                if (c == null) continue;
                if (typeof c === "string" && c.length === 0) continue;
                if (Array.isArray(c) && c.length === 0) continue;
                flushSyntheticToolResults();
                out.push({
                    id,
                    cls: "user",
                    from: msg.role === "developer" ? "developer_message" : "system_message",
                });
            }
            // any other role: no wire element
        } else if (type === "custom_message") {
            flushSyntheticToolResults();
            // #8584: excludeFromContext entries are dropped by the
            // converter — no wire element, so no candidate (an unclaimable
            // candidate would bail the whole turn). Otherwise the entry
            // renders as user (pi) or mid-body developer (omp); the
            // provenance tag lets the openai classifier tell it apart
            // from a plain user entry.
            if (e.excludeFromContext !== true) out.push({ id, cls: "user", from: "custom_message" });
        } else if (type === "branch_summary") {
            if (typeof e.summary === "string" && e.summary.length > 0) { flushSyntheticToolResults(); out.push({ id, cls: "user" }); }
        } else if (type === "compaction") {
            flushSyntheticToolResults();
            out.push({ id, cls: "user" });
        }
        // all other entry types: no wire message — skip silently
    }
    flushSyntheticToolResults(); // pi :184 — the branch ends with orphaned calls
    return out;
}

/** One wire element's claim on the candidate pool. `from` restricts which
 *  candidate provenance a slot may claim ("plain" = no provenance tag);
 *  absent means any provenance (the anthropic/responses classifiers,
 *  whose elements are not provenance-ambiguous). A `ps` slot with `from`
 *  additionally CONSUMES a matching pool-head candidate: a leading
 *  sysdev element that a journal sysdev/custom_message entry produced
 *  still stamps the synthetic ps id, but the entry must not stay in the
 *  pool to misalign everything after it. */
type SlotSpec =
    | { kind: "ps"; from?: readonly (CandidateFrom | "plain")[] } // leading system/developer → synthetic bili-ps-N slot
    | { kind: "skip" } // no journal source → null slot → bail
    | { kind: "fc" } // responses function_call item: the CALLS of the owning assistant entry
    | { kind: "srv" } // server-side opaque item (web_search_call, …) → derived stable id, no journal source
    | { kind: "inj" } // injected <system-reminder> user item: consume a user candidate when one sits at the walk head (durable carrier), else a derived stable id (wire-only injection — the dsh runtime-context case); never bails
    | { kind: "norm"; cls: CandidateCls; k: number; from?: readonly (CandidateFrom | "plain")[] }; // consume k candidates, stamp k slots

function provenanceOk(c: Candidate, from: readonly (CandidateFrom | "plain")[] | undefined): boolean {
    return from === undefined || from.includes(c.from ?? "plain");
}

/** #8098 core walk: one pass over the wire elements, consuming the
 *  positional candidate pool. Returns the per-element id array (K-part
 *  elements produce K slots — the flattened-core contract the #4491 pin
 *  lane's tail-slice depends on), or undefined when ANY slot cannot be
 *  filled. All-or-nothing, as before — but "cannot be filled" is now a
 *  STRUCTURAL fact (no candidate, no id, no journal source), never a
 *  content mismatch.
 *
 *  function_call items (responses wire only): an assistant entry with K
 *  toolCall blocks projects to its text item(s) plus K call items — the
 *  calls ride on the entry that owns them. The walk keeps a budget:
 *  stamping an asst candidate with `calls` N opens a budget of N; an fc
 *  item inside the budget re-stamps the owner's id, and the first fc item
 *  of a call-only entry (no text item preceded it) consumes the asst
 *  candidate itself. */
function walkSlots(
    wire: Record<string, unknown>[],
    cands: Candidate[],
    classify: (el: Record<string, unknown>, i: number) => SlotSpec,
    opts?: { elementAligned?: boolean },
): string[] | undefined {
    const slots: (string | null)[] = [];
    const srvCounts = new Map<string, number>(); // #IR-CB: disambiguate byte-identical opaque items
    let p = 0;
    let fcBudget = 0;
    let fcOwnerId: string | null = null;
    for (let i = 0; i < wire.length; i++) {
        const spec = classify(wire[i], i);
        if (spec.kind === "ps") {
            slots.push(`bili-ps-${i}`);
            if (spec.from !== undefined && p < cands.length && provenanceOk(cands[p], spec.from)) p += 1;
            continue;
        }
        if (spec.kind === "srv") {
            // #IR-CB: server-side opaque item — no journal source, but a real
            // wire element the envelope must cover 1:1. Stamp a derived stable
            // id (NOT null) so the turn does not bail. The `-N` suffix keeps two
            // byte-identical items distinct (coreAlignEnvelopeIds refuses
            // duplicates); occurrence order is stable on an append-only wire.
            const base = serverItemWireId(wire[i]);
            const n = srvCounts.get(base) ?? 0;
            srvCounts.set(base, n + 1);
            slots.push(n === 0 ? base : `${base}-${n}`);
            continue;
        }
        if (spec.kind === "inj") {
            // Injected <system-reminder> user item. A DURABLE carrier (skill-catalog
            // #2419 / instruction-baseline #2447) IS a store message, so a user
            // candidate sits at the walk head — consume it. A WIRE-ONLY injection
            // (the dsh runtime-context snapshot, absent from options.messages) has no
            // candidate: stamp a derived stable id instead of bailing, or the whole
            // turn degrades to h_ and the #8452 egress gate rejects it. Candidate-aware
            // on purpose — a blind srv would leave a durable carrier's candidate
            // unconsumed and trip the leftover bail below.
            if (p < cands.length && cands[p].cls === "user") {
                slots.push(cands[p].id);
                p += 1;
                fcBudget = 0;
            } else {
                const base = serverItemWireId(wire[i]);
                const n = srvCounts.get(base) ?? 0;
                srvCounts.set(base, n + 1);
                slots.push(n === 0 ? base : `${base}-${n}`);
            }
            continue;
        }
        if (spec.kind === "skip") {
            slots.push(null);
            continue;
        }
        if (spec.kind === "fc") {
            if (fcBudget > 0) {
                slots.push(fcOwnerId); // null when the owner had no id
                fcBudget -= 1;
            } else if (p < cands.length && cands[p].cls === "asst") {
                const c = cands[p];
                slots.push(c.id);
                fcBudget = Math.max(0, (c.calls ?? 0) - 1);
                fcOwnerId = c.id;
                p += 1;
            } else {
                slots.push(null);
            }
            continue;
        }
        if (spec.k === 1) {
            const c = p < cands.length ? cands[p] : undefined;
            if (c !== undefined && c.cls === spec.cls && provenanceOk(c, spec.from)) {
                slots.push(c.id);
                fcBudget = spec.cls === "asst" ? Math.max(0, (c.calls ?? 0)) : 0;
                fcOwnerId = spec.cls === "asst" ? c.id : fcOwnerId;
                p += 1;
            } else {
                slots.push(null);
            }
            continue;
        }
        // k > 1: a merged element (anthropic tool_result parts) consumes k
        // candidates. TWO stamping contracts, chosen by the caller:
        //  - core-aligned (the #4491 pin lane, default): stamp each part with
        //    ITS OWN candidate's id (K ids) — msgIds parallel to flattened cores.
        //  - element-aligned (the #6525 envelope, opts.elementAligned): stamp the
        //    GROUP HEAD only (1 id). The server dual-modes the pin (msgid-pin.ts
        //    wirePinGroups/applyWireMsgIdPin): a split element's head core takes
        //    the host id, siblings derive `<head>#p<k>` (#7439 follow-up). This is
        //    the envelope's per-WIRE-ELEMENT contract — the K-id core form would
        //    make coreAlignEnvelopeIds' element-count check bail (the dsh-anthropic
        //    h_ re-mint 400-loop, #8098 twin guard).
        let ok = p + spec.k <= cands.length;
        if (ok) {
            for (let j = 0; j < spec.k; j++) if (cands[p + j].cls !== spec.cls) { ok = false; break; }
        }
        if (opts?.elementAligned) {
            slots.push(ok ? cands[p].id : null);
            if (ok) p += spec.k;
            fcBudget = 0;
            continue;
        }
        if (!ok) {
            for (let j = 0; j < spec.k; j++) slots.push(null);
        } else {
            for (let j = 0; j < spec.k; j++) {
                const id = cands[p + j].id;
                slots.push(id);
            }
            p += spec.k;
            fcBudget = 0;
        }
    }
    if (slots.some((s) => s === null)) return undefined;
    // A candidate the wire cannot explain is a journal entry that produced
    // no wire element — structural drift, refuse (the old all-or-nothing
    // contract; a residual misalignment must be loud, never re-aligned).
    // Synthetic toolres candidates (the #8452-restart orphaned-toolCall
    // mirror) are DERIVED, not journal entries: the openai chat wire carries
    // inline tool_calls with no separate tool element, so they go unconsumed
    // there by design and must not trigger the bail. The pi/responses/
    // anthropic wires DO carry the synthesized tool element, so the candidate
    // is consumed positionally and never reaches this check. Only a REAL
    // (non-synthetic) leftover candidate is structural drift.
    if (p < cands.length && cands.slice(p).some((c) => !c.synthetic)) return undefined;
    return slots as string[];
}

function isSysdevRole(r: unknown): boolean {
    return r === "system" || r === "developer";
}

/* ------------------------------------------------------------------ */
/* #4491 anthropic wire (legacy pin lane + envelope on the lane)        */
/* ------------------------------------------------------------------ */

/** #4491: resolve host ids for an anthropic-wire request. `branch` is the
 *  pi session branch (or dsh's pi-shaped entry list). Returns the id array
 *  (1:1 with the FLATTENED core count: a user element whose content is all
 *  tool_result parts yields one id per part) or undefined → the caller
 *  ships the turn without ids. Positional since #8098: the only bails are
 *  structural (no candidate / empty id / alien element shape).
 *  `opts.elementAligned` (the #6525 envelope) instead stamps a merged
 *  tool_result element with its GROUP HEAD id only (1 per wire element);
 *  the server's wire-groups pin derives the sibling ids (#7439 follow-up).
 *  Default (core-aligned) is the #4491 pin-lane contract — unchanged. */
export function laneMsgIdsForWire(wire: unknown, branch: unknown, opts?: { elementAligned?: boolean }): string[] | undefined {
    if (!Array.isArray(wire) || wire.length === 0) return undefined;
    // Anthropic converter (anthropic-messages.js): a thinking block survives
    // when (non-empty thinking) OR (signature) — even a thinking-only entry
    // emits a wire element → keep those candidates (T1 field finding F-DEGEN).
    const cands = branchCandidates(branch, "keepAll");
    if (cands === undefined) return undefined;
    const els = wire as Record<string, unknown>[];
    return walkSlots(els, cands, (el) => {
        const role = el.role;
        if (role === "assistant") return { kind: "norm", cls: "asst", k: 1 };
        if (role === "user") {
            const c = el.content;
            if (Array.isArray(c)) {
                const allToolRes =
                    c.length > 0 &&
                    c.every((p) => isObj(p) && p.type === "tool_result");
                if (allToolRes) return { kind: "norm", cls: "toolres", k: c.length };
            }
            return { kind: "norm", cls: "user", k: 1 };
        }
        return { kind: "skip" }; // system role in the messages array, alien roles
    }, opts);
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
/* #5403/#5418 unified watermark channel — OpenAI CHAT-family resolver  */
/* ------------------------------------------------------------------ */

/** #5403/#5418: positional resolver for the OpenAI CHAT wire (the
 *  #6525 envelope lane AND the watermark channel). The leading
 *  system/developer run becomes synthetic `bili-ps-N` slots (the kernel
 *  hoists it; coreAlignEnvelopeIds strips them, envelopeWireEntriesOf
 *  slices the wire at the same lead). Positional since #8098: role alone
 *  decides — assistant elements carrying thinking/redacted_thinking/
 *  function_call fields are paired like any other assistant element (the
 *  old fingerprint bails are gone), tool elements consume toolres
 *  candidates. A mid-body sysdev element claims the journal entry that
 *  could have produced it (#8584): `developer` a custom_message (omp's
 *  rendering) or a real developer message entry, `system` only a real
 *  system message entry — a sysdev element with no such candidate at
 *  the pool head still bails, all-or-nothing as before. */
export function laneMsgIdsForOpenAiWire(wire: unknown, branch: unknown): string[] | undefined {
    if (!Array.isArray(wire) || wire.length === 0) return undefined;
    // #8098 (T1 review finding 6): a non-object element is a structurally
    // unalignable wire — bail to "no ids this turn" instead of throwing a
    // TypeError out of the walker into request handling.
    for (const el of wire) if (typeof el !== "object" || el === null) return undefined;
    const cands = branchCandidates(branch, "skip", { sysdevMessageCandidates: true });
    if (cands === undefined) return undefined;
    const els = wire as Record<string, unknown>[];
    const classify = (el: Record<string, unknown>, i: number): SlotSpec => {
        const role = el.role;
        if (isSysdevRole(role)) {
            // ps only while leading — every earlier element must be sysdev.
            let lead = true;
            for (let j = 0; j < i; j++) if (!isSysdevRole(els[j].role)) { lead = false; break; }
            if (lead) {
                // A leading sysdev element a journal entry produced still
                // stamps the synthetic ps id, but consumes that entry's
                // candidate so the pool stays aligned. A custom_message
                // can only have produced a developer element, never a
                // system one.
                return {
                    kind: "ps",
                    from: role === "developer"
                        ? ["custom_message", "developer_message", "system_message"]
                        : ["developer_message", "system_message"],
                };
            }
            return role === "developer"
                ? { kind: "norm", cls: "user", k: 1, from: ["custom_message", "developer_message"] }
                : { kind: "norm", cls: "user", k: 1, from: ["system_message"] };
        }
        if (role === "tool") return { kind: "norm", cls: "toolres", k: 1, from: ["plain"] };
        // A user element is a plain user entry or a custom_message pi
        // rendered as user — never a sysdev message entry.
        if (role === "user") return { kind: "norm", cls: "user", k: 1, from: ["plain", "custom_message"] };
        if (role === "assistant") return { kind: "norm", cls: "asst", k: 1, from: ["plain"] };
        return { kind: "skip" }; // no journal source for other roles
    };
    const exact = walkSlots(els, cands, classify);
    if (exact !== undefined) return exact;
    // #8584: a custom_message whose converter output was dropped outright
    // (a host that emits custom messages on no lane) leaves a candidate
    // nothing can claim. Retry once without those candidates rather than
    // giving up the whole turn's ids. The retry is still all-or-nothing:
    // it only stamps when every remaining element aligns positionally,
    // so a real developer element in the wire claims its own entry's
    // candidate on the retry, never the dropped custom_message's.
    if (!cands.some((c) => c.from === "custom_message")) return undefined;
    return walkSlots(els, cands.filter((c) => c.from !== "custom_message"), classify);
}

/* ------------------------------------------------------------------ */
/* Responses-wire resolver (pi on OpenAI-native/Azure, dsh lane)        */
/* ------------------------------------------------------------------ */

/** Responses-wire positional resolver. One assistant branch entry can
 *  split into SEVERAL items (openai-responses-shared.js: one message item
 *  per text block + one function_call item per toolCall block + one
 *  reasoning item per signed thinking block): the call items ride on the
 *  owning entry's id via the walk's fc budget (walkSlots), tool outputs
 *  consume toolres candidates, and a reasoning item pairs positionally with
 *  the assistant entry that owns its thinking (no signature check — the old
 *  one false-positived on models emitting unsigned thinking, #8552
 *  follow-up). local_shell_call / file_search_call and other server-side
 *  items have no journal source → bail. */
/** Extract the text content of a responses-wire message item (content as a
 *  string, or an array of parts carrying `text`). Used ONLY to recognise an
 *  injected <system-reminder> frame — never for pairing (pairing stays
 *  structural/positional). */
function wireItemText(it: Record<string, unknown>): string {
    const c = it.content;
    if (typeof c === "string") return c;
    if (Array.isArray(c)) {
        let out = "";
        for (const part of c) if (isObj(part) && typeof part.text === "string") out += part.text;
        return out;
    }
    return "";
}

/** True when a user-role message item OPENS the injected <system-reminder>
 *  frame (dsh runtime-context / skill-catalog / instruction-baseline). These
 *  ride the wire as user items but are injected context, not necessarily
 *  conversation messages — the resolver must not hard-require a store
 *  candidate for them. Mirrors durable-message-guards.ts opensSystemReminderFrame. */
function isInjectedSystemReminderItem(it: Record<string, unknown>): boolean {
    return wireItemText(it).trimStart().startsWith("<system-reminder>");
}

export function laneMsgIdsForResponsesWire(input: unknown, branch: unknown): string[] | undefined {
    if (!Array.isArray(input) || input.length === 0) return undefined;
    // #8098 (T1 review finding 6): non-object items are structurally
    // unalignable — bail instead of throwing out of the walker.
    for (const it of input) if (typeof it !== "object" || it === null) return undefined;
    // Responses converter (openai-responses-shared.js): a thinkingSignature
    // yields a reasoning item even for a thinking-only entry (the only block
    // that can rescue an otherwise-empty entry) → keepSigned (T1 field
    // finding F-DEGEN).
    const cands = branchCandidates(branch, "keepSigned");
    if (cands === undefined) return undefined;
    const items = input as Record<string, unknown>[];
    const classify = (it: Record<string, unknown>, i: number): SlotSpec => {
        const type = it.type;
        // #8453: the OpenAI Responses API — and the OpenAI SDK dsh drives — also
        // accepts shorthand message items `{role, content}` carrying no `type`.
        // Only message items ever bear `role` (function_call / reasoning / tool
        // items are type-tagged), so a role-bearing item without a type IS a
        // message: treat it as one, or pairing bails to undefined and the whole
        // turn degrades to h_ (which the #8452 egress gate then rejects). The IC
        // resolver (laneMsgIdsForOpenAiWire) keys on role and never had this gap;
        // the responses resolver did — dsh's IR cells hit it the moment egress
        // flipped on by default.
        const isMessage = type === "message" || (type === undefined && typeof it.role === "string");
        if (isMessage) {
            const role = it.role;
            if (isSysdevRole(role)) {
                let lead = true;
                for (let j = 0; j < i; j++) {
                    const ok =
                        isObj(items[j]) &&
                        items[j].type === "message" &&
                        isSysdevRole(items[j].role);
                    if (!ok) { lead = false; break; }
                }
                return lead ? { kind: "ps" } : { kind: "skip" };
            }
            if (role === "user") {
                // Injected <system-reminder> user item (runtime-context /
                // skill-catalog / instruction-baseline): candidate-aware "inj"
                // slot, so a wire-only injection never bails the turn to h_.
                if (isInjectedSystemReminderItem(it)) return { kind: "inj" };
                return { kind: "norm", cls: "user", k: 1 };
            }
            if (role === "assistant") return { kind: "norm", cls: "asst", k: 1 };
            return { kind: "skip" };
        }
        if (type === "function_call" || type === "custom_tool_call") return { kind: "fc" };
        if (type === "function_call_output" || type === "custom_tool_call_output") {
            return { kind: "norm", cls: "toolres", k: 1 };
        }
        // reasoning rides the assistant entry that owns its thinking. The old
        // needSig gate demanded a *signed* thinking block — a drift check that
        // false-positives on models emitting UNSIGNED thinking (qwen4-35b-a3b):
        // the wire carries a reasoning item while the journal entry carries no
        // signature, the slot bails to null, the whole turn degrades to h_ and
        // the #8452 egress gate rejects it (the dsh-responses red). Drop the
        // signature requirement — the positional asst candidate IS the thinking's
        // owner; signed models match identically.
        if (type === "reasoning") return { kind: "norm", cls: "asst", k: 1 };
        // #IR-CB: server-side opaque items — no journal source, but real wire
        // elements the envelope must cover 1:1. Bail-on-them degraded the whole
        // turn to h_ (the #8452 gate then rejects, and the next turn's anchor
        // fails). Mirror the kernel's opaque-item case list
        // (kernel/src/wire/responses.ts:554-560) and stamp a derived stable id
        // via the "srv" slot instead of bailing.
        if (
            type === "computer_call" ||
            type === "computer_call_output" ||
            type === "file_search_call" ||
            type === "web_search_call" ||
            type === "image_generation_call" ||
            type === "code_interpreter_call" ||
            type === "mcp_call"
        ) {
            return { kind: "srv" };
        }
        return { kind: "skip" }; // unknown item type → structural drift, bail (unchanged)
    };
    return walkSlots(items, cands, classify);
}

/* ------------------------------------------------------------------ */
/* #6525 shared element-alignment gate (UNCHANGED by #8098)             */
/* ------------------------------------------------------------------ */

// #6525 element-granular alignment: the ENVELOPE's contract with the
// server is per-WIRE-ELEMENT (one entry per element, post-hoist), while
// the #4491 pin lane stays flattened-core (msgIds parallel to
// `messages`, K ids for a K-part merged tool_result element). The two
// were silently mismatched in the original #6525 ship: an agentic turn
// (a merged tool_result element flattening to K cores) made the
// element-aligned array K−1 entries SHORTER than the wire, the length
// check passed against the core count by accident, and the envelope
// mis-pinned every element after the merge — the client 400-loops until
// the malformed latch disables the envelope for the session. The kernel
// dual-modes the pin (per-core when 1:1, wire-groups when split), so the
// stamp only has to satisfy the ELEMENT count — the walk below is the
// whole proof, and coreAlignEnvelopeIds (which enforces it and strips
// the bili-ps- lead) is the single choke point.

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
    // Format floor — NOT a content/role proof, so it stays under the
    // strip-the-proof directive. An envelope entry id must be unique: the
    // server's validateMsgIds rejects a duplicate and the envelope has no
    // legacy escape, so a duplicate-bearing envelope is a guaranteed 400 loop
    // that bricks the session. The responses walker stamps an assistant's id
    // onto every function_call item it owns (#8558 review blocker), so
    // duplicates are a real shape, not a hypothetical — refuse the pair here
    // and let the turn ride server-issued identity instead. Same class as the
    // empty-id bail in zipWireEntries: a wire-format precondition, not a
    // judgment about whether an id is "correct".
    if (new Set(elementAligned).size !== elementAligned.length) return undefined;
    return elementAligned;
}
