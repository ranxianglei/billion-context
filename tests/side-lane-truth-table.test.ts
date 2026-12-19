import assert from "node:assert/strict";
import test from "node:test";
import { demoteGate, DSH_TITLE_SYSTEM_PREFIX, isDshTitleRequest, isOpencodeTitleRequest, isSideRequest, OPENCODE_TITLE_SYSTEM_PREFIX, resolveSideLane, SIDE_REQUEST_AGENTS, SIDE_REQUEST_MAX_TOKENS } from "../src/server/side-request.ts";
import { PLUGIN_PURPOSE_CONVERSATION, pluginAgentHeader, pluginPurposeHeader, pluginRequestAgentHeader } from "../src/plugin.ts";

// #2170 measure 1: exhaustive truth-table pin for the two extracted lane
// decision functions. These tables ARE the regression net: any future edit to
// a conjunct, a veto, or a reason string changes a cell here and forces the
// author to also touch tests/ — which is exactly what the lane-guard CI job
// (#2170 measure 5) demands. The reference formulas below are the pre-#2170
// inline expressions from src/server.ts, copied verbatim.

const AGENT_STATES: (string | undefined)[] = [undefined, "main", "title"];

test("demoteGate: exhaustive over every signal combination vs the reference conjunction", () => {
    for (const countTokens of [false, true]) {
        for (const responsesCompact of [false, true]) {
            for (const protocol of [null, "anthropic", "responses"] as const) {
                for (const pluginMode of [false, true]) {
                    for (const requestAgent of AGENT_STATES) {
                        for (const wsLaneEnvelope of [false, true]) {
                            for (const publicForkPrefix of [false, true]) {
                                const got = demoteGate({ countTokens, responsesCompact, protocol, pluginMode, requestAgent, wsLaneEnvelope, publicForkPrefix });
                                // reference: the original inline expression (pre-#2170 server.ts)
                                const want = !countTokens && !responsesCompact && protocol !== null && pluginMode
                                    && requestAgent !== "main" && !wsLaneEnvelope && !publicForkPrefix;
                                assert.equal(got, want, JSON.stringify({ countTokens, responsesCompact, protocol, pluginMode, requestAgent, wsLaneEnvelope, publicForkPrefix }));
                            }
                        }
                    }
                }
            }
        }
    }
});

test("demoteGate: the #2164 fork veto is structural — publicForkPrefix=true always vetoes, for every other signal combination", () => {
    let combos = 0;
    for (const countTokens of [false, true]) {
        for (const responsesCompact of [false, true]) {
            for (const protocol of [null, "anthropic"] as const) {
                for (const pluginMode of [false, true]) {
                    for (const requestAgent of AGENT_STATES) {
                        for (const wsLaneEnvelope of [false, true]) {
                            combos++;
                            assert.equal(demoteGate({ countTokens, responsesCompact, protocol, pluginMode, requestAgent, wsLaneEnvelope, publicForkPrefix: true }), false, "a verified public-fork prefix must veto heuristic demotion in every configuration");
                        }
                    }
                }
            }
        }
    }
    assert.ok(combos >= 24, `exercised ${combos} combinations`);
});

test("resolveSideLane: exhaustive over every signal combination vs the reference expression", () => {
    for (const countTokens of [false, true]) {
        for (const responsesCompact of [false, true]) {
            // #2203: "responses" added — the dsh persona split now consumes this
            // gate's verdict on the Responses wire (sideRequestLike conjunct in
            // src/server.ts), so every cell there must be table-covered.
            for (const protocol of [null, "anthropic", "responses"] as const) {
                for (const stripApplied of [false, true]) {
                    for (const sideIntent of [false, true]) {
                        for (const requestAgent of AGENT_STATES) {
                            const d = resolveSideLane({ countTokens, responsesCompact, protocol, stripApplied, sideIntent, requestAgent });
                            // reference: the original inline lane condition (pre-#2170 server.ts)
                            const side = !countTokens && !responsesCompact && protocol !== null && (stripApplied || sideIntent);
                            assert.equal(d.lane, side ? "side" : "main", JSON.stringify({ countTokens, responsesCompact, protocol, stripApplied, sideIntent, requestAgent }));
                            assert.equal(d.demoted, side && stripApplied, `demoted ⊆ side, and equals the strip: ${JSON.stringify(d)}`);
                            if (d.lane === "main") {
                                const expected = countTokens || responsesCompact || protocol === null ? "not a model turn" : "main turn";
                                assert.equal(d.reason, expected, `main-lane reason: ${JSON.stringify(d)}`);
                            }
                        }
                    }
                }
            }
        }
    }
});

test("resolveSideLane: reason strings for the three side shapes", () => {
    assert.equal(resolveSideLane({ countTokens: false, responsesCompact: false, protocol: "anthropic", stripApplied: true, sideIntent: false, requestAgent: undefined }).reason, "leaked bili tools stripped (#1897)");
    assert.equal(resolveSideLane({ countTokens: false, responsesCompact: false, protocol: "anthropic", stripApplied: false, sideIntent: true, requestAgent: "title" }).reason, "agent=title");
    assert.equal(resolveSideLane({ countTokens: false, responsesCompact: false, protocol: "anthropic", stripApplied: false, sideIntent: true, requestAgent: undefined }).reason, `max_tokens<=${SIDE_REQUEST_MAX_TOKENS}`);
});

test("resolveSideLane: no fork input exists — intent-certain side requests ride the lane under a fork receipt (#2164 fix pin)", () => {
    // The #2157→#2164 regression was exactly this cell: a fork-child
    // title-gen. resolveSideLane has no fork field to consult, so the cell
    // cannot regress without removing the function's inputs (a visible,
    // reviewable change). Pin the decision:
    const d = resolveSideLane({ countTokens: false, responsesCompact: false, protocol: "anthropic", stripApplied: false, sideIntent: true, requestAgent: "title" });
    assert.equal(d.lane, "side");
    assert.equal(d.demoted, false);
    // and the fork-vetoed demote shape stays OFF the strip path while still
    // riding via intent (the two gates are complementary, not redundant):
    assert.equal(demoteGate({ countTokens: false, responsesCompact: false, protocol: "anthropic", pluginMode: true, requestAgent: "title", wsLaneEnvelope: false, publicForkPrefix: true }), false);
});

test("SIDE_REQUEST_MAX_TOKENS stays 200 (budget-heuristic width is load-bearing)", () => {
    assert.equal(SIDE_REQUEST_MAX_TOKENS, 200);
});

test("isSideRequest sanity anchors for the table above (agent wins, main never demotes, tools veto, budget path)", () => {
    assert.equal(isSideRequest({}, "title"), true);
    assert.equal(isSideRequest({ max_tokens: 64 }, "main"), false);
    assert.equal(isSideRequest({ max_tokens: 64, tools: [{ name: "x" }] }, undefined), false);
    assert.equal(isSideRequest({ max_tokens: 64 }, undefined), true);
    assert.equal(isSideRequest({ max_tokens: 1024 }, undefined), false);
    assert.equal(isSideRequest({ tools: [{ name: "bili_compact" }] }, undefined), false);
});

test("isSideRequest: additional_tools declarations veto the low-budget heuristic (#8664)", () => {
    // DSH/Codex main turn: tools ride in an input[] additional_tools item,
    // no top-level tools, host-clamped max_output_tokens=16. The #546 veto
    // must see the declaration or the turn demotes to the side lane and 413s.
    const main = {
        max_output_tokens: 16,
        input: [
            { type: "additional_tools", role: "developer", tools: [{ type: "function", name: "bash" }] },
            { role: "user", content: "continue" },
        ],
    };
    assert.equal(isSideRequest(main, undefined), false);
    // Empty/missing declaration arrays declare nothing: heuristic still fires.
    assert.equal(isSideRequest({ max_output_tokens: 16, input: [{ type: "additional_tools", role: "developer", tools: [] }] }, undefined), true);
    assert.equal(isSideRequest({ max_output_tokens: 16, input: [{ type: "additional_tools", role: "developer" }] }, undefined), true);
    // Declared auxiliary intent still outranks the tool surface.
    assert.equal(isSideRequest(main, undefined, "session-title"), true);
    assert.equal(isSideRequest(main, "title"), true);
});

test("isSideRequest: dsh auto-review shape over the Responses wire stays off the side lane (#2203)", () => {
    // Production shape from #2203: fixed REVIEW_POLICY instructions + one
    // flattened user blob, NO tools, budget either explicit-large (the client
    // clamps to the model default ~384K) or absent entirely. Both must stay
    // OFF the side lane — the Responses-wire persona split keys these requests
    // by fingerprint instead, which requires sideRequestLike=false in
    // src/server.ts. A regression here would silently re-route reviews to the
    // passthrough — the exact opposite of the fix's intent.
    assert.equal(isSideRequest({ max_output_tokens: 384_000 }, undefined), false);
    assert.equal(isSideRequest({}, undefined), false);
});

// #3149: the dsh title sidecar is a LANE input, and every wire carries its
// system text differently (anthropic: TOP-LEVEL system, messages[] holds only
// the user blob — the carrier #2503 never read). The table pins every carrier
// the predicate must read plus the closures; the lane-guard job (#2170) ties it
// to the gate edit.
const TITLE_TEXT = `${DSH_TITLE_SYSTEM_PREFIX} from the supplied human messages.`;
const TITLE_CARRIER_ROWS: [string, Record<string, unknown>, boolean][] = [
    ["openai: messages system string", { messages: [{ role: "system", content: TITLE_TEXT }, { role: "user", content: "hi" }] }, true],
    ["openai: messages system parts array", { messages: [{ role: "system", content: [{ type: "text", text: TITLE_TEXT }] }] }, true],
    ["openai: developer-role carrier", { messages: [{ role: "developer", content: TITLE_TEXT }] }, true],
    ["anthropic: top-level system string", { system: TITLE_TEXT, messages: [{ role: "user", content: "[]" }] }, true],
    ["anthropic: top-level system text-block array", { system: [{ type: "text", text: TITLE_TEXT }], messages: [{ role: "user", content: "[]" }] }, true],
    ["responses: top-level instructions", { instructions: TITLE_TEXT, input: [{ role: "user", content: "hi" }] }, true],
    ["responses: input system entry", { input: [{ role: "system", content: TITLE_TEXT }] }, true],
    ["google: systemInstruction parts", { systemInstruction: { parts: [{ text: TITLE_TEXT }] }, contents: [{ role: "user", parts: [{ text: "hi" }] }] }, true],
    ["anthropic: no title text", { system: "MAIN SYSTEM", messages: [{ role: "user", content: "[]" }] }, false],
    ["anthropic: a tool-carrying main turn is vetoed", { tools: [{ name: "bash" }], system: TITLE_TEXT, messages: [{ role: "user", content: "[]" }] }, false],
    ["no system carrier at all", { messages: [{ role: "user", content: "hi" }] }, false],
];

test("isDshTitleRequest: every wire's system carrier is read (the #3149 anthropic blind spot)", () => {
    for (const [name, body, want] of TITLE_CARRIER_ROWS) {
        assert.equal(isDshTitleRequest(body), want, name);
    }
});

// #3153 review: this PR retires tests/dsh-title-side-lane.test.ts (#2503). Its
// remaining pins — the budget-heuristic boundary around the title body and the
// non-object guard — move here so the ledger does not shrink with the file.
function dshTitleBody(maxCompletionTokens: number): Record<string, unknown> {
    return {
        model: "fake-a",
        max_completion_tokens: maxCompletionTokens,
        messages: [
            { role: "system", content: TITLE_TEXT },
            { role: "user", content: "[{\"role\":\"user\",\"content\":\"hello\"}]" },
        ],
    };
}

test("isSideRequest: the <=200 budget heuristic still catches rc.2 titles and misses alpha.2 (the gap the text predicate exists for)", () => {
    assert.equal(isSideRequest(dshTitleBody(64)), true, "rc.2 64 budget rides the original heuristic");
    assert.equal(isSideRequest(dshTitleBody(4096)), false, "alpha.2 4096 budget defeats the heuristic");
});

test("isDshTitleRequest: non-object bodies stay closed", () => {
    assert.equal(isDshTitleRequest(null), false);
    assert.equal(isDshTitleRequest("nope"), false);
});

// #8770: opencode 2.x moved the title identity OUT of the fixed 1.x user frame
// (OPENCODE_TITLE_FRAME_PREFIXES) and INTO the SYSTEM carrier (PROMPT_TITLE).
// The pure-proxy lane carries no x-bili-plugin-agent header, so the carrier IS
// the evidence — this table pins every carrier systemCarrierTexts reads plus the
// vetoes, mirroring isDshTitleRequest above (#3149 lesson). The caller's opencode
// User-Agent gate is the second half; this pins the shape half.
const OC_TITLE_TEXT = `${OPENCODE_TITLE_SYSTEM_PREFIX} You output ONLY a thread title. Nothing else.`;
const OC_TITLE_CARRIER_ROWS: [string, string, Record<string, unknown>, boolean][] = [
    ["responses: top-level instructions", "responses", { instructions: OC_TITLE_TEXT, input: [{ role: "user", content: "hi" }] }, true],
    ["responses: input system entry", "responses", { input: [{ role: "system", content: OC_TITLE_TEXT }] }, true],
    ["openai: top-level system string", "openai", { system: OC_TITLE_TEXT, messages: [{ role: "user", content: "hi" }] }, true],
    ["openai: messages system string", "openai", { messages: [{ role: "system", content: OC_TITLE_TEXT }, { role: "user", content: "hi" }] }, true],
    ["openai: messages system parts array", "openai", { messages: [{ role: "system", content: [{ type: "text", text: OC_TITLE_TEXT }] }] }, true],
    ["openai: developer-role carrier", "openai", { messages: [{ role: "developer", content: OC_TITLE_TEXT }] }, true],
    ["anthropic: top-level system string", "anthropic", { system: OC_TITLE_TEXT, messages: [{ role: "user", content: "hi" }] }, true],
    ["anthropic: top-level system text-block array", "anthropic", { system: [{ type: "text", text: OC_TITLE_TEXT }], messages: [{ role: "user", content: "hi" }] }, true],
    ["google: systemInstruction parts", "google", { systemInstruction: { parts: [{ text: OC_TITLE_TEXT }] }, contents: [{ role: "user", parts: [{ text: "hi" }] }] }, true],
    ["carrier head-scope: a sentence quoted deeper is NOT the title agent (#6104)", "openai", { system: `plan notes\n\n${OC_TITLE_TEXT} quoted mid-prompt`, messages: [{ role: "user", content: "hi" }] }, false],
    ["tools veto beats the carrier (a main turn always carries tools)", "openai", { tools: [{ name: "bash" }], system: OC_TITLE_TEXT, messages: [{ role: "user", content: "hi" }] }, false],
    ["a main prompt is not the title carrier", "openai", { system: "You are an AI agent running in OpenCode.", messages: [{ role: "user", content: "hi" }] }, false],
    ["no system carrier at all", "openai", { messages: [{ role: "user", content: "hi" }] }, false],
];

test("isOpencodeTitleRequest: every wire's system carrier is read (opencode 2.x moved the title identity into the system carrier)", () => {
    for (const [name, protocol, body, want] of OC_TITLE_CARRIER_ROWS) {
        assert.equal(isOpencodeTitleRequest(protocol, body), want, name);
    }
});


// #6880: the DECLARED purpose is a third isSideRequest input. It only reaches
// the gate pre-gated (plugin.ts surfaces it behind the x-bili-plugin marker
// only — an unannounced client's header never arrives here), so a non-empty
// value IS the plugin's statement that this call is auxiliary: it outranks
// every body heuristic, while the "main" agent veto still wins over it (an
// explicitly main-classified turn is a main turn, declaration or not). An
// absent/empty purpose leaves the pre-#6880 table untouched.
const PURPOSE_STATES: (string | undefined)[] = [undefined, "", "session-title", "compaction", "auto-review", "timeline-report", "brand-new-purpose"];
// the strongest body-side MAIN evidence: tools veto + a budget far past 200
const MAIN_SHAPE_BODY: Record<string, unknown> = { max_output_tokens: 384_000, tools: [{ name: "bash" }] };

test("isSideRequest: declared purpose is exhaustive over agent × purpose × main-shape body (#6880)", () => {
    let combos = 0;
    for (const requestAgent of AGENT_STATES) {
        for (const purpose of PURPOSE_STATES) {
            combos++;
            const got = isSideRequest(MAIN_SHAPE_BODY, requestAgent, purpose);
            const want = requestAgent === "main"
                ? false // the main veto outranks purpose (declaration is auxiliary intent, not a main-override)
                : requestAgent !== undefined && SIDE_REQUEST_AGENTS.has(requestAgent)
                    ? true // known side agent wins as before
                    : purpose !== undefined && purpose.length > 0
                        ? true // non-empty declared purpose → side by declaration
                        : false; // body heuristics decide exactly as pre-#6880
            assert.equal(got, want, JSON.stringify({ requestAgent, purpose }));
        }
    }
    assert.ok(combos >= 21, `exercised ${combos} combinations`);
});

test("isSideRequest: declared purpose flips the two pre-#6880 blind shapes (4096 title budget, #2203 review blob)", () => {
    // the exact shapes the per-feature template recognizers exist for —
    // declaration makes them ride the lane without ANY content matching
    assert.equal(isSideRequest(dshTitleBody(4096), undefined, "session-title"), true);
    assert.equal(isSideRequest({ max_output_tokens: 384_000 }, undefined, "auto-review"), true);
    // and an empty string is inert — the table is byte-identical to pre-#6880
    assert.equal(isSideRequest(dshTitleBody(4096), undefined, ""), false);
    assert.equal(isSideRequest({ max_output_tokens: 384_000 }, undefined, ""), false);
});

// #6880 v2 wire: the post-#6883 dsh plugin stamps the purpose header on EVERY
// dispatch — real purposes for aux calls, the "conversation" sentinel for
// main turns (dsh leaves GenerateOptions.purpose unset for ordinary
// conversation, so no real dsh purpose can equal it). handle.ts normalizes
// the sentinel back to "absent" before the side classification, so the
// table above stays byte-identical for main traffic while PRESENCE of any
// value is the declaration that flips the persona-order lanes to the raw
// session id. These pins lock that split: the sentinel behaves EXACTLY like
// the absent header here, and only a non-sentinel value declares a side.
test("isSideRequest: the conversation sentinel normalizes to absent; only real purposes declare side", () => {
    assert.equal(PLUGIN_PURPOSE_CONVERSATION, "conversation");
    const shapes = [dshTitleBody(4096), { max_output_tokens: 384_000 }, { model: "fake-a", messages: [{ role: "user", content: "x" }] }];
    for (const body of shapes) {
        // reference: normalization exactly as handle.ts applies it
        const sentinelSeen = pluginPurposeHeader({ "x-bili-plugin": "dsh", "x-bili-plugin-purpose": PLUGIN_PURPOSE_CONVERSATION });
        const normalized = sentinelSeen === PLUGIN_PURPOSE_CONVERSATION ? undefined : sentinelSeen;
        assert.equal(normalized, undefined, "the sentinel normalizes to the absent header");
        assert.equal(isSideRequest(body, undefined, normalized), isSideRequest(body, undefined, undefined), "sentinel-normalized == absent");
        // and a real purpose on the same body still declares side
        assert.equal(isSideRequest(body, undefined, "session-title"), true);
    }
});

// #6884: pi's leg of the #6880 declaration. The "conversation" sentinel from
// a PI-marked request is a FACT ("this is the session's main conversation
// turn" — pi has no auxiliary-call concept, so an undeclared aux call cannot
// exist), not an inference: handle.ts derives declaredPiMainTurn and rides
// the #1699 explicit-"main" rung, so the agent becomes "main" and outranks
// every body heuristic. The dsh leg of the SAME sentinel stays ≡ absent
// (the #6880 pin above) — the asymmetry is the point.
test("isSideRequest: the pi conversation sentinel declares main — side-shaped bodies stay main (#6884)", () => {
    // reference: the derivation exactly as handle.ts applies it (both call
    // sites share declaredPiMainTurn ? "main" : <agent>)
    const classify = (headers: Record<string, string | string[] | undefined>, body: Record<string, unknown>) => {
        const raw = pluginPurposeHeader(headers);
        const declared = raw === PLUGIN_PURPOSE_CONVERSATION ? undefined : raw;
        const declaredPiMainTurn = raw === PLUGIN_PURPOSE_CONVERSATION && pluginAgentHeader(headers) === "pi";
        return isSideRequest(body, declaredPiMainTurn ? "main" : pluginRequestAgentHeader(headers), declared);
    };
    // the #388 killer shape: toolless body under the 200-token budget —
    // pre-#6884 this demoted a declared pi main turn to the passthrough
    const sideShaped = { max_tokens: 64, messages: [{ role: "user", content: "one-shot" }] };
    // the fix: a declared pi main turn is NOT demoted by the shape
    assert.equal(classify({ "x-bili-plugin": "pi", "x-bili-plugin-purpose": PLUGIN_PURPOSE_CONVERSATION }, sideShaped), false, "pi + sentinel outranks the budget heuristic");
    // the asymmetry: the SAME sentinel from dsh stays ≡ absent — the heuristic still demotes
    assert.equal(classify({ "x-bili-plugin": "dsh", "x-bili-plugin-purpose": PLUGIN_PURPOSE_CONVERSATION }, sideShaped), true, "dsh + sentinel is an inference, not a fact");
    // a real pi purpose still declares side (declaration outranks the main turn)
    assert.equal(classify({ "x-bili-plugin": "pi", "x-bili-plugin-purpose": "session-title" }, sideShaped), true);
    // an UNstamped pi dispatch keeps the pre-#6884 behavior: the heuristic classifies
    assert.equal(classify({ "x-bili-plugin": "pi" }, sideShaped), true);
    // and the main rung is what does the work: an explicit "main" persona
    // header was never demoted (the #1699 rung the sentinel now rides)
    assert.equal(classify({ "x-bili-plugin": "pi", "x-bili-plugin-agent": "main" }, sideShaped), false);
});
