/**
 * #9321 — responses fold-round head parity: the compress fold round must render
 * the SAME developer head as the steady wire, so the upstream prompt-prefix cache
 * survives a fold instead of collapsing at element[0].
 *
 * Two defects were fixed (responses wire only; openai/anthropic/google already
 * re-injected their held client system):
 *  1. buildRequest's legacy fallback (no booked flow row — egress off / no store)
 *     rendered [systemPrompt] (bili sections only), dropping the client system.
 *     Fix: re-inject clientSystemText, like the sibling adapters.
 *  2. toCore pre-joined projection.systemParts with a plain newline pair, so the
 *     developer head lost the shared section separator between client sections
 *     (instructions + leading developer message). Fix: SEP-join.
 *
 * Pinned here:
 *  - toCore SEP-joins the client system sections (defect 2).
 *  - the fold-round buildRequest re-injects the client system (defect 1).
 *  - steady toWire developer head === fold-round buildRequest developer head,
 *    byte-for-byte (the actual #9321 cache-collapse assertion).
 */
import { test } from "node:test";
import assert from "node:assert/strict";

process.env.NODE_ENV = "test";

import { defaultConfig } from "acp-kernel";
import { CONVERTERS } from "../src/server/lane-converters.ts";
import { pickAdapter } from "../src/loop/index.ts";
import { joinResponsesSystemSections, RESPONSES_SYSTEM_SECTION_SEPARATOR } from "../src/responses-system-sections.ts";
import type { ProxyOptions } from "../src/config.ts";
import type { Session } from "../src/session.ts";
import type { ToWireArgs } from "../src/server/lane-runtime.ts";

const CLIENT = "You are a coding agent.";
const BILI = "BILI-COMPRESS-SECTION";
const GENB = "GENERATION-BOUNDARY-NOTE";

function fakeSession(id: string): Session {
    return { id, meta: {}, state: {}, stats: { requests: 0 }, metadata: {} } as unknown as Session;
}

function wireArgs(over: Partial<ToWireArgs>): ToWireArgs {
    return {
        core: [],
        nudgeText: undefined,
        model: undefined,
        clientSystem: "",
        systemParts: [],
        tools: [],
        parsed: {},
        session: fakeSession("9321"),
        stream: false,
        opts: {} as ProxyOptions,
        config: defaultConfig(100_000),
        upstreamOrigin: "http://127.0.0.1",
        log: () => {},
        ...over,
    } as ToWireArgs;
}

/** The responses developer head = the leading message element injectResponsesDeveloperMessage spliced in. */
function developerHead(input: unknown): { role: string; content: string } | undefined {
    const items = input as Array<{ type?: string; role?: string; content?: unknown }>;
    for (const it of items) {
        if (it && it.type === "message" && (it.role === "developer" || it.role === "system")) {
            return { role: it.role as string, content: it.content as string };
        }
    }
    return undefined;
}

test("#9321 defect 2: responses toCore SEP-joins client system sections (instructions + leading developer), not a plain newline join", () => {
    const body = {
        model: "m",
        instructions: "INSTR-HEAD",
        input: [
            { type: "message", role: "developer", content: "LEAD-DEV" },
            { type: "message", role: "user", content: "q" },
        ],
    };
    const core = CONVERTERS.responses.toCore(body, { egressPlaneOn: false });
    // systemParts = [INSTR-HEAD, LEAD-DEV]; the head must carry the shared separator.
    assert.equal(
        core.systemText,
        "INSTR-HEAD" + RESPONSES_SYSTEM_SECTION_SEPARATOR + "LEAD-DEV",
        "client sections joined with the responses section separator",
    );
    assert.notEqual(
        core.systemText,
        "INSTR-HEAD\n\nLEAD-DEV",
        "must NOT be the pre-#9321 plain newline join",
    );
    assert.equal(core.systemText, joinResponsesSystemSections(["INSTR-HEAD", "LEAD-DEV"]));
});

test("#9321 defect 1: fold-round buildRequest re-injects the client system when no flow row is booked (egress off)", () => {
    const body = { model: "m", instructions: "INSTR", input: [{ type: "message", role: "user", content: "q" }] };
    // pickAdapter("responses", requestBody, textProtocol, responsesProjection, anthropicSystem, clientSystemText, ..., flowSystem)
    const adapter = pickAdapter("responses", body, undefined, undefined, undefined, CLIENT, undefined, undefined, undefined, undefined, undefined, undefined, undefined);
    const round2 = adapter.buildRequest([], BILI, body);
    const head = developerHead(round2.input);
    assert.ok(head, "a developer head is present");
    assert.ok(head!.content.includes(CLIENT), "the client system is re-injected into the fold head (was dropped pre-#9321)");
    assert.ok(head!.content.includes(BILI), "the bili compress section is present");
    assert.ok(head!.content.includes(RESPONSES_SYSTEM_SECTION_SEPARATOR), "client system and bili section are SEP-joined");
});

test("#9321: steady toWire developer head === fold-round buildRequest developer head (byte-identical — the cache-collapse assertion)", () => {
    const body = { model: "m", instructions: "INSTR", input: [{ type: "message", role: "user", content: "q" }] };
    // Steady: lane-run assembles sysParts = [clientSystem, bili, genBoundary, ...]; toWire SEP-joins them.
    const steady = CONVERTERS.responses.toWire(wireArgs({ parsed: body, systemParts: [CLIENT, BILI, GENB] }));
    // Fold: relay builds systemPrompt = SEP-joined bili sections; clientSystemText = clientSystem; flowSystem undefined.
    const systemPrompt = joinResponsesSystemSections([BILI, GENB]);
    const adapter = pickAdapter("responses", body, undefined, undefined, undefined, CLIENT, undefined, undefined, undefined, undefined, undefined, undefined, undefined);
    const fold = adapter.buildRequest([], systemPrompt, body);
    const steadyHead = developerHead(steady.input);
    const foldHead = developerHead(fold.input);
    assert.ok(steadyHead && foldHead, "both emissions carry a developer head");
    assert.deepEqual(
        foldHead,
        steadyHead,
        "fold head === steady head — the upstream prefix cache survives the fold (#9321)",
    );
    // Sanity: the head really is the SEP-join of all three sections.
    assert.equal(steadyHead!.content, joinResponsesSystemSections([CLIENT, BILI, GENB]));
});
