import type { CoreMessage } from "acp-kernel";
import type { BiliMessage } from "acp-kernel/wire";
import { anthropicToCore, canonicalToolArgs, ClusterCounter, deriveCanonicalMessageId, googleToCore, openaiToCore, responsesToCore } from "acp-kernel/wire";
import { markDirty, type Session } from "../session.js";
import { log as loggerLog } from "../logger.js";
import { planStoredMessageRow, type HandoffReplyStashRow } from "../storage/ingest.js";
import { recordEgressReply, recordEgressReplyWithIntent } from "./egress-lane-io.js";
import { getStore } from "../persist.js";
import { rebuildCoreFromLog } from "../storage/egress-serve.js";
import { recordEgressGenerationOrphan } from "../storage/egress-record.js";
import { egressPlaneGateOn } from "../knobs.js";

export const HANDOFF_REPLY_MAX_BYTES = 1_500_000;

export type HandoffReply = ReturnType<typeof createHandoffReply>;

/**
 * #6947: canonical base id (WITHOUT the ClusterCounter `_N` suffix) re-derived
 * from a core message's OWN fields — the inverse of what each protocol codec
 * feeds deriveCanonicalMessageId (#3642). Lets the write-back pre-seed a
 * ClusterCounter from the cores already stored, so appended reply ids number
 * exactly as the next full codec pass over [stored…, reply…] would (the
 * re-send then joins by (msg_id, identity) onto the SAME rows instead of
 * retiring + re-ingesting). Host-side on purpose: the kernel boundary (#2092)
 * is human-gated and the kernel already exports both seed helpers.
 *
 * Returns null when the base cannot be derived from core fields alone: image
 * parts (the #3751 payload fingerprint lives in sidecars the handoff capture
 * never sets — unreachable here, null is the honest answer) and unknown
 * content types. Callers skip nulls: an under-count can only shift a cluster
 * SUFFIX for an identical repeated identity, never mint a wrong bare id.
 */
function baseIdOfCore(m: BiliMessage): string | null {
    const text = m.text ?? "";
    switch (m.contentType) {
        case "text":
            if (m.imagePart) return null;
            return deriveCanonicalMessageId(m.originalRole ?? m.role, "text", text);
        case "reasoning":
            return deriveCanonicalMessageId("assistant", "reasoning", text);
        case "tool-call":
            return deriveCanonicalMessageId("assistant", "tool-call", canonicalToolArgs(text), { toolName: m.toolName });
        case "tool-result":
            return deriveCanonicalMessageId("tool", "tool-result", text, { toolName: m.toolName });
        default:
            return null;
    }
}

/**
 * #6947 join polish: re-stamp the sidecars each protocol codec would add on
 * the NEXT re-send, so the write-back row's stored bytes join the re-send
 * row's by identity (identityOfStoredContent strips only id/wireIndex —
 * every other field counts). Without this, the re-send ingest lands a
 * second row for the same logical message (tombstone churn + the content
 * CAS storing the reply bytes twice) on long sessions:
 *  - openai reasoning cores carry `reasoningContent` (the codec stamps the
 *    reasoning text a second time — kernel/src/wire/openai.ts);
 *  - openai clients (pi) re-serialize tool-call args with parse +
 *    JSON.stringify (compact, key order preserved) and the anthropic codec
 *    stores safeStringify(input) — both reduce to the same normalization
 *    of the verbatim streamed args.
 * Lanes whose codecs attach payload sidecars the text capture cannot
 * reproduce (google rawGoogleParts / responses rawResponsesItem /
 * anthropic thinkingSignature) keep the write-back row byte-distinct —
 * accepted residual, same class as client round-trip drift.
 */
function restampForJoin(protocol: string | undefined, m: CoreMessage): CoreMessage {
    const b = m as BiliMessage;
    const text = b.text ?? "";
    if (b.contentType === "reasoning" && protocol === "openai") {
        const stamped: BiliMessage = { ...b, reasoningContent: text };
        return stamped as CoreMessage;
    }
    if (b.contentType === "tool-call" && (protocol === "openai" || protocol === "anthropic")) {
        try {
            const parsed: unknown = JSON.parse(text);
            if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) return { ...m, text: JSON.stringify(parsed) };
        } catch { /* non-JSON args: keep the verbatim bytes */ }
    }
    return m;
}

export function createHandoffReply(session: Session, canSave: () => boolean = () => true, protocol?: string) {
    const request = session.stats.requests;
    const snapshot = session.lastMessages;
    const messages = new Map<string, { message: CoreMessage; bytes: number; textBytes: number; lastCodeUnit: number }>();
    let bytes = 0;
    let discarded = false;
    // #8751: the rid the streaming stamp predicted at first-delta time and put
    // on the wire (null when no stream stamp fired). save() compares it against
    // the recorded first-text rid and warns on drift; the relay's tag-echo
    // detector reads ownStreamStamp() so the server's own stamp never warns.
    let streamTagRid: number | null = null;
    const discard = () => { discarded = true; messages.clear(); };
    const put = (key: string, message: CoreMessage, textBytes?: number, lastCodeUnit?: number) => {
        if (discarded) return;
        const previous = messages.get(key);
        const text = message.text ?? "";
        const measuredTextBytes = textBytes ?? Buffer.byteLength(text);
        const size = measuredTextBytes + Buffer.byteLength(message.toolName ?? "") + Buffer.byteLength(message.toolCallId ?? "") + 128;
        bytes += size - (previous?.bytes ?? 0);
        if (bytes > HANDOFF_REPLY_MAX_BYTES) { discard(); return; }
        messages.set(key, { message, bytes: size, textBytes: measuredTextBytes, lastCodeUnit: lastCodeUnit ?? text.charCodeAt(text.length - 1) });
    };
    return {
        append(key: string, contentType: "text" | "reasoning", text: string) {
            if (!text || discarded) return;
            const previous = messages.get(key);
            const last = previous?.lastCodeUnit ?? 0;
            const first = text.charCodeAt(0);
            // Two separately encoded lone surrogates use six bytes; joined
            // across deltas they form one four-byte code point. Keep only the
            // trailing code unit so metering never rescans the growing prefix.
            const joinsPair = last >= 0xd800 && last <= 0xdbff && first >= 0xdc00 && first <= 0xdfff;
            const textBytes = (previous?.textBytes ?? 0) + Buffer.byteLength(text) - (joinsPair ? 2 : 0);
            put(key, { id: `reply_${key}`, role: "assistant", contentType, text: (previous?.message.text ?? "") + text }, textBytes, text.charCodeAt(text.length - 1));
        },
        tool(key: string, toolName: string, toolCallId: string, text: string) {
            put(key, { id: `reply_${key}`, role: "assistant", contentType: "tool-call", toolName, toolCallId, text });
        },
        replace(next: CoreMessage[]) {
            messages.clear();
            bytes = 0;
            for (const [i, m] of next.entries()) put(String(i), { id: `reply_${i}`, role: "assistant", contentType: m.contentType, text: m.text, toolName: m.toolName, toolCallId: m.toolCallId });
        },
        discard,
        // #8751 streaming stamp: the loop asks for the rid the FIRST text delta
        // will be tagged with BEFORE any byte of it goes out — suffix stamping
        // is impossible because raw passthrough already forwarded the upstream's
        // finish + [DONE] by save() time. The prediction: parts fed before the
        // first text part (replyPart = k at call time) each claim one rid ahead
        // of the flow frontier when save() records them in arrival order, so the
        // first text part lands on maxRid + 1 + k. Null when the egress plane is
        // off, the view is empty (save() would record nothing — a predicted rid
        // would be a phantom tag), or the frontier is unreadable.
        peekStreamTagRid(partsBefore: number): number | null {
            if (discarded) return null;
            try {
                if (!egressPlaneGateOn()) return null;
                const egressStore = getStore()?.egressOpLogStore?.();
                if (egressStore == null) return null;
                if (egressStore.egressStateView(session.id).length === 0) return null;
                const maxRid = egressStore.egressStateMaxRid?.(session.id) ?? 0;
                if (maxRid < 1) return null;
                return maxRid + 1 + partsBefore;
            } catch {
                return null; // best-effort: a failed prediction just means no stream stamp
            }
        },
        noteStreamTag(rid: number): void {
            streamTagRid = rid;
        },
        // #8751: the exact tag string the server put on this turn's wire (for the
        // relay's tag-echo detector to exclude its own stamp), null when no
        // stream stamp fired.
        ownStreamStamp(): string | null {
            return streamTagRid === null ? null : egressStreamTagString(streamTagRid);
        },
        save() {
            if (discarded || !messages.size || session.stats.requests !== request || session.lastMessages !== snapshot || !canSave()) return;
            // Record-at-generation (#8452 h_ orphan): persist each reply message
            // into the egress flow NOW — before the client echoes it back — so the
            // rows exist with an empty msgid (the kernel h_… self-hash is forbidden
            // on the log). Next turn's reconcileEchoedOrphans matches the echoed
            // h_… rows by content and blanks them, so the response never faults on
            // the identity guard and never duplicates a row. No-op when the egress
            // plane is off (no egress store); a recording failure never breaks the
            // reply path.
            // 2026-12-16 (#8751): this capture-time pass now runs for EVERY mode —
            // host (plugin/envelope) AND idless (proxy/MCP/no-msgid). The reply is
            // minted into the flow with the server-issued "" msgid and an issued
            // rid the moment the server returns it, so the flow table holds the
            // reply (rid + acp tag) before any client echo — the seam a later
            // explicit {rid, msgid} report backfills onto. The old host-skip is
            // gone: a host session no longer relies on its own re-send as the
            // first durable record. When the host re-sends the conversation the
            // captured "" row retires via the suffix-run D exemption and the echo
            // re-enters under the host's msgid (the same D+I shape any moved row
            // takes); the echoed h_ id reconciles against this orphan's bytes.id.
            let captureRid: number | null = null;
            let firstTextRid: number | null = null;
            try {
                if (egressPlaneGateOn()) {
                    const egressStore = getStore()?.egressOpLogStore?.();
                    if (egressStore != null) {
                        const view = egressStore.egressStateView(session.id);
                        if (view.length > 0) {
                            const nowMs = Date.now();
                            for (const entry of messages.values()) {
                                const m = restampForJoin(protocol, entry.message);
                                const base = baseIdOfCore(m);
                                if (base === null) continue;
                                const rid = recordEgressGenerationOrphan({
                                    store: egressStore,
                                    sessionId: session.id,
                                    message: { ...m, id: base, orphan: true },
                                    nowMs,
                                });
                                // #8751: remember the rid the reply body is tagged
                                // with on the wire. The stamp lands on the FIRST text
                                // part (stampEgressReplyTag finds the first text slot),
                                // so the tag's value must be that part's rid: the first
                                // text part wins, not the last. With no text part nothing
                                // gets stamped; the first captured part's rid still backs
                                // save()'s return.
                                if (rid !== null) {
                                    if (m.contentType === "text") {
                                        if (firstTextRid === null) firstTextRid = rid;
                                    } else if (captureRid === null) captureRid = rid;
                                }
                            }
                        }
                    }
                }
            } catch {
                // egress recording is best-effort (shadow lane, zero impact):
                // a store or write failure must never break the reply path.
            }
            // #8751: the wire stamp lands on the FIRST text part, so the tag's
            // value is that part's rid (first text wins over any later text part).
            if (firstTextRid !== null) captureRid = firstTextRid;
            // #8751: the streaming stamp predicted this rid at first-delta time
            // and put it on the wire. If the recorded first-text part got a
            // different rid (an idempotency-skipped twin, a frontier that moved,
            // a tool part claiming the slot), wire and flow disagree — log it;
            // never renumber (the tag is already out, the rid space is
            // append-only).
            if (streamTagRid !== null && firstTextRid !== streamTagRid) {
                loggerLog("warn", `[handoff-response] session=${session.id}: stream stamp rid ${streamTagRid} vs recorded first-text rid ${firstTextRid} — wire tag drift (append-only rid space; no renumber)`);
            }
            // #6947 turn-final write-back (direction C — persistence is
            // separated from the session identity ledger): the reply rows
            // historically only persisted when a LATER request re-sent them
            // (snapshotMessages replaces lastMessages from the request
            // array), so an idle session's last turn never reached the store
            // — the web UI kept showing the previous (stale) reply forever.
            // We must NOT append the reply to the snapshot: lastMessages is
            // the single source of truth for the resident window (digest
            // parity, web view, fork refs), and the reply's REF is minted by
            // the kernel only when a request presents it — pushing it here
            // created a window where fork/snapshot saw a message with no
            // ref and 409'd (review regression, #6953).
            // Instead the captured reply is stashed as plan-ready rows in
            // metadata.handoffReply (persisted → both views digest-equal).
            // Ids are derived EXACTLY as the next codec pass will derive
            // them: the SAME canonical seed the codecs feed
            // deriveCanonicalMessageId (#3642 — role|contentType with the
            // toolCallId slot pinned empty, toolName, and canonicalToolArgs
            // for tool calls; wire toolCallIds are transport plumbing, never
            // content identity) and the same cluster numbering (Nth
            // occurrence of the same base, counted in arrival order over the
            // snapshot). The planners turn the stash into trailing
            // NON-TAIL log rows (never tailSeqs), and the re-send — full or
            // delta path — JOINs them in place by msg_id+identity (#4390)
            // on EVERY content type, so the #3133 fast path stays green.
            // Worst case (client round-trip drift): one refused delta + one
            // redundant full re-ingest — never wrong rows.
            // Skipped when the snapshot is a bounded folded re-render: its
            // array is a pruned view, not the raw tail the store appends to.
            if (session.lastMessagesFolded !== true && Array.isArray(snapshot)) {
                const clusters = new ClusterCounter();
                for (const m of snapshot) {
                    const b = baseIdOfCore(m);
                    if (b !== null) clusters.next(b);
                }
                const rows: HandoffReplyStashRow[] = [];
                for (const entry of messages.values()) {
                    const m = restampForJoin(protocol, entry.message);
                    const b = baseIdOfCore(m);
                    // b is null only for image-part cores (the #3751 payload
                    // fingerprint lives in sidecars the capture never sets —
                    // it has no imagePart). Skip the row in that unreachable
                    // case: without a content-derived id the row could never
                    // join the re-send and would only ever be a duplicate —
                    // the reply then persists on re-send, as pre-#6947.
                    if (b === null) continue;
                    rows.push(planStoredMessageRow({ ...m, id: clusters.next(b) }));
                }
                // Each turn's save() overwrites the stash; after the re-send
                // presents the reply as a view row the planner gates it out
                // by msgId — no explicit consumption needed. The row bytes
                // duplicate metadata.handoffResponse for one turn (both
                // bounded by the HANDOFF_REPLY_MAX_BYTES cap) — accepted to
                // close the idle-persistence gap without touching the view.
                if (rows.length > 0) session.metadata["handoffReply"] = { request, rows };
            }
            // 2026-12-10 (server-issued identity): record the reply into the
            // egress op log so it carries a server-issued rid and survives a
            // restart. The metadata stash above is stripped for egress sessions,
            // so without this the reply would be lost on restart (the #6947
            // idle-persistence gap, egress flavour). Kernel ids are derived
            // EXACTLY as the stash does (ClusterCounter pre-seeded from the
            // conversation) and the same case the stash skips is skipped here.
            // Best-effort — never breaks the response.
            //
            // m7 (review): a folded re-render snapshot is a PRUNED view, so
            // seeding the cluster counter from it under-counts occurrences and
            // mints reply ids that won't join the re-send (churn). The egress
            // ledger is the full, unpruned history — seed from it when the
            // snapshot is folded so the reply is STILL recorded (fold state must
            // not block reply persistence; a restart in this window used to lose
            // it, and chain-continuation clients never re-send to self-heal).
            // When the ledger is unavailable the snapshot fallback degrades to
            // the pre-m7 best effort — recordEgressReply self-guards on the same
            // ledger, so a wrong-seed recording is rejected before it lands.
            //
            // #8751 (review MAJOR-1): the capture pass above already records the
            // reply for EVERY mode, so this return-time path is now only a
            // FALLBACK for when the capture pass did not record (egress plane off
            // / no store / empty view → captureRid === null). Running it anyway
            // double-records: on a folded re-render the ledger seed below already
            // contains the capture orphan, so the reply is counted twice and
            // mints a `_1` duplicate id that slips past recordEgressReply's
            // idempotency guard (it compares bytes.id, and `base_1` !== `base`),
            // appending a second identical reply row. Gate on captureRid === null.
            if (Array.isArray(snapshot) && captureRid === null) {
                try {
                    let ledgerCore: BiliMessage[] | null = null;
                    if (session.lastMessagesFolded === true) {
                        const st = getStore()?.egressOpLogStore();
                        const view = st?.egressStateView(session.id) ?? [];
                        if (view.length > 0) ledgerCore = rebuildCoreFromLog(view);
                    }
                    const egressClusters = new ClusterCounter();
                    const seed: readonly BiliMessage[] = ledgerCore ?? snapshot;
                    for (const m of seed) {
                        const b = baseIdOfCore(m);
                        if (b !== null) egressClusters.next(b);
                    }
                    const derived: BiliMessage[] = [];
                    for (const entry of messages.values()) {
                        const m = restampForJoin(protocol, entry.message);
                        const b = baseIdOfCore(m);
                        if (b === null) continue; // image-part core — skip (same rule as the stash)
                        derived.push({ ...m, id: egressClusters.next(b) });
                    }
                    if (derived.length > 0) recordEgressReply(session.id, derived, loggerLog);
                } catch {
                    /* best-effort: reply recording must never break the response */
                }
            }
            session.metadata.handoffResponse = { request, messages: [...messages.values()].map((entry) => entry.message) };
            markDirty(session);
            // #8751: the rid the reply was just minted with (null when the egress
            // plane is off or nothing was captured), so the wire reply can be
            // tagged with it on the wire. See stampEgressReplyTag (handoff-response.ts).
            return captureRid;
        },
    };
}

// #8751: render the server-issued rid as the acp tag the client reads back.
// Format is the kernel's acpTag shape (kernel/src/render-refs.ts: `acpTag`,
// `<acp tokens="N" type="T">REF</acp>`; LT/GT hex-escaped per KDD#2). The ref is
// the model-visible message number "m" + zero-padded rid (same space stampEgressRids
// mints into ledgerSeq). Reproduced here (not imported) because the kernel keeps
// acpTag private and this is a pure string render, not a stream injector.
const EGRESS_REPLY_TAG_LT = "\x3c";
const EGRESS_REPLY_TAG_GT = "\x3e";

function formatEgressReplyTagTokens(n: number): string {
    if (n < 1000) return String(n);
    if (n < 10000) return (n / 1000).toFixed(1) + "K";
    return String(Math.round(n / 1000)) + "K";
}

function egressReplyAcpTag(rid: number, text: string): string {
    const tokens = Math.max(1, Math.ceil(text.length / 4));
    const ref = "m" + String(rid).padStart(5, "0");
    return EGRESS_REPLY_TAG_LT + "acp tokens=\"" + formatEgressReplyTagTokens(tokens) + "\" type=\"text\"" + EGRESS_REPLY_TAG_GT + ref + EGRESS_REPLY_TAG_LT + "/acp" + EGRESS_REPLY_TAG_GT;
}

/**
 * #8751 streaming: the tag rides the FIRST text delta, before the full reply
 * length exists — the tokens attribute can only be the floor (1; the kernel's
 * ACP_TAG_RE requires a valid number). The rid is the payload a client reads
 * back; the non-streaming stamp (egressReplyAcpTag) carries the real length
 * estimate. Rendered as tag + "\n" so the first delta follows on its own line,
 * matching the non-streaming wire shape exactly.
 */
export function egressStreamTagString(rid: number): string {
    const ref = "m" + String(rid).padStart(5, "0");
    return EGRESS_REPLY_TAG_LT + "acp tokens=\"1\" type=\"text\"" + EGRESS_REPLY_TAG_GT + ref + EGRESS_REPLY_TAG_LT + "/acp" + EGRESS_REPLY_TAG_GT + "\n";
}

/**
 * #8751: the relay's echo detector warns when a response stream carries an acp
 * tag, but the server's OWN stream stamp is exactly such a tag — so it must be
 * removed from the raw chunk before the detector runs, or every stamped turn
 * false-warns (and masks a genuine client echo). Wire frames are JSON-serialized
 * (SSE data lines / JSONL), so the stamp's quotes arrive as \" and its trailing
 * newline as the two chars \n — the literal ownStreamStamp() never matches the
 * chunk bytes. This escapes it the same way the adapters' JSON serializer does,
 * then strips every occurrence. A genuine echo from an earlier turn carries a
 * different rid and survives. Exported for tests/egress-stream-tag.test.ts.
 */
export function stripOwnStreamStamp(chunk: string, ownStamp: string | null | undefined): string {
    if (ownStamp === null || ownStamp === undefined) return chunk;
    const escaped = JSON.stringify(ownStamp).slice(1, -1);
    return chunk.split(escaped).join("");
}

/**
 * #8751: stamp the captured reply's rid into the wire response body as an acp
 * tag, prefixed to the assistant text. The client (bili adapter) reads the rid
 * back out of the body and reports {rid, msgid} for the future backfill. The
 * recorded flow bytes stay raw (the tag is wire-only, so the h_ content identity
 * and reconcile are untouched). No-op when the egress plane is off (rid null) —
 * stamping is best-effort and never breaks the response.
 */
export function stampEgressReplyTag(json: Record<string, unknown>, protocol: string | undefined, rid: number | null | undefined): void {
    if (rid == null || rid <= 0) return;
    try {
        const stamp = (text: string): string => egressReplyAcpTag(rid, text) + "\n" + text;
        if (protocol === "openai") {
            const message = (json.choices as Array<{ message?: { content?: unknown } }> | undefined)?.[0]?.message;
            if (!message) return;
            if (typeof message.content === "string") message.content = stamp(message.content);
            else if (Array.isArray(message.content)) {
                const part = (message.content as Array<{ type?: unknown; text?: unknown }>).find((p) => p && p.type === "text" && typeof p.text === "string");
                if (part) (part as { text: string }).text = stamp((part as { text: string }).text);
            }
        } else if (protocol === "anthropic") {
            const blocks = json.content as Array<{ type?: unknown; text?: unknown }> | undefined;
            if (!Array.isArray(blocks)) return;
            const block = blocks.find((b) => b && b.type === "text" && typeof b.text === "string");
            if (block) (block as { text: string }).text = stamp((block as { text: string }).text);
        } else if (protocol === "responses") {
            const output = json.output as Array<{ content?: Array<{ type?: unknown; text?: unknown }> }> | undefined;
            if (!Array.isArray(output)) return;
            for (const item of output) {
                if (!item || !Array.isArray(item.content)) continue;
                const part = item.content.find((c) => c && c.type === "output_text" && typeof c.text === "string");
                if (part) { (part as { text: string }).text = stamp((part as { text: string }).text); break; }
            }
        } else if (protocol === "google") {
            const parts = (json.candidates as Array<{ content?: { parts?: Array<{ text?: unknown }> } }> | undefined)?.[0]?.content?.parts;
            if (!Array.isArray(parts)) return;
            const part = parts.find((p) => p && typeof p.text === "string");
            if (part) (part as { text: string }).text = stamp((part as { text: string }).text);
        }
    } catch (err) {
        // best-effort: a tagging failure must never break the response — but it
        // must not be silent either, or a broken stamp is invisible to every
        // other signal.
        loggerLog("warn", `[handoff-response] stampEgressReplyTag failed (rid=${rid}): ${err instanceof Error ? err.message : String(err)}`);
    }
}

export function captureHandoffJson(reply: HandoffReply | undefined, protocol: string | undefined, json: Record<string, unknown>, sessionId?: string): void {
    if (!reply) {
        // No handoff reply to fill, but the egress reply recording (#8732
        // reply-time recording) is independent of it — a host session with a
        // plugin that never builds a handoff reply still needs the reply recorded.
        recordEgressReplyFromJson(protocol, json, sessionId);
        return;
    }
    try {
        if (json.error || (protocol === "responses" && json.status && json.status !== "completed")) { reply.discard(); return; }
        let messages: CoreMessage[];
        if (protocol === "openai") {
            const message = (json.choices as Array<{ message?: unknown }> | undefined)?.[0]?.message;
            messages = openaiToCore({ messages: [message] } as Parameters<typeof openaiToCore>[0]).msgs;
        } else if (protocol === "anthropic") {
            messages = anthropicToCore({ messages: [json] } as Parameters<typeof anthropicToCore>[0]).msgs;
        } else if (protocol === "responses") {
            messages = responsesToCore({ input: json.output } as Parameters<typeof responsesToCore>[0]).msgs;
        } else if (protocol === "google") {
            const content = (json.candidates as Array<{ content?: unknown }> | undefined)?.[0]?.content;
            messages = googleToCore({ contents: [content] } as Parameters<typeof googleToCore>[0]).msgs;
        } else return;
        const assistant = messages.filter((m) => m.role === "assistant");
        reply.replace(assistant);
        recordEgressReplyFromJson(protocol, json, sessionId, assistant);
    } catch (err) {
        loggerLog("debug", `[handoff] JSON reply capture skipped (codec failed for protocol ${protocol ?? "unknown"}): ${err instanceof Error ? err.message : String(err)}`);
        reply.discard();
    }
}

/** #8732: record the response's assistant cores under the reply intent the
 *  host plugin reported at step start (session.step.started). Responses-wire
 *  only — the intent channel is keyed on the conversation the plugin drives.
 *  Best-effort: a recording failure never affects the response path. */
function recordEgressReplyFromJson(protocol: string | undefined, json: Record<string, unknown>, sessionId: string | undefined, precomputed?: CoreMessage[]): void {
    if (protocol !== "responses" || sessionId === undefined || sessionId === "") return;
    // Error and incomplete responses never completed the step's host message —
    // recording them under the intent would put a partial reply in the ledger
    // that the host's next request then contradicts. The reply path of
    // captureHandoffJson gates on this before the codec; the no-reply
    // (passthrough) path reaches here directly, so the gate lives here too.
    if (json.error || (typeof json.status === "string" && json.status !== "completed")) return;
    try {
        const cores = precomputed ?? responsesToCore({ input: json.output } as Parameters<typeof responsesToCore>[0]).msgs;
        recordEgressReplyWithIntent(sessionId, cores.filter((m) => m.role === "assistant"));
    } catch { /* best-effort by contract */ }
}

