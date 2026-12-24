// #9235 (owner ruling 2026-12-24): the egress plane never emergency-truncates.
// Truncation rewrites mid-history bytes — a prefix-cache breaker — and on the
// egress plane reclaim is fold's job; the node stays for non-egress planes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createCore, defaultConfig } from "../src/index.js";
import { createInitialState } from "../src/state.js";
import type { CoreMessage } from "../src/types.js";

const BIG = "alpha-beta ".repeat(4000); // ~48k chars, well past prefix+suffix
const tiny = (t: string): CoreMessage[] => [
  { id: `raw-${t}`, role: "user", contentType: "text", text: "hi " + t },
  { id: `raw-${t}-a`, role: "assistant", contentType: "text", text: "ok " + t },
];

function hist(): CoreMessage[] {
  return [
    ...tiny("warm"),
    { id: "raw-big", role: "user", contentType: "text", text: BIG },
    ...tiny("tail1"),
    ...tiny("tail2"),
  ];
}

const WINDOW = 100_000;
const cfg = (egressPlaneOn?: boolean) => ({
  ...defaultConfig(WINDOW),
  ...(egressPlaneOn === undefined ? {} : { egressPlaneOn }),
});

// The egress lane stamps every row's rid (CoreMessage.ledgerSeq) before the
// kernel sees it (#9029: the flow-table rid is the sole numbering authority),
// so the on-plane fixtures must carry stamps too.
const stamped = (): CoreMessage[] => hist().map((m, i) => ({ ...m, ledgerSeq: i + 1 }));

test("pin: non-egress plane — a 96% turn still clips and latches (unchanged)", () => {
  const core = createCore(cfg());
  const t1 = core.processTurn({
    messages: hist(),
    state: createInitialState(),
    config: cfg(),
    tokenCount: 96_000,
    renderTags: "none",
  });
  const clipped = t1.messages.find((m) => m.id === "raw-big")!.text!;
  assert.ok(clipped.includes("[truncated for context space]"), "the node clips off-plane");
  assert.ok(t1.state.emergencyTruncateLatch?.length, "the clip is latched");
});

test("pin: egress plane ON — a 96% turn clips nothing and latches nothing", () => {
  const core = createCore(cfg(true));
  const messages = stamped();
  const t1 = core.processTurn({
    messages,
    state: createInitialState(),
    config: cfg(true),
    tokenCount: 96_000,
    renderTags: "none",
  });
  // The plane renders the rid acp tag onto stamped rows (standard #9160
  // rendering); what must NOT happen is a clip: the full body survives and no
  // truncation marker appears.
  const body2 = t1.messages.find((m) => m.id === "raw-big")!.text!;
  assert.ok(body2.includes(BIG), "the egress plane never clips message bytes");
  assert.ok(!body2.includes("[truncated for context space]"), "no truncation marker on the plane");
  assert.ok(!t1.state.emergencyTruncateLatch?.length, "no latch is ever created on the plane");
});

test("pin: egress plane ON — the incremental pass also clips nothing", () => {
  const core = createCore(cfg(true));
  const tail = stamped();
  const t1 = core.processTurnIncremental({
    messages: tail,
    ledgerView: tail,
    state: createInitialState(),
    config: cfg(true),
    tokenCount: 96_000,
    tokenCountSource: "usage",
  });
  const body3 = t1.messages.find((m) => m.id === "raw-big")!.text!;
  assert.ok(body3.includes(BIG), "the incremental pass never clips on the plane either");
  assert.ok(!body3.includes("[truncated for context space]"), "no truncation marker on the incremental plane");
});

test("pin: threshold boundary — usage at the 0.95 watermark clips, one token below does not (off-plane)", () => {
  const core = createCore(cfg());
  const at = core.processTurn({
    messages: hist(),
    state: createInitialState(),
    config: cfg(),
    tokenCount: 95_000,
    renderTags: "none",
  });
  assert.ok(
    at.messages.find((m) => m.id === "raw-big")!.text!.includes("[truncated for context space]"),
    "usage == threshold (0.95) still clips",
  );
  const below = core.processTurn({
    messages: hist(),
    state: createInitialState(),
    config: cfg(),
    tokenCount: 94_999,
    renderTags: "none",
  });
  assert.ok(
    !below.messages.find((m) => m.id === "raw-big")!.text!.includes("[truncated for context space]"),
    "one token below the watermark does not clip",
  );
});

test("pin: egress plane ON — a stored (pre-upgrade) latch is neither replayed nor rewritten", () => {
  const core = createCore(cfg());
  // Turn 1 (off-plane): the node clips and latches — the pre-upgrade state a
  // long-running session carries into the upgrade.
  const t1 = core.processTurn({
    messages: hist(),
    state: createInitialState(),
    config: cfg(),
    tokenCount: 96_000,
    renderTags: "none",
  });
  assert.ok(t1.state.emergencyTruncateLatch?.length, "off-plane seeds the latch");
  // Turn 2 (on-plane, same state + full-byte input): the gate skips the node —
  // the stored latch is inert: full bytes out, no marker, latch untouched.
  const t2 = core.processTurn({
    messages: hist(),
    state: t1.state,
    config: cfg(true),
    tokenCount: 96_000,
    renderTags: "none",
  });
  const body = t2.messages.find((m) => m.id === "raw-big")!.text!;
  assert.ok(body.includes(BIG), "a stored latch is never replayed on the plane");
  assert.ok(!body.includes("[truncated for context space]"), "no replay marker on the plane");
  assert.deepEqual(
    t2.state.emergencyTruncateLatch,
    t1.state.emergencyTruncateLatch,
    "the stored latch is neither rewritten nor retired on the plane",
  );
  // Contrast (off-plane, same state + input): the latch replays — the clip
  // re-applies byte-identically (the #3939 stabilization).
  const t2b = core.processTurn({
    messages: hist(),
    state: t1.state,
    config: cfg(),
    tokenCount: 96_000,
    renderTags: "none",
  });
  assert.ok(
    t2b.messages.find((m) => m.id === "raw-big")!.text!.includes("[truncated for context space]"),
    "off-plane replays the stored latch (contrast)",
  );
});

test("pin: emergencyTruncateDisabled gates the node WITHOUT arming the tripwires (the round-2 lever)", () => {
  const core = createCore(cfg());
  // A pre-upgrade log row: an h_ id, no ledgerSeq — exactly what the round-2
  // re-render may carry. Arming egressPlaneOn here would #8797-throw (the
  // contrast below); emergencyTruncateDisabled skips the node and keeps the
  // tripwires dormant.
  const legacy = (): CoreMessage[] => [
    { id: "h_0123456789abcdef", role: "user", contentType: "text", text: BIG },
    { id: "raw-t1", role: "user", contentType: "text", text: "hi t1" },
    { id: "raw-t2", role: "user", contentType: "text", text: "hi t2" },
  ];
  const t1 = core.processTurn({
    messages: legacy(),
    state: createInitialState(),
    config: { ...cfg(), emergencyTruncateDisabled: true },
    tokenCount: 96_000,
    renderTags: "none",
  });
  assert.ok(
    t1.messages.find((m) => m.id === "h_0123456789abcdef")!.text!.includes(BIG),
    "the node stays gated",
  );
  assert.ok(
    !t1.messages.some((m) => m.text?.includes("[truncated for context space]")),
    "no clip anywhere",
  );
  assert.ok(!t1.state.emergencyTruncateLatch?.length, "no latch is created");
  assert.throws(
    () =>
      core.processTurn({
        messages: legacy(),
        state: createInitialState(),
        config: cfg(true),
        tokenCount: 96_000,
        renderTags: "none",
      }),
    /h_|content hash|egress plane/i,
    "arming egressPlaneOn on the same feed is what the round-2 path cannot do (#8797)",
  );
});
