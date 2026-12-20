// #8966 direction 1/4 — streaming body pipeline.
//
// The anonymous/idle PROXY channel re-sends the FULL conversation every turn.
// On a 100MB-class body the legacy path holds the entire raw + decompressed
// body in the heap AND builds a full UTF-16 string (2x bytes) before the probe
// can look at it. This pipeline instead:
//   1. streams the request through the decompressor, spilling raw + decompressed
//      bytes to temp files (disk, not heap — 边读边丢),
//   2. runs byte-level mirrors of the legacy scanners (span scan, res-tag scan,
//      image probe, artifact-seed) over the decompressed stream — each an exact
//      mirror proved by fuzz tests in tests/body-stream.test.ts,
//   3. at EOF runs the rid-anchored probe (probeFromScan) over the scanned view:
//      ARMED => the lane prepare reads only the delta tail from the spill (the
//      prefix never enters memory); NOT ARMED => materialize + legacy path.
//
// Byte-vs-UTF-16 offset equivalence: every span boundary and scanner decision
// character is ASCII; UTF-8 lead/continuation bytes (>=0x80) never collide with
// ASCII structural bytes, so a byte-level state machine makes the same
// accept/reject decisions and the same span boundaries (char-aligned) as the
// string-level original. Byte scanner spans are BYTE offsets; the IncrBodySource
// they feed slices the same byte ranges of the decompressed stream.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { createGunzip, createBrotliDecompress } from "node:zlib";
import { promises, Transform, Writable } from "node:stream";
import type { IncomingMessage, OutgoingHttpHeaders } from "node:http";
import { refToIndex } from "acp-kernel";
import {
    probeFromScan,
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
import { BodyTooLargeError, isCountTokensRequest, headerValue } from "../server.js";
import { BILI_HOP_HEADER } from "./context-window.js";
import { isV1InternalPath } from "../v1internal.js";
import { DecompressedTooLargeError } from "../content-encoding.js";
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

export interface SpanScanResult {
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
    private readonly messageSpans: Array<{ start: number; end: number }> = [];
    private readonly fieldSpans = new Map<string, { start: number; end: number }>();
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
// resolveTags() re-reads each candidate's window back from the decompressed
// spill at EOF and runs the EXACT legacy attrs/ref logic on it. Real ACP tags
// are <200 bytes; the 8 KiB resolve window covers every non-adversarial tag and
// fail-softs (candidate skipped => probe null => legacy path) beyond it.
// ---------------------------------------------------------------------------

export class StreamTagScanner {
    private readonly kmp = new ByteKMP("<acp");
    private bsRun = 0;
    private quotePos = -1;
    private quoteUnescaped = false;
    readonly candidates: number[] = [];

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
        }
    }
}

const TAG_RESOLVE_WINDOW = 8192;

/**
 * Resolve recorded value-start candidates against the decompressed spill using
 * the EXACT scanResTags attrs/ref logic. `readWindow(off, len)` returns up to
 * len bytes from the spill at absolute offset off. Exact for every tag whose
 * `>` and `</acp>` fall inside the window; candidates beyond it are skipped
 * (fail-soft => probeFromScan sees no tag => legacy path, byte-identical).
 */
export function resolveResTags(
    candidates: readonly number[],
    decBytes: number,
    readWindow: (off: number, len: number) => Buffer,
): ResTag[] {
    const tags: ResTag[] = [];
    const closeTag = Buffer.from("</acp>", "utf8");
    for (const idx of candidates) {
        const len = Math.min(TAG_RESOLVE_WINDOW, decBytes - idx);
        if (len <= 0) continue;
        const win = readWindow(idx, len);
        if (win.length < len) continue; // short read => can't prove completeness => skip
        const close = win.indexOf(0x3e, 0); // '>'
        if (close < 0) continue;
        const attrs = win.subarray(0, close).toString("utf8");
        if (!RES_DIR_ATTR_RE.test(attrs)) continue;
        const refEnd = win.indexOf(closeTag, close);
        if (refEnd < 0 || refEnd - close - 1 > 32) continue;
        const rid = refToIndex(win.subarray(close + 1, refEnd).toString("utf8"));
        if (rid === null || rid < 1) continue;
        tags.push({ rid, pos: idx });
    }
    return tags;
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
// SpillBodySource — IncrBodySource backed by the decompressed spill file.
// sliceText/materialize read byte ranges straight off disk; the prefix never
// enters the heap (issue #8966 direction 4). imageHit is set by pass 2 (the
// image probe) before the lane prepare consumes imageReserveText.
// ---------------------------------------------------------------------------

class SpillBodySource implements IncrBodySource {
    readonly totalBytes: number;
    imageHit = false;
    private readonly spillPath: string;
    private fd: number;
    private disposed = false;
    constructor(spillPath: string, totalBytes: number, fd: number) {
        this.spillPath = spillPath;
        this.totalBytes = totalBytes;
        this.fd = fd;
    }
    private readAll(): Buffer {
        const buf = Buffer.allocUnsafe(this.totalBytes);
        let off = 0;
        while (off < this.totalBytes) {
            const n = fs.readSync(this.fd, buf, off, this.totalBytes - off, off);
            if (n <= 0) break;
            off += n;
        }
        return off === this.totalBytes ? buf : buf.subarray(0, off);
    }
    sliceText(start: number, end: number): string {
        const len = end - start;
        if (len <= 0) return "";
        const buf = Buffer.allocUnsafe(len);
        const n = fs.readSync(this.fd, buf, 0, len, start);
        return buf.subarray(0, n).toString("utf8");
    }
    /** The open read fd (for the pass-2 scanner loop). */
    readFd(): number { return this.fd; }
    /** Read up to len bytes at absolute offset off (for the tag resolver). */
    readWindow(off: number, len: number): Buffer {
        if (len <= 0) return Buffer.alloc(0);
        const buf = Buffer.allocUnsafe(len);
        const n = fs.readSync(this.fd, buf, 0, len, off);
        return n === len ? buf : buf.subarray(0, Math.max(0, n));
    }
    async fullText(): Promise<string> {
        return this.readAll().toString("utf8");
    }
    async materialize(): Promise<Buffer> {
        return this.readAll();
    }
    async imageReserveText(_protocol: WireProtocol): Promise<string> {
        return this.imageHit ? await this.fullText() : "";
    }
    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        try { fs.closeSync(this.fd); } catch { /* already closed */ }
        try { fs.unlinkSync(this.spillPath); } catch { /* already gone */ }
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
// false => the legacy full-buffer path runs byte-identically. Streaming only
// engages for a single streamable content-encoding (identity/gzip/x-gzip/br),
// a known-large (or chunked-unknown) POST on one of the four incremental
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
    contentEncoding: string | undefined;
    contentLength: number | undefined;
    tunnel: boolean;
    req: IncomingMessage;
}

const STREAMABLE_ENCODINGS = new Set(["", "identity", "none", "gzip", "x-gzip", "br"]);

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
    // Single streamable coding only (deflate's InflateRaw fallback and zstd's
    // whole-buffer frame pre-validation, and multi-coding chains, stay legacy).
    const enc = (info.contentEncoding ?? "").split(",").map((s) => s.trim().toLowerCase()).filter((s) => s.length > 0 && s !== "identity" && s !== "none");
    if (enc.length > 1) return false;
    const single = enc.length === 0 ? "identity" : enc[0];
    if (!STREAMABLE_ENCODINGS.has(single === "identity" || single === "none" ? "identity" : single)) return false;
    // Size gate: only bodies that could reach the incremental probe's 1 MiB floor
    // (or an unknown/chunked size, which we cannot rule out) are worth streaming.
    if (info.contentLength !== undefined && info.contentLength < INCR_MIN_BODY_BYTES) return false;
    return true;
}

// ---------------------------------------------------------------------------
// streamReadBody — pass 1. Streams the request through the decompressor,
// spilling raw + decompressed bytes to temp files (边读边丢: the prefix never
// enters the heap), computing the wire hash + artifact-seed latch and enforcing
// the receive/decode caps and the large-decode admission budget exactly as the
// legacy readBody + decodeRequestBody path does. Cap/busy errors THROW (the
// caller's catch maps them to 413/503); a decompressor failure on otherwise
// streamable data returns an "anomaly" handle so the caller can run the #619
// verbatim-raw fallback with the original still-encoded bytes.
// ---------------------------------------------------------------------------

export interface StreamedBody {
    readonly rawBytes: number;
    readonly decompressedBytes: number;
    readonly wireHash: string;
    readonly artifactSeed: boolean;
    readonly decoded: boolean;
    readonly body: SpillBodySource;
    materialize(): Promise<Buffer>;
    dispose(): void;
}

export type StreamReadResult =
    | { kind: "ok"; body: StreamedBody }
    | { kind: "anomaly"; rawBytes: number; materializeRaw(): Promise<Buffer>; dispose(): void };

interface StreamCounters {
    rawSize: number;
    decSize: number;
}

class RawSpillTransform extends Transform {
    constructor(private readonly fd: number, private readonly counters: StreamCounters) {
        super();
    }
    _transform(chunk: Buffer, _enc: BufferEncoding, cb: (err?: Error) => void): void {
        this.counters.rawSize += chunk.length;
        const limit = knobLimitsReceiveBytes();
        if (this.counters.rawSize > limit) {
            cb(new BodyTooLargeError(limit));
            return;
        }
        try { fs.writeSync(this.fd, chunk); } catch (e) { cb(e as Error); return; }
        this.push(chunk);
        cb();
    }
}

class DecSpillWritable extends Writable {
    constructor(
        private readonly fd: number,
        private readonly counters: StreamCounters,
        private readonly sha: ReturnType<typeof createHash>,
        private readonly artifact: StreamArtifactSeed,
        private readonly admission: { observe(bytes: number): void },
        private readonly decoding: boolean,
    ) {
        super();
    }
    _write(chunk: Buffer, _enc: BufferEncoding, cb: (err?: Error) => void): void {
        this.counters.decSize += chunk.length;
        const limit = knobLimitsDecodedBytes();
        if (this.counters.decSize > limit) {
            cb(new DecompressedTooLargeError(limit));
            return;
        }
        try {
            fs.writeSync(this.fd, chunk);
            this.sha.update(chunk);
            this.artifact.feed(chunk);
            if (this.decoding) this.admission.observe(this.counters.decSize);
        } catch (e) { cb(e as Error); return; }
        cb();
    }
}

export async function streamReadBody(
    req: IncomingMessage,
    opts: { decodingSignal: AbortSignal; admission: { observe(bytes: number): void } },
): Promise<StreamReadResult> {
    const rawHeader = (headerValue(req, "content-encoding") ?? "").trim().toLowerCase();
    const codings = rawHeader.split(",").map((s) => s.trim()).filter((s) => s.length > 0);
    const decoding = codings.length > 0; // identity/empty => no decompression
    const rawSpillPath = path.join(os.tmpdir(), `bili-body-raw-${randomUUID()}.spill`);
    const decSpillPath = decoding ? path.join(os.tmpdir(), `bili-body-dec-${randomUUID()}.spill`) : rawSpillPath;
    const rawFd = fs.openSync(rawSpillPath, "w");
    const decFd = decoding ? fs.openSync(decSpillPath, "w") : rawFd;
    const counters: StreamCounters = { rawSize: 0, decSize: 0 };
    const sha = createHash("sha256");
    const artifact = new StreamArtifactSeed();

    const cleanupSpills = (): void => {
        try { fs.closeSync(decFd); } catch { /* already */ }
        if (decoding) { try { fs.closeSync(rawFd); } catch { /* already */ } }
        try { fs.unlinkSync(decSpillPath); } catch { /* already */ }
        if (decoding) { try { fs.unlinkSync(rawSpillPath); } catch { /* already */ } }
    };

    let decoder: ReturnType<typeof createGunzip> | undefined;
    if (decoding) {
        const single = codings[codings.length - 1]; // outermost applies last on decode; gate allows only one
        decoder = single === "br" ? createBrotliDecompress() : createGunzip();
    }

    const decWritable = new DecSpillWritable(decFd, counters, sha, artifact, opts.admission, decoding);
    // Abort wiring: destroy the request stream so the pipeline unwinds; the
    // caller's catch maps decodingSignal.aborted to a clean return (mirrors the
    // legacy decodeRequestBody signal path without leaning on pipeline's option
    // overload, which the @types pipeline signatures do not expose for these
    // stream combinations).
    const onAbort = (): void => { req.destroy(opts.decodingSignal.reason); };
    if (opts.decodingSignal.aborted) onAbort();
    else opts.decodingSignal.addEventListener("abort", onAbort, { once: true });
    try {
        if (decoding && decoder) {
            const rawTransform = new RawSpillTransform(rawFd, counters);
            // promises.pipeline: the callback-less stream.pipeline(...) form is
            // rejected by some Node runtimes (ERR_INVALID_ARG_TYPE on the trailing
            // stream); the promises form is version-stable and returns a Promise.
            await promises.pipeline(req, rawTransform, decoder, decWritable);
        } else {
            // identity: raw == dec, single spill; mirror legacy which observes the
            // TOTAL once at EOF (#5794) rather than per chunk.
            await promises.pipeline(req, new IdentityCountWritable(counters, sha, artifact, decFd));
        }
    } catch (err) {
        // Cap / busy / abort errors propagate verbatim (caller maps to 413/503/return).
        if (err instanceof BodyTooLargeError || err instanceof DecompressedTooLargeError
            || (err instanceof Error && err.name === "DecodedRequestBusyError")
            || opts.decodingSignal.aborted) {
            cleanupSpills();
            throw err;
        }
        // Decompressor failure on streamable data => #619 anomaly: keep the raw
        // spill so the caller can forward the ORIGINAL still-encoded bytes.
        try { fs.closeSync(decFd); } catch { /* already */ }
        if (decoding) { try { fs.closeSync(rawFd); } catch { /* already */ } }
        try { fs.unlinkSync(decSpillPath); } catch { /* already */ }
        const rawBytes = counters.rawSize;
        return {
            kind: "anomaly",
            rawBytes,
            materializeRaw: async () => {
                const buf = Buffer.allocUnsafe(rawBytes);
                let off = 0;
                const rfd = fs.openSync(rawSpillPath, "r");
                try {
                    while (off < rawBytes) {
                        const n = fs.readSync(rfd, buf, off, rawBytes - off, off);
                        if (n <= 0) break;
                        off += n;
                    }
                } finally { fs.closeSync(rfd); }
                return off === rawBytes ? buf : buf.subarray(0, off);
            },
            dispose: () => { try { fs.unlinkSync(rawSpillPath); } catch { /* already */ } },
        };
    }

    // Clean EOF: observe the total once (idempotent for the decoding path, which
    // already observed per chunk; the identity path's only observe — #5794).
    opts.admission.observe(counters.decSize);
    // Reviewer B #2 (CRITICAL fd/disk leak): the write fds are dead once
    // promises.pipeline resolved — every chunk was writeSync'd synchronously inside
    // the transforms. Close them BEFORE unlinking / opening the read fd. Otherwise
    // the decode path leaks 2 fds and the identity path 1 per request (EMFILE under
    // proxy load), and unlinking a file while its write fd is still open leaves the
    // inode (full spill size: ~150MB for a 100MB turn) unreclaimed in /tmp until
    // process exit. cleanupSpills() only runs on the cap/busy/abort path; the
    // anomaly branch closes its own fds; the SUCCESS path closed NEITHER.
    try { fs.closeSync(decFd); } catch { /* already */ }
    if (decoding) { try { fs.closeSync(rawFd); } catch { /* already */ } }
    if (decoding) { try { fs.unlinkSync(rawSpillPath); } catch { /* already */ } }

    const readFd = fs.openSync(decSpillPath, "r");
    const decompressedBytes = counters.decSize;
    const wireHash = sha.digest("hex");
    const artifactSeed = artifact.hit;
    const body = new SpillBodySource(decSpillPath, decompressedBytes, readFd);
    let disposed = false;
    const dispose = (): void => {
        if (disposed) return;
        disposed = true;
        body.dispose();
    };
    return {
        kind: "ok",
        body: {
            rawBytes: counters.rawSize,
            decompressedBytes,
            wireHash,
            artifactSeed,
            decoded: decoding,
            body,
            materialize: () => body.materialize(),
            dispose,
        },
    };
}

class IdentityCountWritable extends Writable {
    constructor(
        private readonly counters: StreamCounters,
        private readonly sha: ReturnType<typeof createHash>,
        private readonly artifact: StreamArtifactSeed,
        private readonly fd: number,
    ) {
        super();
    }
    _write(chunk: Buffer, _enc: BufferEncoding, cb: (err?: Error) => void): void {
        this.counters.rawSize += chunk.length;
        this.counters.decSize += chunk.length;
        const limit = knobLimitsReceiveBytes();
        if (this.counters.decSize > limit) {
            // identity: raw == dec, so the receive cap and the decode cap are the
            // same number; mirror readBody's BodyTooLargeError on the raw size.
            cb(new BodyTooLargeError(limit));
            return;
        }
        const decLimit = knobLimitsDecodedBytes();
        if (this.counters.decSize > decLimit) {
            cb(new DecompressedTooLargeError(decLimit));
            return;
        }
        try {
            fs.writeSync(this.fd, chunk);
            this.sha.update(chunk);
            this.artifact.feed(chunk);
        } catch (e) { cb(e as Error); return; }
        cb();
    }
}

// ---------------------------------------------------------------------------
// probeStreamedBody — pass 2 (runs after protocol resolution). Re-reads the
// decompressed spill, feeds the three byte-level scanners, resolves the res
// tags, selects the probe view, and runs the shared probeFromScan core. Sets
// the SpillBodySource imageHit before the lane prepare can consume
// imageReserveText. Returns null when the scan is invalid or the probe does not
// arm (the caller then materializes + runs the legacy parse).
// ---------------------------------------------------------------------------

export interface StreamScanResult {
    /** The probe view (null when the body carries no arrayKey array or is not a
     *  valid top-level object — the probe then cannot arm and the caller runs the
     *  legacy parse). */
    readonly view: ProbeScanView | null;
    readonly tags: ResTag[];
    readonly imageProbeHit: boolean;
    /** Top-level field spans when the object was structurally walked (model
     *  supplier reach), else null. */
    readonly topLevelFields: Map<string, { start: number; end: number }> | null;
}

/**
 * scanStreamed — pass 2a. Re-reads the decompressed spill and feeds the three
 * byte-level scanners. Runs ONCE per streamed request, after protocol resolution
 * and BEFORE the early-hold model consultation (the model supplier reads
 * view.fieldSpans). Synchronous (fs.readSync). Any read error fails soft to a
 * null view (=> legacy path).
 */
export function scanStreamed(streamed: StreamedBody, protocol: WireProtocol): StreamScanResult {
    const arrayKey = incrArrayKey(protocol);
    const scanner = new StreamSpanScanner(arrayKey);
    const tagScanner = new StreamTagScanner();
    const imageProbe = new StreamImageProbe(protocol);
    const CH = 1 << 20; // 1 MiB read chunks
    const buf = Buffer.allocUnsafe(CH);
    let off = 0;
    try {
        while (off < streamed.decompressedBytes) {
            const n = fs.readSync(streamed.body.readFd(), buf, 0, CH, off);
            if (n <= 0) break;
            const chunk = buf.subarray(0, n);
            scanner.feed(chunk);
            tagScanner.feed(chunk, off);
            imageProbe.feed(chunk);
            off += n;
        }
    } catch {
        // any read error => fail-soft => null view => legacy path
        return { view: null, tags: [], imageProbeHit: false, topLevelFields: null };
    }
    scanner.finish();
    const view = selectProbeView(scanner);
    const topLevelFields = scanner.topLevelFields();
    const tags = view === null ? [] : resolveResTags(tagScanner.candidates, streamed.decompressedBytes, (o, len) => streamed.body.readWindow(o, len));
    streamed.body.imageHit = imageProbe.hit;
    return { view, tags, imageProbeHit: imageProbe.hit, topLevelFields };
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
        body: streamed.body,
        imageProbeHit: scan.imageProbeHit,
    });
}

