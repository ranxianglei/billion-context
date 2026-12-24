// #781: images ride the wire in BiliMessage sidecars (rawAnthropicBlock /
// rawOpenaiContent(Parts) / rawResponsesItem + imageBase64/imageMediaType),
// invisible to CoreMessage.text — so preflight's renderRange dropped them from
// summary input: openai image-only messages had empty text and were skipped
// entirely, responses dropped image-only items at toCore time, and anthropic
// left only the codec's bare "[image]" literal (no media type, no size). This
// module emits one explicit placeholder per carried image so tier-1 summaries
// record that the folded range contained an image instead of losing it
// silently. Placeholder-only by design: sending real pixels to the
// summarization model costs billed image tokens (#488/#496 territory) and
// fails outright when the configured compress model has no vision support.

import { extractImageMedia, type CoreMessage } from "acp-kernel";
import { decodeImageDims } from "./image-tokens.js";

/** The codec's own placeholder for an anthropic image block (wire/index.js).
 *  renderRange replaces exactly this string with the richer note below. */
export const IMAGE_PLACEHOLDER = "[image]";

interface ImageRef {
    mediaType?: string;
    b64?: string;
    // #3398: non-pixel opaque payload bili forwards verbatim but cannot spill
    // to disk (unknown shape — no known field holds the bytes). The placeholder
    // records type + size so the fold does not lose it silently; there is no
    // decompress({ imageRef }) restore for these.
    label?: string;
}

/** The images this core message carries, in wire order, derived from the
 *  single kernel media projection (`extractImageMedia`). Empty for plain-text
 *  messages (O(1) fast bailout). */
export function messageImages(m: CoreMessage): ImageRef[] {
    const items = extractImageMedia(m);
    if (items.length === 0) return [];
    const out: ImageRef[] = [];
    for (const item of items) {
        if (item.kind === "inline") {
            // Skip non-image Google inlineData parts (e.g. audio/pdf) unless
            // image-typed, preserving historical Google summary-note behavior.
            if (item.source === "google-part" && item.mediaType && !item.mediaType.startsWith("image/")) continue;
            out.push({ ...(item.mediaType !== undefined ? { mediaType: item.mediaType } : {}), b64: item.base64 });
        } else if (item.kind === "ref") {
            if (item.source === "google-part" && item.mediaType && !item.mediaType.startsWith("image/")) continue;
            out.push(item.mediaType !== undefined ? { mediaType: item.mediaType } : {});
        } else if (item.opaqueLabel) {
            out.push({ label: item.opaqueLabel });
        } else {
            out.push({});
        }
    }
    return out;
}

/** One placeholder per carried image: `[image: png 1024x768]`, degrading to
 *  `[image: png]` / `[image]` as detail becomes unavailable. Dimensions come
 *  from decodeImageDims (container-header scan only — no full decode). */
export function imagePlaceholders(m: CoreMessage): string[] {
    return messageImages(m).map((ref) => {
        // #3398: opaque payloads have no pixels to describe — a distinct
        // `[media: …]` marker so readers don't mistake them for restorable images.
        if (ref.label && !ref.b64) return `[media: ${ref.label}]`;
        let note = "";
        if (ref.mediaType) note += ref.mediaType.includes("/") ? ref.mediaType.split("/").pop()! : ref.mediaType;
        if (ref.b64) {
            const dims = decodeImageDims(ref.b64);
            if (dims) note += `${note ? " " : ""}${dims.w}x${dims.h}`;
        }
        return note ? `[image: ${note}]` : IMAGE_PLACEHOLDER;
    });
}

/** #1995: summary-side placeholders with the message's mNNNNN ref appended
 *  (`[image: png 1024x768 · m00042]`). The fold's summary is what SURVIVES —
 *  once the range is compressed the live wire no longer carries these images,
 *  so recording the ref in the summary text is what tells a later turn that
 *  `decompress({ imageRef: "m00042" })` can pull the pixels back (the
 *  #2022 restore channel indexes by exactly this ref). `ref` undefined →
 *  plain placeholders (callers without a ref mapping degrade gracefully). */
export function imagePlaceholdersForSummary(m: CoreMessage, ref: string | undefined): string[] {
    const notes = imagePlaceholders(m);
    if (ref === undefined) return notes;
    return notes.map((n) => `${n.slice(0, -1)} · ${ref}]`);
}
