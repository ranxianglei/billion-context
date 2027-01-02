/**
 * #6525: dsh full-resend envelope (carrier ①) — resolver tests.
 *
 * The envelope stamps the model body's own parallel id array
 * (`biliMsgIds`, WIRE-ELEMENT-aligned — #7439 follow-up: the kernel splits
 * one element into N cores on agentic turns; the server dual-modes the pin,
 * per-core when 1:1, wire-groups with derived sibling ids when split) so
 * host-pinned prefixes exist on EVERY full-resend turn, not only the
 * anthropic-wire incremental lane.
 *
 * #8098 REWRITE (2026-12-02 owner ruling): the walkers stamp POSITIONALLY —
 * the client sends its msgids, it does not re-prove the content (the server
 * ledger is authoritative: freeze + hard identity/invariant gates catch any
 * drift loudly). Content fields (reasoning_content, byte drift) no longer
 * bail; only STRUCTURAL mismatches do (missing id, mid-history system,
 * exhausted pool, leftover, duplicates — the reject-class parity that keeps
 * the all-or-nothing envelope honest). These tests pin that accept/bail
 * matrix against REAL walker behavior (no re-implementations).
 */
import assert from "node:assert";
import { test } from "node:test";
import { _envelopeMsgIdsForTest as resolve } from "../src/agent/dsh-native.js";

// dsh host messages = pi-ai Message shape (id added by the host):
// user: string | (text|image)[]; assistant: (text|thinking|toolCall)[];
// toolResult: toolCallId + (text|image)[]; system: hoisted/folded prefix.
const sys = (content: string) => ({ id: "s0", role: "system", content, timestamp: 1 });
const user = (id: string, content: string | unknown[]) => ({ id, role: "user", content, timestamp: 1 });
const asst = (id: string, content: unknown[]) => ({ id, role: "assistant", content, api: "openai-completions", provider: "fake", model: "fake-model", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop", timestamp: 1 });
const toolResult = (id: string, toolCallId: string, text: string) => ({ id, role: "toolResult", toolCallId, toolName: "bash", content: [{ type: "text", text }], isError: false, timestamp: 1 });
const text = (t: string) => ({ type: "text", text: t });
const oai = (messages: unknown[]) => ({ model: "fake-model", messages });

test("openai: leading system + plain conversation → core-aligned ids, lead dropped", () => {
    const wire = oai([
        { role: "system", content: "S" },
        { role: "user", content: "hello" },
        { role: "assistant", content: "hi" },
        { role: "tool", tool_call_id: "c1", content: "r1" },
    ]);
    const host = [sys("S"), user("u1", "hello"), asst("a1", [text("hi")]), toolResult("t1", "c1", "r1")];
    assert.deepStrictEqual(resolve(wire, host), ["u1", "a1", "t1"]);
});

test("openai: no leading system → every id", () => {
    const wire = oai([{ role: "user", content: "a" }, { role: "user", content: "b" }]);
    const host = [user("u1", "a"), user("u2", "b")];
    assert.deepStrictEqual(resolve(wire, host), ["u1", "u2"]);
});

test("openai: user [text, image_url] → element id (kernel splits one element into N cores; the server pins the split via wire groups)", () => {
    const wire = oai([{ role: "user", content: [{ type: "text", text: "see" }, { type: "image_url", image_url: { url: "x" } }] }]);
    const host = [user("u1", [text("see"), { type: "image", data: "x", mimeType: "image/png" }])];
    assert.deepStrictEqual(resolve(wire, host), ["u1"]);
});

test("openai: assistant with parallel tool_calls → element id (N tool_call cores, one host id; the server pins the split via wire groups)", () => {
    const wire = oai([{ role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "f", arguments: "{}" } }, { id: "c2", type: "function", function: { name: "g", arguments: "{}" } }] }]);
    const host = [asst("a1", [{ type: "toolCall", id: "c1", name: "f", arguments: {} }, { type: "toolCall", id: "c2", name: "g", arguments: {} }])];
    assert.deepStrictEqual(resolve(wire, host), ["a1"]);
});

// #8098: content fields no longer gate the stamp. reasoning_content is a
// content field, not a role — the openai walker classifies by role only and
// stamps positionally. (The old fingerprint walker bailed here because the
// conversion of reasoning_content was "not statically provable"; the server
// ledger now owns byte authority, so the client just sends its ids.)
test("openai: reasoning_content anywhere → stamps positionally (#8098)", () => {
    const wire = oai([{ role: "user", content: "a" }, { role: "assistant", content: "hi", reasoning_content: "R" }]);
    const host = [user("u1", "a"), asst("a1", [text("hi")])];
    assert.deepStrictEqual(resolve(wire, host), ["u1", "a1"]);
});

test("openai: non-leading system element → bail (ambiguous placement)", () => {
    const wire = oai([{ role: "user", content: "a" }, { role: "system", content: "mid" }, { role: "user", content: "b" }]);
    const host = [user("u1", "a"), sys("mid"), user("u2", "b")];
    assert.strictEqual(resolve(wire, host), undefined);
});

test("openai: host list shorter than the wire (dropped message) → bail (leftover proof fails)", () => {
    const wire = oai([{ role: "user", content: "a" }, { role: "user", content: "b" }]);
    const host = [user("u1", "a")];
    assert.strictEqual(resolve(wire, host), undefined);
});

// #8098: byte drift no longer gates the stamp — pairing is positional, never
// a fingerprint match. The host's bytes and the wire bytes differ here, but
// the ids still align positionally; the server-side freeze keeps the
// accepted ledger bytes authoritative if the drift is real.
test("openai: host entry with a different byte stream → stamps positionally (#8098)", () => {
    const wire = oai([{ role: "user", content: "a" }, { role: "user", content: "b" }]);
    const host = [user("u1", "a"), user("u2", "c")];
    assert.deepStrictEqual(resolve(wire, host), ["u1", "u2"]);
});

test("duplicate host ids → bail (format floor: the client's own responses-lane walkers fabricate duplicates — assistant text + N tool calls stamp the owner id N+1 times — and a duplicate entry id is a guaranteed server 400; bail so the turn rides full-resend and the SERVER assigns identity instead of bricking the session)", () => {
    const wire = oai([{ role: "user", content: "a" }, { role: "user", content: "b" }]);
    const host = [user("dup", "a"), user("dup", "b")];
    assert.strictEqual(resolve(wire, host), undefined);
});

test("openai: host entry missing an id → bail (all-or-nothing)", () => {
    const wire = oai([{ role: "user", content: "a" }, { role: "user", content: "b" }]);
    const host = [user("u1", "a"), { role: "user", content: "b", timestamp: 1 }];
    assert.strictEqual(resolve(wire, host), undefined);
});

test("openai: dsh flat host shape (role tool + block tool-call) → core-aligned (churn fix #6525 B7)", () => {
    // dsh's flat host messages differ from the pi-ai form the shared walker's
    // host fingerprint assumes: tool results carry role "tool" (not
    // "toolResult") and assistant tool-call blocks are type "tool-call"
    // (hyphen, not camel "toolCall"). Without the resolver's fingerprint-only
    // normalization, EVERY tool-bearing turn bailed the all-or-nothing
    // envelope and the host ids churned back to content digests on the next
    // full-resend (the B7 root cause found via a real-dsh e2e dump).
    const wire = oai([
        { role: "system", content: "S" },
        { role: "user", content: "hello" },
        { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "acp_status", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "call_1", content: "r1" },
        { role: "assistant", content: "done" },
    ]);
    const host = [
        sys("S"),
        user("u1", "hello"),
        { id: "a1", role: "assistant", content: [{ type: "tool-call", id: "call_1", name: "acp_status", arguments: "{}" }], timestamp: 1 },
        { id: "t1", role: "tool", toolCallId: "call_1", content: [{ type: "text", text: "r1" }], timestamp: 1 },
        { id: "a2", role: "assistant", content: [{ type: "text", text: "done" }], timestamp: 1 },
    ];
    assert.deepStrictEqual(resolve(wire, host), ["u1", "a1", "t1", "a2"]);
});

test("openai: dsh parallel tool_calls → element id (dsh flat shape, one host id per wire element)", () => {
    const wire = oai([{ role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "f", arguments: "{}" } }, { id: "c2", type: "function", function: { name: "g", arguments: "{}" } }] }]);
    const host = [{ id: "a1", role: "assistant", content: [{ type: "tool-call", id: "c1", name: "f", arguments: "{}" }, { type: "tool-call", id: "c2", name: "g", arguments: "{}" }], timestamp: 1 }];
    assert.deepStrictEqual(resolve(wire, host), ["a1"]);
});

test("anthropic: system field separate, full conversation → 1:1 ids", () => {
    const wire = { model: "fake-model", max_tokens: 100, system: "S", messages: [
        { role: "user", content: "hi" },
        { role: "assistant", content: [{ type: "text", text: "yo" }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: "r1" }] },
    ] };
    const host = [sys("S"), user("u1", "hi"), asst("a1", [text("yo")]), toolResult("t1", "c1", "r1")];
    assert.deepStrictEqual(resolve(wire, host), ["u1", "a1", "t1"]);
});

test("anthropic: MERGED tool_result element → element-aligned group-head id (#8312 dsh-anthropic h_ re-mint fix)", () => {
    // dsh (and the anthropic convention) MERGE several tool_results into ONE
    // user message. The envelope contract is per-WIRE-ELEMENT: the merged
    // element contributes ONE id — its group head — and the server's wire-groups
    // pin derives the sibling ids (#7439 follow-up). Before the fix the walker
    // stamped K core ids for the merged element, coreAlignEnvelopeIds' element
    // count check bailed (6 ids vs 4 elements), the turn shipped WITHOUT ids,
    // the server content-derived everything → an h_ content-hash re-mint over
    // the ledger's host-id row → the #8098 twin-guard 400-loop (every turn,
    // never recovering). The element-aligned stamp keeps the host ids on every
    // agentic turn.
    const wire = { model: "fake-model", max_tokens: 100, system: "S", messages: [
        { role: "user", content: "read the file" },
        { role: "assistant", content: [
            { type: "tool_use", id: "c1", name: "read", input: {} },
            { type: "tool_use", id: "c2", name: "read", input: {} },
        ] },
        { role: "user", content: [
            { type: "tool_result", tool_use_id: "c1", content: "r1" },
            { type: "tool_result", tool_use_id: "c2", content: "r2" },
        ] },
    ] };
    const host = [sys("S"), user("u1", "read the file"), asst("a1", [
        { type: "toolCall", id: "c1", name: "read", arguments: {} },
        { type: "toolCall", id: "c2", name: "read", arguments: {} },
    ]), toolResult("t1", "c1", "r1"), toolResult("t2", "c2", "r2")];
    // 3 wire elements → 3 ids. The merged tool_result element stamps its group
    // HEAD (t1), NOT t1+t2; the server derives the second tool_result's id.
    assert.deepStrictEqual(resolve(wire, host), ["u1", "a1", "t1"]);
});

test("anthropic: dsh reasoning-only (degenerate) assistant → candidate via reasoning→thinking normalisation, not a 400-loop (#8312 dsh-anthropic h_ re-mint fix 2)", () => {
    // A degenerate turn that ended on max_tokens with thinking present and no
    // visible text / tool calls stores an assistant whose ONLY block is a
    // reasoning block. dsh names that block `reasoning` with a `text` field and
    // the wire serialises it to a text element. Without the reasoning→thinking
    // normalisation in dshFpContent the candidate pool misses the entry (the
    // fingerprint walker only knows the pi-ai `thinking` shape), the walk hits
    // the trailing wire assistant with no candidate and bails the WHOLE turn to
    // content-derived ids — which the #8098 twin guard 400s as an h_ re-mint on
    // EVERY subsequent turn (the dsh-anthropic 400-loop, never recovering).
    const wire = { model: "fake-model", max_tokens: 100, system: "S", messages: [
        { role: "user", content: "read the file" },
        { role: "assistant", content: [
            { type: "text", text: "let me read it" },
            { type: "tool_use", id: "c1", name: "read", input: {} },
        ] },
        { role: "user", content: [
            { type: "tool_result", tool_use_id: "c1", content: "r1" },
        ] },
        { role: "assistant", content: [
            { type: "text", text: "the read tool keeps insisting" },
        ] },
    ] };
    const host = [
        sys("S"),
        user("u1", "read the file"),
        { id: "a1", role: "assistant", content: [
            { type: "reasoning", text: "thinking about it" },
            { type: "tool-call", id: "c1", name: "read", arguments: "{}" },
        ], timestamp: 1 },
        { id: "t1", role: "tool", toolCallId: "c1", content: [{ type: "text", text: "r1" }], timestamp: 1 },
        { id: "a2", role: "assistant", content: [
            { type: "reasoning", text: "the read tool keeps insisting" },
        ], timestamp: 1 },
    ];
    // 4 wire elements → 4 ids. The reasoning-only assistant (a2) becomes a
    // candidate via the reasoning→thinking normalisation and matches the trailing
    // text element; without it the walk bails and every turn ships content-derived
    // ids (the 400-loop).
    assert.deepStrictEqual(resolve(wire, host), ["u1", "a1", "t1", "a2"]);
});

test("anthropic: merged tool_result with a non-toolres candidate in the merged span → bail (structural)", () => {
    // The merged element requires EVERY candidate in its span to be a toolres.
    // A user (non-tool_result) entry sitting inside the merged span is a
    // structural mismatch → bail (all-or-nothing), never a partial stamp.
    const wire = { model: "fake-model", max_tokens: 100, system: "S", messages: [
        { role: "user", content: [
            { type: "tool_result", tool_use_id: "c1", content: "r1" },
            { type: "tool_result", tool_use_id: "c2", content: "r2" },
        ] },
    ] };
    // host: u1 is a plain user message, but the wire's merged element needs 2
    // toolres candidates — the pool has [u1(user)] only → k=2 can't be filled.
    const host = [sys("S"), user("u1", "read the file")];
    assert.strictEqual(resolve(wire, host), undefined);
});

test("google payload → undefined (google stays content-derived, #6525 v1)", () => {
    // Gemini native carries the conversation in `contents`; resolveEnvelopeMsgIds
    // excludes google (dsh-native.ts:1445), so it always stays content-derived.
    const wire = { model: "fake-model", contents: [{ role: "user", parts: [{ text: "hi" }] }] };
    assert.strictEqual(resolve(wire, [user("u1", "hi")]), undefined);
});

test("responses: shorthand message item {role,content} (no type) → stamped (#8453)", () => {
    // dsh drives the OpenAI SDK, which serializes Responses-API message items as
    // shorthand `{role, content}` with no `type`. laneMsgIdsForResponsesWire must
    // treat a role-bearing, type-less item as a message — or the whole turn
    // degrades to content-hash h_ and the #8452 egress gate rejects it (IR cells).
    // Only message items ever bear `role` (function_call/reasoning are type-tagged).
    const wire = { model: "fake-model", input: [{ role: "user", content: "hi" }] };
    assert.deepStrictEqual(resolve(wire, [user("u1", "hi")]), ["u1"]);
});

// #IR-CB: server-side opaque items (web_search_call, computer_call, …) carry no
// journal source. The old classifier bailed the WHOLE turn on them (null slot),
// degrading every host id to content-hash h_ — which the #8452 egress gate then
// rejects, and the next turn's anchor fails (IR-CB dsh-IC-IC-S0-CA crash). The
// classifier now stamps a derived stable id for them, so the turn stays stamped.
test("responses: server-side opaque item (web_search_call) → derived bilisrv id, turn NOT degraded (#IR-CB)", () => {
    const wire = { model: "fake-model", input: [
        { type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] },
        { type: "web_search_call", id: "ws_1", status: "completed", action: { type: "search", query: "x" } },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "42" }] },
    ]};
    const host = [user("u1", "hi"), asst("a1", [text("42")])];
    const ids = resolve(wire, host);
    assert.ok(Array.isArray(ids), "turn must NOT degrade to undefined");
    assert.strictEqual(ids!.length, 3, "1:1 with the wire");
    assert.strictEqual(ids![0], "u1");
    assert.match(ids![1], /^bilisrv-[0-9a-f]{24}$/, "web_search_call gets a derived id");
    assert.strictEqual(ids![2], "a1");
});

test("responses: byte-identical opaque items get distinct ids (-N suffix) (#IR-CB)", () => {
    // coreAlignEnvelopeIds refuses duplicate ids, so two byte-identical opaque
    // items (same action/query, only the provider-minted `id` differs — stripped
    // before hashing) must disambiguate via an occurrence suffix, or the turn
    // would bail on the dedup check.
    const wire = { model: "fake-model", input: [
        { type: "message", role: "user", content: "hi" },
        { type: "web_search_call", id: "ws_1", status: "completed", action: { type: "search", query: "same" } },
        { type: "web_search_call", id: "ws_2", status: "completed", action: { type: "search", query: "same" } },
    ]};
    const ids = resolve(wire, [user("u1", "hi")]);
    assert.ok(Array.isArray(ids), "turn must NOT degrade");
    assert.strictEqual(ids!.length, 3);
    assert.strictEqual(ids![0], "u1");
    assert.match(ids![1], /^bilisrv-[0-9a-f]{24}$/);
    assert.match(ids![2], /^bilisrv-[0-9a-f]{24}-1$/, "identical item gets -N suffix");
    assert.notStrictEqual(ids![1], ids![2]);
});

// Field repro (2026-12-16, fresh OPS session): an assistant entry carrying
// text + a tool call projects to a message item PLUS a function_call item.
// The walker stamped the owner id on both → coreAlign's duplicate floor
// bailed the WHOLE turn to content-derived ids → the egress gate 400'd it
// (envelope_required) on the very next request. The function_call element
// now carries a derived unique id (owner + call ordinal, `-fcN`).
test("responses: assistant text + function_call → fc element gets derived unique id, turn stamped", () => {
    const wire = { model: "fake-model", input: [
        { type: "message", role: "user", content: "hi" },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "searching" }] },
        { type: "function_call", call_id: "tc1", name: "ops_discover_tool", arguments: "{}" },
        { type: "function_call_output", call_id: "tc1", output: "found" },
    ]};
    const host = [
        user("u1", "hi"),
        { id: "a1", role: "assistant", content: [{ type: "text", text: "searching" }, { type: "tool-call", id: "tc1", name: "ops_discover_tool" }] },
        { id: "t1", role: "tool", toolCallId: "tc1", content: "found" },
    ];
    assert.deepStrictEqual(resolve(wire, host), ["u1", "a1", "a1-fc0", "t1"]);
});

// Same field repro, second half: host plugins deliver plain-text injected
// user items (mnemon context, ops batching notices) that are NOT framed in
// <system-reminder> — wire-only, or durable host messages whose entry
// carries no id. Both shapes nulled a slot and bailed the turn; both now
// stamp a derived stable id without consuming a real candidate.
test("responses: plain injected user item (wire-only) → derived id, turn stamped", () => {
    const wire = { model: "fake-model", input: [
        { type: "message", role: "user", content: "hi" },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "searching" }] },
        { type: "function_call", call_id: "tc1", name: "ops_discover_tool", arguments: "{}" },
        { type: "function_call_output", call_id: "tc1", output: "found" },
        { type: "message", role: "user", content: "batching notice text" },
    ]};
    const host = [
        user("u1", "hi"),
        { id: "a1", role: "assistant", content: [{ type: "text", text: "searching" }, { type: "tool-call", id: "tc1", name: "ops_discover_tool" }] },
        { id: "t1", role: "tool", toolCallId: "tc1", content: "found" },
    ];
    const ids = resolve(wire, host);
    assert.ok(Array.isArray(ids), "turn must NOT degrade to undefined");
    assert.deepStrictEqual(ids!.slice(0, 4), ["u1", "a1", "a1-fc0", "t1"]);
    assert.match(ids![4], /^bilisrv-[0-9a-f]{24}$/);
});

test("responses: plain injected user item as id-less host message → derived id, turn stamped", () => {
    const wire = { model: "fake-model", input: [
        { type: "message", role: "user", content: "hi" },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "searching" }] },
        { type: "function_call", call_id: "tc1", name: "ops_discover_tool", arguments: "{}" },
        { type: "function_call_output", call_id: "tc1", output: "found" },
        { type: "message", role: "user", content: "batching notice text" },
    ]};
    const host = [
        user("u1", "hi"),
        { id: "a1", role: "assistant", content: [{ type: "text", text: "searching" }, { type: "tool-call", id: "tc1", name: "ops_discover_tool" }] },
        { id: "t1", role: "tool", toolCallId: "tc1", content: "found" },
        { role: "user", content: "batching notice text" },
    ];
    const ids = resolve(wire, host);
    assert.ok(Array.isArray(ids), "turn must NOT degrade to undefined");
    assert.deepStrictEqual(ids!.slice(0, 4), ["u1", "a1", "a1-fc0", "t1"]);
    assert.match(ids![4], /^bilisrv-[0-9a-f]{24}$/);
});

// Field repro 2026-12-16 (subagent session-4e951896, DSH 0.3.0-rc.2): after
// its first tool round-trip DSH appended a mid-conversation host system
// notice ("The following replaces the earlier instructions from tools:sdk").
// dsh-llm-pi-ai appendSharedHistory converts a non-leading host system message
// to a user-role <system-reminder> wire element when the upstream has no
// mid-conversation system support. resolveEnvelopeMsgIds skipped EVERY
// system/developer host message, so the candidate pool was one short and the
// turn bailed to no envelope and no biliMsgIds → 400 envelope_required on the
// subagent's third request. The mid-conversation notice is now a positional
// user candidate carrying its host id (leading sysdev run stays hoisted).
test("openai: mid-conversation host system converted to user <system-reminder> wire → stamps host id", () => {
    const wire = oai([
        { role: "system", content: "S" },
        { role: "user", content: "hi" },
        { role: "assistant", content: "working" },
        { role: "user", content: "<system-reminder>\nThe following replaces the earlier instructions from tools:sdk.\n</system-reminder>" },
    ]);
    const host = [
        sys("S"),
        user("u1", "hi"),
        asst("a1", [text("working")]),
        { id: "s1", role: "system", content: "The following replaces the earlier instructions from tools:sdk.", timestamp: 2 },
    ];
    assert.deepStrictEqual(resolve(wire, host), ["u1", "a1", "s1"]);
});

test("openai: multiple mid-conversation host system notices each occupy a wire slot; empty ones are dropped", () => {
    const wire = oai([
        { role: "system", content: "S" },
        { role: "user", content: "hi" },
        { role: "assistant", content: "working" },
        { role: "user", content: "<system-reminder>\nnotice one\n</system-reminder>" },
        { role: "assistant", content: "done" },
        { role: "user", content: "<system-reminder>\nnotice two\n</system-reminder>" },
    ]);
    const host = [
        sys("S"),
        user("u1", "hi"),
        asst("a1", [text("working")]),
        { id: "s1", role: "system", content: "notice one" },
        asst("a2", [text("done")]),
        { id: "s-empty", role: "system", content: "" }, // adapter drops empty content → no wire element, no candidate
        { id: "s2", role: "system", content: "notice two" },
    ];
    assert.deepStrictEqual(resolve(wire, host), ["u1", "a1", "s1", "a2", "s2"]);
});

test("openai: mid-conversation host system still bails when the wire keeps it as a system element", () => {
    // No role conversion happened (provider supports mid-convo system): the
    // walker's wire-side classifier still refuses a non-leading system element.
    const wire = oai([
        { role: "system", content: "S" },
        { role: "user", content: "hi" },
        { role: "system", content: "mid notice" },
        { role: "user", content: "bye" },
    ]);
    const host = [
        sys("S"),
        user("u1", "hi"),
        { id: "s1", role: "system", content: "mid notice" },
        user("u2", "bye"),
    ];
    assert.strictEqual(resolve(wire, host), undefined);
});

test("degenerate inputs → undefined (never throws)", () => {
    assert.strictEqual(resolve({ model: "m" }, []), undefined);
    assert.strictEqual(resolve({ model: "m", messages: [] }, [user("u1", "a")]), undefined);
    assert.strictEqual(resolve({ model: "m", messages: [{ role: "user", content: "a" }] }, null), undefined);
    assert.strictEqual(resolve({ model: "m", messages: [{ role: "user", content: "a" }] }, [null]), undefined);
});
