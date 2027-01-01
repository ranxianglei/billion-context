// #9947: the google nudge-decide side body rendered systemInstruction as the
// bare system string (regression from the #9174 1578d3fa8 lane-spine rewrite;
// the main lane renders a Content object { parts: [{ text }] }). Pin both
// directions: non-empty renders the Content object (same as the main lane),
// empty renders no systemInstruction at all.
import assert from "node:assert/strict";
import test from "node:test";

process.env.NODE_ENV = "test";

import { googleToCore } from "acp-kernel/wire";
import { defaultConfig } from "acp-kernel";
import { CONVERTERS } from "../src/server/lane-converters.ts";
import { systemCarrierTexts } from "../src/util.ts";
import type { ProxyOptions } from "../src/config.ts";
import type { Session } from "../src/session.ts";
import type { ToWireArgs } from "../src/server/lane-runtime.ts";
import { VALIDATORS } from "./wire-contract-fakes.ts";

const FLOW = "FLOW-SYSTEM-HEAD";

function fakeSession(id: string): Session {
    return { id, meta: {}, state: {}, stats: { requests: 0 }, metadata: {} } as unknown as Session;
}

function wireArgs(over: Partial<ToWireArgs>): ToWireArgs {
    return {
        core: [],
        nudgeText: undefined,
        model: "gemini-3-pro-preview",
        flowSystem: FLOW,
        tools: [],
        parsed: {},
        session: fakeSession("9947"),
        stream: false,
        opts: {} as ProxyOptions,
        config: defaultConfig(100_000),
        upstreamOrigin: "http://127.0.0.1",
        strictEchoArmed: false,
        log: () => {},
        ...over,
    };
}

test("#9947 google decide side body: systemInstruction is a Content object, same flow head as the main lane", () => {
    const body = {
        model: "gemini-3-pro-preview",
        contents: [
            { role: "user", parts: [{ text: "q1" }] },
            { role: "model", parts: [{ text: "a1" }] },
            { role: "user", parts: [{ text: "q2" }] },
        ],
        systemInstruction: { parts: [{ text: "client system" }] },
    };
    const { msgs: core } = googleToCore(body as never);
    const sideBody = CONVERTERS.google.buildDecideSideBody!({
        parsed: body as Record<string, unknown>,
        core,
        tools: [],
        systemText: FLOW,
        promptText: "decide?",
        maxTokens: 64,
        model: "gemini-3-pro-preview",
        strictEchoArmed: false,
        log: () => {},
        sessionId: "[REDACTED]",
    });

    assert.deepEqual(sideBody["systemInstruction"], { parts: [{ text: FLOW }] }, "decide side body renders the object shape");
    assert.deepEqual(VALIDATORS.google(sideBody), [], "the object shape passes the google wire-contract validator");
    assert.deepEqual(systemCarrierTexts(sideBody), [FLOW], "systemCarrierTexts reads the object-shaped carrier");

    const mainWire = CONVERTERS.google.toWire(wireArgs({ parsed: body as Record<string, unknown>, flowSystem: FLOW }));
    assert.deepEqual(
        sideBody["systemInstruction"],
        mainWire["systemInstruction"],
        "decide side body and main lane render the same flow head identically",
    );
});

test("#9947 google decide side body: empty flow head renders no systemInstruction, matching the main lane", () => {
    const body = { model: "gemini-3-pro-preview", contents: [{ role: "user", parts: [{ text: "q1" }] }], systemInstruction: { parts: [{ text: "OLD" }] } };
    const { msgs: core } = googleToCore(body as never);
    const sideBody = CONVERTERS.google.buildDecideSideBody!({
        parsed: body as Record<string, unknown>,
        core,
        tools: [],
        systemText: "",
        promptText: "decide?",
        maxTokens: 64,
        model: "gemini-3-pro-preview",
        strictEchoArmed: false,
        log: () => {},
        sessionId: "[REDACTED]",
    });
    assert.equal(sideBody["systemInstruction"], undefined, "the table's truth (no system) renders none — never the request's own instruction");
    assert.deepEqual(VALIDATORS.google(sideBody), []);
    const mainWire = CONVERTERS.google.toWire(wireArgs({ parsed: body as Record<string, unknown>, flowSystem: "" }));
    assert.equal(mainWire["systemInstruction"], undefined, "main lane renders none for the same empty head");
});
