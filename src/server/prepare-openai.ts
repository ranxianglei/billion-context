import http from "node:http";
import type { CompressionCore, Config, PackSurface, Prompts } from "acp-kernel";
import { isRenderedSummaryMessage } from "acp-kernel";
import { coreToOpenai, type BiliMessage, type OpenAIMessage, type OpenAIRequestBody } from "acp-kernel/wire";
import type { CompressReasoningConfig } from "../reasoning-drop.js";
import type { ProxyOptions } from "../config.js";
import { hardenOpenaiAssistantContent, systemToUser } from "../util.js";
import type { Prepared } from "../server.js";
import type { DecideConfig } from "../nudge-decide.js";
import type { IncrProbeHit } from "./egress-incremental.js";
import type { Session } from "../session.js";
import type { EgressViewRow } from "../storage/egress-state.js";
import { rebuildCoreFromLog } from "../storage/egress-serve.js";
import { runLane } from "./lane-run.js";
import { openaiLaneAdapter } from "./lane-adapter-openai.js";

/** READ half (openai): rebuild the egress view into the exact elements the
 *  outbound renderer would have produced. Returns null when the view does not
 *  rebuild. Exported for the egress-serve conformance tests. */
export function serveOpenaiOutbound(view: readonly EgressViewRow[]): OpenAIMessage[] | null {
  const core = rebuildCoreFromLog(view);
  if (core === null) return null;
  return hardenOpenaiAssistantContent(coreToOpenai(systemToUser(core, (m: BiliMessage) => isRenderedSummaryMessage(m))));
}

/** #7398 deferred body: preserve the wire key order (duplicate keys keep their
 *  first occurrence, exactly as JSON.parse does) and swap only the conversation
 *  array back in. Every OTHER field is carried over by reference, byte-identical. */
function materializeDeferredBody(parsed: OpenAIRequestBody, wireOrder: Iterable<string>, messages: unknown): OpenAIRequestBody {
  const top = parsed as unknown as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of wireOrder) {
    if (key === "messages") out[key] = messages;
    else if (key in top) out[key] = top[key];
  }
  return out as unknown as OpenAIRequestBody;
}

/** OpenAI wire (`/v1/chat/completions`, `/v1/responses`, codex/zed). The whole
 *  protocol-agnostic spine lives ONCE in runLane (#9174 item-4); this entry point
 *  binds the openai wire adapter and forwards. The watermark fastpath / stage-0
 *  msgid pin / strict-echo reasoning repair the old monolith carried are removed
 *  per the clean-lane directive — only the deferred-body materialization (a live
 *  perf path in handle.ts) is kept here. */
export async function prepareOpenai(
  parsed: OpenAIRequestBody,
  req: http.IncomingMessage,
  opts: ProxyOptions,
  core: CompressionCore,
  config: Config,
  prompts: Prompts,
  surface: PackSurface,
  log: (level: string, msg: string) => void,
  session: Session,
  pluginMode: boolean,
  internalFallback: boolean,
  upstreamOrigin: string,
  nativeWindow: number,
  reasoning: CompressReasoningConfig | undefined,
  visibilityMarkers: boolean,
  billingUpstream?: string,
  decide?: DecideConfig,
  bodyText?: string,
  bodyParseDeferred = false,
  isReprepare = false,
  incrHit?: IncrProbeHit,
): Promise<Prepared> {
  // #7398 perf: handle.ts may have deferred the full JSON.parse (the conversation
  // array is still the null marker). Materialize it back into the mutated body,
  // preserving wire key order. Kept: deferral is a live path. The watermark fastpath
  // that also consumed bodyText is removed (clean-lane directive #9174).
  let body = parsed;
  if (bodyParseDeferred && !Array.isArray(parsed.messages)) {
    const text = bodyText !== undefined ? bodyText : incrHit !== undefined ? await incrHit.body.fullText() : undefined;
    if (text !== undefined) {
      const full = JSON.parse(text) as OpenAIRequestBody;
      body = materializeDeferredBody(parsed, Object.keys(full), full.messages);
    }
  }
  return runLane(openaiLaneAdapter, {
    parsed: body,
    req,
    opts,
    core,
    config,
    prompts,
    surface,
    log,
    session,
    pluginMode,
    internalFallback,
    nativeWindow,
    model: typeof body.model === "string" ? body.model : "",
    stream: body.stream === true,
    visibilityMarkers,
    upstreamOrigin,
    billingUpstream,
    decide,
    isReprepare,
    incrHit,
    reasoning,
  });
}
