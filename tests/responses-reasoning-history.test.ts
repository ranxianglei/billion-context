import assert from "node:assert/strict";
import test from "node:test";
import { createInitialState, prune } from "acp-kernel";
import type { BiliMessage, ResponseInputItem } from "acp-kernel/wire";
import { buildVisibilityMarker } from "../src/loop/core.ts";
import { createResponsesAdapter } from "../src/loop/adapter-responses.ts";
import { stripRawStage } from "../src/marker/engine.ts";
import { dropCompressReasoningIds } from "../src/reasoning-drop.ts";
import {
    coreToResponsesWithToolImages, patchResponsesInputWithToolImages, responsesToCoreWithToolImages,
} from "../src/responses-tool-output.ts";
import { bindResponsesWireItems, repairResponsesAssistantOrdering } from "../src/server/responses-ordering.ts";
import { CONVERTERS } from "../src/server/lane-converters.ts";
import { recordEgressLaneTurn, serveFromLedger } from "../src/server/core-pipeline.ts";
import { egressSwapConsume, resolveEgressAuthority, stampEgressRids } from "../src/server/egress-lane-io.ts";
import { buildEgressViewRows } from "../src/storage/egress-view.ts";
import type { ToWireArgs } from "../src/server/lane-runtime.ts";
import { hoistTrappedToolItems } from "../src/tool-pair-order.ts";

const reason = (id: string, length = 0) => ({
    type: "reasoning", id, encrypted_content: "opaque-" + id,
    summary: length ? [{ type: "summary_text", text: "q".repeat(length) }] : [],
});
const call = (id: string, name = "exec") => ({ type: "function_call", id: "fc_" + id, call_id: id, name, arguments: "{}" });
const output = (id: string) => ({ type: "function_call_output", call_id: id, output: "done" });
const custom = { type: "custom_tool_call", id: "ctc_b", call_id: "b", name: "edit", input: "edit" };
const customOutput = { type: "custom_tool_call_output", call_id: "b", output: "done" };
const user = { type: "message", role: "user", content: "next" };
const progress = { type: "message", role: "assistant", content: "progress" };
const receipts = {
    compress: "[Compressed m00001–m00003 → 1 block(s), ~100 tokens saved.]",
    decompress: "[Block b1 content — 3 item(s)]",
    search_context: 'Found 1 block(s) for "test":',
    acp_retire: "[acp_retire: b1 retired]",
    acp_restore: "[acp_restore: b1 restored]",
    acp_rewrite: "[acp_rewrite: b1 summary replaced (120 → 60 chars)]",
    absorb: "[absorbed m00001 (~10 tokens → summary ~4)]",
    acp_status: "ACTIVE SURFACE 61% of window",
};
const confirmation = buildVisibilityMarker("compress", receipts.compress);

function fold(ids: string[], coveredSeq?: number) {
    const state = createInitialState();
    if (ids.length) {
        state.blocks.push({
            blockId: "b1", runId: "r1", tier: 1, summary: "folded", directMessageIds: ids, effectiveMessageIds: ids,
            directBlockIds: [], compressedTokens: 20, createdAt: 1, survivedCount: 0, generation: "young", active: true,
            coveredRanges: coveredSeq === undefined ? undefined : [{ start: coveredSeq, end: coveredSeq }],
        });
    }
    return state;
}

function replay(input: ResponseInputItem[], covered: number[] = [], bySeq = false) {
    const body = { input: structuredClone(input) };
    stripRawStage(body, "responses");
    const projection = responsesToCoreWithToolImages(body);
    const { msgs } = projection;
    if (bySeq) msgs[1]!.ledgerSeq = 17;
    const state = fold(covered.map(i => msgs[i]!.id), msgs[1]!.ledgerSeq);
    const folded = prune(msgs, state);
    const ordered = repairResponsesAssistantOrdering(folded, msgs, state);
    const patched = patchResponsesInputWithToolImages(projection, ordered.messages);
    assert.ok(Array.isArray(patched));
    return { msgs, ordered, wire: hoistTrappedToolItems(patched) };
}

const reasons = (items: ResponseInputItem[]) => items.filter(item => item.type === "reasoning");
const pairs = (items: ResponseInputItem[]) => items.filter(item => item.call_id).map(item => [item.type, item.call_id]);

for (const clip of [[2], [2, 5], [2, 3], [5], [4]]) {
    test("a clipped parallel sibling keeps the original reasoning and progress (covered " + clip + ")", () => {
        const input = [user, reason("rs_shared"), call("a"), progress, custom, output("a"), customOutput, user];
        const { wire, ordered } = replay(input, clip);
        assert.deepEqual(reasons(wire), [reason("rs_shared")]);
        assert.deepEqual(pairs(wire), pairs(clip.includes(4) ? [call("a"), output("a")] : [custom, customOutput]));
        assert.equal(wire.some(item => item.content === "progress"), !clip.includes(3));
        assert.equal(ordered.slots.length, 0);
    });
}

test("a shared reason precedes hoisted progress and both tools with reversed outputs", () => {
    const input = [user, reason("rs_live"), call("a"), progress, custom, customOutput, output("a")];
    const { wire, ordered } = replay(input);
    assert.equal(ordered.slots.length, 0);
    assert.deepEqual(wire, [user, reason("rs_live"), progress, call("a"), custom, customOutput, output("a")]);
    assert.equal(replay([user, reason("rs_pending"), call("a"), progress]).ordered.slots.length, 1);
    assert.equal(replay([user, call("a"), progress, output("a")]).ordered.slots.length, 1);
});

test("the survivor can be an identical function call with its own call_id", () => {
    const { wire } = replay([user, reason("rs_shared"), call("a"), call("b"), output("b"), output("a")], [2]);
    assert.deepEqual(reasons(wire), [reason("rs_shared")]);
    assert.deepEqual(pairs(wire), pairs([call("b"), output("b")]));
});

test("covered reasoning, commentary alone and later groups never inherit a removed call's reason", () => {
    const shared = [user, reason("rs_prior"), call("a"), custom, output("a"), customOutput];
    assert.deepEqual(reasons(replay(shared, [1, 2]).wire), []);
    assert.deepEqual(reasons(replay(shared, [2], true).wire), []);
    assert.deepEqual(reasons(replay([user, reason("rs_prior"), call("a"), progress, output("a")], [2]).wire), []);
    for (const boundary of [user, output("a"), reason("rs_next")]) {
        const input = [user, reason("rs_prior"), call("a"), boundary, custom, customOutput];
        assert.deepEqual(reasons(replay(input, [2, 3]).wire), []);
    }
    assert.deepEqual(reasons(replay([user, reason("rs_prior"), call("a"), reason("rs_next"), custom, customOutput], [2]).wire), [reason("rs_next")]);
});

test("closed compress reasoning belongs to a parallel public tool too, unless tail drop was requested", () => {
    for (const length of [2048, 2049]) {
        const start = [user, reason("rs_large", length), call("a", "compress")];
        const { msgs } = replay([...start, progress, custom, output("a"), customOutput, user]);
        assert.equal(dropCompressReasoningIds(msgs).size, 0);
        assert.equal(dropCompressReasoningIds(msgs, { tail: true }).size, Number(length > 2048));
        const only = replay([...start, output("a"), custom, customOutput, user]).msgs;
        assert.equal(dropCompressReasoningIds(only).size, Number(length > 2048));
        assert.equal(dropCompressReasoningIds(only, { drop: false }).size, 0);
    }
});

test("old proxy-only receipts stay addressable locally but never claim a later public tool", () => {
    for (const [tool, result] of Object.entries(receipts)) {
        const marker = buildVisibilityMarker(tool, result);
        const receipt = { type: "message", role: "assistant", content: [{ type: "output_text", text: marker }] };
        const input = [user, reason("rs_private"), receipt, reason("rs_public"), custom, customOutput];
        const { wire, msgs, ordered } = replay(input);
        assert.equal(msgs.length, input.length);
        assert.equal(ordered.slots.length, 0);
        assert.deepEqual(wire, [user, reason("rs_public"), custom, customOutput]);
        assert.deepEqual(reasons(coreToResponsesWithToolImages(msgs)), [reason("rs_public")]);
        assert.deepEqual(reasons(replay([user, reason("rs_private"), receipt, custom, customOutput]).wire), []);
    }
});

test("status receipts do not turn a genuine standalone reasoning item into an orphan", () => {
    const receipt = { type: "message", role: "assistant", content: buildVisibilityMarker("acp_status", "state\nready") };
    const image = { type: "message", role: "user", content: [{ type: "input_image", image_url: "data:image/png;base64,AA==" }] };
    const visible = reason("rs_visible", 3);
    assert.deepEqual(replay([visible, receipt, image]).wire, [visible, image]);
    assert.deepEqual(replay([reason("rs_private"), receipt, image]).wire, [image]);
});

test("a quoted marker or an unknown receipt is data, including emoji variation selectors", () => {
    const quoted = "Examine this line:\n♻️ [ACP] custom wording\nend.";
    for (const wire of ["anthropic", "openai", "responses", "google"] as const) {
        const body = { input: [{ ...user, content: quoted }], messages: [{ role: "user", content: quoted }], contents: [{ role: "user", parts: [{ text: quoted }] }] };
        const before = structuredClone(body);
        stripRawStage(body, wire);
        assert.deepEqual(body, before);
    }
    for (const content of [quoted, "📦 [ACP] custom wording", "📦 [ACP] Compressed m1 draft → b2", "♻️ [ACP] acp_restore: example", "❌ [ACP] sample"]) {
        const input = [user, reason("rs_real"), { ...progress, content }, custom, customOutput];
        assert.deepEqual(replay(input).wire, input);
    }
    const annotated = { type: "output_text", text: confirmation, annotations: [{ type: "file_citation", file_id: "f1" }] };
    const input = [user, reason("rs_real"), { ...progress, content: [annotated] }, custom, customOutput];
    assert.deepEqual(replay(input).wire, input);
    const current = buildVisibilityMarker("compress", receipts.compress + " folded at 2026-12-31 23:59:59");
    assert.deepEqual(replay([user, reason("rs_private"), { ...progress, content: current }, custom, customOutput]).wire, [user, custom, customOutput]);
});

test("full Responses adapter respects stamped ids and exact egress coverage even with id-only projection sync", () => {
    const parsed = { input: [user, reason("rs_stamped"), call("a"), custom, customOutput, output("a")] };
    const adapter = CONVERTERS.responses;
    const { msgs, laneState } = adapter.toCore(parsed, { egressPlaneOn: true });
    const stamped = msgs.map((m, i) => ({ ...m, id: "r" + (i + 1), ledgerSeq: i + 1 }));
    for (const [i, m] of msgs.entries()) m.id = stamped[i]!.id;
    for (const seq of [2, 3]) {
        const state = fold(["r3"], seq);
        const body = adapter.toWire({
            core: prune(stamped, state), parsed, laneState, flowSystem: "", session: { id: "test", metadata: {}, state },
            opts: {}, config: {}, upstreamOrigin: "http://127.0.0.1:1", strictEchoArmed: false, log: () => {},
        } as unknown as ToWireArgs);
        const items = body.input as ResponseInputItem[];
        assert.deepEqual(reasons(items), seq === 2 ? [] : [reason("rs_stamped")]);
        assert.deepEqual(pairs(items), pairs([custom, customOutput]));
    }
});

test("idless CONTINUE and decide suppress recognized receipts after slicing the original delta", () => {
    const easy = { role: "assistant", content: confirmation };
    const parsed = { input: [user, reason("rs_private"), easy, reason("rs_public"), custom, customOutput] };
    stripRawStage(parsed, "responses");
    const adapter = CONVERTERS.responses;
    const { msgs: core, laneState } = adapter.toCore(parsed, { egressPlaneOn: true });
    const body = adapter.toWire({
        core, parsed, laneState, flowSystem: "", session: { id: "test", metadata: {} },
        relay: { tailDelta: { mode: "continue", previousResponseId: "resp_a", tailFrom: 1 } },
        opts: {}, config: {}, upstreamOrigin: "http://127.0.0.1:1", strictEchoArmed: false, log: () => {},
    } as unknown as ToWireArgs);
    assert.equal(body.previous_response_id, "resp_a");
    assert.deepEqual(body.input, [reason("rs_public"), custom, customOutput]);
    assert.ok(adapter.buildDecideSideBody);
    const decide = adapter.buildDecideSideBody({
        core, parsed, tools: [], systemText: "", promptText: "decide", maxTokens: 1, model: "test", sessionId: "test",
        strictEchoArmed: false, log: () => {},
    });
    assert.deepEqual(reasons(decide.input as ResponseInputItem[]), [reason("rs_public")]);
});

test("real summaries and assistant content next to a receipt survive, tool arguments are data", () => {
    const marker = confirmation;
    const receipt = { type: "message", role: "assistant", content: marker };
    const tool = { ...call("a"), arguments: JSON.stringify({ text: marker }) };
    const { wire } = replay([user, reason("rs_visible", 10), receipt, tool, output("a")]);
    assert.deepEqual(wire, [user, reason("rs_visible", 10), tool, output("a")]);
    const mixed = replay([user, reason("rs_real"), { ...receipt, content: marker + "progress" }, custom, customOutput]);
    assert.deepEqual(reasons(mixed.wire), [reason("rs_real")]);
    assert.ok(mixed.wire.some(item => String(item.content).includes("progress")));
    const image = { type: "input_image", image_url: "data:image/png;base64,AA==" };
    const parts = [{ type: "output_text", text: marker }, image];
    const withImage = replay([user, reason("rs_image"), { ...receipt, content: parts }, custom, customOutput]);
    assert.deepEqual(reasons(withImage.wire), [reason("rs_image")]);
    assert.ok(JSON.stringify(withImage.wire).includes(image.image_url));
});

// Exercise the actual authority swap and ledger codec. Only the backing
// store is in memory. The old projection slots remain idless after the swap.
function ledgerProjection(input: ResponseInputItem[], seedCount: number, legacy?: "empty" | "hash" | "sidecar") {
    const parsed = { input: structuredClone(input) };
    stripRawStage(parsed, "responses");
    const { msgs, laneState } = CONVERTERS.responses.toCore(parsed, { egressPlaneOn: true });
    const prior = msgs.slice(0, seedCount).map((m, i) => ({
        ...m, ledgerSeq: i + 1,
        id: legacy === "empty" ? "" : legacy === "hash" ? "h_" + String(i + 1).padStart(16, "0") : "r" + (i + 1),
    }));
    const seed = buildEgressViewRows(prior, undefined).map((row, i) => ({ ...row, rid: i + 1 }));
    if (legacy === "sidecar") {
        const stored = JSON.parse(seed[1]!.bytes);
        seed[1]!.bytes = JSON.stringify({ ...stored, rawResponsesItem: reason("rs_stale") });
    }
    const st = { egressStateView: () => seed, egressStateMaxSeq: () => seed.length } as unknown as Parameters<typeof resolveEgressAuthority>[0]["st"];
    const session = { id: "test", metadata: {}, state: createInitialState() } as ToWireArgs["session"];
    const auth = resolveEgressAuthority({ session, sessionId: "test", st, core: msgs, log: () => {}, armed: true });
    assert.ok(auth.swappedCore);
    const swap = egressSwapConsume({ swappedCore: auth.swappedCore, tailFrom: auth.tailFrom, incrActive: false, incrSeedCount: -1, msgs });
    const wireBaseline = stampEgressRids(st, "test", swap.msgs, undefined, { incrementalResend: false });
    for (const [i, message] of swap.msgs.entries()) message.id = wireBaseline[i]!.id;
    return { session, parsed, msgs, laneState, st, auth, swap, wireBaseline };
}

function ledgerTurn(input: ResponseInputItem[], seedCount: number) {
    const { session, parsed, msgs, laneState, wireBaseline } = ledgerProjection(input, seedCount);
    const core = serveFromLedger(buildEgressViewRows(wireBaseline, undefined), true, true);
    assert.ok(core);
    assert.ok(core.every(m => m.rawResponsesItem === undefined));
    const args = { core, wireBaseline, laneState, parsed, flowSystem: "", session, opts: {}, config: {}, upstreamOrigin: "http://127.0.0.1:1", strictEchoArmed: false, log: () => {} } as unknown as ToWireArgs;
    const render = (overrides: Partial<ToWireArgs> = {}) => CONVERTERS.responses.toWire({ ...args, ...overrides }).input as ResponseInputItem[];
    return { render, args, msgs, core, wireBaseline };
}

const fresh = { ...user, content: "fresh" };
const privateReceipt = { ...progress, content: confirmation };

test("append-only ledger reads keep legacy row identity and use current receipt ownership on both requests", () => {
    const input = [user, reason("rs_hidden"), privateReceipt, reason("rs_live"), custom, customOutput, fresh];
    for (const legacy of ["empty", "hash", "sidecar"] as const) {
        const { session, parsed, laneState, st, auth, swap, wireBaseline } = ledgerProjection(input, 6, legacy);
        assert.equal(swap.egTailFrom, 6);
        // A full re-serialization here would silently repair the old prefix.
        const recorded = recordEgressLaneTurn({
            st, sessionId: session.id, session, log: () => {}, egressAuth: auth, egressArmed: true,
            egressSwapApplied: swap.consumed, incrementalResend: false, conversation: wireBaseline.slice(swap.egTailFrom),
            systemText: "", systemInput: "", deferTo: () => {},
        });
        const core = serveFromLedger(recorded, true, true);
        assert.ok(core);
        const frozen = structuredClone(core);
        const args = { core, wireBaseline: swap.msgs, laneState, parsed, session, strictEchoArmed: false, log: () => {} };
        const main = CONVERTERS.responses.toWire({ ...args, flowSystem: "", opts: {}, config: {} } as unknown as ToWireArgs).input;
        const side = CONVERTERS.responses.buildDecideSideBody!({
            ...args, tools: [], systemText: "", promptText: "decide", maxTokens: 1, model: "test", sessionId: session.id,
        }).input as ResponseInputItem[];
        const expected = [user, reason("rs_live"), custom, customOutput, { ...fresh, content: core.at(-1)!.text }];
        assert.deepEqual(main, expected, legacy);
        assert.deepEqual(side.slice(0, -1), expected, legacy);
        assert.deepEqual(core, frozen);
    }
});

test("ambiguous ids, foreign thinking and changed arguments cannot claim a Responses item", () => {
    const { core, wireBaseline, msgs } = ledgerTurn([user, reason("rs_live"), custom, customOutput], 4);
    const bind = (rows: BiliMessage[]) => bindResponsesWireItems(rows, wireBaseline, msgs).core;
    const duplicate = bind([core[1]!, core[1]!]);
    assert.ok(duplicate.every(m => m.rawResponsesItem === undefined));
    const foreign = { ...core[1]!, rawAnthropicBlock: { type: "thinking", signature: "foreign" } };
    const signed = { ...core[1]!, googleThoughtSignature: "foreign" };
    const conflicting = { ...core[2]!, rawResponsesItem: { ...call("b", "edit"), arguments: "edit" } };
    const changed = { ...core[2]!, text: '\x3cacp dir="req" tokens="1" type="edit"\x3em00003\x3c/acp\x3e\nedit' };
    for (const row of [foreign, signed, conflicting, changed]) assert.equal(bind([row])[0]!.rawResponsesItem, undefined);
    assert.equal(bind([core[1]!])[0]!.rawResponsesItem, msgs[1]!.rawResponsesItem);
    const hidden = ledgerTurn([user, reason("rs_private"), privateReceipt, fresh], 3);
    assert.deepEqual(hidden.render({ core: [hidden.core[0]!, hidden.core[1]!, ...hidden.core.slice(1)] }), [user, fresh]);
});

test("restoring a shared reason requires a unique surviving call with the original bytes and wire type", () => {
    const { msgs } = responsesToCoreWithToolImages({ input: [user, reason("rs_shared"), call("a"), custom, customOutput] });
    const state = fold([msgs[2]!.id]);
    const kept = msgs[3]!;
    const restore = (...rows: BiliMessage[]) => repairResponsesAssistantOrdering(rows, msgs, state).messages;
    assert.equal(restore(kept)[0]!.id, msgs[1]!.id);
    for (const rows of [
        [kept, kept], [{ ...kept, text: "changed" }], [{ ...kept, toolName: "other" }],
        [{ ...kept, rawResponsesItem: { ...call("b", "edit"), arguments: "edit" } }],
    ]) assert.ok(restore(...rows).every(m => m.contentType !== "reasoning"));
});

test("a mixed ledger prefix and fresh suffix emit exactly one copy of every surviving item", () => {
    const input = [user, call("a"), output("a"), fresh];
    const turn = ledgerTurn(input, 3);
    assert.deepEqual(turn.msgs.map(m => m.id), ["", "", "", "r4"]);
    assert.deepEqual(turn.render(), input);
    assert.deepEqual(turn.msgs.map(m => m.id), ["", "", "", "r4"]);
    assert.ok(turn.core.every(m => m.rawResponsesItem === undefined));
});

test("ledger replay uses the current raw items, including on decide and after a parallel fold", () => {
    const input = [user, reason("rs_hidden"), privateReceipt, reason("rs_live"), call("a"), progress, custom, output("a"), customOutput, fresh];
    for (const seed of [input.length, input.length - 1]) {
        const { render, args, core, wireBaseline } = ledgerTurn(input, seed);
        assert.deepEqual(render(), [user, reason("rs_live"), progress, call("a"), custom, output("a"), customOutput, fresh]);
        const state = fold(["r5"]);
        args.session.state = state;
        const summary = { ...user, content: "[Compressed conversation section]\nfolded" };
        assert.deepEqual(render({ core: prune(core, state) }), [user, summary, reason("rs_live"), progress, custom, customOutput, fresh]);
        const decide = CONVERTERS.responses.buildDecideSideBody!({
            core, wireBaseline, laneState: args.laneState, parsed: args.parsed, tools: [], systemText: "", promptText: "decide", maxTokens: 1,
            model: "test", sessionId: "test", strictEchoArmed: false, log: () => {},
        }).input as ResponseInputItem[];
        assert.deepEqual(reasons(decide), [reason("rs_live")]);
        assert.deepEqual(pairs(decide), pairs(input));
    }
});

test("CONTINUE reuses only the supplied tail, even without a full projection", () => {
    const tail = [reason("rs_hidden"), privateReceipt, reason("rs_live"), custom, customOutput];
    const { render, args } = ledgerTurn([user, ...tail], 1);
    const relay = { tailDelta: { mode: "continue", previousResponseId: "resp_a", tailFrom: 1 } } as ToWireArgs["relay"];
    const parsed = { input: (args.parsed.input as ResponseInputItem[]).slice(1) };
    assert.deepEqual(render({ laneState: undefined, parsed, relay }), [reason("rs_live"), custom, customOutput]);
});

// An incremental CREATE has only the new results on the wire. Both the
// baseline prefix and the separately served core have lost wire sidecars.
function incrementalCreate(seed: ResponseInputItem[], tail: ResponseInputItem[]) {
    const { session, swap, wireBaseline } = ledgerProjection([...seed, ...tail], seed.length);
    assert.equal(swap.egTailFrom, seed.length);
    const core = serveFromLedger(buildEgressViewRows(wireBaseline, undefined), true, true);
    assert.ok(core);
    const args = { core, wireBaseline: swap.msgs, parsed: { input: tail }, session, flowSystem: "", log: () => {},
        strictEchoArmed: false, relay: { tailDelta: { mode: "create" } } } as unknown as ToWireArgs;
    const wire = CONVERTERS.responses.toWire(args).input as ResponseInputItem[];
    assert.ok([...core, ...swap.msgs.slice(0, seed.length)].every(row => row.rawResponsesItem === undefined));
    return wire;
}

test("incremental CREATE recovers only the ledger call answered by a fresh custom output", () => {
    const builtIn = { type: "web_search_call", id: "ws_native", status: "completed" };
    const prior = call("b", custom.name);
    const action = { ...custom, input: "run(中文)\r\n" };
    const seed = [user, prior, output("b"), fresh, reason("rs_old"), builtIn, action, call("a")];
    const wire = incrementalCreate(seed, [output("a"), customOutput]);
    assert.deepEqual(wire, [user,
        { type: "function_call", call_id: "b", name: prior.name, arguments: prior.arguments }, output("b"), fresh,
        { type: action.type, call_id: action.call_id, name: action.name, input: action.input },
        { type: "function_call", call_id: "a", name: "exec", arguments: "{}" }, output("a"), customOutput,
    ]);
});

test("an ambiguous or unmatched custom output cannot retype ledger calls", () => {
    for (const seed of [[user, call("a")], [user, call("b"), custom]]) {
        const wire = incrementalCreate(seed, [customOutput]);
        assert.equal(wire.some(item => item.type === "custom_tool_call"), false);
    }
});

test("a direct wire conversion binds only an intact projection or exact CONTINUE tail", () => {
    const tail = [reason("rs_hidden"), privateReceipt, reason("rs_live"), custom, customOutput];
    const { render, args, core } = ledgerTurn([user, ...tail], 6);
    assert.deepEqual(render({ wireBaseline: undefined }), [user, reason("rs_live"), custom, customOutput]);
    const relay = { tailDelta: { mode: "continue", previousResponseId: "resp_a", tailFrom: 1 } } as ToWireArgs["relay"];
    const parsed = { input: (args.parsed.input as ResponseInputItem[]).slice(1) };
    assert.deepEqual(render({ wireBaseline: undefined, laneState: undefined, relay, parsed }), [reason("rs_live"), custom, customOutput]);
    assert.deepEqual(reasons(render({ wireBaseline: undefined, core: core.slice(1) })), []);
});

test("the fold-loop request never replays stale mixed-id projection slots", () => {
    const input = [user, reason("rs_live"), custom, customOutput, fresh];
    const { msgs, args, wireBaseline } = ledgerTurn(input, input.length - 1);
    const { projection } = args.laneState as { projection: ReturnType<typeof responsesToCoreWithToolImages> };
    const adapter = createResponsesAdapter(false, projection);
    const rebound = msgs.map((m, i) => ({ ...m, id: wireBaseline[i]!.id }));
    assert.deepEqual(adapter.buildRequest(rebound, args.parsed).input, input);
    assert.deepEqual(adapter.buildRequest([rebound[0]!, rebound.at(-1)!], args.parsed).input, [user, fresh]);
});

test("a reused call id hoists progress within its own ledger turn", () => {
    const prefix = [user, reason("rs_one"), call("b"), output("b"), fresh];
    const input = [...prefix, reason("rs_two"), custom, progress, customOutput];
    assert.deepEqual(ledgerTurn(input, input.length).render(), [...prefix, reason("rs_two"), progress, custom, customOutput]);
});

test("a reused function call precedes a same-name sibling with reversed outputs", () => {
    const prefix = [user, reason("rs_one"), call("b"), output("b"), fresh, reason("rs_two")];
    const second = { ...call("b"), id: "fc_second" };
    const tail = [call("a"), output("a"), output("b")];
    const input = [...prefix, second, progress, ...tail];
    assert.deepEqual(ledgerTurn(input, input.length).render(), [...prefix, progress, second, ...tail]);
});

test("a prior answer cannot suppress the separator for an unresolved call", () => {
    const prefix = [user, reason("rs_one"), call("b"), output("b"), fresh, reason("rs_two")];
    const input = [...prefix, custom, progress];
    const { msgs } = ledgerTurn(input, input.length);
    assert.equal(repairResponsesAssistantOrdering(msgs, msgs).slots.length, 1);
});

test("matching is row-specific even with repeated call ids and divergent ledger bytes", () => {
    const input = [user, reason("rs_one"), call("b"), output("b"), fresh, reason("rs_two"), custom, customOutput];
    const { render, core } = ledgerTurn(input, input.length);
    assert.deepEqual(render(), input);
    const edited = core.map((m, i): BiliMessage => i === 1 || i === 2 || i === 7 ? { ...m, text: "changed" } : m);
    const divergent = render({ core: edited });
    assert.deepEqual(reasons(divergent), [reason("rs_two")]);
    assert.equal(divergent.some(item => item.id === "fc_b"), false);
    assert.equal(divergent.find(item => item.type === "function_call")?.arguments, "changed");
    assert.equal(divergent.at(-1)?.output, "changed");
    const withoutRaw = render({ laneState: undefined, parsed: {}, wireBaseline: undefined });
    assert.deepEqual(reasons(withoutRaw), []);
    assert.equal(pairs(withoutRaw).length, 4);
});

test("#9718: unsigned ledger reasoning is never promoted to visible assistant text", () => {
    const input = [user, reason("rs_opaque"), call("c"), output("c"), reason("rs_summary", 40), custom, customOutput];
    const { core, render } = ledgerTurn(input, input.length);
    const cold = { laneState: undefined, parsed: {}, wireBaseline: undefined };
    const expected = coreToResponsesWithToolImages(core.filter(m => m.contentType !== "reasoning"));
    assert.equal(pairs(expected).length, 4);
    assert.deepEqual(render(cold), expected);
    assert.deepEqual(coreToResponsesWithToolImages(core), expected);
    assert.deepEqual(render(), input);
    const tagged = core.map((m): BiliMessage => m.contentType === "reasoning"
        ? { ...m, id: "", text: '\x3cacp dir="res" type="reasoning"\x3em00002\x3c/acp\x3e\n' + m.text } : m);
    assert.deepEqual(render({ ...cold, core: tagged }), expected);
});

test("#9718: preserve native raw items, untagged cross-lane text and signed foreign reasoning", () => {
    const plain: BiliMessage = { id: "local", role: "assistant", contentType: "reasoning", text: "0123456789abcdef" };
    const signed: BiliMessage = { ...plain, id: "r2", thinkingSignature: "signature", text: "foreign" };
    const native = reason("rs_live");
    assert.deepEqual(coreToResponsesWithToolImages([plain, signed, { ...plain, id: "r3", rawResponsesItem: native } as BiliMessage]), [
        { type: "message", role: "assistant", content: plain.text },
        { type: "message", role: "assistant", content: signed.text },
        native,
    ]);
});

test("#9963: a final wire stamp on a historical marker preserves local slots", () => {
    const tag = '<bili-anchor rid="17"></bili-anchor>';
    const heading = receipts.compress + " folded at 2027-01-01 20:54:05";
    // The stamp used to be appended separately. #10197 puts it on the
    // marker itself. The reasoning channel can echo the same rid (#10173).
    const historical = buildVisibilityMarker("compress", heading) + "\n" + tag;
    const current = buildVisibilityMarker("compress", heading + "\n" + tag);
    const status = buildVisibilityMarker("acp_status", "state\nready") + "\n" + tag;
    for (const text of [historical, current, status]) {
        const receipt = { ...progress, content: [{ type: "output_text", text }] };
        const anchor = { type: "reasoning", summary: [{ type: "summary_text", text: tag }] };
        const input = [user, reason("rs_private"), receipt, anchor, reason("rs_live"), custom, customOutput];
        const { msgs, ordered, wire } = replay(input);
        assert.equal(msgs.length, 6, "only the standalone unsigned anchor leaves the local history");
        assert.equal(ordered.slots.length, 0);
        assert.deepEqual(wire, [user, reason("rs_live"), custom, customOutput]);
    }
});

test("a receipt stamp alone cannot claim quotes, integrity data or tool payloads", () => {
    const tag = '<bili-anchor rid="17"></bili-anchor>';
    const stamped = confirmation + "\n" + tag;
    const live = reason("rs_live");
    for (const content of [
        "> " + confirmation.trim() + "\n" + tag,
        confirmation.trim() + tag,
        stamped + "\n" + tag,
        stamped + "\nprogress",
        stamped.replace('"17"', '"0"'),
    ]) {
        assert.deepEqual(reasons(replay([user, live, { ...progress, content }, custom, customOutput]).wire), [live]);
    }
    const annotated = { type: "output_text", text: stamped, annotations: [{ type: "file_citation", file_id: "f1" }] };
    const tool = { ...call("a"), arguments: JSON.stringify({ text: stamped }) };
    const result = { ...output("a"), output: stamped };
    const input = [user, live, { ...progress, content: [annotated] }, tool, result];
    assert.deepEqual(replay(input).wire, [user, live, { ...progress, content: [{ ...annotated, text: confirmation + "\n" }] }, tool, result]);
    const visible = reason("rs_visible", 3);
    assert.deepEqual(replay([user, visible, { ...progress, content: stamped }, custom, customOutput]).wire, [user, visible, custom, customOutput]);
});
