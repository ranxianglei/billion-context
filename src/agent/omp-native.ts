// Native omp mode (#957): the package-installed omp extension bootstraps its
// own proxy — bare `omp` (with this package installed via
// `bili plugin install omp`) gets full plugin-mode compression with NO
// launcher. Same flow as pi-native.ts (#519):
//   1. spawn the package's own proxy (`dist/index.js start`, ephemeral
//      port, parent-pid watchdog = this omp process) via ensureProxyRunning —
//      a healthy compatible instance is ATTACHED, not doubled;
//   2. patch globalThis.fetch (native-intercept.ts) so model-API requests
//      are rewritten to `<proxy>/bili/<full-upstream-url>` (verified
//      patchable under Bun — omp runs on a bundled bun);
//   3. set BILLION_CONTEXT_PROXY so the shared plugin (pi.ts) detects the
//      proxy through its existing env fallback — tools, /acp, the compaction
//      cancel and the prompt_cache_key stamp all reuse the launcher-mode
//      code paths. omp never emits before_provider_headers, so its
//      runtime-info report (#955) rides before_provider_request instead.
// Posture (planNativeOmp — #886/#983 mechanism, ported to the omp lane for
// #1795): a preset BILLION_CONTEXT_PROXY (or explicit BILLION_CONTEXT_ATTACH)
// is an ATTACH target, not a stand-down — the pseudo-attach hole used to
// disarm routing entirely while tools still found the proxy through the env,
// sending every model request direct and uncompressed. Stand down only for a
// /bili/ rewrite launch (BILI_PROVIDER_REWRITES) or an opt-out
// (BILLION_CONTEXT_PLUGIN=0 / BILI_NATIVE_OMP=0).

import { ensureProxyRunning, LAUNCHER_DEFAULT_HOST } from "../launcher.js";
import { createBiliPlugin, createOmpDirectSendGuard, piDeclaredWindowForDirect } from "./pi.js";
import { applyOmpFirstEventTimeout, applyOmpMessageThreadsOff, markNativeHost, nativeAttachOrigin, nativeBootstrapGate, nativeProxyScriptPath, proxyEnvOrigin, setNativeOriginWaiter, singleFlight } from "./native-bootstrap.js";
import { installNativeFetchIntercept, noteRoutedOrigin, observeRoutedOrigin, readyOrigin, setDeclaredModelEndpoints, type NativeInterceptState } from "./native-intercept.js";
import { loadDeclaredModelEndpoints } from "../model-endpoints.js";
import { hostMsgIdHintFor, INCREMENTAL_TURN_MARKER_HEADER, INCREMENTAL_TURN_ID_HEADER, newIncrementalTurnId, rememberOriginalBody, wireMessagesLookAnthropic, type IncrementalWireMessage } from "./incremental-client.js";
import { createEnvelopeAttach, envelopeWireEntries } from "./envelope-attach.js";
import { detectWireFormat } from "acp-kernel/wire";
import * as pfChannel from "./pf-channel.js";
import { fetchProxyVersion, waitForProxyVersion } from "./shared.js";
import { logHostEvent } from "./host-log.js";
import { pluginCompressionProxyEnabled } from "../knobs.js";
import { BILI_HOST_RECOVERY_OWNER_HEADER, BILI_HOST_RECOVERY_OWNER_OMP } from "../util.js";

/** Decides whether the native bootstrap should run in this process. */
export function shouldBootstrapNativeOmp(env: NodeJS.ProcessEnv): boolean {
    return nativeBootstrapGate(env, "BILI_NATIVE_OMP");
}

/** Decide this process's native posture (#886/#983 mechanism, ported to the
 *  omp lane in #1795). Precedence kill-switch > /bili/ rewrite launch >
 *  attach > spawn. A preset BILLION_CONTEXT_PROXY is an ATTACH target, not a
 *  stand-down: the pseudo-attach hole (preset env + bare omp) used to disarm
 *  routing entirely while tools still found the proxy through the env — model
 *  traffic went direct and uncompressed, the proxy never saw the session, and
 *  every tool forward 404'd. Attach keeps the user's intent ("route through
 *  THIS proxy"); explicit BILLION_CONTEXT_ATTACH wins when both are set. A
 *  /bili/ launch (BILI_PROVIDER_REWRITES) still stands us down — its URLs are
 *  already proxy-shaped. */
export function planNativeOmp(env: NodeJS.ProcessEnv): { mode: "off" | "attach" | "spawn"; attachOrigin?: string } {
    if (env.BILLION_CONTEXT_PLUGIN === "0" || env.BILI_NATIVE_OMP === "0") return { mode: "off" };
    if (env.BILI_PROVIDER_REWRITES !== undefined) return { mode: "off" };
    const attachOrigin = nativeAttachOrigin(env) ?? proxyEnvOrigin(env);
    if (attachOrigin !== undefined) return { mode: "attach", attachOrigin };
    return { mode: "spawn" };
}

/** #1774: true when this OMP process routes model traffic through a bili proxy —
 *  self-bootstrap (gate passed), launcher/MITM launch (BILLION_CONTEXT_PROXY), or
 *  /bili/-rewrite launch (BILI_PROVIDER_REWRITES). Only then can a long preflight
 *  outrun OMP's 300s first-parsed-event watchdog. */
export function ompTrafficRidesBili(env: NodeJS.ProcessEnv): boolean {
    return nativeBootstrapGate(env, "BILI_NATIVE_OMP")
        || proxyEnvOrigin(env) !== undefined
        || env.BILI_PROVIDER_REWRITES !== undefined;
}

function errMessage(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
}

const state: NativeInterceptState = {
    origin: undefined,
    ready: Promise.resolve(undefined),
    headersFor: () => ({ [BILI_HOST_RECOVERY_OWNER_HEADER]: BILI_HOST_RECOVERY_OWNER_OMP }),
};

// #9078 (F2): omp's incremental conversion is now the SHARED envelope SDK
// applied at this fetch chokepoint (owner directive: route omp through the
// same fetch-layer mechanism as opencode-native/dsh-native). omp never emits
// header events, so the ONLY identity signal at the fetch layer is the
// `prompt_cache_key` body field the plugin layer stamped (pi.ts
// stampPromptCacheKey — present exactly when the plugin is active); the
// beforeSend hook reads it as the conversation id. The legacy #3248
// plugin-incremental lane (probeIncrementalTurns + planIncrementalTurn + the
// applied-seq ack collector + the #3378 single-flight guard) is RETIRED for
// omp: the envelope truncates the conversation to [anchor+delta] from the
// body's own wire anchor, and fault observability rides
// envelope.noteResponse (x-bili-ack / x-bili-env-fault) — the SAME mechanism
// opencode-native (opencodeV1EnvelopeBeforeSend) and dsh-native use.
let ompEnvelope = createEnvelopeAttach();
const ompStampedSids = new Set<string>();
const ompBailLogged = new Set<string>();
const ompFaultLogged = new Set<string>();

/** #4491 omp msgids: align the host's branch-entry ids (stashed by the omp
 *  extension's before_provider_request for this conversation id) against the
 *  ACTUALLY-sent wire messages — count + role, pairwise. Returns the id
 *  sequence only on a provable 1:1 match; any mismatch (branch out of sync
 *  with the sent history, a native-compaction summary that became a wire
 *  message but has no entry id, an aux persona, an older host without
 *  getBranch) returns undefined and the turn rides without the field. The
 *  sent messages are the alignment authority: a sequence that cannot be
 *  proven parallel is never sent — a misaligned id would pin the wrong
 *  identity server-side, while a missing field merely falls back to
 *  content-derived ids. */
function ompTurnMsgIds(sid: string, messages: IncrementalWireMessage[]): string[] | undefined {
    const hint = hostMsgIdHintFor(sid);
    if (hint === undefined || hint.length !== messages.length) return undefined;
    const ids: string[] = [];
    for (let i = 0; i < hint.length; i++) {
        if (hint[i].role !== messages[i].role) return undefined;
        ids.push(hint[i].id);
    }
    return ids;
}

/** Test hook: fresh envelope + bookkeeping (module state across suites). */
export function __resetOmpIncrementalForTests(): void {
    ompEnvelope = createEnvelopeAttach();
    ompStampedSids.clear();
    ompBailLogged.clear();
    ompFaultLogged.clear();
}

/** Test hook: the current envelope fault for the last noted conversation
 *  ("" = healthy). A non-200 with no well-formed x-bili-ack parks the fault
 *  here instead of silently triggering recovery — the no-fallback discipline
 *  the #9078(F2) surfacing makes observable. */
export function _ompEnvelopeFaultForTests(): string {
    return ompEnvelope.client.lastError;
}

export async function ompIncrementalBeforeSend(_url: string, init: RequestInit | undefined): Promise<void> {
    try {
        if (init === undefined || typeof init.body !== "string") { return; }
        const headers = new Headers(init.headers);
        // The envelope owns the converted turn — never re-convert an
        // already-marker'd request (same guard as opencode-native).
        if (headers.has(INCREMENTAL_TURN_MARKER_HEADER)) { return; }
        let parsed: unknown;
        try {
            parsed = JSON.parse(init.body);
        } catch {
            return;
        }
        if (parsed === null || typeof parsed !== "object") return;
        const b = parsed as { messages?: unknown; model?: unknown; system?: unknown; prompt_cache_key?: unknown };
        // #9114: wire-shape guard, not vendor-shape (same contract as opencode
        // V1's beforeSend). detectWireFormat names the conversation key per
        // wire (google `contents` / responses `input` / anthropic+openai
        // `messages`); the old messages-only guard left google/responses turns
        // full-resent. The model requirement stays for the messages wire only —
        // a google body carries no `model` field (the model rides the URL).
        const wire = detectWireFormat(parsed);
        if (wire === undefined) { return; }
        if (wire !== "google" && typeof b.model !== "string") { return; }
        // omp's identity signal at the fetch layer: the prompt_cache_key the
        // plugin layer stamped into the body (omp never emits header events,
        // so there is no conversation header to read here).
        const sid = typeof b.prompt_cache_key === "string" ? b.prompt_cache_key.trim() : "";
        if (sid.length === 0) { return; }
        // #9882: delegation stamp at the fetch chokepoint — omp never emits
        // header events, so the envelope path below was the ONLY place the
        // marker rode; the compression channel needs it on EVERY request
        // (knob-gated, verdict-independent — an older proxy ignores the
        // unknown header). The envelope path re-sets the same values
        // idempotently when it lands.
        if (pluginCompressionProxyEnabled()) {
            headers.set("x-bili-plugin", "omp");
            headers.set("x-bili-plugin-conversation", sid);
            headers.set("x-bili-plugin-compression", "proxy");
        }
        // #5403/#5418: feed the SAME proven id list into the shared watermark
        // channel (the fetch chokepoint emits x-bili-pf-count + tail-ids; core
        // = pf-channel.ts) on EVERY parsed ANTHROPIC-WIRE model request —
        // converting turns ride the envelope, skipped/degraded/full-resend
        // turns ride this field instead. A failed alignment (undefined)
        // CLEARS the stored list like every other adapter — never ride a
        // stale one. OpenAI-shaped turns are deliberately NOT re-screened
        // here: ompTurnMsgIds' strict count+role proof cannot bridge the
        // config-assembled leading system|developer run of real egress (no
        // branch entry ⇒ guaranteed length mismatch ⇒ clear), and this
        // planner runs AFTER the shared before_provider_request capture — a
        // clear here would ERASE that resolver's position-aware list
        // (bili-ps-N tokens) for the same conversation id. Openai-wire turns
        // stay covered by that resolver alone (#2583 per-model egress).
        const anthropicWire = wireMessagesLookAnthropic(b.messages);
        let turnMsgIds: string[] | undefined;
        if (anthropicWire) {
            turnMsgIds = ompTurnMsgIds(sid, b.messages as IncrementalWireMessage[]);
            pfChannel.pfCaptureIds(sid, turnMsgIds);
        }
        // #9078 (F2): the shared envelope SDK truncates the conversation to
        // [anchor+delta] — the unified fetch-layer mechanism (owner). The cut
        // is WIRE-AGNOSTIC: the SDK is idless (_entriesOf is never read) and
        // locates the cut by the in-conversation wire anchor, so every wire
        // whose body carries a conversation id is truncated here. #9114 closed
        // the last gap: google `contents` / responses `input` now get a pck too
        // (stampPromptCacheKey gates on detectWireFormat), so all four wires
        // ride the envelope. The anthropicWire gate above shields ONLY the
        // watermark channel (#5403/#5418), NOT the envelope.
        // A bail leaves the body byte-identical; per AGENTS.md principle 0 there
        // is NO fallback lane — the turn proceeds with the original body and the
        // server decides identity (logged once per sid+bail).
        const env = ompEnvelope.attach(b as Record<string, unknown>, sid, () => envelopeWireEntries(b as Record<string, unknown>, turnMsgIds));
        if (env !== undefined) {
            const turnId = newIncrementalTurnId();
            // #3304: stash the pre-swap body under this turn's id — if the
            // proxy dies before the send lands, the direct-send guard
            // restores these bytes instead of forwarding the envelope.
            rememberOriginalBody(turnId, init.body);
            headers.set("x-bili-plugin", "omp");
            headers.set("x-bili-plugin-conversation", sid);
            headers.set(INCREMENTAL_TURN_MARKER_HEADER, "1");
            headers.set(INCREMENTAL_TURN_ID_HEADER, turnId);
            init.headers = headers;
            init.body = JSON.stringify(env);
            if (!ompStampedSids.has(sid)) {
                ompStampedSids.add(sid);
                logHostEvent("info", "[native-client]", `[omp] incremental: forwarding [anchor+delta] — legacy msg-id stamp disabled for this conversation (#9078)`);
            }
            return;
        }
        // #9882: the compression-channel stamp must ride EVERY request, not
        // just envelope turns. A bail / full-resend / skip turn has no
        // envelope (the branch above returned), so write the stamp back here —
        // otherwise these turns reach the proxy anonymously and
        // pluginCompressionProxyHeader (which requires the x-bili-plugin
        // marker to be present) drops the compression stamp. Knob-gated like
        // the stamp itself; the envelope branch re-writes the same values
        // idempotently when it lands.
        if (pluginCompressionProxyEnabled()) {
            init.headers = headers;
        }
        if (ompEnvelope.lastBail.length > 0) {
            const key = `${sid}\u0000${ompEnvelope.lastBail}`;
            if (!ompBailLogged.has(key)) {
                if (ompBailLogged.size > 64) ompBailLogged.clear();
                ompBailLogged.add(key);
                logHostEvent("warn", "[native-client]", `[omp] envelope bail — sid=${sid} — ${ompEnvelope.lastBail} — turn proceeds WITHOUT client ids; the server assigns identity (no fallback lane)`);
            }
        }
    } catch (e) {
        // never break the host's request on adapter failure
    }
}

state.beforeSend = ompIncrementalBeforeSend;
// #3304: the omp swap stamps the turn id atomically with the body, so the
// strict shared guard applies — mutated + unrestorable ⇒ refuse locally. A
// direct send also drops the prompt_cache_key the plugin stamped (no proxy
// strips it on that path).
state.prepareDirectSend = createOmpDirectSendGuard();
// #5032: arm the guard's second window source — omp never stamps a
// context-window header (no before_provider_headers), so without this arm
// the reader was always empty and oversized history egressed on outage.
state.declaredWindowForDirect = piDeclaredWindowForDirect;

export function ompEnvelopeOnResponse(_url: string, response: Response, headers?: Record<string, string>): void {
    // #9078 (F2): envelope fault observability — the proxy stamps x-bili-ack
    // on every envelope turn's 200; the conversation id rides in the request
    // headers (stamped by ompIncrementalBeforeSend). ANY non-200 must reach
    // the SDK too: noteResponse records the fault through `lastError` (logged
    // below), so a stuck session stays visible instead of failing silently
    // (no-fallback ruling, 2026-12-04).
    const conversationId = headers?.["x-bili-plugin-conversation"];
    if (conversationId === undefined) return;
    try {
        ompEnvelope.noteResponse(conversationId, response.status, response.headers);
        const err = ompEnvelope.client.lastError;
        if (err.length > 0) {
            const key = `${conversationId}\u0000${err}`;
            if (!ompFaultLogged.has(key)) {
                if (ompFaultLogged.size > 64) ompFaultLogged.clear();
                ompFaultLogged.add(key);
                logHostEvent("error", "[native-client]", `[omp] envelope FAULT for ${conversationId} — ${err} — the envelope anchor is kept; the fault is surfaced here, no silent recovery (#9078)`);
            }
        }
    } catch {
        // observability only
    }
}

state.onResponse = ompEnvelopeOnResponse;

async function bootstrap(): Promise<string | undefined> {
    try {
        const handle = await ensureProxyRunning(
            { host: LAUNCHER_DEFAULT_HOST, port: 0, passthrough: false, debug: false, lane: "omp" },
            { scriptPath: nativeProxyScriptPath() },
        );
        const origin = handle.origin;
        state.origin = origin;
        process.env.BILLION_CONTEXT_PROXY = origin;
        return origin;
    } catch (err) {
        logHostEvent("error", "[native-client]", `bili-native: proxy bootstrap failed — model traffic goes direct (uncompressed): ${errMessage(err)}`);
        return undefined;
    }
}

let _spawnForTest: (() => Promise<string | undefined>) | undefined;

/** Test hook: replace the attach-fallback spawn (and the respawn self-heal's
 *  spawn) with a stub. Pass undefined to restore. */
export function _setSpawnForTest(fn?: () => Promise<string | undefined>): void {
    _spawnForTest = fn;
}

/** #1135/#1365: the attached origin can go stale — at startup (the owning
 *  launcher exited before this process started) or at runtime (it exits while
 *  this session still rides the shared proxy, #1130). Probe before trusting
 *  it: healthy → keep attaching (a transient blip costs nothing — the session
 *  never migrates). DEAD + routed-channel evidence (#1365: /bili/-baked model
 *  traffic was observed at some origin) → the session's context lives at THAT
 *  origin, so wait for the pinned target to come back (bounded by
 *  BILI_ATTACH_HEALTH_DEADLINE_MS) instead of spawning — a second instance
 *  would serve tools while the model channel stays pinned elsewhere and every
 *  bili tool call 404s against it (unrecoverable split); the env is preserved
 *  so the user's target stays declared. DEAD with no evidence after the grace
 *  window (BILI_ATTACH_EVIDENCE_GRACE_MS) → unfreeze the preset env and fall
 *  back to spawning our own proxy, re-arming respawn as a pure spawn. Resolves
 *  to the origin the client should use — the (recovered) attach origin, the
 *  fallback origin, or undefined when nothing came up. */
export async function verifyAttachAndRecover(attachOrigin: string): Promise<string | undefined> {
    // #1365: routed evidence outranks the planned origin — probe where the
    // model channel actually points, not where the env says it should. An
    // EXPLICIT BILLION_CONTEXT_ATTACH outranks both: it names the plugin API
    // endpoint directly, and a routed model origin may be a plain model-only
    // path (e.g. an admin-gated port) that never exposes the plugin manifest.
    const explicitAttachOrigin = nativeAttachOrigin(process.env);
    const home = explicitAttachOrigin ?? state.routedOrigin ?? attachOrigin;
    const version = await fetchProxyVersion(home).catch(() => undefined);
    if (version !== undefined) {
        // Restore the readyOrigin short-circuit — a runtime recovery clears
        // state.origin before re-probing, and a transient blip must not leave
        // it dangling.
        publishOrigin(home);
        return home;
    }
    const pinned = explicitAttachOrigin ?? state.routedOrigin ?? (await observeRoutedOrigin(state));
    if (pinned !== undefined) {
        const back = await waitForProxyVersion(pinned);
        if (back !== undefined) {
            publishOrigin(back);
            logHostEvent("info", "[native-client]", `bili-native(omp): attach target ${pinned} is healthy again — attached, no second instance spawned`);
            return back;
        }
        logHostEvent(
            "error",
            "[native-client]",
            explicitAttachOrigin !== undefined
                ? `bili-native(omp): explicit attach target ${pinned} unreachable within the health deadline — refusing to spawn a second instance (your declared endpoint stays authoritative). Start your proxy at ${pinned} or unset BILLION_CONTEXT_ATTACH; bili keeps re-checking and self-heals when it comes back.`
                : `bili-native(omp): attach target ${pinned} is down and this process's model channel is pinned to it — refusing to spawn a second instance (bili tools would 404 against the other one). Start your proxy at ${pinned} or unset BILLION_CONTEXT_PROXY; bili keeps re-checking and self-heals when it comes back.`,
        );
        state.origin = undefined;
        return undefined;
    }
    logHostEvent("error", "[native-client]", `bili-native(omp): attach target ${attachOrigin} is not healthy — falling back to a spawned proxy`);
    delete process.env.BILLION_CONTEXT_PROXY;
    state.attach = false;
    publishOrigin(undefined, false); // env already cleared above

    const start = singleFlight(_spawnForTest ?? bootstrap);
    state.respawn = start;
    // Publish whatever origin lands on BOTH the shared state and the env —
    // env readers (compaction reporter, /acp status) must never disagree with
    // what the route resolves, whoever produced the origin.
    const landed = start().then((o) => {
        if (o !== undefined) publishOrigin(o);
        return o;
    });
    state.ready = landed;
    return landed;
}

const plan = planNativeOmp(process.env);

/** Wire the shared intercept state for the planned mode. Attach mode arms
 *  even under NODE_TEST_CONTEXT (it installs no global patches and spawns
 *  nothing while the target is healthy, so tests can drive it directly);
 *  spawn mode stays test-guarded because bootstrap forks a real proxy. */
export function armNativeOmp(p: typeof plan): void {
    if (p.mode === "off") return;
    markNativeHost(process.env, "omp");
    if (p.mode === "attach") {
        state.attach = true;
        const attachOrigin = p.attachOrigin;
        if (attachOrigin !== undefined) {
            // #1135: arm the SAME probe+fallback for runtime death — the
            // attached proxy is usually owned by ANOTHER launcher that can
            // exit while this session rides it; the resolver then re-probes
            // and falls back exactly like at startup. No synchronous
            // state.origin freeze: the fetch intercept resolves live per
            // request via readyOrigin(state).
            process.env.BILLION_CONTEXT_PROXY = attachOrigin;
            const start = singleFlight(() => verifyAttachAndRecover(attachOrigin));
            state.respawn = start;
            state.onGiveUp = () => {
                delete process.env.BILLION_CONTEXT_PROXY;
            };
            // #1365: late routed evidence — if model traffic later arrives baked
            // against a DIFFERENT origin than the one we attached to, rebind there
            // (the context lives where the models go). Fire-and-forget with a
            // liveness check: only converge on a target we can actually reach.
            state.onRoutedOriginObserved = (origin) => {
                if (state.origin === origin) return;
                void fetchProxyVersion(origin).catch(() => undefined).then((version) => {
                    if (version === undefined || state.origin === origin) return;
                    state.origin = origin;
                    process.env.BILLION_CONTEXT_PROXY = origin;
                    logHostEvent("warn", "[native-client]", `bili-native(omp): model channel pinned to ${origin} — rebinding bili tools there`);
                });
            };
            state.ready = start();
        } else {
            state.ready = Promise.resolve(undefined);
        }
    } else if (process.env.NODE_TEST_CONTEXT === undefined) {
        const start = singleFlight(bootstrap);
        state.respawn = start;
        // #1531: pi-native's #1243 pattern — before_provider_request reads the
        // proxy base from BILLION_CONTEXT_PROXY, which bootstrap() writes
        // asynchronously. Publish the ready promise so the awaited runtime-info
        // report can wait on the writer instead of racing it.
        setNativeOriginWaiter({ wait: () => readyOrigin(state) });
        state.onGiveUp = () => {
            // We wrote BILLION_CONTEXT_PROXY at successful bootstrap. If the proxy
            // dies mid-session and the respawn fails, traffic goes direct — clear
            // the env so event-time ownership checks (session_before_compact
            // cancel, prompt_cache_key stamping) stop claiming compression
            // ownership and native compaction comes back with the direct traffic.
            delete process.env.BILLION_CONTEXT_PROXY;
        };
        state.ready = start();
    }
}

if (plan.mode !== "off") armNativeOmp(plan);

// #1774: widen OMP's first-parsed-event watchdog before any stream can start — a
// preflight over a large context holds the response for minutes while OMP only
// sees keep-alive comments, and its default 300s timer would abort mid-compression.
// Sync at module eval so it lands before the first request; user-pinned values win.
// #6088: same for OMP's message threads — OMP reads the switch per request, so
// defaulting it off here makes every turn carry the full history bili compresses.
if (process.env.NODE_TEST_CONTEXT === undefined && ompTrafficRidesBili(process.env)) {
    applyOmpFirstEventTimeout(process.env);
    applyOmpMessageThreadsOff(process.env);
}

// node:test imports this module for shouldBootstrapNativeOmp — never
// patch globalThis.fetch or bootstrap a real proxy from inside a test run.
if (process.env.NODE_TEST_CONTEXT === undefined && plan.mode !== "off") {
    installNativeFetchIntercept(state);
    // #1295: declared custom-wire endpoints — same config source as the proxy;
    // takes effect on the next host start (config is read once at arm time).
    void loadDeclaredModelEndpoints().then(setDeclaredModelEndpoints);
}

/** Test hook: point the module state at a lane origin (the incremental
 *  beforeSend reads state.origin as its probe base). */
let originPinnedForTest = false;

/** Publish a discovered origin to the shared state + env. Every async
 *  discovery path funnels through here so a test-pinned base (see
 *  _setOmpOriginForTest) survives attach verify / respawn landing at an
 *  arbitrary point during a suite — without the guard the pin gets clobbered
 *  mid-test and probes race off to the REAL lane. */
function publishOrigin(origin: string | undefined, envToo = true): void {
    if (originPinnedForTest) return;
    state.origin = origin;
    if (!envToo) return;
    if (origin === undefined) delete process.env.BILLION_CONTEXT_PROXY;
    else process.env.BILLION_CONTEXT_PROXY = origin;
}

export function _setOmpOriginForTest(origin: string | undefined): void {
    originPinnedForTest = origin !== undefined;
    state.origin = origin;
}

/** Test hook: expose the armed runtime-recovery seam (mirrors pi/opencode/dsh). */
export function _stateRespawnForTest(): (() => Promise<string | undefined>) | undefined {
    return state.respawn;
}

/** Test hook (#5032): expose the armed direct-send window reader. */
export function _declaredWindowHookForTest(): (() => number | undefined) | undefined {
    return state.declaredWindowForDirect;
}

/** Test hook: inspect the owner marker installed by the native OMP host. */
export function _headersForTest(url: string): Record<string, string> | undefined {
    return state.headersFor?.(url);
}

/** Test hook (#1365): record routed-channel evidence without the fetch patch. */
export function _noteRoutedForTest(url: string): void {
    noteRoutedOrigin(state, url);
}

/** Test hook: reset the module-level state in place (closures capture the
 *  object reference) so suites can drive armNativeOmp repeatedly. */
export function _resetNativeStateForTest(): void {
    state.attach = undefined;
    state.origin = undefined;
    state.routedOrigin = undefined;
    state.onRoutedOriginObserved = undefined;
    state.respawn = undefined;
    state.onGiveUp = undefined;
    state.ready = Promise.resolve(undefined);
    _spawnForTest = undefined;
    delete process.env.BILLION_CONTEXT_PROXY;
}

export default createBiliPlugin("omp");
