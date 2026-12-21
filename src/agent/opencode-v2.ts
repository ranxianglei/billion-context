// Shared OpenCode 2.x (V2 plugin API) setup factory — one implementation of
// tool registration / header stamping / context-window refresh / compaction
// boundary reporting used by BOTH deployment modes:
//   - launcher mode: src/agent/opencode.ts (proxy pointed at by config/env)
//   - native mode:   src/agent/opencode-native.ts (self-spawned proxy)
// Keeping the protocol logic here means the two modes cannot drift apart.
//
// No acp-kernel, no compression logic — the proxy is the single compression
// authority. (The envelope SDK — envelope-attach.ts — is the one wire-format
// touchpoint: it detects the wire to stamp `x_bili_env` id lists; it carries
// no compression logic and this file adds none.) Structural types only (no
// @opencode/plugin import) so this file stays loadable under both host
// generations via the object exports above it (V2 validates `{ id, setup }`;
// V1 >= 1.18.29 calls `.server()`).
//
// Runtime API facts — VERSION-SPECIFIC (the 2.x plugin surface changes between
// builds; do not generalize beyond the build named):
// - next-17444 pre-release (probed live by the author): model.request registers
//   but NEVER FIRES; http.request fires per outgoing provider request with a
//   fetch Request at e.request (mutating e.request.headers reaches the wire);
//   NO ctx.tool.reload(); command editor list/get/update/remove only (no ADD —
//   hence no /acp under V2; acp_status tool is the in-host equivalent).
// - @opencode/cli 2.0.x stable (provenance confirmed during #754 review;
//   probed live on 2.0.1 + 2.0.3): setup() is chosen over server(); BOTH
//   model.request and http.request hooks fire (e.request mutation reaches the
//   wire); ctx.tool = {reload, transform, hook} (reload EXISTS here);
//   ctx.command.transform(editor.add) CAN add commands (TUI invocation needs
//   Tab+Enter completion accept; `run` mode dispatches no slash commands at
//   all); configured `plugin` entries must be DIRECTORIES (file paths are
//   rejected with WARN "configured plugin path must be a directory"; the
//   directory's index.js is the entrypoint) — the launcher wraps this single
//   file accordingly (src/launcher.ts opencodeMajorVersion). End-to-end
//   verified on 2.0.3: true plugin mode, native tools via the plugin tool
//   endpoint, zero wire-level injection.
// - @opencode/cli 2.0.18 (probed live during #1569 triage): Context exposes
//   model/provider domains and NO ctx.catalog key at all — the
//   catalog.model.list seam below is dead on every stable build, which is why
//   x-bili-plugin-context-window never got stamped and the proxy silently
//   fell back to registry windows (#1569). The live seam is ctx.model.list()
//   → { location, data: ModelInfo[] } with ModelInfo.limit = { context,
//   output } sourced from opencode.json's provider model config; the old
//   catalog seam is kept as a hedge for builds that expose it.
// - npm dev builds 2026-09-13 / 2026-09-14 (probed live during #754 review):
//   first loads plugins via V1 server() only; second exposes setup() but has
//   no ctx.session / ctx.tool at all. Adjacent dev builds disagree with each
//   other and with both of the above.
// Consequence: every registration below uses optional chaining so the plugin
// is inert-safe on any surface; when no seam fires, sessions transparently run
// in proxy mode (wire-level tool injection) instead of failing. Tools stay
// registered synchronously from bundled schemas (exact parity with the proxy's
// openai tool list, src/compress-tool.ts) because reload-based refresh is not
// available on all observed surfaces.

import { randomUUID } from "node:crypto";
import { ACP_TOOLS_OPENAI, ABSORB_TOOL_OPENAI } from "../compress-tool.js";
import { opencodeV2MsgIdList, stampedMsgIdsHeaderFromList } from "./opencode-v2-msgids.js";
import { alignedMsgIdsForWireAuto, harvestOpencodeMsgIds, harvestState } from "./opencode-msgids.js";
import * as pfChannel from "./pf-channel.js";
import { asciiHeaderValue, fetchManifest, fetchProxyVersion, fetchStatus, fitNoticeDescription, forwardTool, postIdentityRegister, postPluginPrepare, postPluginUsage, proxyBaseFromEnv, proxyBaseFromUrl, reportCompactionBoundary, reportRuntimeInfoOnChange, V2_SYNTHETIC_TEXT } from "./shared.js";
import { applyPrepareResultToOpencodeContext, extractOpencodeSystemText, opencodeMessagesToPluginMessages, shouldUseDirectPrepare, type OpencodeContextEvent, type OpencodeSystemItem } from "./opencode-direct.js";
import { createForkAdopter, normalizeForkBoundary, type ForkBoundary } from "./fork-adopt.js";
import { logHostEvent } from "./host-log.js";
import { createEnvelopeAttach, envelopeWireEntries } from "./envelope-attach.js";
import { egressPlaneGateOn } from "../knobs.js";
import { featureEnabled } from "../rollout.js";
import { INCREMENTAL_TURN_MARKER_HEADER } from "./incremental-client.js";
import { replaceRequestPayload } from "./native-intercept.js";

// Server-side SIDE-request agents whose dispatches must NOT carry the turn envelope.
// The server's side lane (resolveSideLane, x-bili-plugin-agent) strips x_bili_env from
// these requests and re-serializes the stripped minimal body; a body left without any
// vendor conversation is rejected upstream and the turn ack is then dropped (the anchor
// silently vanishes from every later forward). opencode's session-title dispatch runs as
// agent "title" — skipping it here mirrors dsh-native's side-dispatch skip.
const TITLE_SIDE_AGENTS = new Set(["title"]);

// OpenCode V2 TUI renders a synthetic message as a visible Notice row from its description with no
// length gate — verified on stable 2.4.3 (TUI binary) and live on a 16 KiB /acp panel (2026-12-02).
// The ~1KB timeline cap was observed ONLY on 2026-09 2.x dev builds, which disagreed with each other
// (#877/#880); it does not exist in stable releases. Under the cap, panels go to description verbatim;
// over it, fitNoticeDescription hoists the Web UI deep link and keeps whole leading lines (#1602).
// Body-rendering clients also receive the full report, excluded from outgoing context by its message ID.
const V2_SYNTHETIC_VISIBLE_MAX = 16384;
// /acp-cache renders a report the user explicitly asked to read — unlike the
// status panel whose leading lines carry the essence, its tail (LINE ITEMS)
// is the payload, so it carries its own dedicated visible cap.
const V2_CACHE_REPORT_VISIBLE_MAX = 8192;
// #5315: dedicated id namespace of the auto-generated /acp + /acp-cache report messages — the
// outgoing hooks filter by this exact id shape, so manually pasted reports can never be caught.
const BILI_REPORT_ID_PREFIX = "msg_bili_report_";
const BILI_REPORT_ID_RE = new RegExp(`^${BILI_REPORT_ID_PREFIX}[0-9a-f]{32}$`);

type V2Registration = { dispose?: () => void | Promise<void> };

interface V2Headers {
    set(name: string, value: string): void;
}

export interface V2HttpRequestEvent {
    messages?: Array<{ id?: string; role?: string; content?: unknown }>;
    system?: OpencodeSystemItem[];
    sessionID?: unknown;
    agent?: unknown;
    model?: { providerID?: unknown; id?: unknown };
    request?: { url?: unknown; headers?: V2Headers | null };
    url?: unknown;
    headers?: Record<string, string>;
    /** http.response events only (@opencode/cli 2.2.x): the upstream reply,
     *  paired with the request that was actually sent (e.request). */
    response?: Response;
}

interface V2ToolContext {
    sessionID: string;
    // opencode 2.x passes `id`: the tool-call id of the model stream's call, the
    // same id the host resends as `tool_calls[].id`. Forwarded so the server
    // keys the fold block on it and drops the redundant inline anchor (#7478).
    id?: string;
}

interface V2ToolEditor {
    add(tool: {
        name: string;
        description?: string;
        input: unknown;
        options?: { namespace?: string; permission?: string; codemode?: boolean; pinned?: boolean };
        execute: (input: Record<string, unknown>, ctx: V2ToolContext) => Promise<{ content: string }>;
    }): void;
}

interface V2CommandInvocation {
    sessionID?: unknown;
    [key: string]: unknown;
}

interface V2CommandEditor {
    add(def: {
        name: string;
        description?: string;
        execute: (input: V2CommandInvocation) => Promise<void>;
    }): void;
}

interface V2CatalogModelEntry {
    providerID?: unknown;
    id?: unknown;
    limit?: { context?: unknown; output?: unknown };
}

export interface V2PluginContext {
    session?: {
        hook?: (name: string, cb: (e: V2HttpRequestEvent) => void | Promise<void>) => V2Registration | void | Promise<V2Registration | undefined>;
        synthetic?: (input: { id?: string; sessionID: string; text: string; description?: string; resume?: boolean }) => Promise<unknown>;
    };
    tool?: {
        transform?: (cb: (editor: V2ToolEditor) => void) => V2Registration | void | Promise<V2Registration | undefined>;
    };
    command?: {
        transform?: (cb: (editor: V2CommandEditor) => void) => V2Registration | void | Promise<V2Registration | undefined>;
    };
    event?: { subscribe?: (opts?: { signal?: AbortSignal }) => AsyncIterable<{ type?: unknown; data?: Record<string, unknown> }> | undefined };
    /** v2.0.x stable (probed @opencode/cli 2.0.18): ModelApi.list() →
     *  { location, data: ModelInfo[] } with limit = { context, output }.
     *  These builds expose NO ctx.catalog at all (#1569). */
    model?: { list?: () => Promise<{ data?: V2CatalogModelEntry[] }> | undefined };
    catalog?: {
        model?: { list?: () => Promise<{ data?: V2CatalogModelEntry[] }> | undefined };
        /** Newer dev builds: provider records carrying per-model maps (a Map,
         *  or a plain object once serialized across an RPC boundary). */
        provider?: {
            list?: () => Array<{ provider?: { id?: unknown }; models?: Map<string, V2CatalogModelEntry> | Record<string, V2CatalogModelEntry> }> | undefined;
        };
    };
}

const WINDOW_REFRESH_MS = 60000;
// #2443: cooldown before re-trying a failed conditional-tool manifest fetch (pi/dsh parity); a down proxy must not be re-polled on every routed request.
const TOOL_DELTA_RETRY_MS = 15000;

// Kill switch = fully inert (same semantics as detectProxyBase): gates header stamping, tool forwarding, compaction reporting.
const pluginDisabled = (): boolean => process.env.BILLION_CONTEXT_PLUGIN === "0";

const V2_BILI_TOOLS = [...ACP_TOOLS_OPENAI, ABSORB_TOOL_OPENAI].map((t) => ({
    name: t.function.name,
    description: t.function.description,
    input: t.function.parameters,
}));

export interface V2State {
    proxyBase?: string;
    windows?: Map<string, number>;
    outputs?: Map<string, number>;
    windowsAt?: number;
    windowsWarned?: boolean;
    toolDelta?: Promise<void>;
    toolDeltaReady?: boolean;
    toolDeltaRetryAt?: number;
}

function refreshWindows(ctx: V2PluginContext, state: V2State): void {
    const now = Date.now();
    if (state.windows && state.windowsAt !== undefined && now - state.windowsAt < WINDOW_REFRESH_MS) return;
    state.windowsAt = now;
    // #1569: each seam commits INDEPENDENTLY into one shared map pair, one
    // .then hop from its own settle — the same microtask profile as the
    // original single-await implementation (which the v2 test suite proves
    // stamps by round 2). A shared Promise.all settlement point costs extra
    // hops the client's next request outruns under Node's microtask FIFO,
    // leaving the header unstamped on exactly the round that matters.
    const map = new Map<string, number>();
    const outMap = new Map<string, number>();
    let pending = 0;
    const harvest = (pid: unknown, id: unknown, m: V2CatalogModelEntry | undefined): void => {
        const p = typeof pid === "string" ? pid : "";
        const i = typeof id === "string" ? id : "";
        const c = m?.limit?.context;
        if (p && i && typeof c === "number" && Number.isFinite(c) && c > 0) map.set(`${p}/${i}`, Math.floor(c));
        const o = m?.limit?.output;
        if (p && i && typeof o === "number" && Number.isFinite(o) && o > 0) outMap.set(`${p}/${i}`, Math.floor(o));
    };
    const commit = (): void => {
        if (map.size > 0) state.windows = map;
        if (outMap.size > 0) state.outputs = outMap;
        // #1569: degradation must not be silent — without a usable limit the
        // x-bili-plugin-context-window header goes unstamped and the proxy
        // sizes against registry/configured windows instead of the host's own
        // opencode.json config. Say so once per plugin instance (skipped while
        // an earlier harvest still supplies a window).
        if (--pending === 0 && map.size === 0 && !state.windows && !state.windowsWarned) {
            state.windowsWarned = true;
            logHostEvent("warn", "[native-client]", "[bili-opencode] no usable model context limits found (tried ctx.model.list + ctx.catalog seams) — x-bili-plugin-context-window goes unstamped and the bili proxy falls back to registry/configured windows; opencode.json limit.context is NOT reaching the proxy");
        }
    };
    const safeModelList = (fn?: () => Promise<{ data?: V2CatalogModelEntry[] }> | undefined): Promise<{ data?: V2CatalogModelEntry[] }> => {
        try {
            const p = fn ? fn() : undefined;
            return (p ?? Promise.resolve({})).catch(() => ({}));
        } catch {
            return Promise.resolve({});
        }
    };
    const safeProviderList = (): Promise<Array<{ provider?: { id?: unknown }; models?: Map<string, V2CatalogModelEntry> | Record<string, V2CatalogModelEntry> }>> => {
        type Records = Array<{ provider?: { id?: unknown }; models?: Map<string, V2CatalogModelEntry> | Record<string, V2CatalogModelEntry> }>;
        try {
            const raw = ctx.catalog?.provider?.list?.();
            const norm = (v: unknown): Records => (Array.isArray(v) ? v as Records : []);
            const p = raw != null && typeof (raw as { then?: unknown }).then === "function"
                ? Promise.resolve(raw).then(norm)
                : Promise.resolve(norm(raw));
            return p.catch(() => []);
        } catch {
            return Promise.resolve([]);
        }
    };
    // Seam 1 — v2.0.x stable (probed @opencode/cli 2.0.18): ctx.model.list().
    // These builds have no ctx.catalog at all, so seam 2 alone left the window
    // header unstamped on every stable release (#1569).
    // Seam 2 — hedge for builds/tests exposing catalog.model.list().
    pending += 2;
    void safeModelList(ctx.model?.list).then((res) => {
        try {
            for (const m of res.data ?? []) harvest(m.providerID, m.id, m);
        } catch { /* malformed entries */ }
        commit();
    });
    void safeModelList(ctx.catalog?.model?.list).then((res) => {
        try {
            for (const m of res.data ?? []) harvest(m.providerID, m.id, m);
        } catch { /* malformed entries */ }
        commit();
    });
    // Seam 3 — newer dev builds: catalog.provider.list() records. Declared
    // synchronous, but a thenable is normalized too (builds differ).
    pending += 1;
    void safeProviderList().then((records) => {
        try {
            for (const r of records) {
                const models = r?.models;
                if (models instanceof Map) {
                    for (const [mid, m] of models) harvest(typeof m.providerID === "string" ? m.providerID : r?.provider?.id, typeof m.id === "string" ? m.id : mid, m);
                } else if (models && typeof models === "object") {
                    for (const [mid, m] of Object.entries(models)) harvest(typeof m.providerID === "string" ? m.providerID : r?.provider?.id, typeof m.id === "string" ? m.id : mid, m);
                }
            }
        } catch { /* malformed records */ }
        commit();
    });
}

interface OpencodeV2SetupOptions {
    /** Native mode only: called for EVERY outgoing provider request before
     *  stamping. Owns proxy discovery and URL rewriting to the self-spawned
     *  proxy (idempotent on already-routed URLs) and sets state.proxyBase
     *  when traffic is routed. Absent in launcher mode (no routing). */
    route?: (e: V2HttpRequestEvent, state: V2State) => void | Promise<void>;
    /** Native mode only (#3248 phase 2): called LAST in the http.request hook
     *  (after header stamping and fork adoption) so the incremental-turn
     *  adapters can swap the body for an incremental payload and stamp the
     *  marker header. Absent in launcher mode. Must never throw — the hook
     *  itself wraps it, but adapters also guard internally. */
    incremental?: (e: V2HttpRequestEvent, state: V2State) => void | Promise<void>;
    /** Native mode only: called from the http.response hook (@opencode/cli
     *  2.2.x fires it per provider request with the SENT request and the
     *  upstream response). This is the V2 ack seam for incremental turns —
     *  V2 attach/spawn modes install no fetch intercept, so without it no
     *  `x-bili-applied-seq` ack ever lands. Must never throw. */
    onResponse?: (e: V2HttpRequestEvent, state: V2State) => void | Promise<void>;
    /** Optional proxy origin resolver for direct-prepare providers (e.g. google-ai-plan)
     *  that run compression in the context hook without routing model traffic via /bili/. */
    resolveProxyBase?: () => Promise<string | undefined>;
    /** #1362: cooldown between failed derived-session register attempts (tests inject). */
    derivedRetryMs?: number;
}

export function createOpencodeV2Setup(options: OpencodeV2SetupOptions = {}): (ctx: V2PluginContext) => Promise<() => void> {
    return async (ctx: V2PluginContext): Promise<() => void> => {
        const ac = new AbortController();
        const state: V2State = {};
        const registrations: V2Registration[] = [];

        // #1362: derived-session inheritance for the V2 lane (same register
        // channel as pi/omp/V1, #1333). Parents are learned from session events:
        // session.created (wire shape probed on @opencode/cli 2.0.3:
        // data.sessionID + optional data.parentID) covers agent-spawned child
        // sessions; session.forked (#5509, verified on @opencode/cli 2.x:
        // data.sessionID + data.parentID + data.boundary {type:"before"|"through",
        // messageID}) covers UI user forks — those rows carry parent_id NULL, so
        // session.created alone never learns them and the child silently starts
        // with zero inherited folds. Each derived sid is then
        // identity-registered once by its first stamped request. Fire-and-forget
        // with per-sid cooldown after failure; root sessions never report.
        // #2399 stage 3: fork-child adoption. derivedParent (below) is the
        // parent-declaration source; the http.request hook is the only V2 seam
        // that sees BOTH the owning session id and the outgoing body. The
        // prefix match inside tryForkAdoption is the "child truly replays the
        // parent's history" gate #2394 requires for opencode — persona ids
        // (#1102) that mint fresh contexts never match a parent prefix, so
        // N=0 and no fork is posted. V1 (chat.headers only, no body seam)
        // stays on the read-only derived register. The fire-and-forget
        // identity register in reportDerived may claim the child id first —
        // the proxy's fork endpoint tolerates a same-parent claim (#2399 B).
        const forkAdopter = createForkAdopter((line) => logHostEvent("error", "[native-client]", `[bili-opencode] ${line}`));
        const derivedParent = new Map<string, { parent: string; boundary?: ForkBoundary }>();
        const derivedReported = new Map<string, "pending" | "done">();
        const derivedRetryAt = new Map<string, number>();
        const derivedRetryMs = options.derivedRetryMs ?? 10000;
        const reportDerived = (sid: string): void => {
            const base = state.proxyBase;
            if (!base || !sid || derivedReported.has(sid)) return;
            const retryAt = derivedRetryAt.get(sid);
            if (retryAt !== undefined && Date.now() < retryAt) return;
            const lineage = derivedParent.get(sid);
            if (lineage === undefined) return;
            derivedReported.set(sid, "pending");
            void postIdentityRegister(base, sid, "opencode", lineage.parent).then(
                () => {
                    derivedReported.set(sid, "done");
                },
                () => {
                    derivedReported.delete(sid);
                    derivedRetryAt.set(sid, Date.now() + derivedRetryMs);
                },
            );
        };

        const stampHeaders = (e: V2HttpRequestEvent): void => {
            const headers = e.request?.headers;
            const sid = typeof e.sessionID === "string" ? e.sessionID : "";
            if (!headers || typeof headers.set !== "function" || !sid || !state.proxyBase) return;
            headers.set("x-bili-plugin-conversation", sid);
            headers.set("x-bili-plugin", "opencode");
            // #1102: one session id per persona (subagents get child ids) —
            // instruction drift (AGENTS.md reconcile) must not fork the
            // compression session.
            headers.set("x-bili-plugin-instructions-mutable", "1");
            // #5825: host msgIds on the V2 wire. Read from THIS event's
            // structured message list (the very payload this turn sends —
            // ids ride only when every one carries a usable host id, else no
            // header); the server re-proves exact count parity vs the wire
            // before trusting them, so drift degrades instead of misaligning.
            // #7064 §8 phase 2 (owner 2026-11-18): steady-state turns send
            // only the TAIL (anchor + new cores, derived from this session's
            // previous full list — pfIdTailForm). The server's two-form rule
            // accepts the short list on this same header channel and pins
            // the prefix from the ledger; the mode signal (x-bili-msgid-mode
            // on the response, learned at the shared fetch chokepoint) is
            // what flips this switch on. This releases the 16KiB header
            // ceiling past ~1000 messages that made the full form die
            // permanently on long sessions.
            const msgIdList = opencodeV2MsgIdList(e.messages);
            pfChannel.pfCaptureIds(sid, msgIdList);
            const pfTail = msgIdList !== undefined && msgIdList.length > 0 ? pfChannel.pfIdTailForm(sid, msgIdList) : undefined;
            const msgIdsHeader = stampedMsgIdsHeaderFromList(pfTail ?? msgIdList);
            if (msgIdsHeader !== undefined) headers.set("x-bili-msg-ids", msgIdsHeader);
            // #1699: forward the host's per-request persona so the proxy can classify
            // side requests by intent — opencode v2 title-gen carries no max_tokens, so
            // the budget heuristic alone can never see it. Stamped for every non-empty
            // id; the proxy acts only on known side-request agents (main ids are inert).
            const agentId = typeof e.agent === "string" ? e.agent.trim() : "";
            if (agentId.length > 0) headers.set("x-bili-plugin-agent", agentId);
            const model = e.model;
            if (model && typeof model.providerID === "string" && typeof model.id === "string") {
                const key = `${model.providerID}/${model.id}`;
                const window = state.windows?.get(key);
                if (window !== undefined) headers.set("x-bili-plugin-context-window", String(window));
                const output = state.outputs?.get(key);
                if (output !== undefined) headers.set("x-bili-plugin-max-output", String(output));
                const modelHeader = asciiHeaderValue(model.id);
                if (modelHeader !== undefined) headers.set("x-bili-plugin-model", modelHeader);
                reportRuntimeInfoOnChange(state.proxyBase, { agent: "opencode", model: model.id, contextWindow: window, maxOutput: output, source: "client-config" });
            }
            reportDerived(sid);
        };

        // #8187 follow-up (owner 2026-12-05): the Envelope (x_bili_env) — the
        // wire-level id protocol for egress-plane sessions, wired into BOTH
        // host modes through this shared factory (launcher + native). Per
        // instance state: the SDK's ack machine (create/append shaping), plus
        // once-per-(session,reason) log dedup sets (cap 64, same discipline
        // as the pi/dsh lanes).
        // #8753 ⑤: no client-side persistence. opencode 2.x runs a FRESH CLI
        // process per turn (`opencode run -s ses_*`), so the in-memory ack
        // boundary dies with it — but the server now stores the base
        // (sessions.egress_base_rid), and a client with no ack sends its whole
        // branch as cmd "base", which the server resolves in that same request
        // (append of the remainder past the recorded prefix). The 2026-12-15
        // create fence that once made on-disk persistence mandatory is lifted by
        // the handshake: a post-restart turn resumes with an append, never a
        // fenced create.
        const envelopeAttach = createEnvelopeAttach();
        const envelopeBailLogged = new Set<string>();
        const envelopeFaultLogged = new Set<string>();
        const envelopeStampedSids = new Set<string>();

        /** Once per (session, reason) — a silent bail cost a live pi a whole
         *  workday on the legacy lane (#8098 T1 finding 5). Steady-state
         *  bails (gate off / no sid) are SILENT by SDK design (lastBail ""). */
        const logEnvelopeBail = (sid: string, why: string): void => {
            const key = `${sid}\u0000${why}`;
            if (envelopeBailLogged.has(key)) return;
            if (envelopeBailLogged.size > 64) envelopeBailLogged.clear();
            envelopeBailLogged.add(key);
            logHostEvent("warn", "[native-client]", `[bili-opencode] envelope bail — sid=${sid} — ${why} — this turn rides the legacy x-bili-msg-ids lane`);
        };

        /** Diagnostic for the envelope "entries unavailable" bail: was the
         *  harvest missing, or did the harvested id count diverge from the wire
         *  conversation? attach()'s bail message conflates the two; this pins
         *  down which so the h_ re-anchor root cause can be fixed. Logged per
         *  occurrence (not deduped) — a bail that fires every turn is itself the
         *  signal (systemic vs sporadic). */
        const logEnvelopeBailDiag = (sid: string, body: Record<string, unknown>, ids: string[] | undefined): void => {
            const hs = harvestState(sid);
            const conv = Array.isArray(body.messages) ? body.messages
                : Array.isArray(body.contents) ? body.contents
                : Array.isArray(body.input) ? body.input
                : null;
            let firstRole = "?";
            if (conv !== null && conv.length > 0) {
                const first = conv[0] as Record<string, unknown> | undefined;
                if (first !== undefined && typeof first.role === "string") firstRole = first.role;
            }
            logHostEvent("warn", "[native-client]", `[bili-opencode] envelope-bail-diag — sid=${sid} — harvest=${hs.exists ? "yes" : "NO"} harvestCount=${hs.count} harvestAgeMs=${hs.ageMs} idsLen=${ids === undefined ? "undef" : ids.length} wireConvLen=${conv === null ? "none" : conv.length} firstRole=${firstRole}`);
        };

        /** The envelope stamp for one http.request turn. Runs LAST in the
         *  hook (see the call site): routing/stamping/fork/incremental all
         *  had their say first. The gate mirror is checked BEFORE any body
         *  parse — a gate-off install pays nothing per turn (and the SDK's
         *  own mirror stays the authoritative one). A turn the incremental
         *  lane owns (marker header) is never re-stamped; the ws handshake's
         *  bodyless synthetic request degrades at the empty-text check. */
        const maybeAttachEnvelope = async (e: V2HttpRequestEvent): Promise<void> => {
            if (!egressPlaneGateOn() || !featureEnabled("pluginEnvelope")) return;
            const sid = typeof e.sessionID === "string" ? e.sessionID : "";
            if (sid.length === 0) return;
            // opencode's session-title dispatch is a SIDE request on the server (x-bili-plugin-agent:
            // "title" → resolveSideLane "agent=title" → the side lane strips x_bili_env from the
            // forwarded body). Attaching the envelope here is useless AND destructive: the server's
            // side-body rewrite re-serializes the stripped minimal body, the upstream rejects the
            // now-conversation-less dispatch, and noteEnvelopeResponse then forgets the turn ack —
            // the anchor silently vanishes from every later forward of this session. Skip, the same
            // way dsh-native skips side dispatches.
            const agentId = typeof e.agent === "string" ? e.agent.trim() : "";
            if (agentId.length > 0 && TITLE_SIDE_AGENTS.has(agentId)) return;
            // The structural type cannot know the runtime shape; opencode
            // hands the hook a real fetch Request (probed on 2.0.x, same
            // finding as the fork adoption above).
            const req = e.request as Request | undefined;
            if (req === undefined || typeof req.clone !== "function" || typeof req.headers?.get !== "function") return;
            if (req.headers.get(INCREMENTAL_TURN_MARKER_HEADER) !== null) return;
            let text: string;
            try {
                text = await req.clone().text();
            } catch {
                return;
            }
            if (text.length === 0) return;
            let payload: unknown;
            try {
                payload = JSON.parse(text);
            } catch {
                return;
            }
            if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return;
            const body = payload as Record<string, unknown>;
            // The entries: the SDK zip (wire detection + conversation key +
            // length hard check) over the harvested host id list. The context
            // hook stored the ids (the http.request event carries none on real
            // 2.x builds). §14 / JUST SEND: with the gate on the envelope is the
            // ONLY id channel — no legacy #5825 event.messages fallback; the
            // server pins from the envelope and adjudicates (empty ids ride as
            // "" under their dispatched rid).
            const env = envelopeAttach.attach(body, sid, () => {
                const ids = alignedMsgIdsForWireAuto(sid, body);
                const entries = envelopeWireEntries(body, ids);
                if (entries === undefined) logEnvelopeBailDiag(sid, body, ids);
                return entries;
            });
            if (env === undefined) {
                if (envelopeAttach.lastBail.length > 0) logEnvelopeBail(sid, envelopeAttach.lastBail);
                return;
            }
            // The stamped x-bili-msg-ids header rides along (replaceRequestPayload
            // preserves it) but is INERT: the server pins from the envelope
            // (envPinHandoff overwrites the legacy ids). One line per session,
            // never per turn.
            replaceRequestPayload(e, JSON.stringify(env));
            if (!envelopeStampedSids.has(sid)) {
                envelopeStampedSids.add(sid);
                logHostEvent("info", "[native-client]", `[bili-opencode] envelope: switched to x_bili_env (minimal body) — the server pins from the envelope; legacy x-bili-msg-ids header stays inert`);
            }
        };

        /** Envelope ack bookkeeping from the http.response event: the
         *  conversation header is stamped by the client on every envelope
         *  turn, so it alone filters non-envelope traffic (the SDK's `sent`
         *  set is a second guard). ANY non-200 must reach the SDK too: its
         *  noteResponse records the fault through `lastError`, which this
         *  handler logs, so a stuck session stays visible instead of failing
         *  silently. The old self-heal (drop the ack on any failure → the
         *  next turn re-creates) was REMOVED (#8738) — the ack is kept now, so
         *  a hard fault no longer triggers a silent create-resend, and cannot:
         *  with create FENCED on a non-empty ledger (2026-12-15) a forgotten
         *  ack would make the next create reject and spend the session. A host
         *  without the seam never records acks — every turn degrades to
         *  create, which is allowed for the FIRST message only and fenced
         *  after. */
        const noteEnvelopeResponse = (e: V2HttpRequestEvent): void => {
            const response = e.response;
            if (response === undefined) return;
            const req = e.request as Request | undefined;
            if (req === undefined || typeof req.headers?.get !== "function") return;
            const sid = req.headers.get("x-bili-plugin-conversation");
            if (sid === null || sid.length === 0) return;
            // A SIDE request (agent "title") shares the conversation id but never
            // sent an envelope — maybeAttachEnvelope skips it on the way out. Its
            // response must not touch the ack state either. The title model is
            // often absent, so the side dispatch 404s; that 404 hit
            // noteResponse's non-200 branch and deleted the MAIN request's
            // in-flight `sent`, so the main's real ack (same sid) landed on an
            // empty `sent` and was dropped — the boundary never formed and the
            // next request shaped a `create` the fence rejects
            // (`envelope_create_not_first`), bricking every later turn. Mirrors
            // the request-side skip above. The agent rides the stamped request
            // header stampHeaders sets (x-bili-plugin-agent) — the same channel
            // maybeAttachEnvelope reads e.agent from; e.agent on the response
            // event is a belt-and-braces fallback.
            const agentHdr = req.headers.get("x-bili-plugin-agent");
            const evtAgent = typeof e.agent === "string" ? e.agent.trim() : "";
            if ((agentHdr !== null && TITLE_SIDE_AGENTS.has(agentHdr.trim())) ||
                (evtAgent.length > 0 && TITLE_SIDE_AGENTS.has(evtAgent))) return;
            envelopeAttach.noteResponse(sid, response.status, response.headers);
            const err = envelopeAttach.client.lastError;
            if (err.length === 0) return;
            const key = `${sid}\u0000${err}`;
            if (envelopeFaultLogged.has(key)) return;
            if (envelopeFaultLogged.size > 64) envelopeFaultLogged.clear();
            envelopeFaultLogged.add(key);
            logHostEvent("error", "[native-client]", `[bili-opencode] envelope FAULT for ${sid} — ${err} — the envelope anchor is kept (the create-resend self-heal was removed); the fault is surfaced here, no silent recovery`);
        };

        const directTurns = new Map<string, { model: string; providerID: string; turnSeq: number }>();
        const stepModels = new Map<string, { sessionID: string; model: string; providerID: string }>();

        const httpRequestHook = async (e: V2HttpRequestEvent): Promise<void> => {
            if (pluginDisabled()) return;
            const providerID = typeof e.model?.providerID === "string" ? e.model.providerID : undefined;
            if (shouldUseDirectPrepare(providerID)) return;
            const url = e.request?.url;
            if (typeof url !== "string") return;
            if (options.route !== undefined) {
                // #3308: prime the window map BEFORE the route decides — its
                // degrade branch needs the model's context window to refuse a
                // provably-oversized body locally instead of sending it direct
                // into a guaranteed upstream 400. The harvest commits on
                // microtasks, so with a slow catalog the first request still
                // sees an empty map and keeps the documented fail-open; from
                // the second request on the guard is armed even when bootstrap
                // never landed. Launcher mode keeps today's ordering: harvesting
                // without a detected proxy would only warn about headers bili
                // never stamps there.
                refreshWindows(ctx, state);
                // Native mode: route owns discovery + rewriting (it is called
                // per request even once state.proxyBase is known, because the
                // URL rewrite must happen per request and env detection alone
                // would skip it after bootstrap).
                await options.route(e, state);
            } else if (!state.proxyBase) {
                state.proxyBase = proxyBaseFromUrl(url) ?? proxyBaseFromEnv();
            }
            if (!state.proxyBase) return;
            refreshWindows(ctx, state);
            stampHeaders(e);
            ensureConditionalTools();
            // #2399 stage 3: adopt the fork child before its first request
            // reaches the proxy (see the forkAdopter comment above).
            const forkChild = typeof e.sessionID === "string" ? e.sessionID : "";
            const forkLineage = derivedParent.get(forkChild);
            if (forkChild.length > 0 && forkLineage !== undefined && state.proxyBase) {
                let forkBody: unknown;
                try {
                    // The structural type cannot know the runtime shape; opencode
                    // hands the hook a real fetch Request (probed on 2.0.x), and
                    // every other shape (ws handshake's synthetic request) skips.
                    const req = e.request as Request | undefined;
                    forkBody = typeof req?.clone === "function" ? await req.clone().json() : undefined;
                } catch {
                    forkBody = undefined;
                }
                // #6785 owner ruling (2026-11-17): the fork branch point is the
                // host-msgid prefix — feed the SAME ids the turn stamp sends
                // (x-bili-msg-ids above), so the child compares against exactly
                // the ids the parent ledger was pinned with. Unresolvable →
                // undefined → tryForkAdoption degrades (hash track deleted).
                // #5509: forkLineage carries the host-declared boundary on top.
                await forkAdopter.maybeAdopt({ base: state.proxyBase, parent: forkLineage.parent, child: forkChild, body: forkBody, msgIds: opencodeV2MsgIdList(e.messages), boundary: forkLineage.boundary });
            }
            // #3248 phase 2: incremental-turn divert (native adapters only —
            // the body swap must land after routing/stamping so the marker
            // header rides the SAME request the host will send).
            if (options.incremental !== undefined) {
                try {
                    await options.incremental(e, state);
                } catch {
                    // never break the host's request on adapter failure
                }
            }
            // Envelope LAST: it must see the final body (incremental may have
            // swapped it) and must not re-stamp a turn the incremental lane
            // owns (the marker-header guard inside).
            try {
                await maybeAttachEnvelope(e);
            } catch {
                // never break the host's request on envelope failure
            }
        };

        const hookReg = await ctx.session?.hook?.("http.request", httpRequestHook);
        if (hookReg) registrations.push(hookReg);

        // #5825→#8464: host msg ids are harvested by the `context` hook
        // (registered below), NOT off this event — the `http.request` payload
        // carries NO ids on real builds (its event.messages is undefined). The
        // context hook fires right before request assembly with the full
        // {id,role,content}[] list; this http.request hook then proves the
        // harvested ids onto the wire (alignedMsgIdsForWireAuto) and stamps the
        // envelope (maybeAttachEnvelope). The original #5825 design read ids
        // off this event directly and broke once real builds stopped carrying
        // them — which is exactly the h_-degrade this branch fixes.
        // http.response: the incremental adapter's ack seam (native mode only)
        // AND the envelope's ack bookkeeping (EVERY mode — launcher included:
        // the envelope client state needs the ack to shape append vs create
        // on the next turn). Registered unconditionally; the incremental
        // callback stays optional. Two independent try/catches — one adapter
        // failing must never starve the other.
        try {
            const respReg = await ctx.session?.hook?.("http.response", async (e) => {
                if (options.onResponse !== undefined) {
                    try {
                        await options.onResponse(e, state);
                    } catch {
                        // observability only — never break the host's response
                    }
                }
                try {
                    noteEnvelopeResponse(e);
                } catch {
                    // observability only — never break the host's response
                }
            });
            if (respReg) registrations.push(respReg);
        } catch {
            // hosts without an http.response seam keep the 30s pending TTL
            // fallback (incremental); the envelope degrades to a `create` every
            // turn, which the fence allows for the FIRST message only (a later
            // create is rejected — the session is spent), so the seam is
            // mandatory for any envelope session that outlives its first turn.
        }

        try {
            const wsReg = await ctx.session?.hook?.("experimental.ws.handshake", async (e) => {
                // #2491: intercept any /responses endpoint (custom OpenAI-compatible
                // providers were silently left uncompressed over WS); #2359 azure
                // header-cap handling stays server-side in responses-ws egress.
                if (pluginDisabled() || typeof e.url !== "string" || !/^wss?:\/\//.test(e.url)) return;
                const httpUrl = e.url.replace(/^ws/, "http");
                if (!new URL(httpUrl).pathname.endsWith("/responses")) return;
                const requestEvent: V2HttpRequestEvent = { sessionID: e.sessionID, agent: e.agent, model: e.model, request: new Request(httpUrl, { headers: e.headers }) };
                await httpRequestHook(requestEvent);
                const pinned = proxyBaseFromUrl(typeof requestEvent.request?.url === "string" ? requestEvent.request.url : undefined);
                if (pinned && !state.proxyBase) {
                    state.proxyBase = pinned;
                    refreshWindows(ctx, state);
                    stampHeaders(requestEvent);
                }
                const routed = requestEvent.request;
                if (!state.proxyBase || typeof routed?.url !== "string" || !routed.url.startsWith(`${state.proxyBase}/bili/`)) return;
                e.url = routed.url.replace("/bili/http", "/bili/responses/http").replace(/^http/, "ws");
                e.headers = Object.fromEntries((routed as Request).headers.entries());
            });
            if (wsReg) registrations.push(wsReg);
        } catch {
            logHostEvent("warn", "[native-client]", "[bili-opencode] WebSocket handshake hook unavailable; Responses WebSocket traffic is not intercepted by this host");
        }

        const resolveEffectiveProxyBase = async (): Promise<string | undefined> => {
            if (state.proxyBase) return state.proxyBase;
            const resolved = options.resolveProxyBase ? await options.resolveProxyBase() : undefined;
            if (resolved) {
                state.proxyBase = resolved;
                return resolved;
            }
            return proxyBaseFromEnv();
        };

        const makeToolExecutor = (toolName: string): ((input: Record<string, unknown>, c: V2ToolContext) => Promise<{ content: string }>) => async (args, tctx) => {
            if (pluginDisabled()) return { content: "bili: disabled (BILLION_CONTEXT_PLUGIN=0)" };
            const base = await resolveEffectiveProxyBase();
            if (!base) return { content: "bili: no proxy detected (launch opencode through `bili opencode`, or point the provider baseURL at the bili proxy)" };
            try {
                // Panel-first for acp_status: the proxy's status endpoint renders the same rich panel the /acp command shows; the forwarded kernel tool returns the legacy flat report. acp_status is read-only, so reading the panel changes no state. Fall back to the tool call when no panel comes back (older proxy, unknown conversation).
                if (toolName === "acp_status") {
                    const status = await fetchStatus(base, tctx.sessionID);
                    const panel = status?.["panel"];
                    if (typeof panel === "string" && panel.length > 0) return { content: panel };
                }
                const result = await forwardTool(base, tctx.sessionID, toolName, args, undefined, true, tctx.id);
                // #2204: the V2 tool shape carries no error flag — a business failure rides the "[decompress FAILED:" receipt text the model reads.
                return { content: result.text };
            } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                if (msg.includes("no model request has arrived with this conversation id yet")) {
                    return { content: "bili: no ACP state for this session yet — no model request has been routed through the proxy. Tell the user to send one normal message first; ACP activates automatically once model traffic flows through the proxy (verify the provider baseURL goes through bili, or launch via `bili opencode` / the installed plugin)." };
                }
                return { content: msg };
            }
        };

        const STATIC_TOOL_NAMES = new Set(V2_BILI_TOOLS.map((t) => t.name));

        // #2443: the static list covers only the always-on core. The manifest is the host's authoritative declaration of the CONDITIONAL surface (acp_retrieve while CCR is armed, acp_rule while rules are on); without consulting it a CCR placeholder points at a tool the model can never call. The base is discovered lazily (native bootstrap / per-request routing), so register the delta on first routed request — single-flight, degrading inertly (tools stay unregistered) when the manifest is unreachable.
        const ensureConditionalTools = (): void => {
            if (state.toolDeltaReady || state.toolDelta !== undefined || pluginDisabled()) return;
            const base = state.proxyBase;
            if (base === undefined) return;
            const retryAt = state.toolDeltaRetryAt;
            if (retryAt !== undefined && Date.now() < retryAt) return;
            state.toolDelta = fetchManifest(base, "openai")
                .then((tools) => {
                    const delta = tools.filter((t) => !STATIC_TOOL_NAMES.has(t.name));
                    if (delta.length > 0 && ctx.tool?.transform) {
                        const extraReg = ctx.tool.transform((editor) => {
                            for (const t of delta) {
                                editor.add({
                                    name: t.name,
                                    description: t.description,
                                    input: t.inputSchema,
                                    options: { codemode: false, permission: "allow" },
                                    execute: makeToolExecutor(t.name),
                                });
                            }
                        });
                        // #2443: latch readiness only when the registration
                        // actually settles. A rejected transform previously
                        // left toolDeltaReady=true with the conditional tools
                        // (acp_retrieve / acp_rule) silently absent until host
                        // restart — no retry, no log (PR #2581 review). Now:
                        // surface the rejection and re-arm the retry cadence
                        // (the outer .finally clears toolDelta, so the next
                        // routed request re-runs this whole probe).
                        void Promise.resolve(extraReg)
                            .then((reg) => { if (reg) registrations.push(reg); })
                            .then(() => {
                                state.toolDeltaReady = true;
                                state.toolDeltaRetryAt = undefined;
                            })
                            .catch((err) => {
                                logHostEvent("error", "[native-client]", `bili: opencode conditional-tool registration rejected (${err instanceof Error ? err.message : String(err)}) — will retry on the next routed request (#2443)`);
                                state.toolDeltaRetryAt = Date.now() + TOOL_DELTA_RETRY_MS;
                            });
                        return;
                    }
                    state.toolDeltaReady = true;
                    state.toolDeltaRetryAt = undefined;
                })
                .catch((err) => {
                    console.error(`bili: opencode conditional-tool manifest fetch failed (${err instanceof Error ? err.message : String(err)}) — acp_retrieve/acp_rule stay unregistered; will retry on the next routed request (#2656)`);
                    state.toolDeltaRetryAt = Date.now() + TOOL_DELTA_RETRY_MS;
                })
                .finally(() => {
                    state.toolDelta = undefined;
                });
        };

        const toolReg = await ctx.tool?.transform?.((editor) => {
            for (const t of V2_BILI_TOOLS) {
                editor.add({
                    name: t.name,
                    description: t.description,
                    input: t.input,
                    options: { codemode: false, permission: "allow" },
                    execute: makeToolExecutor(t.name),
                });
            }
        });
        if (toolReg) registrations.push(toolReg);

        let reportFiltering = false;
        try {
            if (ctx.session?.hook) {
                for (const name of ["context", "compaction", "title", "generate"]) {
                    const reg = await ctx.session.hook(name, async (event) => {
                        const messages = event.messages;
                        if (!messages) return;
                        let kept = 0;
                        messages.forEach((message) => {
                            if (message.role !== "user" || !BILI_REPORT_ID_RE.test(message.id ?? "")) messages[kept++] = message;
                        });
                        messages.length = kept;
                        if (name !== "context") return;
                        const sid = typeof event.sessionID === "string" ? event.sessionID : "";
                        const providerID = typeof event.model?.providerID === "string" ? event.model.providerID : undefined;
                        if (shouldUseDirectPrepare(providerID) && !pluginDisabled() && sid.length > 0) {
                            const modelId = typeof event.model?.id === "string" ? event.model.id : "";
                            if (modelId.length > 0) {
                                try {
                                    const base = await resolveEffectiveProxyBase();
                                    if (base) {
                                        refreshWindows(ctx, state);
                                        ensureConditionalTools();
                                        const key = `${providerID}/${modelId}`;
                                        const contextWindow = state.windows?.get(key);
                                        const maxOutputTokens = state.outputs?.get(key);
                                        const systemText = extractOpencodeSystemText(event.system);
                                        const pluginMsgs = opencodeMessagesToPluginMessages(messages as Array<{ id?: string; role: string; content?: unknown }>);
                                        const prepared = await postPluginPrepare(base, "opencode", {
                                            conversationId: sid,
                                            model: modelId,
                                            provider: providerID,
                                            contextWindow,
                                            maxOutputTokens,
                                            systemText,
                                            messages: pluginMsgs,
                                        });
                                        if (prepared) {
                                            applyPrepareResultToOpencodeContext(event as OpencodeContextEvent, prepared);
                                            directTurns.set(sid, { model: modelId, providerID: providerID!, turnSeq: prepared.meta.turnSeq });
                                            reportDerived(sid);
                                        }
                                    }
                                } catch (err) {
                                    logHostEvent("warn", "[native-client]", `[bili-opencode] direct prepare failed (fail-open, sending unmodified): ${err instanceof Error ? err.message : String(err)}`);
                                }
                            }
                            return;
                        }
                        if (sid.length > 0) directTurns.delete(sid);
                        harvestOpencodeMsgIds(sid || undefined, messages);
                    });
                    if (reg) registrations.push(reg);
                }
                reportFiltering = true;
            }
        } catch (err) {
            logHostEvent("warn", "[native-client]", `[bili-opencode] report context hooks unavailable; retaining compact notices: ${err instanceof Error ? err.message : String(err)}`);
        }
        const renderReport = async (sid: string, text: string, description: string): Promise<void> => {
            await ctx.session?.synthetic?.({
                ...(reportFiltering ? { id: `${BILI_REPORT_ID_PREFIX}${randomUUID().replaceAll("-", "")}` } : {}),
                sessionID: sid,
                text: reportFiltering ? `\`\`\`text\n${text}\n\`\`\`` : V2_SYNTHETIC_TEXT,
                description,
                resume: false,
            });
        };

        // /acp status command (#809): registered via the V2 command editor where
        // supported (2.0.x stable; inert-safe otherwise) and rendered as a
        // synthetic non-model-turn message; TUI-only (`run` dispatches no slash cmds).
        try {
            const commandReg = await ctx.command?.transform?.((editor) => {
                editor.add({
                    name: "acp",
                    description: "Show ACP status (billion-context proxy)",
                    execute: async (input) => {
                        const sid = typeof input.sessionID === "string" ? input.sessionID : "";
                        if (!sid) {
                            console.warn("[bili-opencode] /acp invoked without a sessionID; cannot render ACP status");
                            return;
                        }
                        let text: string;
                        let webUrl: string | undefined;
                        if (pluginDisabled()) {
                            text = "bili: disabled (BILLION_CONTEXT_PLUGIN=0)";
                        } else {
                            const base = await resolveEffectiveProxyBase();
                            if (!base) {
                                text = "bili: no proxy detected (set BILLION_CONTEXT_PROXY or point the provider at the proxy's /bili/ URL, then run /acp again)";
                            } else {
                                try {
                                    const status = await fetchStatus(base, sid);
                                    if (status && typeof status.panel === "string" && status.panel.length > 0) {
                                        text = status.panel;
                                        webUrl = typeof status.webUrl === "string" && status.webUrl.length > 0 ? status.webUrl : undefined;
                                    } else if (status && status.ok === false) {
                                        let version: string | undefined;
                                        try {
                                            version = await fetchProxyVersion(base);
                                        } catch {
                                            version = undefined;
                                        }
                                        text = version !== undefined
                                            ? `billion-context@${version} — proxy connected via ${base}, no ACP session yet. Send a model request, then run /acp again.`
                                            : "bili: no ACP session yet (send a model request first, then run /acp)";
                                    } else if (!status) {
                                        // fetchStatus soft-fails to undefined both when the proxy 404s an absent or
                                        // never-seen conversation and when the proxy is unreachable. Probe the
                                        // manifest to claim "connected" only when it answers.
                                        const version = await fetchProxyVersion(base).catch(() => undefined);
                                        text = version !== undefined
                                            ? `billion-context@${version} — proxy connected via ${base}, no ACP session yet. Send a model request, then run /acp again.`
                                            : "bili: cannot reach the bili proxy (run `bili start`, then run /acp again)";
                                    } else {
                                        const errText = status?.error;
                                        text = typeof errText === "string" && errText.length > 0
                                            ? `bili: proxy returned no status panel (${errText})`
                                            : "bili: proxy returned no status panel";
                                    }
                                } catch (err) {
                                    text = `bili: /acp failed (${err instanceof Error ? err.message : String(err)})`;
                                }
                            }
                        }
                        try {
                            // resume:false — OpenCode V2 defaults to delivery "steer" + execution.wake(), which would
                            // start a model turn on every /acp invocation with no user input (spurious empty turns).
                            // Keep the capped notice for TUI clients; body-rendering clients receive the full report.
                            const description = fitNoticeDescription(text, V2_SYNTHETIC_VISIBLE_MAX, "panel", webUrl);
                            await renderReport(sid, text, description);
                        } catch (err) {
                            console.error(`[bili-opencode] /acp render failed: ${err instanceof Error ? err.message : String(err)}`);
                        }
                    },
                });
                // #1146: human entry point for the same report as the acp_cache tool.
                editor.add({
                    name: "acp-cache",
                    description: "Prompt-cache reconciliation for this session (same report as the acp_cache tool). Usage: /acp-cache [full]",
                    execute: async (input) => {
                        const sid = typeof input.sessionID === "string" ? input.sessionID : "";
                        if (!sid) {
                            console.warn("[bili-opencode] /acp-cache invoked without a sessionID; cannot render the cache report");
                            return;
                        }
                        let text: string;
                        if (pluginDisabled()) {
                            text = "bili: disabled (BILLION_CONTEXT_PLUGIN=0)";
                        } else {
                            const base = await resolveEffectiveProxyBase();
                            const argsText = typeof input.arguments === "string" ? input.arguments : "";
                            const toolArgs = /(^|\s)(--)?full(\s|$)/.test(argsText) ? { detail: "full" as const } : {};
                            if (!base) {
                                text = "bili: no proxy detected (set BILLION_CONTEXT_PROXY or point the provider at the proxy's /bili/ URL, then run /acp-cache again)";
                            } else {
                                try {
                                    text = (await forwardTool(base, sid, "acp_cache", toolArgs, undefined, true)).text;
                                } catch (err) {
                                    const msg = err instanceof Error ? err.message : String(err);
                                    text = msg.includes("no model request has arrived")
                                        ? "bili: no ACP session yet for this conversation (send a model request first, then run /acp-cache)"
                                        : `bili: cache report failed (${msg})`;
                                }
                            }
                        }
                        try {
                            const description = fitNoticeDescription(text, V2_CACHE_REPORT_VISIBLE_MAX, "report");
                            await renderReport(sid, text, description);
                        } catch (err) {
                            console.error(`[bili-opencode] /acp-cache render failed: ${err instanceof Error ? err.message : String(err)}`);
                        }
                    },
                });
            });
            if (commandReg) registrations.push(commandReg);
        } catch (err) {
            logHostEvent("warn", "[native-client]", `[bili-opencode] /acp command registration unavailable; continuing without it: ${err instanceof Error ? err.message : String(err)}`);
        }

        const subscription = ctx.event?.subscribe?.({ signal: ac.signal });
        if (subscription && typeof subscription[Symbol.asyncIterator] === "function") {
            void (async () => {
                try {
                    for await (const evt of subscription) {
                        // #1362: child sessions announce their parent here
                        // (@opencode/cli 2.0.3 wire shape: data.sessionID +
                        // optional data.parentID); reportDerived registers the
                        // link on the child's first stamped request.
                        if (evt?.type === "session.created") {
                            const data = evt.data;
                            const sid = data && typeof data.sessionID === "string" ? data.sessionID : "";
                            const parent = data && typeof data.parentID === "string" ? data.parentID : "";
                            if (sid && parent && parent !== sid) derivedParent.set(sid, { parent });
                            continue;
                        }
                        // #5509: UI user forks announce themselves here — their
                        // session rows carry parent_id NULL, so only this event
                        // (plus Session.Info.fork on the V1 SDK) exposes the
                        // lineage. The boundary rides along for branch-point
                        // capping when its message is locatable by rawId.
                        if (evt?.type === "session.forked") {
                            const data = evt.data;
                            const sid = data && typeof data.sessionID === "string" ? data.sessionID : "";
                            const parent = data && typeof data.parentID === "string" ? data.parentID : "";
                            if (data !== undefined && sid && parent && parent !== sid) derivedParent.set(sid, { parent, boundary: normalizeForkBoundary(data.boundary) });
                            continue;
                        }
                        if (evt?.type === "session.step.started") {
                            const data = evt.data;
                            const sid = data && typeof data.sessionID === "string" ? data.sessionID : "";
                            const mid = data && typeof data.assistantMessageID === "string" ? data.assistantMessageID : "";
                            const mObj = data?.model && typeof data.model === "object" ? data.model as { providerID?: unknown; id?: unknown } : undefined;
                            const pid = typeof mObj?.providerID === "string" ? mObj.providerID : "";
                            const modelId = typeof mObj?.id === "string" ? mObj.id : "";
                            if (sid && mid && pid && modelId) {
                                if (stepModels.size > 512) stepModels.clear();
                                stepModels.set(mid, { sessionID: sid, model: modelId, providerID: pid });
                            }
                            continue;
                        }
                        if ((evt?.type === "session.step.ended" || evt?.type === "session.step.failed") && !pluginDisabled()) {
                            const data = evt.data;
                            const sid = data && typeof data.sessionID === "string" ? data.sessionID : "";
                            const mid = data && typeof data.assistantMessageID === "string" ? data.assistantMessageID : "";
                            const stepInfo = mid ? stepModels.get(mid) : undefined;
                            if (mid) stepModels.delete(mid);
                            const direct = sid ? directTurns.get(sid) : undefined;
                            const isDirect = stepInfo !== undefined
                                ? shouldUseDirectPrepare(stepInfo.providerID)
                                : direct !== undefined;
                            if (sid) directTurns.delete(sid);
                            const base = isDirect ? await resolveEffectiveProxyBase() : undefined;
                            const tokRaw = data?.tokens;
                            if (isDirect && sid && base && tokRaw && typeof tokRaw === "object") {
                                const tok = tokRaw as { input?: unknown; output?: unknown; reasoning?: unknown; cache?: { read?: unknown; write?: unknown } };
                                const nonCached = typeof tok.input === "number" && Number.isFinite(tok.input) ? tok.input : 0;
                                const hasCacheRead = typeof tok.cache?.read === "number" && Number.isFinite(tok.cache.read) && tok.cache.read >= 0;
                                const cachedRead = hasCacheRead ? (tok.cache!.read as number) : 0;
                                const cacheWrite = typeof tok.cache?.write === "number" && Number.isFinite(tok.cache.write) ? tok.cache.write : undefined;
                                const output = typeof tok.output === "number" && Number.isFinite(tok.output) ? tok.output : 0;
                                const reasoning = typeof tok.reasoning === "number" && Number.isFinite(tok.reasoning) ? tok.reasoning : undefined;
                                const totalInput = nonCached + cachedRead;
                                if (totalInput > 0 || output > 0) {
                                    void postPluginUsage(base, "opencode", {
                                        conversationId: sid,
                                        turnSeq: direct?.turnSeq,
                                        model: stepInfo?.model ?? direct?.model ?? "",
                                        provider: stepInfo?.providerID ?? direct?.providerID,
                                        usage: {
                                            inputTokens: totalInput,
                                            ...(hasCacheRead ? { cachedTokens: cachedRead } : {}),
                                            ...(cacheWrite !== undefined && cacheWrite > 0 ? { cacheWriteTokens: cacheWrite } : {}),
                                            outputTokens: output,
                                            ...(reasoning !== undefined && reasoning > 0 ? { reasoningTokens: reasoning } : {}),
                                        },
                                    }).catch(() => {});
                                }
                            }
                            continue;
                        }
                        if (evt?.type !== "session.compaction.ended" || pluginDisabled()) continue;
                        const data = evt.data;
                        const cid = data && typeof data.sessionID === "string" ? data.sessionID : "";
                        const base = state.proxyBase ?? proxyBaseFromEnv();
                        if (!cid || !base) continue;
                        reportCompactionBoundary(base, cid).catch(() => {});
                    }
                } catch {
                    // subscription closed (abort on cleanup)
                }
            })();
        }

        return () => {
            ac.abort();
            for (const r of registrations) {
                try {
                    void r.dispose?.();
                } catch {}
            }
            state.proxyBase = undefined;
            state.windows = undefined;
            state.windowsAt = undefined;
        };
    };
}
