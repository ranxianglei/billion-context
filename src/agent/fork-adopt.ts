import { createHash } from "node:crypto";
import { openaiToCore, anthropicToCore, detectWireFormat } from "acp-kernel/wire";
import type { CoreMessage } from "acp-kernel";
import { stripRawStage } from "../marker/engine.js";
import { responsesToCoreWithToolImages } from "../responses-tool-output.js";
import { hashId, normalizeAcpText as normalizeAcpTextCore } from "../util.js";
import { ACP_NAME_ALT } from "../loop/tag-echo-filter.js";

/**
 * Agent-side fork adoption (#2399): a host extension reads its session header
 * (parent lineage marker — dsh stamps parentSession+isSeeded, pi/omp stamp
 * parentSession alone, opencode V2 derives it from session.created plus the
 * user-fork session.forked event, #5509), and before a fork child's first
 * model request replays into the proxy, adopts the parent conversation's
 * compression state through the plugin fork protocol
 * (docs/plugin-protocol.md §8). This module is the client half: it projects
 * the outgoing body (openai/anthropic/responses dialects) the same way the
 * server's incomingCoreMessages does, resolves the branch point as the
 * longest positional role+text prefix of the snapshot's per-message rows
 * (identity hash fallback when the proxy returns none; a host-declared
 * boundary caps the count when its message is locatable by rawId — #5509),
 * and posts the fork receipt. The google wire has no
 * client-side projection yet and is gated off BEFORE any network request
 * (#2469).
 *
 * HASH PARITY CONTRACT: forkStableJson/forkIdentityHashOf/forkOrderHashOf
 * below are byte-for-byte replicas of src/plugin.ts stableJson/
 * forkMessageIdentityHash/forkOrderHash. The server's publicForkInputCheck
 * compares the replayed prefix against the receipt on the child's first
 * request: a mismatch no longer rejects — it adopts with a classified warn
 * and fold reconcile settles the inherited folds (#3741) — but the child
 * loses the verified-prefix fast path (publicForkPrefix stays false, so the
 * side-lane heuristics keep their say) and pays one unfolded first request.
 * The parity is pinned by tests/fork-pure-functions.test.ts against the exported
 * plugin.ts hash.
 *
 * RESPONSES PIPELINE PARITY CONTRACT: the forkResponses* functions below are
 * byte-for-byte replicas of the server's responses pre-projection pipeline
 * (src/loop/adapter-responses.ts type-stamp/id-sanitize/whitespace-drop +
 * src/codex-compact.ts compaction-echo replacement), applied in the exact
 * order prepareResponses applies them (#1853). They live here instead of
 * being imported because pulling src/loop into the agent bundle would drag
 * in the server request loop; tests/pi-omp-fork-adopt.test.ts pins the
 * replicas against the real incomingCoreMessages("responses", …) output.
 */

const SNAPSHOT_TIMEOUT_MS = 15_000;
const FORK_TIMEOUT_MS = 15_000;

// #2620: ref null = intentionally unaddressable prefix message (kernel-protected);
// matching and hashing are identity-based, so null flows through untouched.
export type ForkIdentity = { rawId: string; ref: string | null; identityHash: string };

// #5509: host-declared fork boundary (opencode session.forked / Session.Info.fork.boundary):
// "before" = the child's history EXCLUDES the boundary message, "through" = includes it.
export type ForkBoundary = { type?: string; messageID?: string };

/** Validate a host-declared boundary payload; undefined when nothing usable arrives. */
export function normalizeForkBoundary(raw: unknown): ForkBoundary | undefined {
    if (raw === null || typeof raw !== "object") return undefined;
    const rec = raw as Record<string, unknown>;
    const out: ForkBoundary = {};
    if (typeof rec.type === "string" && rec.type.length > 0) out.type = rec.type;
    if (typeof rec.messageID === "string" && rec.messageID.length > 0) out.messageID = rec.messageID;
    return out.type !== undefined || out.messageID !== undefined ? out : undefined;
}

// #5509: per-message row from the snapshot endpoint (server forkSnapshot messages[]):
// role + text stay stable across fold states, unlike the identity-hash components.
type SnapshotMessageRow = { rawId: string; role: string; text: string | null };

type SnapshotResponse = {
    ok?: boolean;
    protocolVersion?: number;
    status?: string;
    sessionId?: string;
    parentRevision?: string;
    orderHash?: string;
    orderedMessages?: ForkIdentity[];
    // #9355: egress-plane ledger fields. orderedRids[i] is the ledger rid of
    // orderedMessages[i]; timestamps[rawId] is the message's first-observed
    // wall clock (epoch ms). Both absent on a non-egress snapshot, which then
    // cannot be anchored and the caller degrades.
    orderedRids?: number[];
    timestamps?: Record<string, number>;
    messages?: unknown;
};

type ForkAdoptionResult =
    | { outcome: "adopted"; branchPoint: number; replayed: boolean }
    | { outcome: "degraded"; reason: string };

function forkStableJson(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map(forkStableJson).join(",")}]`;
    if (value !== null && typeof value === "object") {
        const obj = value as Record<string, unknown>;
        return `{${Object.keys(obj).filter((k) => obj[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${forkStableJson(obj[k])}`).join(",")}}`;
    }
    return JSON.stringify(value) ?? "null";
}

function forkHash(value: unknown): string {
    return createHash("sha256").update(forkStableJson(value), "utf8").digest("hex");
}

/** Byte-identical to src/plugin.ts forkMessageIdentityHash: both-sides-only
 *  field set — thinkingTokens (host-projected metering mass, never present in
 *  the client's bytes) is excluded; signed thinking content rides
 *  thinkingSignature / googleThoughtSignature; the opaque redacted_thinking
 *  payload digests itself (its projected text is a constant label). */
function redactedPayloadDigest(message: CoreMessage): string | null {
    const block = (message as CoreMessage & { rawAnthropicBlock?: { type?: unknown; data?: unknown } }).rawAnthropicBlock;
    if (!block || block.type !== "redacted_thinking" || typeof block.data !== "string") return null;
    return createHash("sha256").update(block.data, "utf8").digest("hex").slice(0, 16);
}

export function forkIdentityHashOf(message: CoreMessage): string {
    const m = message as CoreMessage & { thinkingSignature?: string; googleThoughtSignature?: string; toolIsError?: boolean };
    const toolIsError = m.toolIsError === true;
    return forkHash([m.role, m.contentType, m.text ?? null, m.toolName ?? null, m.toolCallId ?? null, m.thinkingSignature ?? null, m.googleThoughtSignature ?? null, m.summaryOfBlockId ?? null, toolIsError, redactedPayloadDigest(m)]);
}

/** Byte-identical to src/plugin.ts forkOrderHash (plain JSON.stringify over
 *  the identity array as received — snapshot identities arrive with the
 *  server's literal key order rawId, ref, identityHash, so re-serialization
 *  reproduces it). */
export function forkOrderHashOf(messages: ForkIdentity[]): string {
    return createHash("sha256").update(JSON.stringify(messages), "utf8").digest("hex");
}

/** Project an outgoing OpenAI chat body to CoreMessages exactly the way the
 *  server's incomingCoreMessages openai branch does (src/fork-adoption.ts):
 *  clone → strip bili panel echoes → strip ACP status markers → openaiToCore.
 *  The leading system/developer prefix is hoisted out by openaiToCore on both
 *  sides, so projections align 1:1 with the parent snapshot. Returns null for
 *  bodies that do not carry a messages array. */
export function openaiBodyToCore(body: unknown): CoreMessage[] | null {
    if (body === null || typeof body !== "object") return null;
    try {
        const clone = structuredClone(body) as Record<string, unknown>;
        if (!Array.isArray(clone.messages)) return null;
        stripRawStage(clone, "openai");
        return openaiToCore(clone as Parameters<typeof openaiToCore>[0]).msgs;
    } catch {
        return null;
    }
}

/** Project an outgoing Anthropic body the same way (#2399 stage 2: pi/omp
 *  can talk Anthropic wire). Mirrors the server's incomingCoreMessages
 *  anthropic branch: clone → strip panel echoes → strip status markers →
 *  anthropicToCore. Returns null when the body carries no messages array. */
export function anthropicBodyToCore(body: unknown): CoreMessage[] | null {
    if (body === null || typeof body !== "object") return null;
    try {
        const clone = structuredClone(body) as Record<string, unknown>;
        if (!Array.isArray(clone.messages)) return null;
        stripRawStage(clone, "anthropic");
        return anthropicToCore(clone as Parameters<typeof anthropicToCore>[0]).msgs;
    } catch {
        return null;
    }
}

// ---------------------------------------------------------------------------
// Responses-dialect pre-projection pipeline — byte-for-byte replicas of the
// server's ingress mutations (src/loop/adapter-responses.ts +
// src/codex-compact.ts), kept out-of-graph so the agent bundle never pulls
// the server request loop. Parity pinned by tests/pi-omp-fork-adopt.test.ts.
// ---------------------------------------------------------------------------

const FORK_RESPONSES_ITEM_ID_MAX = 64;
const FORK_PROXY_MESSAGE_ID_PREFIX = "msg-proxy-";
const FORK_LEGACY_MARKER_MESSAGE_ID_PREFIX = "marker-";
const FORK_CODEX_COMPACT_ID_PREFIX = "fc_bili_";
const FORK_CODEX_COMPACT_SENTINEL = "bili:acp:";
const FORK_CODEX_FORGED_HANDOFF_HEADER = "[bili] context summary after compaction:";
const FORK_RENDER_TAG_RE = new RegExp("\x3c" + ACP_NAME_ALT + "\\s[^\x3e]*\x3e[^\x3c]*\x3c\\/" + ACP_NAME_ALT + "\x3e|\x3c" + ACP_NAME_ALT + "\\s[^\x3e]*\\/\x3e", "g");

function forkStripRenderTags(text: string): string {
    return text.replace(FORK_RENDER_TAG_RE, "");
}

function forkIsBiliMessageId(id: unknown): id is string {
    return typeof id === "string"
        && (id.startsWith(FORK_PROXY_MESSAGE_ID_PREFIX) || id.startsWith(FORK_LEGACY_MARKER_MESSAGE_ID_PREFIX));
}

/** Byte-for-byte replica of adapter-responses normalizeResponsesMessageItems. */
function forkNormalizeResponsesMessageItems(input: unknown): number {
    if (!Array.isArray(input)) return 0;
    let typed = 0;
    for (const item of input) {
        if (typeof item !== "object" || item === null) continue;
        const rec = item as Record<string, unknown>;
        if (rec["type"] !== undefined) continue;
        if (rec["role"] !== "user" && rec["role"] !== "assistant") continue;
        if (rec["content"] === undefined) continue;
        // omp (pi-ai) sends user items without the spec-required "type" field;
        // responsesToCore switches on item.type and silently drops type-less
        // items, so user prompts never enter the kernel (no refs, never
        // compressible, invisible to nudge/preflight). Stamp the standard
        // type at ingress.
        rec["type"] = "message";
        typed++;
    }
    return typed;
}

/** Byte-for-byte replica of adapter-responses sanitizeResponsesInputIds (#242). */
function forkSanitizeResponsesInputIds(input: unknown): void {
    if (!Array.isArray(input)) return;
    for (const item of input) {
        const rec = item as Record<string, unknown>;
        // Client-visible proxy ids are not upstream item identities; replay the full message instead.
        if (rec?.type === "message" && rec.role === "assistant"
            && forkIsBiliMessageId(rec.id)
            && (typeof rec.content === "string" || Array.isArray(rec.content))) {
            delete rec.id;
            continue;
        }
        if (typeof rec?.id === "string" && rec.id.startsWith(FORK_PROXY_MESSAGE_ID_PREFIX)
            && rec.id.length > FORK_RESPONSES_ITEM_ID_MAX) {
            rec.id = `msg-fix-${hashId(rec.id)}`;
        }
    }
}

/** Byte-for-byte replica of adapter-responses dropWhitespaceResponsesMessages. */
function forkDropWhitespaceResponsesMessages(input: unknown): number {
    if (!Array.isArray(input)) return 0;
    let dropped = 0;
    for (let i = input.length - 1; i >= 0; i--) {
        const rec = input[i] as Record<string, unknown>;
        if (rec === null || typeof rec !== "object") continue;
        const type = rec.type;
        // message items carry type "message"; omp's user items omit the field
        // entirely (role + content only) — treat those as messages too.
        if (type !== "message" && type !== undefined) continue;
        const role = rec.role;
        if (role !== "user" && role !== "assistant") continue;
        const content = rec.content;
        let text: string | undefined;
        if (typeof content === "string") text = content;
        else if (Array.isArray(content)) {
            let mixed = false;
            let joined = "";
            for (const part of content) {
                const p = part as Record<string, unknown>;
                // Malformed parts (non-objects) make emptiness unknowable —
                // treat as mixed and preserve the item.
                if (p === null || typeof p !== "object") {
                    mixed = true;
                    break;
                }
                const pt = p.type;
                if (pt !== undefined && pt !== "input_text" && pt !== "output_text" && pt !== "text") {
                    mixed = true;
                    break;
                }
                if (typeof p.text === "string") joined += p.text;
            }
            if (!mixed) text = joined;
        }
        // Replay stickiness: an originally-whitespace message comes back on
        // every later request carrying the render tag a previous turn
        // stamped onto it (tag + whitespace, still semantically empty). A
        // tag wrapping a real ref over real content keeps the message alive;
        // only tag-over-nothing is droppable.
        if (text !== undefined && forkStripRenderTags(text).trim() === "") {
            input.splice(i, 1);
            dropped++;
        }
    }
    return dropped;
}

/** Byte-for-byte replica of codex-compact isBiliCompactionItem. */
function forkIsBiliCompactionItem(item: unknown): boolean {
    const it = item as { type?: unknown; id?: unknown; encrypted_content?: unknown } | null;
    if (!it || it.type !== "compaction") return false;
    if (typeof it.id === "string" && it.id.startsWith(FORK_CODEX_COMPACT_ID_PREFIX)) return true;
    if (typeof it.encrypted_content === "string" && it.encrypted_content.startsWith(FORK_CODEX_COMPACT_SENTINEL)) return true;
    return false;
}

/** Byte-for-byte replica of codex-compact extractBiliSummary. */
function forkExtractBiliSummary(item: unknown): string | undefined {
    const it = item as { encrypted_content?: unknown } | null;
    if (!it || typeof it.encrypted_content !== "string") return undefined;
    if (!it.encrypted_content.startsWith(FORK_CODEX_COMPACT_SENTINEL)) return undefined;
    const text = it.encrypted_content.slice(FORK_CODEX_COMPACT_SENTINEL.length);
    return text.length > 0 ? text : undefined;
}

/** Byte-for-byte replica of codex-compact replaceBiliCompactionItems. An
 *  echoed fc_bili_ compaction item is REPLACED (in place) by a plain user
 *  message carrying the extracted summary — a history-borne handoff the
 *  kernel can fold again. Marker items without an extractable blob are
 *  dropped; non-compaction items pass through untouched. */
function forkReplaceBiliCompactionItems<T>(input: T[]): { items: T[]; replaced: number; dropped: number } {
    const items: T[] = [];
    let replaced = 0;
    let dropped = 0;
    for (const item of input) {
        if (!forkIsBiliCompactionItem(item)) { items.push(item); continue; }
        const summary = forkExtractBiliSummary(item);
        if (summary === undefined) { dropped++; continue; }
        items.push({ type: "message", role: "user", content: [{ type: "input_text", text: `${FORK_CODEX_FORGED_HANDOFF_HEADER}\n${summary}` }] } as T);
        replaced++;
    }
    return { items, replaced, dropped };
}

/** Project an outgoing Responses body the same way (#2469 stage 2: pi on
 *  codex-class providers talks the responses wire). Mirrors the server's
 *  incomingCoreMessages responses branch IN ORDER: compaction-echo
 *  replacement → type stamping → id sanitize → whitespace drop → panel/marker
 *  strip → chain-carrier strip → responsesToCoreWithToolImages. Returns null
 *  when the body carries no input array. */
export function responsesBodyToCore(body: unknown): CoreMessage[] | null {
    if (body === null || typeof body !== "object") return null;
    try {
        const clone = structuredClone(body) as Record<string, unknown>;
        if (!Array.isArray(clone.input)) return null;
        const { items, replaced, dropped } = forkReplaceBiliCompactionItems(clone.input);
        if (replaced + dropped > 0) clone.input = items;
        forkNormalizeResponsesMessageItems(clone.input);
        forkSanitizeResponsesInputIds(clone.input);
        forkDropWhitespaceResponsesMessages(clone.input);
        stripRawStage(clone, "responses");
        return responsesToCoreWithToolImages(clone as Parameters<typeof responsesToCoreWithToolImages>[0]).msgs;
    } catch {
        return null;
    }
}

/** Project an outgoing body of any supported dialect. Google bodies return
 *  null — that wire is not projected client-side yet; the wire gate (#2469,
 *  see tryForkAdoption / createForkAdopter) ends adoption terminally BEFORE
 *  any network request for it, so this null is defense in depth for direct
 *  callers, not a retryable condition. */
export function chatBodyToCore(body: unknown): CoreMessage[] | null {
    const format = detectWireFormat(body);
    if (format === "anthropic") return anthropicBodyToCore(body);
    if (format === "responses") return responsesBodyToCore(body);
    if (format === undefined || format === "openai") return openaiBodyToCore(body);
    return null;
}

/** Longest prefix of `core` whose identity hashes equal the snapshot's, in
 *  order. 0 means the child body shares nothing with the parent — sending a
 *  fork would poison the child id, so the caller degrades instead. */
export function matchForkPrefix(core: CoreMessage[], identities: ForkIdentity[]): number {
    let n = 0;
    while (n < core.length && n < identities.length && forkIdentityHashOf(core[n]!) === identities[n]!.identityHash) n += 1;
    return n;
}

/** #9438: the egress plane persists the RENDERED text of a turn (acp ref tags
 *  wrapped around the body). A fresh child replay projects its body to RAW text
 *  (the host sends original bytes, unaware of acp rendering), so a byte-exact
 *  (role,text) compare mismatches at position 0 even when the child genuinely
 *  inherits the parent's prefix — adoption degrades "no prefix match" and the
 *  child never registers (404 PARENT_NOT_FOUND). Strip acp tags + trim on BOTH
 *  sides before comparing. The tag-strip core is the shared normalizeAcpText in
 *  src/util.ts, applied to BOTH the parent ledger rows and the child replay so
 *  the two sides cannot drift. Null text stays null. */
function normalizeAcpText(text: string | null | undefined): string | null {
    return text == null ? null : normalizeAcpTextCore(text);
}

/** #5509: longest prefix of `core` matching the snapshot's per-message rows by
 *  (role, text), positionally. Strictly broader than matchForkPrefix — an
 *  identity-equal cell is (role,text)-equal, so the count is never smaller —
 *  while surviving exactly the components that flip between a folded parent
 *  ledger and a fresh child replay (summaryOfBlockId, contentType; the #5122
 *  zero-fold collapse). Undercount-safe: a short match only forfeits
 *  inheritable blocks, never imports content the child does not replay. */
export function matchForkTextPrefix(core: CoreMessage[], rows: Array<{ rawId: string; role: string; text: string | null }>): number {
    let n = 0;
    while (
        n < core.length &&
        n < rows.length &&
        core[n]!.role === rows[n]!.role &&
        normalizeAcpText(core[n]!.text) === normalizeAcpText(rows[n]!.text)
    ) n += 1;
    return n;
}

/** #5509: resolve the fork branch point against a host-declared boundary.
 *  Base count = the positional (role,text) prefix when the proxy returned
 *  per-message rows (never smaller than the identity count), else the legacy
 *  identity prefix for older proxies. A boundary whose message is locatable in
 *  the snapshot by rawId (#3464: host msgid becomes the canonical id) caps the
 *  count at the declared fork point — "before" excludes the boundary message,
 *  "through" includes it. An unlocatable boundary message or one whose type is
 *  neither of the two known kinds contributes nothing (no guessing). */
export function resolveForkBranchPoint(
    core: CoreMessage[],
    snapshot: { orderedMessages: ForkIdentity[]; messages?: Array<{ rawId: string; role: string; text: string | null }> },
    boundary?: ForkBoundary,
): { count: number; via: "text" | "identity"; cappedByBoundary: boolean } {
    const rows = snapshot.messages;
    const usable = rows !== undefined && rows.length === snapshot.orderedMessages.length ? rows : undefined;
    const via: "text" | "identity" = usable !== undefined ? "text" : "identity";
    let count = usable !== undefined ? matchForkTextPrefix(core, usable) : matchForkPrefix(core, snapshot.orderedMessages);
    let cappedByBoundary = false;
    if (usable !== undefined && boundary !== undefined) {
        const bid = boundary.messageID;
        if (typeof bid === "string" && bid.length > 0 && (boundary.type === "before" || boundary.type === "through")) {
            const bi = usable.findIndex((row) => row.rawId === bid);
            if (bi >= 0) {
                const cap = boundary.type === "through" ? bi + 1 : bi;
                if (count > cap) {
                    count = cap;
                    cappedByBoundary = true;
                }
            }
        }
    }
    return { count, via, cappedByBoundary };
}

function snapshotOf(raw: unknown): { parentRevision: string; orderHash: string; orderedMessages: ForkIdentity[]; messages?: SnapshotMessageRow[]; orderedRids?: number[]; timestamps?: Record<string, number> } | null {
    if (raw === null || typeof raw !== "object") return null;
    const snap = raw as SnapshotResponse;
    if (typeof snap.parentRevision !== "string" || typeof snap.orderHash !== "string" || !Array.isArray(snap.orderedMessages)) return null;
    for (const identity of snap.orderedMessages) {
        if (identity === null || typeof identity !== "object" || typeof identity.rawId !== "string" || (identity.ref !== null && typeof identity.ref !== "string") || typeof identity.identityHash !== "string") return null;
    }
    // #5509: keep the per-message rows when they line up 1:1 with the identity
    // array — branch-point resolution prefers them because role+text survive
    // fold-state drift that breaks identityHash; proxies without rows leave it
    // undefined and callers fall back to identity matching.
    let messages: SnapshotMessageRow[] | undefined;
    if (Array.isArray(snap.messages) && snap.messages.length === snap.orderedMessages.length) {
        const rows: SnapshotMessageRow[] = [];
        let valid = true;
        for (const entry of snap.messages) {
            const row = entry as Record<string, unknown> | null;
            if (row === null || typeof row !== "object" || typeof row.rawId !== "string" || typeof row.role !== "string") {
                valid = false;
                break;
            }
            rows.push({ rawId: row.rawId, role: row.role, text: typeof row.text === "string" ? row.text : null });
        }
        if (valid) messages = rows;
    }
    // #9355: egress ledger rids + first-observed timestamps. orderedRids must
    // be all-safe-integers and parallel to orderedMessages (a non-egress
    // snapshot carries undefined ledgerSeqs, which fails the check -> the
    // caller degrades rather than anchoring on a wrong position). timestamps
    // is a plain object of safe integers; a malformed value drops it (the
    // client then sends a rid-only anchor, which the resolver keys on anyway).
    let orderedRids: number[] | undefined;
    if (Array.isArray(snap.orderedRids) && snap.orderedRids.length === snap.orderedMessages.length && snap.orderedRids.every((r) => typeof r === "number" && Number.isSafeInteger(r))) {
        orderedRids = snap.orderedRids;
    }
    let timestamps: Record<string, number> | undefined;
    if (snap.timestamps !== null && typeof snap.timestamps === "object" && !Array.isArray(snap.timestamps)) {
        const rec = snap.timestamps as Record<string, unknown>;
        const ts: Record<string, number> = {};
        let tsValid = true;
        for (const k of Object.keys(rec)) {
            const v = rec[k];
            if (typeof v !== "number" || !Number.isSafeInteger(v)) { tsValid = false; break; }
            ts[k] = v;
        }
        if (tsValid) timestamps = ts;
    }
    return { parentRevision: snap.parentRevision, orderHash: snap.orderHash, orderedMessages: snap.orderedMessages, messages, ...(orderedRids !== undefined ? { orderedRids } : {}), ...(timestamps !== undefined ? { timestamps } : {}) };
}

// #2469: error bodies are read BOUNDED — a hostile or misconfigured upstream
// can stream an unbounded body on a 4xx, and adoption must degrade with the
// diagnostics it actually needs (code + a short error), never hang or buffer.
const ERROR_BODY_MAX_BYTES = 1024;
const ERROR_FIELD_MAX_CHARS = 120;

function sanitizeDiagnostic(value: string): string {
    const cleaned = value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
    return cleaned.length > ERROR_FIELD_MAX_CHARS ? `${cleaned.slice(0, ERROR_FIELD_MAX_CHARS - 1)}…` : cleaned;
}

/** Read at most ERROR_BODY_MAX_BYTES of an error response and extract the
 *  proxy's `{ code, error }` fields, sanitized (control characters stripped,
 *  whitespace collapsed, length-capped). Non-JSON / oversized / truncated
 *  bodies yield empty fields — callers fall back to the status-only reason. */
async function readBoundedErrorBody(res: Response): Promise<{ code: string; error: string }> {
    try {
        const body = res.body;
        if (body === null) return { code: "", error: "" };
        const reader = body.getReader();
        const parts: Uint8Array[] = [];
        let size = 0;
        for (;;) {
            const { done, value } = await reader.read();
            if (done || value === undefined) break;
            const room = ERROR_BODY_MAX_BYTES - size;
            if (room <= 0) break;
            const chunk = value.byteLength <= room ? value : value.subarray(0, room);
            parts.push(chunk);
            size += chunk.byteLength;
            if (size >= ERROR_BODY_MAX_BYTES) {
                void reader.cancel().catch(() => undefined);
                break;
            }
        }
        const joined = new Uint8Array(size);
        let offset = 0;
        for (const part of parts) {
            joined.set(part, offset);
            offset += part.byteLength;
        }
        let parsed: unknown;
        try {
            parsed = JSON.parse(new TextDecoder("utf-8").decode(joined));
        } catch {
            return { code: "", error: "" };
        }
        if (parsed === null || typeof parsed !== "object") return { code: "", error: "" };
        const rec = parsed as Record<string, unknown>;
        return {
            code: typeof rec.code === "string" ? sanitizeDiagnostic(rec.code) : "",
            error: typeof rec.error === "string" ? sanitizeDiagnostic(rec.error) : "",
        };
    } catch {
        return { code: "", error: "" };
    }
}

/**
 * GET parent snapshot → match longest prefix → POST fork receipt. Every
 * failure path returns { outcome: "degraded" } — the child then simply starts
 * a fresh conversation, exactly today's behavior; adoption is best effort.
 * A 409 PARENT_REVISION_CONFLICT (parent mutated between snapshot and fork)
 * is retried once with a fresh snapshot before degrading.
 */
export async function tryForkAdoption(opts: {
    base: string;
    parentConversationId: string;
    childConversationId: string;
    body: unknown;
    // Host-stable message ids aligned to the wire (legacy #6262 input). The
    // op_seq fork anchors by ledger rid, so these are no longer sent; the opt
    // is kept so existing lane callers compile unchanged.
    msgIds?: string[];
    boundary?: ForkBoundary;
    fetchImpl?: typeof fetch;
    log?: (line: string) => void;
}): Promise<ForkAdoptionResult> {
    const doFetch = opts.fetchImpl ?? fetch;
    // #2469: deterministic protocol mismatch ends adoption BEFORE any network
    // request - retrying can never grow the client's projection capability.
    // Only the google wire lacks a client-side projection today; responses is
    // projected above with pinned parity (#2469 stage 2).
    const wire = detectWireFormat(opts.body);
    if (wire === "google") {
        return { outcome: "degraded", reason: `wire unsupported (${wire})` };
    }
    const core = chatBodyToCore(opts.body);
    if (core === null || core.length === 0) return { outcome: "degraded", reason: "body unmappable" };
    const snapshotUrl = `${opts.base}/__bili/plugin/snapshot?conversationId=${encodeURIComponent(opts.parentConversationId)}`;
    let snapshot: Awaited<ReturnType<typeof snapshotOf>> = null;
    try {
        const res = await doFetch(snapshotUrl, { signal: AbortSignal.timeout(SNAPSHOT_TIMEOUT_MS) });
        if (!res.ok) {
            // #2469: surface the proxy's bounded diagnostics (e.g. 409
            // SNAPSHOT_UNAVAILABLE + why) instead of hiding them behind a bare
            // status code.
            const detail = await readBoundedErrorBody(res);
            return { outcome: "degraded", reason: `snapshot http ${res.status}${detail.code ? ` ${detail.code}` : ""}${detail.error ? ` (${detail.error})` : ""}` };
        }
        snapshot = snapshotOf(await res.json());
    } catch (err) {
        return { outcome: "degraded", reason: `snapshot error ${err instanceof Error ? err.message : String(err)}` };
    }
    if (snapshot === null) return { outcome: "degraded", reason: "snapshot malformed" };
    // #9355 op_seq fork: the anchor is the LAST message of the prefix the child
    // inherits. resolveForkBranchPoint finds that count (role+text first, identity
    // hash fallback, host-declared boundary caps it). The fork point is that
    // message's ledger rid (+ its first-observed time, when the snapshot carries
    // it); the server resolves rid -> op_seq and cuts its OWN ledger there. The
    // old identity-list + byte-gate + msgid-drift track is gone: the rid is the
    // identity (#9013, never renumbered), so there is nothing to byte-compare and
    // nothing to drift.
    const resolved = resolveForkBranchPoint(core, snapshot, opts.boundary);
    if (resolved.count === 0) return { outcome: "degraded", reason: opts.boundary !== undefined ? "boundary unresolved (child replay shares no prefix with the parent snapshot)" : "no prefix match" };
    if (snapshot.orderedRids === undefined) return { outcome: "degraded", reason: "snapshot carries no egress ledger rids (non-egress parent cannot be anchored)" };
    const anchorIdx = resolved.count - 1;
    const anchorRid = snapshot.orderedRids[anchorIdx];
    if (typeof anchorRid !== "number") return { outcome: "degraded", reason: "anchor message has no ledger rid" };
    const anchorRawId = snapshot.orderedMessages[anchorIdx]?.rawId;
    const anchorTime = anchorRawId !== undefined && snapshot.timestamps !== undefined ? snapshot.timestamps[anchorRawId] : undefined;
    const forkPoint: { rid: number; time?: number } = { rid: anchorRid };
    if (typeof anchorTime === "number") forkPoint.time = anchorTime;
    let res: Response;
    try {
        res = await doFetch(`${opts.base}/__bili/plugin/fork`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
                parentConversationId: opts.parentConversationId,
                childConversationId: opts.childConversationId,
                idempotencyKey: `fork:${opts.childConversationId}`,
                forkPoint,
            }),
            signal: AbortSignal.timeout(FORK_TIMEOUT_MS),
        });
    } catch (err) {
        return { outcome: "degraded", reason: `fork error ${err instanceof Error ? err.message : String(err)}` };
    }
    if (res.status === 201 || res.status === 200) {
        let replayed = false;
        try {
            const parsed = await res.json() as { replayed?: unknown };
            replayed = parsed.replayed === true;
        } catch {
            replayed = false;
        }
        opts.log?.(`fork child ${opts.childConversationId} adopted parent ${opts.parentConversationId} at rid ${anchorRid}${typeof anchorTime === "number" ? ` t=${anchorTime}` : ""} (branch point ${resolved.count}, ${resolved.via}${resolved.cappedByBoundary ? ", boundary-capped" : ""})${replayed ? " (replayed)" : ""} (#9355)`);
        return { outcome: "adopted", branchPoint: resolved.count, replayed };
    }
    const code = (await readBoundedErrorBody(res)).code;
    return { outcome: "degraded", reason: `fork http ${res.status}${code ? ` ${code}` : ""}` };
}
const forkCapabilityCache = new Map<string, boolean>();

export function resetForkCapabilityCacheForTest(): void {
    forkCapabilityCache.clear();
}

/** Tri-state outcome of the manifest capability probe (#9730):
 *  - "capable"      — the proxy advertises the forkPoint protocol (v3); adopt.
 *  - "incapable"    — the proxy answered and it cannot fork: an old proxy with
 *                     no manifest endpoint (404), or a pre-#9355 fork version.
 *                     Terminal: skip the child cleanly, no fork 400/404 noise.
 *  - "probe-failed" — the probe got no answer (network error, timeout, non-404
 *                     HTTP error, unmappable body). Transient: the caller
 *                     degrades within the attempt budget and a later request
 *                     re-probes — one blip must not terminally abandon a child
 *                     that could have inherited, and must not be logged as an
 *                     incapable proxy. */
type ForkCapabilityProbe = "capable" | "incapable" | "probe-failed";

/** Probe the proxy manifest for the fork capability. Capable/incapable verdicts
 *  are cached per base (register.base changes when the extension re-registers
 *  with a new proxy); a probe-failed verdict is NOT cached, so the next request
 *  re-probes instead of terminally abandoning a child that could inherit. */
export async function probeForkCapability(base: string, fetchImpl?: typeof fetch): Promise<{ state: ForkCapabilityProbe; reason?: string }> {
    const cached = forkCapabilityCache.get(base);
    if (cached !== undefined) return { state: cached ? "capable" : "incapable" };
    const doFetch = fetchImpl ?? fetch;
    const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err));
    let res: Response;
    try {
        res = await doFetch(`${base}/__bili/plugin/manifest`, { signal: AbortSignal.timeout(5000) });
    } catch (err) {
        return { state: "probe-failed", reason: `manifest request error: ${errText(err)}` };
    }
    // 404 = an old proxy without the manifest endpoint: it will never answer,
    // so this is an incapable verdict (terminal), not a transient failure.
    if (res.status === 404) return { state: "incapable" };
    // Any other non-ok (5xx, 403, …) says nothing about the fork capability —
    // the probe itself failed; a later request may get an answer.
    if (!res.ok) return { state: "probe-failed", reason: `manifest http ${res.status}` };
    let manifest: { capabilities?: { fork?: { protocolVersion?: unknown } } };
    try {
        manifest = await res.json() as { capabilities?: { fork?: { protocolVersion?: unknown } } };
    } catch (err) {
        return { state: "probe-failed", reason: `manifest body unmappable: ${errText(err)}` };
    }
    // #9355: the fork endpoint anchors by forkPoint{rid,time} and rejects any
    // payload without it regardless of version, so a proxy advertising v1/v2
    // (pre-#9355) would 400 the payload this client sends. Only an explicit
    // v3 - the forkPoint protocol - counts as fork-capable; older proxies are
    // cleanly skipped instead of producing 400 noise.
    const version = manifest.capabilities?.fork?.protocolVersion;
    const capable = version === 3;
    forkCapabilityCache.set(base, capable);
    return { state: capable ? "capable" : "incapable" };
}

export type ForkAdoptInput = {
    base: string;
    parent: string;
    child: string;
    body: unknown;
    // #6262 principle 1: lane-collected host msgids for the msgid identity track;
    // absent → byte track (today's behavior). See tryForkAdoption.
    msgIds?: string[];
    boundary?: ForkBoundary;
};

/** Per-host fork-adoption coordinator (#2399 stage 2): absorbs the bookkeeping
 *  every host needs (done/attempts/single-flight keyed by child id, the
 *  manifest capability gate, wire gating). Semantics carried over from the
 *  stage-1 dsh wiring:
 *  - the adoption window is BEFORE the child's first model request — a later
 *    retry can only CHILD_CONFLICT, so every terminal outcome (adopted OR
 *    degraded) marks the child done;
 *  - bodies with no parseable payload (undefined — e.g. opencode V2's ws
 *    handshake synthetic request) and side-shaped bodies skip WITHOUT
 *    consuming an attempt; a deterministically unsupported wire
 *    (google — no client-side projection yet, #2469) terminates BEFORE any
 *    network request, including the manifest probe; a manifest-incapable
 *    proxy terminates after one probe, while a probe that got no answer
 *    (network error, timeout, 5xx, unmappable body) degrades within the
 *    attempt budget and a later request re-probes (#9730);
 *  - never throws: an adoption failure degrades to today's behavior (the
 *    session continues without inherited compression state). */
/** Side-shaped request body: no tools AND a tiny output budget (host
 *  title-gen / auto-review sidecars). Mirrors the server-side side heuristic
 *  budget bound (#388: maxTokens <= 200). Exported for tests. */
export function sideShapedBody(body: unknown): boolean {
    if (body === null || typeof body !== "object") return false;
    const rec = body as Record<string, unknown>;
    if (Array.isArray(rec.tools) && rec.tools.length > 0) return false;
    const budget = typeof rec.max_tokens === "number" ? rec.max_tokens : typeof rec.max_completion_tokens === "number" ? rec.max_completion_tokens : undefined;
    return budget !== undefined && budget <= 200;
}

export function createForkAdopter(log: (line: string) => void, opts?: { maxAttempts?: number; fetchImpl?: typeof fetch }): { maybeAdopt(input: ForkAdoptInput | undefined): Promise<void> } {
    const maxAttempts = opts?.maxAttempts ?? 3;
    const done = new Set<string>();
    const attempts = new Map<string, number>();
    const inflight = new Map<string, Promise<void>>();
    const run = async (input: ForkAdoptInput): Promise<void> => {
        attempts.set(input.child, (attempts.get(input.child) ?? 0) + 1);
        // #2469: retrying can never grow the client's projection capability,
        // so an unsupported wire (google only — responses is projected with
        // pinned parity) ends this child's adoption before ANY network request
        // (manifest probe included). tryForkAdoption carries the same guard
        // for direct callers.
        const wire = detectWireFormat(input.body);
        if (wire === "google") {
            log(`fork adoption for ${input.child} skipped — ${wire} wire requests are not supported by public fork adoption yet; the child starts fresh (#2469/#2399)`);
            done.add(input.child);
            return;
        }
        const probe = await probeForkCapability(input.base, opts?.fetchImpl);
        if (probe.state === "probe-failed") {
            // #9730: the probe got no answer (network error, timeout, 5xx,
            // unmappable body). That is transient like a snapshot/fork failure
            // — degrade with the REAL reason and leave the window open so a
            // later request re-probes within maxAttempts, instead of terminally
            // abandoning the child on one blip (and mislabeling it "does not
            // advertise the fork capability").
            log(`fork adoption for ${input.child} degraded (manifest probe failed: ${probe.reason ?? "no answer"}) — the session continues without inherited compression state (#2399)`);
            if ((attempts.get(input.child) ?? 0) >= maxAttempts) done.add(input.child);
            return;
        }
        if (probe.state === "incapable") {
            log(`fork adoption for ${input.child} skipped — the proxy does not advertise the fork capability (#2399)`);
            done.add(input.child);
            return;
        }
        const result = await tryForkAdoption({
            base: input.base,
            parentConversationId: input.parent,
            childConversationId: input.child,
            body: input.body,
            msgIds: input.msgIds,
            boundary: input.boundary,
            fetchImpl: opts?.fetchImpl,
            log,
        });
        if (result.outcome === "adopted") {
            done.add(input.child);
            return;
        }
        log(`fork adoption for ${input.child} degraded (${result.reason}) — the session continues without inherited compression state (#2399/#2469)`);
        // Only transient failures (network / 5xx / unmappable body) leave the
        // window open so a later request retries up to maxAttempts; every other
        // outcome is terminal. Once this child's stamped request has landed, a
        // retry can only ever meet CHILD_CONFLICT (the server registers the
        // child conversation before any later fork POST), which latches here as
        // a non-transient outcome (#2403 review).
        const transient = /^(snapshot|fork) (error|http 5\d\d)/.test(result.reason) || result.reason === "body unmappable";
        if (!transient || (attempts.get(input.child) ?? 0) >= maxAttempts) done.add(input.child);
    };
    return {
        async maybeAdopt(input): Promise<void> {
            if (input === undefined) return;
            if (input.parent === "" || input.child === "" || input.parent === input.child) return;
            if (input.base === "") return;
            // No parseable payload: nothing to match against the snapshot.
            // opencode V2's ws-handshake synthetic request (and any Request
            // whose body the host did not hand us) lands here — skipping
            // WITHOUT attempt bookkeeping keeps reconnects from burning the
            // 2399 retry budget before the first real model request (#2403 review).
            if (input.body === undefined) return;
            // #2399 spec gate ④: a side-shaped request (host title-gen / classify
            // sidecar — no tools + a tiny output budget) carries no replayed
            // prefix; matching it would N=0-degrade the child terminally before
            // the real first main turn can adopt. Skipped BEFORE any attempt
            // bookkeeping so it consumes no budget.
            if (sideShapedBody(input.body)) return;
            if (done.has(input.child)) return;
            if ((attempts.get(input.child) ?? 0) >= maxAttempts) return;
            const existing = inflight.get(input.child);
            if (existing !== undefined) {
                await existing.catch(() => undefined);
                return;
            }
            const flight = run(input).catch((err: unknown) => {
                log(`fork adoption for ${input.child} failed unexpectedly (${err instanceof Error ? err.message : String(err)}) (#2399)`);
                done.add(input.child);
            }).finally(() => {
                inflight.delete(input.child);
            });
            inflight.set(input.child, flight);
            await flight;
        },
    };
}
