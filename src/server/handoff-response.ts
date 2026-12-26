import type { CoreMessage } from "acp-kernel";
import type { BiliMessage } from "acp-kernel/wire";
import { anthropicToCore, canonicalToolArgs, ClusterCounter, deriveCanonicalMessageId, googleToCore, openaiToCore, responsesToCore } from "acp-kernel/wire";
import { markDirty, type Session } from "../session.js";
import { log as loggerLog } from "../logger.js";
import { planStoredMessageRow, type HandoffReplyStashRow } from "../storage/ingest.js";
import { recordEgressReply } from "./egress-lane-io.js";
import { getStore } from "../persist.js";
import { rebuildCoreFromLog } from "../storage/egress-serve.js";
import { recordEgressGenerationOrphanEx, updateEgressOrphanRowBytes, EgressInvariantFaultError, EgressStateCorruptError, appendEgressTurnBatch, mintEgressResTag, markEgressRecordingFault } from "../storage/egress-record.js";
import { EgressConcurrentWriteError, EgressFullTableLoadError, type EgressViewRow } from "../storage/egress-state.js";
import { clearEgressPending, egressPendingFrontier, hasEgressPendingRows, setEgressPendingResRid, takeEgressPending, type EgressPendingTurn } from "./egress-pending.js";
import { THREADS_REANCHOR_KEY } from "./threads-lane.js";
import { RESPONSES_REANCHOR_KEY } from "./responses-delta-lane.js";
import { egressPlaneGateOn } from "../knobs.js";
import { renderAnchorTag } from "./egress-anchor.js";
import { EGRESS_LAST_ANCHOR_KEY, isAnchorStripped } from "./egress-incremental.js";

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
export function baseIdOfCore(m: BiliMessage): string | null {
    const text = m.text ?? "";
    // #9271: on the egress plane the codec mints NO id — rows are born "" and
    // the record leg issues the server-issued r<rid> (KDD #28). baseIdOfCore
    // was the one place still deriving the off-plane content-hash identity on
    // the plane: the h_ it handed to ClusterCounter leaked into the reply
    // bytes and faulted the record leg's identity guard. Passing egressPlaneOn
    // keeps it in the plane's identity space ("" births through ClusterCounter
    // unchanged, #8949); off-plane the bytes are identical to before.
    const plane = { egressPlaneOn: egressPlaneGateOn() };
    switch (m.contentType) {
        case "text":
            if (m.imagePart) return null;
            return deriveCanonicalMessageId(m.originalRole ?? m.role, "text", text, plane);
        case "reasoning":
            return deriveCanonicalMessageId("assistant", "reasoning", text, plane);
        case "tool-call":
            return deriveCanonicalMessageId("assistant", "tool-call", canonicalToolArgs(text), { ...plane, toolName: m.toolName });
        case "tool-result":
            return deriveCanonicalMessageId("tool", "tool-result", text, { ...plane, toolName: m.toolName });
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

export function createHandoffReply(session: Session, canSave: () => boolean = () => true, protocol?: string, egressPendingHandle?: EgressPendingTurn) {
    const request = session.stats.requests;
    const snapshot = session.lastMessages;
    const messages = new Map<string, { message: CoreMessage; bytes: number; textBytes: number; lastCodeUnit: number }>();
    let bytes = 0;
    let discarded = false;
    // #8920: the record-time acp tag (full `<acp ...>ref</acp>`) minted for the
    // reply's first text part. Set by save(); surfaced via citation() so the res
    // wire can carry it back to the client (the client reads each message's rid
    // off the response instead of the flow table).
    let capturedCitationTag: string | null = null;
    // #8920 (early mint — kill the end-of-turn streaming buffer): the rid/tag
    // minted at the FIRST text chunk via mintEarly(), so the res wire can
    // prepend the tag in real time instead of holding the whole turn until
    // save(). earlyBound tracks whether save() has already prepended earlyTag
    // onto the first text row (so the RID-only diff binds the full reply to the
    // early row as a U — rid unchanged — instead of entering fresh + retiring).
    let earlyRid: number | null = null;
    let earlyTag: string | null = null;
    let earlyKey: string | undefined;
    let earlyBound = false;
    // #9036: the rid of the LAST res row save() booked for this reply (ANY
    // content type — text, tool-call, reasoning). Surfaced via anchorTag(): the
    // wire anchor the incremental probe forks at. The value-start res tag only
    // covers TEXT rows, so a reply ending on a tool-call / reasoning part used
    // to leave the probe's anchor stuck on the last text row (stale-anchor 500
    // on every resend, #9036). null = nothing booked (plane off / interrupted /
    // failed) => no anchor.
    let lastBookedRid: number | null = null;
    // #8970 (deferred booking): this reply owns a pending req batch (the handle
    // travels prepare -> Prepared -> relay -> here). deferredMint: the
    // speculative res tag is on the wire (the row does NOT exist yet).
    // deferredSettled: save()'s first pass ran (the flush was attempted).
    // deferredSuppressed: nothing may book this turn's res (flush failed /
    // pending lost) -- the recordEgressReply fallback must not fire either
    // (a res row never books without its req batch).
    const deferred = egressPendingHandle !== undefined;
    let deferredMint = false;
    let deferredSettled = false;
    let deferredSuppressed = false;
    // A capture part keeps its ledger identity across save() calls. Keys are
    // local to this reply, so identical text in a new turn still gets a new RID.
    const recordedParts = new Map<string, { rid: number; tag: string | null; message: CoreMessage }>();
    let saved = false;
    // #8936 (review fix): content changed since the last save() — any put()
    // (append/tool/replace) sets it. The saved gate below must not freeze the
    // capture contract (tests/handoff-capture-work.test.ts: "a saved response
    // remains immutable when the same capture accepts another delta"): a
    // save() AFTER further deltas has to refresh the stash and the ledger.
    // Only a NO-CHANGE re-save is skipped — distinctGeneration:true disables
    // the byte dedupe, so re-recording identical content would mint a second
    // rid for the same reply (tests/issue8920-res-acp-tag.test.ts #8932).
    let dirty = true;
    // #8920 (early-mint cleanup — review HIGH #1/#2): best-effort fold of the
    // reply's CURRENT first-text content into the already-minted early row. Two
    // callers, one mechanism:
    //  - foldEarly() at end-of-turn — interrupted / aborted / MAX_LOOP_ROUNDS /
    //    upstream-error turns never reach save();
    //  - discard() when the reply exceeds HANDOFF_REPLY_MAX_BYTES mid-stream —
    //    the early row's wire tag is ALREADY on the wire, so the row must not be
    //    left holding only the first chunk.
    // Never throws: a recording fault must not break the response path; a
    // citation-tag assertion fault is logged loudly, not rethrown (this runs in a
    // finally / mid-stream, where throwing would mask the turn's real exit).
    // EXCEPTION (#9130 ruling "不要留活口"): the full-table-load assertion
    // (EgressFullTableLoadError) IS rethrown below — a hard fault, never degraded.
    const foldEarlyIntoRow = (): void => {
        // #8970: a deferred turn's speculative row does not exist (nothing is
        // booked until save()) -- there is nothing to fold into.
        if (deferredMint) return;
        if (earlyRid === null || earlyBound) return;
        try {
            if (!egressPlaneGateOn()) return;
            const egressStore = getStore()?.egressOpLogStore?.();
            if (egressStore == null) return;
            const nowMs = Date.now();
            const entry = earlyKey === undefined ? undefined : messages.get(earlyKey);
            if (entry) {
                const m = restampForJoin(protocol, entry.message);
                if (m.contentType !== "text") return;
                const base = baseIdOfCore(m);
                if (base === null) return;
                if (updateEgressOrphanRowBytes({
                    store: egressStore,
                    sessionId: session.id,
                    rid: earlyRid,
                    message: { ...m, id: base, orphan: true },
                    nowMs,
                })) {
                    earlyBound = true;
                    // The wire already carries earlyTag (spliced at the first text
                    // frame); keep citation() consistent with the row.
                    capturedCitationTag = earlyTag;
                }
            }
        } catch (err) {
            // #9130 ruling: the full-table-load assertion is a hard fault — propagate, never degrade.
            if (err instanceof EgressFullTableLoadError) throw err;
            if (err instanceof EgressInvariantFaultError) {
                loggerLog("error", `[egress] early fold FAILED the citation-tag assertion (session=${session.id}): ${err.message}`);
            } else {
                // #8920 follow-up (review LOW): non-invariant faults (transient DB
                // faults) used to be swallowed with no log here. They still never
                // break the response path (best-effort), but log so the degradation
                // — a row that stays partial under a live wire tag — is observable.
                loggerLog("warn", `[egress] early fold degraded (session=${session.id}): ${err instanceof Error ? err.message : String(err)}`);
            }
        }
    };
    // #8970 (deferred booking): the speculative mint -- NO row is booked at
    // the first text chunk. The tag rides on the wire (the client reads the
    // res rid off the response -- #8920) and the row itself lands atomically
    // with the req batch at save(). The tag is computed with mintEgressResTag
    // (the exact stamp formula for a res I row), so save() pre-stamps the
    // message with it and the stamp pass's canonical-skip keeps it
    // byte-identical -- wire tag and stored row tag can never drift.
    const mintEarlyDeferred = (partKey?: string): string | null => {
        if (discarded || session.stats.requests !== request || session.lastMessages !== snapshot || !canSave()) return null;
        if (!egressPlaneGateOn()) return null;
        const egressStore = getStore()?.egressOpLogStore?.();
        if (egressStore == null) return null;
        // The empty-view gate the immediate path uses (view.length === 0):
        // a create/bootstrap turn has an empty store view but its pending I
        // rows ARE the conversation -- the tag must still mint.
        if (!hasEgressPendingRows(egressPendingHandle) && egressStore.egressStateView(session.id).length === 0) return null;
        try {
            for (const [key, entry] of messages) {
                if (partKey !== undefined && key !== partKey) continue;
                const m = restampForJoin(protocol, entry.message);
                if (m.contentType !== "text") continue;
                const base = baseIdOfCore(m);
                if (base === null) continue;
                const resRid = egressPendingFrontier(session.id, egressPendingHandle, egressStore) + 1;
                const tag = mintEgressResTag({ ...m, id: base, orphan: true }, resRid);
                if (tag === null) continue;
                earlyRid = resRid;
                earlyTag = tag;
                earlyKey = key;
                setEgressPendingResRid(egressPendingHandle, resRid);
                deferredMint = true;
                return earlyTag;
            }
            return null;
        } catch (err) {
            if (err instanceof EgressInvariantFaultError) {
                loggerLog("error", `[egress] deferred early mint FAILED the citation-tag assertion (session=${session.id}): ${err.message}`);
                throw err;
            }
            loggerLog("warn", `[egress] deferred early mint degraded (session=${session.id}): ${err instanceof Error ? err.message : String(err)}`);
            return null;
        }
    };
    const discard = () => {
        // #8920 (review HIGH #1): the reply just exceeded HANDOFF_REPLY_MAX_BYTES
        // and is being abandoned, but the early row's wire tag is ALREADY on the
        // wire. Fold the current content into the early row BEFORE clearing, so
        // the row the client's tag points at holds the reply up to the cap instead
        // of only the first chunk (otherwise a dangling partial row). foldEarlyIntoRow
        // no-ops when nothing was minted or the row was already bound.
        foldEarlyIntoRow();
        // #8970: a discarded reply never reaches save() -- drop the pending
        // req batch now (foldEarly's finally-clear is the belt to these braces).
        if (deferred) clearEgressPending(egressPendingHandle);
        discarded = true;
        messages.clear();
    };
    const messageSize = (message: CoreMessage, textBytes = Buffer.byteLength(message.text ?? "")): number =>
        textBytes + Buffer.byteLength(message.toolName ?? "") + Buffer.byteLength(message.toolCallId ?? "") + 128;
    const put = (key: string, message: CoreMessage, textBytes?: number, lastCodeUnit?: number) => {
        if (discarded) return;
        const previous = messages.get(key);
        const text = message.text ?? "";
        const measuredTextBytes = textBytes ?? Buffer.byteLength(text);
        const size = messageSize(message, measuredTextBytes);
        bytes += size - (previous?.bytes ?? 0);
        if (bytes > HANDOFF_REPLY_MAX_BYTES) { discard(); return; }
        messages.set(key, { message, bytes: size, textBytes: measuredTextBytes, lastCodeUnit: lastCodeUnit ?? text.charCodeAt(text.length - 1) });
        dirty = true;
    };
    return {
        get discarded() { return discarded; },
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
        setText(key: string, text: string) {
            put(key, { id: `reply_${key}`, role: "assistant", contentType: "text", text });
        },
        replace(next: CoreMessage[], keys?: ReadonlyMap<CoreMessage, string>) {
            if (discarded) return;
            let replacementBytes = 0;
            for (const message of next) {
                replacementBytes += messageSize(message);
                if (replacementBytes > HANDOFF_REPLY_MAX_BYTES) {
                    // Discard folds the previously captured prefix into the
                    // published RID. It must run before clearing that prefix.
                    discard();
                    return;
                }
            }
            const previous = [...messages.entries()];
            messages.clear();
            bytes = 0;
            const reserved = new Set(keys?.values());
            for (const [i, m] of next.entries()) {
                const [oldKey, old] = previous[i] ?? [];
                let key = keys?.get(m);
                if (key === undefined) {
                    // Without wire identities, a replacement describes revisions
                    // by slot. Never reuse another slot's explicit identity.
                    if (!keys && oldKey !== undefined && (oldKey === earlyKey || recordedParts.has(oldKey)) && old?.message.contentType === m.contentType && old.message.toolCallId === m.toolCallId) {
                        key = oldKey;
                    } else {
                        key = String(i);
                        while (reserved.has(key) || key === earlyKey || recordedParts.has(key)) key += "_";
                    }
                }
                put(key, { id: `reply_${key}`, role: "assistant", contentType: m.contentType, text: m.text, toolName: m.toolName, toolCallId: m.toolCallId });
            }
        },
        discard,
        // #8920: the record-time acp tag minted for the reply's first text part
        // (full `<acp ...>ref</acp>`), or null when nothing was captured/tagged
        // (egress plane off, tool-call-only reply, or an idempotent skip). The
        // res wire stamps this onto the response so the client can read each
        // message's rid off the response instead of the flow table.
        citation(): string | null { return capturedCitationTag; },
        // #9036: the wire anchor for this reply's LAST booked res row — the rid
        // the incremental probe must fork at (ANY content type). null when
        // nothing was booked (plane off / interrupted / failed / idempotent
        // skip): no anchor, the probe returns null and the server full-parses
        // (the res-tag fork fallback is retired -- rule 0, #9056).
        anchorTag(): string | null {
            return lastBookedRid === null ? null : renderAnchorTag(lastBookedRid);
        },
        // #9475: has THIS session's client been observed stripping the anchor's
        // carrier on echo (the request probe flagged it after a gate-passed,
        // anchor-less body while a prior anchor rid was on file)? Emission sites
        // consult this to ride the anchor on a text carrier (which stripping
        // clients keep) instead of the reasoning channel they drop. Anchor-
        // keeping hosts never see the flag, so they keep the folded reasoning
        // carrier (#9470). Reads the same session_ext the detector wrote.
        anchorStripped(): boolean {
            return isAnchorStripped(session.id);
        },
        // #8970: terminal hook for stream pipes that never run the kernel loop
        // (raw proxy passthrough / JSONL strip / reasoning guard / zed NDJSON /
        // reset-after-success non-SSE / forged responses) — relay's outer
        // finally calls it on EVERY exit. completed=true books the pending req
        // batch (res-done = book); completed=false drops it (no done, no
        // book). Idempotent w.r.t. save()/foldEarly(): once the pending was
        // taken/cleared the hook is a no-op, so hooked lanes (loop/plugin/JSON)
        // are unaffected.
        finalizeStream(completed: boolean) {
            if (!deferred) return;
            if (!completed) {
                // interrupted -> book nothing; never fold (deferredMint stays
                // true so foldEarlyIntoRow no-ops -- review HIGH-2).
                clearEgressPending(egressPendingHandle);
                return;
            }
            const pending = takeEgressPending(egressPendingHandle);
            if (pending === undefined) return;
            const egressStore = getStore()?.egressOpLogStore?.();
            if (egressStore == null) { deferredSuppressed = true; return; }
            try {
                appendEgressTurnBatch({ store: egressStore, sessionId: session.id, ops: pending.ops, baseSeq: pending.baseSeq, nowMs: pending.nowMs, prev: pending.prev, ledger: pending.ledger });
                // #9214: the threads fold re-anchor landed — clear the flag.
                if (pending.threadsReanchorClear) getStore()?.setSessionExt(session.id, THREADS_REANCHOR_KEY, false);
                if (pending.responsesReanchorClear) getStore()?.setSessionExt(session.id, RESPONSES_REANCHOR_KEY, false);
            } catch (err) {
                // #9021 (rule 0): a corrupt ledger point at finalize time is
                // critical req-row history — propagate it (mirrors the save()
                // flush above), not suppress into a silent loss.
                if (err instanceof EgressStateCorruptError) throw err;
                // 2026-12-22 (rule 0 — 兜底移除, owner ruling: eg mode failure=failure):
                // in eg mode a failed deferred flush is a real req-row loss — surface
                // it loudly (relay.ts:398 catches + logs at error level). Non-eg keeps
                // the legacy suppress-and-re-record-on-next-echo behavior (out of scope).
                // EXCEPTION (#9061 re-review MINOR-4, both reviewers): a stale deferred
                // turn (EgressConcurrentWriteError = the CAS guard refused a concurrent-
                // turn race) is the SAME benign signal save() suppresses — booking nothing
                // is the designed outcome and the dangling wire tag self-heals via the
                // next turn's echo. Exempt it here too so finalizeStream and save() treat
                // a benign CAS race identically (suppress-and-warn), not loudly.
                if (egressPlaneGateOn() && !(err instanceof EgressConcurrentWriteError)) throw err;
                deferredSuppressed = true;
                loggerLog("warn", `[egress] deferred finalize flush failed (session=${session.id}): ${err instanceof Error ? err.message : String(err)}`);
            }
        },
        // #8920 (early mint — kill the end-of-turn streaming buffer): mint the
        // reply's rid at the FIRST text chunk instead of at save()/end-of-turn,
        // so the res wire can prepend the tag in real time. The client then
        // receives content immediately instead of waiting for the whole turn.
        // Records the current (partial) first-text message as an orphan row and
        // returns its tag. save() later binds the FULL reply onto this same row
        // (prepending the tag so the RID-only diff sees the same rid → a U that
        // rewrites the bytes, rid unchanged) instead of entering fresh + retiring.
        // Idempotent: returns the already-minted tag. null when the egress plane
        // is off / no store / no text part yet / a genuine recording fault.
        mintEarly(partKey?: string): string | null {
            if (earlyTag !== null) return earlyTag;
            // #8970: deferred turns mint SPECULATIVELY -- no row is booked at
            // the first text chunk; the row lands atomically with the req
            // batch at save().
            if (deferred) return mintEarlyDeferred(partKey);
            if (discarded || session.stats.requests !== request || session.lastMessages !== snapshot || !canSave()) return null;
            if (!egressPlaneGateOn()) return null;
            try {
                const egressStore = getStore()?.egressOpLogStore?.();
                if (egressStore == null) return null;
                const view = egressStore.egressStateView(session.id);
                if (view.length === 0) return null;
                const nowMs = Date.now();
                for (const [key, entry] of messages) {
                    if (partKey !== undefined && key !== partKey) continue;
                    const m = restampForJoin(protocol, entry.message);
                    if (m.contentType !== "text") continue;
                    const base = baseIdOfCore(m);
                    if (base === null) continue;
                    const recorded = recordEgressGenerationOrphanEx({
                        store: egressStore,
                        sessionId: session.id,
                        message: { ...m, id: base, orphan: true },
                        nowMs,
                        distinctGeneration: true,
                    });
                    if (recorded !== null) {
                        earlyRid = recorded.rid;
                        earlyTag = recorded.tag;
                        earlyKey = key;
                        return earlyTag;
                    }
                }
                return null;
            } catch (err) {
                // #9130 ruling: the full-table-load assertion is a hard fault — propagate, never degrade.
                if (err instanceof EgressFullTableLoadError) throw err;
                if (err instanceof EgressInvariantFaultError) {
                    loggerLog("error", `[egress] early mint FAILED the citation-tag assertion (session=${session.id}): ${err.message}`);
                    throw err;
                }
                // #8920 follow-up (review LOW): non-invariant faults (transient DB
                // faults) used to return null silently. The wire falls back to no
                // tag for this chunk (the next text frame retries the mint), but log
                // so the degradation is observable.
                loggerLog("warn", `[egress] early mint degraded (session=${session.id}): ${err instanceof Error ? err.message : String(err)}`);
                return null;
            }
        },
        // #8920 (early mint — interrupted/failed turns): best-effort fold of the
        // reply's CURRENT first-text content into the early row. save() only runs
        // on clean completions; a truncated / aborted / MAX_LOOP_ROUNDS /
        // upstream-error turn never reaches it, and without this fold the early
        // row would hold only the FIRST chunk's text while the client saw the
        // whole first message — the row the wire tag points at would be garbage,
        // and the next turn's echo reconciliation would never match it.
        // runCompressLoop calls this from its finally (every exit shape).
        //
        // Known limitation (review MEDIUM #4): this folds the FIRST text message
        // only — the one the wire tag's rid points at. A multi-part interrupted
        // turn (text → tool call → text) records that first text message but not
        // the later parts; save() (which records every message) never runs on an
        // interrupted turn. Not a regression — the pre-#8920 design recorded
        // NOTHING on interrupted turns — and the wire tag only ever addressed the
        // first text message, so the rid stays valid. Recording the full multi-part
        // reply on interruption is a separate enhancement (it would mirror save()'s
        // per-message loop here, minus the requests/lastMessages guards).
        //
        // #8920 (review HIGH #2): this deliberately does NOT re-check the
        // requests/lastMessages guards save() uses. The early row belongs to THIS
        // turn — its rid was minted from this turn's first text chunk. When a new
        // request lands mid-stream (the client cancels a slow generation and
        // resends — the exact scenario #8920 targets), save()'s guards would make
        // the fold a no-op and strand a partial row under a live wire tag. Folding
        // is safe under an interleaved request because updateEgressOrphanRowBytes
        // rewrites the row BY RID and never consults the snapshot; a concurrent
        // turn records its own rows under different rids. Only a genuine discard
        // (the reply gave up — discard() already folded) or canSave()===false
        // blocks the fold. No-op when nothing was minted or save() already folded.
        // Unlike save(), a citation-tag assertion fault is logged but NOT rethrown:
        // this runs in a finally, where throwing would mask the turn's real exit.
        foldEarly(): void {
            // #8970: an interrupted turn books NOTHING -- drop the pending req
            // batch (the turn never reached res-done). Before every guard: the
            // pending belongs to this turn whatever the save guards say. Never
            // reset deferredMint: a deferred turn's speculative row was never
            // booked, so folding into rid===earlyRid could match and overwrite
            // a CONCURRENT turn's booked row at that rid (review HIGH-2). With
            // deferredMint left true, foldEarlyIntoRow no-ops for every
            // deferred turn; a successful save() already took the pending, so
            // this clear is a no-op there.
            if (deferred) clearEgressPending(egressPendingHandle);
            if (earlyRid === null || earlyBound) return;
            if (discarded || !canSave()) return;
            foldEarlyIntoRow();
        },
        save() {
            // #9320: an empty reply must not skip a deferred turn's pending req-batch
            // flush — the request was sent and must be recorded even when the model
            // returned no output. Res-row booking is a no-op on empty messages.
            if (discarded || (!messages.size && !deferred) || session.stats.requests !== request || session.lastMessages !== snapshot || !canSave()) return;
            // #8936 (review fix): skip ONLY a no-change re-save (see `dirty`
            // above). A re-save after further deltas must still run — it
            // refreshes metadata.handoffResponse/handoffReply and folds or
            // re-records the ledger rows exactly as pre-#8936.
            if (saved && !dirty) return;
            saved = true;
            // Record-at-generation (#8452 h_ orphan): persist each reply message
            // into the egress flow NOW — before the client echoes it back — so the
            // rows exist with an empty msgid (the kernel h_… self-hash is forbidden
            // on the log). The stamp pass canonicalizes bytes.id to the server-issued
            // r<rid>; next turn's reconcileEchoedOrphans binds the echoed rows BY
            // RID (#8953 — no content guessing), so the response never faults on
            // the identity guard and never duplicates a row. No-op when the egress
            // plane is off (no egress store). In eg mode (rule 0 — 兜底移除, owner
            // ruling "failure is failure") a recording failure DOES break the reply
            // path: save()'s outer catch marks + rethrows it loudly (batch-3) instead
            // of the old warn-and-continue; non-eg keeps best-effort warn-and-continue.
            // 2026-12-16 (#8751): this capture-time pass now runs for EVERY mode —
            // host (plugin/envelope) AND idless (proxy/MCP/no-msgid). The reply is
            // minted into the flow with the server-issued "" msgid and an issued
            // rid the moment the server returns it, so the flow table holds the
            // reply's rid before any client echo (#8856: the recorded bytes carry
            // the record-time citation tag, which can ride on the wire; echoes
            // are matched by req/res structure, not a
            // client-reported {rid, msgid}). The old host-skip is
            // gone: a host session no longer relies on its own re-send as the
            // first durable record. When the host re-sends the conversation the
            // captured "" row retires via the suffix-run D exemption and the echo
            // re-enters under the host's msgid (the same D+I shape any moved row
            // takes); the echoed h_ id reconciles against this orphan's bytes.id.
            let captureRid: number | null = null;
            let firstTextRid: number | null = null;
            // #8920: the record-time acp tag minted for the first text part,
            // surfaced so the res wire can carry it back to the client. Kept
            // beside firstTextRid (same "first text wins" rule); null when the
            // row carried no tag (e.g. a tool-call-only capture).
            let firstTextTag: string | null = null;
            try {
                if (egressPlaneGateOn()) {
                    const egressStore = getStore()?.egressOpLogStore?.();
                    if (egressStore != null) {
                        // #8970 (deferred booking): the FIRST save of a deferred
                        // turn flushes the pending req batch (appendEgressTurnBatch,
                        // CAS-guarded) and the res rows land on top of it in the
                        // same pass. A failed flush (CAS moved / corrupt) suppresses
                        // the whole pass -- a res row never books without its req.
                        let view: EgressViewRow[];
                        const pending = deferred ? takeEgressPending(egressPendingHandle) : undefined;
                        if (deferredSuppressed) {
                            view = [];
                        } else if (pending !== undefined) {
                            deferredSettled = true;
                            try {
                                view = appendEgressTurnBatch({
                                    store: egressStore,
                                    sessionId: session.id,
                                    ops: pending.ops,
                                    baseSeq: pending.baseSeq,
                                    nowMs: pending.nowMs,
                                    prev: pending.prev,
                                    ledger: pending.ledger,
                                });
                                // #9214: the threads fold re-anchor landed — clear the flag.
                                if (pending.threadsReanchorClear) getStore()?.setSessionExt(session.id, THREADS_REANCHOR_KEY, false);
                                if (pending.responsesReanchorClear) getStore()?.setSessionExt(session.id, RESPONSES_REANCHOR_KEY, false);
                            } catch (flushErr) {
                                // 2026-12-22 (rule 0 — 兜底移除, owner ruling: eg mode
                                // failure=failure): a failed deferred REQ flush is a real
                                // req-row loss. Restore the #8970 suppression flag FIRST (a res row
                                // never books without its req batch) so the res-recording fallback
                                // below can't book a dangling res, THEN throw so the failure is loud.
                                // NOTE: save()'s outer catch warn-and-continues on non-EIF throws
                                // ONLY in non-eg mode; in eg mode (rule 0, batch-3) it marks +
                                // rethrows the flush failure loudly (the reply-capture policy —
                                // owner ruling). EIF propagates in both modes.
                                // (this block is already eg-gated by egressPlaneGateOn()).
                                deferredSuppressed = true;
                                throw flushErr;
                            }
                        } else if (deferred && !deferredSettled) {
                            // The pending was evicted (8+ in-flight turns) or
                            // lost -- nothing computed a flushable batch here.
                            deferredSettled = true;
                            deferredSuppressed = true;
                            view = [];
                            loggerLog("warn", `[egress] deferred pending lost before save() (session=${session.id}) -- res not booked alone`);
                        } else {
                            view = egressStore.egressStateView(session.id);
                        }
                        if (view.length > 0) {
                            const nowMs = Date.now();
                            // #8970 deferred first-save ordering: the cited (early)
                            // row lands FIRST -- it must take the speculative res
                            // rid (the flush just appended the req batch and the
                            // CAS guard proved nothing moved, so the diff's natural
                            // allocation equals the pending frontier plus one).
                            // Parts streamed BEFORE the first text chunk re-insert
                            // before it; parts after it append in order -- the
                            // original streaming order is preserved.
                            const deferredFirst = pending !== undefined;
                            const allKeys = [...messages.keys()];
                            const earlyAt = deferredFirst && earlyRid !== null && earlyKey !== undefined && messages.has(earlyKey) ? allKeys.indexOf(earlyKey) : -1;
                            const orderedKeys = earlyAt >= 0 ? [earlyKey as string, ...allKeys.slice(0, earlyAt), ...allKeys.slice(earlyAt + 1)] : allKeys;
                            let beforeRid = earlyRid ?? undefined;
                            // #9036 (review round-2): rids confirmed live THIS
                            // save. recordedParts survives across saves, so a row
                            // that vanished between saves (U-path update failed ->
                            // warn + continue) leaves a STALE entry behind; the
                            // rescan below must not name it, or the next turn's
                            // probe 500s on "anchor rid X is not a res row in the
                            // egress ledger". Tracking the live rids keeps the
                            // anchor on rows that exist WITHOUT changing the
                            // pre-existing "vanished parts are not re-booked"
                            // behavior (that quirk predates #9036, out of scope).
                            const liveRids = new Set<number>();
                            for (const [oi, key] of orderedKeys.entries()) {
                                if (earlyAt >= 0) beforeRid = oi === 0 || earlyRid === null ? undefined : (oi <= earlyAt ? earlyRid : undefined);
                                else if (key === earlyKey) beforeRid = undefined;
                                const entry = messages.get(key);
                                if (entry === undefined) continue;
                                const m = restampForJoin(protocol, entry.message);
                                const base = baseIdOfCore(m);
                                if (base === null) continue;
                                // Fold the cited text into its early row. On a
                                // later save, revise the already recorded part in
                                // place instead of allocating a second RID.
                                const previous = recordedParts.get(key);
                                const samePart = previous?.message.contentType === m.contentType ? previous : undefined;
                                // #8970: the deferred FIRST save has no rows to
                                // update (the flush just landed the req batch;
                                // every res row enters fresh, the early row
                                // pre-stamped with its speculative tag). Re-saves
                                // take the recordedParts (U) path exactly as before.
                                const existingRid: number | null = deferredFirst ? null : (samePart?.rid ?? (m.contentType === "text" && key === earlyKey ? earlyRid : null));
                                const existingTag = samePart ? samePart.tag : earlyTag;
                                let recorded: { rid: number; tag: string | null } | null = null;
                                if (existingRid !== null) {
                                    // Leave the early row eligible for finally's fold
                                    // if the storage write throws.
                                    if (existingRid === earlyRid) earlyBound = false;
                                    const updated = samePart?.message === entry.message || updateEgressOrphanRowBytes({
                                        store: egressStore,
                                        sessionId: session.id,
                                        rid: existingRid,
                                        message: { ...m, id: base, orphan: true },
                                        nowMs,
                                    });
                                    if (updated) {
                                        if (existingRid === earlyRid) earlyBound = true;
                                        recorded = { rid: existingRid, tag: existingTag };
                                        liveRids.add(existingRid);
                                    } else {
                                        loggerLog("warn", `[egress] capture row ${existingRid} vanished before save() for session ${session.id}`);
                                        continue;
                                    }
                                }
                                recorded ??= recordEgressGenerationOrphanEx({
                                    store: egressStore,
                                    sessionId: session.id,
                                    // #8970: the early row is pre-stamped with its
                                    // speculative wire tag -- the stamp pass's
                                    // canonical-skip (declared rid === op.rid &&
                                    // dir="res") then keeps it BYTE-IDENTICAL to
                                    // the tag already on the wire.
                                    message: deferredFirst && key === earlyKey && earlyTag !== null && m.contentType === "text"
                                        ? { ...m, id: base, orphan: true, text: `${earlyTag}\n${m.text ?? ""}` }
                                        : { ...m, id: base, orphan: true },
                                    nowMs,
                                    distinctGeneration: true,
                                    beforeRid,
                                });
                                // Remember the rid the reply body is recorded
                                // with. The first text part wins over later text
                                // parts (it backs save()'s return + fallback gate).
                                if (recorded !== null) {
                                    recordedParts.set(key, { ...recorded, message: entry.message });
                                    liveRids.add(recorded.rid);
                                    if (m.contentType === "text") {
                                        if (firstTextRid === null) { firstTextRid = recorded.rid; firstTextTag = recorded.tag; }
                                    } else if (captureRid === null) captureRid = recorded.rid;
                                }
                            }
                            // #9036 (review B-1): the anchor names the ledger's LAST
                            // res row by POSITION, not by booking order. orderedKeys
                            // puts the early (cited) row first, and pre-parts re-insert
                            // BEFORE it (beforeRid=earlyRid mints them a HIGHER rid at
                            // a LOWER pos) — so for a [reasoning, text] reply the loop
                            // books text first and reasoning last, while the ledger's
                            // pos order ends on the early text row. Naming the last
                            // BOOKED row would 500 the next turn's probe forever (stale
                            // anchor). Rescan the recorded parts in wire (insertion =
                            // streaming = ledger-pos) order and take the last hit: that
                            // is the ledger's final res row, whatever the booking order
                            // was. The U-path re-books the same rids, so a re-save
                            // converges to the same value. The liveRids guard skips
                            // a row that vanished between saves (a stale recordedParts
                            // entry -- see above), so the anchor never names a dead rid.
                            for (const wireKey of allKeys) {
                                const rec = recordedParts.get(wireKey);
                                if (rec !== undefined && liveRids.has(rec.rid)) lastBookedRid = rec.rid;
                            }
                            // #9076: persist the last anchor this reply issued, so the
                            // incremental-resend anchor check compares the client anchor
                            // against "the last anchor the server actually issued" instead
                            // of "the ledger's last res row" — an interrupted turn's
                            // early-minted res row (mintEarly) advances the latter WITHOUT
                            // reaching save() (no anchor), deadlocking the next probe with
                            // a permanent stale-anchor 500. Written ONLY here (save()), so
                            // interrupted turns never advance it.
                            //
                            // #9076 review: the anchor is emitted from lastBookedRid
                            // (anchorTag). If THIS write fails while the client holds an
                            // OLDER anchor, emitting the new anchor would leave the client
                            // ahead of ext — recreating the exact stale-anchor wedge this
                            // PR fixes. So a write failure suppresses THIS turn's anchor
                            // (lastBookedRid=null → anchorTag()=null): the client keeps the
                            // previous anchor, which still matches ext. Degraded fork point
                            // (the client re-sends more), never a wedge. Loud log, never a
                            // silent best-effort on consistency-critical state (rule 0).
                            if (lastBookedRid !== null) {
                                try {
                                    getStore().setSessionExt(session.id, EGRESS_LAST_ANCHOR_KEY, lastBookedRid);
                                } catch (extErr) {
                                    lastBookedRid = null;
                                    loggerLog("error", `[egress] anchor persistence FAILED (session=${session.id}): ${extErr instanceof Error ? extErr.message : String(extErr)} — anchor suppressed this turn, client keeps its previous anchor (no stale-anchor wedge)`);
                                }
                            }
                        }
                    }
                }
                dirty = false;
            } catch (err) {
                // #9130 ruling: the full-table-load assertion is a hard fault — propagate, never degrade.
                if (err instanceof EgressFullTableLoadError) throw err;
                // egress recording is best-effort in non-eg mode (shadow lane,
                // zero impact): a store or write failure must never break the
                // reply path. In eg mode that is REVERSED — a recording failure is
                // a hard fault (owner ruling "failure is failure", #9061 batch-3),
                // see the eg-mode block below.
                // #8856 (review P1): EXCEPT the owner's citation-tag assertion —
                // a contract violation is a loud fault, never a silent skip
                // (same rule as recordEgressReply / recordEgressTurnSafely).
                // Log BEFORE rethrowing: every downstream hop (the plugin pipe's
                // rethrow, relay's header-less catch, the server funnel) only
                // rethrows, and once the reply stream has been flushed the funnel
                // just ends the response — so without a line here the fault would
                // be silent end to end: the client gets a clean stream while the
                // reply row never lands, with nothing on the server to diagnose it
                // (review A P1-1: observability must not regress on a loud fault).
                if (err instanceof EgressInvariantFaultError) {
                    loggerLog("error", `[egress] reply capture FAILED the citation-tag assertion (session=${session.id}): ${err.message}`);
                    throw err;
                }
                // 2026-12-22 (rule 0 — 兜底移除, owner ruling "eg mode: failure is
                // failure", #9061 batch-3): in eg mode a reply-recording failure is
                // a hard fault — mark + rethrow so the top-level funnel answers 5xx
                // (JSON path) or the streaming pipe surfaces it (streaming path),
                // instead of degrading to a warn and letting the turn "succeed" with
                // a missing reply row. Marked so downstream landing sites attribute
                // it to egress recording, never to an upstream/transport error.
                // Non-eg keeps the best-effort warn below (shadow lane, out of scope).
                //
                // EXCEPTION — EgressConcurrentWriteError is NOT a recording failure:
                // it is the #8970 deferred-booking CAS guard refusing a stale turn
                // (a concurrent writer won the flush). The loser books nothing by
                // design and its dangling wire tag self-heals via the client's echo
                // re-record (egress-deferred-booking-8970.test.ts:204). Throwing it
                // would fail an already-answered turn and break that contract, so it
                // falls through to the suppress-and-warn path in BOTH modes.
                if (egressPlaneGateOn() && !(err instanceof EgressConcurrentWriteError)) {
                    markEgressRecordingFault(err);
                    loggerLog("error", `[egress] reply capture FAILED (session=${session.id}) — surfacing, NOT degrading: ${err instanceof Error ? err.message : String(err)}`);
                    throw err;
                }
                // #8920 (review MEDIUM-1): non-invariant failures (transient DB
                // faults like SQLite BUSY / disk-full) used to be swallowed with
                // NO log — that silence is what made the dangling-wire-tag bug
                // invisible. Log at warn so the degradation is observable; the
                // reply path still never breaks (best-effort shadow lane).
                loggerLog("warn", `[egress] reply capture degraded (session=${session.id}): ${err instanceof Error ? err.message : String(err)}`);
            }
            // #8920 (early mint) safety net: if the early row was minted but the
            // loop did not adopt it — INCLUDING when the loop THREW mid-iteration
            // (a transient DB fault on the fold) — the reply's identity is still
            // the early rid. Keep captureRid non-null so the response-time
            // fallback (captureRid === null → recordEgressReply) does not fire and
            // retire the early row the wire tag points at. Moved OUT of the try so
            // it survives a mid-loop throw (review MEDIUM-1): a partial-but-
            // consistent row under a live tag beats a deleted row + dangling tag.
            if (earlyRid !== null) { firstTextRid = earlyRid; firstTextTag = earlyTag; }
            if (firstTextRid === null) {
                const existingText = [...recordedParts.values()].find((part) => part.message.contentType === "text");
                if (existingText) { firstTextRid = existingText.rid; firstTextTag = existingText.tag; }
            }
            // The first text part's rid backs save()'s return and the fallback
            // gate below (first text wins over any later text part).
            if (firstTextRid !== null) captureRid = firstTextRid;
            // #8920: surface the first text part's tag for the res wire. Only
            // overwrite when a tag was actually minted — a later idempotent
            // save() (row already recorded) returns no tag and must not clobber
            // the one an earlier save() captured.
            if (firstTextTag !== null) capturedCitationTag = firstTextTag;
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
            // appended a second time as an identical row. (PRE-#9271 this note
            // claimed the duplicate "slips past recordEgressReply's idempotency
            // guard (it compares bytes.id, and `base_1` !== `base`)" — the guard
            // now compares CONTENT via egressEchoContentEq (#9271), so an
            // identical re-render WOULD be caught there; the gate stays because
            // the capture pass already owns the row.) Gate on captureRid === null.
            // #8970: a deferred turn whose flush failed (or whose pending was
            // lost) must NOT fall through to recordEgressReply -- a res row
            // never books without its req batch.
            if (Array.isArray(snapshot) && captureRid === null && recordedParts.size === 0 && !deferredSuppressed) {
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
                } catch (err) {
                    // #9130 ruling: the full-table-load assertion is a hard fault — propagate, never degrade.
                    if (err instanceof EgressFullTableLoadError) throw err;
                    // #8856 (review P1-1/P2-2): the owner's citation-tag assertion
                    // is a hard fault in ALL modes — same rethrow rule as the
                    // capture path above.
                    if (err instanceof EgressInvariantFaultError) throw err;
                    // 2026-12-22 (rule 0 — 兜底移除, owner ruling: eg mode failure=failure):
                    // in eg mode a reply-recording failure is loud (no best-effort
                    // swallow). Non-eg keeps the legacy best-effort path — logged,
                    // not silent (#9072-L8).
                    // Marked so the landing sites (relay/plugin) attribute it to
                    // egress recording, never to an upstream error (#9061 batch-3).
                    // Log BEFORE rethrowing: once the reply stream is flushed the
                    // funnel just ends the response, so without this line the fault
                    // would be silent end to end (same rule as the capture path).
                    if (egressPlaneGateOn()) {
                        markEgressRecordingFault(err);
                        loggerLog("error", `[egress] reply record fallback FAILED (session=${session.id}) — surfacing, NOT degrading: ${err instanceof Error ? err.message : String(err)}`);
                        throw err;
                    }
                    // #9072-L8: best-effort, but NOT silent — this return-time
                    // fallback only runs when the capture pass recorded nothing,
                    // so a failure here loses this reply from the ledger on the
                    // next restart. Log it like the capture path's degraded warn
                    // and egress-lane-io.ts:617 do.
                    loggerLog("warn", `[egress] return-time reply recording skipped (session=${session.id}): ${err instanceof Error ? err.message : String(err)}`);
                }
            }
            session.metadata.handoffResponse = { request, messages: [...messages.values()].map((entry) => entry.message) };
            markDirty(session);
            // The rid the reply was just recorded with (null when the egress plane
            // is off or nothing was captured). Returned for callers/tests.
            // #8920: the wire DOES carry the acp tag — the streaming path splices
            // the early-mint tag onto the first text frame, and captureHandoffJson
            // prepends it on the JSON path — but it is derived from the recorded
            // bytes via the record path, not a serve-time stamp (#8759 removed
            // those; the issued rid remains the row's flow-table identity).
            return captureRid;
        },
    };
}

// #8759: the server-issued rid is minted into the flow-table bytes at record
// time (stampEgressRids + the record-side stampers) and served from there via
// rebuildOutboundFromLog — there is no serve-time wire stamp any more. The tag
// format lives in the kernel (render-refs.ts `acpTag`); this file no longer
// renders it.

export function captureHandoffJson(reply: HandoffReply | undefined, protocol: string | undefined, json: Record<string, unknown>, responseTextKeys?: ReadonlyMap<unknown, string>): void {
    if (!reply) return;
    try {
        if (json.error || (protocol === "responses" && json.status && json.status !== "completed")) { reply.discard(); return; }
        const normalizedTextKeys = responseTextKeys && new Map(responseTextKeys);
        let messages: CoreMessage[];
        if (protocol === "openai") {
            const message = (json.choices as Array<{ message?: unknown }> | undefined)?.[0]?.message;
            messages = openaiToCore({ messages: [message] } as Parameters<typeof openaiToCore>[0]).msgs;
        } else if (protocol === "anthropic") {
            messages = anthropicToCore({ messages: [json] } as Parameters<typeof anthropicToCore>[0]).msgs;
        } else if (protocol === "responses") {
            const items = Array.isArray(json.output) ? json.output.map((item: Record<string, unknown> | null) => {
                if (item?.type !== "message" || item.role !== "assistant" || !Array.isArray(item.content)) return item;
                if (!item.content.some((part) => part?.type === "text")) return item;
                const normalized = { ...item, content: item.content.map((part) => part?.type === "text" ? { ...part, type: "output_text" } : part) };
                const key = normalizedTextKeys?.get(item);
                if (key !== undefined) normalizedTextKeys?.set(normalized, key);
                return normalized;
            }) : json.output;
            messages = responsesToCore({ input: items } as Parameters<typeof responsesToCore>[0]).msgs;
        } else if (protocol === "google") {
            const firstContent = (chunk: Record<string, unknown>) => (chunk?.candidates as Array<{ content?: unknown }> | undefined)?.[0]?.content;
            let content = firstContent(json);
            if (Array.isArray(json)) {
                const parts: Record<string, unknown>[] = [];
                for (const chunk of json as Record<string, unknown>[]) {
                    const value = firstContent(chunk) as { parts?: unknown } | undefined;
                    if (!Array.isArray(value?.parts)) continue;
                    for (const part of value.parts as Record<string, unknown>[]) {
                        if (!part || typeof part !== "object") continue;
                        const previous = parts.at(-1);
                        const plain = (p: Record<string, unknown> | undefined) => p && Object.keys(p).length === 1 && typeof p.text === "string";
                        if (plain(part) && plain(previous) && previous) previous.text = String(previous.text) + part.text;
                        else parts.push({ ...part });
                    }
                }
                content = { role: "model", parts };
            }
            messages = googleToCore({ contents: [content] } as Parameters<typeof googleToCore>[0]).msgs;
        } else return;
        const assistant = messages.filter((m) => m.role === "assistant");
        const keys = normalizedTextKeys && new Map(assistant.flatMap((m) => {
            const key = m.contentType === "text" ? normalizedTextKeys.get((m as BiliMessage).rawResponsesItem) : undefined;
            return key === undefined ? [] : [[m, key] as const];
        }));
        reply.replace(assistant, keys);
    } catch (err) {
        loggerLog("debug", `[handoff] JSON reply capture skipped (codec failed for protocol ${protocol ?? "unknown"}): ${err instanceof Error ? err.message : String(err)}`);
        reply.discard();
    }
}
