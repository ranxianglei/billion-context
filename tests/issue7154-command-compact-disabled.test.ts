// The bundle and launcher patches leave DSH in charge of the manual command.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { writeDshAcpPatch } from "../src/launcher.ts";

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));

const AUTO_OFF_ROW = "- id: compaction-basic\n  config:\n    auto: false\n";

test("bundle leaves native /compact registered and suppresses automatic compaction", () => {
    const bundle = fs.readFileSync(path.join(TESTS_DIR, "..", "dsh.bundle.patch.yml"), "utf8").replaceAll("\r\n", "\n");
    assert.doesNotMatch(bundle, /- id: command-compact\b/);
    assert.ok(bundle.includes(AUTO_OFF_ROW));
});

test("launcher leaves native /compact registered and suppresses automatic compaction", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "bili-dsh-cc-"));
    try {
        const file = writeDshAcpPatch(home, "billion-context");
        assert.ok(file, "overlay patch must be written");
        const overlay = fs.readFileSync(file!, "utf8").replaceAll("\r\n", "\n");
        assert.doesNotMatch(overlay, /- id: command-compact\b/);
        assert.ok(overlay.includes(AUTO_OFF_ROW));
    } finally {
        fs.rmSync(home, { recursive: true, force: true });
        fs.rmSync(`${home}-bili`, { recursive: true, force: true });
    }
});
