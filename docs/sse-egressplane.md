# The SSE egress plane — protocol adapters for streaming egress (design)

> **Status: DRAFT design** (2026-12-07). This consolidates the "SSE egress plane"
> discussion into one reviewable spec: what the inbound and outbound SSE
> adapters are, how they fold into the egress op log, how compression works on
> a *stateful* upstream (reforge/fork), how the two target protocols
> (Anthropic Message Threads, Google Interactions) plug in, and the test / gate
> strategy. Owner decision (2026-12-07): **Google Interactions only** — the
> cloudcode/CCPA path is out of scope for this work.
>
> Companion docs: [`egress-plane.md`](./egress-plane.md) (the op-log plane this
> folds into), [`envelope`](../src/server/envelope.ts) (the body-level id
> protocol — **not** SSE, see §2), `AGENTS.md` KDD "Envelope (x_bili_env)".

## 1. The problem, in one paragraph

bili already relays SSE responses and already has a complete **body-level**
incremental id protocol (the envelope, `x_bili_env`). What it does **not** have
is a *streaming protocol adapter*: a way to speak a stateful incremental wire
protocol on the client leg (accept `thread: continue` / Interactions
`previous_interaction_id`) **and** on the upstream leg (drive a stateful
server's incremental API). Two such protocols exist and are the target:

- **Anthropic Message Threads** (`anthropic-beta: message-threads-2026-08-12`):
  `thread: {type:"create"}` sends full history once (server holds it, ~5 min–1 h
  ephemeral); `thread: {type:"continue", previous_message_id}` sends only the
  new messages. Body-level request; SSE response.
- **Google Interactions** (`google3/third_party/gemini/api/interactions/...`):
  server-state interactions; `previous_interaction_id` chains them; the client
  leg is real **SSE / gRPC bidi** (`InteractionService.CreateInteractionStream`
  → `ServerEventBatch`), with `store=false` stateless mode and a first-class
  **fork** (`forked_interaction` at step boundaries).

Both share **one pattern** — *incremental forward while under budget; on
compression, start a fresh upstream conversation carrying the folded history* —
and differ only in which client and which server speak them. That pattern is the
whole design; everything below is how it lands in bili without touching the
kernel.

## 2. Vocabulary (kill the ambiguity first)

| Name | What it actually is | SSE? | In scope? |
|---|---|---|---|
| **envelope** (`x_bili_env`, #7978) | body-level incremental **id** protocol: `{v:1, cmd:"create"\|"append", anchorId?, entries:[{id,msg}]}` + `x-bili-ack` / `x-bili-env-fault` | **No** — JSON-over-HTTP body | the *id* foundation we reuse (§6) |
| **SSE relay** | bili already forwards `text/event-stream` responses byte-faithfully today | response leg only | already done; reused |
| **threads lane** (#2926) | Anthropic threads mirror/budget/reforge — **bypasses the egress op log** (§4) | no (body request) | being folded in |
| **SSE egress plane** (this doc) | inbound + outbound **streaming protocol adapters** that fold stateful-incremental turns into the egress op log | **yes** | the work |

So "the SSE base exists" is true twice over: the *relay* exists, and the *id
protocol* (envelope) exists. What does not exist is the *adapter* that speaks a
stateful incremental protocol end-to-end and records it in the op log.

## 3. Target architecture (three pieces, kernel untouched)

```
            inbound adapter                     outbound adapter
 client ──►  (threads / Interactions  ──► core ──►  (Interactions SSE /
 (SSE)        session → bili core)     (protocol-   threads → upstream
              ▲                        agnostic)    server, SSE)
              │                                               ▲
        egress op log  ◄──────── recordEgressTurn ────────  relay SSE back
        (authority, #7439)                                  to the client
```

1. **Inbound adapter** — a per-protocol translator that turns the client's
   stateful-incremental request into bili's protocol-agnostic `core`
   (`BiliMessage[]`) + records the turn in the egress op log. This is where a
   `thread: continue` / `previous_interaction_id` request is reconstructed into
   the full live view (mirrored from the session's own log, §6).
2. **Outbound adapter (SSE client)** — bili → upstream. For a stateful upstream
   (Interactions) it drives the upstream's incremental API and relays the
   upstream SSE back to the client. For the client leg it is the same SSE relay
   bili already does.
3. **egress op-log integration** — both adapters call the **same**
   `recordEgressTurn` / authority seam the envelope lane already uses
   (ruling 7439-5). The kernel sees `core` only; it never learns which wire
   protocol carried the turn.

**Why the kernel does not change:** `prepare-*` are already per-protocol
adapters producing `core`; `recordEgressTurn` diffs the outbound view (it is
*already* incremental-friendly — a full-resend client just produces a sparse
diff); the fold/compression engine operates on `core`. The new work is entirely
in the adapter layer + the arming rule (§7).

## 3.1 Compression on a stateful upstream — reforge / fork (the owner's rule)

> **不压缩的时候增量转发,压缩的时候 create。** (owner, repeated — this is the
> settled rule.)

A stateful upstream holds history server-side and gives you **no way to mutate
it**. So when the live view crosses the window and the kernel folds, bili
**cannot rewrite the upstream's stored history**. The clean path, confirmed
independently by the Interactions proto/threads-lane analysis:

- **Under budget → incremental passthrough.** Forward the client's delta as-is;
  mirror it into the session's op log; no fold. Byte-faithful; compression
  yields (threads-lane's existing "passthrough" posture).
- **Over budget → fork / reforge.** Do **not** touch the old upstream
  conversation. Open a **fresh** one (a new `thread: create`, or a new
  Interactions interaction forked via `forked_interaction` / `initial_steps`)
  whose opening payload is `[folded-prefix summary … verbatim tail ring … the
  client's new delta]`. Because the **message-id chain *is* the conversation
  identity** on these wires, the client's next `continue` (echoing the new tail
  id) lands in the fresh conversation with **zero redirect**.
- **Never** attempt an in-place rewrite of a live server-state interaction —
  the upstream's `seq_nums` / `event_ids` / `continuation_tokens` desync and the
  turn fails.

This is exactly what `threads-lane.ts` already does for Anthropic (reforge →
fresh `create`), and exactly what the Interactions `forked_interaction` field
exists for. The SSE egress plane generalizes it: **reforge is the universal
compression primitive for stateful upstreams.**

## 4. Current state — three disconnected pieces (the gap)

| piece | wire | speaks eg op log? | compression | status |
|---|---|---|---|---|
| **envelope** (`x_bili_env`) | body, pluginMode | **yes** (authority seam, 7439-5) | yes (kernel) | shipped, gated `egressPlane && pluginEnvelope` |
| **threads lane** (#2926) | body, `!pluginMode` | **no** — own `session_ext` mirror `threads:mirror:*`, bypasses op log | **reforge only, rollout `anthropicThreadsReforge` default OFF**; otherwise bili **declines** the threads beta to force full-history (#2701) | shipped, disconnected |
| **Interactions** | SSE / gRPC bidi | **does not exist** | n/a | greenfield |

Two concrete code facts anchor the gap:

- `prepare-anthropic.ts:137` `if (!pluginMode && isThreadsBody(parsed))` →
  `:168 return prepared` — an **early return placed before** the egress-authority
  block (`:379–399`). A threads turn therefore never reaches `recordEgressTurn`.
- `handle.ts:3796 / :3815` gate the kernel `modelRound` on
  `!prepared.threadsLane` — a threads turn is kept **out of the compression
  loop** entirely.

So today the envelope lane is eg-integrated but body-only; the threads lane is
incremental but eg-disconnected; Interactions is absent. **The SSE egress plane
is the work of converging these into one eg-recorded, kernel-agnostic adapter
layer.**

## 5. The two target protocols

### 5.1 Anthropic Message Threads (client + server leg)

- Request: `thread: {type:"create"}` (full history once) /
  `thread: {type:"continue", previous_message_id}` (delta only). System/tools
  omitted on `continue`.
- Server state: **ephemeral** (~5 min, max 1 h), in-memory, **never persisted**,
  no list/read/delete API, append-only, each id continuable **once**, ≤4 cache
  breakpoints, fixed-field fingerprinting. A 404 `thread_not_found` ⇒ the client
  replays full history as a fresh `create` (client is always the source of
  truth). **Implication:** the mirror/op-log is the only durable budget
  authority — never depend on upstream state persistence (this is already
  threads-lane's "mirror is the only local truth" posture).
- Response: SSE (`message_start` → `content_block_*` → `message_delta` →
  `message_stop`).

### 5.2 Google Interactions (server leg; client leg is the adapter's input)

- **Stateful by default** (`store=true`; paid 55 d / free 1 d retention).
  Client-chained via `previous_interaction_id` (history only — tools/system/
  generation_config are interaction-scoped, resent every turn).
- **Stateless mode**: `store=false` + resend all `steps` (`initial_steps` /
  `inputs` / `step_list`); incompatible with `background=true` and
  `previous_interaction_id`.
- **Fork is first-class**: `forked_interaction = 29
  [InteractionReference{interaction_id, step_filter{max_step_index}}]` — fork
  server state at a step boundary. **This is the reforge primitive for
  Interactions.**
- **Identity — owner ruling 2026-12-07: bili mints NOTHING.** The
  `interaction_id` is **proposed by the original client**, not by bili. bili
  passes the client's proposed id through byte-exact; it never invents, replaces,
  or re-derives a conversation/message identity. The upstream server mints its
  own authoritative ids (interaction id `v1_…`, 8-char tool-call ids, per-call
  **`signature`** bytes that bind a tool call/result to the model turn —
  rewriting a signed step invalidates it). Steps have **no global id**
  (positional index). Resume/replay identity = per-event `seq_num` (int64) +
  `event_id` (SSE `id:` / `Last-Event-ID`). `continuation_token` (field 66,
  bytes) is opaque, bound to the upstream interaction, passed through byte-exact
  (status `REQUIRES_CONTINUATION=17`). **Consequence for arming (§7):** the
  "reliable incremental identity" a non-plugin client carries is the
  **client-proposed id chain**, forwarded as-is — bili's job is to *observe and
  record* it, not to mint it.
- **Wire**: two surfaces, one protocol — public REST+SSE
  (`POST /v1beta/interactions`, SSE event names per `sse_events.proto`) and
  gRPC/Connect bidi (`CreateInteractionBidiStream(ClientEventBatch)` →
  `ServerEventBatch`) with client-event-batch framing, `seq_num` flow control,
  and a server→client Payload bus (also carries hooks / function invocations /
  elicitation requests). **Owner decision: Interactions only.**
- **Append primitive exists**: `InputEvent` (Payload field 207) with
  `InputDeliveryMode{QUEUE,IMMEDIATE,SILENT,BLOCKING}` + `InputCommitEvent`
  (208).

> **Field-level detail** (full field tables, event sequences, enums, and the 6
> flagged runtime-uncertainties) lives in the research artifact
> `interactions-api-spec.md` (this workspace) and the proto dump; not repeated
> here. The **one** field whose behavior is unverified from static analysis:
> whether the upstream **honors a client-proposed `interaction_id`**
> (`CreateInteractionEvent.interaction_id=22`). Flagged in §9.

## 6. How it folds into the egress op log (the integration)

The whole point is that these turns become **first-class egress sessions**, not a
parallel mirror. The mechanism already exists — it is the envelope's
authority seam (ruling 7439-5):

1. **Inbound adapter reconstructs the live view.** A `continue` /
   `previous_interaction_id` request carries only the delta; the adapter
   reconstructs the full live `core` by replaying the session's **own op-log
   frontier** (`egress_state` materialized view, #7773) + the new tail — the
   *same* "table view + new tail" the kernel already uses on an armed session
   (#8312). The client's delta is **evidence, not authority** (§1 of
   egress-plane.md): it feeds stage-0 / the pin channel, it never writes the log
   directly.
2. **Identity = the message-id chain.** These wires key conversation identity on
   the message-id chain (§3.1). The adapter maps each wire element to an op-log
   row via the **msgid pin channel** (`envelopePinHandoff`, the same path the
   envelope uses) so the op log's `rid`/`msgid` coordinates stay the authority.
   The envelope's `validateMsgIds` rules (no dupes, no `acp_summary_`/`x`
   prefix, ≤512 chars) apply unchanged.
3. **`recordEgressTurn` records the turn** (prepare-time diff → `I`/`D`/`U`
   rows + materialized state, #8312 one-transaction fold). No new storage.
4. **Budget / fold decision** is computed over the **op-log view** (server
   authority, ruling 7439-3), never over the client's resent bytes — so a
   stateful-incremental client **cannot steer compression** by rewriting its
   delta (the #2092 contract, now enforced by construction on these wires too).
5. **Outbound view is served from the op log** (byte-identical by construction),
   then the outbound adapter renders it onto the upstream wire (fork/create when
   folding; passthrough delta when not).

**Net (owner ruling 2026-12-07):** the **existing** threads lane and its private
`session_ext` mirror are **left exactly as they are** — not retired, not
migrated. The SSE egress plane is a **new, parallel path** that records into the
op log. The two **coexist and do not interfere**: a session runs the old
mirror path *or* the new eg path, selected by the eg gate (§7). When eg is on,
the new path carries the turn; when off, the old path is unchanged. One
authority (the op log) for the new path; the old mirror stays the old path's
authority.

## 7. The arming rule (the hard prerequisite — #8400)

`egressAuthorityArmed` (`src/server/egress-lane-io.ts:140`) is today:

```
egressPlaneGateOn() && pluginMode && pinned && !sideRequest
```

A stateful-incremental client (threads, Interactions) does **not** send
`x-bili-plugin`, so `pluginMode=false` ⇒ **never armed** ⇒ its turns are
record-only mirror, zero egress benefit. This is the #8400 wiring gap, and it is
a **prerequisite** for the SSE egress plane, not a side effect.

**Owner ruling 2026-12-07 — option (b): broaden the rule to**

```
egressPlaneGateOn() && (pluginMode || reliableIncrementalIdentity) && pinned && !sideRequest
```

Arm when the turn carries a *reliable incremental identity* even without
`x-bili-plugin`. This is the cleaner expression of #8400's intent and it matches
the identity ruling (§5.2): the reliable identity is the **client-proposed id
chain** (the `interaction_id` / message-id chain the original client proposes),
forwarded byte-exact — **bili mints nothing**, it observes and records the
client's own identity. `pinned` still means "the msgid pin succeeded for this
turn" (the adapter pins the client-proposed chain via the same `envelopePinHandoff`
path), so an unpinned turn stays record-only.

**Reliability gate:** a *positional* id (step index) is only "reliable" if the
source is **append-only** (a full rewrite silently shifts positions). For
threads/Interactions the identity is the **client-proposed id chain** (stable,
not positional), so (b) is sound for these wires **by construction**. The agy
harvest lane (#8399) is the one case whose id is positional
(`agy-step-<step_index>`) — it must **not** be armed by (b) until a logged-in
measurement confirms its transcript is append-only. `reliableIncrementalIdentity`
is therefore a flag the **adapter** sets (true for threads/Interactions chains,
false/absent for the positional-harvest lane), not something the seam infers.

## 8. Delivery — ONE PR (owner ruling 2026-12-07)

> **Owner ruling: one PR, not phased.** Everything below lands together in a
> single branch/PR; the kernel is untouched. (An earlier draft of this doc
> proposed P0–P3 across 3–5 PRs; the owner overrode that — "一个大pr 不要拆分
> 一口气全部搞完".) The pieces are still described separately below because they
> are separate *code* concerns, but they ship as one reviewable unit.

- **Arming rule (§7).** Broaden `egressAuthorityArmed` to
  `pluginMode || reliableIncrementalIdentity`; the adapter sets the flag. No
  behavior change for existing plugin/envelope sessions.
- **Inbound adapter framework + Anthropic threads.** A new eg-recording inbound
  adapter for threads turns. **The existing `threads-lane` mirror is left
  untouched** (§6 net): the new path is parallel, selected by the eg gate.
  Reforge-on-fold (§3.1) behind the existing `anthropicThreadsReforge` rollout.
- **Outbound SSE client (Interactions).** Drive
  `InteractionService.CreateInteractionStream`; relay upstream SSE to the
  client; `store=false` stateless path **and** `previous_interaction_id` /
  `forked_interaction` stateful path; byte-exact `continuation_token`
  passthrough; **client-proposed `interaction_id` forwarded, bili mints nothing**
  (§5.2); reforge via `forked_interaction`/`initial_steps`.
- **Interactions inbound adapter.** Accept `previous_interaction_id`-chained
  client turns; record in eg; add the Interactions lane to the gate matrix
  (`gate-reports/matrix/axes.json`).
- **Mock stateful upstream + tests (§9).** Fully local, no real account.

**Explicitly out of scope:** the cloudcode/CCPA path (owner: Interactions only);
the positional-harvest arming gate (§7, blocked on measurement); any kernel
change; retiring/migrating the existing threads mirror.

## 9. Test + gate strategy

The hard part of testing a stateful-incremental protocol is that you need a
**stateful upstream** to talk to. Plan (owner suggested "find or write an SSE
server that converts to a generic protocol like OpenAI"):

- **Mock stateful upstream (build this).** A small server that implements the
  **threads** request shape (`thread: create/continue`, 404
  `thread_not_found`) and/or the **Interactions** shape
  (`previous_interaction_id`, `forked_interaction`, `store`, SSE
  `ServerEventBatch`), backed by an in-memory store, and **translates to a
  generic protocol** (OpenAI-compatible) for the actual model call. This lets the
  whole suite run **fully local, no real account**, deterministically.
  - Threads mock: must reproduce the *once-continuable* + *404 replay* +
    *ephemeral expiry* behaviors, because those are exactly the edges the
    adapter's fail-open path depends on.
  - Interactions mock: must reproduce `seq_num`/`event_id` resume,
    `continuation_token` passthrough, and `forked_interaction`.
- **Real-upstream smoke (optional, gated).** One logged-in measurement run per
  protocol to confirm the two static-analysis uncertainties (§5.2 interaction_id
  honoring; agy transcript append-only). Not a gate dependency.
- **bili gate.** This PR runs the repo's `gate:local`
  (`scripts/release-gate-local.mjs`) + the relevant gate lanes; the new lane is
  added to `gate-reports/matrix/axes.json` in this same PR. Private deps stay in
  `~/system/release-gate-local.md` / `~/system/bili-gate.json` (rule 7/14) —
  **never** in the repo.
- **Invariant tests.** The egress structural invariants (7773 §6: flow
  append-only, state==live view, rid addressing) must hold for the new lanes —
  add cases to `tests/egress-invariants-7773.test.ts`.

## 10. Resolved decisions (owner ruling 2026-12-07)

1. **Arming rule** — **(b)**: `pluginMode || reliableIncrementalIdentity` (§7).
   The adapter sets the flag; the positional-harvest lane stays un-armed pending
   the append-only measurement.
2. **Identity** — **bili mints nothing.** `interaction_id` is proposed by the
   original client and forwarded byte-exact (§5.2). The "reliable incremental
   identity" is the client's own id chain, observed and recorded, never invented.
3. **Threads mirror** — **kept as-is.** The existing `session_ext`
   `threads:mirror:*` lane is not retired or migrated; the eg path is parallel
   and eg-gate-selected (§6). The two coexist and do not interfere.
4. **Delivery** — **one PR**, not phased (§8).

## 11. What is explicitly *not* changing

- **The kernel** (fold/compression engine) — sees `core` only.
- **`recordEgressTurn` / op-log storage** — reused as-is (#8312/#7773).
- **The envelope id protocol** — reused as the pin channel (§6), unchanged.
- **The SSE relay** — reused for the response leg.
- **cloudcode/CCPA** — out of scope (Interactions only).

## 12. Claude Message-Threads lane — as built (2026-12-08, #8401 follow-up)

> §5.1 designed the Anthropic Message-Threads protocol, §8 planned its inbound
> adapter, §9 planned a threads mock translated to a generic protocol. This
> section records what actually shipped. The lane is **implemented and
> real-model validated**; the kernel is untouched (it consumes
> `acp-kernel/wire`'s `anthropicToCore` / `extractSystem` read-only).

### 12.1 What it is

The lane puts **Anthropic Message-Threads-beta traffic** — requests carrying
`thread: { type: "create" }` (turn 1) or `thread: { type: "continue",
previous_message_id }` (turn 2+) — onto the egress op-log plane, so a stateful
Anthropic client gets bili compression + replay exactly like the Interactions
lane (§5.2) does. It is selected **only** when `egressPlaneGateOn()` is on; with
the gate off the request falls through to the untouched `prepareAnthropic`
threads mirror (#2926, §6 net). No new config knob is introduced — the lane
rides the existing `egressPlane` gate (§8).

### 12.2 Request path — dispatch + detection

`src/server/handle.ts` dispatches, ahead of the generic `protocol ===
"anthropic"` branch:

```ts
: protocol === "anthropic" && egressPlaneGateOn() && isThreadsBody(work)
    ? await prepareClaudeEgress(work as AnthropicRequestBody, …)
```

- **Detection** reuses `isThreadsBody` (`src/server/threads-lane.ts`) — the same
  predicate the legacy mirror uses; it and `isInteractionsRequest` are mutually
  exclusive (a body carries either `thread:{type}` or Interactions
  `steps`/`inputs`, never both), so the two lanes cannot both claim a request.
- The **threads-beta decline** (§12.6) still short-circuits a threads request
  that carries bili's own MCP tools / plugin register, before dispatch,
  independent of the eg gate.
- `src/server/prepare-claude-egress.ts` and `prepare-interactions.ts` are thin
  lane wrappers over ONE shared orchestration (`runSseEgressPrepare`,
  `src/server/sse-egress/prepare-turn.ts`): convert → reconstruct → arm →
  `core.processTurn` → strip summaries → `recordEgressTurnSafely`. The lanes
  differ only in their wire converter, `stream` flag, `protocol`, and lane
  discriminator — the orchestration is not duplicated.

### 12.3 Request conversion + inbound reconstruct (reused, not re-implemented)

- **Conversion** uses the kernel converters directly: `anthropicToCore(parsed)`
  → `core` messages, `extractSystem(parsed.system)` → the system text. Nothing
  protocol-specific is re-written in `src/`.
- **Inbound** reuses the protocol-agnostic `resolveSseEgressTurn` /
  `reconstructLiveView` (`src/server/sse-egress/inbound.ts`): the live view is
  the op-log base replayed forward plus the client's fresh tail. The egress
  authority is armed with `reliableIncrementalIdentity: true` — the reliable
  base is the **session-scoped op log**, not the client's `previous_message_id`
  chain (the lane does not consume it; see §12.5). `swappedCore` (a fold the op
  log already holds) is adopted as the full view.

### 12.4 Prepared discriminators + response capture (new)

`Prepared` gains two optional discriminators (`src/server.ts`):
`claudeEgressLane?: boolean` and `claudeSystemText?: string`, parallel to the
Interactions pair. `protocol` is the honest `"anthropic"` (the body and the
upstream are both Anthropic), `stream = parsed.stream === true`, and
`compressInjected: false` so the request is forwarded as-is (re-serialized JSON,
§12.5) and the response leg is captured rather than rewritten.

The response leg is captured in `src/server/relay.ts` by tee-ing the upstream
SSE stream: the client branch is piped through byte-exact while the capture
branch is drained by `captureClaudeResponse` (`src/server/sse-egress/claude.ts`):

- `parseClaudeStream` walks the Anthropic SSE event stream (`message_start` →
  `content_block_start` → `content_block_delta` → `content_block_stop` →
  `message_delta` → `message_stop`);
- `reconstructClaudeMessage` folds the `text_delta` fragments into a single
  assistant `BiliMessage` (id via `deriveCanonicalMessageId`, §12.5 fidelity);
- the message is appended to the op log with `recordEgressTurnSafely`, fully
  **fail-open** (a capture error logs a warning and never touches the client
  response).

`captureClaudeResponse` and `captureInteractionsResponse` share one skeleton —
`captureEgressResponse` (`src/server/sse-egress/capture.ts`: tee → drain →
fold → record → fail-open) — so the two lanes differ only in their protocol
parser. `reconstructClaudeMessage` is text-only for now (§12.7).

### 12.5 Identity fidelity

Per §10.2 ("bili mints nothing"): bili **invents no identity** — recorded message
ids are content-derived (`deriveCanonicalMessageId`), deterministic from the
message's own text and stable across turns, so `reconstructLiveView`'s id-dedup
converges and replaying the op log reproduces the same recorded ids. The lane's
reliable base is the **session-scoped op log** (live view = op-log base ++ client
tail), **not** the client's `previous_message_id` chain — the lane does not
consume `previous_message_id`, and it does not record the upstream
`message_start` id either. Consequence: if a captured turn is ever lost (e.g. a
fail-open capture error), the divergence is not detected today; closing that gap
is part of the reforge/fold follow-up (§12.8), which will reconcile the op log
against the client's chain.

The request is forwarded **as-is** — `JSON.stringify(parsed)` (semantically
identical to the client's payload; `stream` + `compressInjected: false` leave the
body untouched) — and the response is piped to the client **byte-exact**. This
matches the Interactions lane's posture.

### 12.6 Threads-beta decline interaction

The legacy decline (a threads request that also declares bili's MCP tools /
plugin register is answered `400 thread_unsupported_request`) fires **before**
dispatch and is independent of the eg gate. So a pure Message-Threads client
(reaches this lane) and a Claude-Code-with-bili-tools client (declined) can never
collide; the lane only ever sees the former.

### 12.7 Gate + tests + real-model evidence

- **Gate bridge** — `scripts/claude-sse-bridge.ts` is the threads mock §9
  called for: an Anthropic Messages SSE frontend (`/v1/messages`,
  `thread:create`/`continue`) translated to an OpenAI `/v1/chat/completions`
  backend, reusing `anthropicToCore` / `coreToOpenai` / `extractSystem`. It keeps
  a per-`message.id` chain so `continue` turns append to the prior history.
- **Gate matrix** — a `claude-threads` host (axes v5, tier ext1, ingress wire
  `AM`, config `CB` only) lands in `gate-reports/matrix/axes.json`; the two
  non-NA cells are `claude-threads-AM-AM-S0-CB` and `claude-threads-AM-AM-S4-CB`
  (off-diagonal cells are excluded by NA3, §`na-rules`). `selftest` count locks
  and the cell-id grammar were extended in the same commit.
- **Unit tests** — `tests/sse-egress-claude.test.ts` (+ `tests/helpers/claude-mock.ts`,
  a local Anthropic SSE upstream) covers detection in **both directions**
  (threads vs legacy-anthropic / Interactions / OpenAI / junk), the frame
  parser, message reconstruction, end-to-end capture (record a request turn,
  drain the mock, assert one assistant row lands in the op log), split-reply
  folding, fail-open, and request conversion. The Interactions suites
  (`tests/sse-egress*.test.ts`) still pass after the shared-capture refactor
  (plus one added framer regression test).
- **Real-model run** — five stateful turns through `bili → bridge → sglang`
  completed (`stop_reason: end_turn`, context-coherent); the op log recorded the
  request turns plus the five captured assistant replies, fired preflight
  compression (`acp_summary` carriers) and re-folded on later turns, and the
  forwarded request matched the client's payload (`inbound == outbound` bytes per
  turn; the body is re-serialized JSON, §12.5).

### 12.8 Limits / follow-ups (same posture as Interactions)

- **Text-only capture** — `reconstructClaudeMessage` folds `text_delta` only;
  `input_json_delta` (tool calls) and `thinking_delta` are not yet folded into
  the recorded reply.
- **Reforge / fold-on-response** — compression against a *stateful* upstream
  (§3.1) is not wired for this lane yet; today the lane records and replays from
  the op log, and reforge-on-fold remains the rollout-gated follow-up it is for
  Interactions.
- **Non-stream requests** — a `stream: false` threads request is recorded on the
  request side only (no response capture leg).
- **Delta-only forwards trip the invariant judge (known noise)** — on every
  `continue` turn the judge logs `I1 violation: mid-history-rewrite/drop @0`
  warnings: a delta-only body legitimately lacks the frozen prefix, so the
  check must fail even though the forwarded body is byte-identical
  (`inbound == outbound`, §12.7). Same noise class the Interactions lane emits;
  `src/invariant-judge.ts` is untouched by this lane. Not a history-corruption
  signal.
- **First-turn preflight latency is not wire-visible** — turn 1 spent ~269 s in
  preflight (32337→10858 tokens) while the client was held with early SSE
  headers + keep-alive (#568 posture); the compressed result lands only in the
  op log and the wire carried the full create unchanged. Inherited #8401
  posture — not a performance regression of this lane.