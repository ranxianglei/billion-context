import assert from "node:assert";
import test from "node:test";

process.env.NODE_ENV = "test";

import {
  anthropicToCore,
  coreToAnthropic,
  type AnthropicRequestBody,
  type BiliMessage,
} from "acp-kernel/wire";
import { clientCacheControlsFromSidecars } from "../src/loop/cache-control.ts";

// #8949: a client cache breakpoint (wire `cache_control`) rode a sidecar
// `cacheControls` map keyed by the codec's MINTED message id. On the egress
// plane the codec mints NO id ("" — the retired acp_flow placeholder's role)
// and host ingress stamps every row r<rid>, so the map's "" key never matches
// the stamped r<rid> and coreToAnthropic's get(m.id) misses — the upstream
// received ZERO breakpoints (owner #8949 comment; three-arm experiment:
// plane OFF total=2, plane ON total=0). Worse, every id-less message shares
// the "" key, so the map collapses to one entry (last-write-wins).
//
// Fix: the breakpoint rides the MESSAGE (BiliMessage.cacheControl sidecar, set
// by anthropicToCore) — no key to lose — and the host rebuilds the id-keyed
// map against the OUTBOUND (stamped) ids (clientCacheControlsFromSidecars) so
// pinning + coreToAnthropic see every client breakpoint.

const EPHEMERAL = { type: "ephemeral" };

function body(): AnthropicRequestBody {
  return {
    model: "claude-test",
    messages: [
      { role: "user", content: [{ type: "text", text: "first", cache_control: EPHEMERAL }] },
      { role: "assistant", content: [{ type: "text", text: "second", cache_control: EPHEMERAL }] },
      { role: "user", content: [{ type: "text", text: "third" }] },
    ],
  } as unknown as AnthropicRequestBody;
}

// Faithful model of host ingress stamping: withServerRowId spreads each
// message and replaces its id with r<rid>. The spread keeps the sidecar.
function stamped(msgs: BiliMessage[]): BiliMessage[] {
  return msgs.map((m, i) => ({ ...m, id: `r${i + 1}` }));
}

function countBreakpoints(wire: { content?: unknown }[]): number {
  let n = 0;
  for (const m of wire) {
    const blocks = Array.isArray(m.content) ? m.content : [];
    for (const b of blocks) {
      if (b && typeof b === "object" && (b as { cache_control?: unknown }).cache_control) n++;
    }
  }
  return n;
}

test("#8949: on-plane, the breakpoint rides the message sidecar (codec mints id=\"\")", () => {
  const { msgs, cacheControls } = anthropicToCore(body(), { egressPlaneOn: true });
  assert.equal(msgs.length, 3);
  assert.ok(msgs.every((m) => m.id === ""), "the egress plane mints no id");
  assert.deepEqual(msgs[0]!.cacheControl, EPHEMERAL, "breakpoint rides message 1");
  assert.deepEqual(msgs[1]!.cacheControl, EPHEMERAL, "breakpoint rides message 2");
  assert.equal(msgs[2]!.cacheControl, undefined, "an unmarked message carries no sidecar");
  // The codec map collapses: both breakpoints land on the single "" key.
  assert.equal(cacheControls.size, 1, "the collapsed map holds one \"\" key");
});

test("#8949: the rebuilt map (outbound ids) restores EVERY breakpoint — the fix", () => {
  const { msgs } = anthropicToCore(body(), { egressPlaneOn: true });
  const sm = stamped(msgs);
  const controls = clientCacheControlsFromSidecars(sm);
  assert.deepEqual(controls.get("r1"), EPHEMERAL);
  assert.deepEqual(controls.get("r2"), EPHEMERAL);
  assert.equal(controls.size, 2, "per-message — no collapse");
  const wire = coreToAnthropic(sm, controls);
  assert.equal(countBreakpoints(wire), 2, "both breakpoints reach the wire");
});

test("#8949 regression pin: the codec's collapsed map drops every breakpoint (the old bug)", () => {
  const { msgs, cacheControls } = anthropicToCore(body(), { egressPlaneOn: true });
  const sm = stamped(msgs);
  const wire = coreToAnthropic(sm, cacheControls);
  assert.equal(
    countBreakpoints(wire),
    0,
    "a map keyed by \"\" never matches r<rid> — zero breakpoints (pre-fix behaviour)",
  );
});

test("#8949: off-plane is unchanged (h_ ids; the map still matches)", () => {
  const { msgs, cacheControls } = anthropicToCore(body(), { egressPlaneOn: false });
  assert.ok(msgs.every((m) => m.id.startsWith("h_")), "off-plane mints h_ content hashes");
  assert.deepEqual(msgs[0]!.cacheControl, EPHEMERAL, "the sidecar rides off-plane too");
  const wire = coreToAnthropic(msgs, cacheControls);
  assert.equal(countBreakpoints(wire), 2, "off-plane the map (keyed by h_) matches — breakpoints preserved as before");
});
