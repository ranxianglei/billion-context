// src/server/lane-adapter-google.ts — the Gemini-native wire adapter (#9174 item-4).
//
// The thin slice of protocol-specific behaviour the shared orchestration
// (lane-run.ts runLane) cannot know without the wire format. Everything here is
// the google twin of what the other lane adapters supply; the ~90% protocol-
// agnostic spine (egress authority, snapshot, kernel pass, record/serve, error
// ladder, clamping, stats, ack) lives ONCE in runLane.

import {
    coreToGoogle,
    googleToCore,
    normalizeGoogleUserPartOrder,
    type BiliMessage,
    type GoogleContent,
    type GoogleRequestBody,
    type GoogleTool,
} from "acp-kernel/wire";
import type { ToolPrompts } from "acp-kernel";
import { renderNone as knobRenderNone } from "../knobs.js";
import { stripDecisionReasoningFields } from "../nudge-decide.js";
import { stripRawStage } from "../marker/engine.js";
import { injectGoogleTool } from "./inject.js";
import {
    ABSORB_TOOL_NAME,
    READ_ORIGINAL_IMAGE_TOOL_GOOGLE,
    RULE_TOOL_GOOGLE,
    absorbToolsFor,
    blockOpsTools,
    retrieveToolsFor,
} from "../compress-tool.js";
import { retrieveToolName } from "../store.js";
import { currentCalibrationFactor } from "../util.js";
import { imageReserveFor, resolveKnownOutputCeiling } from "../server.js";
import { clampOutgoingOutput, dshLedgerFloorTokens } from "./budget.js";
import type { LanePreparedExtra, WireLaneAdapter } from "./lane-runtime.js";

/** #3159/#5390: Gemini rejects non-alternating roles and 400s a plain-text tail
 *  after a functionResponse part on Vertex — merge the nudge text into the
 *  trailing user turn with normalized part order instead of appending a new turn. */
function appendGoogleNudge(contents: GoogleContent[], text: string, model?: string): GoogleContent[] {
    const last = contents[contents.length - 1];
    if (last && (last.role ?? "user") !== "model") {
        const parts = Array.isArray(last.parts) ? last.parts : [];
        return [
            ...contents.slice(0, -1),
            { ...last, parts: normalizeGoogleUserPartOrder([...parts, { text }], { model }) },
        ];
    }
    return [...contents, { role: "user", parts: [{ text }] }];
}

export const googleLaneAdapter: WireLaneAdapter = {
    protocol: "google",
    dialect: "function",
    imageReserveWire: "google",

    renderStrategy() {
        // #2483/#8523: google pins "text-only" unless the knob flips it; client-
        // sent functionResponse parts ride out verbatim either way.
        return knobRenderNone() ? "none" : "text-only";
    },

    toCore(parsed, opts) {
        return googleToCore(parsed as GoogleRequestBody, { egressPlaneOn: opts.egressPlaneOn });
    },

    coreToWire(core, opts) {
        return coreToGoogle(core as BiliMessage[], { model: opts.model });
    },

    appendNudge(contents, text, model) {
        return appendGoogleNudge(contents as GoogleContent[], text, model);
    },

    buildSystem({ sysParts, clientSystem, parsed }) {
        // Untouched when nothing was added beyond the client's own text: the
        // original systemInstruction object rides through byte-identical instead
        // of being re-serialized into a new shape (prefix-cache anchor).
        const extraSystemParts = sysParts.slice(clientSystem ? 1 : 0);
        return extraSystemParts.length > 0
            ? { parts: sysParts.map((text) => ({ text })) }
            : (parsed as GoogleRequestBody).systemInstruction;
    },

    buildBody({ parsed, contents, tools, system }) {
        return { ...(parsed as Record<string, unknown>), contents, tools, systemInstruction: system };
    },

    // #9114-era google clamped its outgoing output budget on generationConfig.maxOutputTokens
    // (original prepare-google). Pricing uses the CLIENT system text (googleClientSystem), the
    // request's own upstreamOrigin, and the model id — byte-identical to the pre-refactor call.
    clampOutput(a) {
        clampOutgoingOutput(a.rebuilt, "generationConfig.maxOutputTokens", {
            systemText: a.clientSystem,
            tools: a.toolsOut,
            processedMessages: a.processedMessages,
            lastInputTokens: a.session.stats.lastInputTokens,
            lastInputTokensSource: a.session.stats.lastInputTokensSource,
            nativeWindow: a.nativeWindow,
            headroomWindow: a.config.modelContextLimit,
            imageTokens: imageReserveFor(a.session, "google", a.rebuilt, a.opts, a.upstreamOrigin),
            kFactor: currentCalibrationFactor(a.session.stats, a.session.metadata?.lastModel),
            kOrigin: a.session.stats.calibratedEstimateOrigin,
            origin: a.upstreamOrigin,
            ledgerFloorTokens: dshLedgerFloorTokens(a.session.metadata),
            knownOutputCeiling: resolveKnownOutputCeiling(a.req.headers, a.parsed as Record<string, unknown>, a.opts.routes, a.upstreamOrigin, a.opts.sessionHeader, a.model),
        }, a.sessionId, a.log, (c) => { a.session.stats.lastOutputClamp = { ...c, at: Date.now() }; });
    },

    buildDecideSideBody({ parsed, contents, tools, system, promptText, maxTokens }) {
        const src = parsed as GoogleRequestBody;
        const sideBody: Record<string, unknown> = {
            ...src,
            contents: [...(contents as GoogleContent[]), { role: "user", parts: [{ text: promptText }] }],
            tools,
            systemInstruction: system,
            generationConfig: { ...(src.generationConfig ?? {}), maxOutputTokens: maxTokens },
        };
        // #9114: the omp plugin's session-id carrier is not part of the Gemini API.
        delete sideBody.prompt_cache_key;
        stripDecisionReasoningFields("google", sideBody);
        return sideBody;
    },

    stripMarkers(parsed) {
        // #2798: stripRawStage owns the google walk (content.parts).
        return stripRawStage(parsed, "google");
    },

    injectTools({ tools, specs, toolPrompts, ccrOn, externalOn }) {
        return injectGoogleTool(tools as GoogleTool[] | undefined, specs, toolPrompts as ToolPrompts | undefined, ccrOn, externalOn);
    },

    egressTailKey(parsed) {
        // Computed AFTER stripRawStage (an overflow-refold re-prepare reuses the
        // already-stripped body, so a pre-strip tailKey would differ run-to-run).
        return JSON.stringify((parsed as GoogleRequestBody).contents ?? null);
    },

    inboundMessageCount(parsed) {
        const contents = (parsed as GoogleRequestBody).contents;
        return Array.isArray(contents) ? contents.length : 1;
    },

    inboundConversation(body) {
        const contents = (body as GoogleRequestBody).contents;
        return Array.isArray(contents) ? contents : [];
    },

    toolSpecs({ session, absorbBlock, absorbActive, rulesActive, ccrOn, imageRescaleArmed, blockOpsActive }) {
        const absorbTools = absorbToolsFor((absorbBlock as { toolName?: string } | undefined)?.toolName ?? ABSORB_TOOL_NAME);
        const blockOps = blockOpsTools();
        return [
            ...(absorbActive ? [absorbTools.google] : []),
            ...(rulesActive ? [RULE_TOOL_GOOGLE] : []),
            ...(ccrOn ? [retrieveToolsFor(retrieveToolName(session)).google] : []),
            ...(imageRescaleArmed ? [READ_ORIGINAL_IMAGE_TOOL_GOOGLE] : []),
            ...(blockOpsActive ? blockOps.google : []),
        ];
    },

    buildPreparedExtra(a: LanePreparedExtra) {
        return { google: { system: a.clientSystem, model: a.model }, systemNotes: a.systemNotes, renderTags: a.renderStrategy };
    },
};
