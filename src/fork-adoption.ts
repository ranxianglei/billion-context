import { anthropicToCore, googleToCore, openaiToCore, type BiliMessage } from "acp-kernel/wire";
import { BLOCKED_REF, highestUsedIndex, type CompressionBlock, type CoreMessage } from "acp-kernel";
import { stripRawStage } from "./marker/engine.js";
import { normalizeResponsesMessageItems, sanitizeResponsesInputIds, dropWhitespaceResponsesMessages } from "./loop/adapter-responses.js";
import { responsesToCoreWithToolImages } from "./responses-tool-output.js";
import { replaceBiliCompactionItems } from "./codex-compact.js";
import { peekSession, markDirty, reserveRefsThrough, type Session } from "./session.js";
import { getStore } from "./persist.js";
import { egressPlaneGateOn } from "./knobs.js";
import { type WireProtocol } from "./util.js";

/**
 * Fork block-adoption (#629): when an anonymous client's history diverges in
 * the middle (edited message, regenerate-from-earlier, parallel branches),
 * prefix-affinity forks it into a NEW session with zero compression state and
 * the shared prefix's folded blocks are lost — the client replays (and the
 * proxy re-compresses) content the parent had already folded (#351: a 458K
 * token history resent raw). Adoption fixes the waste: on fork, copy the
 * parent's compression blocks whose source content is FULLY present in the
 * incoming request into the fresh session, so the fork starts where the
 * shared prefix ended instead of at zero.
 *
 * Adoptability is judged in raw-id SET semantics, not position math: a raw id
 * is a SHA-256 of the message identity (role+contentType+text+toolCallId+
 * toolName, wire/message-id.ts), so the same bytes produce the same id in
 * parent and child. A retained block that is neither explicitly expanded nor
 * consumed by another block is adoptable iff every id in its
 * effectiveMessageIds appears among the incoming request's core ids —
 * position-free, immune to subagent interleaving and reordering, and it
 * naturally rejects blocks that straddle the fork point (some source messages
 * beyond the fork are absent from the incoming). Tier blocks (T2/T3) carry
 * their children's messages in effectiveMessageIds, so a qualifying tier
 * block drags its whole child closure along; children are copied as inactive
 * records exactly as they stand in the parent (consumed-by-parent).
 *
 * Seeding is the disk-restore recipe (persist.ts buildSession → mergeState)
 * applied to a filtered subset: blocks + blockContents + the messageRefs
 * entries of the adopted ids (+ their tokenSnapshot). The kernel's assignRefs cursor is
 * highestUsedIndex(map)+1, so seeded refs push fresh assignments ABOVE the
 * parent's ref space — within the new session a ref number still denotes
 * exactly one message, ever (the kernel's id-never-reused contract).
 * Deliberately NOT inherited: nudge state, the parent's own stats counters,
 * absorbed records, rules, terminalStreak.
 *
 * Copy-on-fork, not shared: the parent is deep-copied and untouched, so the
 * two branches never mutate each other's blocks. Adoption runs once, on the
 * fresh session's FIRST request (stats.requests === 0), before prepare*'s
 * processTurn assigns refs; afterwards the fork resolves via a normal prefix
 * match and never re-adopts.
 *
 * #1486 extends the same machinery to identified clients whose RESUME forks
 * a new session id (Claude Code --resume replays the full transcript under a
 * fresh UUID): maybeAdoptResume inherits ALL ref assignments whose raw ids
 * appear in the resumed transcript (seedAllRefs — the model's stale citations
 * span the whole history, not just folded blocks) plus, when the operator
 * enables it, the fully-present blocks. Refs are content-addressed (raw ids
 * are SHA-256 of message identity), so an inherited ref always denotes the
 * exact bytes the model saw: a stale citation resolves to its original
 * instead of mis-hitting a renumbered message, and fresh messages number
 * above the parent's ref space (kernel cursor semantics).
 */

/** Protocols whose prepare* pipeline this module mirrors for the id pass.
 *  All four wires are covered (#1853): responses and google log-skipped in
 *  v1, so identified resumes on those wires (codex over /v1/responses;
 *  gemini clients with a conversation header) inherited nothing but lineage
 *  and re-folded everything the parent had already folded. */
const SUPPORTED: ReadonlySet<WireProtocol> = new Set<WireProtocol>(["openai", "anthropic", "responses", "google"]);

interface ForkAdoptionPlan {
    /** Blocks to seed (active adoptables + their tier children, inactive). */
    blocks: CompressionBlock[];
    /** blockIds in `blocks` (for blockContents lookup). */
    blockIds: Set<string>;
    /** Active (adoptable) block count — the headline number for logs. */
    adoptedActive: number;
    /** Sum of compressedTokens over the adopted ACTIVE blocks. */
    adoptedTokens: number;
    /** Eligible blocks rejected because part of their source is absent. */
    straddled: number;
    /** Highest ref string seeded, for logs. */
    maxRef: string;
    refs: { byRaw: Record<string, string>; byRef: Record<string, string> };
    tokenSnapshot: Record<string, number>;
    nextBlockId: number;
    nextRunId: number;
}

/** Core messages of the incoming request, computed through the SAME
 *  strip + convert pipeline as prepare* so the ids match what processTurn
 *  will see. Returns null for protocols without adoption support.
 *  #1853: the responses branch mirrors prepareResponses's pre-projection
 *  mutations IN ORDER (compaction-echo replacement → type stamping → id
 *  sanitize → whitespace drop → panel/marker strip → chain-carrier strip)
 *  before converting with the same tool-images wrapper prepare uses; google
 *  mirrors prepareGoogle (chain-carrier strip → googleToCore). Id parity
 *  with the kernel's processTurn input is the whole point: an id this pass
 *  misses drops a parent ref from the inheritance; an id it invents matches
 *  nothing (harmless superset). The plugin-mode mid-history sys/developer
 *  in-place marking (prepareResponses's `__bili_inplace_sysdev`) is
 *  deliberately NOT replicated: marked or hoisted, those items contribute
 *  no core message either way, so the id set is identical. */
export function incomingCoreMessages(protocol: WireProtocol, parsed: unknown): CoreMessage[] | null {
    if (!SUPPORTED.has(protocol)) return null;
    const clone = structuredClone(parsed) as Record<string, unknown>;
    // #9438: the egress incremental-resend probe (#8966) synthesizes a deferred
    // body whose message array is null when it arms on a rid-anchored replay —
    // the lane then decodes the delta tail from the ledger, not the body (the
    // B#1 note in handle.ts excludes countTokens from the probe for exactly this
    // reason). Adoption is ALSO a deferred-body consumer: under eg WHOLESALE
    // inheritance it does not read the incoming messages at all (it inherits the
    // parent's whole rid space), and off-plane an empty list inherits nothing.
    // So a null/absent message array means "no messages to match" → [] (NOT null,
    // which would mean "protocol unsupported" and skip adoption), instead of
    // letting the wire converter dereference null (openai.ts body.messages.entries).
    const msgField = protocol === "responses" ? "input" : protocol === "google" ? "contents" : "messages";
    if (clone[msgField] === null || clone[msgField] === undefined) return [];
    let msgs: BiliMessage[];
    if (protocol === "responses") {
        if (Array.isArray(clone.input)) {
            const { items, replaced, dropped } = replaceBiliCompactionItems(clone.input);
            if (replaced + dropped > 0) clone.input = items;
        }
        normalizeResponsesMessageItems(clone.input);
        sanitizeResponsesInputIds(clone.input);
        dropWhitespaceResponsesMessages(clone.input);
        stripRawStage(clone, "responses");
        msgs = responsesToCoreWithToolImages(clone as Parameters<typeof responsesToCoreWithToolImages>[0]).msgs;
    } else if (protocol === "google") {
        stripRawStage(clone, "google");
        msgs = googleToCore(clone as Parameters<typeof googleToCore>[0]).msgs;
    } else {
        stripRawStage(clone, protocol);
        msgs = protocol === "openai"
            ? openaiToCore(clone as Parameters<typeof openaiToCore>[0]).msgs
            : anthropicToCore(clone as Parameters<typeof anthropicToCore>[0]).msgs;
    }
    return msgs;
}

/** #9438: which of the parent's messageRefs.byRaw keys the child inherits.
 *
 *  Egress plane ON: byRaw is keyed by the server row-id (r<rid>) — the message
 *  NUMBER. Under eg the rid IS the identity (KDD #25) and there is no content
 *  hash to match on: the kernel forbids h_ ids on-plane (refs.ts #8797) and the
 *  h_ migration backdoor is retired (#9077). So adoption inherits the parent's
 *  WHOLE number space wholesale — a resumed/forked child is the parent's
 *  continuation, and applyForkAdoption's reserveRefsThrough then numbers the
 *  child's new messages above the parent's frontier. The matching ledger-level
 *  copy (the "copy the eg tables" step the plugin fork endpoint takes) lives in
 *  copyEgressLedgerForAdoption, called by the adoption entry points.
 *
 *  Egress plane OFF: byRaw is keyed by the content hash (h_), so the incoming
 *  request's converted messages match it directly by content identity (#1486 /
 *  #3351). This runs outside the kernel, so the kernel's h_-on-the-plane
 *  tripwire (refs.ts #8797) is untouched. */
function adoptionIncomingIds(parent: Session, incomingMsgs: CoreMessage[], allowWholesale = true): Set<string> {
    if (allowWholesale && parent.metadata?.["egressAuthority"] === true && egressPlaneGateOn()) {
        // #9438: egress plane — the parent's refs ARE message numbers (r<rid>);
        // inherit the whole space wholesale. No content matching: under eg the
        // rid is the identity, and re-deriving a content hash here would
        // resurrect the identity model the egress plane deliberately retired.
        return new Set(Object.keys(parent.state.messageRefs.byRaw));
    }
    const hashToRaw = new Map<string, string[]>();
    // Plane OFF: byRaw is already keyed by the content hash — identity map.
    for (const raw of Object.keys(parent.state.messageRefs.byRaw)) {
        if (raw.startsWith("h_")) {
            const arr = hashToRaw.get(raw) ?? [];
            arr.push(raw);
            hashToRaw.set(raw, arr);
        }
    }
    const ids = new Set<string>();
    for (const m of incomingMsgs) {
        // Direct: the converter's own content hash (plane OFF keys byRaw by h_).
        const raws = hashToRaw.get(String(m.id));
        if (raws !== undefined) for (const raw of raws) ids.add(raw);
    }
    return ids;
}

/** #9438: copy the parent's egress ledger (flow + state tables) to the child so
 *  the child inherits the parent's rid space (message numbers) at the LEDGER
 *  level — the same "copy the eg tables" step the plugin fork endpoint takes
 *  (publishForkSession → createForkAsync → egressForkAtOpSeq). forkOpSeq=null is
 *  fork-to-now: the child gets the parent's ENTIRE ledger and its next rid
 *  continues where the parent stopped. This is the ledger-side counterpart to
 *  adoptionIncomingIds's wholesale in-memory inheritance. LOAD-BEARING, not
 *  best-effort: it runs BEFORE the in-memory adoption, so any failure — no
 *  op-log backend, or the copy itself throwing — propagates and aborts the whole
 *  adoption. The child then stays fully fresh (no refs, no ledger) instead of
 *  ending up half-adopted with in-memory refs but an empty ledger, whose rid
 *  space would desync and collide on the next turn. Rule 0: no fallback, no
 *  silent degradation. Returns true when the child's ledger is now the parent's
 *  (the copy ran, or the plane is off and off-plane content matching applies);
 *  false when the child already owned a divergent rid space — callers MUST then
 *  skip wholesale inheritance (#9438/#1362). */
function copyEgressLedgerForAdoption(parent: Session, child: Session, log: (level: string, msg: string) => void): boolean {
    if (parent.metadata?.["egressAuthority"] !== true || !egressPlaneGateOn()) return true;
    const ledger = getStore()?.egressOpLogStore();
    if (!ledger) {
        throw new Error(`[fork-adoption] ${child.id}: egress plane on but no op-log backend open — refusing to adopt ${parent.id}'s refs in-memory-only; the child ledger would stay empty and its rid space would desync from the inherited refs (#9438/#9355, rule 0: no fallback)`);
    }
    // Idempotency guard: only copy when the child has no ledger rows of its own
    // yet. Re-copying DELETEs the child's tables first, which would clobber any
    // rows the child already wrote — a second adoption pass must not do that.
    // #9438/#1362: false means the child ALREADY owns a divergent rid space (its
    // own egress rows — e.g. a late plugin-register that landed after the child's
    // first egress turn). Inheriting the parent's rid space on top would put two
    // different contents behind the same rid number, so the caller skips
    // inheritance; the child keeps its own state and the lineage link stays
    // read-time-only. The boot sweep honors the same exclusion.
    if (ledger.egressStateMaxSeq(child.id) > 0) return false;
    const copied = ledger.egressForkAtOpSeqSession(parent.id, child.id, null);
    log("info", `[fork-adoption] ${copied ? "copied" : "no rows to copy for"} parent ${parent.id} egress ledger → ${child.id} (fork-to-now)`);
    return true;
}

/** Decide which of the parent's blocks survive into the fork. Pure: reads
 *  the parent, returns a plan, mutates nothing.
 *  opts.seedAllRefs (#1486): seed EVERY ref whose raw id is present in the
 *  incoming request, not just the ones covered by adopted blocks — a resumed
 *  client cites refs across its whole history (its own earlier text), so the
 *  block-covered subset is far too small. Defaults false (existing callers
 *  keep their behavior).
 *  opts.includeBlocks: set false to plan refs only (no block adoption). */
export function planForkAdoption(
    parent: Session,
    incomingIds: Set<string>,
    opts?: { seedAllRefs?: boolean; includeBlocks?: boolean },
): ForkAdoptionPlan {
    const includeBlocks = opts?.includeBlocks ?? true;
    const byId = new Map<string, CompressionBlock>();
    for (const b of parent.state.blocks) byId.set(b.blockId, b);

    const consumed = new Set(parent.state.blocks.flatMap(b => b.directBlockIds));
    const active: CompressionBlock[] = [];
    let straddled = 0;
    if (includeBlocks) {
        for (const b of parent.state.blocks) {
            // Activity belongs to the source's last view; the fork may replay
            // a retained span that view omitted. Intentional expansion and
            // tier consumption remain inactive, as in kernel syncBlocks.
            if (b.expanded || consumed.has(b.blockId)) continue;
            if (b.effectiveMessageIds.length === 0) continue;
            if (b.effectiveMessageIds.every((id) => incomingIds.has(id))) active.push(b);
            else straddled++;
        }
    }

    // Closure over directBlockIds: a tier block's children ride along as the
    // inactive records they are in the parent (their summaries back
    // decompress/acp_status history; they fold nothing on their own).
    const closure = new Set<string>();
    const queue = active.map((b) => b.blockId);
    while (queue.length > 0) {
        const id = queue.pop()!;
        if (closure.has(id)) continue;
        closure.add(id);
        for (const child of byId.get(id)?.directBlockIds ?? []) queue.push(child);
    }

    const activeIds = new Set(active.map(b => b.blockId));
    const blocks: CompressionBlock[] = [];
    const rawIds = new Set<string>();
    for (const id of closure) {
        const b = byId.get(id);
        if (!b) continue;
        blocks.push({ ...structuredClone(b), active: activeIds.has(id) });
        for (const mid of b.effectiveMessageIds) rawIds.add(mid);
    }
    if (opts?.seedAllRefs) {
        for (const id of incomingIds) {
            if (parent.state.messageRefs.byRaw[id]) rawIds.add(id);
        }
    }

    const byRaw: Record<string, string> = {};
    const byRef: Record<string, string> = {};
    const tokenSnapshot: Record<string, number> = {};
    let maxIndex = 0;
    let maxRef = "";
    for (const raw of rawIds) {
        const ref = parent.state.messageRefs.byRaw[raw];
        if (!ref) continue;
        byRaw[raw] = ref;
        // #2620: the kernel BLOCKED sentinel (protected tool messages) has no numeric
        // counterpart and is shared by many messages — byRef must never hold it.
        if (ref !== BLOCKED_REF) byRef[ref] = raw;
        const snap = parent.state.tokenSnapshot[ref];
        if (typeof snap === "number" && ref !== BLOCKED_REF) tokenSnapshot[ref] = snap;
        const idx = Number(ref.replace(/\D/g, "")) || 0;
        if (idx > maxIndex && ref !== BLOCKED_REF) {
            maxIndex = idx;
            maxRef = ref;
        }
    }

    return {
        blocks,
        blockIds: closure,
        adoptedActive: active.length,
        adoptedTokens: active.reduce((sum, b) => sum + b.compressedTokens, 0),
        straddled,
        maxRef,
        refs: { byRaw, byRef },
        tokenSnapshot,
        nextBlockId: parent.state.nextBlockId,
        nextRunId: parent.state.nextRunId,
    };
}

/** Seed a fresh fork session from the plan. Copy-on-fork: every value is a
 *  clone; the parent session is never touched. */
export function applyForkAdoption(session: Session, plan: ForkAdoptionPlan, parent: Session): void {
    for (const b of plan.blocks) {
        session.state.blocks.push(b);
        const content = parent.blockContents.get(b.blockId);
        if (content) session.blockContents.set(b.blockId, structuredClone(content));
    }
    for (const [raw, ref] of Object.entries(plan.refs.byRaw)) {
        if (!(raw in session.state.messageRefs.byRaw)) session.state.messageRefs.byRaw[raw] = ref;
        // #2620: byRef must never hold the kernel BLOCKED sentinel (shared by many
        // protected messages) — reserve byRaw only; mirrors planForkAdoption above.
        if (ref !== BLOCKED_REF && !(ref in session.state.messageRefs.byRef)) session.state.messageRefs.byRef[ref] = raw;
    }
    for (const [ref, tokens] of Object.entries(plan.tokenSnapshot)) {
        if (!(ref in session.state.tokenSnapshot)) session.state.tokenSnapshot[ref] = tokens;
    }
    session.state.nextBlockId = Math.max(session.state.nextBlockId, plan.nextBlockId);
    session.state.nextRunId = Math.max(session.state.nextRunId, plan.nextRunId);
    // Seeded refs only cover messages present in the child, so the cursor
    // would restart below refs the parent assigned to messages the child
    // dropped (its failed tail, a rewound branch) — and the model's older
    // text may still cite those. Reserve the parent's whole ref space.
    reserveRefsThrough(session, highestUsedIndex(parent.state.messageRefs));
    // #3769: carry the orphan-cleanup ledgers too — without this, the failed
    // compress pairs the pre-upgrade keep-two rotation hid (hiddenOrphanRefs)
    // or the fold-gated sweep already swept (sweptOrphanCallIds) would
    // RESURFACE on resume/fork replay, rewriting mid-history at full cache
    // cost. Both are monotonic id/ref sets; the hide pass re-records them
    // every turn, so the carry self-perpetuates afterwards.
    if (parent.state.hiddenOrphanRefs?.length) session.state.hiddenOrphanRefs = [...parent.state.hiddenOrphanRefs];
    if (parent.state.sweptOrphanCallIds?.length) session.state.sweptOrphanCallIds = [...parent.state.sweptOrphanCallIds];
    // #3939 ③: same carry for the truncation latch — resume/fork replay
    // re-sends the clipped messages; without the latch the first replayed
    // turn under a lower estimate re-exposes the full bytes (oscillation).
    if (parent.state.emergencyTruncateLatch?.length) {
        session.state.emergencyTruncateLatch = parent.state.emergencyTruncateLatch.map((e) => ({ ...e }));
    }
    // #3939 ②: same carry for the migration render deferral — a resumed/forked
    // session re-sends the same history; without the deferral the first replay
    // stamps migration tags mid-history (the #3805 byte flip, resurrected).
    if (parent.state.renderDeferredRefs?.length) {
        session.state.renderDeferredRefs = [...parent.state.renderDeferredRefs];
    }
    // #3939 ⑤: same carry for the view latch — a resumed session re-sends the
    // same history; a dropped latch would flip transform bytes on the first
    // replayed turn (absorb hides landing late).
    if (parent.state.viewLatches) {
        session.state.viewLatches = Object.fromEntries(
            Object.entries(parent.state.viewLatches).map(([k, v]) => [k, { ...v }]),
        );
    }
    if (parent.state.viewLatchConfigDigest) {
        session.state.viewLatchConfigDigest = parent.state.viewLatchConfigDigest;
    }
    // #5608/#4313: same carry for the timestamp ledger — a resumed/forked
    // session re-sends the same history; without the stamps the first replay
    // renders time-less tags where the parent rendered time-stamped ones (and
    // a fresh-state start mints "now" for days-old history instead), flipping
    // every tagged byte and paying the whole prefix again. #4313 landed after
    // these carries were written, so the ledger was simply never carried.
    seedTimestampsFromParent(session, parent);
    // #5608-C: carry the parent's visibility mark with the number space. The
    // child inherits the parent's ref seats (below its fresh pre-pass high
    // water); gating those seats against the CHILD's fresh mark would strip
    // the time attrs the parent actually rendered and the provider already
    // cached. Adopting the parent's mark keeps every inherited line's tag
    // bytes identical to the parent's wire bytes; boundary-turn arrivals sit
    // above both marks (assign-refs continues past the reserved space). A
    // markless (pre-feature) parent stays markless: the node writes the
    // child's own mark and the inherited lines stay attr-free — which is
    // exactly how the parent rendered them.
    if (parent.state.timestampsHighWaterRefSeq !== undefined) {
        session.state.timestampsHighWaterRefSeq = parent.state.timestampsHighWaterRefSeq;
    }
    markDirty(session);
}

/** #5608/#4313: copy the parent's timestamp ledger into a fresh child, parent
 *  entries losing to any the child already holds. A stamp is keyed by raw id
 *  (SHA-256 of message identity — the same content-addressed discipline as the
 *  ref seeding above): an inherited value always denotes the exact bytes the
 *  model saw, replaying the parent's stored first-sight time verbatim — i.e.
 *  the tag bytes the provider already cached. Ids absent from the parent's map
 *  are untouched: the stamp-timestamps node mints them honestly on arrival.
 *  Returns the number of entries seeded. */
export function seedTimestampsFromParent(session: Session, parent: Session | undefined): number {
    const src = parent?.state.tsStamps;
    if (!src) return 0;
    const dst = { ...(session.state.tsStamps ?? {}) };
    let seeded = 0;
    for (const [id, ts] of Object.entries(src)) {
        if (dst[id] === undefined) {
            dst[id] = ts;
            seeded++;
        }
    }
    if (seeded > 0) session.state.tsStamps = dst;
    return seeded;
}

/** #3925 → #3011 C9: what acp_status renders while a fork runs with zero
 *  inherited blocks — the "starting fresh despite an adoptable parent" gap. */
interface ForkAdoptionSkipped {
    parentId: string;
    blocks: number;
    tokens: number;
}

/** Typed read of the forkAdoptionSkipped metadata field (session.metadata is
 *  a free Record<string, unknown>; validate the shape on the way out). */
export function forkAdoptionSkippedOf(session: Session): ForkAdoptionSkipped | undefined {
    const raw = session.metadata.forkAdoptionSkipped;
    if (typeof raw !== "object" || raw === null) return undefined;
    const r = raw as Record<string, unknown>;
    if (typeof r.parentId !== "string" || typeof r.blocks !== "number" || typeof r.tokens !== "number") return undefined;
    return { parentId: r.parentId, blocks: r.blocks, tokens: r.tokens };
}

/** #2986/#3925: the lineage link must be durable BEFORE the next request —
 *  markDirty alone persists on the debounce cadence, and a non-graceful exit
 *  inside that window strands the child unlinked forever (the boot sweep and
 *  the read-time decompress/search fallback both key off this link). Fire-
 *  and-forget on purpose: this runs on the model-request hot path, so we must
 *  not stall the response (mirrors persistLineageLinkNow in server/handle.ts). */
function persistForkLineageNow(session: Session, log: (level: string, msg: string) => void): void {
    void getStore().writeNow(session).catch((err) => {
        log("warn", `[fork-adoption] lineage durable write failed for ${session.id}: ${String(err)} (#2986)`);
    });
}

/** Server hook: on a fresh anonymous fork (via "new" + lineage "forked"),
 *  find the parent (memory first, then disk), measure what is adoptable, and
 *  seed the fresh session when enabled. Always logs the adoptable inventory —
 *  the measurement ework asked for in #629 — so operators can size the win
 *  before turning adoption on.
 *
 *  #3925 → #3011 C9: records the persistent derivedFromSessionId link at
 *  detection time whatever the adoption outcome — the same unconditional link
 *  #1333 writes for explicitly derived conversations. Without it a bail left
 *  NO trace: the boot sweep (reconcileDerivedLineage) only iterates sessions
 *  carrying derivedFromSessionId, and decompress/search_context's read-time
 *  parent fallback (derivedAncestorSessions) walks that same link — so an
 *  unlinked child is never healed across a restart and its search stays blind
 *  for life. The link copies nothing at link time; adoption still judges per
 *  block in raw-id set semantics, so a mis-guessed parent can at most be
 *  searched read-only, never adopted from. */
// #4942: async — the parent load below must reach the DB on network storage
// backends, or an anonymous fork of a DB-only parent starts fresh.
export async function maybeAdoptForkBlocks(args: {
    session: Session;
    parentId: string;
    protocol: WireProtocol;
    parsed: unknown;
    upstreamOrigin: string;
    enabled: boolean;
    log: (level: string, msg: string) => void;
}): Promise<void> {
    const { session, parentId, protocol, parsed, upstreamOrigin, enabled, log } = args;
    const incomingMsgs = incomingCoreMessages(protocol, parsed);
    if (!incomingMsgs) {
        log("info", `[fork-adoption] ${protocol} anonymous fork of ${parentId}: no adoption support in v1, starting fresh (#629)`);
        return;
    }
    let parent = peekSession(parentId);
    if (!parent) parent = (await getStore().loadAsync(parentId, { protocol, upstreamOrigin })) ?? undefined;
    if (!parent) {
        log("info", `[fork-adoption] fork parent ${parentId} not found (evicted and not persisted); starting fresh (#629)`);
        return;
    }
    const ledgerReady = copyEgressLedgerForAdoption(parent, session, log);
    if (!ledgerReady) {
        // #9438/#1362: the child already owns a divergent egress rid space (its
        // own ledger rows from a turn served before the late register landed).
        // Inheriting the parent's rid space would collide on rid numbers, so keep
        // the child's state. Still link lineage for the read-time parent fallback,
        // and stamp egressRidSpaceIndependent so the boot sweep leaves it alone.
        session.metadata.egressRidSpaceIndependent = true;
        if (session.metadata.derivedFromSessionId === undefined) {
            session.metadata.derivedFrom = parentId;
            session.metadata.derivedFromSessionId = parentId;
            persistForkLineageNow(session, log);
        }
        log("info", `[fork-adoption] ${session.id}: child already owns its own egress ledger rows — not inheriting ${parentId}'s rid space (rid collision); lineage linked read-time only (#9438/#1362)`);
        return;
    }
    const plan = planForkAdoption(parent, adoptionIncomingIds(parent, incomingMsgs));
    // Link once the parent is confirmed loadable (a dangling link to a
    // vanished id would only churn the read-time walk for nothing).
    const linked = session.metadata.derivedFromSessionId === undefined;
    if (linked) {
        session.metadata.derivedFrom = parentId;
        session.metadata.derivedFromSessionId = parentId;
    }
    if (plan.adoptedActive === 0) {
        if (linked) persistForkLineageNow(session, log);
        log("info", `[fork-adoption] fork of ${parentId}: no fully-present blocks to adopt (${plan.straddled} straddle the fork point); starting fresh; lineage linked so the startup sweep can inherit later folds (#629/#3925)`);
        return;
    }
    if (!enabled) {
        session.metadata.forkAdoptionSkipped = { parentId, blocks: plan.adoptedActive, tokens: plan.adoptedTokens };
        persistForkLineageNow(session, log);
        log("warn", `[fork-adoption] fork of ${parentId}: parent has ${plan.adoptedActive} adoptable block(s) covering ~${plan.adoptedTokens} tokens, ${plan.straddled} straddling the fork point; forkAdoption disabled, starting fresh (set forkAdoption: true or BILI_FORK_ADOPTION=1). Lineage linked — a bili restart lets the startup sweep inherit those blocks, and acp_status shows the gap (#3925)`);
        return;
    }
    applyForkAdoption(session, plan, parent);
    // #3351 discipline: close the derived-blocks gate ONLY on real block
    // adoption — the boot-sweep retry door stays open otherwise.
    session.metadata.derivedBlocksAdopted = true;
    persistForkLineageNow(session, log);
    log("info", `[fork-adoption] session ${session.id} adopted ${plan.adoptedActive} block(s) (~${plan.adoptedTokens} tokens, refs up to ${plan.maxRef || "n/a"}) from parent ${parentId} across fork (#629)`);
}

/** Outcome of an inheritance attempt (#3351): lets the caller tell "blocks
 *  were adopted" apart from "refs-only / nothing," so the derived-blocks gate
 *  closes only on real block adoption — the same discipline the boot sweep
 *  (reconcileDerivedLineage) applies, not on ref-only seeding. */
interface AdoptionOutcome {
    adoptedActive: number;
    seededRefs: number;
}

/** #1486: copy-on-resume for an identified client whose resume forked a new
 *  session id (Claude Code --resume). The parent is resolved by the caller
 *  (memory first, then disk) via prefix-affinity's byte-exact full-history
 *  match. Inherits every ref assignment whose raw id is present in the
 *  resumed transcript plus, when blocksEnabled, the fully-present blocks —
 *  same copy-on-fork guarantees as #629: clones only, parent untouched, runs
 *  once on the fresh session's first request. */
export function maybeAdoptResume(args: {
    session: Session;
    parent: Session;
    sharedDepth: number;
    protocol: WireProtocol;
    parsed: unknown;
    upstreamOrigin: string;
    blocksEnabled: boolean;
    log: (level: string, msg: string) => void;
    /** #5608: relationship phrasing for the log lines. Absent = the strong
     *  byte-exact path (output unchanged); the weak closest-chain path passes
     *  its own so a future reader of the log cannot mistake a byte-exact-MISS
     *  adoption for a clean resume. */
    via?: string;
    /** #1333: derived links (maybeAdoptDerivedFork — the late plugin-register
     *  path) pass false. A derived child is a read-time REFERENCE to its parent,
     *  not a continuation, so it must not inherit the parent's egress rid space:
     *  no ledger copy, no wholesale refs/blocks (off-plane id-intersection
     *  adoption #2807 still runs). Defaults true — every verified fork/resume
     *  path (strong byte-exact, weak closest-chain #5608, transcript forkedFrom)
     *  inherits wholesale. */
    inherit?: boolean;
    /** #5608-B: caller attests the uncovered incoming ids may be OLD content
     *  (re-rendered tails after drift, declared-but-unmatched forks), not a
     *  proven continuation. When set and coverage is incomplete, the child's
     *  first pass arms honest-NULL so none of the unknown-time ids mint
     *  "today". The strong byte-exact path NEVER sets this: its uncovered
     *  suffix sits past the exact prefix and is provably new work. */
    armBoundaryNull?: boolean;
}): AdoptionOutcome {
    const { session, parent, sharedDepth, protocol, parsed, upstreamOrigin, blocksEnabled, log } = args;
    const rel = args.via ? `${args.via} ${parent.id}` : `resumed ${parent.id} (${sharedDepth} shared msgs)`;
    const incomingMsgs = incomingCoreMessages(protocol, parsed);
    if (!incomingMsgs) {
        // #5608-B: the child stays fresh while replaying parent history —
        // arm honest-NULL so that first pass cannot mint "today" for days-old
        // messages it never watched arrive.
        session.state.suppressMintingOnce = true;
        log("info", `[resume-inheritance] ${session.id}: ${rel} but ${protocol} has no adoption support in v1; lineage recorded, refs/blocks not inherited (#1486)`);
        return { adoptedActive: 0, seededRefs: 0 };
    }
    // #1333: a derived link (inherit:false) is a read-time reference to its
    // parent, not a continuation — skip the egress rid-space inheritance entirely
    // (ledger copy + wholesale refs/blocks). Off-plane id-intersection below still
    // runs (#2807). Every verified fork/resume path inherits (inherit defaults true).
    const inherit = args.inherit !== false;
    if (inherit) {
        const ledgerReady = copyEgressLedgerForAdoption(parent, session, log);
        if (!ledgerReady) {
            // #9438/#1362: the child already owns a divergent egress rid space
            // (its own ledger rows). Inheriting the parent's would collide on rid
            // numbers, so keep the child's state; the caller's lineage link stays
            // read-time only and egressRidSpaceIndependent keeps the boot sweep off.
            session.metadata.egressRidSpaceIndependent = true;
            log("info", `[resume-inheritance] ${session.id}: ${rel} but the child already owns its own egress ledger rows — not inheriting ${parent.id}'s rid space (rid collision); child state kept (#9438/#1362)`);
            return { adoptedActive: 0, seededRefs: 0 };
        }
    }
    const ids = adoptionIncomingIds(parent, incomingMsgs, inherit);
    const plan = planForkAdoption(parent, ids, { seedAllRefs: true, includeBlocks: blocksEnabled });
    const seededRefs = Object.keys(plan.refs.byRaw).length;
    if (seededRefs === 0 && plan.adoptedActive === 0) {
        // #5608-B: nothing was inherited — the fresh child still re-sends the
        // parent's old history next pass; arm honest-NULL for that one pass.
        session.state.suppressMintingOnce = true;
        log("info", `[resume-inheritance] ${session.id}: ${args.via ? `${args.via} ` : ""}resume of ${parent.id} had nothing to inherit (no overlapping refs${blocksEnabled ? " or fully-present blocks" : ""}); starting fresh (#1486)`);
        return { adoptedActive: 0, seededRefs: 0 };
    }
    applyForkAdoption(session, plan, parent);
    // #5608-B: arm honest-NULL ONLY where the uncovered ids' times are unknown.
    // Full coverage: carried parent stamps cover every incoming id and any
    // uncovered suffix is (for the strong path) provably new work — plain
    // minting stays honest. Partial coverage with an untrusted tail (weak /
    // derived): the drifted-or-replayed ids sit in the same first batch as the
    // genuinely new turn; the kernel cannot split them, so the whole first
    // pass yields NULL (display-only cost, bounded to the boundary turn — and
    // unlike a fabricated "today", NULL never propagates into lineage stamps).
    if (args.armBoundaryNull === true && seededRefs < incomingMsgs.length) {
        session.state.suppressMintingOnce = true;
    }
    // #5608-C: inherit the parent's visibility mark alongside its number
    // space — seeded refs sit BELOW the child's fresh pre-pass high water,
    // and gating them against that fresh mark would strip the time attrs the
    // parent actually rendered (the provider-cached bytes #5609 carries). A
    // markless parent carries nothing: the node writes the child's own mark
    // and the inherited lines stay attr-free, matching the parent's wire.
    // Guarded: a markless parent must not materialize the key on the child.
    if (parent.state.timestampsHighWaterRefSeq !== undefined)
        session.state.timestampsHighWaterRefSeq = parent.state.timestampsHighWaterRefSeq;
    log(
        "info",
        `[resume-inheritance] ${session.id} ${rel}: inherited ${seededRefs} ref(s) up to ${plan.maxRef || "n/a"}${plan.adoptedActive > 0 ? `, ${plan.adoptedActive} block(s) (~${plan.adoptedTokens} tokens)` : ""}; stale citations now resolve to their original messages (#1486)`,
    );
    return { adoptedActive: plan.adoptedActive, seededRefs };
}

/** #2807: the derived (plugin-register) fork link previously recorded
 *  lineage only and fell back to read-only decompress/search_context — a
 *  replay-fork child that missed the byte-exact prefix match (timestamp
 *  drift, a re-decorated tail, a protocol switch) re-sent the whole raw
 *  history while the parent's fold ledger sat on disk. Adopt the parent's
 *  fully-present blocks by message-id intersection at link time — the same
 *  copy-on-fork seeding maybeAdoptResume runs for the strong path, minus the
 *  byte-prefix requirement. The call lands once per session (handle.ts gates
 *  it on derivedFromSessionId === undefined); the derivedBlocksAdopted marker
 *  it sets gates the BOOT reconcile, and since #3351 it is set only when blocks
 *  were actually adopted (mirroring reconcileDerivedLineage), so a young parent
 *  with no folds yet keeps the door open for a later retry. Gated on
 *  resumeInheritance, NOT forkAdoption: this is an identified fork
 *  (the parent came from the plugin register), same class as the strong
 *  path; #1834/#629 reserve forkAdoption for anonymous forks, and answering
 *  to two different switches left the weak path dark while the boot-time
 *  reconcile (below) still adopted. */
export function maybeAdoptDerivedFork(args: {
    session: Session;
    parent: Session;
    protocol: WireProtocol;
    parsed: unknown;
    upstreamOrigin: string;
    enabled: boolean;
    log: (level: string, msg: string) => void;
}): void {
    const { session, parent, protocol, parsed, upstreamOrigin, enabled, log } = args;
    if (!enabled || session.metadata.derivedBlocksAdopted === true) return;
    try {
        const outcome = maybeAdoptResume({ session, parent, sharedDepth: 0, protocol, parsed, upstreamOrigin, blocksEnabled: true, // #5608-B: a declared-but-byte-mismatched fork may re-render old lines
        armBoundaryNull: true, inherit: false, // #1333: derived link is a read-time reference, not a continuation — no egress rid-space inheritance
        log });
        if (outcome.adoptedActive > 0) {
            session.metadata.derivedBlocksAdopted = true;
        } else {
            log("info", `[${session.id}] [derived] no blocks adopted from ${parent.id} yet (refs-only or none fully present); leaving the gate open so the boot reconcile can retry once the parent folds (#3351)`);
        }
    } catch (e) {
        log("warn", `[${session.id}] [derived] block adoption from ${parent.id} failed (${String(e)}); continuing fresh (#2807)`);
    }
}

/**
 * Lineage reconcile on boot (#2807 / #1333): the derived fork lineage is
 * persisted (`metadata.derivedFromSessionId`, written by handle.ts:1363) but
 * until now it was write-only — nothing ever read it back. Both adoption
 * paths need process-local state the proxy does not have across a restart:
 * the strong path scans `prefixAffinity.trackedChains` (in-memory), and the
 * weak path needs `derivedParent` from the plugin register table
 * (`pendingRegisters`, in-memory). A bili restart therefore leaves every
 * forked child holding a full raw history with zero blocks while its parent's
 * fold ledger sits on disk — which is how a session that upstream measured at
 * ~480K tokens got rejected as ~1.4M.
 *
 * So reconcile the lineage the other way round: after boot, for every session
 * that records a parent and still has no blocks, load the parent from disk and
 * re-run adoption by raw-id set (see planForkAdoption). This closes the same
 * gap as #2791 (anonymous pfa-* forks) without needing the identity chain.
 *
 * Gated by `resumeInheritance`, not `forkAdoption`: #1834 reserves
 * `forkAdoption` for anonymous forks, while this is an identified lineage
 * (the parent id came from the plugin register) and belongs with the
 * byte-prefix strong path, which is on by default.
 */
// #4942: async — parent loads below must reach the DB on network storage
// backends, or lineage of DB-only parents is never restored at boot.
export async function reconcileDerivedLineage(
    sessions: Session[],
    opts: { log: (level: string, msg: string) => void; adoptionEnabled: boolean },
): Promise<number> {
    const { log, adoptionEnabled } = opts;
    if (!adoptionEnabled) return 0;
    let adopted = 0;
    for (const s of sessions) {
        // A closed gate must not consume the marker either, so a session stays
        // eligible if the operator turns adoption on and restarts.
        const parentId: unknown = s.metadata.derivedFromSessionId;
        if (typeof parentId !== "string") continue;
        if (parentId === s.id) continue;
        if (s.state.blocks.length > 0) continue;
        if (s.metadata.derivedBlocksAdopted === true) continue;
        // #9438/#1362 (B2): under the egress plane the sweep matches the parent's
        // blocks against the CHILD's own byRaw rid numbers. That intersection is
        // only sound when the child's rid space IS the parent's (the ledger was
        // copied at link time). A child that already owned a divergent rid space
        // (its own egress rows before a late register — maybeAdopt* stamped
        // egressRidSpaceIndependent and skipped inheritance) must NOT adopt: its
        // rid numbers would collide with the parent's on different content.
        if (s.metadata.egressRidSpaceIndependent === true) continue;

        let parent = peekSession(parentId);
        if (!parent) {
            parent = (await getStore().loadAsync(parentId, {
                protocol: s.meta.protocol,
                upstreamOrigin: s.meta.upstreamOrigin,
            })) ?? undefined;
        }
        if (!parent) {
            // Evicted before it was persisted — or restored later. Leave the
            // marker unset and retry on the next boot rather than closing the
            // door on a parent that may reappear.
            log("info", `[lineage-reconcile] ${s.id} records parent ${parentId}, which is not on disk; will retry next boot`);
            continue;
        }
        if (parent.state.blocks.length === 0) {
            // Nothing to adopt now. Leave the marker unset: the parent may fold
            // later, and in a multi-hop lineage an intermediate parent may adopt
            // after this one was visited.
            log("info", `[lineage-reconcile] ${s.id}: parent ${parentId} has no blocks to adopt yet; will retry next boot`);
            continue;
        }

        const incomingIds = new Set(Object.keys(s.state.messageRefs.byRaw));
        if (incomingIds.size === 0) {
            // Leave the marker unset: this session has served no request yet, so
            // its first request is still the real reconciliation point (the weak
            // derived path adopts from the parent then). Closing the gate here
            // would defeat that path.
            log("info", `[lineage-reconcile] ${s.id}: no refs to match parent ${parentId} against; deferring to the first request`);
            continue;
        }

        try {
            const plan = planForkAdoption(parent, incomingIds, { seedAllRefs: true });
            if (plan.adoptedActive === 0) {
                // Nothing fully present. Do NOT set the marker: in a multi-hop
                // lineage P→C→G the sweep may not have reached C yet, and a
                // straddled block becomes fully-present once the child grows.
                // Retry on the next boot — the plan is cheap.
                log("info", `[lineage-reconcile] ${s.id}: parent ${parentId} has nothing fully present yet (${plan.straddled} block(s) straddle the fork); will retry next boot`);
                continue;
            }
            applyForkAdoption(s, plan, parent);
            s.metadata.derivedFrom ??= parent.id;
            s.metadata.derivedFromSessionId = parent.id;
            s.metadata.derivedBlocksAdopted = true;
            adopted++;
            log("info", `[lineage-reconcile] ${s.id} adopted ${plan.adoptedActive} block(s) (~${plan.adoptedTokens} tokens, ${plan.straddled} straddled) from parent ${parent.id} (#2807)`);
        } catch (e) {
            // Transient (a corrupt parent file): leave the marker unset so a
            // later boot can still try, but never let one bad session abort the
            // whole sweep.
            log("warn", `[lineage-reconcile] ${s.id}: adoption from parent ${parent.id} failed (${e instanceof Error ? e.message : String(e)}); continuing`);
        }
    }
    return adopted;
}
