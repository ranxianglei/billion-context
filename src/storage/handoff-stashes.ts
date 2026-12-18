/**
 * Turn-final handoff replies can be several megabytes each, but are replaced
 * every turn. Keeping them in sessions.metadata_json makes every ordinary
 * ingest of that session copy/rewrite the giant row even when the stash is
 * unchanged. SQLite stores the two known stash roots in a side table so a
 * steady-state ingest writes zero stash pages; readers overlay them back onto
 * metadata before producing a view.
 *
 * Only SQLite's non-egress store uses this representation. Egress-mode
 * metadata is already identity-only, and the MySQL backend keeps inline JSON.
 */

export const HANDOFF_STASH_FIELDS = ["handoffReply", "handoffResponse"] as const;

export interface HandoffStashRow {
    field: string;
    valueJson: string;
}

/** Planner-side split of serialized metadata (and its reader-facing result). */
export interface HandoffStashSplit {
    metadataJson: string;
    stashes: HandoffStashRow[];
    parsed: boolean;
}

/**
 * Split the two handoff roots out of a serialized metadata object.
 * `parsed === false` means a candidate key was present but the text was not a
 * JSON object, so it must not be rewritten (nor may existing side rows be
 * deleted on its behalf). Metadata with no candidate key returns early with
 * `parsed: true`, whatever its syntax.
 */
export function splitHandoffStashes(metadataJson: string): HandoffStashSplit {
    // Most sessions never carry either stash: avoid parsing their metadata.
    if (!metadataJson.includes('"handoffReply"') && !metadataJson.includes('"handoffResponse"')) {
        return { metadataJson, stashes: [], parsed: true };
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(metadataJson);
    } catch {
        return { metadataJson, stashes: [], parsed: false };
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { metadataJson, stashes: [], parsed: false };
    }
    const record = parsed as Record<string, unknown>;
    const stashes: HandoffStashRow[] = [];
    for (const field of HANDOFF_STASH_FIELDS) {
        if (!Object.prototype.hasOwnProperty.call(record, field)) continue;
        const valueJson = JSON.stringify(record[field]);
        // JSON.stringify(object) never returns undefined for a property read
        // from JSON.parse, but keep the guard local to the storage boundary.
        if (valueJson === undefined) continue;
        stashes.push({ field, valueJson });
        delete record[field];
    }
    if (stashes.length === 0) return { metadataJson, stashes, parsed: true };
    return { metadataJson: JSON.stringify(record), stashes, parsed: true };
}

/**
 * Prepare a live metadata object for both representations: the canonical full
 * JSON (the plan/MySQL contract) and the SQLite off-row split. The planners
 * already hold the structured metadata, so doing the split here avoids
 * parsing the multi-megabyte serialized text again in every ingest.
 *
 * The full string is materialized lazily: SQLite ingests consume only the
 * split, while MySQL/egress callers still read the exact JSON.stringify()
 * output from `metadataJson` as before. Property order and per-value
 * serialization are identical to JSON.stringify(metadata).
 */
export function prepareHandoffMetadata(metadata: Record<string, unknown>): {
    handoffSplit: HandoffStashSplit;
    getFullMetadataJson(): string;
    setFullMetadataJson(value: string): void;
} {
    const keys = Object.keys(metadata);
    const fields = HANDOFF_STASH_FIELDS as readonly string[];
    if (!keys.some((key) => fields.includes(key))) {
        const metadataJson = JSON.stringify(metadata);
        return {
            handoffSplit: { metadataJson, stashes: [], parsed: true },
            getFullMetadataJson: () => metadataJson,
            setFullMetadataJson: () => { /* immutable fast path: the setter belongs to the caller's row */ },
        };
    }
    const members: string[] = [];
    const rest: string[] = [];
    const stashes: HandoffStashRow[] = [];
    for (const key of keys) {
        const valueJson = JSON.stringify(metadata[key]);
        if (valueJson === undefined) continue; // JSON.stringify omits undefined/function/symbol values
        const member = `${JSON.stringify(key)}:${valueJson}`;
        members.push(member);
        if (fields.includes(key)) stashes.push({ field: key, valueJson });
        else rest.push(member);
    }
    let full: string | undefined;
    return {
        handoffSplit: { metadataJson: `{${rest.join(",")}}`, stashes, parsed: true },
        getFullMetadataJson: () => (full ??= `{${members.join(",")}}`),
        setFullMetadataJson: (value) => { full = value; },
    };
}

/** Overlay side rows on a parsed metadata object (mutation in place). */
function attachHandoffStashes(metadata: unknown, rows: readonly HandoffStashRow[]): void {
    if (rows.length === 0 || metadata === null || typeof metadata !== "object" || Array.isArray(metadata)) return;
    const record = metadata as Record<string, unknown>;
    for (const row of rows) {
        if ((HANDOFF_STASH_FIELDS as readonly string[]).includes(row.field)) {
            record[row.field] = JSON.parse(row.valueJson);
        }
    }
}

/**
 * Rebuild the reader-facing metadata_json from its split columns.
 *
 * The side rows already hold each stash's canonical JSON text, so overlay them
 * as text instead of parsing and re-stringifying multi-megabyte replies on
 * every read. Only the (small) stripped root is parsed, for validation and
 * canonical compact formatting. Output order matches attachHandoffStashes():
 * original keys first, then the restored roots in reader order.
 */
export function hydrateHandoffJson(metadataJson: string, rows: readonly HandoffStashRow[]): string {
    if (rows.length === 0) return metadataJson;
    let parsed: unknown;
    try {
        parsed = JSON.parse(metadataJson);
    } catch {
        return metadataJson;
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return JSON.stringify(parsed);
    const base = JSON.stringify(parsed);
    const additions: string[] = [];
    for (const row of rows) {
        if ((HANDOFF_STASH_FIELDS as readonly string[]).includes(row.field)) {
            additions.push(`${JSON.stringify(row.field)}:${row.valueJson}`);
        }
    }
    if (additions.length === 0) return base;
    return `${base.slice(0, -1)}${base.length > 2 ? "," : ""}${additions.join(",")}}`;
}
