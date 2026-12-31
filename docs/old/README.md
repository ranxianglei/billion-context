# `old/` — legacy & non-eg documents (categorized, not retired)

> This directory holds documents that describe the **pre-egress-plane** model — the five-generation msgid / content-hash identity protocol, anonymous session resolution, and the client session-id rosters. They are **categorized here for organization, not retired**: much of it is still live (GA) — the msgid infrastructure (envelope / pin / harvest) ships everywhere, the kernel seam still joins on content hash, and anonymous prefix-affinity still resolves unstamped traffic.

On the **egress plane**, `rid` replaces msgid as the log-row address (#9013) and identity collapses to three pillars — `sessionid` · `rid` · `<bili-anchor>`. The current identity reference is **[../egress-identity.md](../egress-identity.md)** (中文: [../egress-identity.zh-CN.md](../egress-identity.zh-CN.md)). Read that first; come here for the legacy model it supersedes on the plane.

| Doc | What it still covers |
|---|---|
| [message-identity.md](./message-identity.md) / [中文](./message-identity.zh-CN.md) / [日本語](./message-identity.ja.md) | the content-hash doctrine — the kernel ledger's cross-turn join key (order > hash); still the kernel seam's identity |
| [msgid-infrastructure.md](./msgid-infrastructure.md) / [中文](./msgid-infrastructure.zh-CN.md) / [日本語](./msgid-infrastructure.ja.md) | where sessionid + msgid are produced, validated, pinned, consumed (envelope / pin / harvest — all still GA) |
| [session-identity.md](./session-identity.md) / [中文](./session-identity.zh-CN.md) / [日本語](./session-identity.ja.md) | which session an *anonymous* request belongs to (prefix-affinity ladder) |
| [session-identity-resolution.md](./session-identity-resolution.md) / [中文](./session-identity-resolution.zh-CN.md) / [日本語](./session-identity-resolution.ja.md) | which *conversation* a known client session id belongs to |
| [identity-channels.md](./identity-channels.md) / [中文](./identity-channels.zh-CN.md) / [日本語](./identity-channels.ja.md) | the #5825 cross-client stable conversation+message id wiring |
| [client-session-ids.md](./client-session-ids.md) | operational roster: who carries a session id, how subagents behave, what bili trusts/derives/stamps |
| [client-session-id-survey.md](./client-session-id-survey.md) / [中文](./client-session-id-survey.zh-CN.md) | source-verified survey of upstream agents: who sends a session id, reuse semantics, shared-id streams |
| [msgid-protocol-convergence.md](./msgid-protocol-convergence.md) / [中文](./msgid-protocol-convergence.zh-CN.md) | the #8279 convergence ruling (steps 2/3/4 — deleting the legacy carriers — deferred) |

**Linking:** docs here cross-reference each other by bare filename (they are siblings). Links from here to a *live* doc need `../` (e.g. `../egress-plane.md`); links from a live doc into here need `old/`.
