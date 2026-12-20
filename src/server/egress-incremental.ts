// #8966: incremental resend on the proxy channel — a server-remembered byte
// boundary lets a full-history resend skip the 100 MB-class JSON.parse. The
// proxy client protocol is UNCHANGED: it keeps resending its whole accumulated
// history every turn. The server remembers, per conversation identity, the
// byte offset of the last conversation element it served (the boundary), plus
// a 64 KiB window hash over the prefix bytes that precede it. A resend whose
// prefix is byte-identical is verified with that one window hash; only the NEW
// tail elements are scanned and parsed. The untouched prefix is never decoded
// into an object graph at all — the exact cost #8966 reports.
//
// Verification ladder (every rung fails soft to the legacy full parse):
//  1. boundary window hash — the 64 KiB of bytes immediately before the
//     recorded boundary must be byte-identical (any prefix edit that changes
//     byte lengths shifts the window or fails it);
//  2. separator check — the byte at the boundary must be ',' (a ']' means the
//     client resent the same element count: no-progress, the watermark stays);
//  3. tail scan — a string-aware depth walk from the separator to the array's
//     closing ']', then JSON.parse of ONLY the tail fragment;
//  4. element sanity — the tail must be 1..2048 non-array objects, none with
//     role system/developer (the system block lives in the prefix, carried by
//     the seed);
//  5. scalar span hashes — every other top-level field keeps its recorded
//     span (shifted uniformly when it follows the array) and must hash to the
//     recorded bytes; a changed or reordered scalar misses to legacy;
//  6. tail-region key set — a NEW top-level field after the messages array is
//     invisible to every span recorded at set time; it is refused (miss), and
//     the legacy path forwards unknown fields verbatim.
//
// A same-length in-place edit deeper in the prefix than the 64 KiB window is
// NOT detected — the same trust boundary #5403 declares (owner-approved): the
// client is trusted to resend the bytes it was served, and the seed/record
// seam re-normalizes against the authoritative ledger every turn regardless.
// The same boundary class covers scalar KEY renames before the messages array
// (the span hashes cover value bytes only; fields AFTER the array additionally
// get a key-set check, fields before it do not — review M3). Closing that
// would mean hashing key bytes too; left open as declared-boundary class.
//
// Staleness safety: the seed and the watermark advance ONLY on a credited turn
// (this turn's rows landed in the op-log AND the authority seam swapped). The
// authority seam (resolveEgressAuthority) re-pairs the assembled view against
// the authoritative base EVERY turn, so a stale seed can never reach the
// kernel unpaired — pairing is the normalizer, the seed only supplies the
// client's own prefix bytes (which the window hash proves unchanged). This is
// why no view-state guard is needed here (folds, concurrent writes and reply
// rows all normalize through the same seam; see the PR description).
import { createHash } from "node:crypto";

import type { CoreMessage } from "acp-kernel";
import type { RawStripCounts } from "../marker/engine.js";
import type { Session } from "../session.js";
import { scanMessagesSpans } from "./fastpath-scan.js";

/** Minimum body size for the incremental arm (same floor as the #5403 pf
 *  gate — below it the full parse is cheap anyway). */
export const INCR_MIN_BODY_BYTES = 1048576;

const INCR_BOUNDARY_WINDOW = 65536;
const INCR_WINDOW_MAX = 2048;
const INCR_WM_CAP = 4096;

const WS_SPACE = 32;
const WS_NL = 10;
const WS_CR = 13;
const WS_TAB = 9;
const CH_QUOTE = 34;
const CH_BACKSLASH = 92;
const CH_COMMA = 44;
const CH_COLON = 58;
const CH_CLOSE_BRACKET = 93;
const CH_OPEN_BRACE = 123;
const CH_CLOSE_BRACE = 125;
const CH_OPEN_BRACKET = 91;

function sha256Hex(s: string): string {
    return createHash("sha256").update(s, "utf8").digest("hex");
}

function isWs(c: number): boolean {
    return c === WS_SPACE || c === WS_NL || c === WS_CR || c === WS_TAB;
}

/** A recorded top-level field span (offsets are UTF-16 code units, valid for
 *  String.slice on the same body text) + the hash of its exact recorded bytes. */
export interface IncrScalarSpan {
    readonly start: number;
    readonly end: number;
    readonly hash: string;
}

/** The server-remembered boundary for one conversation identity. */
export interface IncrWatermark {
    /** Element count at the set turn (the watermark's logical position). */
    readonly t: number;
    /** Byte offset just past the last recorded element (the boundary). */
    readonly e: number;
    /** sha256 of bodyText[max(0, e - 64KiB) .. e) — the prefix proof. */
    readonly fp: string;
    /** Top-level fields other than "messages", in wire order. */
    readonly scalarSpans: ReadonlyMap<string, IncrScalarSpan>;
    /** "messages" array span at set time. */
    readonly msgsStart: number;
    /** Index just past the array's closing ']'. */
    readonly msgsEnd: number;
    /** Index of the array's closing ']' (= msgsEnd - 1). */
    readonly arrClose: number;
    readonly model: string;
    /** Top-level key order at set time (messages included, in place). */
    readonly wireOrder: readonly string[];
    readonly setAt: number;
}

/** What a successful probe hands to handle.ts / prepareOpenai. */
export interface IncrProbeHit {
    readonly key: string;
    readonly wm: IncrWatermark;
    /** New element count: wm.t + tail length. */
    readonly tNew: number;
    /** The parsed tail elements (the ONLY decoded conversation bytes). */
    readonly tailMessages: readonly unknown[];
    /** The synthesized request body: verified scalar values + the messages
     *  null marker (same shape synthesizeTopLevel produces). */
    readonly synthBody: Record<string, unknown>;
    readonly wireOrder: readonly string[];
    /** Next turn's boundary: offset just past the last tail element. */
    readonly newE: number;
    readonly newClose: number;
    readonly newMsgsEnd: number;
    readonly scalarSpansNew: Map<string, IncrScalarSpan>;
    readonly fpNew: string;
}

/** The server-remembered prefix conversation (post-pairing view of the last
 *  credited turn) — the seed the next hit splices its tail onto. */
export interface IncrSeed {
    cores: CoreMessage[];
    systemText: string;
    stripCounts: RawStripCounts;
}

const wmRegistry = new Map<string, IncrWatermark>();
const incrSeeds = new WeakMap<Session, IncrSeed>();

function installIncrWatermark(key: string, wm: IncrWatermark): void {
    wmRegistry.delete(key);
    wmRegistry.set(key, wm);
    while (wmRegistry.size > INCR_WM_CAP) {
        const oldest = wmRegistry.keys().next().value;
        if (oldest === undefined) break;
        wmRegistry.delete(oldest);
    }
}

export function deleteIncrWatermark(key: string): void {
    if (key !== "") wmRegistry.delete(key);
}

export function incrSeedGet(session: Session): IncrSeed | undefined {
    return incrSeeds.get(session);
}

export function incrSeedSet(session: Session, seed: IncrSeed): void {
    incrSeeds.set(session, seed);
}

/** SET path: one credited full-parse turn measures the boundary and installs
 *  the watermark. The structural scan is the ONLY turn that pays it (a hit
 *  turn never scans). Returns false (and installs nothing) on any unscannable
 *  shape — the caller keeps the legacy path either way. */
export function tryInstallIncrWatermark(key: string, bodyText: string, model: string): boolean {
    if (key === "") return false;
    const scan = scanMessagesSpans(bodyText, "all");
    if (scan === null || scan.total === 0) return false;
    const msgSpan = scan.fieldSpans.get("messages") as { start: number; end: number } | undefined;
    if (msgSpan === undefined) return false;
    const last = scan.messageSpans[scan.total - 1];
    if (last === undefined || last.end > msgSpan.end) return false;
    const scalarSpans = new Map<string, IncrScalarSpan>();
    for (const [name, span] of scan.fieldSpans) {
        if (name === "messages") continue;
        scalarSpans.set(name, { start: span.start, end: span.end, hash: sha256Hex(bodyText.slice(span.start, span.end)) });
    }
    installIncrWatermark(key, {
        t: scan.total,
        e: last.end,
        fp: sha256Hex(bodyText.slice(Math.max(0, last.end - INCR_BOUNDARY_WINDOW), last.end)),
        scalarSpans,
        msgsStart: msgSpan.start,
        msgsEnd: msgSpan.end,
        arrClose: msgSpan.end - 1,
        model,
        wireOrder: [...scan.fieldSpans.keys()],
        setAt: Date.now(),
    });
    return true;
}

/** Advance the watermark after a credited HIT turn: the boundary moves to the
 *  end of this turn's tail, the window hash re-measures around it. */
export function advanceIncrWatermark(key: string, probe: IncrProbeHit): void {
    installIncrWatermark(key, {
        t: probe.tNew,
        e: probe.newE,
        fp: probe.fpNew,
        scalarSpans: probe.scalarSpansNew,
        msgsStart: probe.wm.msgsStart,
        msgsEnd: probe.newMsgsEnd,
        arrClose: probe.newClose,
        model: probe.wm.model,
        wireOrder: probe.wm.wireOrder,
        setAt: Date.now(),
    });
}

/** Scan the top-level field keys AFTER the messages array close (the tail
 *  region between ']' and the object's '}'). String-aware; null on malformed. */
function scanTailRegionKeys(bodyText: string, from: number): { keys: string[]; end: number } | null {
    const keys: string[] = [];
    let i = from;
    const n = bodyText.length;
    while (i < n) {
        while (i < n && isWs(bodyText.charCodeAt(i))) i++;
        if (i >= n) return null;
        const c = bodyText.charCodeAt(i);
        if (c === CH_CLOSE_BRACE) return { keys, end: i };
        // Separator comma (e.g. right after the messages array's ']' when the
        // array is not the last top-level field) carries no key.
        if (c === CH_COMMA) { i++; continue; }
        if (c !== CH_QUOTE) return null;
        // key string
        let j = i + 1;
        let key = "";
        let esc = false;
        while (j < n) {
            const d = bodyText.charCodeAt(j);
            if (esc) { key += bodyText[j]; esc = false; j++; }
            else if (d === CH_BACKSLASH) { esc = true; j++; }
            else if (d === CH_QUOTE) break;
            else { key += bodyText[j]; j++; }
        }
        if (j >= n) return null;
        i = j + 1;
        while (i < n && isWs(bodyText.charCodeAt(i))) i++;
        if (i >= n || bodyText.charCodeAt(i) !== CH_COLON) return null;
        i++;
        while (i < n && isWs(bodyText.charCodeAt(i))) i++;
        if (i >= n) return null;
        // value
        const v = bodyText.charCodeAt(i);
        if (v === CH_QUOTE) {
            let p = i + 1;
            let e2 = false;
            while (p < n) {
                const d = bodyText.charCodeAt(p);
                if (e2) e2 = false;
                else if (d === CH_BACKSLASH) e2 = true;
                else if (d === CH_QUOTE) break;
                p++;
            }
            if (p >= n) return null;
            i = p + 1;
        } else if (v === CH_OPEN_BRACE || v === CH_OPEN_BRACKET) {
            let depth = 0;
            let inStr = false;
            let e2 = false;
            let closed = false;
            for (; i < n; i++) {
                const d = bodyText.charCodeAt(i);
                if (e2) { e2 = false; continue; }
                if (inStr) {
                    if (d === CH_BACKSLASH) e2 = true;
                    else if (d === CH_QUOTE) inStr = false;
                    continue;
                }
                if (d === CH_QUOTE) { inStr = true; continue; }
                if (d === CH_OPEN_BRACE || d === CH_OPEN_BRACKET) depth++;
                else if (d === CH_CLOSE_BRACE || d === CH_CLOSE_BRACKET) {
                    depth--;
                    if (depth === 0) { i++; closed = true; break; }
                }
            }
            if (!closed) return null;
        } else {
            // scalar value (number / true / false / null): read to , or }
            for (; i < n; i++) {
                const d = bodyText.charCodeAt(i);
                if (d === CH_COMMA || d === CH_CLOSE_BRACE) break;
            }
            if (i >= n) return null;
        }
        keys.push(key);
        while (i < n && isWs(bodyText.charCodeAt(i))) i++;
        if (i < n && bodyText.charCodeAt(i) === CH_COMMA) { i++; continue; }
        // no comma here: the loop top accepts '}' (end) or fails on anything else
    }
    return null;
}

/** PROBE: verify the remembered boundary against the current body and decode
 *  ONLY the new tail. Any verification failure deletes the watermark (churn
 *  self-heals through the legacy full parse, which re-measures) and returns
 *  undefined — except the no-progress case (the client resent the same element
 *  count), where the watermark stays valid untouched. */
export function probeIncrResend(key: string, bodyText: string): IncrProbeHit | undefined {
    if (key === "") return undefined;
    const wm = wmRegistry.get(key);
    if (wm === undefined) return undefined;
    if (bodyText.length <= wm.e) { wmRegistry.delete(key); return undefined; }
    if (sha256Hex(bodyText.slice(Math.max(0, wm.e - INCR_BOUNDARY_WINDOW), wm.e)) !== wm.fp) {
        wmRegistry.delete(key);
        return undefined;
    }
    let i = wm.e;
    while (i < bodyText.length && isWs(bodyText.charCodeAt(i))) i++;
    if (i >= bodyText.length) { wmRegistry.delete(key); return undefined; }
    const sep = bodyText.charCodeAt(i);
    if (sep === CH_CLOSE_BRACKET) return undefined; // no-progress: watermark stays
    if (sep !== CH_COMMA) { wmRegistry.delete(key); return undefined; }
    // Tail scan: string-aware depth walk. Depth 1 = inside the messages array;
    // the first depth-0 ']' is the array close.
    let depth = 1;
    let inStr = false;
    let esc = false;
    let closePos = -1;
    for (let j = i + 1; j < bodyText.length; j++) {
        for (;;) {
            const c = bodyText.charCodeAt(j);
            if (esc) { esc = false; break; }
            if (inStr) {
                if (c === CH_BACKSLASH) esc = true;
                else if (c === CH_QUOTE) inStr = false;
                break;
            }
            if (c === CH_QUOTE) { inStr = true; break; }
            if (c === CH_OPEN_BRACE || c === CH_OPEN_BRACKET) { depth++; break; }
            if (c === CH_CLOSE_BRACE || c === CH_CLOSE_BRACKET) {
                depth--;
                if (depth < 0) { closePos = -2; break; }
                if (depth === 0) {
                    if (c === CH_CLOSE_BRACKET) closePos = j;
                    else closePos = -2;
                    break;
                }
                break;
            }
            break;
        }
        if (closePos !== -1) break;
    }
    if (closePos < 0) { wmRegistry.delete(key); return undefined; }
    const tailText = bodyText.slice(i + 1, closePos);
    let elements: unknown;
    try {
        elements = JSON.parse("[" + tailText + "]");
    } catch {
        wmRegistry.delete(key);
        return undefined;
    }
    if (!Array.isArray(elements) || elements.length === 0 || elements.length > INCR_WINDOW_MAX) {
        wmRegistry.delete(key);
        return undefined;
    }
    for (const el of elements) {
        if (typeof el !== "object" || el === null || Array.isArray(el)) { wmRegistry.delete(key); return undefined; }
        const role = (el as { role?: unknown }).role;
        if (role === "system" || role === "developer") { wmRegistry.delete(key); return undefined; }
    }
    // Scalar span re-derivation + hash verification. Fields ending at/before
    // the messages array start keep their recorded offsets; fields after shift
    // uniformly by the tail's growth.
    const shift = closePos - wm.arrClose;
    const scalarSpansNew = new Map<string, IncrScalarSpan>();
    const scalarValues = new Map<string, unknown>();
    for (const [name, sp] of wm.scalarSpans) {
        const before = sp.end <= wm.msgsStart;
        const start = before ? sp.start : sp.start + shift;
        const end = before ? sp.end : sp.end + shift;
        if (start < 0 || end > bodyText.length || end <= start) { wmRegistry.delete(key); return undefined; }
        const rawText = bodyText.slice(start, end);
        if (sha256Hex(rawText) !== sp.hash) { wmRegistry.delete(key); return undefined; }
        let value: unknown;
        try {
            value = JSON.parse(rawText);
        } catch {
            wmRegistry.delete(key);
            return undefined;
        }
        scalarSpansNew.set(name, { start, end, hash: sp.hash });
        scalarValues.set(name, value);
    }
    // Tail-region key-set check: refuse NEW top-level fields after the array.
    const tailScan = scanTailRegionKeys(bodyText, closePos + 1);
    if (tailScan === null) { wmRegistry.delete(key); return undefined; }
    const tailKeys = tailScan.keys;
    const expected = new Set<string>();
    for (const [name, sp] of wm.scalarSpans) if (sp.end > wm.msgsStart) expected.add(name);
    if (tailKeys.length !== expected.size) { wmRegistry.delete(key); return undefined; }
    for (const k of tailKeys) if (!expected.has(k)) { wmRegistry.delete(key); return undefined; }
    // Bytes after the top-level '}': the legacy JSON.parse rejects any
    // non-whitespace there, so the hit path must not be more lenient (M2).
    let tEnd = bodyText.length - 1;
    while (tEnd > tailScan.end && isWs(bodyText.charCodeAt(tEnd))) tEnd--;
    if (tEnd !== tailScan.end) { wmRegistry.delete(key); return undefined; }
    // Next boundary = end of the last tail element (last non-whitespace before
    // the closing bracket). The next turn's window re-verifies it.
    let k = closePos - 1;
    while (k > i && isWs(bodyText.charCodeAt(k))) k--;
    const newE = k + 1;
    const fpNew = sha256Hex(bodyText.slice(Math.max(0, newE - INCR_BOUNDARY_WINDOW), newE));
    const synthBody: Record<string, unknown> = {};
    for (const [name, value] of scalarValues) synthBody[name] = value;
    synthBody["messages"] = null;
    return {
        key,
        wm,
        tNew: wm.t + elements.length,
        tailMessages: elements,
        synthBody,
        wireOrder: wm.wireOrder,
        newE,
        newClose: closePos,
        newMsgsEnd: closePos + 1,
        scalarSpansNew,
        fpNew,
    };
}
