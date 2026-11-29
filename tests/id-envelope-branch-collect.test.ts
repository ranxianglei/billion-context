// 2026-11-29 (id-envelope rewrite, PRINCIPLE P2) — client: the COLLECT +
// SEND half. Zero proof: one unprovable entry must never drop the list
// (that all-or-nothing was the churn incident), and the header rides
// every request from the first turn (the P1 gate needs it pre-stamp).
import assert from "node:assert/strict";
import { test } from "node:test";
import * as pfChannel from "../src/agent/pf-channel.js";
import { collectBranchMsgIds } from "../src/agent/branch-collect.js";

let sidSeq = 0;
const sid = () => `sess-client-${++sidSeq}`;

// ------------------------------------------------------------- collection
test("collect: message entries contribute ids in branch order; control/summary/malformed entries are skipped individually", () => {
    const branch = [
        { type: "thinking_level_change", thinkingLevel: "high" },
        { type: "message", id: "u1", message: { role: "user", content: [{ type: "text", text: "hi" }] } },
        { type: "message", id: "a1", message: { role: "assistant", content: [{ type: "text", text: "yo" }] } },
        { type: "compaction", summary: "..." }, // a known walker-bail source — must NOT drop the list
        { type: "message", id: "", message: { role: "user", content: [{ type: "text", text: "x" }] } }, // no id
        { type: "message", message: { role: "user" } }, // id missing
        { type: "message", id: "u2", message: { role: "user", content: [] } }, // invisible on the wire
    ];
    assert.deepEqual(collectBranchMsgIds(branch), ["u1", "a1"]);
});

test("collect: non-array / empty branch ⇒ undefined (honest absence)", () => {
    assert.equal(collectBranchMsgIds(undefined), undefined);
    assert.equal(collectBranchMsgIds("nope"), undefined);
    assert.equal(collectBranchMsgIds([{ type: "label", label: "x" }]), undefined);
});

// ----------------------------------------------------------- capture/emit
test("pfCaptureBranchIds: good ids stored; a failed collection CLEARS (no stale list rides)", () => {
    const s1 = sid(), s2 = sid();
    pfChannel.pfCaptureBranchIds(s1, ["b1", "b2"]);
    pfChannel.pfCaptureBranchIds(s2, ["x"]);
    pfChannel.pfCaptureBranchIds(s2, undefined); // failed recollect
    let h = pfChannel.pfRequestHeaders({ "x-bili-plugin-conversation": s1 });
    assert.equal(h["x-bili-branch-ids"], "b1,b2", "branch header emitted WITHOUT any pf-seq learn (first turn!)");
    h = pfChannel.pfRequestHeaders({ "x-bili-plugin-conversation": s2 });
    assert.equal(h["x-bili-branch-ids"], undefined, "cleared ⇒ honest absence");
    assert.equal(h["x-bili-pf-count"], undefined, "count stays off without a learned seq");
});

test("pfCaptureBranchIds: poison-class ids are DROPPED individually (the list is a pool, never positional)", () => {
    const s = sid();
    pfChannel.pfCaptureBranchIds(s, ["good-1", "acp_summary_poison", "bad id", "good-2", "good-1"]); // dup
    const h = pfChannel.pfRequestHeaders({ "x-bili-plugin-conversation": s });
    assert.equal(h["x-bili-branch-ids"], "good-1,good-2");
});

test("pfRequestHeaders: budget trims the OLDEST ids (fresh ids live at the tail)", () => {
    const s = sid();
    // 4 KiB budget pressure: ids of 128 bytes each; only the tail fits.
    const mk = (n: number) => `id${n}_${"x".repeat(124)}`; // 128 chars
    pfChannel.pfCaptureBranchIds(s, Array.from({ length: 100 }, (_, i) => mk(i)));
    const h = pfChannel.pfRequestHeaders({ "x-bili-plugin-conversation": s });
    const v = h["x-bili-branch-ids"];
    assert.ok(v, "something rides");
    const parts = v!.split(",");
    assert.ok(parts[parts.length - 1]!.endsWith(mk(99)), "the NEWEST id survives the trim");
    assert.ok(!v!.includes(mk(0)), "the OLDEST id was trimmed");
    assert.ok(Buffer.byteLength(v!, "utf8") <= 8192, "budget respected");
});

test("the watermark channel is UNAFFECTED: count+tail ride exactly as before when learned", () => {
    const s = sid();
    pfChannel.pfCaptureIds(s, ["e1", "e2"]);
    pfChannel.pfLearnStamp(
        { "x-bili-plugin-conversation": s },
        200,
        new Headers({ "x-bili-pf-seq": "2" }),
    );
    const h = pfChannel.pfRequestHeaders({ "x-bili-plugin-conversation": s });
    assert.equal(h["x-bili-pf-count"], "2");
    assert.ok(h["x-bili-pf-tail-ids"], "tail form still emitted");
});
