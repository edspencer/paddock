/**
 * Models module — the single source of truth for the Claude model ids paddock
 * exposes (keeper + sweeper defaults, the picker list, and per-model context
 * limits).
 *
 * The wire contract (CONTRACT-v3 §2/§3) and every consumer (the `/api/models`
 * route, the project `model` resolution in projects.ts, the keeper/sweeper
 * registration in herdctl.ts, and the context-meter math in ws.ts) read these
 * constants — so changing the available models or a context limit is a one-file
 * edit here.
 *
 * Context limits (verified against the Models API): every catalog model has a
 * 1,000,000-token context window EXCEPT Haiku 4.5, which is 200,000. Note that
 * Haiku 5.5 — unlike the 4.5 it supersedes — is a 1M model.
 * On the Max plan the keeper agents run Opus at its full 1M window, so the
 * context meter must use 1M for it — otherwise a long chat reads >100%.
 */

/**
 * Public first-party API list price per 1M tokens, used only to put a
 * ballpark dollar figure on a chat's cumulative token consumption (issue #152).
 * On the Max plan the keeper agents don't draw against a per-token
 * quota, so this is an "at API rates" estimate for comparison, not real spend —
 * the token counts are the honest metric. Cache-write / cache-read rates are the
 * standard multiples of the input rate (5-minute ephemeral write = 1.25×, read =
 * 0.1×), applied in {@link estimateCostUsd}.
 */
export interface ModelPricing {
  /** USD per 1M input tokens. */
  inputPer1M: number;
  /** USD per 1M output tokens. */
  outputPer1M: number;
  /**
   * Cache-read price as a multiple of {@link inputPer1M}, when the model departs
   * from the standard 0.1× ({@link CACHE_READ_MULTIPLIER}). Four models do:
   * Fable 5.2 and Fable 5.1 (and their Mythos twins) read cached tokens at
   * **0.025×** ($0.20/MTok against an $8 base, $0.25 against $10), and Opus 5.5
   * and Sonnet 5.5 at **0.05×** ($0.20/MTok against a $4 base, $0.10 against
   * $2). Every other model is the standard tenth. Cache reads dominate a long
   * chat's token counts, so getting this wrong overstates a Fable chat's cost
   * ~4× and an Opus 5.5 / Sonnet 5.5 chat's ~2×.
   */
  cacheReadMultiplier?: number;
}

/** A single selectable model: its id, a human label, and its context window. */
export interface ModelInfo {
  /** The Claude model id passed to herdctl / the SDK (e.g. "claude-opus-5-6"). */
  id: string;
  /** Human-friendly label for the picker (e.g. "Opus 5.6"). */
  label: string;
  /** Total context window in tokens (used for the context meter). */
  contextLimit: number;
  /** First-party list price per 1M tokens, for the cumulative-cost estimate. */
  pricing?: ModelPricing;
}

/**
 * The selectable models, in picker order. The first entry is the keeper default
 * (Opus); the cheap Haiku is the sweeper default. Order here is the order the UI
 * renders.
 */
// Catalog policy: each family (Opus, Fable, Sonnet, Haiku) keeps its three most
// recent versions. Removing an older one is safe for existing pins: the pickers
// still show a pinned id that has left the catalog, and the API keeps serving it.
// Such a pin loses only its context limit (the meter falls back to 200K) and its
// cost estimate. Opus 4.8 left the catalog when Opus 5.6 became the default.
export const MODELS: ModelInfo[] = [
  {
    id: "claude-opus-5-6",
    label: "Opus 5.6",
    contextLimit: 1_000_000,
    pricing: { inputPer1M: 4, outputPer1M: 20, cacheReadMultiplier: 0.05 },
  },
  {
    id: "claude-opus-5-5",
    label: "Opus 5.5",
    contextLimit: 1_000_000,
    pricing: { inputPer1M: 4, outputPer1M: 20, cacheReadMultiplier: 0.05 },
  },
  {
    id: "claude-opus-5",
    label: "Opus 5",
    contextLimit: 1_000_000,
    pricing: { inputPer1M: 5, outputPer1M: 25 },
  },
  {
    id: "claude-fable-5-2",
    label: "Fable 5.2",
    contextLimit: 1_000_000,
    pricing: { inputPer1M: 8, outputPer1M: 40, cacheReadMultiplier: 0.025 },
  },
  {
    id: "claude-fable-5-1",
    label: "Fable 5.1",
    contextLimit: 1_000_000,
    pricing: { inputPer1M: 10, outputPer1M: 50, cacheReadMultiplier: 0.025 },
  },
  {
    id: "claude-fable-5",
    label: "Fable 5",
    contextLimit: 1_000_000,
    pricing: { inputPer1M: 10, outputPer1M: 50 },
  },
  {
    id: "claude-sonnet-5-6",
    label: "Sonnet 5.6",
    contextLimit: 1_000_000,
    pricing: { inputPer1M: 2, outputPer1M: 10, cacheReadMultiplier: 0.05 },
  },
  {
    id: "claude-sonnet-5-5",
    label: "Sonnet 5.5",
    contextLimit: 1_000_000,
    pricing: { inputPer1M: 2, outputPer1M: 10, cacheReadMultiplier: 0.05 },
  },
  {
    id: "claude-sonnet-5",
    label: "Sonnet 5",
    contextLimit: 1_000_000,
    // $2/$10, not $3/$15: the $2/$10 launch price was announced as introductory
    // through 2026-08-31, but the scheduled 2026-09-01 rise to $3/$15 was
    // cancelled and $2/$10 is now standard. We shipped the increase that never
    // happened, overstating every Sonnet 5 cost estimate by 50%.
    pricing: { inputPer1M: 2, outputPer1M: 10 },
  },
  {
    id: "claude-haiku-5-5",
    label: "Haiku 5.5",
    contextLimit: 1_000_000,
    // ⚠️ Haiku 5.5 is the one model priced by PROMPT LENGTH, not by a flat rate:
    // a request whose prompt (input + cache reads + cache writes) exceeds
    // 100,000 tokens is billed at $0.50/$2.50 rather than the $0.10/$0.50 below,
    // each request judged on its own. {@link estimateCostUsd} prices a chat's
    // CUMULATIVE totals, which no longer carry per-request prompt lengths, so it
    // cannot tell the tiers apart and always applies the cheaper one. A chat that
    // runs long on Haiku 5.5 is therefore UNDER-estimated, by up to 5×. Priced at
    // the base tier deliberately: it is exact for short chats (the common case for
    // the cheap model) rather than wrong in both directions. Tracked in #1003.
    pricing: { inputPer1M: 0.1, outputPer1M: 0.5 },
  },
  {
    id: "claude-haiku-4-5-20251001",
    label: "Haiku 4.5",
    contextLimit: 200_000,
    pricing: { inputPer1M: 1, outputPer1M: 5 },
  },
];

/**
 * The model a project runs on unless the project overrides it. Moved from
 * Opus 5 to Opus 5.5 when 5.5 shipped: it is both newer and cheaper ($4/$20 vs
 * $5/$25, and half-price cache reads), so unpinned projects get a better model
 * for less. A project that pins `model` in its `project.yaml` is untouched.
 *
 * Moved to Opus 5.6 a week after it shipped (it launched 2026-12-21; same price
 * as 5.5). The move was held back at first because Anthropic documents breaking
 * changes for code that edits a conversation's system prompt, tools or earlier
 * messages, and the default switches every unpinned project's running chats at
 * upgrade. It went ahead after real Paddock chats were switched from 5.5 to 5.6
 * mid-conversation and kept resuming, re-injected MCP tools included, with no
 * errors.
 *
 * Keep this equal to `MODELS[0].id` — the picker renders catalog order, so the
 * default must be the first entry or the UI implies a different default than
 * the server applies. `models.test.ts` asserts the two agree.
 */
export const DEFAULT_MODEL = "claude-opus-5-6";

/**
 * Resolve the models OFFERED (the picker/allow-list) from an optional list of
 * allowed ids (issue #457 Step 2). {@link MODELS} stays the authoritative CATALOG
 * — the source of every model's metadata (label/contextLimit/pricing) and the
 * validation set for {@link isKnownModel}; this only narrows WHICH catalog models
 * an instance/project offers.
 *
 * - `allowIds` undefined or empty ⇒ every catalog model is offered (today's
 *   behaviour, fully backward-compatible).
 * - Otherwise the catalog is filtered to `allowIds`, PRESERVING catalog order and
 *   metadata (the returned entries are the catalog's own `ModelInfo` objects, so
 *   an operator can't set a wrong context limit — they only pick by id).
 * - Unknown ids in `allowIds` are ignored (they aren't in the catalog).
 *
 * The result may be empty only when every id was unknown; callers that must never
 * offer zero models (the config loader) collapse that back to the full catalog.
 */
export function resolveModels(allowIds?: string[]): ModelInfo[] {
  if (!allowIds || allowIds.length === 0) return MODELS;
  const allow = new Set(allowIds);
  return MODELS.filter((m) => allow.has(m.id));
}

/**
 * The effective default model for a resolved model list: {@link DEFAULT_MODEL}
 * when it's still offered, else the first offered model's id (the list is in
 * picker order, so the first entry is the natural default). Falls back to
 * {@link DEFAULT_MODEL} when the list is empty, so callers always get a
 * concrete id.
 */
export function resolveDefaultModel(models: ModelInfo[]): string {
  if (models.length === 0) return DEFAULT_MODEL;
  return models.some((m) => m.id === DEFAULT_MODEL) ? DEFAULT_MODEL : models[0].id;
}

/**
 * Per-project keeper-agent settings surfaced in the project settings UI
 * (issue #12). These mirror the fleet-wide `defaults` in herdctl.ts so a project
 * that doesn't override a field inherits the same value it would have anyway —
 * they're the single source of truth for both the defaults block and the DTO
 * resolution.
 */

/**
 * The keeper `permission_mode` values offered in the settings UI. A curated
 * subset of herdctl's PermissionMode enum (default / acceptEdits / plan /
 * bypassPermissions) — the niche delegate/dontAsk modes are omitted.
 */
export const PERMISSION_MODES = ["default", "acceptEdits", "plan", "bypassPermissions"] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];

/** Defaults inherited when a project doesn't override the field. */
export const DEFAULT_PERMISSION_MODE: PermissionMode = "acceptEdits";
export const DEFAULT_MAX_TURNS = 200;
export const DEFAULT_DOCKER = false;

/** Upper bound on a project's `max_turns` (guards the UI + PATCH validation). */
export const MAX_TURNS_LIMIT = 1000;

/**
 * How a keeper chat turn is driven (Paddock#111):
 *  - `batch`   — one-shot `FleetManager.trigger()` per turn (the legacy path);
 *                the `claude` process exits at the turn boundary, so scheduled
 *                wakeups / background tasks silently die.
 *  - `session` — a persistent, herdctl-managed `openChatSession` per turn
 *                (`manageLifecycle: true`); the session is reaped when idle and
 *                its timer-class wakeups are re-triggered through the scheduler,
 *                so cross-turn autonomy (`ScheduleWakeup`, `/loop`) actually
 *                works. See herdctl#307 (reaper) and herdctl#303 (SDK bump).
 */
export const DRIVE_MODES = ["batch", "session"] as const;
export type DriveMode = (typeof DRIVE_MODES)[number];

/**
 * Default drive mode. `session` (#316): a fresh/un-configured instance
 * gets cross-turn autonomy (`ScheduleWakeup`, `/loop`, reaper-backed background
 * work) and the SDK streaming runtime by default, instead of only when an
 * operator sets `PADDOCK_DRIVE_MODE=session`. The env var and per-project
 * `driveMode` override still take precedence; this only moves the built-in
 * default off the legacy one-shot `batch` path.
 */
export const DEFAULT_DRIVE_MODE: DriveMode = "session";

/** Whether `m` is one of the offered keeper permission modes. */
export function isKnownPermissionMode(m: string): m is PermissionMode {
  return (PERMISSION_MODES as readonly string[]).includes(m);
}

/** Whether `m` is a known keeper drive mode. */
export function isKnownDriveMode(m: string): m is DriveMode {
  return (DRIVE_MODES as readonly string[]).includes(m);
}

/** Whether `n` is a valid keeper `max_turns` (positive integer within bounds). */
export function isValidMaxTurns(n: unknown): n is number {
  return typeof n === "number" && Number.isInteger(n) && n >= 1 && n <= MAX_TURNS_LIMIT;
}

/** The cheap model the post-turn sweeper (curator) always uses. */
export const SWEEPER_DEFAULT_MODEL = "claude-haiku-4-5-20251001";

/**
 * Default context limit when a model id is unknown. 200k is the conservative
 * floor, not the common case — every catalog model except Haiku 4.5 is 1M. An
 * unknown id reading 200k makes the context meter over-report rather than
 * silently divide by undefined.
 */
const DEFAULT_CONTEXT_LIMIT = 200000;

/** Whether `id` is one of the known selectable models. */
export function isKnownModel(id: string): boolean {
  return MODELS.some((m) => m.id === id);
}

/**
 * The context limit (in tokens) for a model id. Falls back to 200000 for an
 * unknown id so the context meter never divides by an undefined/zero limit.
 */
export function getContextLimit(id: string): number {
  return MODELS.find((m) => m.id === id)?.contextLimit ?? DEFAULT_CONTEXT_LIMIT;
}

/** The full ModelInfo for a model id, or undefined if it isn't a known model. */
export function getModelInfo(id: string): ModelInfo | undefined {
  return MODELS.find((m) => m.id === id);
}

/**
 * Cache-write (5-minute ephemeral) is 1.25× the input rate; cache-read is 0.1×
 * — except on models that override it via {@link ModelPricing.cacheReadMultiplier}.
 */
const CACHE_WRITE_MULTIPLIER = 1.25;
const CACHE_READ_MULTIPLIER = 0.1;

/** The four cumulative token totals a chat's dollar estimate is priced from. */
export interface TokenTotals {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
}

/**
 * Ballpark USD cost of a chat's cumulative token consumption at first-party API
 * list prices, or `null` for a model with no known pricing. Each token class is
 * priced separately — input, output, cache-write (1.25× input) and cache-read
 * (0.1× input) — because a single grand sum of "context tokens" would both
 * double-count (each turn's input re-reflects the whole growing context, which
 * is why {@link TokenTotals} must come from a per-turn cumulative sum) and
 * misprice (output is 5× input, cache-read a tenth of it).
 */
export function estimateCostUsd(modelId: string, t: TokenTotals): number | null {
  const pricing = getModelInfo(modelId)?.pricing;
  if (!pricing) return null;
  const { inputPer1M, outputPer1M } = pricing;
  const cacheRead = pricing.cacheReadMultiplier ?? CACHE_READ_MULTIPLIER;
  const usd =
    (t.inputTokens * inputPer1M +
      t.cacheCreationTokens * inputPer1M * CACHE_WRITE_MULTIPLIER +
      t.cacheReadTokens * inputPer1M * cacheRead +
      t.outputTokens * outputPer1M) /
    1_000_000;
  return usd;
}

/**
 * Cost of a chat that may span several models, priced from each model's own
 * rate. A chat's turns can run on different models (the composer lets you switch
 * model per turn, and the project default may differ from what actually ran), so
 * pricing the whole chat at one model — e.g. the project default — misprices by
 * the ratio between them (a Haiku chat billed at Opus rates is 5× too high).
 * Keys are the `message.model` recorded on each assistant turn; totals for a
 * model with no known pricing are skipped. Returns the summed cost, or `null`
 * only when *no* group could be priced (so an entirely-unknown-model chat hides
 * its cost rather than showing $0.00).
 */
export function estimateCostUsdByModel(byModel: Record<string, TokenTotals>): number | null {
  let usd = 0;
  let priced = false;
  for (const [modelId, totals] of Object.entries(byModel)) {
    const c = estimateCostUsd(modelId, totals);
    if (c == null) continue;
    usd += c;
    priced = true;
  }
  return priced ? usd : null;
}
