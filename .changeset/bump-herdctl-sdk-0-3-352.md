---
"@paddock/server": patch
---

Update Claude Code to 2.1.352. `@herdctl/core` now requires Claude Agent SDK 0.3.352, which is what chats run on, and the Docker image's `claude` CLI is pinned to the same version for the sweeper and batch-mode turns. Until now the CLI was installed unpinned behind a build cache, so its version depended on whether that cache happened to miss.
