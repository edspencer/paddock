---
"@paddock/web": patch
---

The running-work bar keeps a sub-agent's real step count while it sits inside a long tool call. A sub-agent launched in an earlier turn that went quiet for 12s — which a `WebFetch`, a slow `Bash` or a nested `Agent` does by nature — was read as finished and lost its row to the registry's barer one, which counts steps from `task_progress`: a sub-agent five steps in advertised "1 step" under a clock climbing past three minutes. The registry's live verdict now overrides silence, so the row and its count survive the quiet spell.
