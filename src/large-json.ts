import { createHash } from "node:crypto";

/**
 * Chunked UTF-8 Buffer JSON parser & serializer for payloads that exceed V8's
 * maximum JS string length (`0x1fffffe8` = 536,870,888 chars ≈ 512 MiB).
 *
 * Node's `buf.toString("utf8")` and `JSON.stringify(obj)` both throw
 * `RangeError: Cannot create a string longer than 0x1fffffe8 characters`
 * (or `Invalid string length`) when a single Codex WebSocket frame or HTTP
 * request body crosses ~512 MiB (for example, long sessions carrying thousands
 * of messages or hundreds of base64 screenshots whose folded outbound payload
 * is only ~1–30 MiB).
 *
 * Strategy:
 * - Below `SAFE_WHOLE_STRING_BYTES` (256 MiB): delegate straight to native
 *   `JSON.parse(buf.toString("utf8"))` / `Buffer.from(JSON.stringify(v))`
 *   with zero overhead.
 * - At or above 256 MiB: scan JSON structure at raw UTF-8 byte level and
 *   delegate every leaf value or sub-container `<= SUBTREE_NATIVE_BYTES`
 *   (16 MiB) to native V8 `JSON.parse` / `JSON.stringify`, so no string larger
 *   than a single message is ever allocated.
 */

export const SAFE_WHOLE_STRING_BYTES = 256 * 1024 * 1024;
const SUBTREE_NATIVE_BYTES = 16 * 1024 * 1024;

function skipWs(buf: Buffer, pos: number, end: number): number {
    while (pos < end) {
        const b = buf[pos];
        if (b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d) pos++;
        else break;
    }
    return pos;
}

/** Advance from the opening `"` at `pos` to the byte index immediately AFTER
 *  the closing `"`, using native SIMD `Buffer.indexOf(0x22)` instead of a
 *  byte-by-byte JS loop. Throws SyntaxError on unterminated string. */
function scanStringEnd(buf: Buffer, pos: number, end: number): number {
    let i = pos + 1; // skip opening '"'
    while (i < end) {
        const quote = buf.indexOf(0x22, i);
        if (quote < 0 || quote >= end) break;
        // Count consecutive backslashes immediately before `"`.
        // Even count (including 0) means the quote is unescaped.
        let bs = quote - 1;
        while (bs > pos && buf[bs] === 0x5c) bs--;
        if (((quote - 1 - bs) & 1) === 0) return quote + 1;
        i = quote + 1;
    }
    throw new SyntaxError("Unterminated string in JSON");
}

/** Advance from the start of a JSON value at `pos` to the byte index immediately
 *  after that value, aborting and returning `-1` if the value spans more than
 *  `maxBytes` (so callers can descend recursively in a single pass instead of
 *  re-scanning multi-hundred-MiB containers at every nesting level). */
function scanValueEndBounded(buf: Buffer, pos: number, end: number, maxBytes: number): number {
    if (pos >= end) throw new SyntaxError("Unexpected end of JSON input");
    const first = buf[pos];
    if (first === 0x22) return scanStringEnd(buf, pos, end);
    const limit = maxBytes >= 0 ? Math.min(end, pos + maxBytes) : end;
    if (first === 0x7b || first === 0x5b) { // '{' or '['
        let depth = 1;
        let i = pos + 1;
        while (i < limit && depth > 0) {
            const b = buf[i];
            if (b === 0x22) {
                i = scanStringEnd(buf, i, end);
                if (i > limit && depth > 0) return -1;
                continue;
            }
            if (b === 0x7b || b === 0x5b) depth++;
            else if (b === 0x7d || b === 0x5d) depth--;
            i++;
        }
        if (depth === 0) return i;
        if (i >= limit && limit < end) return -1;
        throw new SyntaxError("Unterminated JSON container");
    }
    // Primitive: number, true, false, null
    let i = pos;
    while (i < end) {
        const b = buf[i];
        if (
            b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d ||
            b === 0x2c || b === 0x5d || b === 0x7d || b === 0x3a
        ) break;
        i++;
    }
    if (i === pos) throw new SyntaxError(`Unexpected token in JSON at byte ${pos}`);
    return i;
}

/** Single-pass streaming recursive-descent parser: delegates any value or
 *  sub-container `<= SUBTREE_NATIVE_BYTES` directly to native C++ `JSON.parse`,
 *  while descending into larger containers without pre-scanning them. */
function parseValueAt(buf: Buffer, pos: number, end: number): { value: unknown; next: number } {
    const start = skipWs(buf, pos, end);
    if (start >= end) throw new SyntaxError("Unexpected end of JSON input");
    const first = buf[start];
    if (first !== 0x7b && first !== 0x5b) {
        const valEnd = scanValueEndBounded(buf, start, end, -1);
        return { value: JSON.parse(buf.subarray(start, valEnd).toString("utf8")), next: valEnd };
    }
    const fastEnd = scanValueEndBounded(buf, start, end, SUBTREE_NATIVE_BYTES);
    if (fastEnd >= 0) {
        return { value: JSON.parse(buf.subarray(start, fastEnd).toString("utf8")), next: fastEnd };
    }
    if (first === 0x7b) { // '{'
        const obj: Record<string, unknown> = {};
        let cur = skipWs(buf, start + 1, end);
        if (cur < end && buf[cur] === 0x7d) return { value: obj, next: cur + 1 };
        while (cur < end) {
            if (buf[cur] !== 0x22) throw new SyntaxError(`Expected property name in JSON at byte ${cur}`);
            const keyEnd = scanStringEnd(buf, cur, end);
            const key = JSON.parse(buf.subarray(cur, keyEnd).toString("utf8")) as string;
            cur = skipWs(buf, keyEnd, end);
            if (cur >= end || buf[cur] !== 0x3a) throw new SyntaxError(`Expected ':' after property name at byte ${cur}`);
            const parsed = parseValueAt(buf, cur + 1, end);
            obj[key] = parsed.value;
            cur = skipWs(buf, parsed.next, end);
            if (cur < end && buf[cur] === 0x2c) {
                cur = skipWs(buf, cur + 1, end);
                continue;
            }
            if (cur < end && buf[cur] === 0x7d) return { value: obj, next: cur + 1 };
            throw new SyntaxError(`Expected ',' or '}' in JSON object at byte ${cur}`);
        }
        throw new SyntaxError("Unterminated JSON object");
    }
    // '['
    const arr: unknown[] = [];
    let cur = skipWs(buf, start + 1, end);
    if (cur < end && buf[cur] === 0x5d) return { value: arr, next: cur + 1 };
    while (cur < end) {
        const parsed = parseValueAt(buf, cur, end);
        arr.push(parsed.value);
        cur = skipWs(buf, parsed.next, end);
        if (cur < end && buf[cur] === 0x2c) {
            cur = skipWs(buf, cur + 1, end);
            continue;
        }
        if (cur < end && buf[cur] === 0x5d) return { value: arr, next: cur + 1 };
        throw new SyntaxError(`Expected ',' or ']' in JSON array at byte ${cur}`);
    }
    throw new SyntaxError("Unterminated JSON array");
}

/** Parse a UTF-8 JSON Buffer of arbitrary size (including > 512 MiB / > 0x1fffffe8 bytes)
 *  without ever creating a monolithic JS string exceeding V8's string length limit. */
export function parseJsonBuffer(buf: Buffer, thresholdBytes = SAFE_WHOLE_STRING_BYTES): unknown {
    if (buf.length <= thresholdBytes) {
        return JSON.parse(buf.toString("utf8"));
    }
    const { value, next } = parseValueAt(buf, 0, buf.length);
    const trailing = skipWs(buf, next, buf.length);
    if (trailing !== buf.length) {
        throw new SyntaxError(`Unexpected trailing content in JSON at byte ${trailing}`);
    }
    return value;
}

/** Zero-allocation UTF-8 JSON byte estimator. Walks the JS object graph without
 *  materializing a monolithic JSON string. */
export function estimateJsonBytes(value: unknown): number {
    let total = 0;
    const stack: unknown[] = [value];
    while (stack.length > 0) {
        const cur = stack.pop();
        if (cur === null || cur === undefined) {
            total += 4;
        } else if (typeof cur === "string") {
            total += Buffer.byteLength(cur, "utf8") + 2;
        } else if (typeof cur === "number") {
            total += 8;
        } else if (typeof cur === "boolean") {
            total += cur ? 4 : 5;
        } else if (Array.isArray(cur)) {
            total += 2 + Math.max(0, cur.length - 1);
            for (let i = cur.length - 1; i >= 0; i--) stack.push(cur[i]);
        } else if (typeof cur === "object") {
            const entries = Object.entries(cur as Record<string, unknown>);
            total += 2;
            for (let i = entries.length - 1; i >= 0; i--) {
                const [k, v] = entries[i];
                if (v === undefined) continue;
                total += Buffer.byteLength(k, "utf8") + 4; // "k":,
                stack.push(v);
            }
        }
    }
    return total;
}

const COMMA_BUF = Buffer.from(",");
const COLON_BUF = Buffer.from(":");
const LBRACE_BUF = Buffer.from("{");
const RBRACE_BUF = Buffer.from("}");
const LBRACKET_BUF = Buffer.from("[");
const RBRACKET_BUF = Buffer.from("]");
const NULL_BUF = Buffer.from("null");

function emitJsonChunks(value: unknown, chunks: Buffer[]): void {
    if (value === null || value === undefined || typeof value !== "object") {
        const s = JSON.stringify(value);
        chunks.push(s === undefined ? NULL_BUF : Buffer.from(s, "utf8"));
        return;
    }
    const est = estimateJsonBytes(value);
    if (est <= SUBTREE_NATIVE_BYTES) {
        chunks.push(Buffer.from(JSON.stringify(value) ?? "null", "utf8"));
        return;
    }
    if (Array.isArray(value)) {
        chunks.push(LBRACKET_BUF);
        for (let i = 0; i < value.length; i++) {
            if (i > 0) chunks.push(COMMA_BUF);
            const item = value[i];
            if (item === undefined || typeof item === "function" || typeof item === "symbol") {
                chunks.push(NULL_BUF);
            } else {
                emitJsonChunks(item, chunks);
            }
        }
        chunks.push(RBRACKET_BUF);
        return;
    }
    chunks.push(LBRACE_BUF);
    let first = true;
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (v === undefined || typeof v === "function" || typeof v === "symbol") continue;
        if (!first) chunks.push(COMMA_BUF);
        first = false;
        chunks.push(Buffer.from(JSON.stringify(k), "utf8"));
        chunks.push(COLON_BUF);
        emitJsonChunks(v, chunks);
    }
    chunks.push(RBRACE_BUF);
}

/** Serialize an arbitrarily large JS value (including > 512 MiB) to a UTF-8 Buffer
 *  without ever creating a monolithic JS string exceeding V8's string limit. */
export function serializeJsonToBuffer(value: unknown, thresholdBytes = 128 * 1024 * 1024): Buffer {
    if (estimateJsonBytes(value) <= thresholdBytes) {
        return Buffer.from(JSON.stringify(value) ?? "null", "utf8");
    }
    const chunks: Buffer[] = [];
    emitJsonChunks(value, chunks);
    return Buffer.concat(chunks);
}

/** Serialize an outbound request body to a string when safely under V8's string
 *  limit, or to a UTF-8 Buffer when > SAFE_WHOLE_STRING_BYTES. */
export function serializeBodySafe(value: unknown): string | Buffer {
    return estimateJsonBytes(value) > SAFE_WHOLE_STRING_BYTES
        ? serializeJsonToBuffer(value)
        : (JSON.stringify(value) ?? "null");
}

/** Parse either a JS string or UTF-8 Buffer JSON body safely past V8's string limit. */
export function parseJsonBodySafe(body: string | Buffer): unknown {
    return typeof body === "string" ? JSON.parse(body) : parseJsonBuffer(body);
}

/** Byte/string equality without ever converting a >512 MiB Buffer into a JS string. */
export function bodiesEqual(a: string | Buffer, b: string | Buffer): boolean {
    if (typeof a === "string" && typeof b === "string") return a === b;
    const ba = typeof a === "string" ? Buffer.from(a, "utf8") : a;
    const bb = typeof b === "string" ? Buffer.from(b, "utf8") : b;
    return ba.length === bb.length && ba.equals(bb);
}

/** Stable string key for dedup maps that never throws RangeError past V8's
 *  0x1fffffe8 string limit: uses JSON.stringify under SAFE_WHOLE_STRING_BYTES,
 *  and a streaming SHA-256 digest of chunked JSON bytes otherwise. */
export function safeJsonKey(value: unknown): string {
    if (estimateJsonBytes(value) <= SAFE_WHOLE_STRING_BYTES) {
        return JSON.stringify(value) ?? "null";
    }
    const chunks: Buffer[] = [];
    emitJsonChunks(value, chunks);
    const hash = createHash("sha256");
    let bytes = 0;
    for (const c of chunks) {
        hash.update(c);
        bytes += c.length;
    }
    return `bili-large-json-sha256:${bytes}:${hash.digest("hex")}`;
}
