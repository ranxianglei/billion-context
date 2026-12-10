import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { indexToRef, matchSession as matchSessionKernel, parseStoredPlaceholder, refForRaw, renderHandoff as renderHandoffKernel, renderMessage, type CompressionBlock, type MessageContentStore, type CoreMessage } from "acp-kernel";
import { blockContentSnapshot, type Session } from "./session.js";
import { SessionStore } from "./persist.js";
import { SqliteBackend, backendSelectionNotice, listBackendNames, openBackend, resolveBackendName, resolveMysqlDsn, selectedBackendRaw, type StorageBackend } from "./storage/backend.js";
import { fileStorageBackend, fileStorageMysqlDsn } from "./knobs.js";
import { UnifiedStore } from "./storage/store.js";
import { displaySessionTitle, firstBlockTopicLead, topicLeadFrom } from "./session-title.js";

interface ExportOptions {
    dir?: string;
    output?: string;
    full?: boolean;
    /** #2671 Phase 2c: render a deterministic JSONL dump (one record per
     * line) from the unified tables when the session is indexed, else from
     * the legacy tail. Generated artifact — never a source of truth. */
    jsonl?: boolean;
}

interface SessionSummary {
    id: string;
    title?: string;
    label?: string;
    protocol?: string;
    upstreamOrigin?: string;
    savedAt?: number;
    contextTokens?: number;
    blocks: number;
}

function fmtDate(ms: number | undefined): string {
    return ms ? new Date(ms).toISOString().replace("T", " ").slice(0, 19) + " UTC" : "—";
}

// #5765: per-block ledger metadata — covered message range, original/summary
// char counts, lifecycle status (active / retired / consumed).
function blockRefRange(b: CompressionBlock): string {
    // kernel-assigned raw refs (block-map.ts) — already in "mNNNNN" form.
    if (typeof b.startRef === "string" && typeof b.endRef === "string" && b.startRef.length > 0 && b.endRef.length > 0) return b.startRef === b.endRef ? b.startRef : `${b.startRef}–${b.endRef}`;
    return "n/a";
}

function blockLedgerLine(s: Session, b: CompressionBlock): string {
    let range = blockRefRange(b);
    if (range === "n/a") {
        const nums = b.effectiveMessageIds
            .map((id) => refForRaw(s.state.messageRefs, id))
            .filter((r): r is string => r !== null)
            .map((r) => Number(r.slice(1)))
            .filter((n) => Number.isInteger(n) && n >= 1);
        if (nums.length > 0) {
            if (nums.length === 1) {
                range = indexToRef(nums[0]);
            } else {
                // Loop instead of Math.min(...nums): tier-3 blocks of long
                // sessions can carry more ids than V8's argument-spread limit.
                let lo = Infinity;
                let hi = -Infinity;
                for (const n of nums) {
                    if (n < lo) lo = n;
                    if (n > hi) hi = n;
                }
                range = `${indexToRef(lo)}–${indexToRef(hi)}`;
            }
        }
    }
    const orig = blockContentSnapshot(s.blockContents, b)?.full.text.length;
    const status = !b.active ? "consumed" : b.retired ? "retired" : "active";
    return `messages ${range} · original ${orig !== undefined ? `${orig} chars` : "not cached"} · summary ${b.summary.length} chars · ${status}`;
}

export async function listSessions(opts: ExportOptions = {}): Promise<SessionSummary[]> {
    const store = new SessionStore({ dir: opts.dir, enabled: true });
    // One-shot store: the constructor opens index.db in unified modes, and
    // long-running callers (server exposure tick, web sessions index, plugin
    // lineage) would leak one SQLite connection per call and re-break the
    // Windows EPERM fix closeQuietly gave exportSession (#2690 review 4).
    try {
    // #2960 R2.1 fast path (full mode): serve summaries from one SQL over
    // the sessions table — no file parse, no Session hydration. Parity
    // contract: display title host_title ?? title; display time = latest
    // block created_at (0-block sessions sort last, savedAt undefined);
    // blocks = ALL blocks count.
    const fast = store.unifiedSessionSummaries();
    if (fast) {
        return fast
            .map((r) => ({
                id: r.sessionId,
                // #7595: display fallback — a stored subagent dispatch boilerplate
                // title falls back to the first block topic (host name wins).
                title: displaySessionTitle(r.hostTitle, r.title, topicLeadFrom(r.firstTopic, r.firstSummary)),
                label: r.label,
                protocol: r.protocol,
                upstreamOrigin: r.origin,
                savedAt: r.latestBlockAt ?? undefined,
                contextTokens: r.contextTokens,
                blocks: r.blocks,
            }))
            .sort((a, b) => (b.savedAt ?? 0) - (a.savedAt ?? 0));
    }
    const sessions = [...(await store.loadAll()).values()];
    sessions.sort((a, b) => latestBlockTime(b) - latestBlockTime(a));
    return sessions.map((s) => ({
        id: s.id,
        // #7595: display fallback — a stored subagent dispatch boilerplate
        // title falls back to the first block topic (host name wins).
        title: displaySessionTitle(s.meta.hostTitle, s.meta.title, firstBlockTopicLead(s.state.blocks)),
        label: s.meta.label,
        protocol: s.meta.protocol,
        upstreamOrigin: s.meta.upstreamOrigin,
        savedAt: latestBlockTime(s) || undefined,
        contextTokens: s.stats.contextTokens,
        blocks: s.state.blocks.length,
    }));
    } finally {
        store.closeQuietly();
    }
}

function latestBlockTime(s: Session): number {
    let latest = 0;
    for (const b of s.state.blocks) if (b.createdAt > latest) latest = b.createdAt;
    return latest;
}

/** Ends the reasoning cell inside a single assistant block. `renderMessage`
 *  emits `_reasoning_: …` with no terminator, so without it the handoff
 *  renderer folds the answer that follows into the collapsed thinking box.
 *  An HTML comment keeps the marker invisible in rendered Markdown. */
export const HANDOFF_THINK_END = "<!-- /reasoning -->";

function handoffCells(messages: CoreMessage[]): CoreMessage[] {
    return messages.map((m) => m.contentType === "reasoning"
        ? { ...m, text: (m.text ?? "").split("\n").map((line, index) =>
            index > 0 && line.trim() === HANDOFF_THINK_END ? line + "\n" + line : line
        ).join("\n").trimEnd() + "\n" + HANDOFF_THINK_END }
        : m);
}

export function renderHandoff(s: Session, full: boolean): string {
    const response = s.metadata.handoffResponse as { request?: unknown; messages?: unknown } | undefined;
    const reply = response?.request === s.stats.requests && Array.isArray(response.messages) && response.messages.every((m): m is CoreMessage =>
        m !== null && typeof m === "object" && typeof m.id === "string" && m.role === "assistant"
        && ["text", "reasoning", "tool-call"].includes(m.contentType)
        && [m.text, m.toolName, m.toolCallId].every((value) => value === undefined || typeof value === "string")
    ) ? response.messages : [];
    const messages = s.lastMessages;
    // Keep one assistant turn in arrival order, with explicit reasoning boundaries.
    const latestReply = reply.length ? "\n### assistant\n\n" + handoffCells(reply).map(renderMessage).join("\n") + "\n" : "";
    if (messages && messages.length > 0) {
        const folded = s.lastMessagesFolded === true;
        const base = renderHandoffKernel({
            coreMessages: handoffCells(messages),
            state: s.state,
            full,
            folded,
            meta: {
                // #7595: display fallback — a stored subagent dispatch boilerplate
                // title falls back to the first block topic (host name wins).
                title: displaySessionTitle(s.meta.hostTitle, s.meta.title, firstBlockTopicLead(s.state.blocks)),
                label: s.meta.label,
                sessionId: s.id,
                contextTokens: s.stats.contextTokens,
                extraBullets: [
                    ...(s.meta.protocol ? [`- protocol: ${s.meta.protocol}`] : []),
                    ...(s.meta.upstreamOrigin ? [`- upstream: ${s.meta.upstreamOrigin}`] : []),
                    `- requests: ${s.stats.requests}`,
                ],
            },
        });
        return base + latestReply + blockSummariesSection(s, full && folded, base);
    }

    // v2 fallback: no snapshot persisted. Block summaries (+ originals with
    // --full from the blockContents cache) are all that is recoverable offline.
    const lines: string[] = [];
    lines.push(`# billion-context session handoff`);
    lines.push("");
    // #7595: display fallback — a stored subagent dispatch boilerplate title
    // falls back to the first block topic (host name wins).
    lines.push(`- title: ${displaySessionTitle(s.meta.hostTitle, s.meta.title, firstBlockTopicLead(s.state.blocks)) ?? "(untitled)"}`);
    if (s.meta.label) lines.push(`- label: ${s.meta.label}`);
    lines.push(`- session id: ${s.id}`);
    if (s.meta.protocol) lines.push(`- protocol: ${s.meta.protocol}`);
    if (s.meta.upstreamOrigin) lines.push(`- upstream: ${s.meta.upstreamOrigin}`);
    lines.push(`- requests: ${s.stats.requests}`);
    if (s.stats.contextTokens) lines.push(`- last context tokens: ~${s.stats.contextTokens}`);
    lines.push(`- compression blocks: ${s.state.blocks.length} (active ${s.state.blocks.filter((b) => b.active).length})`);
    lines.push("");
    const active = s.state.blocks.filter((b) => b.active);
    if (active.length === 0) {
        lines.push(reply.length
            ? "No persisted request snapshot is available. Only the latest assistant response is included below."
            : "No active compression blocks and no persisted conversation snapshot (v2 session file). Original messages are only persisted when they are compressed into a block, so this session's conversation content is not available for export.");
        lines.push("");
    }
    // #5765: `active` includes retired blocks (they remain active — only their
    // view anchor is gone); consumed/inactive blocks stay excluded (#845 contract).
    for (const b of active) {
        lines.push(`## Block ${b.blockId}${b.topic ? ` — ${b.topic}` : ""}`);
        lines.push("");
        lines.push(`tier ${b.tier} · ~${b.compressedTokens} tokens compressed · ${fmtDate(b.createdAt)}`);
        lines.push(blockLedgerLine(s, b));
        lines.push("");
        lines.push(b.summary.trim());
        lines.push("");
        const content = blockContentSnapshot(s.blockContents, b);
        if (full && content) {
            lines.push(`### Original messages (${content.full.count})`);
            lines.push("");
            lines.push(content.full.text.trim());
            lines.push("");
        }
    }
    if (active.length > 0) {
        lines.push("---");
        lines.push("");
        lines.push("Paste the block summaries above into a new session to continue without the proxy.");
        lines.push("");
    }
    return lines.join("\n") + latestReply;
}

// #845: the kernel handoff never emits state.blocks[].summary, and the persisted
// snapshot keeps only the newest BILI_PERSIST_TAIL_TOKENS tail — a summary whose
// anchor fell outside that tail vanishes from the doc although it survives on
// disk in state.blocks[]. This section guarantees every active block's summary
// appears at least once. Originals attach only for folded snapshots — a
// non-folded --full export already contains every original message.
function blockSummariesSection(s: Session, includeOriginals: boolean, priorDoc: string): string {
    // #5765: retired blocks stay listed (they remain active — only their view
    // anchor is gone); consumed/inactive blocks stay excluded (#845 contract).
    const listed = s.state.blocks.filter((b) => b.active);
    if (listed.length === 0) return "";
    const lines: string[] = [];
    lines.push(`## Compressed block summaries`);
    lines.push("");
    for (const b of listed) {
        lines.push(`### Block ${b.blockId}${b.topic ? ` — ${b.topic}` : ""}`);
        lines.push("");
        lines.push(`tier ${b.tier} · ~${b.compressedTokens} tokens compressed · ${fmtDate(b.createdAt)}`);
        lines.push(blockLedgerLine(s, b));
        lines.push("");
        const summary = b.summary.trim();
        if (summary === "") {
            lines.push("_no summary recorded_");
        } else if (priorDoc.includes(summary)) {
            lines.push("_summary already shown in the conversation view above_");
        } else {
            lines.push(summary);
        }
        lines.push("");
        const content = includeOriginals ? blockContentSnapshot(s.blockContents, b) : undefined;
        if (content) {
            lines.push(`#### Original messages (${content.full.count})`);
            lines.push("");
            lines.push(content.full.text.trim());
            lines.push("");
        }
    }
    return lines.join("\n");
}

function matchSession(sessions: Session[], selector: string): Session[] {
    return matchSessionKernel(sessions, selector, (s) => s.meta.label);
}

function safeJson(raw: string | null | undefined): unknown {
    if (!raw) return undefined;
    try {
        return JSON.parse(raw);
    } catch {
        return raw;
    }
}

function ccrOriginals(store: MessageContentStore | null): Map<string, string> {
    const originals = new Map<string, string>();
    if (store) for (const [ref, entry] of Object.entries(store.byRef)) {
        const payload = typeof entry?.hash === "string" ? store.byHash[entry.hash] : undefined;
        if (typeof payload === "string") originals.set(ref, payload);
    }
    return originals;
}

/** JSONL dump rendered from the unified tables (#2671 Phase 2c). One JSON
 * record per line: a session header, then messages ordered by seq (CCR
 * placeholders dereferenced to their stored originals when `full`; retired
 * rows included carrying `retiredAt`, live rows omit it — #4390/#4664), then
 * blocks ordered by ord, then dead refs. Deterministic for a given store
 * state; a generated artifact, never a source of truth. */
// #3931: consumes the StorageBackend contract (not UnifiedStore) — the
// jsonl renderer is the step-1 seam proof: it runs unchanged against the
// mysql backend once that lands.
export async function renderSessionJsonlFromTables(backend: StorageBackend, sessionId: string, full: boolean, extraCcr?: ReadonlyMap<string, string>): Promise<string> {
    const row = await backend.getSessionRow(sessionId);
    if (!row) throw new Error(`session ${sessionId} is not in the unified index`);
    const lines: string[] = [];
    lines.push(
        JSON.stringify({
            type: "session",
            v: 1,
            source: "unified",
            sessionId: row.sessionId,
            ...(row.parentSessionId ? { parentSessionId: row.parentSessionId } : {}),
            ...(row.forkPointSeq != null ? { forkPointSeq: row.forkPointSeq } : {}),
            ...(row.protocol ? { protocol: row.protocol } : {}),
            ...(row.label ? { label: row.label } : {}),
            ...(row.title ? { title: row.title } : {}),
            ...(row.hostTitle ? { hostTitle: row.hostTitle } : {}),
            status: row.status,
            createdAt: row.createdAt,
            lastSeen: row.updatedAt,
            stats: safeJson(row.statsJson),
            tail: safeJson(row.tailJson),
        }),
    );
    // CCR entries contain reference metadata; originals live in byHash.
    // The on-disk store fills gaps in the indexed mirror.
    const ccr = ccrOriginals(full ? await backend.getCcr(sessionId) : null);
    if (extraCcr) for (const [k, v] of extraCcr) if (!ccr.has(k)) ccr.set(k, v);
    // #4664: historian read — include retired (tombstoned) rows so a rewound
    // session exports its full history; live rows omit `retiredAt`.
    const legacyRows = await backend.getMessages(sessionId, { includeRetired: true });
    if (legacyRows.length > 0) {
        for (const m of legacyRows) {
            let message: unknown;
            try {
                message = JSON.parse(m.content);
            } catch {
                message = { raw: m.content };
            }
            if (full && message !== null && typeof message === "object" && "text" in message && typeof message.text === "string") {
                const ph = parseStoredPlaceholder(message.text);
                const payload = ph ? ccr.get(ph.ref) : undefined;
                if (payload !== undefined) message = { ...message, text: payload, dereferencedFrom: ph!.ref };
            }
            lines.push(JSON.stringify({ type: "message", seq: m.seq, rawId: m.msgId, ref: m.ref, refNum: m.refNum ?? undefined, role: m.role, kind: m.kind ?? undefined, ...(m.retiredAt != null ? { retiredAt: m.retiredAt } : {}), message }));
        }
    } else {
        // #8453: an egress-only session keeps its conversation in the op log
        // (egress_flow), not the legacy `messages` table — KDD #25 leaves the
        // table absent, so getMessages returns [] and the dump would be a
        // header-only stub. Materialize the core messages from the op log (the
        // same rebuild the wire lanes serve) so the export carries the history.
        // Egress bytes are the final core JSON with no content table, so there
        // is no CCR to dereference and no ref/kind/retiredAt to project.
        const egress = await backend.getEgressExportMessages?.(sessionId);
        if (egress) {
            for (const e of egress) {
                lines.push(JSON.stringify({ type: "message", seq: e.rid, rawId: e.msgid, role: e.role, message: e.message }));
            }
        }
    }
    for (const b of await backend.getBlocks(sessionId)) {
        // #5765: lifecycle flags ride the verbatim payload blob (the table
        // projection predates them); parse failure degrades to absent fields.
        let payload: { retired?: boolean; rewrittenAt?: number } | undefined;
        try { payload = JSON.parse(b.payloadJson) as { retired?: boolean; rewrittenAt?: number }; } catch { /* legacy row */ }
        lines.push(
            JSON.stringify({
                type: "block",
                ord: b.ord,
                blockId: b.blockId,
                tier: b.tier,
                startSeq: b.startSeq,
                endSeq: b.endSeq,
                startRef: b.startRef,
                endRef: b.endRef,
                active: b.active,
                createdAt: b.createdAt,
                ...(b.supersedesBlockId ? { supersedesBlockId: b.supersedesBlockId } : {}),
                ...(payload?.retired ? { retired: true } : {}),
                ...(payload?.rewrittenAt != null ? { rewrittenAt: payload.rewrittenAt } : {}),
                summary: safeJson(b.summary),
                one: safeJson(b.one),
            }),
        );
    }
    const dead = await backend.getDeadRefs(sessionId);
    if (dead.length > 0) lines.push(JSON.stringify({ type: "deadRefs", refs: dead.map((d) => ({ ref: d.ref, refNum: d.refNum, recordedAt: d.recordedAt })) }));
    return `${lines.join("\n")}\n`;
}

/** JSONL fallback when no unified index exists: the legacy record's tail
 * snapshot + block summaries + CCR store. The header says so. */
export function renderSessionJsonlFromSession(s: Session, full: boolean, contentStore?: MessageContentStore | null): string {
    const lines: string[] = [];
    lines.push(
        JSON.stringify({
            type: "session",
            v: 1,
            source: "legacy-tail",
            sessionId: s.id,
            ...(s.meta.label ? { label: s.meta.label } : {}),
            ...(s.meta.hostTitle ?? s.meta.title ? { title: s.meta.hostTitle ?? s.meta.title } : {}),
            ...(s.meta.protocol ? { protocol: s.meta.protocol } : {}),
            createdAt: s.createdAt,
            lastSeen: s.lastSeen,
            stats: { requests: s.stats.requests, contextTokens: s.stats.contextTokens },
        }),
    );
    const store = contentStore ?? s.contentStore;
    const entryFor = (ref: string): string | undefined => {
        const entry = store?.byRef[ref];
        if (!entry) return undefined;
        return store.byHash[entry.hash];
    };
    for (const [i, m] of (s.lastMessages ?? []).entries()) {
        const message = m as unknown as Record<string, unknown>;
        let out = message;
        if (full && typeof message.text === "string") {
            const ph = parseStoredPlaceholder(message.text);
            const payload = ph ? entryFor(ph.ref) : undefined;
            if (payload !== undefined) out = { ...message, text: payload, dereferencedFrom: ph!.ref };
        }
        lines.push(JSON.stringify({ type: "message", seq: i, rawId: m.id, role: m.role, message: out }));
    }
    for (const [i, b] of s.state.blocks.entries()) {
        const orig = blockContentSnapshot(s.blockContents, b)?.full.text.length;
        lines.push(
            JSON.stringify({
                type: "block",
                ord: i,
                blockId: b.blockId,
                tier: b.tier,
                startRef: b.startRef,
                endRef: b.endRef,
                active: b.active,
                createdAt: b.createdAt,
                ...(b.retired ? { retired: true } : {}),
                ...(b.rewrittenAt != null ? { rewrittenAt: b.rewrittenAt } : {}),
                ...(orig !== undefined ? { originalChars: orig } : {}),
                summaryChars: b.summary.length,
                summary: { text: b.summary, compressedTokens: b.compressedTokens, tier: b.tier },
            }),
        );
    }
    const dead = s.state.deadRefs ?? [];
    if (dead.length > 0) lines.push(JSON.stringify({ type: "deadRefs", refs: dead }));
    return `${lines.join("\n")}\n`;
}

async function renderSelectedSessionJsonl(store: SessionStore, session: Session, full: boolean): Promise<string> {
    // Backend-aware open (#3388 step 2): storage.backend="mysql" + a DSN
    // exports straight from MySQL; everything else (and every fallback)
    // stays on the local sqlite index. A mysql failure degrades to the
    // legacy-tail renderer exactly like a corrupt index does.
    const backendName = resolveBackendName(process.env, fileStorageBackend());
    if (backendName === "mysql") {
        const dsn = resolveMysqlDsn(process.env, fileStorageMysqlDsn());
        if (dsn.length > 0) {
            try {
                const backend = await openBackend("mysql", dsn);
                try {
                    await backend.init?.();
                    if (await backend.getSessionRow(session.id)) {
                        return await renderSessionJsonlFromTables(backend, session.id, full);
                    }
                } finally {
                    await backend.close();
                }
            } catch (err) {
                process.stderr.write(`[export] mysql backend unreadable (${String(err)}) — falling back to the local index
`);
            }
        }
    }
    const index = path.join(store.dir, "index.db");
    const encrypted = process.env.BILI_ENCRYPTION_KEY !== undefined && process.env.BILI_ENCRYPTION_KEY !== "";
    if (existsSync(index) && !encrypted) {
        // #3931: the selection is enforced at open time, mirroring the lane-boot
        // split — a registered-but-unshipped choice (mysql, step 2) fails here
        // with its documented backend error before any file access, so a deliberate
        // selection never silently reads sqlite; a typo'd name warns once and reads sqlite.
        const selected = selectedBackendRaw(process.env, fileStorageBackend());
        if (selected && selected !== "sqlite") {
            if (listBackendNames().includes(selected)) {
                // #3931 step 2: open is async now. The contract from the
                // #3932 review holds — a deliberate selection never
                // silently reads sqlite: without a DSN the open rejects
                // with the documented error (bubbles out of the export);
                // with a DSN the probe opens + closes cleanly (the real
                // mysql export above already ran; if it degraded, its
                // stderr notice announced the sqlite fallback).
                const probe = await openBackend(selected, selected === "mysql" ? resolveMysqlDsn(process.env, fileStorageMysqlDsn()) : index);
                await probe.close();
            } else {
                const notice = backendSelectionNotice(selected);
                if (notice) process.stderr.write(`[export] ${notice}\n`);
            }
        }
        // Guarded open: a corrupt/foreign index.db must degrade to the
        // legacy-tail renderer, not fail the export (#2690 review notes).
        // Encryption gates the read for the same reason the ingest side
        // does — index.db holds cleartext payloads, so an encrypted lane
        // must never read from it.
        try {
            // #3931 step 2: openBackend is async (network backends
            // open a pool + DDL init); the sqlite path resolves
            // immediately.
            const backend = await openBackend("sqlite", index);
            try {
                if (await backend.getSessionRow(session.id)) {
                    const disk = store.loadContentStore(session);
                    const extra = disk ? ccrOriginals(disk) : undefined;
                    return await renderSessionJsonlFromTables(backend, session.id, full, extra);
                }
            } finally {
                await backend.close();
            }
        } catch (err) {
            process.stderr.write(`[export] unified index unreadable (${String(err)}) — falling back to the legacy-tail renderer\n`);
        }
    }
    return renderSessionJsonlFromSession(session, full, store.loadContentStore(session));
}

const NO_PERSISTED_SESSIONS = "No persisted sessions found. Sessions are written under the sessions directory once the proxy has served a request (compression state, compressed originals, and a bounded folded-view snapshot of the recent conversation).";

/** #5062 (found while analyzing #5026): resolve which session a selector picks
 *  WITHOUT decoding every session on this machine. Unified mode answers from
 *  one SQL over the sessions table — the same authority `bili export` lists
 *  from (#2960 R2.1) — then hydrates only that id; previously loadAll()
 *  decoded every persisted session (all blocks, all retained originals)
 *  before exporting one, which OOM'd the documented handoff workaround at
 *  #5026 scale. Without a unified index the historical full scan stays the
 *  only option; a summary row that fails to hydrate degrades to it too. */
async function resolveSingleSession(store: SessionStore, selector: string): Promise<Session | "empty"> {
    const sums = store.unifiedSessionSummaries();
    if (sums) {
        if (sums.length === 0) return "empty";
        const cands = sums.map((r) => ({ id: r.sessionId, label: r.label, protocol: r.protocol, origin: r.origin }));
        const matches = matchSessionKernel(cands, selector, (c) => c.label);
        if (matches.length === 0) throw new Error(`no session matches "${selector}" (run "bili export" to list sessions)`);
        if (matches.length > 1) throw new Error(`selector "${selector}" matches ${matches.length} sessions (${matches.map((m) => m.id).join(", ")}); use the full session id`);
        const hit = matches[0]!;
        const loaded = store.loadSync(hit.id, { protocol: hit.protocol, upstreamOrigin: hit.origin });
        if (loaded) return loaded;
        process.stderr.write(`[export] unified row for ${hit.id} did not hydrate — falling back to a full scan\n`);
    }
    const all = [...(await store.loadAll()).values()];
    if (all.length === 0) return "empty";
    const matches = matchSession(all, selector);
    if (matches.length === 0) throw new Error(`no session matches "${selector}" (run "bili export" to list sessions)`);
    if (matches.length > 1) throw new Error(`selector "${selector}" matches ${matches.length} sessions (${matches.map((m) => m.id).join(", ")}); use the full session id`);
    return matches[0]!;
}

export async function exportSession(selector: string | undefined, opts: ExportOptions = {}): Promise<string> {
    const store = new SessionStore({ dir: opts.dir, enabled: true });
    try {
    if (!selector) {
        const list = await listSessions(opts);
        if (list.length === 0) return NO_PERSISTED_SESSIONS;
        const rows = list.map((s) =>
            `${s.id}${s.label ? `  label=${s.label}` : ""}${s.protocol ? `  [${s.protocol}]` : ""}  blocks=${s.blocks}${s.contextTokens ? `  ctx~${s.contextTokens}` : ""}  ${s.title ?? ""}`
        );
        return ["Persisted sessions:", "", ...rows.map((r) => `  ${r}`), "", "Usage: bili export <session-id|label> [--output handoff.md] [--full]"].join("\n");
    }
    const target = await resolveSingleSession(store, selector);
    if (target === "empty") return NO_PERSISTED_SESSIONS;
    const content = opts.jsonl
        ? await renderSelectedSessionJsonl(store, target, opts.full ?? false)
        : renderHandoff(target, opts.full ?? false);
    if (opts.output) {
        mkdirSync(path.dirname(path.resolve(opts.output)), { recursive: true });
        writeFileSync(opts.output, content, "utf8");
        return `written to ${opts.output}`;
    }
    return content;
    } finally {
        // The one-shot store holds index.db open in unified modes; close it or
        // Windows callers cannot delete their temp dirs (EPERM).
        store.closeQuietly();
    }
}
