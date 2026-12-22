/**
 * #9013 follow-up: a capture-time response row (a server-generated reply with
 * an EMPTY msgid — assistant text/reasoning) must enter the kernel citation
 * space (messageRefs.byRaw), keyed by its bytes' canonical id and the
 * server-issued r<rid>.
 *
 * Before this, #8751 kept host-session capture reply rows OUT of the citation
 * space "pending the host echo's msgid". #9013 retired msgid as an identity
 * (the rid is the sole address), so that hold is obsolete — and actively
 * harmful: a res row absent from byRaw is treated by the kernel's stamp pass
 * (stampTimestamps) as a brand-new arrival on re-entry (the incremental seed
 * replays the ledger res row into the kernel), and gets a ts sidecar stamped
 * onto it. That sidecar drifts the frozen ledger bytes, the echo-absorb
 * (egressEchoContentEq) no longer matches, the row re-enters as a fresh I /
 * U, and the armed U-check (frozen bytes) hard-faults the turn — the gate's
 * "unauthorized update on ledger row rid N" 500.
 *
 * Red before the egress-block.ts fix (the res row is skipped, byRaw lacks it),
 * green after.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { rebuildEgressKstateOverlay } from "../src/storage/egress-block.ts";
import type { EgressViewRow } from "../src/storage/egress-state.ts";

function byRawOf(view: EgressViewRow[]): Record<string, string> {
    const out = rebuildEgressKstateOverlay({ blocks: new Map(), kstate: null }, view) as {
        messageRefs?: { byRaw?: Record<string, string> };
    };
    return out.messageRefs?.byRaw ?? {};
}

test("#9013 follow-up: a capture-time res row (msgid=\"\", assistant reasoning) enters the citation space", () => {
    const view: EgressViewRow[] = [
        // a host row so the session is a host session (the old #8751 skip only
        // fired for host sessions) — msgid "u1"
        { msgid: "u1", rid: 1, tokens: 5, type: "text", role: "user", bytes: JSON.stringify({ id: "u1", role: "user", contentType: "text", text: "q" }) },
        // the capture-time reply row: EMPTY msgid, assistant reasoning, bytes.id
        // canonicalized to the server-issued r<rid> (#8908)
        { msgid: "", rid: 3, tokens: 10, type: "text", role: "assistant", bytes: JSON.stringify({ id: "r3", role: "assistant", contentType: "reasoning", text: "\x3cacp dir=\"res\" tokens=\"10\" type=\"reasoning\"\x3em00003\x3c/acp\nThe user is asking..." }) },
    ];
    const byRaw = byRawOf(view);
    // the res row's bytes id AND the server-issued r<rid> must both resolve —
    // otherwise the kernel re-stamps a ts sidecar on re-entry (the 500).
    assert.ok("r3" in byRaw, `res row id must be in the citation space, byRaw=${JSON.stringify(byRaw)}`);
    assert.equal(byRaw["r3"], "m00003", "the res row maps to its m<rid> ref");
});

test("#9013 follow-up: a res row keeps its bytes content-hash id citable too (pre-rewrite legacy shape)", () => {
    const view: EgressViewRow[] = [
        { msgid: "u1", rid: 1, tokens: 5, type: "text", role: "user", bytes: JSON.stringify({ id: "u1", role: "user", contentType: "text", text: "q" }) },
        // a res row whose bytes.id is still a content hash (recorded before the
        // h_->r<rid> rewrite) — the bytes-id key must still be seeded
        { msgid: "", rid: 4, tokens: 8, type: "text", role: "assistant", bytes: JSON.stringify({ id: "h_abc123", role: "assistant", contentType: "text", text: "the answer" }) },
    ];
    const byRaw = byRawOf(view);
    assert.ok("h_abc123" in byRaw, `res row bytes id must be citable, byRaw=${JSON.stringify(byRaw)}`);
    assert.ok("r4" in byRaw, `server-issued r<rid> must also be seeded, byRaw=${JSON.stringify(byRaw)}`);
});
