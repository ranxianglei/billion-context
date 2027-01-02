# The incremental model — inbound to outbound, nothing written twice

> How bili keeps a conversation **incremental end to end**: a row is written exactly once at birth, every later stage emits only a delta or nothing, and re-writing an already-accepted row is a **loud fault, never a silent duplicate**. This is the design the egress plane (#7439 / #5643) is built on; the one-stop mechanics live in [egress-plane.md](egress-plane.md), the block/fold mechanics in [egress-block-flow.md](egress-block-flow.md), the identity stack in [egress-identity.md](egress-identity.md).

## The one-line principle

**Incremental by default.** A message is written once (its birth `I` row); everything after that is a delta (`U`/`D`) or nothing. An already-accepted row is **frozen** — re-writing its `rid` is a *full-mode fault* (`assertNoFullDuplicateWrites`, #9590/#9591, CI-frozen). In steady state a turn appends only the new rows plus fold `D`s; existing rows are never touched.

## Why it can be incremental: the `rid` is the foundation

The kernel's content hash is a **fingerprint, not an identity** (#8804/#8949). The row's true address is the **server-issued `rid`** (`MAX(rid)+1`, append-only, never re-used). A response row's bytes are canonicalized to an `r<rid>` element id (#8908), and the leading `<acp>` tag *declares* the rid — that declaration is the row's **identity claim**.

This is what makes the whole thing cheap: binding is **rid-first** (#8774). A row is matched to its live counterpart **by rid alone, before any content comparison**. A faithful echo therefore needs no structural diff at all — it emits **zero ops** and the session self-heals instead of failing.

## Stage 1 — inbound: incremental by default

- **The egress-plane incremental probe (#8966).** The server **seeds from the ledger** (the authority) and decodes **only the delta tail after the anchor** — never a byte prefix. The fork point is server-side, keyed on the rid.
- **The anchor (#9036/#9963).** Each recorded reply carries an invisible `<bili-anchor rid="N">` tag — render-invisible, recognized-but-never-ingested, echo-only — and since #9963 so does the **fold receipt**: the compress tool result gets the same tag appended at its end, its rid pointing at the fold's summary-carrier row (the receipt itself is never booked, #9570 — the carrier is), so the client always has a live anchor to re-anchor on after a fold. It tells the probe **where the ledger's real last row is**. Invariant: **anchor-present ⟺ the row it points at is committed** — minted at `save()` for replies, at fold-booking time for receipts (#9963).
- **What the probe does with it (#9633/#9963).** anchored → validate and cut: **behind** the last issued anchor → reconcile (#9301, retire the orphan rows); **ahead** of it but a live ledger row → a **loud warn and serve, never a hard fail** (#9963 — client anchors can legitimately drift ahead: the fold-receipt anchor on an interrupted turn, or third-party plugins rewriting history; a lenient split keeps the server running); **not a live ledger row** (dead/forged rid) → throw. unanchored-with-replies → fork; unanchored-empty → bootstrap the ledger from the request itself. The legacy full-parse path is **retired on the plane** — never a silent fallback. (Full-parse was removed because it re-fed pre-fold originals into the pairing layer and **duplicated compressed content into the ledger** — #9604.)
- **A dedicated incremental lane also exists (#3248).** Native extensions can send deltas directly (`sinceSeq`/`resync`) against a server ack; a `409` forces a full resync. It is *not* the eg-on main path — that is the anchor cut (client mode, below).
- **Msgid pinning is a separate channel, not the envelope.** The old `x_bili_env` envelope wire is retired (#8994) — the plugin body is now an ordinary `[anchor + delta]` body (client mode, below). Msgid pinning for stage-0 identity still runs on its own bounded channel `x-bili-pf-tail-ids` (anchor + new, ≤2048, `?` placeholders; the server re-stamps from the ledger's live rows; the full list only on snapshot turns — cold ledger / post-fold / post-fork re-anchor).
- **Inbound is evidence, not authority.** It feeds stage-0 (pin/identity) and the pin channel; anything it disagrees with the ledger about degrades that turn — **it can never write the ledger**.

**Client mode vs proxy mode** — where the delta comes from differs by channel:

- **Client (plugin / native) mode — the client cuts cooperatively.** Every host adapter shares one seam (`src/agent/envelope-attach.ts`): before sending, the client truncates its own conversation to **`[anchor + delta]`** — the anchor is the **server's wire anchor** appended to the end of the last booked reply (#9041, `findLastAnchorIndex`; the client-side mirror of `src/server/egress-anchor.ts`). It is **stateless**: no ack, no on-disk boundary, no envelope — #8994 retired the `x_bili_env` wire and the id channels are off in egress mode. The truncated body rides the **same server incremental path as the proxy channel** (rid de-dup + tailKey + deferred booking). With **no anchor** — a fresh conversation's first request, or the turn right after a compaction rewrote history — the whole conversation rides as a full body and the server full-parses it. Rule 0: the SDK never guesses a truncation point, never falls back silently, never partial-sends.
- **Proxy mode** (the anonymous / idle proxy channel — no plugin headers, no envelope): the client **resends the FULL conversation every turn**, and the *server intercepts* — the egress incremental probe (#8966) walks the raw body, finds the last `<bili-anchor>` rid anchor — the server's wire anchor echoed back in the resent history (#9051, the res-tag split fallback is retired) — **seeds from the ledger** (the prefix is never parsed) and decodes **only the delta tail**. It works on all four wire protocols.

So the anchor is the single source of incremental truth on the wire: the client either cooperatively sends only `[anchor + delta]`, or resends everything and the server finds the same anchor and cuts. Either way the record seam and the kernel contract are identical.

## Stage 2 — the record seam: emit only the delta

`recordEgressTurnDelta` ([src/storage/egress-record.ts](../src/storage/egress-record.ts):828) takes the previous and next views and emits **only the ops that changed**; unchanged rows emit nothing. Three mechanisms guarantee a row is never written twice:

- **rid-first binding (#8774/#8908).** Bind by rid alone before content comparison. A faithful echo → identical bytes → no diff → **zero ops** (the session self-heals instead of 500-ing).
- **freeze (#8098/#8774).** Accepted bytes are **frozen**. If incoming bytes drift from the accepted ones, they are **frozen back to the ledger bytes → zero ops** — a frozen row is *never* restamped (that would be a `U`). The only legitimate `U` is on the **system row (rid 0)**; `#9013` exempts id-only drift (`isIdRemintU`).
- **the U-gate (#8136).** On an armed turn, an un-authorized `U` (a non-system row) is rejected **loudly** — a hard failure, not a silent duplicate write.

The op alphabet is tiny: `I` (insert — once, at birth), `U` (update — rare, system row only), `D` (delete — the fold retires rows).

## The kernel's side: passthrough or delta declarations

The deltas the record seam lands are produced by the kernel, which holds **two incremental guarantees** (both egress-plane):

- **No compression → incremental passthrough.** `processTurnIncremental` (#9160) is the incremental entry. Its `messages` is the **fresh tail only** — the ledger seed is the ledger's business and this pass must **not reprocess it** (the #9136 seed-echo family); the full authoritative view (`ledgerView` = seed + tail) rides separately so the decision nodes can judge foldability. An unchanged turn passes straight through: no re-processing, no re-writing. (An off-plane caller has no ledger to seed from and uses `processTurn` instead.)
- **Compression → delta rows only, never a view.** `computeFoldDelta` (#9232) is the fold booking's product: it runs the *same* pipeline the old fold re-render ran, then **diffs its output against its input in ID space**. The product is the **delta** — `deletedIds` (input rows that disappeared → `D`-runs) and `inserted` (new rows — summary carriers, absorb prompts → `I`, each anchored by an `afterId`) — and **the view itself never crosses this boundary** (owner ruling 2026-12-24: 从根源断绝全量产出, "cut full output off at the source"). The host maps the declarations onto ledger ops (`D`-runs / `I` / `U`) and lands them through the gated append chain; the armed full-duplicate assertion keeps guarding every view-producing path.

So a fold never re-emits the conversation: it declares *what changed* (these rows died, these rows were born) and the seam records exactly that.

## Stage 3 — the no-duplicate-write guarantee (CI-frozen)

`assertNoFullDuplicateWrites` ([src/storage/egress-record.ts](../src/storage/egress-record.ts):277) is the backstop:

> *"Egress is incremental by default, so ANY non-system row re-writing an already-accepted rid is a full-mode fault."*

- It runs on **every armed record, the delta path included** — it closes the hole where an identical-bytes re-write (no `U`) would slip past the armed U-gate.
- Exemptions: the **system row (rid 0)** and the `#9176` reasoning-reclaim (`reasoningBlankRids`) only.
- It is **byte-frozen in CI**: `scripts/egress-dupwrite-guard.mjs` sha256-pins the two marker regions; any change — even whitespace — fails CI, with **no approval hatch** (AGENTS.md, "Egress duplicate-write assertion freeze").
- Underneath, storage is idempotent: `INSERT OR IGNORE` on `(session_id, seq)` keeps the first value and **never UPDATEs** a written row ([src/storage/store.ts](../src/storage/store.ts):227); the flow itself is append-only.

## Stage 4 — state: materialized in place, never re-imported

The `egress_state` table is the **materialized live view**. Each turn's batch of `I`/`U`/`D` is appended to the flow **and applied in place to the state, in one transaction** — the two tables are the same facts in two shapes. A `D` retires rows (state prunes; the flow keeps every row). Serving reads the state view with a **bounded read** (keyset pagination by `pos`) — **no replay, no re-import** on the hot path. A damaged state copy is rebuilt by **full-history replay of the flow** (the flow is the ledger).

## Stage 5 — outbound: a bounded read of the state view

Outbound bytes are served **from the materialized state view** — the state table decides what the model sees (owner ruling 2026-12-31). The kernel input is the **state view + the fresh tail** (#8312). The `egress_flow` is the **append-only ledger** behind it (durable history, the only safe source of `rid` numbering, the rebuild source) — the flow *recording* a row is history, **not visibility**. The block tables never decide visibility either; they are the fold's lifecycle ledger plus the store of covered originals' full text (for on-demand `decompress`).

## The whole thing in one table

| Stage | Mechanism | What it stops |
|---|---|---|
| inbound | incremental probe + anchor + rid-first (#8966/#9036/#8774) | only the delta tail decodes; a faithful echo emits zero |
| record | diff emits only changed ops + freeze (#8098/#8774) | unchanged → zero ops; drifted → frozen back → zero ops |
| record | `assertNoFullDuplicateWrites` (CI-frozen, #9590/#9591) | re-writing an accepted rid is a loud fault, never a silent duplicate |
| kernel | passthrough (#9160) / delta declarations (#9232) | a fold declares what changed — never re-emits the view |
| storage | `INSERT OR IGNORE` + append-only flow | each `(session, seq)` written once; the flow is never re-written |
| state | in-place materialization | no re-import |
| outbound | bounded read of the state view | no replay / re-import on serve |

## Steady state, concretely

A conversation that has settled writes, per turn: **only the new rows' `I`s** (birth) **plus fold `D`s** (pruning state), and — when the system prompt changes — the single system-row `U` (rid 0). A client that echoes its history faithfully produces **zero ops** (self-heal). Everything else is a read. That is the whole point: **the system never re-writes what it has already accepted.**

## See also

- [egress-plane.md](egress-plane.md) — the one-stop mechanics (tables, rid lifecycle, fork, timeline).
- [egress-block-flow.md](egress-block-flow.md) — block history + checkpoint retirement.
- [egress-identity.md](egress-identity.md) — the sessionid · rid · anchor stack.
- AGENTS.md — "Egress duplicate-write assertion freeze (CI-enforced)".
