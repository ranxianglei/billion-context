import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createCore } from "../src/compress.js";
import { createInitialState } from "../src/state.js";
import { defaultConfig } from "../src/config.js";
import {
  buildIntegrityPre,
  computeIntegrityWithdrawals,
} from "../src/turn-integrity.js";
import type { CoreMessage } from "../src/types.js";

// ---------------------------------------------------------------------------
// #9122: the kernel fold must never emit an illegal assistant run — two
// assistant turns merged into one run (reasoning after body). The separator
// patch (issue #9121) was a band-aid; the real fix is INV3 in turn-integrity.
// ---------------------------------------------------------------------------

function user(id: string, text = "u"): CoreMessage {
  return { id, role: "user", contentType: "text", text: `${text}-${id} ` + "x".repeat(200) };
}
function reasoning(id: string): CoreMessage {
  return { id, role: "assistant", contentType: "reasoning", text: `think-${id} ` + "t".repeat(400) };
}
function assistantText(id: string): CoreMessage {
  return { id, role: "assistant", contentType: "text", text: `TEXT-${id} ` + "x".repeat(200) };
}
function toolCall(id: string, callId: string, toolName = "pwsh"): CoreMessage {
  return { id, role: "assistant", contentType: "tool-call", toolName, toolCallId: callId, text: `call-${callId}` };
}
function toolResult(id: string, callId: string, toolName = "pwsh"): CoreMessage {
  return { id, role: "user", contentType: "tool-result", toolName, toolCallId: callId, text: `result-${callId} ` + "r".repeat(200) };
}

const config = (over: Record<string, unknown> = {}) => ({
  ...defaultConfig(150000),
  compress: {
    ...defaultConfig(150000).compress,
    minCompressRange: 1,
    minSummaryLength: 1,
    ...over,
  },
});

const isAssistantWire = (m: CoreMessage) =>
  m.role === "assistant" &&
  (m.contentType === "text" || m.contentType === "tool-call" || m.contentType === "reasoning");

// Walk the post-strip view (folded ids are transparent — the summary block
// replaces them and the anchor is stripped) and assert no assistant run is
// illegal: within a maximal consecutive assistant run, a reasoning item may
// not appear after a non-reasoning (text/tool-call) item. That ordering is
// exactly the #9122 violation [reasoning_A, text_A, reasoning_B, ...].
function assertLegalAssistantRuns(
  msgs: CoreMessage[],
  folded: ReadonlySet<string>,
  label: string,
) {
  let run: string[] = [];
  const flush = () => {
    if (run.length > 0) {
      let phase = -1;
      let seenReasoning = false;
      for (const ct of run) {
        const kind =
          ct === "reasoning" ? "reasoning" : ct === "tool-call" ? "tool-call" : "message";
        if (
          (kind === "reasoning" && (phase > 0 || seenReasoning)) ||
          (kind === "message" && phase === 2)
        ) {
          assert.ok(
            false,
            `${label}: illegal assistant run [${run.join(", ")}] would trigger the server separator patch (#9122)`,
          );
        }
        if (kind === "reasoning") {
          phase = Math.max(phase, 0);
          seenReasoning = true;
        } else if (kind === "message") {
          phase = Math.max(phase, 1);
        } else {
          phase = Math.max(phase, 2);
        }
      }
    }
    run = [];
  };
  for (const m of msgs) {
    if (!m.id) continue;            // anchors/ghosts: not part of any run
    if (folded.has(m.id)) continue; // folded away: transparent in the view
    if (isAssistantWire(m)) run.push(m.contentType);
    else flush();
  }
  flush();
}

function withdraw(msgs: CoreMessage[], folded: string[]) {
  return computeIntegrityWithdrawals(
    msgs,
    new Set(folded),
    buildIntegrityPre(msgs),
    new Set(),
  );
}

describe("#9122 INV3: separator is never swallowed to merge two assistant turns", () => {
  // [u1, rA, tA, cA, sA, u2, rB, tB] — two turns split by user message u2.
  const s1 = () => [
    user("u1"),
    reasoning("rA"),
    assistantText("tA"),
    toolCall("cA", "ca"),
    toolResult("sA", "ca"),
    user("u2"),
    reasoning("rB"),
    assistantText("tB"),
  ];

  it("folding a range that swallows the user separator withdraws the separator", () => {
    const msgs = s1();
    const w = withdraw(msgs, ["cA", "sA", "u2"]);
    assert.ok(w.withdrawn.has("u2"), "separator must stay visible");
    assert.ok(!w.withdrawn.has("cA"), "call must stay foldable");
    assert.ok(!w.withdrawn.has("sA"), "result must stay foldable");
    assert.equal(w.splitRunCount, 1);
    // the still-foldable set must not merge the two turns
    const folded = new Set(["cA", "sA"]);
    assertLegalAssistantRuns(msgs, folded, "sep-saved");
  });

  it("leaves a legal directional fold alone (#564 shape: separator visible)", () => {
    const msgs = s1();
    const w = withdraw(msgs, ["cA", "sA"]);
    assert.equal(w.withdrawn.size, 0, `expected no withdrawal, got ${JSON.stringify([...w.withdrawn])}`);
    assert.equal(w.splitRunCount, 0);
  });

  it("no separator in raw: the merge would-be pair is withdrawn whole", () => {
    // [u1, rA, tA, cA, sA, rB, tB] — turn A runs straight into turn B.
    const msgs = [
      user("u1"),
      reasoning("rA"),
      assistantText("tA"),
      toolCall("cA", "ca"),
      toolResult("sA", "ca"),
      reasoning("rB"),
      assistantText("tB"),
    ];
    const w = withdraw(msgs, ["cA", "sA"]);
    assert.ok(w.withdrawn.has("cA"), "call joins the withdrawal");
    assert.ok(w.withdrawn.has("sA"), "result joins the withdrawal");
    assert.equal(w.splitPairCount, 1);
    assert.equal(w.splitRunCount, 1);
    // nothing left to fold => no merge can happen
    const remaining = new Set(["cA", "sA"]);
    for (const id of w.withdrawn) remaining.delete(id);
    assertLegalAssistantRuns(msgs, remaining, "no-sep-fully-withdrawn");
  });

  it("prefers a user-text separator over a tool-result separator", () => {
    // [u1, tA, cA, sA, u2, rB] — folding cA+sA+u2 would put reasoning_B
    // (phase 0) right after text_A (phase 1): a phase regression, so INV3 must
    // separate. The gap holds both a tool-result (sA) and a user msg (u2);
    // the user-text separator wins.
    const msgs = [
      user("u1"),
      assistantText("tA"),
      toolCall("cA", "ca"),
      toolResult("sA", "ca"),
      user("u2"),
      reasoning("rB"),
    ];
    const w = withdraw(msgs, ["cA", "sA", "u2"]);
    assert.ok(w.withdrawn.has("u2"), "user-text separator preferred");
    assert.ok(!w.withdrawn.has("sA"), "tool-result stays foldable");
    assert.equal(w.splitRunCount, 1);
    assert.equal(w.splitPairCount, 0);
  });

  it("withdraws the separator when folding it would put reasoning after body (#9122)", () => {
    // turn A = [tA] text, turn B = [rB, tB] reasoning+text. u2 is the only
    // separator. Folding it would put reasoning_B directly after text_A — the
    // illegal [reasoning after body] shape — so INV3 must withdraw u2 and keep
    // the two turns apart.
    const msgs = [user("u1"), assistantText("tA"), user("u2"), reasoning("rB"), assistantText("tB")];
    const w = withdraw(msgs, ["u2"]);
    assert.ok(w.withdrawn.has("u2"), "separator u2 must be withdrawn");
    assert.equal(w.splitRunCount, 1);
  });

  it("separates a reasoning->reasoning merge (a second reasoning is illegal)", () => {
    // turn A = [rA] orphan reasoning, turn B = [rB, tB]. Folding u2 would put
    // reasoning_B right after reasoning_A — the server rejects a second
    // reasoning in one run (seenReasoning), so INV3 must keep u2 and the two
    // reasoning turns apart.
    const msgs = [user("u1"), reasoning("rA"), user("u2"), reasoning("rB"), assistantText("tB")];
    const w = withdraw(msgs, ["u2"]);
    assert.ok(w.withdrawn.has("u2"), "separator u2 must be withdrawn");
    assert.equal(w.splitRunCount, 1);
  });

  it("allows a legal merge: text->text and text->call never regress phase", () => {
    // turn A = [tA] text, turn B = [tB, cB] text+call. Folding u2 merges them
    // into [text, text, call] — phases 1,1,2 never regress and no second
    // reasoning appears, so this is a legal run and INV3 must NOT over-separate
    // (over-separation is what broke seq-interval coverage S11).
    const msgs = [
      user("u1"),
      assistantText("tA"),
      user("u2"),
      assistantText("tB"),
      toolCall("cB", "cb"),
      toolResult("sB", "cb"),
    ];
    const w = withdraw(msgs, ["u2"]);
    assert.equal(w.withdrawn.has("u2"), false, "legal merge must not withdraw the separator");
    assert.equal(w.splitRunCount, 0);
  });

  it("prefers a system separator over a tool-result separator", () => {
    // [u1, tA, cA, sA, sys, rB, tB] — folding cA+sA+sys would put reasoning_B
    // (phase 0) right after text_A (phase 1). The gap holds a tool-result (sA)
    // and a system message (sys); pickRunSeparator must prefer the system
    // message (preference: user-text > system > anything else) and leave the
    // call/result pair foldable.
    const msgs = [
      user("u1"),
      assistantText("tA"),
      toolCall("cA", "ca"),
      toolResult("sA", "ca"),
      { id: "sys", role: "system", contentType: "text", text: "SYS " + "x".repeat(200) },
      reasoning("rB"),
      assistantText("tB"),
    ];
    const w = withdraw(msgs, ["cA", "sA", "sys"]);
    assert.ok(w.withdrawn.has("sys"), "system separator preferred over tool-result");
    assert.ok(!w.withdrawn.has("sA"), "tool-result stays foldable");
    assert.ok(!w.withdrawn.has("cA"), "call stays foldable");
    assert.equal(w.splitRunCount, 1);
    // the surviving view (sys kept, call+result folded) stays legal
    assertLegalAssistantRuns(msgs, new Set(["cA", "sA"]), "system-sep");
  });

  it("withdraws the whole fold when the only separator is itself assistant", () => {
    // [u1, tA, cX, rB, tB] — turn A = [tA, cX], turn B = [rB, tB]. Folding the
    // only in-between message cX (an assistant call) would put reasoning_B
    // right after text_A, and the gap holds nothing but that assistant message,
    // so no separator can be picked. INV3 must withdraw the WHOLE fold (the
    // degradable no-op) rather than emit a merged run. splitRunCount stays 0:
    // a full withdrawal is not a "split", and the no-op carries its own wording.
    const msgs = [
      user("u1"),
      assistantText("tA"),
      toolCall("cX", "cx"),
      reasoning("rB"),
      assistantText("tB"),
    ];
    const w = withdraw(msgs, ["cX"]);
    assert.ok(w.withdrawn.has("cX"), "the un-separable fold is withdrawn whole");
    assert.equal(w.splitRunCount, 0);
  });
});

describe("#9122 turn keys: orphan reasoning runs share a key", () => {
  it("a contiguous orphan reasoning run shares one turn key, distinct from a grouped turn", () => {
    const msgs = [
      user("u1"),
      reasoning("rA1"),
      reasoning("rA2"),
      user("u2"),
      reasoning("rB"),
      assistantText("tB"),
    ];
    const pre = buildIntegrityPre(msgs);
    assert.equal(
      pre.turnKeyById.get("rA1"),
      pre.turnKeyById.get("rA2"),
      "contiguous orphan reasoning shares a run key",
    );
    assert.notEqual(
      pre.turnKeyById.get("rA1"),
      pre.turnKeyById.get("rB"),
      "orphan run and a grouped turn are distinct",
    );
  });
});

describe("#9122 apply level: folding a junction range keeps the turn separated", () => {
  it("folds the call+result, keeps the separator, and the view stays legal", () => {
    const core = createCore();
    const state = createInitialState();
    const messages = [
      user("u1"),
      reasoning("rA"),
      assistantText("tA"),
      toolCall("cA", "ca"),
      toolResult("sA", "ca"),
      user("u2"),
      reasoning("rB"),
      assistantText("tB"),
    ];
    const out = core.processTurn({
      messages,
      state,
      config: config(),
      tokenCount: (t) => Math.ceil(t.length / 4),
    });
    const refs = out.state.messageRefs.byRaw;
    const res = core.applyCompression({
      state: out.state,
      messages,
      config: config(),
      protectedMessageIds: new Set(),
      ranges: [
        { startRef: refs["cA"]!, endRef: refs["u2"]!, summary: "s".repeat(400) },
      ],
    });
    assert.deepEqual(res.result.errors, []);
    assert.equal(res.result.blocksCreated, 1);
    const block = res.state.blocks.find((b) => b.active);
    assert.ok(block);
    const folded = new Set(block.directMessageIds);
    assert.ok(folded.has("cA"), "call folded");
    assert.ok(folded.has("sA"), "result folded");
    assert.ok(!folded.has("u2"), "separator must NOT fold (would merge runs)");
    // post-strip view legality
    assertLegalAssistantRuns(messages, folded, "apply-junction");
  });
});

describe("#9122 property sweep: no fold ever produces an illegal assistant run", () => {
  const shapes: { name: string; msgs: CoreMessage[] }[] = [
    { name: "text+reasoning turns w/ user sep", msgs: [
      user("u1"), reasoning("rA"), assistantText("tA"), toolCall("cA", "ca"), toolResult("sA", "ca"),
      user("u2"), reasoning("rB"), assistantText("tB"),
    ]},
    { name: "text+reasoning turns no sep", msgs: [
      user("u1"), reasoning("rA"), assistantText("tA"), toolCall("cA", "ca"), toolResult("sA", "ca"),
      reasoning("rB"), assistantText("tB"),
    ]},
    { name: "orphan reasoning between turns", msgs: [
      user("u1"), assistantText("tA"), user("u2"), reasoning("rO1"), user("u3"), assistantText("tB"),
    ]},
    { name: "two reasoning runs separated by user", msgs: [
      user("u1"), reasoning("rA"), user("u2"), reasoning("rB"), assistantText("tB"),
    ]},
    { name: "system-message separator", msgs: [
      user("u1"), assistantText("tA"), { id: "sys", role: "user", contentType: "text", text: "SYS " + "x".repeat(50) },
      assistantText("tB"), user("u3"),
    ]},
    { name: "tool-result as only separator", msgs: [
      user("u1"), assistantText("tA"), toolCall("cA", "ca"), toolResult("sA", "ca"), assistantText("tB"), user("u2"),
    ]},
    { name: "three turns", msgs: [
      user("u1"), assistantText("tA"), user("u2"), reasoning("rB"), assistantText("tB"), user("u3"), assistantText("tC"),
    ]},
    { name: "multi-call burst", msgs: [
      user("u1"), toolCall("cA", "ca1"), toolCall("cB", "cb1"), toolResult("sA", "ca1"), toolResult("sB", "cb1"),
      user("u2"), assistantText("tB"),
    ]},
  ];

  for (const { name, msgs } of shapes) {
    it(`legal for every contiguous range — ${name}`, () => {
      const core = createCore();
      let created = 0;
      for (let i = 0; i < msgs.length; i++) {
        for (let j = i; j < msgs.length; j++) {
          const state = createInitialState();
          const out = core.processTurn({
            messages: msgs,
            state,
            config: config(),
            tokenCount: (t) => Math.ceil(t.length / 4),
          });
          const refs = out.state.messageRefs.byRaw;
          const startRef = refs[msgs[i]!.id!];
          const endRef = refs[msgs[j]!.id!];
          if (!startRef || !endRef) continue;
          let res;
          try {
            res = core.applyCompression({
              state: out.state,
              messages: msgs,
              config: config(),
              protectedMessageIds: new Set(),
              ranges: [{ startRef, endRef, summary: "s".repeat(400) }],
            });
          } catch {
            // non-degradable rejections (e.g. most-recent-turn, zone rules)
            // are not folds — nothing to check.
            continue;
          }
          if (res.result.blocksCreated === 0) continue;
          created++;
          const block = res.state.blocks.find((b) => b.active);
          assert.ok(block, `${name} [${msgs[i]!.id}..${msgs[j]!.id}]: a block was created`);
          assertLegalAssistantRuns(
            msgs,
            new Set(block.directMessageIds),
            `${name} [${msgs[i]!.id}..${msgs[j]!.id}]`,
          );
        }
      }
      assert.ok(created > 0, `${name}: expected at least one fold to exercise the invariant`);
    });
  }
});
