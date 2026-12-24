/**
 * #4390: identity helpers for the unified store.
 *
 * The messages table carries TWO hashes with different jobs:
 *  - content_hash: the CAS key of the stored bytes (byte-faithful, includes
 *    sidecars; putContent refcounts by it). NEVER migrates.
 *  - identity: the cross-save JOIN key ("is this the message I already
 *    know?"). Its input STRIPS position metadata — m.id itself and the
 *    wireIndex the wire codecs stamp on every parse — because those change
 *    when the client truncates/edits ANYWHERE in the resent history while
 *    the message's logical content does not (#4390 D4-1: one head-truncation
 *    used to re-mint the whole surviving generation: new hashes, new seqs,
 *    block interval bounds built on sand).
 *
 * Same identity ⇒ same logical message ⇒ same row, same seq. A re-arrival
 * with different bytes but the same identity (sidecar drift, a stale
 * wireIndex after a head truncation, external CAS corruption) is healed by
 * the FULL ingest path, which adopts the fresher bytes at the SAME seq —
 * the parity oracle must observe the authoritative view again (#4390
 * review); the append-only delta path never rewrites stored rows. A real
 * edit changes the content-derived id and therefore the identity.
 */
import { createHash } from "node:crypto";

function sha256Hex(bytes: string | Buffer): string {
    return createHash("sha256").update(bytes).digest("hex");
}

/**
 * Media payloads below this size ride inline even inside raw sidecars —
 * splitting them costs a CAS row + a join for a few hundred bytes (#4069).
 */
const MIN_MEDIA_URL_SPLIT_BYTES = 2048;
/** data:<mime>;base64,<payload> with the payload swapped for its CAS hash. */
const MEDIA_URL_MARKER_RE = new RegExp(
    `data:([a-zA-Z0-9.+\\/-]+);base64,([A-Za-z0-9+/=]{${MIN_MEDIA_URL_SPLIT_BYTES},})`,
    "g",
);

export function splitMediaContent(content: string): { content: string; hash: string; media: { hash: string; bytes: string }[] } {
    const media: { hash: string; bytes: string }[] = [];
    let split = content;
    if (content.includes("\"imageBase64\"")) {
        let parsed: { imageBase64?: unknown };
        try {
            parsed = JSON.parse(content) as { imageBase64?: unknown };
        } catch {
            parsed = undefined as unknown as { imageBase64?: unknown };
        }
        if (parsed) {
            const bytes = parsed.imageBase64;
            if (typeof bytes === "string" && bytes.length > 0) {
                const mediaHash = sha256Hex(bytes);
                parsed.imageBase64 = { $media: mediaHash };
                split = JSON.stringify(parsed);
                media.push({ hash: mediaHash, bytes });
            }
        }
    }
    // #4069: raw wire sidecars (rawOpenaiContent / rawOpenaiContentParts /
    // rawResponsesItem / rawGoogleParts, …) carry the ORIGINAL part verbatim —
    // for image parts that means the same base64 payload a second time, as a
    // data URL. Swap every sufficiently large payload for its CAS hash, mime
    // prefix and JSON structure untouched, so hydration is byte-identical.
    if (split.includes(";base64,")) {
        const byHash = new Map(media.map((m) => [m.hash, m.bytes]));
        split = split.replace(MEDIA_URL_MARKER_RE, (_all: string, mime: string, payload: string) => {
            const mediaHash = sha256Hex(payload);
            if (!byHash.has(mediaHash)) {
                byHash.set(mediaHash, payload);
                media.push({ hash: mediaHash, bytes: payload });
            }
            return `data:${mime};base64,{$media:${mediaHash}}`;
        });
    }
    return { content: split, hash: sha256Hex(split), media };
}

/** Strip the position/identity metadata from a serialized CoreMessage.
 *  JSON.parse preserves key insertion order, so the stripped serialization
 *  is deterministic for the same object shape. ledgerSeq is stripped for
 *  the same reason as wireIndex: it is a POSITION stamp the server adds
 *  late (#4316 PR2/3 stamps the in-memory canonical during the wrap-up),
 *  not logical content — keeping it would re-mint the row identity on
 *  every turn and re-append the whole view as fresh rows. */
function isPlainObject(v: unknown): v is Record<string, unknown> {
    return v !== null && typeof v === "object" && !Array.isArray(v);
}

/** Normalize volatile client-internal telemetry inside `rawResponsesItem`
 *  that Codex (`codex-rs`) mutates between in-memory turns and `.jsonl`-reloaded
 *  turns without changing wire or logical message semantics:
 *   - `internal_chat_message_metadata_passthrough` (`content_token_count` vs
 *     `content_item_kinds: ["unknown"]` across `.jsonl` reload)
 *   - `metadata.turn_id` (present in memory as `{ turn_id }`, omitted after
 *     `.jsonl` reload; any non-`turn_id` custom metadata keys stay preserved)
 *
 *  Non-mutating and O(1) fast-exit when no volatile field is present. */
export function stripVolatileWireItemMetadata<T>(value: T): T {
    if (!isPlainObject(value)) return value;
    const rawItem = value.rawResponsesItem;
    if (!isPlainObject(rawItem)) return value;
    const hasPassthrough = Object.hasOwn(rawItem, "internal_chat_message_metadata_passthrough");
    const meta = rawItem.metadata;
    const hasMetaObj = isPlainObject(meta);
    const hasVolatileTurnId = hasMetaObj && Object.hasOwn(meta, "turn_id");
    const hasEmptyMeta = hasMetaObj && Object.keys(meta).length === 0;
    if (!hasPassthrough && !hasVolatileTurnId && !hasEmptyMeta) return value;

    const nextRaw: Record<string, unknown> = { ...rawItem };
    if (hasPassthrough) delete nextRaw.internal_chat_message_metadata_passthrough;
    if (hasMetaObj) {
        if (hasVolatileTurnId) {
            const nextMeta: Record<string, unknown> = { ...meta };
            delete nextMeta.turn_id;
            if (Object.keys(nextMeta).length === 0) delete nextRaw.metadata;
            else nextRaw.metadata = nextMeta;
        } else if (hasEmptyMeta) {
            delete nextRaw.metadata;
        }
    }
    return { ...value, rawResponsesItem: nextRaw } as T;
}

function stripVolatileWireItemMetadataInPlace(record: Record<string, unknown>): boolean {
    const rawItem = record.rawResponsesItem;
    if (!isPlainObject(rawItem)) return false;
    let changed = false;
    if (Object.hasOwn(rawItem, "internal_chat_message_metadata_passthrough")) {
        delete rawItem.internal_chat_message_metadata_passthrough;
        changed = true;
    }
    const meta = rawItem.metadata;
    if (isPlainObject(meta)) {
        if (Object.hasOwn(meta, "turn_id")) {
            delete meta.turn_id;
            changed = true;
        }
        if (Object.keys(meta).length === 0) {
            delete rawItem.metadata;
            changed = true;
        }
    }
    return changed;
}

function identityInputOf(raw: string): string {
    let parsed: Record<string, unknown> | null;
    try {
        parsed = JSON.parse(raw) as Record<string, unknown> | null;
    } catch {
        return raw;
    }
    if (!isPlainObject(parsed)) return raw;
    const volatileStripped = stripVolatileWireItemMetadataInPlace(parsed);
    if (!volatileStripped && parsed.id === undefined && parsed.wireIndex === undefined && parsed.ledgerSeq === undefined) {
        return raw;
    }
    delete parsed.id;
    delete parsed.wireIndex;
    delete parsed.ledgerSeq;
    return JSON.stringify(parsed);
}

/** Identity from a STORED content column (already media-split; may still
 *  carry id/wireIndex from pre-#4390 bytes). Strip and media-split
 *  commute, so this equals the identity the live intern pass computes for
 *  the same message — the migration backfill and the direct-caller
 *  fallbacks in store.ts rely on that equivalence. */
export function identityOfStoredContent(content: string): string {
    return sha256Hex(identityInputOf(content));
}
