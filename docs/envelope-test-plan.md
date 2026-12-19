# Envelope / incremental-turn test plan

> **Status: working test plan (2026-12-15).** Covers the egress-plane envelope
> protocol end to end: all four wire lanes, both envelope commands (`create` /
> `append`), every attach path (envelope / legacy stamp / plain proxy), every
> wired client, and the failure / recovery / fold / proxy scenarios. The wire
> contract itself is normative in [`envelope-client-spec.md`](./envelope-client-spec.md)
> and [`egress-plane.md`](./egress-plane.md); this page is the **test surface** —
> what must be proven, by which test, on which lane, for which client.
>
> Anchored to the rid-anchor work: issue #8716, PR #8718 (`Closes #8716`),
> docs fix #8719, and #8753 (the base moves to the server; the ack is the
> bare `<base_rid>`). Read those first for the `anchorRid` / `x-bili-ack`
> semantics this plan exercises.

---

## 1. What is under test (the protocol surface)

| Axis | Values | Where it lives |
|---|---|---|
| **Wire lane** | openai `/chat/completions` · anthropic `/v1/messages` · google `:generateContent`/`:streamGenerateContent` · responses `/v1/responses` | `src/server/prepare-{openai,anthropic,google,responses}.ts` |
| **Envelope command** | `create` (full branch — FIRST MESSAGE only; a create on a non-empty ledger is refused `400 envelope_create_not_first`, owner ruling 2026-12-15 "封死") · `append` (tail after anchor) | `src/agent/envelope-client.ts` (`shape`), `src/server/envelope.ts` (`checkCreateNotFirst`) |
| **Anchor** | `anchorRid` (server rid, **preferred**, #8716) · `anchorId` (legacy msgid, `""` allowed, rides only for the stage-0 pin handoff) | `src/server/envelope.ts` (`resolveAnchorIndexByRid`) |
| **Ack** | `x-bili-ack: <base_rid>` — `base_rid` = rid of the last non-system ledger element **in view order** (NOT the max rid); #8753 ④ removed the `count` field (a server view observation the client never consumed); since #8915/#8923 the client reads its tail boundary off the branch itself — it cuts after the last message carrying an **acp tag** (the tag is stamped at record time, rides back on the response wire so the host stores and replays it — immune to host compaction; when no message carries a tag, the boundary is read off the branch by role (everything after the last assistant/model response, or the last entry when no response is present) and rides as an ordinary append) | `src/server/envelope.ts` (`buildAck`) |
| **Attach path** | envelope (`x_bili_env`) · legacy stamp (`x-bili-msg-ids`) · plain proxy (no id channel) | per-host seams, spec §4 / §6 |
| **Record gate** | `rollout.features.{pluginEnvelope, egressPlane, pluginMsgIdIncremental, pluginFullResendWatermark}` | `~/system/billion-context` profile config |
| **Recovery** | NONE inside the protocol since 2026-12-15: `create` is the first-message bootstrap only and is fenced on a live ledger; the `disabled`-set legacy escape was retired 2026-12-04. A session that loses its acked boundary (or takes a terminal 400) is spent — a new sid is the only way forward | spec §3 |

**The two client seams** (spec §1) are the only host-specific code: (1) branch
extraction → `[{id, msg}]` wire elements, (2) a response hook feeding
`noteResponse(sid, status, headers)`. Everything else is the shared SDK
(`EnvelopeClientState`) + server (`envelope.ts`). Tests must prove both seams
per host, and the shared machine once.

---

## 2. Scenario catalog

Each row: **what must hold**, the **lane(s)** it applies to, and the **test**
that proves it. ✅ = covered today, ⚠️ = partial / gap (see §5).

### A. Happy path — create → append (the incremental win)

| # | Scenario | Must hold | Lane | Test |
|---|---|---|---|---|
| A1 | First request, no ack yet (EMPTY ledger — the only context `create` is accepted) | `create`, full branch recorded, ack `<rid>` returned | all 4 | `envelope-e2e.test.ts`, `envelope-unit.test.ts` ✅ |
| A2 | Second request, ack from turn 1 | `append` with `anchorRid`=acked base_rid, tail=`entries.slice(acked boundary)` only; **zero U ops** on the ledger; anchor bytes never re-sent | all 4 | `envelope-e2e.test.ts` ✅, `incremental-ack-pull.test.ts` ✅ |
| A3 | Per-request ledger alignment | after EVERY request: element ids exact (one-not-more, one-not-less), rid numbering strictly advances | all 4 | gate lane E `release-gate-local.mjs --envelope` ✅ |
| A4 | Minimal body (no vendor `messages`) | conversation lives ONLY in `x_bili_env.entries`; `x_bili_system` carries the system run; sending both = malformed | all 4 | `envelope-forwarded-body.test.ts`, `envelope-unit.test.ts` ✅ |
| A5 | Split elements get server-derived cores | one wire element → several `#pN` core rows under the same element id (reasoning/text/tool-call) | all 4 | `envelope-wire-roundtrip.test.ts`, `egress-split-text-pairing.test.ts` ✅ |

### B. Fold / compress (the #8718/#8915 tail-boundary fix)

| # | Scenario | Must hold | Lane | Test |
|---|---|---|---|---|
| B1 | Fold shrinks the server view | server view shrinks (K elements → 1 carrier) but the client cuts its tail at the last message carrying an **acp tag** (#8915/#8923; formerly: its own branch length, #8718) → **no re-ship of the fold's tail** | all 4 | `envelope-client.test.ts` ("a fold does not move the client's tail boundary — the cut is the last tagged response…", "back-to-back turns each cut at the LATEST tagged response…"), `envelope-e2e.test.ts` ✅ (#8718/#8915) |
| B2 | Back-to-back folds | two folds in a row stay consistent; no duplicate ledger rows, no wire repeat | all 4 | `envelope-client.test.ts` ("back-to-back folds…") ✅ (#8718) |
| B3 | `buildAck` anchor is the view-order LAST row | NOT the max rid (a fold carrier can hold the max while sitting at the view's front) | all 4 | `envelope-unit.test.ts` ("buildAck: LAST view row's rid…") ✅ (#8718) |
| B4 | Fold-retired rid → carrier recovery | an `anchorRid` retired by a fold is recovered from the append-only flow log to its block's summary carrier; not found → `envelope_reanchor` — terminal mid-session since the 2026-12-15 fence (no create recovery; new sid) | all 4 | `egress-fold-atomic.test.ts`, `egress-rid-restart-e2e.test.ts` ✅; fence `envelope-e2e.test.ts` ✅ |
| B5 | Fold attribution / coords carry-forward | fold attribution wire + block coords survive the fold | openai, responses | `issue3307-fold-attribution-wire.test.ts`, `egress-block-coord-carryforward.test.ts` ✅ |
| B6 | Host compaction restructures the branch (#8915/#8923) | the boundary is read off the branch itself: the cut lands after the LAST message carrying an acp tag that is ALSO a response (the tag is part of the stored message, so reordering/shortening cannot move it — pinned with ≥2 entries after it; a tag-shaped text on a tool result / user message is NOT a boundary — Review B F1); when NO message carries a tag (compaction folded the recorded response into a summary) → the boundary is read BY ROLE (everything after the last assistant/model response, so a multi-entry tail does not drop its siblings; the last entry when no response is present) and rides as an ordinary append (session lives — no base handshake, no `envelope_base_mismatch`); empty tail = no-growth retry; residual: a pure `""` tail the ledger already holds draws `400 envelope_reanchor` (visible, self-healing — spec §3 invariant 2) | all 4 | `envelope-client.test.ts` (11 tests: "a tag is part of the stored message…", "host compaction folded the recorded response into a summary…", "compaction keeps the branch's tail entry as the anchor…", "#8923: a response whose tag is well-formed is the boundary…", "#8923: an array-content response…", "#8923: an untagged assistant entry is tail, not anchor…", "#8916 (Review B): no-tag fallback with a response present ships ALL entries after the last response…", "#8916 (Review B F1): a tag-shaped text on a tool result is NOT a boundary…", "#8923: a google-format response (parts array, role model)…", "#8923: a responses-format response (output_text part)…", "#8916 (Review B F2): a bare string part in a content array is stripped too…") + `envelope-compaction-e2e.test.ts` (real server: base → ack → tagged-branch compacted append 200 + ledger rows + continuation; old-style base handshake 400 A/B; residual) ✅ (#8915/#8923) |

### C. Anchor / re-anchor

| # | Scenario | Must hold | Lane | Test |
|---|---|---|---|---|
| C1 | `anchorRid` is authoritative | server resolves the rid in its live ledger (live row carries the rid) and rebuilds byte-exact | all 4 | `server-issued-identity.test.ts`, `envelope-unit.test.ts` ✅ |
| C2 | rid not in live ledger (fold-retired / stale / never landed) | `400 envelope_reanchor` → client KEEPS its ack (#8738), the re-append re-anchors the same rid and the fault recurs visibly via `lastError` — no `create` (fenced on a live ledger); a genuinely diverged session is spent, new sid | all 4 | `envelope-e2e.test.ts`, `issue8402-egress-pin-stale-anchor.test.ts` ✅ |
| C3 | whole tail already landed | `envelope_reanchor` (not a duplicate append) | all 4 | `envelope-e2e.test.ts` ✅ |
| C4 | legacy `anchorId` fallback (not-yet-upgraded server) | `anchorId` (msgid, `""` allowed) still works as the fallback anchor; stage-0 pin handoff is msgid-anchored | all 4 | `envelope-unit.test.ts`, `msgid-pin.test.ts` ✅ |
| C5 | **rid anchor without any msgid** | a client with NO msgid of its own can still anchor via `anchorRid` (the #8716 universal case) | all 4 | `envelope-client.test.ts` ("" id test) ✅ client-side; ⚠️ **no end-to-end e2e** (GAP-1, §5) |
| C6 | stale anchor after a 400 IS kept (#8738) | the client re-appends from the retained boundary, so `envelope_reanchor` recurs visibly via `lastError` — no `create` (fenced on a live ledger); the session is spent, a new sid is the only way forward | all 4 | `envelope-client.test.ts` ✅ (keeps-ack; #8738) |

### D. Malformed / version skew (the one escape)

| # | Scenario | Must hold | Lane | Test |
|---|---|---|---|---|
| D1 | core-shaped entry (`{text}` without `content`) = v4 client | `400 envelope_malformed` → client KEEPS its ack (#8738), the fault recurs visibly via `lastError` — no disable, no legacy lane (retired 2026-12-04); a stuck session is spent, never a livelock | all 4 | `envelope-client.test.ts` (keeps-ack, no disable), `envelope-unit.test.ts` ✅ |
| D2 | system/developer as an `entries` row | `400 envelope_malformed` on all four lanes (system rides `x_bili_system`) | all 4 | `envelope-unit.test.ts`, per-lane `assertLaneWireEntry` ✅ |
| D3 | envelope present with gate OFF | hard `400 envelope_malformed` drift fault on every lane (field is stripped unconditionally; upstream never sees the bili key) | all 4 | `issue7884-egress-envelope-gate.test.ts` ✅ |
| D4 | tail length ≠ wire elements produced | an entry that canonicalizes to nothing = `400 envelope_malformed` | all 4 | `envelope-unit.test.ts` ✅ |
| D5 | `envelope_reanchor` does NOT disable the session | no disable exists (retired 2026-12-04); under the 2026-12-15 fence there is no `create` healing either — a reanchor mid-session is terminal (new sid) | all 4 | `envelope-client.test.ts` ✅ |

### E. Ack gating / record failure (the #8718 MAJOR fix, 499ddb2a8)

| # | Scenario | Must hold | Lane | Test |
|---|---|---|---|---|
| E1 | record succeeds | ack stamped `<base_rid>` | all 4 | `envelope-e2e.test.ts` ✅ |
| E2 | **record swallowed** (concurrent-write / corrupt log → `recordEgressTurnSafely` returns null) | **NO ack stamped** → client KEEPS its acked boundary (2026-12-15) → next request re-ships the same tail as an `append` → converges (the element is NOT permanently lost; a mid-session `create` would be fenced) | all 4 | `envelope-ack-gating.test.ts` ✅ (race-flag seam lifted to HTTP; red-green verified — removing the gate fails the no-ack assertion; historical literal `got 1,1` predates the #8753④ bare-rid format) |
| E3 | identity / chain anchor fault | rethrow → `400` (self-heal via `envelope_required` / chain path), no ack | all 4 | `envelope-required.test.ts`, `egress-authority-rethrow.test.ts` ✅ |
| E4 | invariant fault | rethrow → `500`, no ack | all 4 | `egress-authority-ladder.test.ts` ✅ |
| E5 | empty-diff no-op record | returns non-null (the previous view) → ack STILL stamped → no "create storm" | all 4 | `egress-record.test.ts`, `envelope-e2e.test.ts` ✅ |
| E6 | malformed ack header (gate off / record skipped) | client keeps its acked boundary; the next `append` converges (a `create` on a live ledger would be fenced) | all 4 | `envelope-client.test.ts:99` ✅ |

### F. Proxy / plain / no-x-bili-env (must be untouched)

| # | Scenario | Must hold | Lane | Test |
|---|---|---|---|---|
| F1 | plain proxy client (no `x-bili-plugin`, no `x_bili_env`) | full body relayed; **exempt** from `envelope_required`; server-side ledger built from the wire (no client id channel) | all 4 | `egress-identity-floor.test.ts`, `side-lane-invariants.test.ts` ✅ |
| F2 | gate-off deployment | no envelope, no stamp; exempt from `envelope_required` | all 4 | `issue1683-chain-egress-off.test.ts`, `issue7884-egress-envelope-gate.test.ts` ✅ |
| F3 | proxy-mode client sends `x_bili_env` anyway | field stripped on every lane unconditionally (defense in depth); upstream never sees the bili key | all 4 | `envelope-forwarded-body.test.ts`, `egress-body-isolation.test.ts` ✅ |
| F4 | declared-purpose (auxiliary) dispatch | rides the server SIDE LANE (passthrough, no splice, #6880); never attaches an envelope (a minimal body would 400 upstream) | openai | `side-lane-truth-table.test.ts`, `dsh-title-side-lane.test.ts` ✅ |
| F5 | proxy / no-env path has ZERO envelope behaviour change | the rid-anchor delta touches ONLY the envelope path; proxy/legacy are byte-identical before/after | all 4 | regression suite (276/276) ✅ |

### G. Agentic conversation shapes (the v5 reason)

| # | Scenario | Must hold | Lane | Test |
|---|---|---|---|---|
| G1 | assistant `tool_calls` | ride inside the entry; recorded as tool-call cores under the element id | all 4 | `envelope-wire-roundtrip.test.ts`, `durable-tool-identity.test.ts` ✅ |
| G2 | **tool result with `msgid=""`** (the original #8718 bug class) | records cleanly under its rid; **no `egress_identity` / `envelope_required`**; the rid anchor does not need a msgid | all 4 | `egress-identity-floor.test.ts` ✅; **real-env verified** on opencode eg (§6) |
| G3 | reasoning / thinking parts | ride inside content (anthropic `thinking`, openai `reasoning_content`); recorded as reasoning cores | all 4 | `egress-reshape-volatile-part.test.ts`, `issue5998-unsigned-thinking-egress.test.ts` ✅ |
| G4 | image / multi-part content | element-granular ids; parts ride the entry | all 4 | `egress-web-content-hydration.test.ts`, `envelope-wire-roundtrip.test.ts` ✅ |
| G5 | user tail (anthropic) | the user turn survives the fold/append boundary | anthropic | `issue5604-anthropic-egress-user-tail.test.ts` ✅ |

### H. Restart / re-convergence

| # | Scenario | Must hold | Lane | Test |
|---|---|---|---|---|
| H1 | server restart mid-session | client's next request (whole-branch `base` handshake, #8753 — the base is server-stored, no client persistence) appends over the folded ledger; rid numbering continues; state/flow twin stays exact | all 4 | `egress-restart-e2e.test.ts`, `egress-rid-restart-e2e.test.ts`, `egress-verbatim-restart.test.ts`, `envelope-e2e.test.ts` step 10 ✅ |
| H2 | client restart into a stale branch | stale anchor → `envelope_reanchor` — terminal since the 2026-12-15 fence (the `create` recovery is gone; new sid) | all 4 | `incremental-client-recovery.test.ts`, `issue7474-egress-lazy-restart.test.ts` ✅ |
| H3 | fold-retired anchor after restart | recovered via flow log (re-create no longer exists — 2026-12-15 fence) | all 4 | `egress-fold-atomic.test.ts`, `egress-switch-fold-db.test.ts` ✅ |

### I. Per-host seam conformance (the two seams, per client)

| # | Host | Seam | Must hold | Test |
|---|---|---|---|---|
| I1 | pi / omp | `attachEnvelope` + `noteEnvelopeResponse` (pi extension hooks; omp re-exports pi) | branch extraction + ack bookkeeping; ids from the lane walker | `issue6525-pi-omp-envelope.test.ts`, `pi-msgids.test.ts` ✅ |
| I2 | dsh | `maybeStampEnvelopeMsgIds` in fetch-intercept `beforeSend`, AFTER the incremental divert | envelope attaches first; legacy stamp only on bail | `issue6525-dsh-envelope.test.ts`, `dsh-msgids.test.ts` ✅ |
| I3 | opencode V1 | `opencodeV1EnvelopeBeforeSend` (fetch-intercept) | anthropic-wire turns whose ids align 1:1 swap to minimal body; others keep legacy | `opencode-v1-envelope.test.ts` ✅ |
| I4 | opencode V2 (eg) | `maybeAttachEnvelope` LAST in `http.request`; ack via `http.response` seam | all four lanes via `detectWireFormat`; **host id seam is build-dependent** (@opencode/cli 2.4.4 carries no ids → both envelope and stamp degrade to full resend, correct) | `opencode-v2-envelope.test.ts`, `opencode-msgids.test.ts` ✅ |
| I5 | hermes | (follow-up) Python port of §3 + uid↔wire alignment | NOT wired — owner-level identity design (KDD #18), not silently skipped | — (follow-up) |
| I6 | kimi / zcode | config-seam lanes (config.toml / provider-store) | n/a — no in-process body access; server-side ledger coverage only | — |
| I7 | claude / codex / MITM / launcher | no in-process JS body seam | n/a — bili sits on the path; server-side ledger coverage only | `identity-codex-wire-ids.test.ts` ✅ |

---

## 3. Client conformance matrix (who is "on", and why)

From spec §6 (scan 2026-12-05). A client is "on" when its two seams are wired
AND `tests/envelope-client.test.ts` passes unmodified (the shared machine is
untouched).

| Client | Envelope status | Incremental (append) status | Notes |
|---|---|---|---|
| dsh / pi / omp | ✅ wired | ✅ append works (in-process JS seam) | omp = pi plugin re-export |
| opencode V1 | ✅ wired (anthropic-wire turns) | ✅ append on aligned turns | other turns keep legacy stamp |
| opencode V2 (eg) | ✅ wired (build-dependent) | ⚠️ append requires the `http.response` seam to fire | @opencode/cli 2.4.4 exposes no per-message ids → full resend (correct degrade); a build that exposes ids gets full coverage with no code change. **standalone runs do not fire the seam → create-only (documented, safe)** |
| hermes | ⏳ follow-up | — | needs a Python §3 port + uid alignment walker + its own gate lane |
| kimi / zcode | n/a (config-seam) | server-side ledger only | no in-process body access |
| claude / codex / MITM / launcher | n/a (no JS seam) | server-side ledger only | bili is on the path |

**The key insight for the rid anchor (#8716):** because the anchor is the
SERVER-ISSUED rid (not the client's msgid), a client with **no msgid of its
own** can still anchor and still get incremental savings. This is what makes
opencode V2 (and any future host) able to ride `append` even when its id seam
is weak — the ack hands the rid back, the client echoes it.

---

## 4. How to run

### 4.1 Unit / integration (fast, no model)

```bash
# the shared state machine + wire contract (every host shares these)
node --test-concurrency=1 tests/envelope-client.test.ts \
    tests/envelope-unit.test.ts tests/envelope-wire-roundtrip.test.ts \
    tests/envelope-attach-sdk.test.ts

# the full envelope suite (48 tests as of #8718 — includes envelope-ack-gating.test.ts)
node --test-concurrency=1 tests/envelope-*.test.ts \
    tests/crosslane-wire-pin.test.ts \
    tests/stage0-wire-pin-empty-envelope.test.ts \
    tests/lane-pin-empty-envelope.test.ts

# real-server e2e (spins a real bili server + fake upstream)
node --test-concurrency=1 tests/envelope-e2e.test.ts tests/e2e-msgid-envelope.test.ts
```

Typecheck: `node_modules/.bin/tsc --noEmit --project tsconfig.json`.

### 4.2 Gate lane E (envelope, scripted client)

```bash
scripts/release-gate-local.mjs --envelope
```

Proves: create on the FIRST message only → append per turn, per-request
ledger alignment (element ids
exact, one-not-more one-not-less, after EVERY request), zero U ops on append,
no content-hash ids ever land for a stamped session, server + client restart →
the client's PERSISTED acked boundary appends over the folded ledger (a
boundary-less restart is fenced — new sid), rid numbering strictly advances,
state/flow twin stays exact.

### 4.3 Evidence gate (the database must record what went out)

Owner ruling 2026-12-05: the gate verifies the EVIDENCE, not just the wire.

```bash
scripts/gate/ledger/selftest-envelope-gate.mjs   # opens sessions/index.db, asserts the egress_debug row's ids carries body.x_bili_env + resp.x-bili-ack
scripts/gate/plugin-lanes.mjs                     # Lane P — GATE_ENVELOPE=0/1, asserts x-bili-plugin-conversation present in inc_headers
```

The `egress_debug` table is the ground truth: each accepted leg's row carries
`ids.body.x_bili_env` (the envelope sent) and `ids.resp.x-bili-ack` (the ack
returned). A leg rejected at prepare leaves NO such row.

### 4.4 Full gate (七车道, Docker, real model)

```bash
scripts/gate/bili-gate.sh --config ~/system/bili-gate.json --rev <branch-or-tag>
```

Private deps (endpoints / keys / images / registry) live ONLY in
`~/system/bili-gate.json`, never in the repo. Authoritative progress is
`docker logs <container>`; the launch tail "mirror refresh attempt N failed —
retrying" is expected noise. Lane C's anonymous prefix-affinity refusal under
the egress plane is structural (#8704 territory), not an envelope regression.

---

## 5. Identified gaps (from the #8718 dual review — all non-blocking)

These are the honest holes a reviewer (A and B) found. Each is safe (fails
closed — every fault is a hard 400/500, never a silent wrong write), but
each is worth closing.

| Gap | What | Why it's safe | How to close |
|---|---|---|---|
| **GAP-1** | rid anchor has no **end-to-end** e2e (`envelope-e2e.test.ts` appends all use `anchorId`, 0 use `anchorRid`) | client-side `""`-id + rid tests exist; the server resolver is unit-tested | add an e2e leg that appends by `anchorRid` only (no `anchorId`), assert the ledger aligns |
| **GAP-2** | `egressFlowMsgidByRid` real SQL is only exercised against a fake Map, never a real DB | the query is trivial and the index exists (`schema.ts` `(session_id, rid)`) | add a test that opens a real `sessions/index.db`, folds a rid, and recovers it via the real SQL path |
| **GAP-3** | ~~the **ack gate** (record swallowed → no ack) has no direct test~~ **CLOSED** by `tests/envelope-ack-gating.test.ts` (commit 55df2c600) | the fix is provable by construction; the happy path has e2e; `egressRecordOk` defaults false so the fail direction is "no ack" | ✅ **done** — race-flag seam from `tests/issue7574-egress-seam.test.ts:36` lifted to HTTP (`EgressConcurrentWriteError` on the op-log store's append); asserts the swallowed-record turn carries NO `x-bili-ack` + records nothing + the next append on the kept boundary converges (since 2026-12-15; the test also pins the fence: a `create` on the live ledger is refused `envelope_create_not_first` with the ledger untouched). Red-green verified: removing the gate fails the 'must NOT stamp the ack' assertion (historical literal `(got 1,1)` predates the #8753④ bare-rid format) |
| **GAP-4** | the **google lane** ack has no e2e assertion (`:generateContent` is not in `envelope-e2e.test.ts`) | google's gate is structurally identical to the covered lanes | add a google-lane leg to `envelope-e2e.test.ts` asserting the ack |

---

## 6. Real-environment verification (opencode eg)

The unit + gate tests prove the protocol; a real run proves the deployed build.

**Procedure (as run for #8718, 2026-12-15):**

1. Build the branch (`npm run build`), `npm pack`, deploy to the eg pinned
   copy (`…/pinned-opencode-master/billion-context/`), backing up the previous
   build. **Use `rsync -c` (--checksum):** npm pack normalizes mtimes, so a
   same-size file (e.g. `build-info.json` with an equal-length commit hash) is
   silently skipped by quick-check rsync.
2. Run an isolated session (independent `BILI_SESSIONS_DIR`, independent port)
   so it does not contend with the live eg bili server's sessions directory
   (contention → `stage-0 failed (no such table: conversations)` + identity
   degrade — a benign one-turn legacy fallback, but it pollutes the evidence).
3. Drive a **tool-call** conversation (the original bug class): ask the model
   to run a bash command, so a tool result with `msgid=""` must record.
4. Inspect the `egress_debug` rows in the session DB:
   - `resp.x-bili-ack` must be in **rid format** (the bare `<base_rid>`, the
     element's rid, NOT its op_seq — #8753 ④ removed the count field). E.g. ack
     `"1"` for a turn-1 user row at rid=1 (the old seq format `"2,1"` and the
     two-field `"1,1"` are both malformed now) — this is the decisive proof the
     new build is live.
   - the tool-result row (`msgid=""`) must record under its rid with **no
     `egress_identity` / `envelope_required`**.

**Known environment caveat (CHANGED by the 2026-12-15 create fence):** a
`--standalone` run does NOT fire the `http.response` seam
(`opencode-v2.ts:604-631`), so the client never sees the ack. Before
2026-12-15 it re-created every turn — the documented, safe "no append
anchors" degrade. Since the fence, that re-create on the live ledger is
refused `400 envelope_create_not_first`: a standalone session survives its
FIRST envelope turn and is spent from turn 2 on (visible via `lastError`;
a new sid starts a fresh session). The server still stamps the ack
(visible in `egress_debug`), and the real eg (opencode CLI + server) fires
the seam and appends. To verify `append` in the real environment, restart
`opencodeeg` so the live server loads the new build, then run a multi-turn
tool session and watch the second turn go `append`.

---

## 7. Quick reference — test files by concern

| Concern | Files |
|---|---|
| shared state machine | `envelope-client.test.ts`, `envelope-attach-sdk.test.ts` |
| server envelope logic | `envelope-unit.test.ts`, `envelope-e2e.test.ts`, `envelope-required.test.ts` |
| wire round trip | `envelope-wire-roundtrip.test.ts`, `wire-contract*.test.ts` |
| fold / compress | `egress-fold-*.test.ts`, `affinity-crosswire-fold.test.ts`, `issue3307-*.test.ts` |
| rid / restart | `egress-rid-restart-e2e.test.ts`, `server-issued-identity.test.ts`, `egress-restart-e2e.test.ts` |
| incremental lane | `incremental-*.test.ts`, `opencode-incremental.test.ts` |
| per-host seam | `issue6525-*-envelope.test.ts`, `opencode-v{1,2}-envelope.test.ts`, `dsh-msgids.test.ts`, `pi-msgids.test.ts` |
| gate-off / drift | `issue7884-egress-envelope-gate.test.ts`, `issue1683-chain-egress-off.test.ts` |
| seam / race | `issue7574-egress-seam.test.ts`, `issue7574-egress-recovery.test.ts` |
| stage-0 pin | `stage0-wire-pin-empty-envelope.test.ts`, `lane-pin-empty-envelope.test.ts`, `crosslane-wire-pin.test.ts` |
| identity floor / proxy | `egress-identity-floor.test.ts`, `egress-identity-required.test.ts`, `side-lane-*.test.ts` |