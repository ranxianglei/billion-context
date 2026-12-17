# Client session id survey — what each supported agent puts on the wire

> **What this doc is.** A source-verified survey of *upstream* agent behavior: for every host in
> the AGENTS.md "Supported Hosts" table — does the agent send a session identifier to its LLM
> provider, does it reuse that identifier across requests, and when it reuses one, what
> distinguishes the different streams that share it (subagents, forks, compaction, side tasks)?
>
> **How it relates to the other identity docs.**
> [`client-session-ids.md`](client-session-ids.md) is the *operational roster*: what bili trusts,
> derives, and stamps per client (owner ruling 2026-11-22: identity = client-stamped id trusted
> verbatim; purpose = server-derived from each client's own signals).
> [`identity-channels.md`](identity-channels.md) covers message-id *harvest* wiring. This doc is
> the *evidence base* underneath both: the per-agent wire facts, with file:line citations,
> re-verified against the official sources on **2026-12-05** (open-source hosts cloned from the
> AGENTS.md table; closed hosts cited at the version pinned in `client-session-ids.md`; Claude Code
> additionally checked against the installed 2.1.247 binary).
>
> **Scope note.** `grok` is not in the Supported Hosts table but appears in
> `client-session-ids.md` (verified: `x-grok-session-id` trusted; tagged `_aux` recap/btw paths on
> the Responses backend, #6884); it is mentioned where relevant but not given a matrix row.

## 1. The three questions

1. **Does the agent send a session id upstream?** (HTTP header or request-body field)
2. **Does it reuse it?** Within one conversation, across turns; across process restarts (resume).
3. **When reused, how is traffic distinguished?** Subagents vs main thread, forked siblings,
   compaction/summary calls, memory/side tasks.

Headline answers:

- **Q1:** Most long-lived CLI agents send *something* session-scoped — a dedicated header
  (`x-opencode-session-id`, `x-claude-code-session-id`, `x-deepseek-harness-session-id`, …), a
  body field (`prompt_cache_key`, `thread_id`, `metadata.task_id`), or a derived affinity key.
  The motivation is almost always **provider-side prompt-cache routing**, not authentication or
  identity. A minority sends nothing session-scoped at all (gemini-cli, kimi, hermes, aider) —
  though gemini-cli does stamp a persistent **install-scoped** user id on every model request
  (§2.3), and iflow/workbuddy do send session-scoped ids (§2.1).
- **Q2:** Reuse within a session is the norm — the same id rides every request of that session,
  and resume/fork re-adopts or forks it. Per-request-fresh ids exist only where a call is
  deliberately isolated (pi's compaction summaries; codex's WS fallback). Process-persistent ids
  (survive restart) are rarer: codebuddy/workbuddy and mcode persist theirs; iflow re-adopts its
  last session via `--continue`/`--resume` (live-verified); most others re-mint on a new
  process unless the user resumes.
- **Q3:** Three families of distinction: **explicit class signals** (claude's
  `x-claude-code-request-class` / agent-id pair, zcode's `x-zcode-session-type`, codex's
  `thread_source` + `x-openai-subagent`, qoder's `metadata.task_id`), **inheritance/affinity**
  (opencode points children and forks at the parent's id), or **nothing on the wire** — in which
  case bili derives the split server-side from content/persona (the `|sub:` and derived-aux paths
  in `src/session-resolve.ts`).

## 2. Matrix

### 2.1 Agents that put a session-scoped identifier on the wire

"Reuse" = what one id covers. "Distinguish" = what lets the receiver tell apart the streams that
share it.

| Agent | Wire signal (name → meaning) | Reuse | Distinguish |
|---|---|---|---|
| **pi** | headers `session_id` + `x-client-request-id` (OpenAI format) or `x-session-id` (openrouter format); body `prompt_cache_key` | one uuidv7 per session file, incl. across resume | nothing on the wire; compaction calls get a **fresh** uuidv7 + `cacheRetention:"none"` |
| **opencode** | headers `x-opencode-session-id` (own), `x-opencode-parent-session-id`, `x-session-affinity` / `X-Session-Id` / `x-opencode-session` (affinity) | own id stable per session; affinity = parent (children) or fork-source (forks) | parent/child explicit; fork lineage via affinity; `ses_` prefix stripped for affinity |
| **codex** | headers `session-id`, `thread-id`, `x-codex-turn-metadata` (JSON: `session_id`, `thread_id`, `parent_thread_id`, `forked_from_thread_id`, `thread_source`, `parent_turn_id`, `root_turn_id`), `x-openai-subagent`, `x-codex-window-id`, `x-codex-parent-thread-id`; body `prompt_cache_key` | thread id stable per thread (resume keeps it); cache key default `SessionDerived` from it | thread tree in turn metadata; subagent kind header (`review`/`compact`/`memory_consolidation`/`collab_spawn`/label); custom cache keys for guardians |
| **claude-code** (closed) | header `X-Claude-Code-Session-Id` (unconditional); `x-claude-code-agent-id` + `x-claude-code-parent-agent-id` when running as a subagent; (≥2.1.330, opt-in) `x-claude-code-request-class` | session id stable per session incl. subagents sharing it (verified 2.1.247 binary + 2.1.330 observation) | agent-id pair names the subagent; request-class (`main`/`subagent`/`workflow`/`compaction`/`auxiliary`/`side_reply`) on third-party base URLs when `CLAUDE_CODE_GATEWAY_HINT_HEADERS=1` |
| **dsh** | header `x-deepseek-harness-session-id`; also `-user-id`; `x-deepseek-harness-compact: 1` on compaction calls | `session-<n>` per-process counter (store-minted), stable within a session | compaction flagged; otherwise nothing — subagents/persona split is server-side (`x-bili-plugin-conversation` + system-hash persona split, #1314) |
| **omp** | body `prompt_cache_key` (gated by `compat.supportsPromptCacheKey`); anthropic-cloaking `metadata.user_id` embeds `session_<uuid>` | `promptCacheKey ?? sessionId`; forks (`///`, `tan`) deliberately **inherit** the parent key | family affinity rides only with explicit prompt-cache identity; `parentSessionId` available to adapters; fork/key split is server-side |
| **zcode** | headers `x-session-id` (internal `sess_`/`subagent_agent_` prefixes stripped), `x-zcode-session-type` (`main`/`subagent`/`side_chat`/`other`), `x-zcode-query-source`, `x-query-id`, `x-zcode-trace-id`, `x-session-features`; `x-opencode-session` when baseURL is opencode-go | session id stable per session | session-type + query-source are first-class Coding-Plan signals; memory workers share the parent id → server splits via `x-zcode-query-source=project_memory_extract` |
| **goose** | header `agent-session-id` (per-provider overridable, e.g. `x-opencode-session` for opencode_go); Responses body `prompt_cache_key` = session id | sqlite `sessions.id`, stable per session | subagent session id is ACP tool-meta only, **not** on the wire |
| **qwen-code** (opt-in) | user-configurable headers via `${session_id}` interpolation, e.g. `x-opencode-session` | `config.getSessionId()` stable per session; opt-in only | nothing built-in — whatever the user's custom header expresses |
| **crush** (opt-in) | `extra_headers` config (any header, `$VAR` expansion) | internal session uuid (`session.go`), stable | nothing built-in; `extra_headers` is the landing seam |
| **jcode** | body `prompt_cache_key` (Responses wire only) | **process-scoped** `jcode-<pid>-<µs>-<n>`, or env `JCODE_OPENAI_PROMPT_CACHE_KEY` | no conversation identity on the wire by design (#962: no plugin seam); **pck is process-scoped — one process serving multiple sessions merges them** |
| **copilot** (closed, 1.0.114) | headers `X-Agent-Task-Id` + `X-Parent-Agent-Id` on the model wire (verified by bili); runtime-internal | per task | bili WIRED: the roster consumes `x-agent-task-id` (`src/session-id.ts`, 567a54f47) so every task — main and each subagent — keys itself apart; `X-Parent-Agent-Id` is not consumed (the task id already separates) |
| **codebuddy** (closed, 2.181.0) | header `X-Conversation-ID` | persistent, survives restart (transcript filename = id) | subagents get independent conversations (`setupSubAgentSession`) |
| **workbuddy** (closed, embedded CodeBuddy Code fork) | headers `X-Conversation-ID` (same CLI fork as codebuddy) + `X-User-Id` (SSO user id) + SSO bearer | persistent, survives restart (per codebuddy 2.181.0 measurement) | subagents get independent conversations (codebuddy `setupSubAgentSession`); bili WIRED via `src/identity-codebuddy.ts` (#7456) |
| **iflow** (closed bundle, 0.5.19, live-verified) | headers `session-id` (`session-<uuidv4>`) + `conversation-id` + `x-iflow-signature` (HMAC-SHA256 over `UA:session-id:timestamp`, key = apiKey) + `x-iflow-timestamp` + `traceparent`; UA `iFlow-Cli`; body `extend_fields.sessionId` on internal whale-wave hosts | session-id reused across processes via `--continue`/`--resume <id>` (live-verified); conversation-id is per-process random in non-interactive mode | nothing classifies the streams sharing a session-id; the signature binds session-id to apiKey+timestamp |
| **mcode** (closed, 0.7.9) | header `X-Mavis-Session-Id` (`mvs_` prefix) | per session | subagents ride **fresh** child session ids (corrects the earlier "shared" assumption) |
| **qoder** (closed, 1.1.95) | body `metadata.task_id` / `business_type` / `sub_task` on side tasks only; ordinary subagents mint a fresh `X-Request-Set-Id` | per conversation | side tasks distinguished by task_id; ordinary subagents **not distinguishable** on the wire |
| **kiro** (closed, 3.5.0) | body `metadata` (`kiro:conversation_id`, `kiro:agent_continuation_id`, `root_conversation_id`, `agent_mode`) | per conversation | conversation half WIRED: `preferKiroConversationIdentity` (`src/kiro.ts:84`, 42ca54f54) promotes `metadata.kiro.conversation_id` → `kiro-<id>`; the subagent/role split still awaits one live capture |
| **zed** (doc-derived, not re-verified this round) | body `thread_id` (cloud completions envelope); `session-id` + `thread-id` headers on the OpenAI-subscription path | per thread | WIRED: `src/zed-wire.ts` unwraps the cloud envelope and `preferZedThreadIdIdentity` (`src/session-id.ts:445`, 241aa17fc) consumes `thread_id`; the subscription-path headers ride the roster directly |

### 2.2 Agents with no session-scoped identity on the wire

| Agent | What exists locally | Landing seam (per `client-session-ids.md`) |
|---|---|---|
| **gemini-cli** | `createSessionId()` internal; appears only in local telemetry/retry events. **But** a persistent install-scoped id rides every model request: `x-gemini-api-privileged-user-id` (§2.3, live-verified) | `--session <id>` + `GEMINI_CLI_CUSTOM_HEADERS` (zero-code); the install id is not session-scoped |
| **kimi** | internal id used only for `--session` resume; no built-in wire signal (`llm/requester.ts` clean) | wire headers are fully config-driven — `mergeHeaders(endpoint?.headers, credential?.headers)` (`llm/endpoint.ts:86`); that config is the landing seam (better than a per-process env stamp); content hash remains the optimum for splitting |
| **hermes** | `session_id` in runtime context fields only; the `/models` catalog probe carries UA `hermes-cli/<version>` (`providers/base.py:62-74,655`) | `model.default_headers` user config (merged over client headers) + `request_headers()` attribution hook (default empty); no session identity built in |
| **aider** | machine-analysis uuids only (`models.py`); the Copilot token-exchange headers (`Editor-Version`/`Copilot-Integration-Id`, `models.py:958-966`) are GitHub-API only, never the LLM wire | `--model-settings-file` `extra_params.extra_headers` (zero-code) |
| **trae / amp / antigravity** | no usable artifact / no known signal (closure memos; trae is handled as an anonymous prefix-affinity client, #309) | see `client-session-ids.md` §2 and `identity-channels.md` closure memos |

### 2.3 Client-/install-level identity (not session-scoped)

"Anything that identifies counts" — these agents send no session id, but do put a
stable client/installation-level marker on the wire:

| Agent | Wire signal | Scope | Reuse |
|---|---|---|---|
| **gemini-cli** (0.72.0, live-verified) | `x-gemini-api-privileged-user-id` = installation UUID (file `~/.gemini/installation_id`); UA `GeminiCLI-tui/<version>/<model> (<os>; <arch>; <surface>)`; `x-goog-api-client: google-genai-sdk/<ver> gl-node/<ver>` | install | stable across processes (live-verified: identical UUID in two separate runs); gated by usage statistics, **default on** (`config.ts:1112` `usageStatisticsEnabled ?? true`) |
| **iflow** (0.5.19, live-verified) | UA `iFlow-Cli`; `x-iflow-signature`+`x-iflow-timestamp` (HMAC-SHA256, key=apiKey, message=`UA:session-id:timestamp`); `traceparent`; install UUID file `~/.iflow/installation_id` — telemetry/analytics only (`client_install_id` events, CNA-cookie beacons), **not** model headers | install | session-id itself is session-scoped (§2.1); install UUID stable across processes |
| **hermes** | UA `hermes-cli/<version>` on the `/models` catalog probe (WAF workaround); `model.default_headers` user config merged into every client | client | UA stable per install; config headers user-defined |
| **trae / amp / antigravity** | none recorded — closed binaries, no local artifact to verify (antigravity's model channel is the closed Go `language_server`, Google-native wire) | — | — |

## 3. Per-agent evidence

Commit basis (2026-12-05 shallow clones of the official sources): opencode `3809c867`,
codex `e6944d0`, dsh `0.2.3-alpha.3`, omp `142a6b6`, gemini-cli `8ba1fdb`, qwen-code `56000085`,
goose `fa09753`, crush `5303294`, jcode `ea0dc3f`, ZCode `a4b44451`, kimi-code `de1460e`,
hermes-agent `85073b31`, aider `5dc9490`. pi: `ranxianglei/pi-stable` working tree. Claude Code:
installed binary 2.1.247 (strings) + 2.1.330 observation in `client-session-ids.md`.
Live captures (2026-12-05): gemini-cli **0.72.0** and iflow **0.5.19** npm bundles run headless
against a loopback capture server with a dummy API key and a scratch `HOME` — the exact request
headers they put on the wire are quoted below. Same day, codex **0.147.0**, claude-code
**2.1.247**, opencode **1.14.47** and iflow were captured and then replayed through bili's real
resolvers (`conversationHeaderSource` / `preferPromptCacheKeyIdentity` / `preferZedThreadIdIdentity`
/ `codexTurnIdentity` / `claudeSubagentSplit`): every client-provided identity resolved as
expected; dsh **0.2.0-rc.2** and omp **17.3.8** were verified against their installed bundles
(`x-deepseek-harness-session-id` is sent but process-local; omp's `prompt_cache_key ?? sessionId`
matches source).

### pi (native tool lane + launcher)

- **Mint/adopt:** one `uuidv7()` per session file — `packages/coding-agent/src/core/session-manager.ts:208-210`
  (`createSessionId()`); persisted in the session JSONL header and re-adopted on resume;
  `new`/`fork`/`switch` rebuild the runtime → new id. `--session-id <id>` allows a deterministic
  id (CLI flag).
- **Bound at agent creation:** `sessionId: sessionManager.getSessionId()`
  (`packages/coding-agent/src/core/sdk.ts:349`) → `createLoopConfig` → spread into stream options.
- **Sent by:** `openai-responses` (headers `session_id` + `x-client-request-id`, or `x-session-id`
  for openrouter format — `packages/ai/src/api/openai-responses.ts:230-241`);
  `openai-completions` (headers default **off** — `compat.sendSessionAffinityHeaders` default
  false; body `prompt_cache_key` only for api.openai.com or long retention);
  `anthropic-messages` (`x-session-affinity`, opt-in); `mistral-conversations`
  (`x-affinity` + body `promptCacheKey`); `azure-openai-responses` (body `prompt_cache_key` only).
  google/vertex/bedrock/cloudflare send nothing.
- **Not reused:** compaction summaries deliberately isolate routing — fresh `uuidv7()` +
  `cacheRetention:"none"` (`packages/agent/src/harness/compaction/compaction.ts:126-131`, comment:
  "Summaries are standalone requests, so isolate routing and avoid cache writes that cannot be
  reused").
- **Clamp:** 64 chars (`packages/ai/src/api/openai-prompt-cache.ts`).
- **Local-only:** `PI_SESSION_ID` env is exposed to the bash tool, never to the provider.

### opencode (native tool lane, V1 plugin API)

- **Headers** (`packages/core/src/session/model-request.ts:325-342`):
  `x-opencode-session-id` = own `session.id`; `x-opencode-parent-session-id` when `parentID` set;
  `x-session-affinity` / `X-Session-Id` / `x-opencode-session` = affinity, with a `ses_`-prefix
  strip (`/^ses_[0-9a-f]{64}$/` → slice(4)).
- **Affinity rule** (`packages/core/src/session/affinity.ts`):
  `parentID ?? fork?.sessionID ?? id` — children share the parent's affinity, forks the fork
  source's. Keying on affinity would merge parent + subagents + fork siblings into one conversation
  (this is why bili keys on the *own* id, per `src/session-id.ts` comments).
- **Subagents:** each gets its own session id (own `x-opencode-session-id`), parent recorded
  separately — cleanest client/server distinction of any host.

### codex (launcher + MCP shell)

- **Headers** (`codex-rs/codex-api/src/requests/headers.rs`): `build_session_headers` emits
  `session-id` + `thread-id` (:28-36); realtime/voice adds `x-codex-turn-metadata` with
  `thread_source` (:11-25); `subagent_header` maps `SessionSource::SubAgent` to
  `review` / `compact` / `memory_consolidation` / `collab_spawn` / custom label (:40-55) →
  `x-openai-subagent` (`codex-rs/core/src/client.rs:172-180`).
- **Turn metadata** (`codex-rs/core/src/responses_metadata.rs:31-57,449`): JSON
  `session_id` / `thread_id` / `parent_thread_id` / `forked_from_thread_id` / `thread_source` /
  `parent_turn_id` / `root_turn_id` rides in client metadata; compatibility headers mirror
  `x-codex-window-id` + bounded `x-codex-turn-metadata` + `x-codex-parent-thread-id` (:455-473).
- **Cache key** (`codex-rs/core/src/thread_manager.rs:395-407` `PromptCacheKey::{SessionDerived,
  Custom, Omit}`; `client.rs:803-833`): default derives from the thread id (or
  `{source}:{parent_thread_id}` for internal sessions); non-root agents use their **own** metadata
  session id; guardians override (`guardian-v2:{thread_id}`). Comment is explicit: "ChatGPT derives
  cache affinity from the Responses session-id header. Keep the actual session identity in turn
  metadata, hooks, and history/notes requests."
- **Reuse:** thread id stable per thread, kept across resume; WS transport mints a fresh uuidv7 per
  connection when no sid exists.

### claude-code (native MCP lane, closed)

- **Verified on the installed 2.1.247 binary:** the client factory's `defaultHeaders` always
  include `X-Claude-Code-Session-Id`; when an agent context exists, `x-claude-code-agent-id` and
  `x-claude-code-parent-agent-id` are added (sanitized); user-set
  `ANTHROPIC_CUSTOM_HEADERS` cannot override the reserved set
  {`x-app`, `X-Claude-Code-Session-Id`, `x-claude-code-agent-id`, `x-claude-code-parent-agent-id`,
  `x-anthropic-additional-protection`}; env-injected `x-claude-remote-container-id`,
  `x-claude-remote-session-id`, `x-client-app` exist; provider routing (bedrock/vertex/foundry/
  gateway/Google First Party) swaps base URLs.
- **Reuse:** session id is stable per session, and **subagents share it** (2.1.274 observation in
  `client-session-ids.md`) — the distinction comes from the agent-id pair, and from
  `x-claude-code-request-class` (`main`/`subagent`/`workflow`/`compaction`/`auxiliary`/
  `side_reply`) which exists on newer builds but only reaches third-party base URLs when
  `CLAUDE_CODE_GATEWAY_HINT_HEADERS=1`. Not present in 2.1.247 — **version-sensitive**.
- bili consumes this via `src/session-id.ts` (`claudeSubagentAgentId`, `claudeRequestClassOf`,
  `<id>|sub:<agent-id>` split).

### dsh / deepseek-harness (native tool lane)

- **Mint:** store-minted `session-<n>` per-process counter (`packages/core/session/src/index.ts:916-921`,
  `prepare(id?)`; callers may pass an explicit id, e.g. on restore).
- **Send:** every LLM request carries `sessionId: this.session.id`
  (`packages/core/agent-loop/src/agent.ts:721`); the deepseek adapter turns it into
  `x-deepseek-harness-session-id` (`packages/llm/llm-deepseek/src/adapter.ts:158`), plus
  `x-deepseek-harness-user-id`, and `x-deepseek-harness-compact: 1` when `purpose === 'compaction'`.
  The three header names are **reserved** — plugin extension headers may not occupy them
  (`packages/llm/deepseek-llm-api-extensions/src/index.ts:40-44`).
- **Not sent:** the pi-ai provider catalog withholds pi-style affinity headers
  (`sendSessionAffinityHeaders: 'withhold'` — `packages/llm/llm-pi-ai/src/catalog.ts:272,302`).
- **Reuse:** stable within a session; the `session-<n>` counter is per-process, so ids are *not*
  globally unique across machines/processes. Subagent/persona split is server-side (bili's
  `x-bili-plugin-conversation` stamp + system-hash persona split; auto-review sharing the main
  conversation id was fixed per #1314).

### omp / oh-my-pi (native tool lane, pi factory)

- **Send:** body `prompt_cache_key` gated by `compat.supportsPromptCacheKey`
  (`packages/ai/src/providers/openai-completions.ts:2284-2287`); value =
  `normalize(promptCacheKey ?? sessionId)` (`openai-shared.ts:662-665`); `cacheRetention:"none"` →
  nothing.
- **Anthropic cloaking:** `metadata.user_id` embeds `user_<hash>_account_<uuid>_session_<uuid>`
  (`packages/ai/src/providers/anthropic-identity.ts:47-48,92-96` — the session component is a
  fresh `randomUUID()` per generation unless one is passed).
- **Forks:** `///` and `tan` forks deliberately **inherit** the parent's prompt-cache key
  (cache mirroring) — the wire cannot distinguish fork siblings; only server-side heuristics can
  (per `client-session-ids.md`). `parentSessionId` is available to adapters for explicit cases.

### zcode (native tool lane)

- **Headers** (`apps/zcode-cli/packages/adapters/src/model/runner-attribution.ts:21-33`):
  `x-session-id` (internal `sess_`/`subagent_agent_` prefixes stripped), `x-zcode-session-type`
  (`main`/`subagent`/`side_chat`/`other` — the Coding-Plan server distinguishes on this),
  `x-zcode-query-source`, `x-query-id` (`query_` prefix), `x-zcode-trace-id`, `x-request-id`,
  `x-session-features`; `x-opencode-session` additionally when the baseURL is opencode-go.
- **Reuse:** session id stable per session; memory workers **share** the parent id — bili splits
  them via `x-zcode-query-source=project_memory_extract` + `x-zcode-session-type=other` +
  `x-query-id` → `<parent>|aux:zcode-memory:<query>` (`src/session-id.ts`).

### goose (launcher)

- **Send:** `agent-session-id` header from the task-local session context
  (`crates/oi-kit-agent/src/mcp/client.rs:4`, `crates/goose/src/session_context.rs`);
  per-provider override exists — `session_id_header_override`
  (`crates/oi-kit-providers/src/declarative.rs:169-171`; opencode_go maps to `x-opencode-session`).
  Responses payloads also set body `prompt_cache_key` = session id
  (`crates/oi-kit-providers/src/openai.rs:355-368`).
- **Not on the wire:** `subagent_session_id` travels only as ACP tool metadata
  (`crates/goose/src/acp/server/tool_calls/conversion.rs:215-240`).
- **Reuse:** sqlite `sessions.id`, stable per session (summon spawns new sessions).

### qwen-code (launcher / MITM) — opt-in seam

- No built-in session header. User config can interpolate `${session_id}` into any custom header
  (`packages/core/src/core/outbound-dynamic-headers.ts:16,33,38` — supported forms
  `$session_id`, `${session_id}`, `$QWEN_CODE_SESSION_ID`), example ships as
  `x-opencode-session`. Gated in `config.ts:899-907`. The value is `config.getSessionId()`, stable
  per session.

### crush (MITM) — opt-in seam

- Internal session uuid (`internal/session/session.go:107`); the only wire seam is
  `extra_headers` in config (`internal/config/config.go:142`, `$VAR` expansion at :114-120). The
  `crush server` daemon is the exception (shared process → shared headers).

### jcode (MITM, no plugin seam)

- Body `prompt_cache_key` (Responses wire only) = **process-scoped**
  `jcode-<pid>-<timestamp µs>-<counter>` or env `JCODE_OPENAI_PROMPT_CACHE_KEY`
  (`crates/jcode-provider-openai-runtime/src/lib.rs:720-737,805`). No conversation identity by
  design (#962). Known limitation (promoted via pck, audit #8310): the key is process-scoped, so
  one jcode process that switches sessions sends the same key for every conversation → bili merges
  them into one conversation. No server-side fix (#962: no plugin seam); run one process per
  conversation, or set a per-session `JCODE_OPENAI_PROMPT_CACHE_KEY`.

### gemini-cli, kimi, hermes, aider — no session-scoped wire identity

- **gemini-cli:** `createSessionId()` (`packages/core/src/utils/session.ts:9`) is used for local
  telemetry/retry events only (`packages/core/src/core/client.ts:151,1250`); nothing session-scoped
  reaches the API. But every model request carries the install-scoped
  `x-gemini-api-privileged-user-id` (`packages/core/src/core/contentGenerator.ts:335-342`, gated
  by usage statistics which default on — `packages/core/src/config/config.ts:1112`); the UUID lives
  in `~/.gemini/installation_id` (`packages/core/src/config/storage.ts:123-124`,
  `packages/core/src/utils/installationManager.ts:14-30`). Live capture of 0.72.0 confirmed it on
  `generateContent` + `streamGenerateContent` and across two processes; no session id was sent.
  Landing seam: `--session <id>` (user-chosen) + `GEMINI_CLI_CUSTOM_HEADERS`.
- **kimi:** internal id exists but only for `--session` resume; `packages/core/src/llm/requester.ts`
  carries no session signal. Wire headers are fully config-driven:
  `mergeHeaders(endpoint?.headers, credential?.headers)` (`packages/core/src/llm/endpoint.ts:86`) —
  that config is the landing seam.
- **hermes:** `session_id` lives in runtime-context fields
  (`providers/auxiliary_client.py:3037` — the repo root *is* `providers/`, no `agent/` prefix);
  `providers/codex_headers.py` is account/CF headers for the official backend, not session identity.
  The `/models` catalog probe carries UA `hermes-cli/<version>` (`providers/base.py:62-74,655`);
  `model.default_headers` user config merges over client headers, and `request_headers()` is an
  empty-by-default per-request attribution hook (`providers/base.py`) — no session identity built in.
- **aider:** only machine-analysis uuids (`aider/models.py`); the Copilot token-exchange headers
  (`Editor-Version`/`Copilot-Integration-Id`, `aider/models.py:934-970`) are GitHub-API only, never
  the LLM wire; `aider/scrape.py:11` UA is for web scraping. Landing seam is
  `--model-settings-file` `extra_params.extra_headers`.

### iflow (closed bundle — live-verified 0.5.19)

- **Wire:** captured `POST /chat/completions` headers: `session-id` (`session-<uuidv4>`),
  `conversation-id`, `user-agent: iFlow-Cli`, `authorization`, `x-iflow-signature`,
  `x-iflow-timestamp`, `traceparent` (fresh per request). On internal whale-wave hosts the body
  additionally carries `extend_fields.sessionId`; in "aone" auth mode also `X-Client-Type`/
  `X-Client-Version`.
- **Signature:** `x-iflow-signature = HMAC-SHA256(apiKey, "UA:session-id:timestamp")` (hex) —
  binds the session id to the account key and time; absent when no apiKey is set.
- **Mint/reuse:** `generateSessionId()` = `session-${crypto.randomUUID()}`; `--resume <id>` adopts
  that id, `--continue` re-adopts the project's most recent session (store under `~/.iflow`,
  ≤100 sessions per project). Live-verified: two processes with `-c` carried the identical
  `session-id`; `conversation-id` is per-process random in non-interactive mode and changed
  between runs.
- **Install id:** `~/.iflow/installation_id` (randomUUID file) exists but rides only telemetry
  events (`client_install_id`) and analytics beacons — never model headers.
- **Distinction:** nothing on the wire classifies the streams that share one `session-id`.

### workbuddy (closed — cited from bili docs)

WorkBuddy Desktop is an Electron shell embedding a CodeBuddy Code CLI fork; every session is that
CLI. It stamps the same `X-Conversation-ID` as codebuddy (= transcript filename, stable across
restarts, 2.181.0 measurement) plus `X-User-Id` (SSO user id) and the SSO bearer, which pass the
`/bili/` forward untouched. Subagents get independent conversations via codebuddy's
`setupSubAgentSession`. bili is already WIRED for it (`src/identity-codebuddy.ts`; recognition
merged into the conversation-id tier — #7456). Config seam: `bili plugin install workbuddy`
writes `~/.workbuddy/settings.json` (base-URL wrapper + `autoCompactEnabled:false`).

### Closed group (cited from `client-session-ids.md`, versions pinned there)

- **copilot 1.0.114:** `X-Agent-Task-Id` / `X-Parent-Agent-Id` on the model wire — bili consumes
  `x-agent-task-id` (roster, 567a54f47), so each task keys itself apart; the parent id is not
  needed for the split.
- **codebuddy 2.181.0:** `X-Conversation-ID` = transcript filename; persistent across restarts;
  subagents get independent conversations.
- **mcode 0.7.9:** `X-Mavis-Session-Id` (`mvs_`); subagents ride fresh child ids.
- **qoder 1.1.95:** side tasks carry `metadata.task_id`/`business_type`/`sub_task`; ordinary
  subagents are indistinguishable on the wire (fresh `X-Request-Set-Id` only).
- **kiro 3.5.0:** `metadata.kiro.conversation_id` is wired (`src/kiro.ts:84`, 42ca54f54); the
  `agent_continuation_id`/`root_conversation_id`/`agent_mode` subagent split still awaits one
  live capture.
- **trae / amp / antigravity:** no usable wire identity recorded (closure memos in
  `identity-channels.md`; amp: no artifact obtainable externally; trae is handled as an anonymous
  prefix-affinity client, #309). iflow and workbuddy — previously lumped in here — do send
  session-scoped identity (their own sections above).

## 4. Cross-cutting patterns

### 4.1 Three carriers

1. **Dedicated headers** — the majority: `x-opencode-session-id`, `X-Claude-Code-Session-Id`,
   `x-deepseek-harness-session-id`, `x-session-id` (zcode), `agent-session-id` (goose),
   `X-Conversation-ID` (codebuddy), `X-Mavis-Session-Id` (mcode), `session-id`/`thread-id`
   (codex). bili's roster (`src/session-id.ts:103`) is ordered around these.
2. **Body fields** — `prompt_cache_key` (pi, omp, goose, jcode, codex), `thread_id` (zed),
   `metadata.task_id`/`metadata.kiro.*` (qoder, kiro). These ride inside the request payload and
   need payload-aware inspection, not just header peeking.
3. **Local-only (session-scoped)** — gemini-cli, kimi, hermes, aider: nothing session-scoped
   crosses the network; any stamping must come from a config seam the user opts into. (gemini-cli
   does still cross an install-scoped id — §2.3 — which identifies the client, not the
   conversation.)

### 4.2 Reuse semantics — four classes

- **Stable per session, re-adopted on resume** (the norm): pi, opencode, codex, claude, dsh,
  omp, zcode, goose, codebuddy, workbuddy, mcode, qoder, kiro, iflow (`--continue`/`--resume`,
  live-verified).
- **Inherited/affinity**: opencode (children → parent, forks → fork source), omp forks (inherit
  parent key). The wire id then means "lineage", not "conversation" — keying on it merges streams.
- **Fresh per isolated call**: pi compaction (uuidv7 + `cacheRetention:"none"`), codex WS
  fallback. Isolation is deliberate: avoid polluting the main conversation's cache.
- **Process-scoped**: jcode (`pid-time-counter`), dsh (`session-<n>` counter is per-process),
  kimi env stamp. Not globally unique; collisions across processes are possible.

### 4.3 Distinction mechanisms — three families

1. **Explicit class signals on the wire** (receiver can split without guessing): claude
   agent-id pair + request-class; zcode session-type/query-source; codex thread tree +
   `x-openai-subagent`; qoder side-task `task_id`; grok turn-idx; copilot task/parent ids
   (unconsumed); dsh `x-deepseek-harness-compact`.
2. **Separate ids per stream**: opencode subagents (own id + parent header); mcode children;
   codebuddy subagent conversations.
3. **Nothing — server-side derivation required**: claude subagents sharing the main id (<2.1.330
   or gateway-hint off), omp fork siblings, zcode memory workers, qoder ordinary subagents. bili
   covers these with the content/persona paths in `src/session-resolve.ts` and per-client
   derivations in `src/session-id.ts` — which is exactly why the owner ruling keeps *identity*
   client-stamped and *purpose* server-derived.

### 4.4 Version churn

Closed clients move fast and signals appear/disappear between releases (claude request-class
2.1.247→2.1.330; mcode's subagent behavior corrected in 0.7.9; copilot adding task headers;
zcode renaming attribution headers). Any wiring decision for a closed host must record the
version it was verified on — `client-session-ids.md` pins versions for this reason, and this doc
pins commits for the open ones.

## 5. Implications for bili

- The roster in `src/session-id.ts` already consumes the signals this survey found; nothing here
  contradicts the 2026-11-22 owner ruling (identity verbatim, purpose server-derived).
- Known gaps this survey confirms (status corrected 2026-12-05 against master): copilot
  `x-agent-task-id`, zed `thread_id` and kiro `conversation_id` ARE wired (567a54f47, 241aa17fc,
  42ca54f54 — an earlier revision of this survey said otherwise, following stale rows in
  `client-session-ids.md` that were never updated after those commits landed). What remains open:
  the kiro subagent split (needs one live capture) and the closure-memo clients in
  `identity-channels.md`. omp fork siblings and claude <2.1.330 subagents are server-derivation
  cases by design, not bugs.
- When auditing a new host or a version bump, follow the same method: clone from the AGENTS.md
  table, grep for header-set/prompt-cache/metadata seams, and record file:line + version here or
  in `client-session-ids.md` — never guess. For closed bundles whose repo is absent or stale
  (gemini-cli, iflow), run the bundle headless against a loopback capture server with a dummy key
  and a scratch `HOME` — that turned up gemini-cli's install-scoped header and iflow's
  `session-id`+signature where the repo text alone did not; and "no session id" must never be
  recorded as "no identity at all" without the same check.

## 6. Related docs

- [`client-session-ids.md`](client-session-ids.md) — operational roster: what bili trusts/derives/stamps.
- [`identity-channels.md`](identity-channels.md) — message-id harvest wiring and closure memos.
- [`session-identity-resolution.md`](session-identity-resolution.md) — same-id-different-conversation adjudication.
- [`msgid-infrastructure.md`](msgid-infrastructure.md) — the full session+message id map (KDD #17/#18).
- AGENTS.md §1 — Supported Hosts table (authoritative source list).