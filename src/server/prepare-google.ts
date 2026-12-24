import http from "node:http";
import type { CompressionCore, Config, PackSurface, Prompts } from "acp-kernel";
import { coreToGoogle, googleToCore, type BiliMessage, type GoogleRequestBody } from "acp-kernel/wire";
import type { ProxyOptions } from "../config.js";
import { usageGradeInputBaseline, type Prepared } from "../server.js";
import type { DecideConfig } from "../nudge-decide.js";
import { renderNone as knobRenderNone, egressPlaneGateOn } from "../knobs.js";
import { ccrLoopConfig, contentStoreOf } from "../store.js";
import { getStore } from "../persist.js";
import { stampEgressRids } from "./egress-lane-io.js";
import type { Session } from "../session.js";
import { EgressFullTableLoadError } from "../storage/egress-state.js";
import type { IncrProbeHit } from "./egress-incremental.js";
import { runLane } from "./lane-run.js";
import { googleLaneAdapter } from "./lane-adapter-google.js";

/** Gemini native wire (`POST /v1beta/models/<model>:generateContent|
 *  :streamGenerateContent`). The whole protocol-agnostic spine (egress
 *  authority, snapshot, the kernel pass, record/serve-from-log, the error
 *  ladder, clamping, stats, the ack) lives ONCE in runLane (#9174 item-4);
 *  this entry point only binds the google wire adapter and forwards. The
 *  wire-specific assembly (contents/systemInstruction/tools, the alternating-
 *  role nudge merge, the tool-name set) lives in googleLaneAdapter. */
export async function prepareGoogle(
    parsed: GoogleRequestBody,
    opts: ProxyOptions,
    core: CompressionCore,
    config: Config,
    prompts: Prompts,
    surface: PackSurface,
    log: (level: string, msg: string) => void,
    session: Session,
    pluginMode: boolean,
    internalFallback: boolean,
    nativeWindow: number,
    model: string | undefined,
    stream: boolean,
    visibilityMarkers: boolean,
    upstreamOrigin: string,
    req: http.IncomingMessage,
    decide?: DecideConfig,
    isReprepare = false,
    incrHit?: IncrProbeHit,
): Promise<Prepared> {
    return runLane(googleLaneAdapter, {
        parsed, opts, core, config, prompts, surface, log, session,
        pluginMode, internalFallback, nativeWindow, model, stream, visibilityMarkers,
        upstreamOrigin, req, decide, isReprepare, incrHit,
    });
}

/** `POST /v1beta/models/<model>:countTokens` — the fold-prune twin of
 *  prepareCountTokens: the client measures the payload the proxy would
 *  actually forward. Gemini's endpoint reads `contents`/`systemInstruction`
 *  and answers `{totalTokens}`, so only the contents array is rewritten. */
export function prepareGoogleCountTokens(
    parsed: GoogleRequestBody,
    core: CompressionCore,
    config: Config,
    log: (level: string, msg: string) => void,
    session: Session,
    model?: string,
): Prepared {
    const sessionId = session.id;
    try {
        const { msgs } = googleToCore(parsed, { egressPlaneOn: egressPlaneGateOn() });
        // Read-only preview: the store rides in so placeholder substitution is
        // counted, but nothing is adopted (state is discarded here too).
        // #8781 follow-up: the plane is ARMED here (egressPlaneOn), and an idless body
        // arrives as an h_ content hash, which the kernel's tripwire rejects. Stamp the
        // prospective r<rid> first so the preview counts what the plane would actually
        // serve. No-op when the plane is off.
        const stampedMsgs = stampEgressRids(getStore()?.egressOpLogStore(), sessionId, msgs, undefined);
        const turn = core.processTurn({ messages: stampedMsgs, state: session.state, config: ccrLoopConfig(session, { ...config, egressPlaneOn: egressPlaneGateOn() }), tokenCount: usageGradeInputBaseline(session), renderTags: knobRenderNone() ? "none" : "text-only", contentStore: contentStoreOf(session) });
        const stripped = turn.messages; // #9176: no host-side strip (matches the main lane)
        const rebuilt: GoogleRequestBody = { ...parsed, contents: coreToGoogle(stripped as BiliMessage[], { model }) };
        delete (rebuilt as Record<string, unknown>).prompt_cache_key; // #9114: pck parity with the main lane
        log("info", `[${sessionId}] countTokens pruned: ${stampedMsgs.length} → ${stripped.length} msgs`);
        return {
            body: JSON.stringify(rebuilt),
            session,
            processedMessages: [],
            originalMessages: stampedMsgs,
            protocol: "google",
            stream: false,
            compressInjected: false,
        };
    } catch (err) {
        // #9130 ruling: the full-table-load assertion is a hard fault — propagate, never degrade.
        if (err instanceof EgressFullTableLoadError) throw err;
        log("warn", `[${sessionId}] countTokens prune failed, forwarding unchanged: ${String(err)}`);
        return {
            body: JSON.stringify({ ...parsed }),
            session,
            processedMessages: [],
            originalMessages: [],
            protocol: "google",
            stream: false,
            compressInjected: false,
        };
    }
}
