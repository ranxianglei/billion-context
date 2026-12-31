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
| [egress-identity](egress-identity.md) / [中文](egress-identity.zh-CN.md) | **Current identity reference (eg mode)**: the three pillars — `sessionid` (conversation key, trusted verbatim) · `rid` (the message number, sole log address, #9013) · `<bili-anchor>` (the incremental fork point, #9036); stateless identity (#7617), visibility = the state table (owner ruling 2026-12-31) |
| [opencode-responses-websocket](opencode-responses-websocket.md) / [中文](opencode-responses-websocket.zh-CN.md) / [日本語](opencode-responses-websocket.ja.md) | OpenCode V2 Responses-over-WebSocket integration (#1844) |
| [plugin-protocol](plugin-protocol.md) | Cooperative plugin protocol v2 (experimental) |
| [wire-contracts](wire-contracts.md) / [中文](wire-contracts.zh-CN.md) | WC ledger: permanent upstream wire constraints behind the declared custom-wire endpoints (#1295); entries are never deleted, only superseded |

> **Archived (categorized, not retired):** the legacy msgid / content-hash identity docs — message-identity, msgid-infrastructure, session-identity, session-identity-resolution, identity-channels, client-session-ids, client-session-id-survey, msgid-protocol-convergence — now live under [old/](./old/) (see [old/README.md](./old/README.md)). Much is still GA; they document the pre-plane model that `rid` supersedes on the egress plane.

## Engineering & operations

| Doc | What it is |
|---|---|
| [technical-notes](technical-notes.md) / [中文](technical-notes.zh-CN.md) / [日本語](technical-notes.ja.md) | Large compendium of mechanism deep-dives (wire behavior, compression modes, fastpaths) |
| [lifecycle](lifecycle.md) | Transition-switch ledger / retirement inventory / hygiene record (CI-enforced `BILI_*` coverage) |
| [auto-merge-guardrails](auto-merge-guardrails.md) | Evidence appendix behind §7 of `AGENTS.md` (AI auto-dev review history) |
| [egress block flow](egress-block-flow.md) / [中文](egress-block-flow.zh-CN.md) | Block canonical history + checkpoint retirement (#7577): `egress_block_flow`/`egress_block_state` tables, kstate sidecar, point-fork, kstate trim |
| [egress plane](egress-plane.md) / [中文](egress-plane.zh-CN.md) | The egress plane one-stop: design lineage (#7439→#7581→#7617), dual clocks, identity consolidation, switch dependency + on/off resolution order, operator runbook |
| [incremental model](incremental-model.md) / [中文](incremental-model.zh-CN.md) | The end-to-end incremental design: inbound incremental-by-default (#8966/#9036/#9633), record-seam delta-only + freeze (#8098/#8774), the CI-frozen no-duplicate-write assertion (#9590/#9591), in-place state materialization, bounded outbound read |
| [deprecations](deprecations.md) / [中文](deprecations.zh-CN.md) | Retirement register: l1 placeholder, conversations, D-lane trigger conditions, msgid switch removals, physical DROP batch |
