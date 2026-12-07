# Proposal: Message Identity Protocol Convergence — One Protocol, Three Acquisition Modes, One Consumption Chain, One Fallback

> **Status**: owner review PASSED (m00501, 2026-12-05). 5 decision points ratified (m00483, see §7). **Implementation progress (2026-12-05)**: §8 step 1 (envelope GA), step 5 (mode 2 codex wire-native), step 6 (mode 3 harvest gate opened), step 7 (doc corrections) landed in PR #8279. **§8 steps 2/3/4 (delete C6/C3/C4/C7 dead code, delete legacy client carriers, retire stage0 two-form) deferred to a follow-up PR with owner approval (m01000)** — rationale in §8.1 (eg-on stays opt-in; deleting legacy carriers would hollow out the default install's identity path). Each deferred item is annotated in code with a `RETIRE (#8279 §x, deferred)` comment marking the retirement timing.
> **Nature**: an architecture-ruling document for a comprehensive governance project, meant to **fix** the long-term shape of bili's message identity (msgid) system and prevent later drift.
> **Baseline**: code analysis is based on the github/master `c06d2e484` (after #8264 merged) code state; all line numbers refer to it.
> **Related**: issue #8276 (codex wire-native discovery) / #8187 (coverage ledger) / #5643 (v6 watermark design) / #8117 (Envelope Current State Review) / #7064 (tail two-form) / #7978 (envelope).
> **Language**: this file is the English version; 中文: [msgid-protocol-convergence.zh-CN.md](./msgid-protocol-convergence.zh-CN.md) (the two are kept in pair per repo norms, §6.4).

---

## 0. One-sentence summary

bili's message identity protocol accumulated **five generations** over three years, each generation stacking on the last with nothing ever deleted, resulting in **the same information (a stable identity per message) being carried by 5 carriers, and the same thing (sending only increments) being done 3 ways**. This proposal converges it to:

> **One identity protocol (the envelope shape) + three acquisition modes (client-push / server-side wire-native / server-side harvest) + one consumption chain (stage0→pin→ledger) + one fallback (h_ content hash)**, with all four prior-generation client carriers retired.

After convergence, **onboarding any new agent = picking one fill mode, no new protocol needed**. This is the mechanism for "covering more agents in the future".

---

## 1. Background

### 1.1 What bili's message identity needs to solve

bili is a compression proxy sitting between hosts (claude/codex/pi/opencode/dsh…) and upstream models. It needs to know **the stable identity of every message in every session's client message list** in order to:

1. **pin**: pin the host id onto the server-recorded `messages.msg_id` (#4491) — the meaning of "exact id"; resolve/settlement/fork all read it.
2. **incremental alignment**: let the client send only new messages; the prefix is supplied by the server ledger, saving bandwidth and server-side re-parsing.
3. **fold ledger / compression anchors**: after compression, know which message folded into which.
4. **KV prefix cache**: stable identity → stable prefix bytes → upstream KV cache hits.
5. **server-side prefix supply** (egress ledger): for pinned sessions, the outbound core is replayed from the server op-log; the client is no longer the authority.

Without stable identity, bili can only use the **content hash h_** (kernel `deriveMessageId`, sha256(role|content|toolCallId) → `h_`+16hex) as identity — **content IS identity; when content changes, identity changes, and all prefix caches invalidate**. This is codex/claude's (gate closed) state today.

### 1.2 Why it piled up into five generations

Root cause: **each generation simultaneously invented a new "event format" and a new "fill mechanism" — two variables that should be orthogonal were bound together and done five times.**

| Gen | Number/Time | Approach | Why added | Why still here |
|---|---|---|---|---|
| **Gen1 delta lane** | #3248 | Incremental POST to a dedicated endpoint `/__bili/plugin/turn`; server assembles the full body from its own history | Earliest attempt to save bandwidth | `pluginIncrementalTurns` **0**, dormant by default; client code still imported |
| **Gen2 pin** | #4491 | Body stamps a full id array `biliMsgIds`; server pins to `messages.msg_id` | The foundation of identity infrastructure | `pluginLaneServerHistory` **100 (GA)**, the live foundation |
| **Gen3 watermark+tail+delta arm** | #5403/#5418 | Full body re-send; server stamps `x-bili-pf-seq=T`; client learns T and sends `pf-count`+`tail-ids`; plus a delta arm `pf-delta:1`+tail-slice | Let the server skip re-parsing the same prefix | `pluginFullResendWatermark` **0** (off after the #7960 incident); delta arm `pluginDeltaResend` 100 **but no emitter (dead code)** |
| **Gen4 two-form/tail suppression** | #7064 §8 | Steady state sends only the tail; `biliMsgIds` one field, two forms (length-disambiguated); lanes without a watermark surface have clients self-derive the tail via `pfIdTailForm` | opencode's 16KiB header budget blew up after ~1000 messages | `pluginMsgIdIncremental` **100 (GA)**, live |
| **Gen5 envelope** | #7978/#8264 | Minimal body + `x_bili_env={v:1,cmd:create\|append,anchorId?,entries:[{id,msg}]}`; server aligns against the egress ledger and acks | Unify "identity+increment+minimal body" into one clean protocol | `pluginEnvelope` **0** (force-on in e2e/gate); owner ruled 2026-12-04 it is the sole id protocol |

**Parallel bypasses** (not part of the five generations — server-side solutions for "hosts without an in-process seam"):
- **harvest** (#5825): the server reads the client's local storage (transcript JSONL/sqlite) to align identity. `identityChannelHarvest` **0**. Roster: claude-code/codebuddy/mcode wired; codex deferred.
- **codex wire-native** (#8276, discovered this time): codex's responses wire `input[].id` measured stable; server-side extraction suffices, zero client change. **Not yet implemented**.

### 1.3 Decisive evidence: the envelope IS the replacement for the prior four generations (code-proven)

`envelopePinHandoff` (`src/server/envelope.ts:460-482`) pours the envelope's ids into the **exact same** fields as `biliMsgIds`, into the **same** stage0/pin chain:

```
cmd=create → {incomingMsgIds: env.ids}              (full)  ≈ Gen2 pin
cmd=append → {incomingTailIds: [anchorId, ...ids]}  (tail)  ≈ Gen4 tail
x-bili-ack                                                ≈ Gen3 watermark (pf-seq)
```

That is: **the envelope is not a parallel new system — it is the combined replacement for Gen2+Gen3+Gen4, reusing the one consumption chain.** The owner ruled 2026-12-04: "the envelope is the sole id protocol".

### 1.4 Structural boundary: native hosts can never stamp an envelope (physical constraint, not a defect)

The envelope requires the client to **stamp in-process** (rewrite its own request body). codex/claude are **native binaries** (codex = Rust; claude = Bun-compiled ELF) — **no in-process JS seam, can never stamp an envelope**.

So "keep only the envelope" strictly means "keep only one **client** carrier"; native hosts must go through **server-side derivation**. But this **aligns with the envelope**: what the server derives is the same `{incomingMsgIds, incomingTailIds}`, poured into the same `envelopePinHandoff`/stage0 entry point. Two classes of hosts with physically different identity-acquisition methods converge on the same consumption chain — **this is not a patch; it is the correct layering under a physical constraint.**

---

## 2. Target architecture (fixed)

### 2.1 One protocol

**There is only one shape for an identity event = the envelope shape**:

```
{ v: 1, cmd: "create" | "append", anchorId?: string, entries: [{ id: string, msg: WireMessage }] }
```

The wire carrier field is `x_bili_env` (mode 1 only). Modes 2/3 are server-side derivations and **need no wire field** (the server already sees the full body or the local storage).

### 2.2 Three acquisition modes (aligned to the same consumption interface)

```
                       ┌──────────────────────────────────────────────┐
                       │  The ONE consumption interface (kept):        │
                       │  {incomingMsgIds?, incomingTailIds?}          │
                       │   → funnel → stage0 → pin → egress ledger     │
                       │   → membership → fold                          │
                       └───────────▲──────────────▲────────────▲───────┘
                                   │              │            │
               ┌────────────────────┴──┐  ┌────────┴───────┐  ┌┴─────────────────┐
               │ Mode 1 client push    │  │ Mode 2 server  │  │ Mode 3 server    │
               │ (envelope wire field) │  │ ·wire-native   │  │ ·harvest         │
               │ pi/omp/opencode/dsh   │  │ codex          │  │ claude/codebuddy/│
               │ JS hosts, in-process  │  │ lift input[].id│  │ goose/mcode      │
               │ seam; create/append   │  │ (responses     │  │ read local       │
               │ +ack                  │  │  wire)         │  │ transcript       │
               └────────────────────────┘  └────────────────┘  └───────────────────┘
                                   │
                       ┌───────────▼──────────┐
                       │ Fallback: hosts with │
                       │ no stable id         │
                       │ h_ content hash      │
                       │ (kernel)             │
                       └──────────────────────┘
```

| Mode | Host type | Filler | Saves what | Status |
|---|---|---|---|---|
| **1 client push** | Has an in-process JS seam (pi/omp/opencode/dsh) | Adapter stamps `x_bili_env` | Bandwidth (append sends only the tail) + server re-parse | envelope-attach SDK wired to four lanes (#8264); gate `pluginEnvelope` 0 |
| **2 server pull · wire-native** | Native binary but carries stable ids on the wire (codex) | Server lifts `input[].id` from the request body | Server re-parse (no bandwidth saving — native hosts already send full) | #8276 measured ids byte-stable across turn/resume, **zero client change**; not yet implemented |
| **3 server pull · harvest** | Native binary with local transcript storage (claude/codebuddy/goose/mcode) | Server reads the client's local storage to align UUIDs | Server re-parse | identity-claude.ts built, lane table WIRED; gate `identityChannelHarvest` 0 |
| **Fallback** | No stable id source at all (crush/aider/jcode/kimi/gemini/hermes) | Nobody fills | —(content IS identity; prefix cache invalidates with content) | kernel `deriveMessageId` h_; known ceiling |

### 2.3 One consumption chain

The three modes produce the **same consumption interface** `{incomingMsgIds, incomingTailIds}`; after that there is only one chain:

```
funnel (handle.ts:1634-1682) → stage0.runStage0 (two-form/reanchor/pinMode)
  → pin (applyMsgIdPin: messages.msg_id = host id)
  → egress ledger (eg-on: sparse ops I/D/U, frozen id, ack)
  → membership probe (#4805) → fold ledger / snapshot / preflight cache
```

The L2 content hash h_ always exists in parallel — **when no host id arrives, identity falls back to h_** (the fallback).

### 2.4 One fallback

Hosts with no stable id source → h_ content hash. This is a **known ceiling**, not a bug: when content changes, identity changes, and the prefix cache invalidates.

### 2.5 Why this is a root-cause fix, not a patch

1. **One consumption chain**: the five carriers used to each walk their own read branch; now all converge on the single `{incomingMsgIds, incomingTailIds}` interface.
2. **One wire format**: the envelope `x_bili_env`. Modes 2/3 are server-side derivations and need no wire field at all — they are not "another protocol" but "server-side fill variants of the same protocol".
3. **One incremental semantic**: the envelope `append` (anchorId + tail). Gen3 watermark and Gen4 tail suppression are its predecessors; the semantics are fully absorbed by `append`.
4. **Zero new protocol for new hosts**: onboarding a new agent = deciding which of mode 1/2/3/fallback it belongs to. **No new carrier needs to be invented per agent.**

---

## 3. Current-state matrix (agent × protocol)

> The real identity state under a default install (no env/config). eg-on / envelope / watermark / delta lane all off.

| agent | wire | Current identity source | Carrier # | Gate (current) | Actual identity |
|---|---|---|---|---|---|
| **pi** | anthropic/openai | `biliMsgIds` + `pfIdTailForm`/`pfSuppressFullMsgIds` | C1 | `pluginLaneServerHistory` 100 | **host id (pin)** |
| **omp** | anthropic | `biliMsgIds` + tail | C1 | 100 | **host id** |
| **opencode V1** | anthropic | `biliMsgIds` | C1 | 100 | **host id** |
| **opencode V2** | four wires | `x-bili-msg-ids` + `pfIdTailForm` | C2 | 100 | **host id** |
| **dsh** | four wires | `biliMsgIds` + tail | C1 | 100 | **host id** |
| **claude-code** | anthropic | harvest (gate closed) | C8 | `identityChannelHarvest` **0** | **h_ content hash** |
| **codex** | responses | **none** (the responses wire doesn't even have a harvest slot; handle.ts:1660 is openai/anthropic only) | — | — | **h_ content hash** |
| **kimi/zcode** | — | config seam, structurally unreachable | — | — | h_ |
| **gemini** | — | install-level only | — | — | h_ |
| **hermes** | — | zero per-session signal (#8263) | — | — | h_ |
| **crush/aider/jcode** | — | no usable id | — | — | h_ |

**Default-install steady state** (JS hosts): every turn sends the full body + full `biliMsgIds` → pin. No envelope, no ledger, no delta. Watermark fastpath off → the server re-parses the full history every turn (a performance loss — exactly what the watermark tried to fix but was switched off after #7960).

**Carrier number key** (referenced by §5): C1=`biliMsgIds` body / C2=`x-bili-msg-ids` header / C3=`pf-count`+`tail-ids` header / C4=`pf-delta`+tail-slice / C5=`x_bili_env` envelope / C6=POST `/__bili/plugin/turn` / C7=WS `previous_response_id` / C8=harvest / C9=codex wire-native (not yet implemented).

---

## 4. Target matrix (agent × mode)

> Each agent's identity-acquisition method after convergence.

| agent | wire | Target mode | id source | Gate (target) | Post-convergence identity |
|---|---|---|---|---|---|
| **pi** | anthropic/openai | **Mode 1 client push** | envelope `x_bili_env` | `pluginEnvelope` 100 + eg-on | host id (pin) |
| **omp** | anthropic | **Mode 1** | envelope | same | host id |
| **opencode V1/V2** | four wires | **Mode 1** | envelope | same | host id |
| **dsh** | four wires | **Mode 1** | envelope | same | host id |
| **claude-code** | anthropic | **Mode 3 harvest** | transcript UUID (`identity-claude.ts`) | `identityChannelHarvest` 100 (or env) | **host id** (was h_) |
| **codex** | responses | **Mode 2 wire-native** | server lifts `input[].id` (#8276) | eg-on + new extraction logic | **host id** (was h_) |
| **codebuddy/goose/mcode** | — | **Mode 3 harvest** | transcript UUID | `identityChannelHarvest` | host id |
| **kimi/zcode** | — | **Fallback** (structurally unreachable) | h_ | — | h_ |
| **gemini** | — | **Fallback** (install-level only) | h_ | — | h_ |
| **hermes** | — | **Fallback** (zero signal; #8263 follow-up) | h_ | — | h_ |
| **crush/aider/jcode** | — | **Fallback** (no id) | h_ | — | h_ |

**Changes**: claude-code and codex upgrade from h_ content hash to **exact host id**; JS hosts upgrade from "full body + full id" to "envelope (increment + minimal body)"; remaining hosts keep the fallback.

---

## 5. Retirement (delete directly, don't leave landmines)

> Owner directive (m00444): **retirement = delete directly, especially the 0% ones**. No conservative "freeze→drain→delete" ladder; classify by "whether it still produces real traffic" into two categories.

### 5.1 Delete immediately (0% dormant / dead code — zero behavior change, pure burden reduction)

| Carrier | Gate | Status | What to delete |
|---|---|---|---|
| **C6 delta lane** | `pluginIncrementalTurns` **0** | Dormant, never GA'd | `src/agent/incremental-lane.ts`, `src/agent/incremental-client.ts`, POST `/__bili/plugin/turn` handler, rollout entry |
| **C3 watermark arm** | `pluginFullResendWatermark` **0** | Dormant (off after the #7960 incident) | The watermark part of `src/agent/pf-channel.ts` (`pfRequestHeaders`/`pfSuppressFullMsgIds`/`pfLearnStamp`), `pf-seq`/`pf-count`/`tail-ids` header logic, fastpath watermark evaluation, rollout entry |
| **C4 delta arm** | `pluginDeltaResend` 100 **but no emitter** | **Dead code** (the rollout comment itself admits "inert until a shim actually claims") | `PF_DELTA_HEADER`, `fastpath.ts evaluateDeltaResend`, rollout entry |
| **C7 WS checkpoint** | `wsDeltaContinuation` **0** | Dormant | WS `previous_response_id` incremental path, rollout entry (if the WS base channel is still used for non-incremental, keep the channel and delete only the incremental semantics — verify at implementation) |

> Deleting these **changes no default-install behavior** (they were never running); it just removes "future landmines" and "sources of confusion when reading code".

### 5.2 Absorbing the live carriers (Gen2 pin / Gen4 tail)

Owner question: are Gen2 (`biliMsgIds` full) and Gen4 (`#7064 §8` tail) "kept and marked deprecated", or "does eg-on have a new replacement (the envelope)?"

**Answer: the envelope IS the replacement (proven in §1.3). Not "kept and marked deprecated" — that is the rejected "patch". The correct action:**

1. **Envelope GA** (mode 1): JS hosts switch from stamping `biliMsgIds`/`x-bili-msg-ids` to stamping `x_bili_env`. `pluginEnvelope` 0→100 (requires the egress plane ON; §7 decision 1: eg-on GA's together with the envelope).
2. **Delete legacy client carrier code**: all adapter code that directly stamps the `biliMsgIds` body, stamps the `x-bili-msg-ids` header, or runs `pfIdTailForm`/`pfSuppressFullMsgIds` is deleted, replaced by envelope-attach.
3. **Keep `biliMsgIds`/`incomingMsgIds`/`incomingTailIds` as funnel-internal fields** — they are not "client carriers" but the **one consumption interface** (mode 2/3 server-side derivations also re-stamp into them, `handle.ts:1676-1680`). What gets deleted is "the client using it as a wire carrier", not the fields themselves.
4. **Retire the stage0 two-form rule** (§7 decision 4: retire as much as possible): the envelope uses `incomingMsgIds` (create) / `incomingTailIds` (append) — **two explicit fields** — no longer needing the "`biliMsgIds` one field, two forms disambiguated by length" hack. At implementation, verify whether stage0 can eat the explicit fields directly and retire the length-disambiguation logic.

**Why no long drain window is needed**: bili's host adapters (`src/agent/*.ts`) and the server are the **same npm package** `bili`, released and upgraded together. A user upgrades bili → the adapter speaks envelope, the server accepts envelope, self-consistent within the same version. **The only cross-version scenario is native hosts (codex/claude) — they never run bili adapters, never send C1/C2, and are completely unaffected by envelope GA** (they go through modes 2/3). So "envelope GA + delete legacy client carriers" can be **the same release**.

### 5.3 Deletion order (within a single release, to avoid intermediate states breaking functionality)

| Step | Action | Prerequisite |
|---|---|---|
| 1 | Envelope GA (`pluginEnvelope` 0→100) + eg-on + JS adapters switch to envelope-attach | Decision 1 (GA together) |
| 2 | Delete C6/C3/C4/C7 (0%/dead code) | Same release as step 1 (zero behavior change) |
| 3 | Delete `biliMsgIds`/`x-bili-msg-ids`/pf-channel client carrier code in JS adapters | After step 1 completes |
| 4 | Implement mode 2 (codex wire-native) + open mode 3 (claude/codebuddy/goose harvest gate) | Can parallel steps 1-3; each has its own gate |
| 5 | Doc corrections + lane table/lifecycle/deprecations registration | Wrap-up |

> **The only hard ordering constraint**: envelope GA must precede (or coincide with) legacy client carrier deletion — there must be no window where "legacy carriers are deleted, envelope not yet GA".

---

## 6. New work

### 6.1 Mode 1: envelope GA (client push)

- `pluginEnvelope` 0→100, **GA together with the egress plane** (§7 decision 1).
- JS hosts (pi/omp/opencode V1+V2/dsh) stamp `x_bili_env` via the envelope-attach SDK (already wired to four lanes, #8264).
- Server-side `parseEnvelope`→`envelopePinHandoff`→stage0 (already exists, no new code needed).

### 6.2 Mode 2: codex wire-native (server-side extraction, **new**)

- **Add `src/identity-codex.ts`**: lift each element's `id` (`msg_`/`fco_`/`rs_`, etc.) from the codex responses request body's `input[]`, all-or-nothing (any element without an id → the whole turn degrades, never a partial pin).
- Wire into the `handle.ts` funnel as the **4th identity source** (priority after body `biliMsgIds`/header/harvest, or parallel — decide at implementation; the responses wire currently "doesn't even have a harvest slot", so this is a net addition).
- Produce `{incomingMsgIds, incomingTailIds}` → the same stage0.
- **Zero client change** (the codex native binary doesn't change one line; the ids are minted by codex itself / returned by upstream, bili only reads).
- **Verification item** (left over from #8276): re-test id stability across turn/resume against the real ChatGPT backend (not the fake upstream); this machine has no codex login, needs the owner's environment or gate coverage.
- Gate: eg-on + new extraction logic (decide at implementation whether a separate rollout key is needed; leaning toward reusing eg-on, no new knob — owner-gated discipline).

### 6.3 Mode 3: claude/codebuddy/goose/mcode harvest (**open the gate, zero code**)

- `identity-claude.ts` already built, lane table WIRED (anthropic wire full path including row pinning).
- **Open the `identityChannelHarvest` gate** (0→100 or env `BILI_IDENTITY_HARVEST=1`; §7 decision 3: open now).
- The server reads `<CLAUDE_CONFIG_DIR|~/.claude>/projects/<encoded-cwd>/<sessionId>.jsonl` entry uuids to align (non-sidechain user/assistant rows; `/compact` only appends `type:"summary"` and doesn't touch original rows).
- codebuddy/goose/mcode on the same roster, their adapters already registered (`identity-sources.ts`).

### 6.4 Doc corrections and registration

- **Fix** `docs/identity-channels.md:77`: the misleading wording "#242/#1474 self-minted ids rejected" — the truth is **bili rewrote wire ids**, causing two production incidents (#242 = bili remapped an assistant message id beyond 64 chars → Codex 400; #1474 = sanitize altered an upstream-verified `rs_` reasoning id → 400), **not "using the client's own ids was the wrong direction"**. Lesson: **upstream/client-issued ids must pass through byte-verbatim**.
- **Fix** the kernel `responses.ts:270-284/560-565` "provider item id unstable across resends" comment — contradicted by #8276's measurement (measured stable); update after re-testing on the real backend.
- **Register** in `docs/lifecycle.md` (transition-switch ledger) + `docs/deprecations.md` (retirement register): record C6/C3/C4/C7 retirement, C1/C2 client carrier retirement.
- **Update** `docs/identity-channels.md` §2 lane table: the codex row from "deferred" to "mode 2 wire-native"; the claude-code row marked with the harvest gate opened.
- **This proposal**: after review passes, produce the English version + `.zh-CN.md` as a pair and register in `docs/index.md`.

---

## 7. Owner decisions (m00483; incl. m00605/m01000 revisions)

| # | Question | Decision |
|---|---|---|
| 1 | Envelope GA prerequisite (the envelope requires eg-on) | ~~eg-on GA's together with the envelope~~ → **Revised (m00605): eg-on stays opt-in, not on by default**. `pluginEnvelope`→100 reduces the envelope gate to eg-on: when eg-on is on, the envelope = the sole id protocol; when eg-on is off, the field is stripped and legacy (biliMsgIds) runs. **Therefore legacy carriers cannot be deleted (see §8.1).** |
| 2 | codex main path | **wire-native primary; harvest reading the rollout JSONL is not done** ✓ |
| 3 | claude harvest gate | **Open now** ✓ |
| 4 | stage0 two-form hack | **Verify, retire as much as possible** ✓ (but retirement deferred to eg-on GA, see §8.1) |
| 5 | Doc corrections (identity-channels.md:77 + kernel comment) | **Agreed** ✓ |
| 6 | §8 steps 2/3/4 (dead code + legacy carriers + two-form) deferred | **Agreed (m01000): defer to a follow-up PR, but the doc must state it clearly and the code must comment the retirement timing** ✓ |

---

## 8. Implementation order (two batches: this PR #8279 + follow-up)

### 8.1 This PR (#8279) lands = steps 1/5/6/7; steps 2/3/4 deferred (m01000 approved)

**Why steps 2/3/4 are deferred (delete dead code + delete legacy carriers + retire stage0 two-form):**

The original plan (§7 decision 1) was "eg-on GA's together with the envelope", so the envelope would become the sole id protocol and legacy carriers (`biliMsgIds`/`pf-channel`) could be deleted immediately. **But the owner revised (m00605): eg-on stays opt-in, not on by default.** Consequences:

- eg-on off (= all default installs) → the envelope gate `envelopeGateOn=eg-on && pluginEnvelope` is **false** → the envelope field is stripped → the client walks the **legacy `biliMsgIds`** path.
- If `biliMsgIds`/`pf-channel`/stage0 two-form were deleted at this point → **default installs (eg-on off) would completely lose their identity path, falling back to h_ content hash** (a real regression — every prefix cache invalidates).

So **legacy carriers cannot be deleted before eg-on GA**. The current state is the correct safety layering, not a patch:

| Install type | eg-on | Envelope | JS host (pi/omp/opencode/dsh) identity | codex/claude identity |
|---|---|---|---|---|
| **Default install** | off | Inactive (field stripped) | **legacy `biliMsgIds`** (kept) | **wire-native / harvest** (new in this PR, does not depend on eg-on) |
| **eg-on install** | on | Active (sole id protocol) | envelope `x_bili_env` | wire-native / harvest (under eg-on goes through the egress ledger) |

Key: **codex wire-native + claude harvest produce exact ids even with eg-on off** (via position-aligned pin; `stage0.ts:421` `isEgressPinLedger` is false when eg-on is off → walks the position contract; fullForm pin only needs `pluginLaneServerHistory` 100, not eg-on). So the owner's core goal (codex/claude getting exact ids) **is achieved on default installs**, no eg-on needed.

**This PR (#8279) lands:**
- Step 1: envelope GA (`pluginEnvelope` 0→100; eg-on still opt-in).
- Step 5: mode 2 codex wire-native (`responsesWireIds`→100 + `identity-codex.ts` + prepare-responses extraction).
- Step 6: mode 3 harvest gate opened (`identityChannelHarvest` 0→100).
- Step 7: doc corrections (this proposal + code `RETIRE` comments + identity-channels.md to be changed together with the follow-up).

**Deferred to the follow-up PR (steps 2/3/4):**
- Step 2: delete C6/C3/C4/C7 dead code (code already carries `RETIRE (#8279 §8.2, deferred)` comments in `rollout.ts`).
- Step 3: delete legacy client carriers (`biliMsgIds`/`x-bili-msg-ids`/pf-channel; code already carries `RETIRE (#8279 §8.3, deferred)` comments in `msgid-pin.ts`).
- Step 4: retire stage0 two-form (code already carries `RETIRE (#8279 §8.4, deferred)` comments in `stage0.ts`).
- **Prerequisite**: eg-on GA (only after the envelope becomes the default install's id protocol can legacy carriers be deleted).

### 8.2 Follow-up PR (pending eg-on GA)

Per the §5.3 deletion order, within the eg-on GA release:
1. Delete C6/C3/C4/C7 (zero behavior change, pure burden reduction).
2. JS adapters switch to the envelope (if not already) + delete `biliMsgIds`/`x-bili-msg-ids`/pf-channel client carrier code.
3. Retire stage0 two-form: eat the explicit `incomingMsgIds` (full) / `incomingTailIds` (tail) fields, drop the length disambiguation.
4. Doc corrections + lane table/lifecycle/deprecations registration.

**Verification** (each step): targeted tests; request-pipeline changes run the codex e2e (`ACP_TEST_E2E=1`); gate two-directional assertions; wire changes reason about both pluginMode vs proxy compression modes (AGENTS.md §6); the full verdict = remote CI.

**Risks and regressions**:
- Envelope GA is a wire change → two-directional assertions + two-compression-mode reasoning are mandatory.
- codex wire-native extraction is "all-or-nothing" — any element without an id degrades the whole turn, never a partial pin (#242/#1474 lesson: bili never rewrites upstream ids).
- Opening the harvest gate must confirm the double-gate (env/rollout) × loopback-only security boundary is not bypassed.
- Before deleting legacy carriers (step 3), the envelope must already be GA on that install type (hard ordering) — this is exactly why it's deferred.

---

## Appendix: key file index (this branch)

- Funnel: `src/server/handle.ts:1634-1682`
- Envelope server-side: `src/server/envelope.ts:140` (envelopeGateOn) / `:151` (parseEnvelope) / `:191` (checkAppendAnchor) / `:460-482` (envelopePinHandoff)
- Envelope SDK: `src/agent/envelope-attach.ts` / `src/agent/envelope-client.ts`
- Two-form/pin/stage0: `src/msgid-pin.ts` / `src/snapshot/stage0.ts:95-149`
- Client watermark state machine: `src/agent/pf-channel.ts` (`pfRequestHeaders:183` / `pfSuppressFullMsgIds:227` / `pfIdTailForm:263`)
- Watermark fastpath (server-side): `src/server/fastpath.ts` (`evaluateDeltaResend:650` / `PF_SEQ_HEADER:50` / gate: `prepare-openai.ts:247`)
- delta lane: `src/incremental-lane.ts` (`INCREMENTAL_TURN_PATH:71` / `incrementalTurnsEnabled:767`), `src/agent/incremental-client.ts`
- harvest: `src/identity-harvest.ts` / `src/identity-sources.ts` / `src/identity-claude.ts`
- rollout registry: `src/rollout.ts:49-184` (each feature percent)
- egress plane: `src/storage/egress-record.ts` / `src/knobs.ts` (`egressPlaneGateOn`)
- kernel content hash: `kernel/src/wire/message-id.ts:32` (`deriveMessageId`); `kernel/src/wire/responses.ts:270-284,560-565` (the comment ignoring wire item.id, pending fix)
- Gates: pluginLaneServerHistory 100 (`rollout.ts:108`) / pluginMsgIdIncremental 100 (`:121`) / pluginEnvelope 0 (`:128`) / pluginDeltaResend 100 (`:146`) / pluginIncrementalTurns 0 (`:56`) / pluginFullResendWatermark 0 (`:70`) / wsDeltaContinuation 0 (`:80`) / identityChannelHarvest 0 (`:176`) / egressPlane structurally lazy (`:165`)