// #9968: Hermes plugin config reads must tolerate JSONC (comments + trailing
// commas) exactly like the TS config loader (parseBiliConfig), while keeping
// strict-JSON behavior unchanged. Drives hermes-plugin/__init__.py through
// subprocess python3, mirroring tests/hermes-native.test.ts.

import assert from "node:assert/strict";
import { after, describe, test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { selfPackageRoot } from "../src/plugin-install.ts";
import { rmrf } from "./tmp-rm.ts";

const ROOT = selfPackageRoot();
const HERMES_SRC_DIR = path.join(ROOT, "hermes-plugin");

function findPython(): string | null {
    for (const cand of ["python3", "python"]) {
        const r = spawnSync(cand, ["--version"], { encoding: "utf8" });
        if (!r.error && r.status === 0) return cand;
    }
    return null;
}

const PY = findPython();
const tmpDirs: string[] = [];
function track(dir: string): string {
    tmpDirs.push(dir);
    return dir;
}
after(() => {
    for (const dir of tmpDirs.splice(0)) rmrf(dir);
});

const DRIVER = String.raw`
import importlib.util
import json
import os
import sys

BASE = sys.argv[1]
CFG = sys.argv[2]
os.environ["BILI_CONFIG_FILE"] = CFG
os.environ["XDG_CONFIG_HOME"] = os.path.join(BASE, "config")
os.environ["XDG_STATE_HOME"] = os.path.join(BASE, "state")
os.environ["XDG_DATA_HOME"] = os.path.join(BASE, "data")
os.environ["HERMES_HOME"] = os.path.join(BASE, "home")
os.environ.pop("BILI_NATIVE_ATTACH_EXTERNAL", None)

spec = importlib.util.spec_from_file_location(
    "bc_hermes", os.path.join(os.environ["BC_PLUGIN_SRC"], "__init__.py"))
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

text = open(CFG, encoding="utf-8").read()
parsed = None
parse_error = None
try:
    parsed = mod._parse_bili_config_json(text)
except Exception as exc:
    parse_error = type(exc).__name__ + ": " + str(exc)

out = {
    "attach_external": mod.resolve_attach_external(),
    "lane_priority": mod.resolve_attach_lane_priority(),
    "parsed": parsed,
    "parse_error": parse_error,
}
print(json.dumps(out))
`;

interface CaseOut {
    attach_external: boolean;
    lane_priority: string[];
    parsed: unknown;
    parse_error: string | null;
}

function runConfig(text: string): CaseOut {
    const base = track(fs.mkdtempSync(path.join(os.tmpdir(), "bili-hermes-jsonc-")));
    const cfg = path.join(base, "billion-context.json");
    fs.writeFileSync(cfg, text, "utf8");
    const driver = path.join(base, "driver.py");
    fs.writeFileSync(driver, DRIVER);
    const r = spawnSync(PY!, [driver, base, cfg], {
        encoding: "utf8",
        timeout: 30_000,
        env: { ...process.env, BC_PLUGIN_SRC: HERMES_SRC_DIR },
    });
    if (r.error || r.status !== 0) {
        assert.fail(`python driver failed: ${r.error?.message ?? ""} stdout=${r.stdout} stderr=${r.stderr}`);
    }
    return JSON.parse(r.stdout.trim().split("\n").pop()!) as CaseOut;
}

describe("hermes plugin JSONC config reads (#9968)", () => {
    test("// line comments and trailing commas resolve attachExternal and lanePriority", () => {
        if (!PY) {
            console.warn("skip: no python3/python interpreter on this machine");
            return;
        }
        const out = runConfig(`{
  // operator note
  "native": {
    "attachExternal": true, // allow attaching to an unarmed daemon
    "attachLanePriority": ["dsh", "omp",],
  },
  "update": {
    "checkIntervalMs": 60000,
  },
}
`);
        assert.equal(out.parse_error, null);
        assert.equal(out.attach_external, true);
        assert.deepEqual(out.lane_priority, ["dsh", "omp"]);
    });

    test("/* */ block comments and trailing commas resolve attachExternal and lanePriority", () => {
        if (!PY) {
            console.warn("skip: no python3/python interpreter on this machine");
            return;
        }
        const out = runConfig(`{
  /* multi-line
     block comment */
  "native": {
    /* inline */ "attachExternal": true,
    "attachLanePriority": [
      "kimi", /* trailing block comment */
    ],
  },
}
`);
        assert.equal(out.parse_error, null);
        assert.equal(out.attach_external, true);
        assert.deepEqual(out.lane_priority, ["kimi"]);
    });

    test("plain JSON behavior is unchanged", () => {
        if (!PY) {
            console.warn("skip: no python3/python interpreter on this machine");
            return;
        }
        const plain = JSON.stringify({
            native: { attachExternal: true, attachLanePriority: ["dsh"] },
            compress: { enabled: true },
        });
        const out = runConfig(plain);
        assert.equal(out.parse_error, null);
        assert.equal(out.attach_external, true);
        assert.deepEqual(out.lane_priority, ["dsh"]);
        assert.deepEqual(out.parsed, JSON.parse(plain));

        const falseOut = runConfig(JSON.stringify({ native: { attachExternal: false, attachLanePriority: [] } }));
        assert.equal(falseOut.attach_external, false);
        assert.deepEqual(falseOut.lane_priority, []);
    });

    test("// and /* */ inside string values are never stripped", () => {
        if (!PY) {
            console.warn("skip: no python3/python interpreter on this machine");
            return;
        }
        const out = runConfig(`{
  // real comment
  "native": {
    "attachExternal": true,
    "attachLanePriority": ["dsh",],
  },
  "endpoint": "https://example.com/a//b",
  "snippet": "keep /* this */ and // this in the string",
}
`);
        assert.equal(out.parse_error, null);
        assert.equal(out.attach_external, true);
        assert.deepEqual(out.lane_priority, ["dsh"]);
        const parsed = out.parsed as Record<string, unknown>;
        assert.equal(parsed.endpoint, "https://example.com/a//b");
        assert.equal(parsed.snippet, "keep /* this */ and // this in the string");
    });

    test("genuinely malformed config still fails open without throwing", () => {
        if (!PY) {
            console.warn("skip: no python3/python interpreter on this machine");
            return;
        }
        const out = runConfig("{ not valid json ");
        assert.notEqual(out.parse_error, null);
        assert.equal(out.attach_external, false);
        assert.deepEqual(out.lane_priority, []);
    });
});
