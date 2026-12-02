// A DSH replacement is a new ledger. Only the first full request can seed it.
// Wire witnesses are made before prepare: CoreMessage.id omits e.g. tool ids,
// signatures and media. Never infer that an older, unwitnessed fold is safe.
import { createHash } from "node:crypto";
import {
    BLOCKED_REF,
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
import { markDirty, type Session } from "./session.js";
import { getStore } from "./persist.js";
import { adoptContentStore, cloneStoreForRefs, contentStoreOf } from "./store.js";

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
type Witness = {
    sid: string;
    generation: number;
    wire: string;
    order: string[];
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
    return { rows, hashes, grouped };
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
    const witness: Witness = {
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
    const emptyTarget = !!scope.parentId && fresh(target) && !Object.keys(storeOf(target).byRef).length;
    const p = scope.parentId && emptyTarget ? parentOf(scope.parentId) : undefined;
    const old = witnessOf(p);
    const rejected: Record<string, string> = {},
        adopted: string[] = [];
    if (
        p &&
        p.inFlight === 0 &&
        p.id === scope.parentId &&
        p.metadata.pluginAgent === "dsh" &&
        old?.sid === scope.sid &&
        old.generation === scope.generation - 1 &&
        old.wire === wire &&
        p.meta.upstreamOrigin === target.meta.upstreamOrigin
    ) {
        const refs = p.state.messageRefs;
        const from = new Map(old.order.map((id, i) => [id, i])),
            to = new Map(view.rows.map((m, i) => [m.id, i]));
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
        const counts = new Map<string, number>();
        for (const b of roots) for (const id of b.effectiveMessageIds) counts.set(id, (counts.get(id) ?? 0) + 1);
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
                if (!b.directMessageIds.every((id) => b.effectiveMessageIds.includes(id))) return "dependency-conflict";
                let oldPos = -1,
                    newPos = -1;
                const ordered = [...b.effectiveMessageIds].sort((a, c) => (from.get(a) ?? -1) - (from.get(c) ?? -1));
                if (ordered.some((id) => !from.has(id) || !to.has(id))) return "missing-source";
                for (const id of ordered) {
                    const a = from.get(id),
                        z = to.get(id);
                    if (a === undefined || z === undefined) return "missing-source";
                    if (!ids.has(id) || counts.get(id)! > 1) return "overlap";
                    if (a <= oldPos || z <= newPos) return "order-conflict";
                    oldPos = a;
                    newPos = z;
                    if (!old!.hashes[id] || old!.hashes[id] !== view!.hashes[id]) return "unproven-content";
                    const m = view!.rows[z]!,
                        ref = refs.byRaw[id];
                    if (id === lastUser || z === view!.rows.length - 1) return "protected";
                    if (
                        !ref ||
                        ref === BLOCKED_REF ||
                        refs.byRef[ref] !== id ||
                        isMessageProtectedWithPairing(m, config, calls) ||
                        isMessageLatestProtected(m, latest)
                    )
                        return "protected";
                    if (!view!.grouped.get(m.wireIndex!)?.every((k) => ids.has(k))) return "split-wire-unit";
                    if (m.toolCallId) {
                        const pair = pairs.get(m.toolCallId)!;
                        if (
                            pair.length !== 2 ||
                            pair[0]?.contentType !== "tool-call" ||
                            pair[1]?.contentType !== "tool-result" ||
                            !pair.every((x) => ids.has(x.id))
                        )
                            return "tool-pair";
                    }
                    const entry = store.byRef[ref];
                    // CCR is optional. Distinguish "never stored" (full
                    // block archive below is authoritative) from a lost payload.
                    if (old!.ccr?.[id] && old!.ccr[id] !== entry?.hash) return "missing-original";
                    if (
                        entry &&
                        (entry.rawId !== id ||
                            store.byHash[entry.hash] !== (m.text ?? "") ||
                            hash(store.byHash[entry.hash]!) !== entry.hash)
                    )
                        return "missing-original";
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
                    const marker = /\x3cacp(?: [a-z_]+="[^"\x3c\x3e\n]{0,128}")\x3e(m\d+)\x3c\/acp\x3e\n/y;
                    marker.lastIndex = pos;
                    const match = marker.exec(originals.full.text);
                    if (match && match[1] === refs.byRaw[id]) pos = marker.lastIndex;
                    const text = m.text ?? "";
                    if (!originals.full.text.startsWith(text, pos)) return "missing-original";
                    pos += text.length;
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
            for (const bid of closure) {
                const b = byId.get(bid)!;
                // Do not rewrite free text. A dangling citation disqualifies
                // the block; all inherited references retain their old names.
                for (const [ref] of (b.summary + " " + (b.previousSummary ?? "")).matchAll(/\b(?:m\d{4,}|b\d+)\b/g)) {
                    if (!(ref.startsWith("m") ? ids.has(refs.byRef[ref]!) : closure.has(ref)))
                        issue ??= "unresolved-citation";
                }
            }
            if (issue) {
                rejected[root.blockId] = issue;
                continue;
            }
            adopted.push(root.blockId);
            for (const id of closure) selected.add(id);
            for (const id of ids) selectedRefs.add(refs.byRaw[id]!);
        }
        if (selected.size && !preview) {
            const entries = [...selected].map((id) => {
                const b = structuredClone(byId.get(id)!);
                // Seq intervals refer to the OLD unified transcript. Only
                // exact raw-id membership is valid in the child.
                delete b.startSeq;
                delete b.endSeq;
                return { b, original: structuredClone(p.blockContents.get(id)!) };
            });
            const slice = cloneStoreForRefs(store, selectedRefs);
            // Reserve even dead ref seats: a future ledgerSeq assignment
            // may choose a hole below the ordinary high-water mark.
            const refMap = structuredClone(refs);
            for (const [id, ref] of Object.entries(refMap.byRaw)) {
                if (ref !== BLOCKED_REF && (!old.hashes[id] || old.hashes[id] !== view.hashes[id])) {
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
    }
    if (!preview) {
        target.metadata.dshGenerationWitness = witness;
        markDirty(target);
    }
    return {
        adopted,
        rejected,
        skipped: !scope.parentId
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
