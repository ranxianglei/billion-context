import * as zlib from "node:zlib";
import { Decompress as ZstdWasmDecompress } from "fzstd";
import type { StateStoreCodec } from "acp-kernel/persist";

/**
 * Session-file storage encoding at rest: zstd compression (#1080), applied
 * around every StateStore write/read.
 *
 * ENCRYPTION IS RETIRED (#9272). Envelope encryption (BILIENC1, AES-256-GCM)
 * shipped together with the legacy (pure-JSON) storage lane and is gone with
 * it: the SQLite unified index is the store of record and has never been
 * encrypted, and the JSON envelope is now a derived dual-write copy. A
 * BILI_ENCRYPTION_KEY in the environment refuses the store at construction
 * (see persist.ts) rather than silently forcing a JSON-only posture. Old
 * BILIENC1 files are detected on read and rejected loudly with migration
 * guidance — never skipped as silent garbage.
 *
 * COMPRESSION (#1080, owner decision): session JSON is zstd-compressed only
 * when opted in (BILI_PERSIST_ZSTD=1/true); the default stays plain JSON for
 * recoverability and downgrade safety. Clients and tools never see the
 * on-disk format — the store decodes transparently and `bili export` renders
 * plaintext.
 *
 * FORMATS (v1):
 *   compressed (BILIZSTD1):
 *     offset 0..8    magic "BILIZSTD1"
 *     offset 9       format version (0x01)
 *     offset 10      body mode (0x00 raw, 0x01 zstd)
 *     offset 11..    body (JSON or zstd stream)
 *
 * node:zlib gained zstd in Node 22.15; on older runtimes the writer falls
 * back to a raw body and the reader uses the bundled fzstd WASM decoder, so a
 * file written by any supported version reads back on every supported one.
 */

export const ENCRYPT_MAGIC = Buffer.from("BILIENC1", "utf8");
export const ZSTD_MAGIC = Buffer.from("BILIZSTD1", "utf8");
const FORMAT_VERSION = 0x01;
const MODE_RAW = 0x00;
const MODE_ZSTD = 0x01;
const PLAIN_HEADER_LEN = ZSTD_MAGIC.length + 2;

let zstdOverride: false | null = null;

/** Test hook: simulate runtimes without native zstd (pre-Node-22.15). Can
 *  only claim ABSENCE, never presence — encoding then falls back to a raw
 *  body and decoding uses the WASM path. */
export function _setZstdAvailableForTest(v: false | null): void {
    zstdOverride = v;
}

function zstdAvailable(): boolean {
    if (zstdOverride === false) return false;
    return typeof zlib.zstdCompressSync === "function" && typeof zlib.zstdDecompressSync === "function";
}

/** Decompress a zstd-mode body: native node:zlib when present, otherwise the
 *  bundled fzstd WASM decoder — keeps newer-runtime files readable on older
 *  ones (#1080). */
function inflateZstd(body: Buffer): Buffer {
    if (zstdAvailable()) return zlib.zstdDecompressSync(body);
    const chunks: Buffer[] = [];
    new ZstdWasmDecompress((chunk) => chunks.push(Buffer.from(chunk))).push(body, true);
    return Buffer.concat(chunks);
}

interface StorageCodecOptions {
    /** zstd-compress bodies (#1080, default false) — the mode byte records
     *  it, so a framed BILIZSTD1 file always says whether its body is raw or
     *  compressed. */
    compress?: boolean;
}

/** Build the StateStore codec for session files, or undefined when compression
 *  does not apply (plain JSON on disk). decode() dispatches on magic —
 *  BILIENC1 → retired-encryption error, BILIZSTD1 → zstd/raw, anything else
 *  passes through untouched (legacy plaintext) — so mixed trees load fine
 *  under any codec configuration. A decode failure throws and the kernel store
 *  treats the file as corrupt (warn + skip). */
export function createStorageCodec(opts: StorageCodecOptions = {}): StateStoreCodec | undefined {
    const compress = opts.compress ?? false;
    if (!compress) return undefined;
    return {
        encode(data: string): Buffer {
            const plain = Buffer.from(data, "utf8");
            // Size guard (#1080 review): only frame-and-compress when it
            // actually shrinks the payload. Tiny sessions would otherwise grow
            // by the magic+header overhead, and an uncompressed MODE_RAW body
            // has no reason to be framed: unframed plain JSON maximizes
            // backward compatibility (a downgrade reads it natively).
            const useZstd = compress && zstdAvailable();
            let body = plain;
            let mode = MODE_RAW;
            if (useZstd) {
                const z = zlib.zstdCompressSync(plain);
                if (z.length < plain.length) {
                    body = z;
                    mode = MODE_ZSTD;
                }
            }
            if (mode === MODE_RAW) return plain;
            const header = Buffer.from([FORMAT_VERSION, mode]);
            return Buffer.concat([ZSTD_MAGIC, header, body]);
        },
        decode(buf: Buffer): string {
            if (buf.length >= ENCRYPT_MAGIC.length && buf.subarray(0, ENCRYPT_MAGIC.length).equals(ENCRYPT_MAGIC)) {
                throw new Error(
                    "[storage] session file is BILIENC1-encrypted — envelope encryption was retired together with the legacy storage mode (#9272); this version cannot read it. Decrypt or export the file with an older billion-context release (BILI_ENCRYPTION_KEY set) first",
                );
            }
            if (buf.length >= ZSTD_MAGIC.length && buf.subarray(0, ZSTD_MAGIC.length).equals(ZSTD_MAGIC)) {
                return decompressEnvelope(buf);
            }
            return buf.toString("utf8");
        },
    };
}

function decompressEnvelope(buf: Buffer): string {
    if (buf.length < PLAIN_HEADER_LEN || buf[ZSTD_MAGIC.length] !== FORMAT_VERSION) {
        throw new Error(`[storage] unsupported session file format version ${buf[ZSTD_MAGIC.length]}`);
    }
    const mode = buf[ZSTD_MAGIC.length + 1];
    const body = buf.subarray(PLAIN_HEADER_LEN);
    const plain = mode === MODE_ZSTD ? inflateZstd(body) : body;
    return plain.toString("utf8");
}
