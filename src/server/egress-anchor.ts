// #9036 egress-plane wire anchor — a rendered-invisible marker that rides at
// the END of every booked server reply and tells the incremental-resend probe
// where the ledger's real last res row is.
//
// Why it exists: the incremental probe's fork anchor used to be the LAST
// value-start `dir="res"` ACP tag, and res tags are minted for TEXT rows only.
// A reply that ends on a tool-call / reasoning part therefore left the anchor
// stuck on the last TEXT row while the ledger had newer rows — every resend
// either 500'd on the stale-anchor guard or (with no text at all) degraded to
// a full re-parse. The anchor is minted from the row save() JUST booked (any
// content type), so the probe can fork at the ledger's real last row.
//
// Properties (all load-bearing):
//  - Rendered invisible: an unknown HTML tag renders as nothing (the same
//    mechanism that makes acp tags invisible); the client does NOT need to
//    know about it (issue #9036 design decision 1).
//  - Echoed, never booked: the client echoes it back in the resent body; bili
//    only uses it to locate the incremental fork point. It never enters the
//    flow table, the ledger, or the kernel (design decision 4 — "只认不入账"),
//    so on the incremental path it can never reach the model: the seed is
//    rebuilt from ledger bytes and the decoded tail starts AFTER the anchor.
//    No stripping mechanism exists or is needed (issue #9036, user's words).
//  - Strict rendered form only: `<bili-anchor rid="N"></bili-anchor>`, with
//    wire-escaped quotes inside JSON string values. A partial, foreign, or
//    quoted-into-content look-alike is plain text; the probe's role/uniqueness
//    gates reject whatever could still mislead it (fail closed, never guess).
//  - No anchor for no rows: a reply that books nothing (interrupted / failed /
//    plane off) mints NO anchor — "有锚 ⟺ 已入账 ⟺ res 走到 save()" (issue
//    #9036 core invariant). The probe then has no fork point and the request
//    takes the full parse — there is NO res-tag fallback (retired, #9051 /
//    rule 0): an interrupted row is never booked, is discarded, and the client
//    re-sends on its next request.

/** A `<bili-anchor>` located in a body source. */
export interface AnchorTag {
    readonly rid: number;
    /** byte/char offset of the `<bili-anchor` start in the body source. */
    readonly pos: number;
}

export const ANCHOR_OPEN = "<bili-anchor";
export const ANCHOR_OPEN_LEN = ANCHOR_OPEN.length;
export const ANCHOR_CLOSE = "</bili-anchor>";
export const ANCHOR_CLOSE_LEN = ANCHOR_CLOSE.length;

/**
 * The rendered attr form: ` rid="N"` (the ONE space between tag name and
 * attr is part of the rendered shape) or its JSON-string-escaped `rid=\"N\"`
 * (the anchor rides inside a JSON text value, so the quotes are escaped on
 * the wire). N is the ledger rid, 1-15 digits. Strict: no other attrs, no
 * whitespace tolerance — renderAnchorTag below is the only producer.
 */
export const ANCHOR_ATTR_RE = /^ rid=\\?"(\d{1,15})\\?"$/;

/**
 * Matches the EXACT rendered anchor form for INBOUND stripping (#9036). The
 * incremental path never decodes the anchor (seed = ledger bytes, tail starts
 * after the anchor element), so this is the full-parse path's counterpart:
 * bodies < 1MiB and every probe miss parse the whole echoed body, and the
 * anchor must not ride into the model context (issue #9036 "到不了模型").
 * Matches ` rid="N"` and the JSON-escaped ` rid=\"N\"` alike; the close tag
 * must be adjacent. Look-alikes (partial / foreign attrs / quoted-into-content
 * fragments) do NOT match and are left byte-intact — the probe's role and
 * uniqueness gates already reject whatever could still mislead it.
 */
export const ANCHOR_TAG_STRIP_RE = /<bili-anchor rid=\\?"\d{1,15}\\?"><\/bili-anchor>/g;

/** Render the anchor tag for ledger row `rid` (the exact wire form). */
export function renderAnchorTag(rid: number): string {
    return `${ANCHOR_OPEN} rid="${rid}">${ANCHOR_CLOSE}`;
}

/** #9076: session_ext key holding the last anchor rid the server issued.
 *  (#9321: moved here from egress-incremental.ts so the shared fold-booking
 *  helper can reach it without pulling egress-incremental — and its fastpath
 *  chain — into egress-lane-io's import graph.) */
export const EGRESS_LAST_ANCHOR_KEY = "egress:lastAnchorRid";

/**
 * Scan a raw body text for every anchor in rendered form, in order.
 * String-level twin of the streaming resolver in body-stream.ts
 * (resolveLastAnchor): same strict attrs, same adjacency requirement, same
 * escaped-quote treatment.
 */
export function scanAnchorTags(bodyText: string): AnchorTag[] {
    const out: AnchorTag[] = [];
    let from = 0;
    for (;;) {
        const open = bodyText.indexOf(ANCHOR_OPEN, from);
        if (open < 0) break;
        from = open + 1;
        const gt = bodyText.indexOf(">", open + ANCHOR_OPEN_LEN);
        // The rendered attrs are ~24 bytes; anything further is a foreign
        // `<bili-anchor...` fragment — definitively not ours.
        if (gt < 0 || gt - open > 64) continue;
        const m = ANCHOR_ATTR_RE.exec(bodyText.slice(open + ANCHOR_OPEN_LEN, gt));
        if (m === null) continue;
        if (!bodyText.startsWith(ANCHOR_CLOSE, gt + 1)) continue;
        const rid = Number(m[1]);
        if (rid >= 1 && Number.isSafeInteger(rid)) out.push({ rid, pos: open });
    }
    return out;
}
