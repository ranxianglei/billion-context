// Regenerates tests/golden/storage-render/*.json. Only valid with an
// intentional render/persist contract change — justify in the PR body.
// Usage: node --import tsx scripts/update-storage-render-goldens.ts [--egon]
// --egon (#9439) regenerates the LEDGER-AUTHORITY corpus
// tests/golden/storage-render-egon/*.json instead: egress plane ON, the
// drive's edit leg pinning the 7439-5 contract (edits cannot re-enter).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { driveWire, WIRES } from "../tests/golden-storage-drive.ts";

// Parity with tests/golden-storage-render.test.ts (#3400): the test pins the
// legacy wire shape before driving, so goldens must be regenerated under the
// same condition — without it every per-turn wire digest drifts by the image-
// rescale delta and the suite reds on the next CI run.
process.env.BILI_IMAGE_RESCALE = "0";
// Parity #2: the test suite also disarms the shadow observability lane
// (#3756) before driving — its metadata blob would otherwise diverge from
// what the committed test run hashes, and every freshly regenerated golden
// would red on the next CI run.
process.env.BILI_SNAPSHOT_SHADOW = "0";
// Parity #3: every CI test process runs under tests/preload-test-env.mjs,
// which pins BILI_MESSAGE_TIMESTAMPS="0" (#4313's display gate defaults ON
// in production; byte-comparing baselines keep their pre-feature wire bytes).
// A bare `node --import tsx` regen without this pin bakes time-stamped ACP
// tags plus the timestamp-aware ACP-TAGS doc variant into every per-turn
// digest, so the freshly committed goldens would red all four wires again.
process.env.BILI_MESSAGE_TIMESTAMPS = "0";
// Parity #4 (#9439): the egress plane is OFF for this corpus. These goldens
// pin RENDER/STORAGE fidelity with the kernel as the rendering authority —
// the egress plane's ledger authority has its own suites (the plane-off
// scoping precedent is eccdddc37 "scope legacy-wire suites off the egress
// plane", same as tests/storage-engine-proofs.test.ts). #9295's legacy->full
// storage switch lit the plane up as a side effect: the drive's dumb client
// runs on a DIFFERENT contract under ledger authority (7439-5 drops
// dumb-client edits by design; the #9321 wire-lane booking defers to the
// record leg), so the two corpora have different modes — this dir pins the
// kernel-as-authority contract with the plane OFF; --egon pins the
// ledger-authority contract with the plane ON (drive ledger mode).
// #9439 eg-on mode: --egon flips the plane ON and regenerates the
// ledger-authority corpus (tests/golden/storage-render-egon/) — the
// render/states the plane-off corpus is structurally blind to (ledger-served
// bytes with their acp tags, rid re-keys, summary carriers, and the 7439-5
// edit-drop contract). Same drive, same pins except the plane.
const EGON = process.argv.includes("--egon");
process.env.BILI_ROLLOUT_EGRESS_PLANE = EGON ? "1" : "0";

const GOLDEN_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "tests", "golden", EGON ? "storage-render-egon" : "storage-render");
fs.mkdirSync(GOLDEN_DIR, { recursive: true });
for (const wire of WIRES) {
    const record = EGON
        ? await driveWire(wire, undefined, { authority: "ledger" })
        : await driveWire(wire);
    const file = path.join(GOLDEN_DIR, `${wire}.json`);
    fs.writeFileSync(file, JSON.stringify(record, null, 1) + "\n");
    console.log(`wrote ${file} turns=${record.turns.length} foldAt=${record.foldAt} stateDigest=${record.stateDigest.slice(0, 16)}`);
}
