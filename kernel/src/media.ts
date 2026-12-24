/**
 * Unified Media Projection & Mass Seam (`kernel/src/media.ts`).
 *
 * Single source of truth for inspecting media payloads across every wire
 * sidecar layout (Responses `rawResponseImagePart` / `rawResponsesItem`,
 * Anthropic `rawAnthropicBlock`, OpenAI `rawOpenaiContent` /
 * `rawOpenaiContentParts`, Google `rawGoogleParts`, and legacy singular
 * `imageBase64`).
 *
 * Design invariants:
 *  - Pure kernel core module: imports nothing from `src/wire/` (structural
 *    sidecar view only).
 *  - `countMessageTokens` (`tokenize.ts`) is NEVER altered: `k̂` text
 *    calibration (#1843 L1 / #2558) remains pure text+thinking. Callers that
 *    need image-aware compression thresholds and savings credit use
 *    `effectiveMessageTokens` and `effectiveMessageChars` from this module.
 *  - Plain-text messages exit in O(1) without allocating arrays or decoding
 *    base64.
 */

import type { CoreMessage } from "./types.js";
import { countMessageTokens } from "./tokenize.js";

export type ImageMediaSource =
  | "response-part"
  | "anthropic-block"
  | "anthropic-tool-result"
  | "responses-item"
  | "google-part"
  | "openai-part"
  | "openai-parts"
  | "bare-sidecar";

export interface ImageMediaItem {
  readonly kind: "inline" | "ref" | "opaque";
  readonly source: ImageMediaSource;
  readonly mediaType?: string;
  readonly base64?: string;
  /** Decoded byte length of inline base64 payload. */
  readonly bytes?: number;
  /** Non-data URL, file_id, or fileUri re-access handle. */
  readonly ref?: string;
  /** Human-readable fallback label for unknown non-text opaque parts. */
  readonly opaqueLabel?: string;
}

export interface MessageMediaMass {
  readonly count: number;
  readonly tokens: number;
  readonly chars: number;
  readonly inlineBytes: number;
}

interface MediaSidecarView {
  imagePart?: boolean;
  imageBase64?: string;
  imageMediaType?: string;
  rawResponseImagePart?: unknown;
  rawAnthropicBlock?: unknown;
  rawAnthropicMessage?: unknown;
  rawOpenaiContent?: unknown;
  rawOpenaiContentParts?: unknown[];
  rawOpenaiMessage?: unknown;
  rawResponsesItem?: unknown;
  rawGoogleParts?: unknown[];
}

function asObj(v: unknown): Record<string, unknown> | undefined {
  return typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;
}

/** Inline data-URL matcher (supports optional extra parameters and multiline
 *  base64 payloads). */
export function isInlineDataUrl(u: unknown): boolean {
  return typeof u === "string" && /^data:[^;,]+(?:;[^;,]*)*(?:;base64)?,[\s\S]+$/i.test(u);
}

/** Parse a `data:` URL into `{ mediaType, base64 }`. Tolerates extra RFC 2397
 *  parameters (e.g. `;charset=...`) and embedded newlines in base64 data. */
export function parseInlineDataUrl(
  url: unknown,
): { mediaType: string; base64: string } | undefined {
  if (typeof url !== "string") return undefined;
  const m = /^data:([^;,]+)(?:;[^;,]*)*?(?:;base64)?,([\s\S]+)$/i.exec(url);
  if (!m) return undefined;
  return { mediaType: m[1]!.trim(), base64: m[2]! };
}

/** Exact decoded byte count of a base64 string without allocating a Buffer. */
export function decodedBase64Bytes(b64: string): number {
  const len = b64.length;
  if (len === 0) return 0;
  const pad = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor(len / 4) * 3 - pad);
}

function opaqueLabelOf(part: Record<string, unknown>): string {
  const t = typeof part.type === "string" ? part.type : "media";
  let kb = 1;
  try {
    kb = Math.max(1, Math.round(JSON.stringify(part).length / 1024));
  } catch {
    kb = 1;
  }
  return `${t} ~${kb}KB`;
}

function imageUrlStringOf(v: unknown): string | undefined {
  if (typeof v === "string") return v;
  const o = asObj(v);
  if (o && typeof o.url === "string") return o.url;
  return undefined;
}

function pushUrlOrFilePart(
  out: ImageMediaItem[],
  source: ImageMediaSource,
  part: Record<string, unknown>,
  urlVal: unknown,
  fileIdVal?: unknown,
): void {
  const url = imageUrlStringOf(urlVal);
  if (typeof url === "string" && url.length > 0) {
    const parsed = parseInlineDataUrl(url);
    if (parsed) {
      out.push({
        kind: "inline",
        source,
        mediaType: parsed.mediaType,
        base64: parsed.base64,
        bytes: decodedBase64Bytes(parsed.base64),
      });
      return;
    }
    out.push({ kind: "ref", source, ref: url });
    return;
  }
  if (typeof fileIdVal === "string" && fileIdVal.length > 0) {
    out.push({ kind: "ref", source, ref: fileIdVal });
    return;
  }
  out.push({ kind: "opaque", source, opaqueLabel: opaqueLabelOf(part) });
}

function pushAnthropicImageBlock(
  out: ImageMediaItem[],
  source: "anthropic-block" | "anthropic-tool-result",
  block: Record<string, unknown>,
): void {
  const src = asObj(block.source);
  const mediaType =
    src && typeof src.media_type === "string" ? src.media_type : undefined;
  if (src) {
    if (src.type === "base64" && typeof src.data === "string") {
      out.push({
        kind: "inline",
        source,
        mediaType: mediaType ?? "image/png",
        base64: src.data,
        bytes: decodedBase64Bytes(src.data),
      });
      return;
    }
    if (src.type === "url" && typeof src.url === "string" && src.url.length > 0) {
      const parsed = parseInlineDataUrl(src.url);
      if (parsed) {
        out.push({
          kind: "inline",
          source,
          mediaType: parsed.mediaType || mediaType || "image/png",
          base64: parsed.base64,
          bytes: decodedBase64Bytes(parsed.base64),
        });
        return;
      }
      out.push({ kind: "ref", source, mediaType, ref: src.url });
      return;
    }
  }
  out.push({ kind: "opaque", source, mediaType, opaqueLabel: opaqueLabelOf(block) });
}

/** Single-seam media extractor over any CoreMessage / BiliMessage across all
 *  wire sidecar layouts. Plain-text messages bail out in O(1). */
export function extractImageMedia(msg: CoreMessage): ImageMediaItem[] {
  const m = msg as CoreMessage & MediaSidecarView;

  // Fast O(1) bailout for plain-text messages (~99% of history).
  if (
    m.rawResponseImagePart == null &&
    m.rawAnthropicBlock == null &&
    m.rawResponsesItem == null &&
    m.rawGoogleParts == null &&
    m.rawOpenaiContentParts == null &&
    m.rawOpenaiContent == null &&
    m.imageBase64 == null
  ) {
    return [];
  }

  const out: ImageMediaItem[] = [];

  // 1. Canonical 1x split Responses image part (preferred over parent rawResponsesItem).
  const rrip = asObj(m.rawResponseImagePart);
  if (rrip) {
    pushUrlOrFilePart(out, "response-part", rrip, rrip.image_url, rrip.file_id);
    return out;
  }

  // 2. Anthropic block (image, tool_result with nested media, or unknown opaque block).
  const ab = asObj(m.rawAnthropicBlock);
  if (ab) {
    if (ab.type === "image") {
      pushAnthropicImageBlock(out, "anthropic-block", ab);
      return out;
    }
    if (ab.type === "tool_result") {
      if (Array.isArray(ab.content)) {
        for (const b of ab.content) {
          const blk = asObj(b);
          if (!blk || blk.type === "text") continue;
          if (blk.type === "image") {
            pushAnthropicImageBlock(out, "anthropic-tool-result", blk);
          } else {
            out.push({
              kind: "opaque",
              source: "anthropic-tool-result",
              opaqueLabel: opaqueLabelOf(blk),
            });
          }
        }
      }
      return out;
    }
    if (
      typeof ab.type === "string" &&
      ab.type !== "redacted_thinking"
    ) {
      out.push({
        kind: "opaque",
        source: "anthropic-block",
        opaqueLabel: opaqueLabelOf(ab),
      });
      return out;
    }
  }

  // 3. Responses item (merged user items, function_call_output, custom_tool_call_output,
  //    or legacy persisted split image cores carrying rawResponsesItem + imageBase64).
  const ri = asObj(m.rawResponsesItem);
  if (ri) {
    if (m.imagePart === true) {
      // Legacy persisted split core without rawResponseImagePart: never walk
      // sibling parts on the shared parent item (would bind every sibling to
      // every ref). Use its own singular imageBase64 if present.
      if (typeof m.imageBase64 === "string" && m.imageBase64.length > 0) {
        out.push({
          kind: "inline",
          source: "bare-sidecar",
          mediaType: m.imageMediaType ?? "image/png",
          base64: m.imageBase64,
          bytes: decodedBase64Bytes(m.imageBase64),
        });
      } else {
        // Legacy URL-only split core: check if parent has a lone input_image.
        const content = Array.isArray(ri.content)
          ? ri.content.filter((p) => asObj(p)?.type === "input_image")
          : [];
        if (content.length === 1) {
          const only = asObj(content[0])!;
          pushUrlOrFilePart(out, "responses-item", only, only.image_url, only.file_id);
        } else {
          out.push({ kind: "opaque", source: "responses-item", opaqueLabel: "input_image" });
        }
      }
      return out;
    }
    if (ri.type === "input_image") {
      pushUrlOrFilePart(out, "responses-item", ri, ri.image_url, ri.file_id);
      return out;
    }
    for (const key of ["content", "output"] as const) {
      const arr = ri[key];
      if (!Array.isArray(arr)) continue;
      for (const rawPart of arr) {
        const part = asObj(rawPart);
        if (!part || part.type !== "input_image") continue;
        pushUrlOrFilePart(out, "responses-item", part, part.image_url, part.file_id);
      }
    }
    if (out.length > 0) return out;
  }

  // 4. Google/Gemini parts (top-level + nested functionResponse.parts).
  if (Array.isArray(m.rawGoogleParts)) {
    const walkGoogle = (parts: unknown[], nested: boolean): void => {
      for (const rawPart of parts) {
        const part = asObj(rawPart);
        if (!part) continue;
        const inline = asObj(part.inlineData);
        if (inline && typeof inline.data === "string") {
          const mime =
            typeof inline.mimeType === "string" ? inline.mimeType : "image/png";
          // Inside functionResponse.parts, Gemini only strips/indexes image-mime
          // inlineData (non-image PDFs/docs stay untouched in the tool response).
          if (!nested || mime.startsWith("image/")) {
            out.push({
              kind: "inline",
              source: "google-part",
              mediaType: mime,
              base64: inline.data,
              bytes: decodedBase64Bytes(inline.data),
            });
          }
        }
        const fileData = asObj(part.fileData);
        if (fileData) {
          const uri = typeof fileData.fileUri === "string" ? fileData.fileUri : undefined;
          const mime = typeof fileData.mimeType === "string" ? fileData.mimeType : undefined;
          if (uri) {
            const parsed = parseInlineDataUrl(uri);
            if (parsed) {
              out.push({
                kind: "inline",
                source: "google-part",
                mediaType: parsed.mediaType || mime || "image/png",
                base64: parsed.base64,
                bytes: decodedBase64Bytes(parsed.base64),
              });
            } else {
              out.push({ kind: "ref", source: "google-part", mediaType: mime, ref: uri });
            }
          } else {
            out.push({ kind: "opaque", source: "google-part", mediaType: mime, opaqueLabel: opaqueLabelOf(part) });
          }
        }
        if (part.videoMetadata != null) {
          out.push({ kind: "opaque", source: "google-part", opaqueLabel: opaqueLabelOf(part) });
        }
        const fr = asObj(part.functionResponse);
        if (fr && Array.isArray(fr.parts)) walkGoogle(fr.parts, true);
      }
    };
    walkGoogle(m.rawGoogleParts, false);
    if (out.length > 0) return out;
  }

  // 5. OpenAI chat plural sidecar (`rawOpenaiContentParts`).
  if (Array.isArray(m.rawOpenaiContentParts) && m.rawOpenaiContentParts.length > 0) {
    for (const rawPart of m.rawOpenaiContentParts) {
      const part = asObj(rawPart);
      if (!part) continue;
      if (part.type === "text") continue;
      if (part.type === "image_url") {
        pushUrlOrFilePart(out, "openai-parts", part, part.image_url, part.file_id);
      } else if (part.type === "file") {
        const ref =
          typeof part.file_id === "string" && part.file_id.length > 0
            ? part.file_id
            : typeof part.url === "string" && part.url.length > 0
              ? part.url
              : undefined;
        if (ref) out.push({ kind: "ref", source: "openai-parts", ref });
        else out.push({ kind: "opaque", source: "openai-parts", opaqueLabel: opaqueLabelOf(part) });
      } else {
        out.push({ kind: "opaque", source: "openai-parts", opaqueLabel: opaqueLabelOf(part) });
      }
    }
    if (out.length > 0) return out;
  }

  // 6. OpenAI chat singular sidecar (`rawOpenaiContent`).
  // Legacy developer-role message objects (`{ role: "developer", content }`, no `type`)
  // are NOT media parts.
  const roc = asObj(m.rawOpenaiContent);
  if (roc && !(typeof roc.role === "string" && roc.type === undefined)) {
    if (roc.type === "image_url") {
      pushUrlOrFilePart(out, "openai-part", roc, roc.image_url, roc.file_id);
      return out;
    }
    if (roc.type === "file") {
      const ref =
        typeof roc.file_id === "string" && roc.file_id.length > 0
          ? roc.file_id
          : typeof roc.url === "string" && roc.url.length > 0
            ? roc.url
            : undefined;
      if (ref) out.push({ kind: "ref", source: "openai-part", ref });
      else out.push({ kind: "opaque", source: "openai-part", opaqueLabel: opaqueLabelOf(roc) });
      return out;
    }
    if (roc.type !== "text") {
      out.push({ kind: "opaque", source: "openai-part", opaqueLabel: opaqueLabelOf(roc) });
      return out;
    }
  }

  // 7. Legacy singular `imageBase64` fallback (only when no structured sidecar yielded items).
  if (typeof m.imageBase64 === "string" && m.imageBase64.length > 0) {
    out.push({
      kind: "inline",
      source: "bare-sidecar",
      ...(typeof m.imageMediaType === "string" ? { mediaType: m.imageMediaType } : {}),
      base64: m.imageBase64,
      bytes: decodedBase64Bytes(m.imageBase64),
    });
  }

  return out;
}

/** First inline image (base64 + mediaType) carried by any sidecar on `msg`.
 *  Used by wire codecs for lossless cross-lane rendering without duplicating
 *  `imageBase64` on every split core. */
export function firstInlineImage(
  msg: CoreMessage,
): { mediaType: string; base64: string } | undefined {
  for (const item of extractImageMedia(msg)) {
    if (item.kind === "inline" && item.base64) {
      return { mediaType: item.mediaType ?? "image/png", base64: item.base64 };
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Fast header-only dimension decoder + vision tile token estimator
// (self-contained in kernel, mirroring src/image-tokens.ts pixelTileEstimate).
// ---------------------------------------------------------------------------

type ImageDims = { w: number; h: number };

function decodeBase64Prefix(b64: string, maxChars: number): Uint8Array {
  const slice = b64.slice(0, maxChars).replace(/\s+/g, "");
  const alignedLen = slice.length - (slice.length % 4);
  if (alignedLen <= 0) return new Uint8Array(0);
  if (typeof Buffer !== "undefined") {
    return Buffer.from(slice.slice(0, alignedLen), "base64");
  }
  const bin = atob(slice.slice(0, alignedLen));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function u16be(b: Uint8Array, o: number): number {
  return (b[o]! << 8) | b[o + 1]!;
}
function u16le(b: Uint8Array, o: number): number {
  return b[o]! | (b[o + 1]! << 8);
}
function u32be(b: Uint8Array, o: number): number {
  return ((b[o]! << 24) | (b[o + 1]! << 16) | (b[o + 2]! << 8) | b[o + 3]!) >>> 0;
}
function u32le(b: Uint8Array, o: number): number {
  return (b[o]! | (b[o + 1]! << 8) | (b[o + 2]! << 16) | (b[o + 3]! << 24)) >>> 0;
}

function parseImageDims(b64: string): ImageDims | undefined {
  const head = decodeBase64Prefix(b64, 64);
  if (head.length < 10) return undefined;
  // PNG
  if (
    head.length >= 24 &&
    head[0] === 0x89 &&
    head[1] === 0x50 &&
    head[2] === 0x4e &&
    head[3] === 0x47
  ) {
    const w = u32be(head, 16);
    const h = u32be(head, 20);
    return w > 0 && h > 0 ? { w, h } : undefined;
  }
  // GIF
  if (head[0] === 0x47 && head[1] === 0x49 && head[2] === 0x46) {
    const w = u16le(head, 6);
    const h = u16le(head, 8);
    return w > 0 && h > 0 ? { w, h } : undefined;
  }
  // BMP
  if (head.length >= 26 && head[0] === 0x42 && head[1] === 0x4d) {
    const hdr = u32le(head, 14);
    if (hdr === 12) {
      const w = u16le(head, 18);
      const h = u16le(head, 20);
      return w > 0 && h > 0 ? { w, h } : undefined;
    }
    if (hdr >= 40) {
      const w = u32le(head, 18) | 0;
      const h = Math.abs(u32le(head, 22) | 0);
      return w > 0 && h > 0 ? { w, h } : undefined;
    }
  }
  // WebP
  if (
    head.length >= 30 &&
    head[0] === 0x52 && head[1] === 0x49 && head[2] === 0x46 && head[3] === 0x46 &&
    head[8] === 0x57 && head[9] === 0x45 && head[10] === 0x42 && head[11] === 0x50
  ) {
    const c12 = head[12], c13 = head[13], c14 = head[14], c15 = head[15];
    if (c12 === 0x56 && c13 === 0x50 && c14 === 0x38 && c15 === 0x20) {
      if (head[23] === 0x9d && head[24] === 0x01 && head[25] === 0x2a) {
        const w = u16le(head, 26) & 0x3fff;
        const h = u16le(head, 28) & 0x3fff;
        return w > 0 && h > 0 ? { w, h } : undefined;
      }
    } else if (c12 === 0x56 && c13 === 0x50 && c14 === 0x38 && c15 === 0x4c) {
      if (head[20] === 0x2f) {
        const w = (((head[22]! & 0x3f) << 8) | head[21]!) + 1;
        const h = (((head[24]! & 0x0f) << 10) | (head[23]! << 2) | ((head[22]! & 0xc0) >> 6)) + 1;
        return w > 0 && h > 0 ? { w, h } : undefined;
      }
    } else if (c12 === 0x56 && c13 === 0x50 && c14 === 0x38 && c15 === 0x58) {
      const w = (head[24]! | (head[25]! << 8) | (head[26]! << 16)) + 1;
      const h = (head[27]! | (head[28]! << 8) | (head[29]! << 16)) + 1;
      return w > 0 && h > 0 ? { w, h } : undefined;
    }
  }
  // JPEG
  if (head[0] === 0xff && head[1] === 0xd8) {
    const buf = decodeBase64Prefix(b64, 65_536);
    let off = 2;
    while (off + 4 <= buf.length) {
      if (buf[off] !== 0xff) { off++; continue; }
      const marker = buf[off + 1]!;
      if (marker === 0xff) { off++; continue; }
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) {
        off += 2;
        continue;
      }
      if (marker === 0xda) break;
      const segLen = u16be(buf, off + 2);
      if (segLen < 2) break;
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        if (off + 9 > buf.length) break;
        const h = u16be(buf, off + 5);
        const w = u16be(buf, off + 7);
        return w > 0 && h > 0 ? { w, h } : undefined;
      }
      off += 2 + segLen;
    }
  }
  return undefined;
}

const TILE_EDGE = 512;
const TILE_SHORT_SIDE = 768;
const TILE_MAX_EDGE = 2048;
const FALLBACK_IMAGE_TOKENS = 1105;

function pixelTileTokens(w: number, h: number): number {
  let sw = w;
  let sh = h;
  const shortSide = Math.min(sw, sh);
  if (shortSide > 0 && shortSide < TILE_SHORT_SIDE) {
    const s = TILE_SHORT_SIDE / shortSide;
    sw *= s;
    sh *= s;
  }
  const longSide = Math.max(sw, sh);
  if (longSide > TILE_MAX_EDGE) {
    const s = TILE_MAX_EDGE / longSide;
    sw *= s;
    sh *= s;
  }
  const tiles = Math.ceil(sw / TILE_EDGE) * Math.ceil(sh / TILE_EDGE);
  return 85 + 170 * tiles;
}

const ZERO_MEDIA_MASS: MessageMediaMass = {
  count: 0,
  tokens: 0,
  chars: 0,
  inlineBytes: 0,
};

/** Estimate the vision-token, equivalent-char, and inline-byte mass of media
 *  payloads carried by `msg`. Returns a shared zero singleton in O(1) for
 *  plain-text messages. */
export function estimateMessageMediaMass(msg: CoreMessage): MessageMediaMass {
  const items = extractImageMedia(msg);
  if (items.length === 0) return ZERO_MEDIA_MASS;
  let tokens = 0;
  let inlineBytes = 0;
  for (const item of items) {
    if (item.kind === "inline" && item.base64) {
      const bytes = item.bytes ?? decodedBase64Bytes(item.base64);
      inlineBytes += bytes;
      const dims = parseImageDims(item.base64);
      tokens += dims ? pixelTileTokens(dims.w, dims.h) : FALLBACK_IMAGE_TOKENS;
    } else {
      tokens += FALLBACK_IMAGE_TOKENS;
    }
  }
  return {
    count: items.length,
    tokens,
    chars: tokens * 4,
    inlineBytes,
  };
}

/** Compression-aware token count of a message (text+thinking + estimated vision
 *  media tokens). Kept separate from `countMessageTokens` so `k̂` text
 *  calibration (#1843 L1 / #2558) never double-counts image pixels. */
export function effectiveMessageTokens(
  msg: CoreMessage,
  countText?: (text: string) => number,
): number {
  return countMessageTokens(msg, countText) + estimateMessageMediaMass(msg).tokens;
}

/** Compression-aware char mass of a message (text length + 4x vision media
 *  tokens). Used by `buildCompressibleRanges`, `minCompressRange`, and
 *  no-viable checks so screenshot-heavy turns fold cleanly. */
export function effectiveMessageChars(msg: CoreMessage): number {
  return (msg.text ?? "").length + estimateMessageMediaMass(msg).chars;
}

// ---------------------------------------------------------------------------
// Mid-history system/developer plain-text classification (#3992/#4166 + Codex)
// ---------------------------------------------------------------------------

/** Benign envelope metadata keys carried by Codex / Responses API mid-history
 *  `role: "developer"` plain-text messages (e.g. `<command_sessions>`,
 *  `<context_mode_recall>`, `<skills_instructions>`). These carry harness
 *  provenance / wire item metadata only — never tool declarations or control-
 *  plane directives (`tools`, `output_config`, `attachments`, etc. stay
 *  strictly rejected and protected). */
const BENIGN_RESPONSES_SYSTEM_KEYS = new Set([
  "type",
  "role",
  "content",
  "id",
  "status",
  "phase",
  "internal_chat_message_metadata_passthrough",
]);

function isBenignResponsesItemMetadata(v: unknown): boolean {
  if (v === undefined || v === null) return true;
  const o = asObj(v);
  if (!o) return false;
  return Object.keys(o).every((k) => k === "turn_id" && typeof o[k] === "string");
}

function isBenignResponsesTextPart(part: unknown): boolean {
  const o = asObj(part);
  if (!o) return false;
  if (o.type !== "input_text" && o.type !== "output_text") return false;
  if (typeof o.text !== "string") return false;
  for (const k of Object.keys(o)) {
    if (k === "type" || k === "text") continue;
    if (k === "annotations" || k === "logprobs") {
      const v = o[k];
      if (v === null || v === undefined || (Array.isArray(v) && v.length === 0)) continue;
      return false;
    }
    return false;
  }
  return true;
}

/** True when a mid-history system/developer wire item holds ONLY plain text
 *  (plus known benign transport/provenance metadata) so folding loses no
 *  control-plane declarations (`tools`, `output_config`, attachments, etc.). */
export function isPlainTextMidHistorySystemItem(
  raw: unknown,
  wire: "responses" | "anthropic" | "openai",
): boolean {
  const m = asObj(raw);
  if (!m) return false;
  if (wire === "responses") {
    if (
      Object.keys(m).some((k) =>
        k === "metadata"
          ? !isBenignResponsesItemMetadata(m.metadata)
          : !BENIGN_RESPONSES_SYSTEM_KEYS.has(k),
      )
    ) {
      return false;
    }
    if (typeof m.content === "string") return true;
    return (
      Array.isArray(m.content) &&
      m.content.length > 0 &&
      m.content.every(isBenignResponsesTextPart)
    );
  }
  // Anthropic / OpenAI chat: strict role + content keys, string or text blocks.
  if (Object.keys(m).some((k) => k !== "role" && k !== "content")) return false;
  if (typeof m.content === "string") return true;
  return (
    Array.isArray(m.content) &&
    m.content.length > 0 &&
    m.content.every((b) => {
      const o = asObj(b);
      return (
        o?.type === "text" &&
        Object.keys(o).every(
          (k) => k === "type" || k === "text" || k === "cache_control",
        )
      );
    })
  );
}
