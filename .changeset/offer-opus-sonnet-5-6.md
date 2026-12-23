---
"@paddock/server": patch
---

Offer **Claude Opus 5.6** (`claude-opus-5-6`, $4/$20, 0.05× cache reads) and **Claude Sonnet 5.6** (`claude-sonnet-5-6`, $2/$10, 0.05× cache reads) in the model picker, and update Claude Code to **2.1.357**, which these models require (≥ 2.1.354). `@herdctl/core` now requires Claude Agent SDK 0.3.357, which is what chats run on, and the Docker image's `claude` CLI is pinned to the same version.

The 5.5 models stay in the catalog, so per-project pins keep resolving, and the default is unchanged (Opus 5.5). Both 5.6 models default to `medium` effort and always think. Sonnet 5.6 rejects disabled thinking.
