/**
 * The kernel's sanctioned emergency-truncation clip proof — a dependency-free
 * leaf module (#8921 review: extracted from invariant-judge.ts so the armed
 * U-gate in storage/egress-record.ts can reuse it WITHOUT importing the
 * judge). The judge's transitive closure loops back into storage/ —
 * invariant-judge → loop/tag-echo-filter → codex-compact → session → persist
 * → storage/store → storage/egress-record — so a storage→judge edge would
 * close that into a runtime ESM cycle. This module imports NOTHING, so no
 * cycle can run through it. Keep it that way.
 *
 * #4186 G3: emergency truncation (kernel truncateLargeToolOutputs) clips an
 * old message to prefix + marker line + suffix. Marker line shape mirrors
 * kernel/src/truncate-tools.ts:109 — the token blurb after the marker may
 * drift, the "...[truncated for context space]..." line does not.
 */

/** `<acp tokens="N" type="T">ref</acp>`; angle brackets hex-escaped per KDD#2.
 *  An optional leading newline is consumed too — the renderer injects the tag
 *  on its own line, so leaving it behind would false-positive every re-tagged
 *  turn. */
export const RENDER_TAG_RE = /\n?\x3cacp\s[^>]*\x3e[\s\S]*?\x3c\/acp\x3e/g;

/** Non-global on purpose: at most one marker per message (the kernel skips
 *  already-truncated text). */
export const TRUNCATION_LINE_RE = /\n\.\.\.\[truncated for context space\][^\n]*\n/;

/** Directional structural proof that b is the sanctioned clip of a: b must be
 *  prefix(a) + marker + suffix(a), strictly shorter. A fabricated or rewritten
 *  body containing the marker fails the containment check and stays flagged.
 *  Single definition shared by the invariant judge (I1 legal-diff, #4186 G3)
 *  and the armed U-gate (#8921) — no LOCKSTEP drift. Callers that need
 *  guarantees beyond the text field add their own checks on top. */
export function isTruncatedTwinText(a: string, b: string): boolean {
    const m = TRUNCATION_LINE_RE.exec(b);
    if (!m) return false;
    if (!a || a.length <= b.length) return false;
    const strip = (s: string): string => s.replace(RENDER_TAG_RE, "").trim();
    const pre = strip(b.slice(0, m.index));
    const post = strip(b.slice(m.index + m[0].length));
    const na = strip(a);
    return pre.length > 0 && post.length > 0 && na.startsWith(pre) && na.endsWith(post);
}