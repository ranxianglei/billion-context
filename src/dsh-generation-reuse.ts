import { createHash } from "node:crypto";
import {
    BLOCKED_REF,
    createCore,
    assignRefs,
    highestUsedIndex,
    collectBlockContent,
    createContentStore,
    collectLatestProtected,
    collectProtectedToolCallIds,
    isMessageLatestProtected,
    isMessageProtectedWithPairing,
    type Config,
    type CoreMessage,
    type CompressionBlock,
} from "acp-kernel";
import { openaiToCore, anthropicToCore } from "acp-kernel/wire";
import { collectAgedCompressCallIds, collectFailedCompressCallIds } from "../kernel/src/protected.js";
import { markDirty, type Session } from "./session.js";
import { getStore } from "./persist.js";
import { adoptContentStore, cloneStoreForRefs, contentStoreOf } from "./store.js";

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
type Witness = {
    sid: string;
    generation: number;
    wire: string;
    order: string[];
    prefix?: string[];
    hashes: Record<string, string>;
    ccr: Record<string, string>;
};
function witnessOf(s?: Session): Witness | undefined {
    const w = s?.metadata.dshGenerationWitness as Partial<Witness> | undefined;
    return w &&
        typeof w.sid === "string" &&
        Number.isSafeInteger(w.generation) &&
        Array.isArray(w.order) &&
        w.hashes &&
        typeof w.hashes === "object" &&
        typeof w.wire === "string"
        ? (w as Witness)
        : undefined;
}
type Row = CoreMessage & { wireIndex?: number };
export function generationScope(sid: unknown, cid: string) {
    if (typeof sid !== "string" || !/^session-[a-zA-Z0-9-]{1,100}$/.test(sid)) return;
    if (cid === sid) return { sid, generation: 0 };
    const prefix = sid + "|dsh-generation:";
    if (!cid.startsWith(prefix)) return;
    const n = Number(cid.slice(prefix.length));
    if (Number.isSafeInteger(n) && n > 0 && prefix + n === cid)
        return { sid, generation: n, parentId: n === 1 ? sid : prefix + (n - 1) };
}

// Conservative v1: only full OpenAI chat / Anthropic messages. An unknown,
// opaque or multipart media row remains visible even if its raw id matches.
function simple(row: Record<string, unknown>) {
    const parts = row.content;
    if (
        Object.keys(row).some(
            (k) => !["role", "content", "name", "tool_calls", "tool_call_id", "reasoning_content"].includes(k),
        )
    )
        return false;
    if (parts == null || typeof parts === "string") return true;
    return (
        Array.isArray(parts) &&
        parts.every(
            (p) =>
                p &&
                ((p.type === "text" && typeof p.text === "string") ||
                    (p.type === "tool_use" && typeof p.name === "string") ||
                    (p.type === "tool_result" &&
                        (typeof p.content === "string" ||
                            (Array.isArray(p.content) &&
                                p.content.every((c: { type?: string }) => c?.type === "text"))))) &&
                !("signature" in p || "thoughtSignature" in p),
        )
    );
}

// Text projections lose image bytes. Only a complete inline sidecar
// can prove those bytes; a URL or provider-owned pointer cannot.
function inlineResult(value: unknown) {
    if (!value || typeof value !== "object") return false;
    const p = value as { type?: string; content?: unknown };
    return (
        p.type === "tool_result" &&
        Array.isArray(p.content) &&
        p.content.some((c) => c?.type === "image") &&
        p.content.every((c) =>
            c?.type === "text"
                ? typeof c.text === "string" &&
                  Object.keys(c).every((k) => ["type", "text", "cache_control"].includes(k))
                : c?.type === "image" &&
                  Object.keys(c).every((k) => ["type", "source", "cache_control"].includes(k)) &&
                  c.source?.type === "base64" &&
                  typeof c.source.media_type === "string" &&
                  typeof c.source.data === "string" &&
                  !!c.source.data &&
                  Object.keys(c.source).every((k) => ["type", "media_type", "data"].includes(k)),
        )
    );
}

// Offline callers may seed witness.prefix from verified raw rows in witness.order.
// A folded snapshot or a new request cannot attest an unwitnessed historical fold.
export function coreProof(m: Row & { toolIsError?: boolean; rawAnthropicBlock?: unknown }) {
    if (m.rawAnthropicBlock && (m.contentType !== "tool-result" || !inlineResult(m.rawAnthropicBlock))) return "";
    const keys = [
        "id",
        "wireIndex",
        "role",
        "contentType",
        "text",
        "toolName",
        "toolCallId",
        "toolIsError",
        "ledgerSeq",
        "ts",
        "seq",
        "ref",
        "rawAnthropicBlock",
    ];
    if (
        !["text", "tool-call", "tool-result"].includes(m.contentType) ||
        typeof m.text !== "string" ||
        !Number.isSafeInteger(m.wireIndex) ||
        Object.keys(m).some((k) => !keys.includes(k))
    )
        return "";
    return (
        "core:" +
        hash(
            JSON.stringify([
                m.id,
                m.wireIndex,
                m.role,
                m.contentType,
                m.text,
                m.toolName,
                m.toolCallId,
                m.toolIsError,
                m.rawAnthropicBlock,
            ]),
        )
    );
}

function coreRepresentable(row: Record<string, unknown>) {
    if (Object.keys(row).some((k) => k !== "role" && k !== "content")) return false;
    if (typeof row.content === "string") return true;
    return (
        Array.isArray(row.content) &&
        row.content.every((p) => {
            if (!p || !["text", "tool_use", "tool_result"].includes(p.type)) return false;
            const keys =
                p.type === "text"
                    ? ["type", "text", "cache_control"]
                    : p.type === "tool_use"
                      ? ["type", "name", "id", "input", "cache_control"]
                      : ["type", "tool_use_id", "content", "is_error", "cache_control"];
            return (
                Object.keys(p).every((k) => keys.includes(k)) &&
                (!Array.isArray(p.content) ||
                    inlineResult(p) ||
                    p.content.every(
                        (c: { type?: string }) =>
                            c?.type === "text" && Object.keys(c).every((k) => k === "text" || k === "type"),
                    ))
            );
        })
    );
}

function frame(wire: string, parsed: unknown) {
    const body = parsed as { messages?: Record<string, unknown>[] };
    if (!Array.isArray(body?.messages)) return;
    let rows: Row[];
    if (wire === "openai") rows = openaiToCore(body as Parameters<typeof openaiToCore>[0]).msgs;
    else if (wire === "anthropic") rows = anthropicToCore(body as Parameters<typeof anthropicToCore>[0]).msgs;
    else return;
    const hashes: Record<string, string> = {};
    const units = new Map<number, string>(),
        grouped = new Map<number, string[]>();
    for (const m of rows) {
        const i = m.wireIndex;
        if (i === undefined || !body.messages[i]) continue;
        const unit = grouped.get(i) ?? [];
        unit.push(m.id);
        grouped.set(i, unit);
        if (!units.has(i)) units.set(i, simple(body.messages[i]!) ? hash(JSON.stringify(body.messages[i])) : "");
        const proof = units.get(i)!;
        // Cluster suffixes are occurrence numbers, not host identities. Don't
        // move a fold between indistinguishable duplicate occurrences.
        hashes[m.id] = m.id in hashes ? "" : proof;
    }
    for (const m of rows) {
        const base = m.id.replace(/^(h_[0-9a-f]+)_\d+$/, "$1");
        if (base !== m.id) {
            hashes[base] = "";
            hashes[m.id] = "";
        }
    }
    // Unlike sparse hashes, positional witnesses may include duplicates:
    // every preceding occurrence and its complete wire unit must match.
    const positional = rows.map((m) => {
        const i = m.wireIndex!,
            unit = body.messages![i];
        if (
            !units.get(i) &&
            wire === "anthropic" &&
            unit &&
            coreRepresentable(unit) &&
            Array.isArray(unit.content) &&
            unit.content.some(inlineResult)
        )
            units.set(i, hash(JSON.stringify(unit)));
        return units.get(i) || "";
    });
    function shared(w?: Witness) {
        if (w?.wire !== wire || !w.prefix) return 0;
        let i = 0;
        for (; i < rows.length && i < w.prefix.length; i++) {
            const m = rows[i]!,
                digest = w.prefix[i]!;
            if (!positional[i] || m.id !== w.order[i]) break;
            if (
                digest !== positional[i] &&
                !(
                    digest.startsWith("core:") &&
                    coreRepresentable(body.messages![m.wireIndex!]!) &&
                    digest === coreProof(m)
                )
            )
                break;
        }
        return i;
    }
    const proofs = new Map<number, string>();
    function coreAt(i: number) {
        const m = rows[i]!;
        if (!proofs.has(i)) proofs.set(i, coreRepresentable(body.messages![m.wireIndex!]!) ? coreProof(m) : "");
        return proofs.get(i)!;
    }
    return { rows, hashes, grouped, positional, shared, coreAt };
}

function fresh(s: Session) {
    return (
        s.stats.requests === 0 &&
        !s.state.blocks.length &&
        s.blockContents.size === 0 &&
        !Object.keys(s.state.messageRefs.byRaw).length &&
        !Object.keys(s.state.messageRefs.byRef).length &&
        !s.metadata.derivedFromSessionId &&
        !s.metadata.publicForkReceipt &&
        !s.state.lastPassIds?.length &&
        !s.metadata.dshGenerationWitness &&
        !s.pluginSnapshot?.length
    );
}

type Frame = NonNullable<ReturnType<typeof frame>>;

function emptyLedger(s: Session) {
    return (
        !s.state.blocks.length &&
        !s.blockContents.size &&
        !s.metadata.dshGenerationParent &&
        !s.metadata.derivedFromSessionId &&
        !s.metadata.publicForkReceipt
    );
}

function snapshot(m: Row) {
    return m.role === "user" && m.contentType === "text" && /^MNEMON RUNTIME MEMORY SNAPSHOT\b/.test(m.text ?? "");
}

// seq is a storage address. Re-ingested results can get higher seqs while
// staying at their original positions in the logical transcript.
function storedProof(s: Session, view: Frame) {
    const history = getStore().unifiedGenerationEvidence(s.id);
    if (!history?.order?.length || new Set(history.order).size !== history.order.length) return;
    const current = new Map(view.rows.map((m, i) => [m.id, i]));
    const omitted = new Set<string>();
    const matched = new Set<string>();
    const conflicts = new Set<string>();
    const live = new Map<number, Row>();
    const liveIds = new Set<string>();
    for (const row of history.rows) {
        let m: Row;
        try {
            m = JSON.parse(row.content);
        } catch {
            return;
        }
        if (!m?.id || m.id !== row.msgId || row.kind !== m.contentType || row.role !== m.role) return;
        if (row.retiredAt !== null) {
            // A tombstone cannot prove live content or ordering. It can only
            // explain a missing assistant reasoning item in an old fold.
            if (!current.has(m.id)) {
                if (m.role === "assistant" && m.contentType === "reasoning") omitted.add(m.id);
                else conflicts.add(m.id);
            }
            continue;
        }
        if (liveIds.has(m.id)) conflicts.add(m.id);
        liveIds.add(m.id);
        live.set(row.seq, m);
    }
    const witnessed = witnessOf(s)?.order;
    let ordered = history.order.map(seq => live.get(seq));
    if (witnessed && history.folded && ordered.length < witnessed.length) {
        // A sparse rendered tail cannot establish order for hidden messages.
        // Use the full witness only if all original rows remain unambiguous
        // and every surviving tail item agrees with that order.
        const byId = new Map([...live.values()].map(m => [m.id, m]));
        const positions = new Map(witnessed.map((id, i) => [id, i]));
        if (positions.size !== witnessed.length) return;
        let previous = -1;
        for (const row of ordered) {
            if (!row) return;
            if (row.id.startsWith("acp_summary_")) continue;
            const pos = positions.get(row.id);
            if (pos === undefined || pos <= previous) return;
            previous = pos;
        }
        ordered = witnessed.map(id => byId.get(id));
    }
    if (witnessed && witnessed.length !== ordered.length) return;
    let last = -1;
    let high = -1;
    let lastUnit: number | undefined;
    for (const [i, m] of ordered.entries()) {
        if (!m || (witnessed && witnessed[i] !== m.id)) return;
        const pos = current.get(m.id);
        if (pos === undefined) {
            if ((m.role === "assistant" && m.contentType === "reasoning") || snapshot(m)) omitted.add(m.id);
            else conflicts.add(m.id);
            continue;
        }
        const now = view.rows[pos]!;
        const proof = view.coreAt(pos);
        if (!proof || !Number.isSafeInteger(m.wireIndex) || proof !== coreProof({ ...m, wireIndex: now.wireIndex }))
            conflicts.add(m.id);
        if (!matched.has(m.id)) {
            if (pos < high) conflicts.add(m.id);
            high = Math.max(high, pos);
            if (last >= 0 && (lastUnit === m.wireIndex) !== (view.rows[last]!.wireIndex === now.wireIndex)) {
                conflicts.add(view.rows[last]!.id);
                conflicts.add(m.id);
            }
            last = pos;
            lastUnit = m.wireIndex;
            matched.add(m.id);
        }
    }
    // Flag both sides of every inversion, even across separate roots.
    let low = Infinity;
    for (const id of [...matched].reverse()) {
        const i = current.get(id)!;
        if (i > low) conflicts.add(id);
        low = Math.min(low, i);
    }
    return { matched, omitted, conflicts };
}

// Re-author ranges, never copy a legacy dependency graph or install a proof
// on its source. The kernel still owns protection, pair expansion and IDs.
function repairRanges(
    target: Session,
    parent: Session,
    intermediates: Session[],
    view: Frame,
    config: Config,
    rejected: Record<string, string>,
) {
    const rows = view.rows;
    const to = new Map(rows.map((m, i) => [m.id, i]));
    if (to.size !== rows.length) return;
    const source = storedProof(parent, view);
    if (!source) return;
    const checks = intermediates.map((s) => storedProof(s, view));
    const verified = (id: string) =>
        source.matched.has(id) &&
        !source.conflicts.has(id) &&
        checks.every((p) => p?.matched.has(id) && !p.conflicts.has(id));
    const latest = collectLatestProtected(rows, config);
    const calls = collectProtectedToolCallIds(rows, config);
    const lastUser = rows.findLast((m) => m.role === "user" && m.contentType === "text");
    const protectedRow = (m: CoreMessage) =>
        isMessageProtectedWithPairing(m, config, calls) || isMessageLatestProtected(m, latest);
    const existing = target.state.messageRefs;
    const refs = assignRefs(rows, {
        existing,
        nextIndex: highestUsedIndex(existing) + 1,
        isProtected: (m) => existing.byRaw[m.id] === BLOCKED_REF || protectedRow(m),
    }).map;
    const ref = (i: number) => refs.byRaw[rows[i]!.id]!;
    const pairs = new Map<string, number[]>();
    rows.forEach((m, i) => {
        if (m.toolCallId) {
            const pair = pairs.get(m.toolCallId) ?? [];
            pair.push(i);
            pairs.set(m.toolCallId, pair);
        }
    });
    type Span = { a: number; z: number; roots: CompressionBlock[]; ids: Set<string> };
    const spans: Span[] = [];
    const consumed = new Set(parent.state.blocks.flatMap((b) => b.directBlockIds));
    for (const b of parent.state.blocks) {
        if (!b.active || b.expanded || b.retired || b.restoredInline || consumed.has(b.blockId)) continue;
        const ids = new Set(b.effectiveMessageIds);
        const bad = [...ids].find((id) => !verified(id) && !(source.omitted.has(id) && !source.conflicts.has(id)));
        if (bad) {
            rejected[b.blockId] = "unverified-row:" + (to.get(bad) ?? "absent");
            continue;
        }
        const positions = [...ids]
            .flatMap((id) => {
                const i = to.get(id);
                return i === undefined || ref(i) === BLOCKED_REF ? [] : [i];
            })
            .sort((a, b) => a - b);
        if (!positions.length) continue;
        // Nested legacy folds sometimes carry isolated earlier anchors.
        // Leave those visible rather than engulfing the intervening history.
        let first = 0,
            best = 0,
            size = 0;
        for (let k = 0; k < positions.length; k++) {
            if (k)
                for (let i = positions[k - 1]! + 1; i < positions[k]!; i++) {
                    if (ref(i) !== BLOCKED_REF) {
                        first = k;
                        break;
                    }
                }
            if (k - first + 1 > size) {
                best = first;
                size = k - first + 1;
            }
        }
        let a = positions[best]!,
            z = positions[best + size - 1]!;
        // Join adjacent summaries when a pair straddles their boundary.
        for (const i of positions.slice(best, best + size)) {
            const pair = pairs.get(rows[i]!.toolCallId ?? "");
            if (pair?.length === 2) {
                a = Math.min(a, pair[0]!);
                z = Math.max(z, pair[1]!);
            }
        }
        spans.push({ a, z, roots: [b], ids });
    }
    const groups: Span[] = [];
    for (const span of spans.sort((x, y) => x.a - y.a)) {
        const prev = groups.at(-1);
        if (prev && prev.z >= span.a) {
            prev.z = Math.max(prev.z, span.z);
            prev.roots.push(...span.roots);
            for (const id of span.ids) prev.ids.add(id);
        } else groups.push(span);
    }
    const qualify = (s: string) =>
        s.replace(/```[\s\S]*?```|`[^`\n]+`|\b(?:m\d{4,}|b\d+)\b/g, (token) => {
            const ref = token.replace(/^`(m\d{4,}|b\d+)`$/, "$1");
            if (ref.startsWith("`")) return token;
            return "历史" + (ref[0] === "m" ? "消息" : "块") + "#" + ref.slice(1);
        });
    const safe = groups.filter((g) => {
        // A numeric endpoint may share a unit with a BLOCKED call outside
        // the range. Keep the whole connected exchange visible, including
        // parallel calls and all their results.
        function edge(i: number) {
            const component = new Set([i]);
            let a = i,
                z = i;
            for (const k of component) {
                a = Math.min(a, k);
                z = Math.max(z, k);
                const row = rows[k]!;
                for (const id of view.grouped.get(row.wireIndex!) ?? []) component.add(to.get(id)!);
                for (const j of pairs.get(row.toolCallId ?? "") ?? []) component.add(j);
            }
            return { a, z };
        }
        while (g.a <= g.z) {
            const left = edge(g.a);
            if (ref(g.a) === BLOCKED_REF || left.a < g.a || left.z > g.z) {
                g.a = left.z + 1;
                continue;
            }
            const right = edge(g.z);
            if (ref(g.z) === BLOCKED_REF || right.a < g.a || right.z > g.z) {
                g.z = right.a - 1;
                continue;
            }
            break;
        }
        if (g.a > g.z) return false;
        for (let i = g.a; i <= g.z; i++) {
            const m = rows[i]!;
            if (
                !verified(m.id) ||
                m === lastUser ||
                i === rows.length - 1 ||
                (ref(i) !== BLOCKED_REF && (!g.ids.has(m.id) || refs.byRef[ref(i)] !== m.id))
            ) {
                for (const b of g.roots) rejected[b.blockId] = "unsafe-range:" + i;
                return false;
            }
        }
        return true;
    });
    if (!safe.length) return;
    const ranges = safe.map((g) => ({
        startRef: ref(g.a),
        endRef: ref(g.z),
        topic: qualify(g.roots[0]!.topic ?? ""),
        summary: g.roots.map((b) => qualify(b.summary)).join("\n\n"),
        summaryMaxChars: 0,
    }));
    const result = createCore().applyCompression({
        messages: rows,
        state: { ...target.state, messageRefs: refs },
        config,
        ranges,
    });
    if (result.result.errors.length) {
        rejected.repair = result.result.errors[0]!;
        return;
    }
    // Protected ranges may legally emit no block. Match by coverage, never
    // by output index: a skipped range can occur anywhere in the batch.
    const emitted = new Map<CompressionBlock, Span>();
    const pending = new Set(safe);
    for (const b of result.state.blocks) {
        const first = to.get(b.effectiveMessageIds[0]!);
        const j = safe.findIndex(g => first !== undefined && g.a <= first && first <= g.z);
        const g = safe[j];
        if (!g || !pending.delete(g) || b.summary.trim() !== ranges[j]!.summary.trim()) {
            rejected.repair = "ambiguous-projection";
            return;
        }
        emitted.set(b, g);
    }
    for (const g of pending) {
        for (const root of g.roots) rejected[root.blockId] = "range-left-visible";
    }
    // Verify effective coverage AFTER kernel projection, including expansions.
    const aged = collectAgedCompressCallIds(rows, config);
    const failed = collectFailedCompressCallIds(rows, config);
    const adopted: string[] = [];
    result.state.blocks = result.state.blocks.filter((b) => {
        const g = emitted.get(b)!;
        const folded = new Set(b.effectiveMessageIds);
        for (const id of folded) {
            const i = to.get(id)!;
            const m = rows[i];
            const pair = pairs.get(m?.toolCallId ?? "");
            const receipt =
                m?.toolName === "compress" && !!m.toolCallId && (aged.has(m.toolCallId) || failed.has(m.toolCallId));
            if (
                !m ||
                i < g.a ||
                i > g.z ||
                (!g.ids.has(id) && !receipt) ||
                !view.grouped.get(m.wireIndex!)!.every((k) => folded.has(k)) ||
                (pair &&
                    (pair.length !== 2 ||
                        rows[pair[0]!]!.contentType !== "tool-call" ||
                        rows[pair[1]!]!.contentType !== "tool-result" ||
                        !pair.every((k) => folded.has(rows[k]!.id))))
            ) {
                for (const root of g.roots) rejected[root.blockId] = "unsafe-projection:" + i;
                return false;
            }
        }
        adopted.push(...g.roots.map((root) => root.blockId));
        return true;
    });
    const covered = new Set(result.state.blocks.flatMap(b => b.effectiveMessageIds));
    const partial = spans.some(g => [...g.ids].some(id => to.has(id) && refs.byRaw[id] !== BLOCKED_REF && !covered.has(id)));
    return { state: result.state, adopted, partial };
}

// Called under the target lock, without yielding between source lookup,
// validation, staging and publication. No reusable stale plan handle.
export function visitGeneration(
    target: Session,
    scope: NonNullable<ReturnType<typeof generationScope>>,
    wire: string,
    parsed: unknown,
    config: Config,
    parentOf: (id: string) => Session | undefined,
    preview = false,
) {
    const expected = generationScope(scope.sid, target.id);
    if (!expected || expected.generation !== scope.generation || expected.parentId !== scope.parentId) return;
    let view: ReturnType<typeof frame>;
    try {
        view = frame(wire, parsed);
    } catch {
        /* Unsupported provider extension: normal prepare owns the request. */
    }
    if (!view || !view.rows.length) {
        if (!preview && target.metadata.dshGenerationWitness) {
            delete target.metadata.dshGenerationWitness;
            markDirty(target);
        }
        return;
    }
    const previous = witnessOf(target);
    const hashes: Record<string, string> = {};
    const known = previous?.wire === wire ? previous.hashes : {};
    for (const [id, digest] of Object.entries(view.hashes)) {
        // An old installation may already have issued refs before observing
        // the bytes. Never retroactively attest those ids.
        hashes[id] =
            id in known ? (known[id] === digest ? digest : "") : target.state.messageRefs.byRaw[id] ? "" : digest;
    }
    const shared = view.shared(previous);
    const prefix: string[] = [];
    for (const [i, digest] of view.positional.entries()) {
        if (!digest || (i >= shared && target.state.messageRefs.byRaw[view.rows[i]!.id])) break;
        prefix.push(i < shared ? previous!.prefix![i]! : digest);
    }
    const witness: Witness = {
        prefix,
        sid: scope.sid,
        generation: scope.generation,
        wire,
        order: view.rows.map((m) => m.id),
        hashes,
        ccr: { ...previous?.ccr },
    };
    const storeOf = (s: Session) =>
        preview
            ? (s.contentStore ??
              getStore().unifiedCcrFor(s.id) ??
              getStore().loadContentStore(s) ??
              createContentStore())
            : contentStoreOf(s);
    const virgin = fresh(target) && !Object.keys(storeOf(target).byRef).length;
    const repairable = wire === "anthropic" && getStore().unifiedReads();
    const emptyTarget =
        !!scope.parentId && emptyLedger(target) && (virgin || (repairable && target.stats.requests > 0));
    let parentId = scope.parentId;
    let parentGeneration = scope.generation - 1;
    let parent: Session | undefined;
    const intermediates: Session[] = virgin ? [] : [target];
    const compatible = (s: Session) => {
        const w = witnessOf(s);
        return (
            s.id === parentId &&
            !s.inFlight &&
            s.metadata.pluginAgent === "dsh" &&
            s.meta.upstreamOrigin === target.meta.upstreamOrigin &&
            (!s.meta.protocol || s.meta.protocol === wire) &&
            (w
                ? w.sid === scope.sid && w.generation === parentGeneration && w.wire === wire
                : !s.metadata.dshGenerationWitness && s.meta.protocol === wire)
        );
    };
    for (let n = 0; emptyTarget && parentId && n < 8; n++) {
        parent = parentOf(parentId);
        if (parent) {
            if (!repairable || !compatible(parent) || !emptyLedger(parent) || !parent.stats.requests) break;
            intermediates.push(parent);
            parent = undefined;
        }
        parentId = generationScope(scope.sid, parentId)?.parentId;
        parentGeneration--;
    }
    const p = parent;
    const old = witnessOf(p);
    const rejected: Record<string, string> = {},
        adopted: string[] = [];
    const repair = () => {
        if (!repairable || !p || !compatible(p)) return false;
        const rebuilt = repairRanges(target, p, intermediates, view!, config, rejected);
        if (!rebuilt || rebuilt.adopted.length <= adopted.length) return false;
        adopted.splice(0, adopted.length, ...rebuilt.adopted);
        for (const id of adopted) delete rejected[id];
        if (!preview) {
            target.state = rebuilt.state;
            for (const b of rebuilt.state.blocks)
                target.blockContents.set(b.blockId, {
                    full: collectBlockContent(target.state, b, view!.rows, { full: true }),
                    one: null,
                });
            target.metadata.dshGenerationParent = p.id;
            if (rebuilt.partial) target.metadata.dshPartialRecovery = true;
            // These blocks were authored NOW, against the complete current frame.
            witness.prefix = view!.positional;
            witness.hashes = view!.hashes;
        }
        return true;
    };
    if (p && compatible(p) && old && !intermediates.length) {
        const refs = p.state.messageRefs;
        const from = new Map(old.order.map((id, i) => [id, i])),
            to = new Map(view.rows.map((m, i) => [m.id, i]));
        const prefixEnd = view.shared(old);
        const stable = (id: string) => from.get(id) === to.get(id) && (to.get(id) ?? Infinity) < prefixEnd;
        const proven = (id: string) => stable(id) || (!!old.hashes[id] && old.hashes[id] === view!.hashes[id]);
        const calls = collectProtectedToolCallIds(view.rows, config),
            latest = collectLatestProtected(view.rows, config);
        // A truncate can move a formerly old row to the current question.
        const lastUser = view.rows.findLast((m) => m.role === "user" && m.contentType === "text")?.id;
        const pairs = new Map<string, Row[]>();
        for (const m of view.rows)
            if (m.toolCallId) {
                const a = pairs.get(m.toolCallId) ?? [];
                a.push(m);
                pairs.set(m.toolCallId, a);
            }
        const store = storeOf(p);
        const byId = new Map(p.state.blocks.map((b) => [b.blockId, b]));
        const consumed = new Set(p.state.blocks.flatMap((b) => b.directBlockIds));
        const roots = p.state.blocks.filter(
            (b) => b.active && !b.expanded && !b.retired && !b.restoredInline && !consumed.has(b.blockId),
        );
        const owner = new Map<string, CompressionBlock | null>();
        for (const b of roots) for (const id of b.effectiveMessageIds) owner.set(id, owner.has(id) ? null : b);
        const reverse = new Set(Object.values(refs.byRef));
        const blocked = (id: string) => refs.byRaw[id] === BLOCKED_REF;
        // Native range projection permits aged (#4348) and failed (#4289)
        // compress receipts even when their original ref was BLOCKED. Never
        // add coverage: the entire pair and both units must already belong
        // to one root inside the exact prefix.
        const aged = collectAgedCompressCallIds(view.rows, config);
        const failed = collectFailedCompressCallIds(view.rows, config);
        const carriers = new Set<string>();
        for (const [callId, pair] of pairs) {
            if (!aged.has(callId) && !failed.has(callId)) continue;
            if (pair.length !== 2 || pair[0]?.contentType !== "tool-call" || pair[1]?.contentType !== "tool-result")
                continue;
            const root = owner.get(pair[0].id);
            if (
                !root ||
                !pair.every(
                    (m) =>
                        m.toolName === "compress" &&
                        !config.isMessageProtected?.(m) &&
                        !isMessageLatestProtected(m, latest) &&
                        view!.grouped.get(m.wireIndex!)?.every((k) => owner.get(k) === root && stable(k)),
                )
            )
                continue;
            for (const m of pair) carriers.add(m.id);
        }
        // Keep the whole wire unit and both sides of a protected pair
        // visible together, including assistant text alongside a tool_use.
        const visible = new Set(
            view.rows
                .filter(
                    (m) => !carriers.has(m.id) && (blocked(m.id) || isMessageProtectedWithPairing(m, config, calls)),
                )
                .map((m) => m.id),
        );
        const seenUnits = new Set<number>();
        for (const id of visible) {
            const row = view.rows[to.get(id)!]!;
            if (!seenUnits.has(row.wireIndex!)) {
                seenUnits.add(row.wireIndex!);
                for (const k of view.grouped.get(row.wireIndex!) ?? []) visible.add(k);
            }
            if (row.toolCallId) for (const m of pairs.get(row.toolCallId)!) visible.add(m.id);
        }
        const rebuild = new Set<string>();
        function validOriginal(id: string, ref: string) {
            const entry = store.byRef[ref];
            if (old!.ccr?.[id] && old!.ccr[id] !== entry?.hash) return false;
            if (!entry) return true;
            const text = view!.rows[to.get(id)!]!.text ?? "";
            return entry.rawId === id && store.byHash[entry.hash] === text && hash(text) === entry.hash;
        }
        const selected = new Set<string>(),
            selectedRefs = new Set<string>();
        for (const root of roots) {
            const ids = new Set(root.effectiveMessageIds),
                closure = new Set<string>();
            function check(b: CompressionBlock, ancestors: Set<string>): string | undefined {
                if (ancestors.has(b.blockId) || b.expanded || b.restoredInline || b.retired || (b !== root && b.active))
                    return "dependency-conflict";
                if (closure.has(b.blockId)) return;
                closure.add(b.blockId);
                const originals = p!.blockContents.get(b.blockId);
                if (
                    !originals?.full.text ||
                    !b.effectiveMessageIds.length ||
                    originals.full.count !== b.effectiveMessageIds.length
                )
                    return "missing-original";
                const union = new Set([
                    ...b.directMessageIds,
                    ...b.directBlockIds.flatMap((k) => byId.get(k)?.effectiveMessageIds ?? []),
                ]);
                if (union.size !== b.effectiveMessageIds.length || !b.effectiveMessageIds.every((id) => union.has(id)))
                    return "dependency-conflict";
                if (new Set(b.effectiveMessageIds).size !== union.size) return "dependency-conflict";
                if (b.effectiveMessageIds.every((id) => visible.has(id))) return "protected";
                let oldPos = -1,
                    newPos = -1;
                const ordered = [...b.effectiveMessageIds].sort((a, c) => (from.get(a) ?? -1) - (from.get(c) ?? -1));
                if (ordered.some((id) => !from.has(id) || !to.has(id))) return "missing-source";
                for (const id of ordered) {
                    const a = from.get(id),
                        z = to.get(id);
                    if (a === undefined || z === undefined) return "missing-source";
                    if (owner.get(id) !== root) return "overlap";
                    if (a <= oldPos || z <= newPos) return "order-conflict";
                    oldPos = a;
                    newPos = z;
                    if (!proven(id)) return "unproven-content";
                    const m = view!.rows[z]!,
                        ref = refs.byRaw[id];
                    if (id === lastUser || z === view!.rows.length - 1 || isMessageLatestProtected(m, latest))
                        return "protected";
                    if (!ref || (blocked(id) ? reverse.has(id) : refs.byRef[ref] !== id)) return "protected";
                    // Numeric refs can predate current protection rules.
                    // Preserve the binding but exclude the complete unit.
                    if (visible.has(id)) {
                        if (!stable(id)) return "protected";
                        rebuild.add(b.blockId);
                    }
                    const sameUnit = (k: string) => ids.has(k) || visible.has(id);
                    if (!view!.grouped.get(m.wireIndex!)?.every(sameUnit)) return "split-wire-unit";
                    if (m.toolCallId) {
                        const pair = pairs.get(m.toolCallId)!;
                        if (
                            pair.length !== 2 ||
                            pair[0]?.contentType !== "tool-call" ||
                            pair[1]?.contentType !== "tool-result" ||
                            !pair.every((x) => sameUnit(x.id))
                        )
                            return "tool-pair";
                    }
                    if (!blocked(id) && !validOriginal(id, ref!)) return "missing-original";
                }
                let pos = 0;
                for (const id of ordered) {
                    const m = view!.rows[to.get(id)!]!;
                    const plain = collectBlockContent(p!.state, { ...b, effectiveMessageIds: [id] }, [m], {
                        full: true,
                    }).text;
                    const header = plain.slice(0, plain.indexOf("\n") + 1);
                    if (!originals.full.text.startsWith(header, pos)) return "missing-original";
                    pos += header.length;
                    const marker = /\x3cacp(?: [a-z_]+="[^"\x3c\x3e\n]{0,128}")*\x3e(m\d+)\x3c\/acp\x3e\n/y;
                    marker.lastIndex = pos;
                    const match = marker.exec(originals.full.text);
                    if (match && match[1] === refs.byRaw[id]) pos = marker.lastIndex;
                    const text = m.text ?? "";
                    if (originals.full.text.startsWith(text, pos)) pos += text.length;
                    else {
                        // Kernel truncate-tools clips a symmetric head/tail.
                        // Only an independently proven raw prefix can restore
                        // the missing middle; arbitrary cache damage still fails.
                        if (!stable(id)) return "missing-original";
                        const clip = /\n\n\.\.\.\[truncated for context space\] — original ~\d+ tokens\]\.\.\.\n\n/g;
                        clip.lastIndex = pos;
                        const cut = clip.exec(originals.full.text);
                        if (!cut) return "missing-original";
                        const head = cut.index - pos;
                        if (!head || !text.startsWith(originals.full.text.slice(pos, cut.index)))
                            return "missing-original";
                        const tail = [head, head + 1, head - 1, head + 2].find(
                            (n) =>
                                n > 0 &&
                                head + cut[0].length + n < text.length &&
                                originals.full.text.startsWith(text.slice(-n), clip.lastIndex) &&
                                (id === ordered.at(-1)
                                    ? clip.lastIndex + n === originals.full.text.length
                                    : originals.full.text.startsWith("\n\n", clip.lastIndex + n)),
                        );
                        if (!tail) return "missing-original";
                        pos = clip.lastIndex + tail;
                        rebuild.add(b.blockId);
                    }
                    if (id !== ordered.at(-1)) {
                        if (!originals.full.text.startsWith("\n\n", pos)) return "missing-original";
                        pos += 2;
                    }
                }
                if (pos !== originals.full.text.length) return "missing-original";
                for (const id of b.directBlockIds) {
                    const child = byId.get(id);
                    if (!child || !child.effectiveMessageIds.every((k) => b.effectiveMessageIds.includes(k)))
                        return "dependency-conflict";
                    const issue = check(child, new Set([...ancestors, b.blockId]));
                    if (issue) return issue;
                }
            }
            let issue = check(root, new Set());
            const citations = new Set<string>();
            for (const bid of closure) {
                const b = byId.get(bid)!;
                // Do not rewrite free text. A dangling citation disqualifies
                // the block; all inherited references retain their old names.
                for (const [ref] of (b.summary + " " + (b.previousSummary ?? "")).matchAll(/\b(?:m\d{4,}|b\d+)\b/g)) {
                    if (closure.has(ref)) continue;
                    const id = refs.byRef[ref];
                    if (!id || refs.byRaw[id] !== ref || (!ids.has(id) && !stable(id))) issue ??= "unresolved-citation";
                    else if (!ids.has(id) && !validOriginal(id, ref)) issue ??= "missing-original";
                    else citations.add(ref);
                }
            }
            if (issue) {
                rejected[root.blockId] = issue;
                continue;
            }
            adopted.push(root.blockId);
            for (const id of closure) selected.add(id);
            for (const id of ids) if (!blocked(id)) selectedRefs.add(refs.byRaw[id]!);
            for (const ref of citations) selectedRefs.add(ref);
        }
        if (!(adopted.length < roots.length && repair()) && selected.size && !preview) {
            for (let i = 0; i < prefixEnd; i++) prefix[i] = old.prefix![i]!;
            const entries = [...selected].map((id) => {
                const b = structuredClone(byId.get(id)!);
                // Seq intervals refer to the OLD unified transcript. Only
                // exact raw-id membership is valid in the child.
                delete b.startSeq;
                delete b.endSeq;
                if (rebuild.has(id)) {
                    b.effectiveMessageIds = b.effectiveMessageIds.filter((k) => !visible.has(k));
                    b.directMessageIds = b.directMessageIds.filter((k) => !visible.has(k));
                    const full = collectBlockContent(p.state, b, view!.rows, { full: true });
                    return { b, original: { full, one: null } };
                }
                return { b, original: structuredClone(p.blockContents.get(id)!) };
            });
            const slice = cloneStoreForRefs(store, selectedRefs);
            // Reserve even dead ref seats: a future ledgerSeq assignment
            // may choose a hole below the ordinary high-water mark.
            const refMap = structuredClone(refs);
            for (const [id, ref] of Object.entries(refMap.byRaw)) {
                if (!proven(id)) {
                    delete refMap.byRaw[id];
                    if (refMap.byRef[ref] === id) {
                        const seat = "dsh-reserved:" + ref;
                        refMap.byRef[ref] = seat;
                        refMap.byRaw[seat] = ref;
                    }
                }
            }
            target.state.messageRefs = refMap;
            target.state.nextBlockId = p.state.nextBlockId;
            target.state.nextRunId = p.state.nextRunId;
            for (const { b, original } of entries) {
                target.state.blocks.push(b);
                target.blockContents.set(b.blockId, original);
            }
            if (slice) {
                for (const entry of Object.values(slice.byRef)) witness.ccr[entry.rawId] = entry.hash;
                adoptContentStore(target, slice);
            }
            target.metadata.dshGenerationParent = p.id;
        }
    } else repair();
    if (!preview) {
        if (adopted.length && Object.keys(rejected).length) target.metadata.dshPartialRecovery = true;
        const boundary = target.metadata.nativeCompactionBoundary as Record<string, unknown> | undefined;
        if (adopted.length && boundary?.pendingRebase) {
            target.metadata.nativeCompactionBoundary = { ...boundary, pendingRebase: false, rebasedAt: Date.now() };
        }
        target.metadata.dshGenerationWitness = witness;
        markDirty(target);
    }
    return {
        adopted,
        rejected,
        skipped: adopted.length
            ? undefined
            : !scope.parentId
              ? "base-generation"
              : !emptyTarget
                ? "existing-target"
                : !p
                  ? "missing-parent"
                  : !old
                    ? "unwitnessed-parent"
                    : p.inFlight
                      ? "parent-busy"
                      : undefined,
    };
}
