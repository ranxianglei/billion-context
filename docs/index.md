# Documentation Index

> All system documentation lives under `docs/`. The repo root keeps only four **core** entry files — `README.md`, `README.zh-CN.md`, `AGENTS.md`, `CHANGELOG.md` — and recognized community-maintained README translations (`README.<locale>.md`, e.g. `README.ja.md`, approved 2026-11-09, #6000). Former root doc paths keep one-line redirect stubs (scheduled for removal after 1–2 releases; tracked in [lifecycle §5](lifecycle.md#5-卫生记录)).
> Lazy-load procedures (architecture / env-vars / testing / release / git-pr): [reference/](../reference/README.md).

## Start here

| Doc | What it is |
|---|---|
| [README](../README.md) / [中文](../README.zh-CN.md) / [日本語](../README.ja.md) / [한국어](../README.ko.md) | Project entry: what it is, quickstart, architecture overview |
| [architecture](architecture.md) / [中文](architecture.zh-CN.md) / [日本語](architecture.ja.md) | **System architecture hub** (LIVE doc, owner ruling 2026-11-08): overall diagram + per-module pages, each with its own diagram — see `docs/architecture/` |
| [configuration](configuration.md) / [中文](configuration.zh-CN.md) / [日本語](configuration.ja.md) | Full configuration reference (generated from `website/config-reference/*.yaml` by `tools/gen-config-docs.mjs`; hand-written sections are drift-guarded) |
| [clients](clients.md) / [中文](clients.zh-CN.md) / [日本語](clients.ja.md) | Per-client integration deep dives: how each mode (launcher / `/bili/` / native plugin) wires traffic in |
| [how-it-works](how-it-works.en.svg) / [中文](how-it-works.zh-CN.svg) | One diagram: request flow + the injected context tools |
| [README](README.md) / [中文](README.zh-CN.md) / [日本語](README.ja.md) | Directory landing page: section map + the rules that keep this directory live |

## Identity & protocol

| Doc | What it is |
|---|---|
| [message-identity](message-identity.md) / [中文](message-identity.zh-CN.md) / [日本語](message-identity.ja.md) | Message identity doctrine: content hash as cross-turn join key, order > hash, msgid rung, snapshot render |
| [session-identity](session-identity.md) / [中文](session-identity.zh-CN.md) / [日本語](session-identity.ja.md) | Which session an *anonymous* request belongs to |
| [session-identity-resolution](session-identity-resolution.md) / [中文](session-identity-resolution.zh-CN.md) / [日本語](session-identity-resolution.ja.md) | Which *conversation* a known client session id belongs to (same id, different conversations) |
| [identity-channels](identity-channels.md) / [中文](identity-channels.zh-CN.md) / [日本語](identity-channels.ja.md) | Cross-client stable conversation+message id wiring (#5825): who carries identity in, where it is consumed |
| [client-session-ids](client-session-ids.md) | Operational roster: who carries a session id, how subagents behave, what bili trusts/derives/stamps (owner ruling 2026-11-22; no Chinese version) |
| [client-session-id-survey](client-session-id-survey.md) / [中文](client-session-id-survey.zh-CN.md) | Source-verified survey of upstream agents: who sends a session id on the wire, reuse semantics, how shared-id streams are distinguished (matrix + file:line evidence) |
| [msgid-infrastructure](msgid-infrastructure.md) / [中文](msgid-infrastructure.zh-CN.md) / [日本語](msgid-infrastructure.ja.md) | Where sessionid+msgid is produced, validated (six copies), pinned, and consumed |
| [msgid-protocol-convergence](proposals/msgid-protocol-convergence.md) / [中文](proposals/msgid-protocol-convergence.zh-CN.md) | **Proposal (architecture ruling)**: converge the five-generation message-identity protocol into one envelope protocol + three acquisition modes (client-push / wire-native / harvest) + one consumption chain + one fallback; retires the prior client carriers (PR #8279) |
| [opencode-responses-websocket](opencode-responses-websocket.md) / [中文](opencode-responses-websocket.zh-CN.md) / [日本語](opencode-responses-websocket.ja.md) | OpenCode V2 Responses-over-WebSocket integration (#1844) |
| [plugin-protocol](plugin-protocol.md) | Cooperative plugin protocol v2 (experimental) |
| [wire-contracts](wire-contracts.md) / [中文](wire-contracts.zh-CN.md) | WC ledger: permanent upstream wire constraints behind the declared custom-wire endpoints (#1295); entries are never deleted, only superseded |

## Engineering & operations

| Doc | What it is |
|---|---|
| [technical-notes](technical-notes.md) / [中文](technical-notes.zh-CN.md) / [日本語](technical-notes.ja.md) | Large compendium of mechanism deep-dives (wire behavior, compression modes, fastpaths) |
| [lifecycle](lifecycle.md) | Transition-switch ledger / retirement inventory / hygiene record (CI-enforced `BILI_*` coverage) |
| [auto-merge-guardrails](auto-merge-guardrails.md) | Evidence appendix behind §7 of `AGENTS.md` (AI auto-dev review history) |
| [unified-loop-spec](unified-loop-spec.md) | Historical design: unified compress-loop spec (implemented; code is the source of truth) |
| [PR #6785 in depth](pr-6785-unified-storage-and-flows.md) / [中文](pr-6785-unified-storage-and-flows.zh-CN.md) | Review-grade walkthrough of PR #6785: unified-storage tables (schema v12) / implementation logic / per-turn data flow / full switch ledger + measured validation (#5874/#7064/#7398/#4491) + round 2: op-log canonical numbering, lazy projection, window re-anchor, resident perf gate (KDD #23) |
| [egress block flow](egress-block-flow.md) / [中文](egress-block-flow.zh-CN.md) | Block canonical history + checkpoint retirement (#7577): `egress_block_flow`/`egress_block_state` tables, kstate sidecar, point-fork, kstate trim |
| [egress plane](egress-plane.md) / [中文](egress-plane.zh-CN.md) | The egress plane one-stop: design lineage (#7439→#7581→#7617), dual clocks, identity consolidation, switch dependency + on/off resolution order, operator runbook |
| [SSE egress plane](sse-egressplane.md) | Protocol adapters for streaming egress (design + as-built): Google Interactions & Anthropic Message Threads inbound/outbound SSE adapters folded into the egress op log; arming rule (#8400); reforge/fork on a stateful upstream; test/gate strategy. Single-language for now — design doc, zh translation pending |
| [deprecations](deprecations.md) / [中文](deprecations.zh-CN.md) | Retirement register: l1 placeholder, conversations, D-lane trigger conditions, msgid switch removals, physical DROP batch |
