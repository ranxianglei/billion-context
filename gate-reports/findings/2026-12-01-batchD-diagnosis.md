# Gate findings — 2026-12-01 (batch A/D + resume batches)

Diagnosis record for every red/blocked/crash cell observed on
`f2151492`–`380d7bf8` against upstream `qwen3.8-27b-w8a16` (8299). Each
entry: cell(s), evidence, verdict class, disposition. Findings are the
gate's product input — a "red kept" entry is a signal for the owner,
not noise to be averaged away.

## 1. Product signals (kept red — owner decisions needed)

### 1.1 Fold timing is nondeterministic at the threshold boundary (S0 A1, 3/4 cells)
Cells: `dsh-IC-IC-S0-CB`, `dsh-IR-IR-S0-CB`, `dsh-AM-AM-S0-CA` (A2/A3 additionally on `dsh-IR-IR-S0-CA` and `dsh-AM-AM-S0-CA`, see §1.2).

Observed: after an expectFold turn where the model ran a long tool loop
(e.g. S0-CB t5: three mid-turn folds at 63/67/57% shrink), the
immediately-following no-content turn opens with another fold (65%).
Recent tool outputs are protected from folding, so a threshold-driven
engine keeps the context at its fold line and re-folds at the next call.

This is exactly the user-requested ②.4 (frequent compression) / ②.8
(unsolicited compression) observation — the gate now measures it, and
the measurement says: on this model/wire mix, threshold-boundary
sessions fold repeatedly on no-content turns. Disposition: kept red +
candidate product issue (fold hysteresis / threshold semantics) to be
filed after S5/S6 data converges (open objective).

### 1.2 Post-fold recall instruction flakiness (cross-wire, model behavior)
Cells: `dsh-IR-IR-S0-CA` (D6 t5a DONE miss, A2 folds=1/2, A3),
`dsh-IR-IR-S0-CB` (A1+A2+A3); S5 resume batch: `dsh-IR-IR-S5-CA` o1
missed the KYRATHE codeword after a 98% fold while `dsh-IR-IR-S5-CB`
recalled it fine on the same scenario (flaky, not deterministic);
`dsh-AM-AM-S5-CA` o1 final narrated the chunks just read ("Chunk 8 done
(offset 246): S23 ... S25 GATE-MARK-S25-ROPHELI ...") instead of
answering with the S40 title — an AM-wire variant of the same
instruction non-compliance; `dsh-IC-IC-S5-CB` b7/l4 and
`dsh-IR-IR-S5-CB` l4 returned whitespace-only finals (`"\n\n\n\n"`),
the 8299 reasoning model's occasional empty-completion artifact
(guarded now by the turnDsh single retry, `380d7bf8`).

Two distinct model behaviors, one gate signal: (a) the model does not
reliably execute "answer with the exact title line" after deep folds on
any wire (IR drops the codeword, AM narrates instead); (b) it
occasionally returns an empty completion mid-batch. Neither is a bili
defect — the proxy relayed and folded correctly in every case — but
these reds are the matrix *showing* the recall degradation under load,
which is exactly what the regression is for. Disposition: kept red;
re-runs of the two CB cells queued with the retry in place.

### 1.3 Fork on egress-plane fresh store → 500 (issue #8061)
All `*-S1-*` cells: `POST /__bili/replicas` → `500 no such table:
messages`. KDD #25 contract (store.ts:640-641) requires the egress-on
read path to work on a 7-table instance; the fork materialization path
reads `messages` unguarded (candidates: `messagesForIds` store.ts:3324,
`messageContentByRefNums` 3375-3408). Filed as issue #8061; S1 cells
stay red until the fix lands, then re-run.

### 1.4 Session rewind does not exist (issue #8062)
All `*-S3-*` cells fail B7 "rewind feature missing — red by design
(regression-first)". The probe (driver s3) finds no rewind/undo
endpoint; `scen {kind:"rewind-attempt", available:false}`. Filed as
feature issue #8062 with acceptance sketch. This is the headline
example of the user's "regression drives features" principle.

### 1.5 Second-host confirmation: pi shows the same model-behavior flakiness (S0, 4/6 cells)
First real-model pi data (wave after the shared npm-cache fix; IC-CB + AM-IR-S6
crashed in materialize on a 3 KiB/s npm download — re-queued, not a code bug):

| cell | calls/folds | red bits | shape |
|---|---|---|---|
| pi-IC-IC-S0-CA | 9/0 | D6 A2 A3 | total instruction non-compliance: no corpus reads, no folds, no recall (p50 5.8s) |
| pi-IR-IR-S0-CA | 7/0 | D6 A2 A3 | partial compliance: codewords recalled at t1/t2/t5 but 0 folds fired; t5a final drifted from DONE |
| pi-AM-AM-S0-CA | 17/2 | D6 A1 A2 A3 | EARLY fold pattern: folds fired in the expectNoFold turn (A1), then expected folds never came (A2/A3) |
| pi-AM-AM-S0-CB | 10/0 | D6 A2 A3 | no folds, recall miss (steady 75.3%, p50 16s) |

The §1.1/§1.2 families are now cross-host (dsh + pi): same model (8299 qwen),
different client lane — behavior flakiness sits with the model × S0 driver
instruction shape, not with the dsh lane. H6 was NOT red on any pi cell
(pi's msgid plane delivers; partial-degradation pattern differs from dsh).
Kept red per the regression-first principle.

## 2. Gate instrument bugs (fixed on mainline — cells re-run)

| # | Symptom | Root cause | Fix (commit) |
|---|---------|-----------|--------------|
| 2.1 | assert main: `cell.s` always wrong → B7 never enforced, owned-bits off | regex group off-by-one `m[3]/m[4]` on a 3-group pattern (selftest called evaluate() directly so it never surfaced) | assert.mjs:472 `m[2]/m[3]` (0fa199c1) |
| 2.2 | H5 false red on S4 | fold blocks persist inside the live sqlite session index; hash-pinning of `sessions/index.db*` (BULK family) across restart rounds always "drifts" | H5 skips BULK sqlite family; no standalone block artifacts → collect (656300b7; verified by re-adjudicating 3 S4 scratches → pass/warn/pass) |
| 2.3 | S4 ×6 crash in 5s (`no API key for provider route deepseek-official`) | driver never wrote initial config / started proxy before t1; dsh fell back to the profile default | s4-dsh.mjs initial writeConfig+startProxy (97b2010f) |
| 2.4 | S5 A4 false red (4/4 cells) | burst phase turns each read 10 corpus lines → tool results accumulate → the 16384 window legitimately folds mid-burst; expectNoFold physically unreachable | burst turns are content-free probes (`Reply with exactly: DONE`), isolating frequency (A4) from size (A5) (9527fb5d) |
| 2.5 | S5 B2 false red | steady-window excluded fold-turn calls and post-switch/restart warmup but not post-fold calls (prefix rewritten → radix misses 0%/53%) nor post-restart fresh-session cold calls | steadyCalls warmup kinds += `fold`, `proxy-restart` (9527fb5d) |
| 2.6 | AM wire long generations lost input usage → B1/A distorted | recorder kept only a 256KiB rolling tail; Anthropic `message_start` (the input usage) is in the first SSE event, so any stream >256KiB (a 309s verbose t5 reply) lost it | recorder keeps 16KiB head + tail with a non-data-line truncation marker (c2f65290) |
| 2.7 | every `upstream.jsonl` started with a non-JSON banner line | recorder banner went to stdout, which cell-core pipes into OUT | banner → stderr (c2f65290) |
| 2.8 | whitespace-only finals failed D6 (S0-CB t6, S5-CB b7/l3: `"\n\n\n\n"`) | upstream reasoning model occasionally returns an empty completion — pure model artifact, not bili | dsh turn driver: one same-session retry with `scen turn-retry` event (380d7bf8) |
| 2.9 | S2 ×6 blocked | driver probed the relay with default egress paths, but `RECORDER_ROUTE "model=url /chat/completions"` rewrites all egress paths — relay only serves `/chat/completions` | route-aware probe: form-b specs probe `relayUrl<rewrittenPath>` (IC body); non-IC wires block honestly (7f250b92) |
| 2.10 | pi cells blocked "cannot serve egress wire IC: undefined" | s0-pi called the async boolean `wireProbe` without await and read `.ok` off the Promise → always undefined; selftest-pi never runs driver.run() so it stayed green | s0-pi.mjs awaits wireProbe (a14c9e3d) |
| 2.11 | S6 ×6 crash in 5-6s (same MISSING_CREDENTIAL as 2.3) | s6-dsh had the same missing initial config before t1 | s6-dsh.mjs initial writeConfig+startProxy (a14c9e3d) |

## 3. Environment facts (ENV-BLOCKED, recorded not red)

- **GA egress wire**: 8299 has no `/v1beta/models/...` endpoints (404) → all GA-door cells ENV-BLOCKED; the 4×4 off-diagonal is NA by the 2026-12-01 ruling (line-preserving proxy, src/config.ts:57-70) except S6.
- **relay 18081**: serves only `POST /chat/completions` (openai-completions). S2 IR/AM/GA cells stay ENV-BLOCKED until a relay that serves those wires at the rewritten path is available.

## 4. Model facts (8299 qwen3.8-27b-w8a16, observed)

- Reasoning model on the IR wire does not reliably follow multi-chunk
  read instructions (§1.2).
- Occasional whitespace-only completions (§2.8).
- One 309s single-call generation >256KiB (AM t5) — long run-on
  behavior that stresses tail-only captures (§2.6).
- Cache behavior: 94-99% hit on stable prefixes; post-fold first call
  0-53% depending on whether the same content is re-read (radix
  dependent); flush endpoint returns 400 on this build (B8 preconditions
  degrade to collect).

## 5. Baselines & coverage

- S0 baselines committed: `gate-reports/runs/baseline-2026-11-30T18-59-10-838Z-dsh-IC-IC-S0-CA` (13 calls / 2 folds / steady 56.6% / p50 13.2s) and `...-881Z-dsh-AM-AM-S0-CA` (25 calls / 7 folds / steady 67% / p50 7.1s).
- Matrix after 4×4 ruling: 928 raw / 696 N-A / 232 effective (182 mainstream + 50 extended).
- Coverage page: `gate-reports/coverage.md` (regenerated a71e6c23).
