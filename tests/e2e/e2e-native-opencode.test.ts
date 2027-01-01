// E2E: REAL `opencode` (native plugin lane) through bili's native extension
// (#1267, split from #1239). Sibling of e2e-native-pi.test.ts (#1246): a
// deterministic fake chat-completions upstream scripts the model, so the whole
// native chain — proxy bootstrap, URL interception, x-bili-plugin stamping,
// ACP tool registration, plugin-tool execution (acp_status / compress) and
// REAL compression — runs in-process with zero tokens and no network. Gated by
// ACP_TEST_E2E_OC_NATIVE=1 (needs `npm run build` first — the plugin loads
// dist/agent/opencode-native.js). E2E_OC_BIN selects the binary: opencode 1.x
// exercises the V1 `.server()` tool lane (zod interop), 2.x the V2 `setup`
// tool-transform lane; both register the same tool set, so one suite drives
// either.
//
// Assertions map 1:1 to #1239's acceptance list:
//   1. traffic is intercepted + plugin-mode claimed (x-bili-plugin: opencode + ses_ id)
//   2. session binding + status reachable (live /__bili/plugin/status endpoint —
//      the /acp slash command itself is TUI-only; `run` dispatches no commands)
//   3. acp_status executes and returns the kernel status report
//   4. compress executes and PRODUCES compression (blocks + saved tokens), with
//      the plugin-mode carrier (tool call + result pair) visible in follow-up history
//
// opencode-specific mechanics vs the pi lane:
// - Config lives at $XDG_CONFIG_HOME/opencode/opencode.json; the plugin entry is
//   a bare dist path on 1.x but MUST be a wrapper directory (index.js re-export)
//   on 2.x.
// - v2 `run` rides a managed `serve --service` process on a channel-derived
//   FIXED port; the suite pins service.json to a unique free port per context so
//   runs can never collide with external services or each other, and teardown
//   kills the recorded service pid.
// - Both versions fire a side-channel title-generation request that shares our
//   queue key; the fake recognizes it and answers inertly (see
//   fake-upstream-chat.mjs).
// - cwd stays OUTSIDE the repo tree (#815): opencode walks up for AGENTS.md and
//   project config, and this repo's AGENTS.md carries literal <acp> examples.

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { assertPortDead } from "../port-race.js";
import { dataDirName } from "../../src/paths.js";
import { DatabaseSync } from "node:sqlite";

const OC_BIN = process.env.E2E_OC_BIN ?? "opencode";
const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const OC_NATIVE_ENTRY = path.join(REPO_ROOT, "dist/agent/opencode-native.js");
const FAKE_UPSTREAM = path.join(import.meta.dirname, "fake-upstream-chat.mjs");
const TMO = Number(process.env.E2E_TMO ?? 180_000);

const WORK_ROOT = path.join(process.cwd(), "tmp");
fs.mkdirSync(WORK_ROOT, { recursive: true });
// Sibling of the checkout works locally and on CI runners; os.tmpdir() is only
// a fallback because some hosts point it INSIDE the workspace tree (#815 trap).
function pickCwdRoot(): string {
  try {
    const sibling = path.join(path.dirname(REPO_ROOT), "billion-context-e2e-native-oc");
    fs.mkdirSync(sibling, { recursive: true });
    return sibling;
  } catch {
    return os.tmpdir();
  }
}
const CWD_ROOT = pickCwdRoot();

const ACP_TOOLS = [
  "compress",
  "decompress",
  "search_context",
  "acp_status",
  "acp_cache",
] as const;

function ocVersion(bin: string): { major: number | null; raw: string } {
  try {
    const raw = spawnSync(bin, ["--version"], { timeout: 15_000 })
      .stdout.toString()
      .trim();
    const m = raw.match(/(\d+)\./);
    return { major: m ? Number(m[1]) : null, raw };
  } catch {
    return { major: null, raw: "" };
  }
}

const run = process.env.ACP_TEST_E2E_OC_NATIVE === "1";
const info = run ? ocVersion(OC_BIN) : { major: null as number | null, raw: "" };
const skipReason = !run
  ? "set ACP_TEST_E2E_OC_NATIVE=1 (real opencode + local fake upstream; deterministic, zero tokens)"
  : info.major === null
    ? `opencode binary "${OC_BIN}" missing or unparseable version (${info.raw})`
    : undefined;
const suiteSkipReason =
  skipReason ??
  (!fs.existsSync(OC_NATIVE_ENTRY)
    ? "dist/agent/opencode-native.js missing — run `npm run build` first"
    : undefined);
const checkOnly = process.env.E2E_CHECK === "1";

/** Deterministic filler: bulky, unique per line, carried verbatim in the prompt. */
function filler(lines: number): string {
  const out: string[] = [];
  for (let n = 0; n < lines; n += 1) {
    out.push(`filler line ${n}: 哨兵值=${n} words ${n * 7} ${"x".repeat(30)}`);
  }
  return out.join("\n");
}

type OracleEntry = {
  t: number;
  stream: boolean;
  plugin: string | null;
  conv: string | null;
  tools: string[];
  nmsg: number;
  roles: string;
  acpRefs: string[];
  toolResults: { name: string; content: string }[];
  queueIdx: number;
  toolName: string | null;
  lastUser: string;
  lastUserRef: string | null;
  title?: boolean;
};

function readOracle(reqLog: string): OracleEntry[] {
  if (!fs.existsSync(reqLog)) return [];
  return fs
    .readFileSync(reqLog, "utf8")
    .split("\n")
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as OracleEntry);
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer().listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      srv.close(() =>
        typeof addr === "object" && addr ? resolve(addr.port) : reject(new Error("no port")),
      );
    });
  });
}

async function waitFor(url: string, ms: number, label: string): Promise<void> {
  const deadline = Date.now() + ms;
  for (;;) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      /* not up yet */
    }
    if (Date.now() > deadline) throw new Error(`${label} did not come up within ${ms}ms`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

type Ctx = {
  work: string;
  ocCwd: string;
  homeDir: string;
  tmdir: string;
  xdg: { config: string; cache: string; state: string; data: string };
  svcPort: number;
  fakePort: number;
  svcProbed: boolean;
  fakePid?: number;
  reqLog: string;
};

function cleanEnv(): NodeJS.ProcessEnv {
  // This suite may run INSIDE a bili-driven shell (BILLION_CONTEXT_PROXY et
  // al. preset): the native lane must bootstrap its OWN proxy, so every bili
  // side-channel has to go. Host opencode overrides leak real sessions too.
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (
      key.startsWith("BILI") ||
      key.startsWith("BILLION_CONTEXT") ||
      key.startsWith("ACP_") ||
      key.startsWith("OPENCODE")
    )
      delete env[key];
  }
  // #6480 flipped the absent-default to pure-sqlite (JSON envelope writer
  // off) — this suite asserts the legacy JSON persistence surface, so pin
  // the dual-write writer explicitly.
  env.BILI_STORAGE_JSON_WRITER = "on";
  // NODE_TEST_CONTEXT: set by the node:test runner and inherited by the spawned
  // client — the native entry deliberately stands down inside node:test (unit-
  // test guard), which would silently disable the bootstrap this suite
  // exercises. The spawned opencode is a real client, not a test context.
  for (const key of [
    "NODE_EXTRA_CA_CERTS",
    "NODE_OPTIONS",
    "NODE_TEST_CONTEXT",
    "NO_COLOR",
    "ELECTRON_RUN_AS_NODE",
  ])
    delete env[key];
  return env;
}

async function startCtx(): Promise<Ctx> {
  const work = fs.mkdtempSync(path.join(WORK_ROOT, "e2e-native-opencode-"));
  const ctx: Ctx = {
    work,
    ocCwd: fs.mkdtempSync(path.join(CWD_ROOT, "cwd-")),
    homeDir: path.join(work, "home"),
    tmdir: path.join(work, "tmdir"),
    xdg: {
      config: path.join(work, "xdg-config"),
      cache: path.join(work, "xdg-cache"),
      state: path.join(work, "xdg-state"),
      data: path.join(work, "xdg-data"),
    },
    svcPort: await freePort(),
    fakePort: await freePort(),
    svcProbed: false,
    reqLog: path.join(work, "fake-chat-requests.jsonl"),
  };
  for (const d of [
    ctx.ocCwd,
    ctx.homeDir,
    ctx.tmdir,
    ctx.xdg.config,
    ctx.xdg.cache,
    ctx.xdg.state,
    ctx.xdg.data,
    path.join(ctx.xdg.config, "opencode"),
    path.join(ctx.xdg.config, "billion-context"),
  ])
    fs.mkdirSync(d, { recursive: true });

  // v2 managed-service pin: `run` otherwise rides a shared `serve --service`
  // on a fixed channel-derived port — a unique port per context keeps this
  // hermetic (v1 ignores service.json).
  fs.writeFileSync(
    path.join(ctx.xdg.config, "opencode", "service.json"),
    JSON.stringify({ port: ctx.svcPort }),
  );

  // Plugin injection shape differs by major: 1.x accepts the bare dist file,
  // 2.x requires a directory whose index.js re-exports the plugin.
  let pluginEntry: string;
  if ((info.major ?? 0) >= 2) {
    const wrapper = path.join(ctx.work, "oc-plugin");
    fs.mkdirSync(wrapper, { recursive: true });
    fs.writeFileSync(
      path.join(wrapper, "index.js"),
      `export { default } from ${JSON.stringify(OC_NATIVE_ENTRY)};\n`,
    );
    pluginEntry = wrapper;
  } else {
    pluginEntry = OC_NATIVE_ENTRY;
  }

  fs.writeFileSync(
    path.join(ctx.xdg.config, "opencode", "opencode.json"),
    JSON.stringify(
      {
        provider: {
          fake: {
            npm: "@ai-sdk/openai-compatible",
            name: "FakeE2E",
            options: {
              baseURL: `http://127.0.0.1:${ctx.fakePort}/v1`,
              apiKey: "e2e-fake-key",
            },
            models: {
              "fake-model": {
                name: "Fake Model",
                limit: { context: 60000, output: 4096 },
              },
            },
          },
        },
        plugin: [pluginEntry],
      },
      null,
      2,
    ),
  );

  // Deterministic fold zone: the kernel's protected zone is the union of the
  // last N messages (default 5) AND a backward token walk up to
  // preserveRecentTokens (default 5000) — in a small e2e session that walk
  // swallows the whole history, so even an old filler stays "entirely within
  // the protected zone". Zeroing it leaves only the message-count rule, which
  // the two push-back runs clear deterministically.
  fs.writeFileSync(
    path.join(ctx.xdg.config, "billion-context", "billion-context.json"),
    JSON.stringify({ compress: { preserveRecentTokens: 0 } }, null, 2),
  );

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
  await waitFor(`http://127.0.0.1:${ctx.fakePort}/v1/models`, 15_000, "fake chat upstream");
  return ctx;
}

type InstanceRecord = { pid?: number; origin?: string; startedAt?: number; lane?: string };

function instanceRecords(ctx: Ctx): InstanceRecord[] {
  const dir = path.join(ctx.xdg.state, "billion-context", "instances");
  const out: InstanceRecord[] = [];
  try {
    for (const f of fs.readdirSync(dir)) {
      try {
        out.push(JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")) as InstanceRecord);
      } catch {
        /* unreadable record */
      }
    }
  } catch {
    /* no instances dir */
  }
  return out;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Graceful stop so persisted state is observable on disk. */
async function stopProxiesGracefully(ctx: Ctx): Promise<void> {
  for (const rec of instanceRecords(ctx)) {
    if (typeof rec.pid === "number" && rec.pid > 0) {
      try {
        process.kill(rec.pid, "SIGTERM");
      } catch {
        /* already gone */
      }
    }
  }
  // Wait for actual EXIT, not a blind sleep: the product drains keep-alives
  // BEFORE flushing sessions on SIGTERM (SHUTDOWN_DRAIN_GRACE_MS = 10s
  // backstop), so a fixed short read can land pre-flush and flake
  // ("proxy must persist the session", #4599). Exit ⇒ flush completed.
  await awaitProxyExit(ctx, 20_000);
}

/** Wait (bounded) for the parent-watched proxy to exit so the next run starts
 *  clean instead of racing a mid-shutdown attach. */
async function awaitProxyExit(ctx: Ctx, timeoutMs = 10_000): Promise<void> {
  const started = Date.now();
  for (;;) {
    const live = instanceRecords(ctx).filter(
      (rec) => typeof rec.pid === "number" && rec.pid > 0 && pidAlive(rec.pid),
    );
    if (live.length === 0 || Date.now() - started > timeoutMs) return;
    await new Promise((r) => setTimeout(r, 100));
  }
}

function teardown(ctx: Ctx): void {
  if (ctx.fakePid) {
    try {
      process.kill(ctx.fakePid, "SIGKILL");
    } catch {
      /* already gone */
    }
  }
  // v2 managed service outlives the CLI — kill the recorded pid.
  try {
    const svc = JSON.parse(
      fs.readFileSync(path.join(ctx.xdg.state, "opencode", "service.json"), "utf8"),
    ) as { pid?: number };
    if (typeof svc.pid === "number" && svc.pid > 0) {
      try {
        process.kill(svc.pid, "SIGKILL");
      } catch {
        /* already gone */
      }
    }
  } catch {
    /* no service record */
  }
  // The native proxy is parent-watched and dies with its client; kill any
  // survivor recorded in the hermetic instance dir so nothing lingers.
  for (const rec of instanceRecords(ctx)) {
    if (typeof rec.pid === "number" && rec.pid > 0) {
      try {
        process.kill(rec.pid, "SIGKILL");
      } catch {
        /* already gone */
      }
    }
  }
}

async function ocRun(
  ctx: Ctx,
  prompt: string,
  opts: { session?: string } = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  if (!ctx.svcProbed) {
    // #1689: only before the first run — afterwards the managed service
    // legitimately holds svcPort, so re-probing would always throw.
    ctx.svcProbed = true;
    await assertPortDead(ctx.svcPort);
  }
  const args = ["run", "-m", "fake/fake-model", "--dangerously-skip-permissions"];
  if (opts.session) args.push("-s", opts.session);
  args.push(prompt);
  const outFile = path.join(ctx.work, `oc-${Date.now()}.out`);
  const errFile = path.join(ctx.work, `oc-${Date.now()}.err`);
  return new Promise((resolve, reject) => {
    const child = spawn(OC_BIN, args, {
      cwd: ctx.ocCwd,
      env: {
        ...cleanEnv(),
        // Pure-SQLite is the default storage writer now (2026-11-13): this lane
        // asserts the JSONL session envelopes — pin dual-write so coverage does
        // not depend on the default (pure-SQLite path: unit tests + gate).
        BILI_STORAGE_JSON_WRITER: "1",
        HOME: ctx.homeDir,
        TMPDIR: ctx.tmdir,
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
      reject(new Error(`opencode run timed out after ${TMO}ms`));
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

type SessionFile = {
  requests?: number;
  payload?: {
    metadata?: { pluginAgent?: string };
    stats?: { requests?: number };
    state?: { blocks?: unknown };
  };
};

function sessionFiles(ctx: Ctx): { file: string; parsed: SessionFile }[] {
  const dir = path.join(ctx.xdg.data, dataDirName(), "sessions");
  const out: { file: string; parsed: SessionFile }[] = [];
  try {
    for (const prov of fs.readdirSync(dir)) {
      const provDir = path.join(dir, prov);
      let entries: string[];
      try {
        entries = fs.readdirSync(provDir);
      } catch {
        continue; // not a directory (e.g. .bili-migration markers)
      }
      for (const f of entries) {
        if (!f.endsWith(".json")) continue;
        try {
          out.push({
            file: path.join(dir, prov, f),
            parsed: JSON.parse(fs.readFileSync(path.join(dir, prov, f), "utf8")) as SessionFile,
          });
        } catch {
          /* unreadable session */
        }
      }
    }
  } catch {
    /* no sessions dir */
  }
  return out;
}



/**
 * Egress-on (index-only) sessions persist to the SQLite `sessions` core table
 * in <sessions>/index.db, NOT to a legacy JSON envelope. Returns each persisted
 * session's id + pluginAgent binding. metadata_json is the session metadata
 * object (pluginAgent lives there); namespace is the denormalized agent column
 * (defaults to "proxy") and serves as a fallback binding source.
 */
function persistedSessions(ctx: Ctx): { sessionId: string; pluginAgent: string | undefined }[] {
  const dbPath = path.join(ctx.xdg.data, dataDirName(), "sessions", "index.db");
  if (!fs.existsSync(dbPath)) return [];
  let db: InstanceType<typeof DatabaseSync> | null = null;
  const out: { sessionId: string; pluginAgent: string | undefined }[] = [];
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const rows = db
      .prepare("SELECT session_id, namespace, metadata_json FROM sessions")
      .all() as { session_id?: string; namespace?: string; metadata_json?: string }[];
    for (const row of rows) {
      if (!row.session_id) continue;
      let pluginAgent: string | undefined;
      try {
        const md = JSON.parse(row.metadata_json ?? "{}") as { pluginAgent?: unknown };
        if (typeof md.pluginAgent === "string") pluginAgent = md.pluginAgent;
      } catch {
        /* corrupt metadata → fall back to namespace */
      }
      if (pluginAgent === undefined && row.namespace !== undefined && row.namespace !== "proxy") {
        pluginAgent = row.namespace;
      }
      out.push({ sessionId: row.session_id, pluginAgent });
    }
  } catch {
    /* db locked / mid-write / not created yet */
  } finally {
    try {
      db?.close();
    } catch {
      /* ignore */
    }
  }
  return out;
}

/**
 * The durable postcondition for an egress-on (index-only) session: the fold's
 * summary blocks land in the SQLite block ledger (<sessions>/index.db →
 * egress_block_state), NOT in a legacy JSON envelope. The egress plane is
 * DEFAULT-ON (knobs.ts egressPlaneGateOn, 2026-12-09 owner ruling) and
 * egress-on sessions persist index-only, so the JSON envelope writer never
 * carries these blocks — an envelope-based check can never observe them.
 * #3269 still applies: per-turn saves are debounced (~500ms) and the client
 * exits before that window, so the final state lands during the proxy's
 * graceful-shutdown flush; poll the ledger instead of assuming a fixed sleep.
 */
function persistedBlockCount(ctx: Ctx): number {
  const dbPath = path.join(ctx.xdg.data, dataDirName(), "sessions", "index.db");
  if (!fs.existsSync(dbPath)) return 0;
  let db: InstanceType<typeof DatabaseSync> | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const row = db
      .prepare("SELECT COUNT(*) AS n FROM egress_block_state")
      .get() as { n?: number | bigint } | undefined;
    return Number(row?.n ?? 0);
  } catch {
    return 0; // db locked / mid-write / not created yet — keep polling
  } finally {
    try {
      db?.close();
    } catch {
      /* ignore */
    }
  }
}

async function waitForPersistedBlocks(ctx: Ctx, timeoutMs: number): Promise<void> {
  const started = Date.now();
  for (;;) {
    const n = persistedBlockCount(ctx);
    if (n >= 1) return;
    if (Date.now() - started > timeoutMs) {
      const livePids = instanceRecords(ctx)
        .map((rec) => rec.pid)
        .filter((pid): pid is number => typeof pid === "number" && pid > 0 && pidAlive(pid));
      assert.fail(
        `no compressed block landed in the egress block ledger after ${timeoutMs}ms ` +
          `(egress_block_state rows: ${n}, live proxy pids: [${livePids.join(",")}])\n` +
          `bili.log tail:\n${biliLog(ctx).split("\n").slice(-30).join("\n") || "(empty)"}`,
      );
    }
    await new Promise((r) => setTimeout(r, 100));
  }
}

/**
 * #9570: the machine-readable compress verdicts that landed on disk — the
 * block plane's snapshot payload (egress_block_state.compressResult, the
 * fold's birth blocks) and the session plane's last-attempt record
 * (session_ext "compress:last-result", every dispatch incl. refusals).
 * "Did the fold happen / why not" is answered by READING THESE ROWS, never
 * by matching the receipt text.
 */
function persistedCompressVerdicts(ctx: Ctx): {
  blockCodes: string[];
  lastResult: { code?: string; blocksCreated?: number; tokensCompressed?: number } | null;
} {
  const dbPath = path.join(ctx.xdg.data, dataDirName(), "sessions", "index.db");
  const blockCodes: string[] = [];
  let lastResult: { code?: string; blocksCreated?: number; tokensCompressed?: number } | null = null;
  if (!fs.existsSync(dbPath)) return { blockCodes, lastResult };
  let db: InstanceType<typeof DatabaseSync> | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const rows = db.prepare("SELECT payload FROM egress_block_state").all() as { payload?: string }[];
    for (const row of rows) {
      try {
        const snap = JSON.parse(row.payload ?? "{}") as { compressResult?: { code?: string } };
        if (typeof snap.compressResult?.code === "string") blockCodes.push(snap.compressResult.code);
      } catch {
        /* row mid-write */
      }
    }
    const ext = db
      .prepare("SELECT value_json FROM session_ext WHERE key = 'compress:last-result'")
      .all() as { value_json?: string }[];
    for (const row of ext) {
      try {
        lastResult = JSON.parse(row.value_json ?? "null");
      } catch {
        /* mid-write */
      }
    }
  } catch {
    /* db locked / mid-write / not created yet */
  } finally {
    try {
      db?.close();
    } catch {
      /* ignore */
    }
  }
  return { blockCodes, lastResult };
}

test(
  "preflight: opencode binary + built dist + fake upstream (E2E_CHECK)",
  { skip: skipReason },
  async (t) => {
    assert.ok(info.major !== null, `opencode binary "${OC_BIN}" must report a version`);
    assert.ok(
      fs.existsSync(OC_NATIVE_ENTRY),
      `dist entry ${OC_NATIVE_ENTRY} missing — run \`npm run build\``,
    );
    const ctx = await startCtx();
    t.after(() => teardown(ctx));
    const oracle = readOracle(ctx.reqLog);
    assert.equal(oracle.length, 0, "no requests before any opencode run");
  },
);

if (checkOnly) {
  // E2E_CHECK=1 stops after the zero-token preflight above.
} else {
  test(
    "native opencode one-shot: intercepted, plugin-stamped, ACP tools registered, acp_status executes",
    { skip: suiteSkipReason },
    async (t) => {
      const ctx = await startCtx();
      t.after(() => teardown(ctx));

      const r = await ocRun(ctx, "请调用acp_status");
      assert.equal(
        r.code,
        0,
        `opencode run failed (code=${r.code}); stderr:\n${r.stderr}`,
      );
      assert.match(
        r.stdout,
        /收到#done/,
        `run should finish the scripted loop; stdout:\n${r.stdout}`,
      );

      const oracle = readOracle(ctx.reqLog);
      assert.ok(
        oracle.length >= 2,
        `expected >=2 upstream requests (tool call + result), got ${oracle.length}`,
      );
      // Interception + claim: EVERY forwarded request carries the plugin
      // identity — including the title side-channel row.
      for (const o of oracle) {
        assert.equal(
          o.plugin,
          "opencode",
          `request must be plugin-stamped (x-bili-plugin), got ${o.plugin}`,
        );
        assert.ok(
          o.conv !== null && /^ses_/.test(o.conv),
          `request must carry an opencode session id, got ${o.conv}`,
        );
      }
      assert.equal(
        new Set(oracle.map((o) => o.conv)).size,
        1,
        "one session across the run",
      );
      const withAcp = oracle.filter((o) => ACP_TOOLS.every((name) => o.tools.includes(name)));
      assert.ok(
        withAcp.length >= 1,
        `ACP tools must be registered on model requests, got rows: ${JSON.stringify(oracle.map((o) => o.tools)).slice(0, 400)}`,
      );
      const statusRow = oracle.find((o) => o.toolResults.some((tr) => tr.name === "acp_status"));
      const statusResult = statusRow
        ? statusRow.toolResults.find((tr) => tr.name === "acp_status")
        : undefined;
      assert.ok(statusResult, "acp_status must have been called and its result re-sent");
      // The report surface differs by lane: 1.x re-sends the plain
      // "ACTIVE SURFACE … CONTEXT BREAKDOWN" text; 2.x re-sends the boxed
      // "ACP Context Analysis" panel (truncated to 160 chars by the oracle).
      const shown = statusResult.content.slice(0, 160);
      assert.match(
        statusResult.content,
        /ACP Context Analysis|ACTIVE SURFACE/,
        `acp_status result must be the kernel status report, got: ${shown}`,
      );
      assert.match(
        statusResult.content,
        /billion-context[ @]/,
        `acp_status result must carry the bili version stamp, got: ${shown}`,
      );

      await stopProxiesGracefully(ctx);
      // egress-on (index-only) sessions persist to the SQLite `sessions` core
      // table in <sessions>/index.db, not the legacy JSON envelope — check both.
      const envelopeSessions = sessionFiles(ctx);
      const indexSessions = persistedSessions(ctx);
      assert.ok(
        envelopeSessions.length >= 1 || indexSessions.length >= 1,
        "proxy must persist the session",
      );
      assert.ok(
        envelopeSessions.every((s) => s.parsed.payload?.metadata?.pluginAgent === "opencode"),
        `sessions must bind pluginAgent=opencode, got ${JSON.stringify(envelopeSessions.map((s) => s.parsed.payload?.metadata?.pluginAgent))}`,
      );
      assert.ok(
        indexSessions.every((s) => s.pluginAgent === "opencode"),
        `sessions must bind pluginAgent=opencode, got ${JSON.stringify(indexSessions.map((s) => s.pluginAgent))}`,
      );
    },
  );

  test(
    "native opencode compress: model-invoked compress really folds context",
    { skip: suiteSkipReason },
    async (t) => {
      const ctx = await startCtx();
      t.after(() => teardown(ctx));

      // Run one loads ~7.6KB of tagged user filler. The kernel protects the
      // last 5 messages + the most recent user message, so two plain
      // intermediate runs (-s <session>) push the filler outside that zone
      // before the final run scripts the model to fold it.
      const load = await ocRun(ctx, filler(120));
      assert.equal(
        load.code,
        0,
        `load run failed (code=${load.code}); stderr:\n${load.stderr}`,
      );
      assert.match(
        load.stdout,
        /收到#done/,
        `load run should finish; stdout:\n${load.stdout}`,
      );

      const rows1 = readOracle(ctx.reqLog);
      const conv = rows1.find((o) => o.conv)?.conv ?? null;
      assert.ok(conv !== null && /^ses_/.test(conv), "run one must establish a session");
      // #1699: skip the v2 title side-channel row — it re-sends the same
      // filler text to the title model, and after intent-based routing it
      // arrives VERBATIM (no ref tags, no tools); whichever of the two lands
      // first in the reqLog is a race, so filter on the title marker.
      const fillerRow = rows1.find((o) => o.lastUser.includes("filler line 0") && !o.title);
      assert.ok(fillerRow, "filler prompt must reach the upstream (oracle)");
      const targetRef = fillerRow.lastUserRef;
      assert.ok(
        targetRef !== null && /^m\d{5}$/.test(targetRef),
        `filler message must carry its ACP ref tag, got ${targetRef} (row: ${JSON.stringify(fillerRow).slice(0, 200)})`,
      );
      // #1699 pin: any title rows present must be verbatim side-channel
      // traffic — no kernel ref tags and no injected ACP tools — while the
      // main turn above carries its ref. v1 title calls carry neither the
      // v2 agent header nor max_tokens, so they were never side-classified
      // (pre-existing v1 behavior, unchanged by this PR); gate on v2.
      if ((info.major ?? 0) >= 2) {
        for (const t of rows1.filter((o) => o.title)) {
        assert.equal(
          t.lastUserRef,
          null,
          `title side-channel must route verbatim (no ref tags), got ${t.lastUserRef}`,
        );
        assert.ok(
          !t.tools.includes("compress"),
          `title side-channel must not receive injected tools, got ${JSON.stringify(t.tools)}`,
        );
        }
      }

      await awaitProxyExit(ctx);

      for (const [round, label] of [[2, "followup e2e round two"], [3, "followup e2e round three"]] as const) {
        const push = await ocRun(ctx, label, { session: conv });
        assert.equal(
          push.code,
          0,
          `push-back run ${round} failed (code=${push.code}); stderr:\n${push.stderr}`,
        );
        assert.match(
          push.stdout,
          /收到#done/,
          `push-back run ${round} should finish; stdout:\n${push.stdout}`,
        );
      }

      const foldPrompt =
        "请调用compress " +
        JSON.stringify({
          content: [{ startId: targetRef, endId: targetRef, summary: "e2e fold: run-one filler" }],
        });
      const fold = await ocRun(ctx, foldPrompt, { session: conv });
      assert.equal(
        fold.code,
        0,
        `fold run failed (code=${fold.code}); stderr:\n${fold.stderr}`,
      );
      assert.match(
        fold.stdout,
        /收到#done/,
        `fold run should finish the scripted loop; stdout:\n${fold.stdout}`,
      );

      const oracle = readOracle(ctx.reqLog);
      const rows2 = oracle.slice(rows1.length);
      assert.ok(
        rows2.length >= 2,
        `fold run must reach the upstream, got ${rows2.length} rows`,
      );
      for (const o of rows2) {
        assert.equal(o.plugin, "opencode", "fold-run request must stay plugin-stamped");
        assert.equal(o.conv, conv, "fold run must continue the SAME session");
      }
      const foldRows = oracle.filter((o) => o.toolResults.some((tr) => tr.name === "compress"));
      const compressResult = foldRows[0]?.toolResults.find((tr) => tr.name === "compress")?.content;
      assert.ok(compressResult !== undefined, "compress must have been called and its result re-sent");
      assert.doesNotMatch(
        compressResult,
        /FAILED|Validation failed/,
        `compress must succeed, got: ${compressResult.slice(0, 200)}`,
      );
      assert.match(
        compressResult,
        /\[Compressed m\d+[–-]m\d+ → \d+ block\(s\), ~\d+ tokens saved\.\]/,
        `compress result must report the fold, got: ${compressResult.slice(0, 200)}`,
      );
      // Plugin-mode carrier: the tool call AND its result ride in follow-up
      // history — the agent owns compression, nothing is injected.
      const carrierRow = foldRows[0];
      assert.ok(
        carrierRow !== undefined && carrierRow.roles.includes("tool"),
        `follow-up request must carry the tool-result role, got roles=${carrierRow?.roles}`,
      );

      assert.match(
        biliLog(ctx),
        /tool compress executed via plugin/,
        "proxy must log the plugin-channel compress execution",
      );

      await stopProxiesGracefully(ctx);
      // The fold's blocks land on disk during the proxy's graceful-shutdown
      // flush; wait for that postcondition instead of assuming a fixed sleep
      // (#3269: same commit red→green on rerun).
      await waitForPersistedBlocks(ctx, 20_000);

      // #9570: the verdict is readable from the TABLES, not from the receipt
      // text — success rides the block plane (the fold's birth blocks carry
      // the compressResult record), and the session plane carries the
      // last-attempt record (session_ext "compress:last-result").
      const verdicts = persistedCompressVerdicts(ctx);
      assert.ok(
        verdicts.blockCodes.length >= 1 &&
          verdicts.blockCodes.every((c) => c === "applied" || c === "partial"),
        `the fold's blocks must carry a successful compressResult code, got ${JSON.stringify(verdicts.blockCodes)}`,
      );
      assert.ok(
        verdicts.lastResult !== null &&
          (verdicts.lastResult.code === "applied" || verdicts.lastResult.code === "partial"),
        `session_ext must carry the fold's verdict record, got ${JSON.stringify(verdicts.lastResult)}`,
      );
      assert.ok(
        (verdicts.lastResult?.blocksCreated ?? 0) >= 1,
        `the recorded verdict must count the birthed blocks, got ${JSON.stringify(verdicts.lastResult)}`,
      );
    },
  );

  test(
    "status endpoint: live proxy answers ok for the bound conversation (/acp analog)",
    { skip: suiteSkipReason },
    async (t) => {
      const ctx = await startCtx();
      t.after(() => teardown(ctx));

      const r = await ocRun(ctx, "hello e2e");
      assert.equal(
        r.code,
        0,
        `run failed (code=${r.code}); stderr:\n${r.stderr}`,
      );
      const conv = readOracle(ctx.reqLog).find((o) => o.conv)?.conv ?? null;
      assert.ok(conv !== null, "run must carry the session id upstream");

      // The /acp slash command is TUI-only (`run` dispatches no commands), so
      // the binding proof goes through the endpoint /acp consumes: probe it via
      // the hermetic instance record right while the proxy is still alive.
      const recs = instanceRecords(ctx);
      assert.ok(recs.length >= 1, "instance record must exist after a native run");
      const rec = [...recs].sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0))[0];
      assert.ok(
        typeof rec.origin === "string" && rec.origin.length > 0,
        `instance record must carry the proxy origin, got: ${JSON.stringify(rec).slice(0, 120)}`,
      );
      const res = await fetch(
        `${rec.origin}/__bili/plugin/status?conversationId=${encodeURIComponent(conv)}`,
      );
      const body = (await res.json()) as { ok?: boolean; error?: string };
      assert.ok(
        res.ok,
        `status endpoint must answer 2xx (got ${res.status}: ${JSON.stringify(body).slice(0, 120)})`,
      );
      assert.equal(
        body.ok,
        true,
        `status must resolve the bound conversation (got ${JSON.stringify(body).slice(0, 120)})`,
      );
    },
  );
}
