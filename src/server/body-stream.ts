// #8966 direction 1/4 — streaming body pipeline.
//
// The anonymous/idle PROXY channel re-sends the FULL conversation every turn.
// On a 100MB-class body the legacy path holds the entire raw + decompressed
// body in the heap AND builds a full UTF-16 string (2x bytes) before the probe
// can look at it. This pipeline instead:
//   1. streams the request through the decompressor and accumulates the
//      DECOMPRESSED bytes in an OFF-HEAP Buffer (node Buffer = external memory,
//      never the V8 heap, never a temp file — the resident-bytes trade the
//      operator accepted over SSD wear for zstd-class bodies),
//   2. runs byte-level mirrors of the legacy scanners (span scan, res-tag scan,
//      image probe, artifact-seed) IN THE SAME PASS over the decompressed stream —
//      each an exact mirror proved by fuzz tests in tests/body-stream.test.ts,
//   3. at EOF runs the rid-anchored probe (probeFromScan) over the scanned view:
//      ARMED => the lane prepare parses only the delta tail from the Buffer (the
//      prefix is never built into a heap object graph); NOT ARMED => the caller
//      parses the retained Buffer (legacy path).
//
// Byte-vs-UTF-16 offset equivalence: every span boundary and scanner decision
// character is ASCII; UTF-8 lead/continuation bytes (>=0x80) never collide with
// ASCII structural bytes, so a byte-level state machine makes the same
// accept/reject decisions and the same span boundaries (char-aligned) as the
// string-level original. Byte scanner spans are BYTE offsets; the IncrBodySource
// they feed slices the same byte ranges of the decompressed stream.

import { createHash } from "node:crypto";
import { createGunzip, createBrotliDecompress } from "node:zlib";
import { promises, Transform, Writable } from "node:stream";
import type { IncomingMessage, OutgoingHttpHeaders } from "node:http";
import { refToIndex } from "acp-kernel";
import {
    ANCHOR_ATTR_RE,
    ANCHOR_CLOSE,
    ANCHOR_CLOSE_LEN,
    ANCHOR_OPEN,
    ANCHOR_OPEN_LEN,
    type AnchorTag,
} from "./egress-anchor.js";
import {
    probeFromScan,
    DiscardedBodyError,
    RES_DIR_ATTR_RE,
    INCR_MIN_BODY_BYTES,
    incrArrayKey,
    type IncrBodySource,
    type IncrGate,
    type IncrProbeHit,
    type IncrProbeResult,
    type ProbeScanView,
    type ResTag,
} from "./egress-incremental.js";
import type { WireProtocol } from "../util.js";
import { BILI_PLUGIN_BYPASS_HEADER, BILI_PASSTHROUGH_HEADER } from "../util.js";
import { clientConversationHeader } from "../session-id.js";
import { isAuxiliarySidecarByHeaders } from "./side-request.js";
import { BodyTooLargeError, isCountTokensRequest, headerValue } from "../server.js";
import { BILI_HOP_HEADER } from "./context-window.js";
import { isV1InternalPath } from "../v1internal.js";
import { DecompressedTooLargeError, decodeRequestBody } from "../content-encoding.js";
import {
    limitsReceiveBytes as knobLimitsReceiveBytes,
    limitsDecodedBytes as knobLimitsDecodedBytes,
    egressPlaneGateOn,
    pluginBypassOverride,
    limitsIngestBytes as knobLimitsIngestBytes,
} from "../knobs.js";

// ---------------------------------------------------------------------------
// StreamSpanScanner — incremental byte-level mirror of fastpath-scan.ts
// scanMessagesSpans. Feed every decompressed chunk in order; call finish() at
// EOF; result() returns {total, messageSpans, fieldSpans} for a VALID top-level
// JSON object carrying at least one `arrayKey` array, or null when the legacy
// scanMessagesSpans would also return null.
//
// Depth semantics mirror the original exactly: the top-level object and the
// top-level arrayKey array are NOT depth-counted; every other container value
// is walkValue-counted (DEPTH_CAP applies). Duplicate top-level keys are
// last-wins; the arrayKey's element spans reset on each new occurrence.
// ---------------------------------------------------------------------------

interface SpanScanResult {
    readonly total: number;
    readonly messageSpans: Array<{ start: number; end: number }>;
    readonly fieldSpans: Map<string, { start: number; end: number }>;
}

const DEPTH_CAP = 1024;
const NUMBER_RE = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?$/;

function isTokenByte(b: number): boolean {
    return b === 43 || b === 45 || b === 46 || (b >= 48 && b <= 57) ||
        b === 101 || b === 69 || b === 102 || b === 116 || b === 114 || b === 117 ||
        b === 97 || b === 108 || b === 115 || b === 110;
}
function isWsByte(b: number): boolean {
    return b === 32 || b === 9 || b === 10 || b === 13;
}
function isSimpleEscape(b: number): boolean {
    return b === 34 || b === 92 || b === 47 || b === 98 || b === 102 || b === 110 || b === 114 || b === 116;
}
function isHexByte(b: number): boolean {
    return (b >= 48 && b <= 57) || (b >= 65 && b <= 70) || (b >= 97 && b <= 102);
}

const F_TOP = 0;    // top-level object (not depth-counted)
const F_OBJ = 1;    // nested object (walkValue-counted)
const F_ARR = 2;    // nested array (walkValue-counted)
const F_TOPARR = 3; // the top-level arrayKey array (not depth-counted)

const P_KEY = 0;    // obj/top: expect '"' key
const P_COLON = 1;  // obj/top: expect ':'
const P_VALUE = 2;  // obj/top: expect value start
const P_OSEP = 3;   // obj/top: expect ',' or '}'
const P_ELEM = 4;   // arr/toparr after a comma: expect element value (']' invalid)
const P_ASEP = 5;   // arr/toparr: expect ',' or ']'
const P_AEMPTY = 6; // arr/toparr fresh after '[': element value or ']' (empty array)
const P_OEMPTY = 7; // obj fresh after '{': '"' key or '}' (empty object); after ',' => P_KEY (no trailing comma)

interface Frame { kind: number; phase: number; start: number; }

export class StreamSpanScanner {
    private valid = true;
    private eof = false;
    private depth = 0;
    private topClosed = false;
    private messagesSeen = false;
    // Public readonly: the discard controller (#8991) reads element/field spans
    // mid-stream (slide targets + metadata pinning). Validity gating stays behind
    // result() — callers of the raw fields must tolerate a not-finished scan.
    readonly messageSpans: Array<{ start: number; end: number }> = [];
    readonly fieldSpans = new Map<string, { start: number; end: number }>();
    private readonly stack: Frame[] = [];

    private valueStart = -1;
    private curTopKey: string | undefined;

    private inString = false;
    private strAfterBackslash = false;
    private strHexMode = false;
    private strHex = 0;
    private strIsKey = false;
    private readonly keyBuf: number[] = [];

    private inToken = false;
    private readonly tokenBuf: number[] = [];

    private pos = 0;
    private readonly arrayKey: string;

    constructor(arrayKey: string) {
        this.arrayKey = arrayKey;
    }

    private fail(): void { this.valid = false; }

    feed(chunk: Buffer): void {
        if (!this.valid || this.eof) return;
        for (let i = 0; i < chunk.length; i++) {
            this.step(chunk[i], this.pos + i);
            if (!this.valid) return;
        }
        this.pos += chunk.length;
    }

    private topLevelWalked = false;

    finish(): void {
        if (this.eof) return;
        this.eof = true;
        if (!this.valid) return;
        if (!this.topClosed) { this.fail(); return; }
        if (this.inString || this.inToken) { this.fail(); return; }
        this.topLevelWalked = true; // structurally complete top-level object
        if (!this.messagesSeen) { this.fail(); return; }
    }

    result(): SpanScanResult | null {
        if (!this.valid) return null;
        return { total: this.messageSpans.length, messageSpans: this.messageSpans, fieldSpans: this.fieldSpans };
    }

    /**
     * fieldSpans when the top-level object was structurally walked to its close
     * (no structural error), REGARDLESS of whether the arrayKey array was
     * present. Mirrors scanRequestModel's reach: it extracts the top-level
     * "model" without requiring any particular array, so the streaming model
     * supplier must see "model" on bodies that never carry the conversation
     * array. Null when the top level was not structurally complete.
     */
    topLevelFields(): Map<string, { start: number; end: number }> | null {
        return this.topLevelWalked ? this.fieldSpans : null;
    }

    private step(b: number, p: number): void {
        if (this.inString) { this.stepString(b, p); return; }
        if (this.inToken) { this.stepToken(b, p); return; }

        const fr = this.stack.length > 0 ? this.stack[this.stack.length - 1] : undefined;
        if (fr === undefined) {
            if (this.topClosed) { if (!isWsByte(b)) this.fail(); return; } // only trailing whitespace after top-level close
            if (isWsByte(b)) return;
            if (b === 123) { this.stack.push({ kind: F_TOP, phase: P_KEY, start: -1 }); return; }
            this.fail();
            return;
        }

        switch (fr.phase) {
            case P_KEY: {
                if (isWsByte(b)) return;
                if (b === 34) { this.startString(p, true); return; }
                this.fail();
                return;
            }
            case P_OEMPTY: {
                if (isWsByte(b)) return;
                if (b === 34) { this.startString(p, true); return; }
                if (b === 125) { this.closeFrame(p); return; } // empty nested object {}
                this.fail();
                return;
            }
            case P_COLON: {
                if (isWsByte(b)) return;
                if (b === 58) { fr.phase = P_VALUE; return; }
                this.fail();
                return;
            }
            case P_VALUE: {
                if (isWsByte(b)) return;
                if (fr.kind === F_TOP && this.curTopKey === this.arrayKey) {
                    // every top-level occurrence of the array key must be an array
                    // (original throws otherwise); later occurrences reset element spans.
                    if (b !== 91) { this.fail(); return; }
                    if (this.messagesSeen) this.messageSpans.length = 0;
                    else this.messagesSeen = true;
                    this.valueStart = p;
                    this.stack.push({ kind: F_TOPARR, phase: P_AEMPTY, start: p });
                    return;
                }
                this.valueStart = p;
                this.startValue(b);
                return;
            }
            case P_AEMPTY: {
                if (isWsByte(b)) return;
                if (b === 93) { this.closeFrame(p); return; } // empty array []
                this.valueStart = p;
                this.startValue(b);
                return;
            }
            case P_ELEM: {
                if (isWsByte(b)) return;
                this.valueStart = p;
                this.startValue(b); // ']' here => trailing comma => startValue fails
                return;
            }
            case P_OSEP: {
                if (isWsByte(b)) return;
                if (b === 44) { fr.phase = P_KEY; return; }
                if (b === 125) { this.closeFrame(p); return; }
                this.fail();
                return;
            }
            case P_ASEP: {
                if (isWsByte(b)) return;
                if (b === 44) { fr.phase = P_ELEM; return; }
                if (b === 93) { this.closeFrame(p); return; }
                this.fail();
                return;
            }
            default:
                this.fail();
        }
    }

    private startValue(b: number): void {
        if (b === 34) { this.startString(this.valueStart, false); return; }
        if (b === 123) { this.pushContainer(F_OBJ); return; }
        if (b === 91) { this.pushContainer(F_ARR); return; }
        if (isTokenByte(b)) {
            this.inToken = true;
            this.tokenBuf.length = 0;
            this.tokenBuf.push(b);
            return;
        }
        // first byte of a value that is not a token char / quote / brace => empty
        // token => legacy NUMBER_RE.test("") fails => invalid.
        this.fail();
    }

    private pushContainer(kind: number): void {
        this.depth++;
        if (this.depth > DEPTH_CAP) { this.fail(); return; }
        this.stack.push({ kind, phase: kind === F_OBJ ? P_OEMPTY : P_AEMPTY, start: this.valueStart });
    }

    private startString(p: number, isKey: boolean): void {
        this.inString = true;
        this.strAfterBackslash = false;
        this.strHexMode = false;
        this.strHex = 0;
        this.strIsKey = isKey;
        this.keyBuf.length = 0;
        if (isKey) this.keyBuf.push(34); // opening quote byte
    }

    private stepString(b: number, p: number): void {
        if (this.strIsKey) this.keyBuf.push(b);
        if (this.strAfterBackslash) {
            this.strAfterBackslash = false;
            if (isSimpleEscape(b)) return;
            if (b === 117) { this.strHexMode = true; this.strHex = 0; return; }
            this.fail();
            return;
        }
        if (this.strHexMode) {
            if (isHexByte(b)) { this.strHex++; if (this.strHex === 4) this.strHexMode = false; return; }
            this.fail();
            return;
        }
        if (b === 34) {
            this.inString = false;
            if (this.strIsKey) this.endKey();
            else this.endValue(p + 1);
            return;
        }
        if (b < 32) { this.fail(); return; }
        if (b === 92) { this.strAfterBackslash = true; return; }
        // ordinary char (incl. >=128)
    }

    private endKey(): void {
        const fr = this.stack.length > 0 ? this.stack[this.stack.length - 1] : undefined;
        if (fr !== undefined && fr.kind === F_TOP) {
            let key: string;
            try {
                key = JSON.parse(Buffer.from(this.keyBuf).toString("utf8")) as string;
            } catch { this.fail(); return; }
            this.curTopKey = key;
            fr.phase = P_COLON;
        } else if (fr !== undefined && fr.kind === F_OBJ) {
            // nested object key — validated, content unused; advance to colon.
            fr.phase = P_COLON;
        }
        this.strIsKey = false;
    }

    private stepToken(b: number, p: number): void {
        if (isTokenByte(b)) { this.tokenBuf.push(b); return; }
        const tok = Buffer.from(this.tokenBuf).toString("latin1");
        this.inToken = false;
        if (tok !== "true" && tok !== "false" && tok !== "null" && !NUMBER_RE.test(tok)) {
            this.fail();
            return;
        }
        this.endValue(p);
        this.step(b, p); // reprocess the terminator in the after-value phase
    }

    private endValue(endPos: number): void {
        const parent = this.stack.length > 0 ? this.stack[this.stack.length - 1] : undefined;
        this.recordValueSpan(parent, this.valueStart, endPos);
        if (parent !== undefined) this.advanceAfterValue(parent);
    }

    private closeFrame(p: number): void {
        const fr = this.stack[this.stack.length - 1];
        const endPos = p + 1;
        const kind = fr.kind;
        this.stack.pop();
        if (kind === F_TOP) {
            this.topClosed = true;
            return;
        }
        const parent = this.stack.length > 0 ? this.stack[this.stack.length - 1] : undefined;
        if (kind === F_OBJ || kind === F_ARR) this.depth--;
        this.recordValueSpan(parent, fr.start, endPos);
        if (parent !== undefined) this.advanceAfterValue(parent);
    }

    private advanceAfterValue(parent: Frame): void {
        parent.phase = parent.kind === F_TOP || parent.kind === F_OBJ ? P_OSEP : P_ASEP;
    }

    private recordValueSpan(parent: Frame | undefined, start: number, end: number): void {
        if (parent === undefined) return;
        if (parent.kind === F_TOP) {
            if (this.curTopKey !== undefined) this.fieldSpans.set(this.curTopKey, { start, end });
        } else if (parent.kind === F_TOPARR) {
            this.messageSpans.push({ start, end });
        }
    }
}

// ---------------------------------------------------------------------------
// ByteKMP — Knuth-Morris-Pratt byte-pattern matcher. `step(b)` feeds one byte
// and returns true when that byte completes a match (overlapping occurrences
// included; the failure function handles re-entry). Used by every feed-time
// scanner below so each is a literal-exact mirror of its string-level original.
// ---------------------------------------------------------------------------

function kmpFailure(pat: readonly number[]): number[] {
    const pi = new Array<number>(pat.length).fill(0);
    for (let i = 1; i < pat.length; i++) {
        let j = pi[i - 1];
        while (j > 0 && pat[i] !== pat[j]) j = pi[j - 1];
        if (pat[i] === pat[j]) j++;
        pi[i] = j;
    }
    return pi;
}

const enc = (s: string): number[] => Array.from(Buffer.from(s, "utf8"));

class ByteKMP {
    private readonly pat: number[];
    private readonly pi: number[];
    private k = 0;
    constructor(pattern: string) {
        this.pat = enc(pattern);
        this.pi = kmpFailure(this.pat);
    }
    /** Feed one byte; true when this byte completes a match. */
    step(b: number): boolean {
        const P = this.pat;
        while (this.k > 0 && b !== P[this.k]) this.k = this.pi[this.k - 1];
        if (b === P[this.k]) this.k++;
        if (this.k === P.length) { this.k = this.pi[this.k - 1]; return true; }
        return false;
    }
}

// ---------------------------------------------------------------------------
// StreamTagScanner — feed-time mirror of egress-incremental.ts scanResTags.
//
// scanResTags records a tag when `<acp` (a) sits at idx>0, (b) is immediately
// preceded by an UNESCAPED `"` (the value-start quote — isUnescapedQuote counts
// the backslash run before it), (c) the attrs up to the first `>` match
// RES_DIR_ATTR_RE, and (d) a `</acp>` within 32 bytes supplies a valid rid.
//
// The feed pass reproduces (a)+(b) exactly: a KMP for `<acp` plus a running
// backslash-run / last-quote tracker (quoteUnescaped = backslashRun%2===0 at the
// quote). Conditions (c)+(d) need the bytes AFTER the candidate, which arrive in
// later chunks — so the feed only records value-start candidate offsets, and
// resolveTags() re-reads each candidate's window from the off-heap decompressed
// Buffer at EOF and runs the EXACT legacy attrs/ref logic on it. Real ACP tags
// are <200 bytes; the 8 KiB resolve window covers every non-adversarial tag. A
// window-limited candidate that cannot be fully resolved makes the resolver FAIL
// CLOSED (null => probe view nulled => legacy path) rather than silently skipping
// it (Reviewer B #1: a skipped res tag could let a stale/ambiguous anchor arm).
// ---------------------------------------------------------------------------

export class StreamTagScanner {
    private readonly kmp = new ByteKMP("<acp");
    private bsRun = 0;
    private quotePos = -1;
    private quoteUnescaped = false;
    readonly candidates: number[] = [];
    // #9036: every `<bili-anchor` occurrence — NO value-start condition (the
    // anchor rides at the END of a text value, after the reply's content, so
    // it never starts a JSON string). Resolution happens once at EOF on the
    // LAST candidate only (resolveLastAnchor): the probe's anchor choice is
    // the body's last anchor, and that is provably inside the discard
    // controller's retained window (minted at reply end, at/after the last
    // res tag's element — exactly what the slide keeps).
    private readonly anchorKmp = new ByteKMP(ANCHOR_OPEN);
    readonly anchorCandidates: number[] = [];

    feed(chunk: Buffer, baseAbs: number): void {
        for (let i = 0; i < chunk.length; i++) {
            const b = chunk[i];
            const pos = baseAbs + i;
            if (b === 92) {
                this.bsRun++;
            } else {
                if (b === 34) { this.quoteUnescaped = this.bsRun % 2 === 0; this.quotePos = pos; }
                this.bsRun = 0;
            }
            if (this.kmp.step(b)) {
                const idx = pos - 3; // offset of the '<' in '<acp'
                if (idx > 0 && this.quotePos === idx - 1 && this.quoteUnescaped) this.candidates.push(idx);
            }
            if (this.anchorKmp.step(b)) this.anchorCandidates.push(pos - (ANCHOR_OPEN_LEN - 1));
        }
    }
}

const TAG_RESOLVE_WINDOW = 8192;

/**
 * Resolve recorded value-start candidates against the off-heap decompressed
 * Buffer using the EXACT scanResTags attrs/ref logic. `readWindow(off, len)`
 * returns up to len bytes at absolute offset off.
 *
 * Exact for every tag whose `>` and `</acp>` fall inside the window. FAILS
 * CLOSED (Reviewer B #1): a candidate whose attrs/ref cannot be fully read
 * within a WINDOW-LIMITED window (the body continues past it) makes this return
 * null — we cannot prove the candidate is not a res tag, so the caller nulls the
 * probe view and the legacy path handles the body. That closes the fail-open gap
 * where a later res tag beyond the window was silently skipped, letting an
 * earlier (possibly stale or ambiguity-duplicate) tag arm where legacy rejects.
 * A candidate that is definitively not a res tag — fully-readable attrs without
 * dir="res", a ref longer than 32 bytes, an invalid rid, or a window that already
 * covered the whole remainder — is skipped exactly as legacy skips it.
 */
export function resolveResTags(
    candidates: readonly number[],
    decBytes: number,
    readWindow: (off: number, len: number) => Buffer,
): ResTag[] | null {
    const tags: ResTag[] = [];
    for (const idx of candidates) {
        const remaining = decBytes - idx;
        const len = Math.min(TAG_RESOLVE_WINDOW, remaining);
        if (len <= 0) continue; // candidate at/past EOF (the scanner never records these)
        const windowLimited = remaining > TAG_RESOLVE_WINDOW; // body continues past the window
        const win = readWindow(idx, len);
        if (win.length < len) return null; // short read => can't prove completeness => fail closed
        const close = win.indexOf(0x3e, 0); // '>'
        if (close < 0) {
            // No '>' in the window. If the window covered the whole remainder there
            // is genuinely no '>' after this candidate (legacy's unbounded scan skips
            // it too) => deterministically not a tag. If window-limited, the attrs may
            // extend past the window => can't prove non-res => fail closed.
            if (!windowLimited) continue;
            return null;
        }
        const attrs = win.subarray(0, close).toString("utf8");
        if (!RES_DIR_ATTR_RE.test(attrs)) continue; // fully readable, not a res tag (legacy sees the same)
        const refEnd = win.indexOf(TAG_CLOSE_BYTES, close);
        if (refEnd < 0) {
            // dir="res" but no '</acp>' in the window. Same window-limited logic: a
            // whole-remainder read means legacy skips it too; a window-limited read may
            // hide a ref just past the window edge (legacy would resolve it) => fail closed.
            if (!windowLimited) continue;
            return null;
        }
        if (refEnd - close - 1 > 32) continue; // ref readable but too long => legacy skips it too
        const rid = refToIndex(win.subarray(close + 1, refEnd).toString("utf8"));
        if (rid === null || rid < 1) continue; // invalid rid => legacy skips it too
        tags.push({ rid, pos: idx });
    }
    return tags;
}

/**
 * #9036: resolve the LAST anchor candidate — the probe's anchor choice. Same
 * fail-closed contract as resolveResTags (a candidate whose bytes cannot be
 * fully read within a window-limited window returns null => the caller nulls
 * the probe view => the legacy full parse handles the body), with one
 * deliberate difference: only the LAST candidate is ever inspected. The probe
 * compares the body's LAST anchor against its LAST res tag and forks at
 * whichever sits later; every earlier anchor is older and can never be chosen.
 * The last anchor is minted at reply end (save()), i.e. at/after the last res
 * tag's element — exactly the range the discard controller's slide keeps — so
 * it is always inside the retained window. A null read there means bytes the
 * invariant says are retained are gone; fail closed rather than guess.
 */
export function resolveLastAnchor(
    candidates: readonly number[],
    decBytes: number,
    readWindow: (off: number, len: number) => Buffer | null,
): AnchorTag[] | null {
    if (candidates.length === 0) return [];
    const idx = candidates[candidates.length - 1];
    const remaining = decBytes - idx;
    const len = Math.min(TAG_RESOLVE_WINDOW, remaining);
    if (len <= 0) return null; // candidate at/past EOF — fail closed (the scanner never records these)
    const windowLimited = remaining > TAG_RESOLVE_WINDOW;
    const win = readWindow(idx, len);
    if (win === null || win.length < len) return null; // discarded / short read => can't prove completeness
    const gt = win.indexOf(0x3e, 0); // '>'
    if (gt < 0) {
        // No '>' in the window. Whole-remainder read => definitively not the
        // rendered anchor form; window-limited => the attrs may extend past it.
        if (windowLimited) return null;
        return [];
    }
    if (gt - ANCHOR_OPEN_LEN > 64) return []; // rendered attrs are ~24 bytes — foreign fragment
    const m = ANCHOR_ATTR_RE.exec(win.subarray(ANCHOR_OPEN_LEN, gt).toString("utf8"));
    if (m === null) return []; // fully readable, not the rendered anchor form
    const closeAt = gt + 1;
    if (closeAt + ANCHOR_CLOSE_LEN > win.length) {
        if (windowLimited) return null;
        return []; // whole-remainder read: the close tag is genuinely absent
    }
    if (win.subarray(closeAt, closeAt + ANCHOR_CLOSE_LEN).toString("utf8") !== ANCHOR_CLOSE) return [];
    const rid = Number(m[1]);
    if (rid < 1 || !Number.isSafeInteger(rid)) return [];
    return [{ rid, pos: idx }];
}

// ---------------------------------------------------------------------------
// StreamArtifactSeed — feed-time mirror of chain-artifacts.ts artifactSeedHit:
//   body.includes("<acp ") || (body.includes('"acp_status"') && body.includes('"search_context"'))
// Three literal KMP latches; seed = acpSpace || (status && search).
// ---------------------------------------------------------------------------

export class StreamArtifactSeed {
    private readonly acpSpace = new ByteKMP("<acp ");
    private readonly acpStatus = new ByteKMP('"acp_status"');
    private readonly searchContext = new ByteKMP('"search_context"');
    private statusSeen = false;
    private searchSeen = false;
    private acpSpaceSeen = false;

    feed(chunk: Buffer): void {
        for (let i = 0; i < chunk.length; i++) {
            const b = chunk[i];
            if (this.acpSpace.step(b)) this.acpSpaceSeen = true;
            if (this.acpStatus.step(b)) this.statusSeen = true;
            if (this.searchContext.step(b)) this.searchSeen = true;
        }
    }

    get hit(): boolean {
        return this.acpSpaceSeen || (this.statusSeen && this.searchSeen);
    }
}


// ---------------------------------------------------------------------------
// StreamImageProbe — feed-time mirror of image-tokens.ts bodyHasImagesProbe.
//
// bodyHasImagesProbe(protocol, s) is a pure string predicate: a global
// backslash-u check plus protocol-specific literal/regex gates. Every decision
// character is ASCII, so a byte-level KMP for the literals plus a small
// persistent suffix verifier for the three regexes is an EXACT mirror (the
// fuzz test in tests/body-stream.test.ts compares against the real function on
// random + targeted strings for all four protocols). A hit latches true forever;
// an over-approximation is safe (imageReserveText => fullText => exact parse
// count), a false negative would not be, so the verifiers err toward matching.
//
//   global  : s.includes("\\u")                      (bytes 5C 75)
//   google  : includes("inlineData") || includes("fileData")
//   responses: includes("input_image") || /"content"[ \t\r\n]*:[ \t\r\n]*\[/
//   openai  : includes("image_url") || /"type"[ \t\r\n]*:[ \t\r\n]*"file"/ || /"content"[ \t\r\n]*:[ \t\r\n]*\[/
//   anthropic: /"type"[ \t\r\n]*:[ \t\r\n]*"(?:image|redacted_thinking|document)"/
// ---------------------------------------------------------------------------

type SuffixPattern = "content_open" | "type_file" | "type_word";

class SuffixVerifier {
    // phase 0: skip ws, expect ':' ; phase 1: skip ws, expect quote/open ;
    // phase 2: match the tail (type_file) or accumulate the word (type_word).
    private phase = 0;
    private readonly tail: number[];
    private tailIdx = 0;
    private readonly wordBuf: number[] = [];
    private done = false;
    private dead = false;
    constructor(private readonly pattern: SuffixPattern) {
        this.tail = pattern === "type_file" ? [0x66, 0x69, 0x6c, 0x65, 0x22] : []; // f i l e "
    }
    get settled(): boolean { return this.done || this.dead; }
    get hit(): boolean { return this.done; }
    feed(b: number): void {
        if (this.done || this.dead) return;
        if (this.phase === 0) {
            if (isWsByte(b)) return;
            if (b === 0x3a) { this.phase = 1; return; } // ':'
            this.dead = true; return;
        }
        if (this.phase === 1) {
            if (isWsByte(b)) return;
            if (this.pattern === "content_open") {
                if (b === 0x5b) this.done = true; // '['
                else this.dead = true;
                return;
            }
            if (b === 0x22) { this.phase = 2; return; } // '"'
            this.dead = true; return;
        }
        // phase 2
        if (this.pattern === "type_file") {
            if (b === this.tail[this.tailIdx]) {
                this.tailIdx++;
                if (this.tailIdx === this.tail.length) this.done = true;
            } else this.dead = true;
            return;
        }
        // type_word
        if (b === 0x22) { // closing quote
            const word = Buffer.from(this.wordBuf).toString("utf8");
            if (word === "image" || word === "redacted_thinking" || word === "document") this.done = true;
            else this.dead = true;
            return;
        }
        if ((b >= 0x61 && b <= 0x7a) || b === 0x5f) { // a-z or _
            this.wordBuf.push(b);
            if (this.wordBuf.length > 20) this.dead = true;
            return;
        }
        this.dead = true;
    }
}

const VERIFIER_CAP = 4096;

export class StreamImageProbe {
    private readonly globalU = new ByteKMP("\\u");
    private readonly literals: ByteKMP[] = [];
    private readonly prefixes: Array<{ kmp: ByteKMP; pattern: SuffixPattern }> = [];
    private readonly verifiers: SuffixVerifier[] = [];
    private hitLatch = false;

    constructor(protocol: WireProtocol) {
        if (protocol === "openai") {
            this.literals.push(new ByteKMP("image_url"));
            this.prefixes.push({ kmp: new ByteKMP('"content"'), pattern: "content_open" });
            this.prefixes.push({ kmp: new ByteKMP('"type"'), pattern: "type_file" });
        } else if (protocol === "google") {
            this.literals.push(new ByteKMP("inlineData"));
            this.literals.push(new ByteKMP("fileData"));
        } else if (protocol === "responses") {
            this.literals.push(new ByteKMP("input_image"));
            this.prefixes.push({ kmp: new ByteKMP('"content"'), pattern: "content_open" });
        } else { // anthropic
            this.prefixes.push({ kmp: new ByteKMP('"type"'), pattern: "type_word" });
        }
    }

    get hit(): boolean { return this.hitLatch; }

    feed(chunk: Buffer): void {
        if (this.hitLatch) return;
        for (let i = 0; i < chunk.length; i++) {
            const b = chunk[i];
            for (let v = this.verifiers.length - 1; v >= 0; v--) {
                const ver = this.verifiers[v];
                ver.feed(b);
                if (ver.settled) {
                    if (ver.hit) { this.hitLatch = true; }
                    this.verifiers.splice(v, 1);
                }
            }
            if (this.hitLatch) return;
            if (this.globalU.step(b)) { this.hitLatch = true; return; }
            for (const lit of this.literals) {
                if (lit.step(b)) { this.hitLatch = true; return; }
            }
            for (const p of this.prefixes) {
                if (p.kmp.step(b)) {
                    if (this.verifiers.length < VERIFIER_CAP) this.verifiers.push(new SuffixVerifier(p.pattern));
                    else { this.hitLatch = true; return; } // adversarial flood: fail-safe over-approx
                }
            }
        }
    }
}

// ---------------------------------------------------------------------------
// BufferBodySource — IncrBodySource backed by the off-heap decompressed Buffer.
// sliceText/materialize read byte ranges straight off the Buffer (external
// memory — never the V8 heap, never a temp file); the prefix is never built into
// a heap object graph (issue #8966 direction 4). imageHit is set by the fused
// scan in streamReadBody before the lane prepare consumes imageReserveText.
// ---------------------------------------------------------------------------

class BufferBodySource implements IncrBodySource {
    readonly totalBytes: number;
    imageHit = false;
    private readonly buf: Buffer;
    constructor(buf: Buffer) {
        this.buf = buf;
        this.totalBytes = buf.length;
    }
    sliceText(start: number, end: number): string {
        const len = end - start;
        if (len <= 0) return "";
        return this.buf.subarray(start, end).toString("utf8");
    }
    async fullText(): Promise<string> {
        return this.buf.toString("utf8");
    }
    async materialize(): Promise<Buffer> {
        return this.buf;
    }
    async imageReserveText(_protocol: WireProtocol): Promise<string> {
        return this.imageHit ? await this.fullText() : "";
    }
}

const TAG_CLOSE_BYTES = Buffer.from("</acp>", "utf8");

// Verdict codes for a tag candidate (parallel arrays with tagScanner.candidates).
const V_PENDING = 0;
const V_TAG = 1;
const V_SKIP = 2;
const V_BLOCKED = 3;

/**
 * DiscardController — rolling prefix retention for the streamable codings (#8991).
 *
 * The probe only ever reads: (a) every top-level field value (synth + pck),
 * (b) the openai leading system/developer run (bodySystemText), and (c) the tail
 * window — the anchor element and everything after it. Everything older is dead
 * weight: as res tags emit, a slide advances to the START of the element containing
 * the tag (resolved once that element closes — the probe reads the anchor element
 * and prepare reads tail elements from their starts) and the unpinned chunks below
 * it are dropped (chunk granularity — a crossing chunk stays, so over-retention is
 * at most one chunk).
 *
 * Activation is gated: identity confirmed (conversation header or a completed
 * prompt_cache_key), the decoded size floor (the probe rejects anything smaller —
 * the decoded byte count is authoritative, a lying content-length cannot force
 * activation), no image latch, no x_bili_env field. Until it activates NOTHING is
 * dropped, so every not-armed body keeps today's full-retention behavior.
 *
 * Tag resolution mirrors resolveResTags EXACTLY (same windows, same verdicts),
 * but per candidate and incrementally: a candidate is decided the moment its
 * window is conclusive, and a window-limited ambiguity (body continued past the
 * 8192-byte window without the tag completing) fails closed to V_BLOCKED, exactly
 * as the EOF-only resolver returns null.
 */
class DiscardController {
    private chunks: Buffer[] = [];
    private starts: number[] = [];
    private pinned: boolean[] = [];
    private discardedBytes = 0;
    private lastTarget = 0;
    private decBytes = 0;

    private activated = false;
    private stopped = false;   // image latched: never activate, stop sliding
    private blocked = false;
    private identityKnown: boolean;
    private pckKnown = false;
    private envSeen = false;

    private readonly candPos: number[] = [];
    private readonly verdicts: number[] = [];
    private readonly candRids: number[] = [];
    private emitted: ResTag[] = [];
    private emitIdx = 0;
    private lastTagPos = -1;

    private readonly seenFields = new Set<string>();
    private roleChecked = 0;
    private runEnded = false;  // openai leading-run: first non-system element seen
    private lastMs: Array<{ start: number; end: number }> = [];

    private readonly arrayKey: string;
    private readonly pinLeading: boolean; // openai: bodySystemText reads the leading run
    private readonly pckCountsAsIdentity: boolean; // google does NOT promote pck (B3#F1)
    private readonly serverReplyRole: string; // mirror anchorElementIsServerReply

    constructor(protocol: WireProtocol, identityHeaderKnown: boolean) {
        this.arrayKey = incrArrayKey(protocol);
        this.pinLeading = protocol === "openai";
        // MAJOR-2: mirror probeFromScan's identity rule exactly — google refuses
        // prompt_cache_key-alone bodies (B3#F1 cross-conversation collision
        // guard), so a google body must NEVER activate on pck alone: discarding
        // bytes for a body the probe categorically will not arm would turn a
        // master-200 legacy parse into a 4xx.
        this.pckCountsAsIdentity = protocol !== "google";
        // Reviewer A B1 class 4 / fix (c): only slide onto elements the probe
        // would accept as an anchor — a res tag quoted inside a user element
        // (pasted transcripts, side-request context) must never trigger a
        // discard the probe will reject.
        this.serverReplyRole = protocol === "google" ? "model" : "assistant";
        this.identityKnown = identityHeaderKnown;
    }

    get residentBytes(): number {
        let n = 0;
        for (const c of this.chunks) n += c.length;
        return n;
    }

    get discarded(): number { return this.discardedBytes; }

    retainedChunks(): readonly Buffer[] { return this.chunks; }

    /** Retained bytes [start, start+len) — null when any byte was dropped. */
    readRetained(start: number, len: number): Buffer | null {
        if (len <= 0) return Buffer.alloc(0);
        let i = this.findChunk(start);
        if (i < 0) return null;
        const out: Buffer[] = [];
        let need = len;
        let cur = start;
        while (need > 0) {
            if (i >= this.chunks.length) return null;
            const cs = this.starts[i];
            const ce = cs + this.chunks[i].length;
            if (cur < cs) return null; // gap: bytes in between were dropped
            const take = Math.min(ce - cur, need);
            out.push(this.chunks[i].subarray(cur - cs, cur - cs + take));
            cur += take;
            need -= take;
            if (cur >= ce) i++;
        }
        return out.length === 1 ? out[0] : Buffer.concat(out);
    }

    private findChunk(pos: number): number {
        let lo = 0;
        let hi = this.chunks.length - 1;
        let ans = -1;
        while (lo <= hi) {
            const mid = (lo + hi) >> 1;
            if (this.starts[mid] <= pos) { ans = mid; lo = mid + 1; } else { hi = mid - 1; }
        }
        if (ans >= 0 && pos < this.starts[ans] + this.chunks[ans].length) return ans;
        return -1;
    }

    /** Elements whose bytes are all retained (start >= last slide target) — the
     *  image-reserve assembler reads these at probe time. */
    retainedElementSpans(): Array<{ start: number; end: number }> {
        return this.lastMs.filter((sp) => sp.start >= this.lastTarget);
    }

    /** Called after the scanners consumed a chunk (scanDec); decBytes = bytes fed so far. */
    onProgress(chunk: Buffer, absStart: number, decBytes: number, scanner: StreamSpanScanner, tagScanner: StreamTagScanner, imageProbe: StreamImageProbe): void {
        this.chunks.push(chunk);
        this.starts.push(absStart);
        this.pinned.push(false);
        this.decBytes = decBytes;
        this.lastMs = scanner.messageSpans;

        // Image latch: before activation => never activate; after => stop sliding
        // (the reserve assembler then sees every marker: slides stop the moment
        // the probe does, and the first marker is at or after the last slide).
        if (imageProbe.hit) this.stopped = true;

        // Completed top-level fields: pin the ones the probe reads (every field
        // but the conversation array — its bytes live in the element/run region),
        // and track the identity (pck) / envelope (x_bili_env) signals.
        for (const [key, span] of scanner.fieldSpans) {
            if (this.seenFields.has(key)) continue;
            this.seenFields.add(key);
            // Reviewer A B1 fix (b): an envelope field halts ALL further discard
            // (activation AND slides). Envelope bodies are rejected by the probe
            // (fieldSpans.has(x_bili_env)); the x-bili-plugin stream gate keeps
            // conforming envelope traffic out of this controller, so this only
            // bounds non-conforming hybrids — limit the damage, fail soft.
            if (key === "x_bili_env") { this.envSeen = true; this.stopped = true; }
            if (key === this.arrayKey) continue;
            this.pinSpan(span.start, span.end);
            if (key === "prompt_cache_key") {
                try {
                    const raw = this.readRetained(span.start, span.end - span.start);
                    const v: unknown = raw === null ? undefined : JSON.parse(raw.toString("utf8"));
                    if (typeof v === "string" && v.trim().length > 0) this.pckKnown = true;
                } catch { /* undecodable pck: identity stays unconfirmed (the probe rejects it too) */ }
            }
        }

        // Tag candidates: resolve every conclusively-decidable one (parallel to
        // tagScanner.candidates — append-only, so indices are stable).
        const cands = tagScanner.candidates;
        while (this.candPos.length < cands.length) {
            this.candPos.push(cands[this.candPos.length]);
            this.verdicts.push(V_PENDING);
            this.candRids.push(-1);
        }
        for (let i = this.emitIdx; i < cands.length; i++) {
            if (this.verdicts[i] !== V_PENDING) continue;
            const pos = this.candPos[i];
            const remaining = decBytes - pos;
            const len = Math.min(TAG_RESOLVE_WINDOW, remaining);
            if (len <= 0) continue;
            const win = this.readRetained(pos, len);
            if (win === null || win.length < len) { this.verdicts[i] = V_BLOCKED; this.blocked = true; break; }
            const { v, rid } = this.verdictFor(win, remaining, false);
            this.verdicts[i] = v;
            if (v === V_TAG) this.candRids[i] = rid;
            if (v === V_BLOCKED) { this.blocked = true; break; }
        }

        // Emit in candidate order (the probe's anchor = LAST emitted tag; order
        // must match the legacy pos order).
        this.emitTags();
        // Deferred slide: the tag's element may still be open, and both the probe
        // (anchor role check) and prepare (parseTailElements) read bytes from the
        // element's START — so the slide target is the element containing the
        // last emitted tag, resolved only once that element has closed. This
        // guarantees every byte at or above the target (anchor + tail + any
        // image marker) stays resident.
        if (this.lastTagPos >= 0 && !this.stopped) {
            const sp = this.findElementContaining(this.lastTagPos, scanner);
            if (sp !== null) {
                this.lastTagPos = -1;
                // Reviewer A B1 fix (c): role-gate the slide. The probe anchors on
                // the LAST res tag and requires that element to be a server reply
                // (anchorElementIsServerReply). Sliding onto a user element that
                // merely QUOTES a tag (pasted transcripts, side-request context)
                // would discard bytes for a body the probe rejects — so only
                // slide onto elements the probe would accept as an anchor. A
                // skipped slide degrades to full retention (safe: the legacy path
                // still parses); a later server-reply tag slides normally.
                if (this.elementIsServerReply(sp)) {
                    this.maybeActivate();
                    if (this.activated) this.slide(sp.start, scanner);
                }
            }
            // Still open: elements close in order — retry on a later chunk.
        }
    }

    /** EOF pass: pending candidates get their whole-remainder verdict. Returns
     *  null when any candidate failed closed (armBlocked => the view is nulled,
     *  exactly as the EOF-only resolver returning null). */
    finalizeTags(): ResTag[] | null {
        if (this.blocked) return null;
        for (let i = this.emitIdx; i < this.candPos.length; i++) {
            if (this.verdicts[i] !== V_PENDING) continue;
            const pos = this.candPos[i];
            const remaining = this.decBytes - pos;
            if (remaining <= 0) { this.verdicts[i] = V_SKIP; continue; }
            const win = this.readRetained(pos, remaining);
            if (win === null) { this.verdicts[i] = V_BLOCKED; this.blocked = true; break; }
            const { v, rid } = this.verdictFor(win, remaining, true);
            this.verdicts[i] = v;
            if (v === V_TAG) this.candRids[i] = rid;
            if (v === V_BLOCKED) { this.blocked = true; break; }
        }
        this.emitTags();
        return this.blocked ? null : this.emitted;
    }

    private emitTags(): void {
        while (this.emitIdx < this.candPos.length) {
            const v = this.verdicts[this.emitIdx];
            if (v === V_PENDING) break; // an unresolved earlier candidate blocks later emissions (slides stay blocked while any candidate is unresolved — safe degradation to full retention)
            if (v === V_BLOCKED) { this.blocked = true; break; }
            if (v === V_TAG) {
                this.emitted.push({ rid: this.candRids[this.emitIdx], pos: this.candPos[this.emitIdx] });
                this.lastTagPos = this.candPos[this.emitIdx];
            }
            this.emitIdx++;
        }
    }

    /** The resolveResTags verdict for a candidate window, computed incrementally.
     *  "final" = EOF (the window is the whole remainder — windowLimited is false).
     *  Mid-stream with remaining <= TAG_RESOLVE_WINDOW the candidate stays PENDING
     *  (bytes may still arrive); above it, a window-limited ambiguity fails closed
     *  (the EOF resolver returns null in exactly this case). */
    private verdictFor(win: Buffer, remaining: number, final: boolean): { v: number; rid: number } {
        const close = win.indexOf(0x3e, 0); // '>'
        if (close < 0) {
            if (remaining > TAG_RESOLVE_WINDOW) return { v: V_BLOCKED, rid: -1 };
            return { v: final ? V_SKIP : V_PENDING, rid: -1 };
        }
        const attrs = win.subarray(0, close).toString("utf8");
        if (!RES_DIR_ATTR_RE.test(attrs)) return { v: V_SKIP, rid: -1 };
        const refEnd = win.indexOf(TAG_CLOSE_BYTES, close);
        if (refEnd < 0) {
            if (remaining > TAG_RESOLVE_WINDOW) return { v: V_BLOCKED, rid: -1 };
            return { v: final ? V_SKIP : V_PENDING, rid: -1 };
        }
        if (refEnd - close - 1 > 32) return { v: V_SKIP, rid: -1 };
        const rid = refToIndex(win.subarray(close + 1, refEnd).toString("utf8"));
        if (rid === null || rid < 1) return { v: V_SKIP, rid: -1 };
        return { v: V_TAG, rid };
    }

    private maybeActivate(): void {
        if (this.activated || this.stopped || this.envSeen) return;
        // Identity: conversation header (known pre-read) or a completed
        // prompt_cache_key — EXCEPT google, which does not promote pck to
        // identity (B3#F1; probeFromScan refuses pck-alone google bodies), so
        // pck never activates there (MAJOR-2). Size floor: the decoded byte
        // count is authoritative — a body the probe would reject for size never
        // activates (no 4xx where legacy would parse).
        const identity = this.identityKnown || (this.pckCountsAsIdentity && this.pckKnown);
        if (!identity || this.decBytes < INCR_MIN_BODY_BYTES) return;
        this.activated = true;
    }

    private pinSpan(start: number, end: number): void {
        for (let i = 0; i < this.chunks.length; i++) {
            const cs = this.starts[i];
            if (cs + this.chunks[i].length > start && cs < end) this.pinned[i] = true;
        }
    }

    /** openai: bodySystemText parses the LEADING system/developer run — pin it
     *  before any element bytes can be dropped. Runs once per slide until the
     *  run ends (first non-system element, or an unparseable one — the probe
     *  rejects those bodies anyway, exactly as legacy does). */
    private pinLeadingRun(scanner: StreamSpanScanner): void {
        if (!this.pinLeading || this.runEnded) return;
        const ms = scanner.messageSpans;
        while (this.roleChecked < ms.length) {
            const span = ms[this.roleChecked];
            const raw = this.readRetained(span.start, span.end - span.start);
            if (raw === null) { this.pinSpan(span.start, span.end); this.runEnded = true; return; }
            let role: unknown;
            try {
                const el: unknown = JSON.parse(raw.toString("utf8"));
                role = el !== null && typeof el === "object" && "role" in el ? (el as Record<string, unknown>).role : undefined;
            } catch {
                // MAJOR-4: PIN the unparseable element before ending the run.
                // Without the pin a later slide would discard it, and
                // extractBodySystemText's DiscardedBodyError break would then
                // arm with a TRUNCATED system prompt (silent wrongness). Pinned,
                // the lane re-parse hits the SyntaxError and rejects to the
                // legacy full parse — exactly master's behavior.
                this.pinSpan(span.start, span.end);
                this.runEnded = true;
                return;
            }
            if (role === "system" || role === "developer") {
                this.pinSpan(span.start, span.end);
                this.roleChecked++;
            } else {
                this.runEnded = true;
                return;
            }
        }
    }

    /** The closed element containing pos (spans are value ranges); null while
     *  its element is still open — the caller retries on a later chunk. */
    private findElementContaining(pos: number, scanner: StreamSpanScanner): { start: number; end: number } | null {
        const ms = scanner.messageSpans;
        for (let i = ms.length - 1; i >= 0; i--) {
            const sp = ms[i];
            if (sp.start <= pos && pos < sp.end) return sp;
        }
        return null;
    }

    /** Mirror of anchorElementIsServerReply (egress-incremental.ts): the probe
     *  anchors on the LAST res tag and requires its element to be a server
     *  reply. An unparseable/unreadable element is treated as NOT a server
     *  reply (the probe would reject it too) — the slide is skipped, bytes stay
     *  resident (safe degradation to full retention). */
    private elementIsServerReply(sp: { start: number; end: number }): boolean {
        const raw = this.readRetained(sp.start, sp.end - sp.start);
        if (raw === null) return false;
        try {
            const el: unknown = JSON.parse(raw.toString("utf8"));
            return el !== null && typeof el === "object" && (el as Record<string, unknown>).role === this.serverReplyRole;
        } catch {
            return false;
        }
    }

    private slide(target: number, scanner: StreamSpanScanner): void {
        if (target <= this.lastTarget) return;
        this.pinLeadingRun(scanner);
        let dropped = 0;
        const keepC: Buffer[] = [];
        const keepS: number[] = [];
        const keepP: boolean[] = [];
        for (let i = 0; i < this.chunks.length; i++) {
            const end = this.starts[i] + this.chunks[i].length;
            if (!this.pinned[i] && end <= target) { dropped += this.chunks[i].length; continue; }
            keepC.push(this.chunks[i]);
            keepS.push(this.starts[i]);
            keepP.push(this.pinned[i]);
        }
        this.chunks = keepC;
        this.starts = keepS;
        this.pinned = keepP;
        this.discardedBytes += dropped;
        this.lastTarget = target;
    }
}

// ---------------------------------------------------------------------------
// WindowedBodySource — IncrBodySource over the DISCARDED body (#8991). Serves
// the retained ranges (pinned metadata + tail window) and fails closed on
// anything else: fullText/materialize throw DiscardedBodyError, because the
// bytes they would serve are gone. imageReserveText assembles the retained
// conversation elements — every image marker lives at or after the last slide
// target (the probe latches on the FIRST marker and slides stop the moment it
// does), so the pre-window region is marker-free and the count matches the
// whole-body parse for every marker-bearing part. Residual (documented in
// #8991): opaque cost of UNRECOGNIZED part shapes in the pre-anchor region is
// not charged — such a part carries no marker the probe could latch, so the
// gap only widens for bodies mixing unknown part shapes with an image latch.
// ---------------------------------------------------------------------------
class WindowedBodySource implements IncrBodySource {
    readonly totalBytes: number;
    readonly discardedBody = true;
    private readonly ctl: DiscardController;
    private readonly imageHit: boolean;

    constructor(ctl: DiscardController, imageHit: boolean, totalBytes: number) {
        this.ctl = ctl;
        this.imageHit = imageHit;
        this.totalBytes = totalBytes;
    }

    sliceText(start: number, end: number): string {
        const len = end - start;
        if (len <= 0) return "";
        const raw = this.ctl.readRetained(start, len);
        if (raw === null) {
            throw new DiscardedBodyError(`streaming read discarded byte range [${start},${end}) — fail closed (#8991)`);
        }
        return raw.toString("utf8");
    }

    async fullText(): Promise<string> {
        throw new DiscardedBodyError("the streaming read discarded the body prefix — full-text re-parse is unavailable (fail closed, #8991)");
    }

    async materialize(): Promise<Buffer> {
        throw new DiscardedBodyError("the streaming read discarded the body prefix — full materialization is unavailable (fail closed, #8991)");
    }

    async imageReserveText(protocol: WireProtocol): Promise<string> {
        if (!this.imageHit) return "";
        const arrayKey = incrArrayKey(protocol);
        const parts: string[] = [];
        for (const sp of this.ctl.retainedElementSpans()) {
            const raw = this.ctl.readRetained(sp.start, sp.end - sp.start);
            if (raw === null) {
                throw new DiscardedBodyError(`streaming read discarded conversation element [${sp.start},${sp.end}) — fail closed (#8991)`);
            }
            parts.push(raw.toString("utf8"));
        }
        return `{"${arrayKey}":[${parts.join(",")}]}`;
    }
}




// ---------------------------------------------------------------------------
// selectProbeView — turn a finished StreamSpanScanner into the ProbeScanView
// probeFromScan consumes. The scanner is constructed with the protocol's
// arrayKey, so its messageSpans ARE the arrayKey array's element spans and its
// fieldSpans carry every other top-level field — exactly the shape
// scanMessagesSpans(text, "all", arrayKey) produces (byte offsets instead of
// UTF-16 offsets; the IncrBodySource slices the same byte ranges).
// ---------------------------------------------------------------------------

function selectProbeView(sb: StreamSpanScanner): ProbeScanView | null {
    const r = sb.result();
    if (r === null) return null;
    return { total: r.total, fieldSpans: r.fieldSpans, messageSpans: r.messageSpans };
}

// ---------------------------------------------------------------------------
// evaluateStreamCandidate — the pre-read gate. Conservative by construction:
// every input is url/header/opts-only (no body), and ANY uncertainty returns
// false => the legacy full-buffer path runs byte-identically. EVERY content-
// encoding engages (issue #8966 direction 1): streamable codings
// (identity/gzip/x-gzip/br) decompress+scan in one pass; non-streamable ones
// (deflate/zstd/multi-coding) decompress whole into an off-heap Buffer. A
// known-large (or chunked-unknown) POST on one of the four incremental
// protocols, with none of the lane/passthrough/hop/bypass/plugin/pf/zed/
// v1internal/count-tokens/commandcode/tunnel/resign exclusions and the egress
// plane + ingest knobs in their default states.
// ---------------------------------------------------------------------------

export interface StreamCandidateInfo {
    method: string;
    urlPath: string;
    rewrittenUrl: string | undefined;
    responsesCompact: boolean;
    passthroughMark: boolean;
    declaredWire: string | undefined;
    contentLength: number | undefined;
    tunnel: boolean;
    req: IncomingMessage;
}

function isZedCandidate(urlPath: string, rewrittenUrl: string | undefined): boolean {
    let zedPath = urlPath;
    if (rewrittenUrl !== undefined) {
        try { zedPath = new URL(rewrittenUrl).pathname; } catch { zedPath = ""; }
    }
    return (zedPath === "/completions" || (rewrittenUrl !== undefined && urlPath === "/completions"))
        && zedPath !== "/completions/compact";
}

export function evaluateStreamCandidate(info: StreamCandidateInfo): boolean {
    if (info.method !== "POST") return false;
    if (info.passthroughMark) return false;
    if (info.tunnel) return false;
    if (headerValue(info.req, BILI_HOP_HEADER) !== undefined) return false;
    const bypassOverride = pluginBypassOverride();
    const headerBypass = headerValue(info.req, BILI_PLUGIN_BYPASS_HEADER) === "1";
    if (bypassOverride === "on" || (bypassOverride === "auto" && headerBypass)) return false;
    const h = info.req.headers as OutgoingHttpHeaders;
    if (h["x-bili-plugin"] !== undefined) return false;
    // #9000: side/auxiliary requests (title-gen, compaction, auto-review, ...) must
    // never enter the streaming/discard path — the side lane relays their RAW bytes and
    // the incremental lane must not treat a full-history sidecar as a turn. Identify
    // them PRE-PARSE from the client's own wire headers (no body shape; the discard
    // fires mid-stream). Mirrors the header clauses in handle.ts. An excluded sidecar
    // falls through to the legacy full-read path, where the side lane has the original
    // bytes.
    if (isAuxiliarySidecarByHeaders(info.req.headers)) return false;
    if (h["x-bili-pf-count"] !== undefined || h["x-bili-pf-delta"] !== undefined || h["x-bili-pf-tail-ids"] !== undefined) return false;
    if (info.responsesCompact) return false;
    if (isCountTokensRequest(info.method, info.urlPath, true)) return false;
    if (isV1InternalPath(info.urlPath)) return false;
    if (isZedCandidate(info.urlPath, info.rewrittenUrl)) return false;
    if (info.declaredWire === "commandcode") return false;
    if (!egressPlaneGateOn()) return false;
    // The ingest cap (when an operator enables it) needs countImagesInRawBody over
    // the WHOLE decoded body; default 0 (#7426) => no cap => streamable.
    if (knobLimitsIngestBytes() !== 0) return false;
    // Every content-encoding streams now (issue #8966 direction 1): streamable
    // codings (identity/gzip/x-gzip/br) decompress+scan in one pass; non-streamable
    // ones (deflate/zstd/multi-coding) decompress whole into an off-heap Buffer.
    // Size gate: only bodies that could reach the incremental probe's 1 MiB floor
    // (or an unknown/chunked size, which we cannot rule out) are worth streaming.
    if (info.contentLength !== undefined && info.contentLength < INCR_MIN_BODY_BYTES) return false;
    return true;
}

// ---------------------------------------------------------------------------
// streamReadBody — single-pass inbound reader (issue #8966 directions 1/4).
// Streams the request through the decompressor and accumulates the DECOMPRESSED
// bytes in an OFF-HEAP Buffer (node Buffer = external memory, not the V8 heap and
// not subject to GC pressure — the resident-bytes trade the operator accepted for
// zstd-class bodies), feeding the three byte-level scanners IN THE SAME PASS for
// streamable codings. No temp file, no second read-back pass. Cap/busy errors and
// decompressor failures THROW (the caller's catch maps them to 413/503/400); there
// is NO verbatim-raw fallback (永不回退). The protocol is resolved by the caller
// BEFORE the read so the scan can arm the right arrayKey/image literals.
// ---------------------------------------------------------------------------

export interface StreamedBody {
    readonly rawBytes: number;
    readonly decompressedBytes: number;
    readonly wireHash: string;
    readonly artifactSeed: boolean;
    readonly decoded: boolean;
    /** Bytes still resident after the read: decompressedBytes when nothing was
     *  discarded; the tail window + pinned metadata otherwise (#8991). */
    readonly residentBytes: number;
    readonly body: IncrBodySource;
    /** The finished byte-level scan (view/tags/image probe/top-level fields),
     *  computed inside streamReadBody so the inbound stream is traversed once. */
    readonly scan: StreamScanResult;
    materialize(): Promise<Buffer>;
    dispose(): void;
}

export async function streamReadBody(
    protocol: WireProtocol,
    req: IncomingMessage,
    opts: { decodingSignal: AbortSignal; admission: { observe(bytes: number): void } },
): Promise<StreamedBody> {
    const rawHeader = (headerValue(req, "content-encoding") ?? "").trim().toLowerCase();
    const codings = rawHeader.split(",").map((s) => s.trim().toLowerCase()).filter((s) => s.length > 0 && s !== "identity" && s !== "none");
    const decoding = codings.length > 0;
    // Outermost coding applies last on decode. A single gzip/x-gzip/br (or none)
    // streams and scans in one pass; anything else (deflate/zstd/multi-coding)
    // decompresses whole into an off-heap Buffer (issue #8966 direction 1/4).
    const single = decoding ? codings[codings.length - 1] : "";
    const streamable = codings.length <= 1 && (!decoding || single === "gzip" || single === "x-gzip" || single === "br");

    // The three byte-level scanners, armed with the caller-resolved protocol so the
    // scan runs in the SAME pass as the decompression (no second read-back).
    const scanner = new StreamSpanScanner(incrArrayKey(protocol));
    const tagScanner = new StreamTagScanner();
    const imageProbe = new StreamImageProbe(protocol);
    const sha = createHash("sha256");
    const artifact = new StreamArtifactSeed();
    const decLimit = knobLimitsDecodedBytes();
    const recvLimit = knobLimitsReceiveBytes();
    let rawSize = 0;
    let decSize = 0;

    // Rolling prefix retention (#8991) for the streamable codings: while the body
    // streams, bytes the probe can never read again (everything below the last
    // emitted res tag's element, minus the pinned metadata) are dropped as slides
    // advance. Non-streamable codings (deflate/zstd/multi-coding) hand over ONE
    // Buffer at the end — nothing to slide — and keep whole-body retention.
    const ctl = streamable
        ? new DiscardController(protocol, (clientConversationHeader(req.headers) ?? "").trim().length > 0)
        : null;

    // Feed one decompressed chunk to the scanners + wire hash + artifact latch.
    const scanDec = (chunk: Buffer, absStart: number): void => {
        scanner.feed(chunk);
        tagScanner.feed(chunk, absStart);
        imageProbe.feed(chunk);
        ctl?.onProgress(chunk, absStart, absStart + chunk.length, scanner, tagScanner, imageProbe);
    };

    // Abort wiring: destroy the request stream so the pipeline unwinds; the
    // caller's catch maps decodingSignal.aborted to a clean return.
    const onAbort = (): void => { req.destroy(opts.decodingSignal.reason); };
    if (opts.decodingSignal.aborted) onAbort();
    else opts.decodingSignal.addEventListener("abort", onAbort, { once: true });

    // Only the non-streamable path fills this: streamable bodies live in the
    // controller's retention (#8991) and EOF assembles from there instead.
    let finalBuf: Buffer = Buffer.alloc(0);
    if (!decoding) {
        // identity: raw == dec. Single sink counts both caps, accumulates + scans.
        // NOTE (Reviewer B #3): the DECODED cap is enforced here too, slightly
        // stricter than the legacy identity path (which checks only the receive
        // cap). With the default knobs (decoded 10 GiB > receive 5 GiB) the receive
        // cap fires first, so this is a no-op in practice; it only tightens behavior
        // if an operator sets decoded < receive — the honest reading of a knob named
        // "max DECODED bytes".
        const idSink = new Writable({
            write(chunk: Buffer, _enc, cb) {
                rawSize += chunk.length;
                if (rawSize > recvLimit) { cb(new BodyTooLargeError(recvLimit)); return; }
                const absStart = decSize;
                decSize += chunk.length;
                if (decSize > decLimit) { cb(new DecompressedTooLargeError(decLimit)); return; }
                sha.update(chunk);
                artifact.feed(chunk);
                scanDec(chunk, absStart);
                cb();
            },
        });
        // promises.pipeline: the callback-less stream.pipeline(...) form is rejected
        // by some Node runtimes; the promises form is version-stable. Cap/abort/
        // decompress errors all THROW — no verbatim fallback (永不回退); the caller's
        // catch maps them to 413/503/400.
        await promises.pipeline(req, idSink);
        opts.admission.observe(decSize); // identity: observe the TOTAL once at EOF (#5794)
    } else if (streamable) {
        // Streaming decompression + fused scan. Decompressed bytes accumulate in an
        // off-heap chunk array (never the V8 heap, never a temp file).
        const decoder = single === "br" ? createBrotliDecompress() : createGunzip();
        const rawCount = new Transform({
            transform(chunk: Buffer, _enc, cb) {
                rawSize += chunk.length;
                if (rawSize > recvLimit) { cb(new BodyTooLargeError(recvLimit)); return; }
                cb(null, chunk);
            },
        });
        const decSink = new Writable({
            write(chunk: Buffer, _enc, cb) {
                const absStart = decSize;
                decSize += chunk.length;
                if (decSize > decLimit) { cb(new DecompressedTooLargeError(decLimit)); return; }
                sha.update(chunk);
                artifact.feed(chunk);
                scanDec(chunk, absStart);
                opts.admission.observe(decSize); // decoding: observe per chunk (cumulative)
                cb();
            },
        });
        // Cap/busy/abort/decompress errors all THROW — no fallback (永不回退).
        await promises.pipeline(req, rawCount, decoder, decSink);
        opts.admission.observe(decSize); // EOF total (idempotent)
    } else {
        // Non-streamable (deflate/zstd/multi-coding): accumulate the compressed
        // bytes off-heap, then decompress WHOLE into an off-heap Buffer.
        const rawChunks: Buffer[] = [];
        const rawAccum = new Writable({
            write(chunk: Buffer, _enc, cb) {
                rawSize += chunk.length;
                if (rawSize > recvLimit) { cb(new BodyTooLargeError(recvLimit)); return; }
                rawChunks.push(chunk);
                cb();
            },
        });
        // Cap/abort errors THROW — no fallback (永不回退).
        await promises.pipeline(req, rawAccum);
        const compressed = Buffer.concat(rawChunks, rawSize);
        const r = await decodeRequestBody(rawHeader, compressed, decLimit, {
            signal: opts.decodingSignal,
            onBytes: (bytes) => opts.admission.observe(bytes),
        });
        finalBuf = r.body;
        sha.update(finalBuf);
        artifact.feed(finalBuf);
        scanDec(finalBuf, 0); // fused scan over the decompressed Buffer (in memory)
        decSize = finalBuf.length;
    }

    scanner.finish();
    const topLevelFields = scanner.topLevelFields();
    let view = selectProbeView(scanner);
    let tags: ResTag[] = [];
    if (view !== null) {
        const resolved = ctl !== null
            ? ctl.finalizeTags()
            : resolveResTags(tagScanner.candidates, decSize, (o, len) => finalBuf.subarray(o, Math.min(o + len, finalBuf.length)));
        if (resolved === null) {
            // Reviewer B #1: a tag candidate could not be resolved within the window
            // => we cannot prove the anchor matches legacy => do not arm (null the
            // view; the caller materializes + runs the legacy parse). topLevelFields
            // stays available (the model supplier reads it regardless of the view).
            view = null;
        } else {
            tags = resolved;
        }
    }
    // #9036: the probe's anchor — the LAST anchor candidate, resolved over the
    // retained window (ctl path) or the whole decompressed body (non-ctl).
    // null => fail closed => do not arm (same treatment as an unresolvable
    // res tag).
    let anchors: AnchorTag[] = [];
    if (view !== null) {
        const resolvedAnchors = resolveLastAnchor(
            tagScanner.anchorCandidates,
            decSize,
            ctl !== null
                ? (o, len) => ctl.readRetained(o, len)
                : (o, len) => finalBuf.subarray(o, Math.min(o + len, finalBuf.length)),
        );
        if (resolvedAnchors === null) view = null;
        else anchors = resolvedAnchors;
    }
    let body: IncrBodySource;
    let residentBytes: number;
    if (ctl !== null && ctl.discarded > 0) {
        // #8991: the prefix bytes are gone — the windowed source serves the
        // retained ranges and fails closed on anything else.
        body = new WindowedBodySource(ctl, imageProbe.hit, decSize);
        residentBytes = ctl.residentBytes;
    } else {
        const bbs = new BufferBodySource(ctl !== null ? Buffer.concat(ctl.retainedChunks(), decSize) : finalBuf);
        bbs.imageHit = imageProbe.hit;
        body = bbs;
        residentBytes = decSize;
    }
    const scan: StreamScanResult = { view, tags, anchors, imageProbeHit: imageProbe.hit, topLevelFields };
    const wireHash = sha.digest("hex");
    const artifactSeed = artifact.hit;
    // Nothing to release: the decompressed bytes live in an off-heap Buffer
    // (GC-managed — no fd, no temp file). The hook exists for the caller's res-close
    // / ensure-body paths; intentionally a no-op.
    const dispose = (): void => { /* no-op */ };
    return {
        rawBytes: rawSize,
        decompressedBytes: decSize,
        wireHash,
        artifactSeed,
        decoded: decoding,
        residentBytes,
        body,
        scan,
        materialize: () => body.materialize(),
        dispose,
    };
}

// ---------------------------------------------------------------------------
// StreamScanResult — the finished byte-level scan. streamReadBody computes it in
// the SAME pass as the decompression (issue #8966 direction 1): no second read,
// no temp file. The decompressed bytes live in an off-heap Buffer (BufferBodySource).
// ---------------------------------------------------------------------------

export interface StreamScanResult {
    /** The probe view (null when the body carries no arrayKey array or is not a
     *  valid top-level object — the probe then cannot arm and the caller runs the
     *  legacy parse). */
    readonly view: ProbeScanView | null;
    readonly tags: ResTag[];
    /** #9036: the resolved LAST anchor (0 or 1 entries) — see resolveLastAnchor. */
    readonly anchors: AnchorTag[];
    readonly imageProbeHit: boolean;
    /** Top-level field spans when the object was structurally walked (model
     *  supplier reach), else null. */
    readonly topLevelFields: Map<string, { start: number; end: number }> | null;
}

/**
 * scanStreamed — repackage the scan streamReadBody already computed in the same
 * pass as the decompression (issue #8966 direction 1). The byte-level scanners ran
 * inside streamReadBody; there is no second read.
 */
export function scanStreamed(streamed: StreamedBody): StreamScanResult {
    return streamed.scan;
}

/**
 * probeStreamedBody — pass 2b. Runs the shared probe core over a prior
 * scanStreamed result. Returns null when the scan produced no view or the probe
 * does not arm (the caller then materializes + runs the legacy parse).
 */
export function probeStreamedBody(
    scan: StreamScanResult,
    streamed: StreamedBody,
    protocol: WireProtocol,
    gate: IncrGate,
): IncrProbeResult | null {
    if (scan.view === null) return null;
    return probeFromScan({
        gate,
        gateOn: egressPlaneGateOn(),
        view: scan.view,
        tags: scan.tags,
        anchors: scan.anchors,
        body: streamed.body,
        imageProbeHit: scan.imageProbeHit,
    });
}

