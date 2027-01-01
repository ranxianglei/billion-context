// #10000: zcode native mode restore must preserve provider edits made while
// native routing was active (#9980 snapshot discipline) and must never write
// bili's own /bili/ wrapper back into the user's store. IO failures are loud:
// only ENOENT means "no file"; EACCES/EIO/etc. throw with every snapshot
// untouched.
import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { restoreZcodeBackup, routeZcodeConfig } from "../src/zcode/native.ts";
import { zcodeStoreCandidates } from "../src/zcode/json-edit.ts";
import { rmrf } from "./tmp-rm.ts";

const UPSTREAM = "https://open.bigmodel.cn/api/anthropic";
const ORIGIN_A = "http://127.0.0.1:18787";
const ORIGIN_B = "http://127.0.0.1:28787";
const NO_PERRM_BITS = process.platform === "win32" || process.getuid?.() === 0;

function skipWithoutPermBits(t: test.TestContext): boolean {
    if (!NO_PERRM_BITS) return false;
    t.skip("permission bits cannot be simulated as root or on win32");
    return true;
}

function makeStore(): { dir: string; file: string; original: string } {
    const dir = mkdtempSync(path.join(tmpdir(), "zcode-restore-edits-"));
    mkdirSync(path.join(dir, "v2"), { recursive: true });
    const file = zcodeStoreCandidates(dir, "legacy", {})[0];
    const original = JSON.stringify({ provider: { "builtin:bigmodel-coding-plan": { options: { baseURL: UPSTREAM } } } }, null, 2) + "\n";
    writeFileSync(file, original, "utf8");
    return { dir, file, original };
}

test("#10000 route -> user edit -> restore keeps the edit and no /bili/ wrapper", async () => {
    const { dir, file } = makeStore();
    try {
        assert.ok(await routeZcodeConfig({ origin: ORIGIN_A, dataDir: dir, log: () => {} }));
        assert.match(readFileSync(file, "utf8"), /\/bili\//);
        const routed = JSON.parse(readFileSync(file, "utf8")) as { provider: Record<string, { options: { baseURL?: string } }> };
        routed.provider["user:added"] = { options: { baseURL: "https://api.user-edit.example/v1" } };
        writeFileSync(file, JSON.stringify(routed, null, 2) + "\n", "utf8");

        const restored = restoreZcodeBackup({ dataDir: dir, log: () => {} });
        assert.deepEqual(restored, { restored: true });
        const final = readFileSync(file, "utf8");
        assert.doesNotMatch(final, /\/bili\//, "no dead proxy wrapper survives restore");
        const doc = JSON.parse(final) as { provider: Record<string, { options: { baseURL?: string } }> };
        assert.equal(doc.provider["user:added"].options.baseURL, "https://api.user-edit.example/v1");
        assert.equal(doc.provider["builtin:bigmodel-coding-plan"].options.baseURL, UPSTREAM);
        assert.equal(existsSync(`${file}.bili-bak`), false);
        assert.equal(existsSync(`${file}.bili-last`), false);
    } finally {
        rmrf(dir);
    }
});

test("#10000 route -> user edit -> re-route -> restore keeps the edit and no /bili/ wrapper", async () => {
    const { dir, file } = makeStore();
    try {
        assert.ok(await routeZcodeConfig({ origin: ORIGIN_A, dataDir: dir, log: () => {} }));
        const routed = JSON.parse(readFileSync(file, "utf8")) as { provider: Record<string, { options: { baseURL?: string } }> };
        routed.provider["user:added"] = { options: { baseURL: "https://api.user-edit.example/v1" } };
        writeFileSync(file, JSON.stringify(routed, null, 2) + "\n", "utf8");

        assert.ok(await routeZcodeConfig({ origin: ORIGIN_B, dataDir: dir, log: () => {} }));
        const restored = restoreZcodeBackup({ dataDir: dir, log: () => {} });
        assert.deepEqual(restored, { restored: true });
        const final = readFileSync(file, "utf8");
        assert.doesNotMatch(final, /\/bili\//, "re-route snapshot holds the unroute user view, not bili's wrapper");
        const doc = JSON.parse(final) as { provider: Record<string, { options: { baseURL?: string } }> };
        assert.equal(doc.provider["user:added"].options.baseURL, "https://api.user-edit.example/v1");
        assert.equal(doc.provider["builtin:bigmodel-coding-plan"].options.baseURL, UPSTREAM);
        assert.equal(existsSync(`${file}.bili-bak`), false);
        assert.equal(existsSync(`${file}.bili-last`), false);
    } finally {
        rmrf(dir);
    }
});

test("#10000 route with no edit -> restore returns the original bytes and cleans snapshots", async () => {
    const { dir, file, original } = makeStore();
    try {
        assert.ok(await routeZcodeConfig({ origin: ORIGIN_A, dataDir: dir, log: () => {} }));
        const restored = restoreZcodeBackup({ dataDir: dir, log: () => {} });
        assert.deepEqual(restored, { restored: true });
        assert.equal(readFileSync(file, "utf8"), original, "original restored byte-for-byte");
        assert.equal(existsSync(`${file}.bili-bak`), false);
        assert.equal(existsSync(`${file}.bili-last`), false);
    } finally {
        rmrf(dir);
    }
});

test("#10000 restore without a backup degrades to unrouteZcodeText", async () => {
    const { dir, file } = makeStore();
    try {
        assert.ok(await routeZcodeConfig({ origin: ORIGIN_A, dataDir: dir, log: () => {} }));
        const routed = readFileSync(file, "utf8");
        rmSync(`${file}.bili-bak`, { force: true });
        rmSync(`${file}.bili-last`, { force: true });

        const restored = restoreZcodeBackup({ dataDir: dir, log: () => {} });
        assert.deepEqual(restored, { restored: false });
        const final = readFileSync(file, "utf8");
        assert.doesNotMatch(final, /\/bili\//);
        assert.equal(JSON.parse(final).provider["builtin:bigmodel-coding-plan"].options.baseURL, UPSTREAM);
        assert.doesNotMatch(routed, /^$/);
    } finally {
        rmrf(dir);
    }
});

test("#10000 legacy .bili-bak without .bili-last still restores verbatim", async () => {
    const { dir, file, original } = makeStore();
    try {
        assert.ok(await routeZcodeConfig({ origin: ORIGIN_A, dataDir: dir, log: () => {} }));
        writeFileSync(`${file}.bili-bak`, original, "utf8");
        rmSync(`${file}.bili-last`, { force: true });
        const restored = restoreZcodeBackup({ dataDir: dir, log: () => {} });
        assert.deepEqual(restored, { restored: true });
        assert.equal(readFileSync(file, "utf8"), original);
        assert.equal(existsSync(`${file}.bili-bak`), false);
    } finally {
        rmrf(dir);
    }
});

test("#10000 restore fails loudly when config unreadable and leaves files intact", async (t) => {
    if (skipWithoutPermBits(t)) return;
    const { dir, file, original } = makeStore();
    try {
        assert.ok(await routeZcodeConfig({ origin: ORIGIN_A, dataDir: dir, log: () => {} }));
        const routed = readFileSync(file, "utf8");
        const lastBefore = readFileSync(`${file}.bili-last`, "utf8");
        chmodSync(file, 0o000);
        try {
            assert.throws(() => restoreZcodeBackup({ dataDir: dir, log: () => {} }), /EACCES/);
        } finally {
            chmodSync(file, 0o644);
        }
        assert.equal(readFileSync(file, "utf8"), routed);
        assert.equal(readFileSync(`${file}.bili-bak`, "utf8"), original);
        assert.equal(readFileSync(`${file}.bili-last`, "utf8"), lastBefore);
    } finally {
        rmrf(dir);
    }
});

test("#10000 restore fails loudly when config is a directory (EISDIR)", () => {
    const { dir, file, original } = makeStore();
    try {
        rmSync(file);
        mkdirSync(file);
        writeFileSync(`${file}.bili-bak`, original, "utf8");
        writeFileSync(`${file}.bili-last`, "sentinel\n", "utf8");
        assert.throws(() => restoreZcodeBackup({ dataDir: dir, log: () => {} }), /EISDIR/);
        assert.equal(readFileSync(`${file}.bili-bak`, "utf8"), original);
        assert.equal(readFileSync(`${file}.bili-last`, "utf8"), "sentinel\n");
    } finally {
        rmrf(dir);
    }
});

test("#10000 route fails loudly on an unreadable existing config instead of treating it as absent", async (t) => {
    if (skipWithoutPermBits(t)) return;
    const { dir, file, original } = makeStore();
    try {
        chmodSync(file, 0o000);
        try {
            await assert.rejects(routeZcodeConfig({ origin: ORIGIN_A, dataDir: dir, log: () => {} }), /EACCES/);
        } finally {
            chmodSync(file, 0o644);
        }
        assert.equal(readFileSync(file, "utf8"), original);
        assert.equal(existsSync(`${file}.bili-bak`), false);
        assert.equal(existsSync(`${file}.bili-last`), false);
    } finally {
        rmrf(dir);
    }
});
