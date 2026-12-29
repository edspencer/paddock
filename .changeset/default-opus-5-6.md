---
"@paddock/server": minor
---

Make **Claude Opus 5.6** (`claude-opus-5-6`) the default model, replacing Opus 5.5 at the same price. Projects without a `model` in `project.yaml` move to it on their next turn; pinned projects are untouched.

Remove **Opus 4.8** (`claude-opus-4-8`) from the catalog: Paddock now keeps the three most recent versions of each model family. Existing 4.8 pins keep running and show as a raw id in the pickers, but lose their context limit (the meter assumes 200K) and cost estimate. An allow-list entry naming it is ignored. A project pinned to a model that has left the catalog can still save its other settings: `PATCH /api/projects/:slug` now accepts the project's current model sent back unchanged, and still rejects any other unknown id.
