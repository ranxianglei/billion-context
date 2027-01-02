# Identity on the egress plane — sessionid · rid · anchor

> The identity stack for **egress-on (eg)** sessions: how a conversation is named (`sessionid`), how each ledger row is addressed (`rid`), and how the incremental probe finds its fork point (the invisible `<bili-anchor>`). This is the **current** identity reference for eg mode. The legacy (five-generation msgid / content-hash) protocol is kept for reference under [old/](./old/) — categorized, not retired. Plane one-stop: [egress-plane.md](./egress-plane.md) · block ledger: [egress-block-flow.md](./egress-block-flow.md) · identity module page: [architecture/identity.md](./architecture/identity.md). 中文: [egress-identity.zh-CN.md](./egress-identity.zh-CN.md).

On the plane, identity collapses to **three pillars**, each answering one question:

| Pillar | Question it answers | What it is | Minted by |
|---|---|---|---|
| `sessionid` | *Which session?* | the conversation key — a client-stamped string; every request of one conversation rides it | the client (bili trusts it verbatim) |
| `rid` | *Which row / what number is this message?* | the dense, append-only, never-reused id of one ledger row; the model-visible tag is `m` + rid | the server (`MAX(rid)+1` per session, over the whole flow) |
| `<bili-anchor rid="N">` | *Where does the incremental seed start?* | an invisible marker riding at the end of every booked reply; it points the probe at the ledger's real last row | the server (minted at `save()`) |

Together they replace the old five-generation msgid protocol on the plane: the session is keyed by the stamped id, every message is addressed by its `rid` (the msgid is demoted to birth metadata, #9013), and the incremental path forks at an anchor instead of guessing a byte prefix.

## 1. `sessionid` — the conversation key

The stamped id **is** the conversation key, unconditionally (owner ruling 2026-11-23, GA of `trustStampedId` after #7525's percent:100 rollout; #2944 v2 order-primary resolution — wire-neutral, content-blind). The content-evidence ladder that used to sit underneath it (order skeletons, tag-change rungs, fork lanes, msgid-rescue) is gone — every reachable return is the raw stamped id, except one:

- **#5095 dispatch-lane token** — a valid per-dispatch token (the SubagentStart hook's token riding the first user message) keys the request onto its own per-dispatch lane `<rawId>|sub:<fp16(personaTag)>:t:<token>`.

**Unstamped (anonymous) traffic never reaches this resolver** — the caller provenance contract is enforced upstream, and identity-less requests stay on the anonymous prefix-affinity ladder (`src/prefix-affinity.ts`). Which clients actually carry a session id on the wire, and how shared-id streams are told apart, is a source-verified survey in [old/client-session-id-survey.md](./old/client-session-id-survey.md) and an operational roster in [old/client-session-ids.md](./old/client-session-ids.md).

On the plane, once a session is armed (egress-on), its identity is **stateless** (§4) — the op-log frontiers carry it; there is no separate identity cursor to maintain.

## 2. `rid` — the message number

The `rid` is the row **and** the number, one-shot:

- **Dense per session.** Allocated at `I` from the flow's `MAX(rid) + 1` over the **whole** flow (retired rows included — the flow is append-only and never pruned, so the frontier always sees every rid ever issued).
- **One-shot.** A `D` retires its rids forever; an `I` takes a fresh one. The write boundary refuses any `I` at/below the frontier (a skipped gap is a hard error; rids are never reused to fill one).
- **Sentinel 0.** The system row is rid 0 — it consumes no number, so live kernel numbering and the cold rebuild are one space.
- **Model-visible.** The tag the model sees is `m` + rid, derived at render.

**Why rid and not msgid (#9013, 2026-12-21).** msgids in log payloads are unreliable addresses — the proxy maps host ids to content hashes, a client id can collide, and after folds/re-homings a msgid no longer distinguishes which occurrence was meant. So **rid is the sole address** of a log row: `egress_state` is keyed `(session_id, rid)`, `egress_flow` `I` rows carry the rid, and `D`/`U` payloads reference rids. The msgid is demoted to **birth metadata** — the element id at row birth; a `U` row writes `NULL` there and the birth msgid lives on the `egress_state` twin (read by the pin channel / envelope fence / block coords / export — none of them addresses a log row by msgid). The kernel-identity seam (prev↔next diff matching) binds by rid **alone** — that seam is exactly what broke forks (a child re-renders under fresh element ids; the rid tag survives and is the address).

**Fork needs no id conversion.** Every key is `(session_id, rid)`, so a child's copied rows are namespaced by the session id; the child keeps its forked rids as lineage identity and continues numbering from its own `MAX(rid)+1`.

## 3. `<bili-anchor>` — the fork point (#9036)

The anchor is a **rendered-invisible** marker — an unknown HTML tag renders as nothing — that rides at the **end of every booked server reply**:

```
<bili-anchor rid="N"></bili-anchor>
```

It tells the incremental-resend probe **where the ledger's real last row is**, so the server can seed from the ledger (the authority) and decode **only the delta tail after the anchor** — inbound is incremental by default on the plane (#8966). The anchor's `rid` points at the booked row; the probe forks at that rid.

Why it exists: the probe's fork anchor used to be the last value-start `dir="res"` ACP tag, and res tags are minted for TEXT rows only — a reply ending on a tool-call/reasoning part left the anchor stuck on the last TEXT row while the ledger had newer rows. The anchor is minted from the row `save()` just booked (any content type), so the probe can fork at the ledger's real last row.

Properties (all load-bearing):

- **Rendered invisible** — the client does not need to know about it (the same mechanism that makes acp tags invisible).
- **Echoed, never booked** — the client echoes it back in the resent body; bili only uses it to locate the fork point. It **never enters the flow table, the ledger, or the kernel** ("只认不入账"), so on the incremental path it can never reach the model: the seed is rebuilt from ledger bytes and the decoded tail starts *after* the anchor. No stripping mechanism exists or is needed.
- **Strict rendered form only** — `<bili-anchor rid="N"></bili-anchor>`, with wire-escaped quotes inside JSON string values. A partial, foreign, or quoted-into-content look-alike is plain text; the probe's role/uniqueness gates reject whatever could still mislead it (fail closed, never guess).
- **No anchor for no rows** — a reply that books nothing (interrupted / failed / plane off) mints **no** anchor. The core invariant: **有锚 ⟺ 已入账 ⟺ res 走到 `save()`**. With no anchor the probe has no fork point and the request takes the full parse — there is **no res-tag fallback** (retired, #9051 / rule 0): an interrupted row is never booked, is discarded, and the client re-sends on its next request.
- **Legitimacy = existence, not liveness (#9963)** — the probe accepts the anchor's `rid` as legitimate when it **existed at some point** in the append-only `egress_flow` (a birth `I` row was booked for it) — **not** when the row is still **live** in the materialized `egress_state`. A fold retires rows (a `D` op physically deletes them from the state view) but never deletes their flow birth rows, so an anchor whose row was folded away is **dead-but-legitimate**, never forged. The server reconciles instead of hard-failing — how a dead anchor is **located** is #10137's move, below. Only a `rid` that **never existed** in the flow is rejected.
- **Position = existence, not liveness (#10137)** — legitimacy (#9963) was half the move: **cut, reconcile scope, and seed** must not ride the live view either. The view is a deformable projection — a fold carrier takes the **current maximum rid** yet is spliced **mid-view**, so "scan for the first row with `rid ≥ anchor`" (which assumes rids ascend along the view) drops still-live messages that precede the anchor. The server locates the anchor **in the flow's terms**: the fold `D` range `{start, end}` that retired its rid fixes the cut — the seed keeps every live row up to the first live **non-carrier** row above that range (a bounded read of `D` rows — never a whole-flow load). The seed therefore still carries the fold carrier that replaced the region whenever that carrier is live — the carrier is a first-class fold survivor, **not** the dead element, which is never re-admitted through the tail; reconcile retires the orphan band scoped to that carrier (**the slot resident**), so a dead anchor dedupes exactly like a live one. An issued rid that no `D` range retired and that is not live = state/flow divergence → hard fail; an empty seed below the anchor (the fold covered everything) is **legitimate** → proceed, never stuck.

## 4. Stateless identity (#7617)

For egress-on sessions the stage-0 identity **computes from the op-log frontiers** (`MAX(op_seq)` + newest-base high water) — there is **no `l1_world` cursor and no resync**. The log already **is** the identity ledger; a second cursor would be a third clock. The R3 identity-fault latch moves to `sessions.r3_latched_at` (dual-carrier: read `?? l1_world.r3_latched_at`, clear touches **both**). `l1_world` is retained only as a legacy cursor / R3-latch dual-carrier — it is **not** the eg-on identity mechanism.

## 5. Visibility — the state table decides

Identity (who/what) and **visibility** (what the model actually sees) are separate questions:

- The outbound conversation is served **from the materialized state view** (`egress_state`) — **the state table decides what the model knows and does not know** (owner ruling 2026-12-31). A message that is not in the state table is invisible to the model, i.e. lost to it, no matter what any other table recorded.
- The **op log (`egress_flow`) is the append-only ledger** behind that view — durable history, `rid` numbering, recovery. "The flow still has it" never means "the model can still see it."
- The **block tables never decide visibility** — they are the fold's lifecycle ledger and the store of covered originals' full text (for on-demand `decompress`).

## 6. Relationship to the legacy (msgid) model

The legacy protocol is **not retired** — it is categorized under [old/](./old/) because on the plane `rid` replaces msgid as the log address (#9013). The msgid itself still lives (GA) as envelope/pin/harvest metadata and as the kernel seam's content-hash join key. Reference docs:

| Doc (in `old/`) | What it still covers |
|---|---|
| [message-identity.md](./old/message-identity.md) | the content-hash doctrine — the kernel ledger's cross-turn join key (order > hash); still the kernel seam's identity |
| [msgid-infrastructure.md](./old/msgid-infrastructure.md) | where sessionid + msgid are produced, validated, pinned, consumed (envelope / pin / harvest — all still GA) |
| [session-identity.md](./old/session-identity.md) / [session-identity-resolution.md](./old/session-identity-resolution.md) | anonymous → session affinity; which conversation a known session id belongs to |
| [identity-channels.md](./old/identity-channels.md) | the #5825 cross-client stable conversation+message id wiring |
| [client-session-ids.md](./old/client-session-ids.md) / [client-session-id-survey.md](./old/client-session-id-survey.md) | the operational roster + source-verified survey of who carries a session id |
| [msgid-protocol-convergence.md](./old/msgid-protocol-convergence.md) | the #8279 convergence ruling (steps 2/3/4 — deleting the legacy carriers — deferred) |

## See also

- [egress-plane.md](./egress-plane.md) — the plane one-stop (tables, per-turn mechanism, fork/rollback, runbook, timeline).
- [egress-block-flow.md](./egress-block-flow.md) — the block ledger (checkpoint retirement).
- [architecture/identity.md](./architecture/identity.md) — the identity module page (how identity flows through the pipeline).
