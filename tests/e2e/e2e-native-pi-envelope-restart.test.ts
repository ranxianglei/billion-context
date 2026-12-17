// E2E (#8782): REAL `pi` across a RESTART — the gate pi-lane envelope shape.
// The gate's pi lane (scripts/gate/restart-lanes.mjs) runs a FRESH `pi`
// process per turn (`pi -p … --continue`); every process starts with empty
// in-memory envelope state. Before #8753 that made every turn after the
// first mint a `create` on a live ledger → hard 400 `envelope_create_not_first`
// (create is the first-message bootstrap only) → the lane rendered 502 from
// turn 2 on (#8782). The fix: a client without an ack rides the WHOLE branch
// as `base`; the server stores the boundary (sessions.egress_base_rid) and
// resolves the handshake (#8753: empty ledger → create, aligned prefix →
// append the tail).
//
// The handshake itself is pinned at the SDK/HTTP layers
// (tests/envelope-client.test.ts, envelope-attach-sdk.test.ts,
// envelope-unit.test.ts, envelope-e2e.test.ts), but NOTHING drove the real
// pi CLI across a restart with the egress plane armed — exactly the shape
// that went red in #8782 (e2e-native-pi.test.ts pins the plane OFF). This
// suite is that missing pin:
//   turn 1  fresh process             → base resolves to create (empty ledger)
//   turn 2  fresh process --continue  → base handshake resolves → APPEND tail
//           (no create on a live ledger, no envelope 400, ack advances)
//
// Gated by ACP_TEST_E2E_NATIVE=1 (needs `npm run build` + a `pi` binary;
// deterministic fake upstream, zero tokens). Posture matches the gate's pi
// lane: inline engine default (#5428), egress plane default ON, pure-sqlite
// default — the child env pins NO posture switches.

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { assertPortDead } from "../port-race.js";
import { dataDirName } from "../../src/paths.js";

const PI_BIN = process.env.E2E_PI_BIN ?? "pi";
const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const PI_NATIVE_ENTRY = path.join(REPO_ROOT, "dist/agent/billion-context.js");
const FAKE_UPSTREAM = path.join(import.meta.dirname, "fake-upstream-chat.mjs");
const TMO = Number(process.env.E2E_TMO ?? 150_000);
const WORK_ROOT = path.join(process.cwd(), "tmp");
fs.mkdirSync(WORK_ROOT, { recursive: true });
// pi walks up from its cwd for AGENTS.md too (#815): stay outside the repo.
const CWD_ROOT = path.join(os.tmpdir(), "billion-context-e2e-native");
fs.mkdirSync(CWD_ROOT, { recursive: true });

function piAvailable(): boolean {
    try {
        return spawnSync(PI_BIN, ["--version"], { timeout: 15_000 }).status === 0;
    } catch {
        return false;
    }
}
function distBuilt(): boolean {
    return fs.existsSync(PI_NATIVE_ENTRY);
}

const run = process.env.ACP_TEST_E2E_NATIVE === "1";
const skipReason = !run
    ? "set ACP_TEST_E2E_NATIVE=1 (real pi native package + local fake upstream; deterministic, zero tokens)"
    : !piAvailable()
      ? `pi binary "${PI_BIN}" not found on PATH`
      : !distBuilt()
        ? "dist/agent/billion-context.js missing — run `npm run build` first"
        : undefined;

type Ctx = {
    work: string;
    piCwd: string;
    piAgentDir: string;
    xdg: { config: string; cache: string; state: string; data: string };
    fakePort: number;
    fakePid?: number;
    reqLog: string;
};

function cleanEnv(): NodeJS.ProcessEnv {
    // This suite may run INSIDE a bili-driven shell (BILLION_CONTEXT_PROXY et
    // al. preset): the native lane must bootstrap its OWN proxy, so every
    // bili side-channel has to go. Host pi overrides leak real sessions too.
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const key of Object.keys(env)) {
        if (
            key.startsWith("BILI") ||
            key.startsWith("BILLION_CONTEXT") ||
            key.startsWith("ACP_")
        )
            delete env[key];
    }
    // NODE_TEST_CONTEXT: set by the node:test runner and inherited by the
    // spawned pi — pi-native.ts deliberately stands down inside node:test
    // (unit-test guard), which would silently disable the very bootstrap this
    // suite exercises. The spawned pi is a real client, not a test context.
    for (const key of [
        "NODE_EXTRA_CA_CERTS",
        "PI_SESSION_FILE",
        "PI_PROVIDER",
        "PI_MODEL",
        "NODE_OPTIONS",
        "NODE_TEST_CONTEXT",
    ])
        delete env[key];
    // NOTE: no posture pins on purpose. The gate's pi lane runs the child with
    // the defaults — inline engine (#5428), egress plane ON, pure-sqlite
    // storage — and this suite pins exactly that shape (BILI_* stripped above,
    // so the defaults apply). The egress plane is the whole point of #8782:
    // it must be ON for the create fence + base handshake to be live.
    return env;
}

function freePort(): Promise<number> {
    return new Promise((resolve) => {
        const s = net.createServer();
        s.listen(0, "127.0.0.1", () => {
            const p = (s.address() as net.AddressInfo).port;
            s.close(() => resolve(p));
        });
    });
}

function waitFor(url: string, ms: number, label = url): Promise<void> {
    return new Promise((resolve, reject) => {
        const started = Date.now();
        const poll = (): void => {
            fetch(url)
                .then((r) => (r.ok ? resolve() : retry()))
                .catch(retry);
        };
        const retry = (): void => {
            if (Date.now() - started > ms) {
                reject(new Error(`${label} did not come up within ${ms}ms`));
                return;
            }
            setTimeout(poll, 250);
        };
        poll();
    });
}

async function startCtx(): Promise<Ctx> {
    const work = fs.mkdtempSync(path.join(WORK_ROOT, "e2e-native-pi-envelope-"));
    const ctx: Ctx = {
        work,
        piCwd: fs.mkdtempSync(path.join(CWD_ROOT, "cwd-")),
        piAgentDir: path.join(work, "pi-agent"),
        xdg: {
            config: path.join(work, "xdg-config"),
            cache: path.join(work, "xdg-cache"),
            state: path.join(work, "xdg-state"),
            data: path.join(work, "xdg-data"),
        },
        fakePort: await freePort(),
        reqLog: path.join(work, "fake-chat-requests.jsonl"),
    };
    for (const d of [
        ctx.piAgentDir,
        ctx.piCwd,
        ctx.xdg.config,
        ctx.xdg.cache,
        ctx.xdg.state,
        ctx.xdg.data,
    ])
        fs.mkdirSync(d, { recursive: true });

    await assertPortDead(ctx.fakePort); // #1689: prove still free right before the child binds it
    const fake = spawn(process.execPath, [FAKE_UPSTREAM], {
        env: {
            ...process.env,
            FAKE_PORT: String(ctx.fakePort),
            FAKE_HOST: "127.0.0.1",
            FAKE_REQLOG: ctx.reqLog,
        },
        stdio: ["ignore", "ignore", "ignore"],
    });
    ctx.fakePid = fake.pid;
    await waitFor(
        `http://127.0.0.1:${ctx.fakePort}/v1/models`,
        15_000,
        "fake chat upstream",
    );

    // The candidate package under test, exactly like the gate's pi recipe:
    // settings.json packages → the repo root (pi loads dist/agent/billion-context.js).
    fs.writeFileSync(
        path.join(ctx.piAgentDir, "settings.json"),
        JSON.stringify({ packages: [REPO_ROOT] }, null, 2),
    );
    fs.writeFileSync(
        path.join(ctx.piAgentDir, "models.json"),
        JSON.stringify(
            {
                providers: {
                    fake: {
                        baseUrl: `http://127.0.0.1:${ctx.fakePort}/v1`,
                        api: "openai-completions",
                        apiKey: "e2e-fake-key",
                        models: [
                            {
                                id: "fake-model",
                                name: "Fake",
                                input: ["text"],
                                contextWindow: 60000,
                                maxTokens: 4096,
                            },
                        ],
                    },
                },
            },
            null,
            2,
        ),
    );
    return ctx;
}

function teardown(ctx: Ctx): void {
    if (ctx.fakePid) {
        try {
            process.kill(ctx.fakePid, "SIGKILL");
        } catch {
            /* already gone */
        }
    }
    // The native proxy is parent-watched and dies with its pi; kill any
    // survivor recorded in the hermetic instance dir so nothing lingers.
    const instancesDir = path.join(ctx.xdg.state, "billion-context", "instances");
    try {
        for (const f of fs.readdirSync(instancesDir)) {
            try {
                const rec = JSON.parse(
                    fs.readFileSync(path.join(instancesDir, f), "utf8"),
                ) as { pid?: number };
                if (typeof rec.pid === "number" && rec.pid > 0) {
                    try {
                        process.kill(rec.pid, "SIGKILL");
                    } catch {
                        /* already gone */
                    }
                }
            } catch {
                /* unreadable record */
            }
        }
    } catch {
        /* no instances dir */
    }
}

function piRun(
    ctx: Ctx,
    prompt: string,
    opts: { resume?: boolean } = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
    const args = ["-p", "--model", "fake/fake-model"];
    if (opts.resume) args.push("--continue");
    args.push(prompt);
    const tag = opts.resume ? "turn2" : "turn1";
    const outFile = path.join(ctx.work, `${tag}.out`);
    const errFile = path.join(ctx.work, `${tag}.err`);
    return new Promise((resolve, reject) => {
        const child = spawn(PI_BIN, args, {
            cwd: ctx.piCwd,
            env: {
                ...cleanEnv(),
                PI_CODING_AGENT_DIR: ctx.piAgentDir,
                XDG_CONFIG_HOME: ctx.xdg.config,
                XDG_CACHE_HOME: ctx.xdg.cache,
                XDG_STATE_HOME: ctx.xdg.state,
                XDG_DATA_HOME: ctx.xdg.data,
            },
            stdio: ["ignore", "pipe", "pipe"],
        });
        let out = "";
        let err = "";
        child.stdout.on("data", (c) => {
            out += c;
        });
        child.stderr.on("data", (c) => {
            err += c;
        });
        const timer = setTimeout(() => {
            try {
                child.kill("SIGKILL");
            } catch {
                /* noop */
            }
            reject(new Error(`pi -p timed out after ${TMO}ms`));
        }, TMO);
        child.on("exit", (code) => {
            clearTimeout(timer);
            fs.writeFileSync(outFile, out);
            fs.writeFileSync(errFile, err);
            resolve({ code: code ?? -1, stdout: out, stderr: err });
        });
    });
}

function biliLog(ctx: Ctx): string {
    try {
        return fs.readFileSync(
            path.join(ctx.xdg.state, "billion-context", "bili.log"),
            "utf8",
        );
    } catch {
        return "";
    }
}

type ReqLogEntry = { wire?: string; nmsg?: number };

function readReqLog(ctx: Ctx): ReqLogEntry[] {
    if (!fs.existsSync(ctx.reqLog)) return [];
    return fs
        .readFileSync(ctx.reqLog, "utf8")
        .split("\n")
        .filter((l) => l.trim())
        .map((l) => JSON.parse(l) as ReqLogEntry);
}

/** The egress ledger's wire-evidence rows for the session: one per forwarded
 *  request, `ids` carrying the envelope cmd the SERVER resolved + the bare-rid
 *  ack it returned (#8753④). */
function egressEvidence(ctx: Ctx): {
    sessionCount: number;
    storedBase: number | null;
    cmds: string[];
    acks: string[];
    statuses: number[];
} {
    const dbPath = path.join(ctx.xdg.data, dataDirName(), "sessions", "index.db");
    assert.ok(fs.existsSync(dbPath), `index.db missing at ${dbPath}`);
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
        const sessions = db
            .prepare("SELECT session_id, egress_base_rid FROM sessions")
            .all() as { session_id: string; egress_base_rid: number | null }[];
        const debug = db
            .prepare("SELECT ids, status FROM egress_debug ORDER BY id")
            .all() as { ids: string | null; status: number | null }[];
        const cmds: string[] = [];
        const acks: string[] = [];
        for (const row of debug) {
            assert.ok(row.ids, "egress_debug row without ids — the envelope evidence is missing");
            const ids = JSON.parse(row.ids) as Record<string, unknown>;
            const env = ids["body.x_bili_env"] as { cmd?: string } | undefined;
            assert.ok(env && typeof env.cmd === "string", `egress_debug ids without an envelope: ${row.ids}`);
            cmds.push(env.cmd);
            const ack = ids["resp.x-bili-ack"];
            acks.push(typeof ack === "string" ? ack : String(ack));
        }
        const last = sessions[sessions.length - 1];
        return {
            sessionCount: sessions.length,
            storedBase: last && last.egress_base_rid !== null ? Number(last.egress_base_rid) : null,
            cmds,
            acks,
            statuses: debug.map((r) => Number(r.status)),
        };
    } finally {
        db.close();
    }
}

test(
    "#8782: real pi across a restart — turn 2 rides the base handshake → append, never a live-ledger create",
    { skip: skipReason },
    async (t) => {
        const ctx = await startCtx();
        t.after(() => teardown(ctx));

        // Turn 1: a FRESH process — empty ledger, the only turn where a
        // first-message bootstrap (create) is legal at all.
        const t1 = await piRun(ctx, "第一句话:记住暗号是香蕉。");
        assert.equal(t1.code, 0, `turn 1 must exit 0 (stderr: ${t1.stderr.slice(-400)})`);
        assert.match(t1.stdout, /收到/, "turn 1 must carry the fake upstream's deterministic reply");

        // Turn 2: the #8782 shape — a FRESH process resuming the session
        // (`--continue`). Its envelope state is empty; the server's ledger is
        // NOT. This must ride the base handshake and resolve to an APPEND.
        const t2 = await piRun(
            ctx,
            "第二句话:暗号是什么?一个词回答。",
            { resume: true },
        );
        assert.equal(t2.code, 0, `turn 2 must exit 0 (stderr: ${t2.stderr.slice(-400)})`);
        assert.match(t2.stdout, /收到/, "turn 2 must carry the fake upstream's deterministic reply");

        // The issue's failure mode, pinned negative: the create fence never
        // fired, and no envelope 400 of any kind.
        const log = biliLog(ctx);
        assert.ok(log.length > 0, "bili.log must exist — the egress plane did not run (was it armed?)");
        assert.ok(
            !log.includes("envelope_create_not_first"),
            `#8782 regression: the create fence fired — ${log.split("\n").filter((l) => l.includes("envelope_create_not_first")).join(" | ").slice(0, 400)}`,
        );
        assert.ok(
            !log.includes("envelope_base_mismatch"),
            "the base handshake diverged — the branch/id scheme must be stable across restarts",
        );
        assert.equal(
            log.split("base handshake resolved").length - 1,
            1,
            "exactly one base-handshake resolution (turn 2; turn 1's empty-ledger bootstrap resolves without a prefix scan)",
        );

        // The ledger evidence: one session across both turns (sid stability
        // IS part of the failure class), create ONLY on the empty ledger,
        // append from turn 2 on, the ack boundary advancing, and the stored
        // base equal to the last ack (#8753① persistence).
        const ev = egressEvidence(ctx);
        assert.equal(ev.sessionCount, 1, "both turns must ride ONE session — a drifted sid would fork the ledger");
        assert.deepEqual(ev.cmds, ["create", "append"], "the server-resolved envelope sequence: first-message create, then APPEND (the #8782 acceptance criterion)");
        assert.deepEqual(ev.statuses, [200, 200], "both turns must reach the upstream with 200");
        assert.equal(ev.acks.length, 2);
        assert.match(ev.acks[0], /^\d+$/, "the ack is the bare base rid (#8753④)");
        assert.match(ev.acks[1], /^\d+$/, "the ack is the bare base rid (#8753④)");
        assert.ok(
            Number(ev.acks[1]) > Number(ev.acks[0]),
            `the ack boundary must advance across turns (${ev.acks[0]} → ${ev.acks[1]})`,
        );
        assert.equal(
            ev.storedBase,
            Number(ev.acks[1]),
            "sessions.egress_base_rid must hold the last acked boundary (#8753①)",
        );

        // The wire: exactly two upstream requests, the second carrying the
        // grown branch (more conversation elements than turn 1).
        const reqs = readReqLog(ctx);
        assert.equal(reqs.length, 2, "exactly two upstream requests — no retried/extra turns");
        assert.ok(reqs.every((r) => r.wire === "openai"), "the pi lane speaks the openai wire");
        assert.ok(
            (reqs[1].nmsg ?? 0) > (reqs[0].nmsg ?? 0),
            `turn 2 must ride the grown branch (nmsg ${reqs[0].nmsg} → ${reqs[1].nmsg})`,
        );
    },
);