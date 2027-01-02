import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { routeZcodeConfig } from "../src/zcode/native.ts";
import { applyZcodeRouting, defaultZcodeRoutePolicy, zcodeStoreCandidates } from "../src/zcode/json-edit.ts";
import { rmrf } from "./tmp-rm.ts";

// #9978: routeZcodeConfig must do its read + applyZcodeRouting + write +
// verification INSIDE the config lock. Two concurrent zcode sessions (e.g. a
// SessionStart hook and the MCP entry) both read the pre-write snapshot when
// the read happens outside the lock, and the later writer then overwrites any
// user edit made in between with that stale snapshot.

const UPSTREAM = "https://open.bigmodel.cn/api/anthropic";
const ORIGIN_A = "http://127.0.0.1:18787";
const ORIGIN_B = "http://127.0.0.1:28787";

function lockDir(dataDir: string): string {
    return path.join(dataDir, "v2", ".bili-config.lock");
}

function presetLock(dataDir: string): void {
    mkdirSync(lockDir(dataDir), { recursive: true });
    writeFileSync(path.join(lockDir(dataDir), "pid"), String(process.pid));
}

test("#9978 concurrent routeZcodeConfig calls keep a user edit injected while the lock is held", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "zcode-route-lock-"));
    let timer: NodeJS.Timeout | undefined;
    try {
        mkdirSync(path.join(dir, "v2"), { recursive: true });
        const file = zcodeStoreCandidates(dir, "legacy", {})[0];
        const initial = JSON.stringify({ provider: { "builtin:bigmodel-coding-plan": { options: { baseURL: UPSTREAM } } } }) + "\n";
        writeFileSync(file, initial);

        // Hold the lock from THIS live pid so both calls park in withConfigLock
        // before they can touch the store.
        presetLock(dir);
        const first = routeZcodeConfig({ origin: ORIGIN_A, dataDir: dir, log: () => {} });
        const second = routeZcodeConfig({ origin: ORIGIN_B, dataDir: dir, log: () => {} });

        // Let both calls reach their first failed lock poll (100ms interval),
        // then inject the user edit while the lock is still held.
        await new Promise<void>((r) => setTimeout(r, 250));
        assert.ok(existsSync(lockDir(dir)), "preset lock must still be held when the user edit lands");
        const edited = JSON.stringify({
            provider: {
                "builtin:bigmodel-coding-plan": { options: { baseURL: UPSTREAM } },
                "user:added-during-race": { options: { baseURL: "https://user.example/v1" } },
            },
        }) + "\n";
        writeFileSync(file, edited);
        rmrf(lockDir(dir));

        const results = await Promise.race([
            Promise.all([first, second]),
            new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new Error("timed out waiting for concurrent routeZcodeConfig calls")), 8000);
            }),
        ]);
        if (timer !== undefined) clearTimeout(timer);

        const [a, b] = results;
        assert.ok(a, "first routeZcodeConfig call must apply");
        assert.ok(b, "second routeZcodeConfig call must apply");
        assert.equal(a.port, 18787);
        assert.equal(b.port, 28787);

        const finalText = readFileSync(file, "utf8");
        const finalOrigin = finalText.includes(`${ORIGIN_B}/bili/`) ? ORIGIN_B
            : finalText.includes(`${ORIGIN_A}/bili/`) ? ORIGIN_A
            : undefined;
        assert.ok(finalOrigin, `final store must be routed through one of the two origins: ${finalText}`);

        // The final content must equal a single correct rewrite of the
        // user-edited snapshot for the final writer's origin (a stale-snapshot
        // overwrite would drop user:added-during-race).
        const expected = applyZcodeRouting(edited, "legacy", finalOrigin, defaultZcodeRoutePolicy());
        assert.ok(expected.wrapped.some((w) => w.id === "user:added-during-race"));
        assert.match(finalText, /user:added-during-race/);
        assert.equal(finalText, expected.text);
        // #1002 snapshot discipline: the pre-bili snapshot holds the user edit.
        assert.equal(readFileSync(`${file}.bili-bak`, "utf8"), edited);
    } finally {
        if (timer !== undefined) clearTimeout(timer);
        rmrf(dir);
    }
});
