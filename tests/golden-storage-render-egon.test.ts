// Storage-render goldens, EG-ON corpus (#9439). The plane-off corpus
// (tests/golden/storage-render/) pins RENDER/STORAGE fidelity with the
// kernel as the rendering authority; it is structurally blind to the
// ledger-authority path — the served bytes there carry acp tags and rid
// re-keys, the fold summary rides as a carrier row, and a dumb client's
// mid-history edit CANNOT re-enter (7439-5: the swap serves ledger bytes
// at every paired slot). Those are exactly the behaviors the egress plane
// owns, and exactly where #9321 (wire-lane folds never booked → fold
// resurrection) lived. This corpus pins them: same drive, same pins,
// plane ON, edit leg asserting the 7439-5 contract instead of re-entry.
//
// Any drift turns these red. Regeneration
// (node --import tsx scripts/update-storage-render-goldens.ts --egon) is
// only valid with justification in the PR body.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { driveWire, WIRES } from "./golden-storage-drive.ts";

// #3400: pin the legacy wire shape — the egress image rescale changes
// these digests by design (its own suite covers it); this suite proves
// render/storage fidelity against committed references.
process.env.BILI_IMAGE_RESCALE = "0";
// #3756 follow-up: the shadow observability lane writes a snapshotShadow blob
// into session.metadata on armed turns; goldens pin wire+state bytes for the
// RENDER/STORAGE shape, not observability — keep them free of the new field
// (the shadow lane has its own suite, tests/snapshot-shadow.test.ts).
process.env.BILI_SNAPSHOT_SHADOW = "0";
// #4313 follow-up: message timestamps are ON by default now; these goldens
// pin the pre-feature bytes, so force the display gate off — same value as
// the CI preload chain (tests/preload-test-env.mjs), so bare local runs
// stay green too (#5402).
process.env.BILI_MESSAGE_TIMESTAMPS = "0";
// #9439: the egress plane is ON for THIS corpus — that is the point. The
// drive does not read this variable itself; the PRODUCT does — session
// arming (the ledger-authority swap this corpus pins) goes through
// egressPlaneGateOn (src/knobs.ts), which defaults ON since the 2026-12-09
// owner ruling. The pin is a stability anchor, not a behavior change: if
// that default ever flips, this corpus stays reproducible instead of
// silently switching authority mid-flight (the drive's ledger-mode edit
// contract would then fail loudly anyway). The plane-off corpus and its
// scoping rationale (#9295 legacy->full side effect; eccdddc37 precedent)
// live in tests/golden-storage-render.test.ts; this suite exists so the
// ledger-authority render/state has its own byte-stable pin instead of
// being nobody's coverage.
process.env.BILI_ROLLOUT_EGRESS_PLANE = "1";

const GOLDEN_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "golden", "storage-render-egon");

test("storage-render egon goldens: no orphaned snapshot files", () => {
    if (!fs.existsSync(GOLDEN_DIR)) return; // not yet generated
    const onDisk = fs.readdirSync(GOLDEN_DIR).filter((f) => f.endsWith(".json")).sort();
    const tracked = WIRES.map((w) => `${w}.json`).sort();
    assert.deepEqual(onDisk, tracked, "tests/golden/storage-render-egon must contain exactly the tracked goldens (stale files are a drift vector)");
});

for (const wire of WIRES) {
    test(`storage-render egon golden (${wire}): ledger-served wire bodies + persisted state match committed snapshot`, { timeout: 240_000 }, async () => {
        const record = await driveWire(wire, undefined, { authority: "ledger" });
        const file = path.join(GOLDEN_DIR, `${wire}.json`);
        if (!fs.existsSync(file)) {
            assert.fail(`golden missing: ${file} — run \`node --import tsx scripts/update-storage-render-goldens.ts --egon\` and commit the result`);
        }
        const expected = fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n");
        const actual = JSON.stringify(record, null, 1) + "\n";
        if (actual !== expected) {
            // Pin the most drift-relevant facts in the failure message too.
            const exp = JSON.parse(expected) as { foldAt: number; editedAt: number; stateDigest: string; sectionDigests?: Record<string, string> };
            const secs = record.sectionDigests && exp.sectionDigests
                ? ` sections: ${JSON.stringify(record.sectionDigests)} vs golden ${JSON.stringify(exp.sectionDigests)}`
                : "";
            assert.fail(
                `${wire} ledger-served render/state drifted. foldAt ${record.foldAt} (golden ${exp.foldAt}), editedAt ${record.editedAt} (golden ${exp.editedAt}), stateDigest ${record.stateDigest.slice(0, 16)} (golden ${exp.stateDigest.slice(0, 16)}).${secs} ` +
                `If intentional: run \`node --import tsx scripts/update-storage-render-goldens.ts --egon\`, review the diff, justify in the PR body.`,
            );
        }
        // Structural sanity on top of the byte pin (cheap, keeps a regen honest).
        assert.ok(record.foldAt >= 0 && record.editedAt > record.foldAt, `${wire}: script shape (fold then edit)`);
        assert.ok(record.summaryFrom >= 0 && record.summaryFrom <= record.foldAt + 1, `${wire}: summary carrier must appear by the fold round-2 body`);
        assert.equal(record.ledgerShape.carriers, 1, `${wire}: exactly one summary carrier landed in the ledger`);
        assert.equal(record.ledgerShape.systemRows, 1, `${wire}: exactly one system row (sentinel rid 0)`);
        // #9439 (owner): DB-side fold contract — the fold must have written
        // its retirement (D op), its summary-carrier I op, and its fold
        // event; the block lifecycle must have rows; the re-anchor stamps
        // must be set the moment the fold lands. Final-stamp lifecycles
        // differ per wire (the responses wire consumes its RESPONSES stamp
        // at the next turn's res-done commit) — the corpus pins the exact
        // per-wire values; the test only pins the invariants.
        assert.ok(record.dbShape.flowOps.D > 0, `${wire}: fold retirement (D op) missing from egress_flow`);
        assert.equal(record.dbShape.carrierOps.length, 1, `${wire}: exactly one summary-carrier I op in egress_flow`);
        assert.ok(record.dbShape.foldEvents >= 1, `${wire}: no fold event (F row) in egress_usage`);
        assert.ok(record.dbShape.blockFlowOps.I >= 1, `${wire}: block lifecycle I row missing in egress_block_flow`);
        assert.equal(record.dbShape.stampsAtFold.threads, true, `${wire}: THREADS re-anchor stamp not set at fold`);
        assert.equal(record.dbShape.stampsAtFold.responses, true, `${wire}: RESPONSES re-anchor stamp not set at fold`);
    });
}
