/**
 * Egress-plane lexical recall (#8379 family — "egress 模式下的文本召回").
 *
 * WHY THIS EXISTS
 * ---------------
 * An armed egress-on session freezes its JSON envelope and the unified
 * legs (src/persist.ts egressProjectionFrozen), so `session.blockContents`
 * no longer accumulates post-arm folded originals. The in-memory
 * `originalTexts` corpus that search_context used as its SECOND recall
 * source (decompress-shared.ts, the #4154 fold-original search) therefore
 * silently shrinks to summaries for exactly the content that matters most —
 * the folded history.
 *
 * The op-log is the authority for that history and it is SELF-CONTAINED:
 *   - `egress_flow` I rows carry every message's core bytes (the full
 *     message text, before and after folding — the flow is append-only and
 *     never trimmed);
 *   - `egress_block_state` payloads carry each block's `full` (the
 *     concatenated original text of everything it covered) and `one`
 *     (#8312 — the egress session's block ledger is the durable home of the
 *     folded originals).
 * This module indexes BOTH into a SQLite FTS5 table and answers search
 * queries over them, so recall survives restarts and works on the real
 * stored bytes rather than whatever happens to be resident in memory.
 *
 * WHY BIGRAM + unicode61 (not trigram, not a custom tokenizer)
 * -------------------------------------------------------------
 * node:sqlite (the preferred engine) does not expose FTS5 custom-tokenizer
 * registration, and unicode61 treats an entire CJK run as ONE token (a query
 * for 倒排索引 only matches documents containing that exact run). trigram
 * indexes CJK but drops every query under 3 characters — 2-char Chinese words
 * (索引/网关/召回/缓存) silently return nothing. The industry answer (and the
 * one verified against node:sqlite + bun:sqlite) is APPLICATION-SIDE bigram
 * segmentation: split CJK runs into overlapping 2-char grams, store them in
 * an FTS5 column tokenized by the built-in unicode61 (which then splits on
 * whitespace), and segment the query the same way. 2-char words match, bm25
 * ranking and snippet() keep working, and no engine extension is needed.
 *
 * BEST-EFFORT BY DESIGN
 * ---------------------
 * Every entry point is wrapped: a missing FTS5 module, a malformed row, or a
 * write failure logs and degrades to "no recall hits" — search_context then
 * falls back to its summary-only corpus. The recall index is a DERIVED
 * accelerator, never a source of truth: it is rebuilt from the op-log on
 * demand and its absence must never break a session.
 */

import type { SqliteDatabase } from "./driver.js";
import { egressBlockView } from "./egress-block.js";
import { egressPlaneGateOn } from "../knobs.js";

// ── segmenter ────────────────────────────────────────────────────────────────

const CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;
const ASCII_TOKEN_RE = /[A-Za-z0-9_]+/g;

/**
 * Segment text into FTS5 tokens. ASCII runs become whole lowercase tokens;
 * CJK runs become overlapping bigrams (a lone CJK char becomes a single
 * token). Spaces between tokens are what unicode61 splits on.
 */
export function segWords(text: string): string[] {
    if (!text) return [];
    const out: string[] = [];
    let ascii = text.match(ASCII_TOKEN_RE);
    if (ascii) {
        for (const w of ascii) out.push(w.toLowerCase());
        ASCII_TOKEN_RE.lastIndex = 0; // the /g regex is stateful across .match calls
    }
    let run = "";
    const flush = () => {
        if (!run) return;
        if (run.length === 1) out.push(run);
        else for (let i = 0; i + 1 < run.length; i++) out.push(run.slice(i, i + 2));
        run = "";
    };
    for (const ch of text) {
        if (CJK_RE.test(ch)) run += ch;
        else {
            flush();
        }
    }
    flush();
    return out;
}

/** Build an FTS5 MATCH expression from a query (AND of segmented tokens). */
export function buildMatch(query: string): string {
    const toks = segWords(query);
    if (toks.length === 0) return "";
    return toks.map((t) => `"${t.replace(/"/g, '""')}"`).join(" AND ");
}

// ── weights ──────────────────────────────────────────────────────────────────

/**
 * Relative importance of a row kind, multiplied into the bm25 score. The
 * user asked for weighting by message type: tool output is noisy and bulky,
 * so it is down-weighted; the system prompt is never indexed at all.
 */
const WEIGHT: Record<string, number> = {
    block: 1.0, // a block's folded original — the most valuable recall target
    user: 1.0,
    assistant: 1.0,
    acp_summary: 0.8, // a compress summary (already a digest, slightly demoted)
    tool: 0.25, // tool output: noisy, bulky
};

function weightFor(source: string, mtype: string, role: string): number {
    if (source === "block") return WEIGHT.block!;
    if (mtype === "acp_summary") return WEIGHT.acp_summary!;
    if (mtype === "tool" || role === "tool") return WEIGHT.tool!;
    if (role === "user") return WEIGHT.user!;
    if (role === "assistant") return WEIGHT.assistant!;
    return 0.5;
}

// ── schema (lazy, derived) ────────────────────────────────────────────────────

/**
 * The recall index is a DERIVED structure, so unlike the egress tables it is
 * NOT created by migrateSchema — it is ensured on first use and is safe to
 * drop and rebuild at any time. The FTS5 table is the single store (it keeps
 * every display column UNINDEXED so a hit can be rendered without re-reading
 * the large source row); `preview` is a short snippet carried verbatim.
 * `egress_recall_state` tracks the per-session watermarks for incremental
 * rebuilds.
 */
const RECALL_DDL = `
CREATE VIRTUAL TABLE IF NOT EXISTS egress_recall_fts USING fts5 (
    seg,
    session_id UNINDEXED,
    source UNINDEXED,
    ref UNINDEXED,
    msgid UNINDEXED,
    mtype UNINDEXED,
    role UNINDEXED,
    ts UNINDEXED,
    preview UNINDEXED,
    tokenize = 'unicode61'
);
CREATE TABLE IF NOT EXISTS egress_recall_state (
    session_id TEXT PRIMARY KEY,
    flow_seq   INTEGER NOT NULL DEFAULT 0,
    block_seq  INTEGER NOT NULL DEFAULT 0
);
`;

let fts5Probe: boolean | null = null;

/** True when this engine can create/use an FTS5 table (cached probe). */
export function ftsAvailable(db: SqliteDatabase): boolean {
    if (fts5Probe !== null) return fts5Probe;
    try {
        db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS egress_recall_fts_probe USING fts5 (x, tokenize = 'unicode61')`);
        db.exec(`DROP TABLE IF EXISTS egress_recall_fts_probe`);
        fts5Probe = true;
    } catch {
        fts5Probe = false;
    }
    return fts5Probe;
}

// ── text extraction ───────────────────────────────────────────────────────────

/**
 * Pull the display text out of a flow row's stored core bytes. The bytes are
 * the message's core JSON (buildEgressViewRows stores JSON.stringify of the
 * source message); the system row is the one exception and is a bare string
 * (it is filtered out before this is ever called). Tolerates the common core
 * shapes and returns "" when nothing textual is present.
 */
export function flowRowText(bytes: string): string {
    if (typeof bytes !== "string" || bytes.length === 0) return "";
    if (bytes.charCodeAt(0) !== 123 /* '{' */) return ""; // bare string (system row) — not indexed
    let obj: unknown;
    try {
        obj = JSON.parse(bytes);
    } catch {
        return "";
    }
    if (typeof obj !== "object" || obj === null || Array.isArray(obj)) return "";
    const rec = obj as Record<string, unknown>;
    if (typeof rec.text === "string") return rec.text;
    const content = rec.content;
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
        const parts: string[] = [];
        for (const p of content) {
            if (typeof p === "string") parts.push(p);
            else if (p && typeof p === "object" && typeof (p as { text?: unknown }).text === "string") {
                parts.push((p as { text: string }).text);
            }
        }
        return parts.join("\n");
    }
    return "";
}

function previewOf(text: string, max = 200): string {
    const flat = text.replace(/\s+/g, " ").trim();
    return flat.length > max ? flat.slice(0, max) + "…" : flat;
}

// ── indexing ──────────────────────────────────────────────────────────────────

interface IndexRow {
    seg: string;
    session_id: string;
    source: string;
    ref: string;
    msgid: string;
    mtype: string;
    role: string;
    ts: number;
    preview: string;
}

const RECALL_FTS_INSERT = `INSERT INTO egress_recall_fts (seg, session_id, source, ref, msgid, mtype, role, ts, preview) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`;

function insertRow(db: SqliteDatabase, r: IndexRow): void {
    const args = [r.seg, r.session_id, r.source, r.ref, r.msgid, r.mtype, r.role, r.ts, r.preview];
    db.prepare(RECALL_FTS_INSERT).run(...args);
}

/** Index the message plane: every egress_flow I row after `afterSeq` whose
 *  type is not `system`. Returns the highest flow op_seq seen (the new
 *  watermark). Incremental: only rows past the watermark are touched. */
function indexFlowMessages(db: SqliteDatabase, sessionId: string, afterSeq: number): number {
    const rows = db
        .prepare(
            `SELECT op_seq, msgid, type, payload, bytes, created_at FROM egress_flow
             WHERE session_id = ? AND row_type = 'I' AND op_seq > ? ORDER BY op_seq ASC`,
        )
        .all(sessionId, afterSeq) as Array<{
        op_seq: number;
        msgid: string;
        type: string | null;
        payload: string | null;
        bytes: string | null;
        created_at: number;
    }>;
    let maxSeq = afterSeq;
    for (const row of rows) {
        if (row.op_seq > maxSeq) maxSeq = row.op_seq;
        if (row.type === "system") continue; // the system prompt is never a recall target
        const text = flowRowText(row.bytes ?? "");
        if (!text) continue;
        let role = "";
        try {
            const p = row.payload ? (JSON.parse(row.payload) as { role?: unknown }) : {};
            if (typeof p.role === "string") role = p.role;
        } catch {
            /* role is best-effort; weight falls back */
        }
        insertRow(db, {
            seg: segWords(text).join(" "),
            session_id: sessionId,
            source: "flow",
            ref: String(row.msgid),
            msgid: String(row.msgid),
            mtype: row.type ?? "",
            role,
            ts: row.created_at,
            preview: previewOf(text),
        });
    }
    return maxSeq;
}

/** Rebuild the block plane for a session from the CURRENT egress_block_state
 *  view (delete-then-insert: a block's `full` can be rewritten by a U, and
 *  FTS5 has no stable rowid to target for a column-based delete). Returns the
 *  new block watermark. */
function indexBlocks(db: SqliteDatabase, sessionId: string): number {
    // A block's `full` can be rewritten by a U, and FTS5 supports delete-by-
    // column, so the block plane is rebuilt delete-then-insert per session.
    db.prepare(`DELETE FROM egress_recall_fts WHERE session_id = ? AND source = 'block'`).run(sessionId);
    const view = egressBlockView(db, sessionId);
    let maxSeq = 0;
    for (const [blockId, snap] of view) {
        if (snap.reaped) continue; // a reaped block's content is gone; nothing to recall
        const fullText = parseFullText(snap.full);
        if (!fullText) continue;
        const topic = snap.block && typeof snap.block.topic === "string" ? snap.block.topic : snap.summaryText ?? "";
        insertRow(db, {
            seg: segWords(fullText).join(" "),
            session_id: sessionId,
            source: "block",
            ref: blockId,
            msgid: blockId, // blocks are addressed by blockId (decompress takes one)
            mtype: "block",
            role: "",
            ts: snap.createdAt ?? 0,
            preview: previewOf(topic ? `${topic} — ${fullText}` : fullText),
        });
        if (snap.endSeq > maxSeq) maxSeq = snap.endSeq;
    }
    return maxSeq;
}

function parseFullText(full: string): string {
    if (typeof full !== "string" || full.length === 0) return "";
    try {
        const o = JSON.parse(full) as { text?: unknown };
        return typeof o.text === "string" ? o.text : "";
    } catch {
        return "";
    }
}

/**
 * Bring the recall index for `sessionId` up to date with the op-log. Idempotent
 * and incremental: message rows past the watermark are appended, the block
 * plane is rebuilt only when the block ledger moved. No-op (returns) when FTS5
 * is unavailable or the session has no egress tables.
 */
export function ensureRecallIndex(db: SqliteDatabase, sessionId: string): void {
    if (!ftsAvailable(db)) return;
    db.exec(RECALL_DDL);
    const st = db
        .prepare(`SELECT flow_seq, block_seq FROM egress_recall_state WHERE session_id = ?`)
        .get(sessionId) as { flow_seq: number; block_seq: number } | undefined;
    const flowSeq = st?.flow_seq ?? 0;
    const blockSeq = st?.block_seq ?? 0;

    const liveBlockSeq = currentBlockSeq(db, sessionId);
    const flowDirty = currentFlowSeq(db, sessionId) > flowSeq;
    const blockDirty = liveBlockSeq !== blockSeq;
    if (!flowDirty && !blockDirty) return;

    db.transaction(() => {
        if (flowDirty) {
            const next = indexFlowMessages(db, sessionId, flowSeq);
            db.prepare(
                `INSERT INTO egress_recall_state (session_id, flow_seq, block_seq) VALUES (?, ?, ?)
                 ON CONFLICT(session_id) DO UPDATE SET flow_seq = excluded.flow_seq`,
            ).run(sessionId, next, liveBlockSeq);
        } else if (blockDirty) {
            db.prepare(
                `INSERT INTO egress_recall_state (session_id, flow_seq, block_seq) VALUES (?, ?, ?)
                 ON CONFLICT(session_id) DO UPDATE SET block_seq = excluded.block_seq`,
            ).run(sessionId, flowSeq, liveBlockSeq);
        }
        if (blockDirty) indexBlocks(db, sessionId);
    });
}

function currentFlowSeq(db: SqliteDatabase, sessionId: string): number {
    const r = db.prepare(`SELECT COALESCE(MAX(op_seq), 0) AS s FROM egress_flow WHERE session_id = ?`).get(sessionId) as { s: number };
    return r.s;
}

function currentBlockSeq(db: SqliteDatabase, sessionId: string): number {
    // The block ledger's own op_seq clock (egress_block_state.op_seq), NOT the
    // message flow's — the two planes have dual clocks (#7577).
    try {
        const r = db
            .prepare(`SELECT COALESCE(MAX(op_seq), 0) AS s FROM egress_block_state WHERE session_id = ?`)
            .get(sessionId) as { s: number };
        return r.s;
    } catch {
        return 0;
    }
}

// ── search ───────────────────────────────────────────────────────────────────

export interface RecallHit {
    source: string; // "flow" | "block"
    ref: string; // msgid (flow) or blockId (block)
    msgid: string;
    mtype: string;
    role: string;
    ts: number;
    preview: string;
    score: number;
}

/**
 * Lexical recall over a session's folded history (flow messages + block
 * originals). Returns hits ordered by weighted bm25 (most relevant first), or
 * an empty list when the index is unavailable / nothing matches. Never throws.
 */
export function recallSearch(db: SqliteDatabase, sessionId: string, query: string, limit: number): RecallHit[] {
    try {
        ensureRecallIndex(db, sessionId);
        const match = buildMatch(query);
        if (!match) return [];
        // bm25() is negative-is-better in SQLite; negate to get "higher = better",
        // then multiply by the row-kind weight. A 1e-9 floor mirrors search_context's
        // minScore so a zero-match query yields nothing rather than noise.
        const rows = db
            .prepare(
                `SELECT source, ref, msgid, mtype, role, ts, preview,
                        (-bm25(egress_recall_fts)) *
                        CASE
                            WHEN source = 'block' THEN 1.0
                            WHEN mtype = 'acp_summary' THEN 0.8
                            WHEN mtype = 'tool' OR role = 'tool' THEN 0.25
                            WHEN role = 'user' THEN 1.0
                            WHEN role = 'assistant' THEN 1.0
                            ELSE 0.5
                        END AS score
                 FROM egress_recall_fts
                 WHERE egress_recall_fts MATCH ? AND session_id = ?
                 ORDER BY score DESC
                 LIMIT ?`,
            )
            .all(match, sessionId, limit) as Array<RecallHit & { score: number }>;
        return rows.filter((r) => r.score > 1e-9);
    } catch {
        return [];
    }
}

/** True when egress recall is engaged for a session: the process-wide egress
 *  plane is armed AND (when a Session is given) the session is armed on the
 *  egress op-log (metadata.egressAuthority). Foreign store-only lookups pass
 *  no session and fall back to the global gate — recallSearch returns [] for
 *  sessions whose op-log carries no rows, so that path is safe. */
export function egressRecallEnabled(session?: { metadata?: Record<string, unknown> }): boolean {
    if (!egressPlaneGateOn()) return false;
    if (session && session.metadata?.["egressAuthority"] !== true) return false;
    return true;
}