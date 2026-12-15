/**
 * Wire contracts between Paseo's provider API and Grok's ACP dialect.
 *
 * Everything here is derived from facts verified against Paseo 0.8.0's shipped
 * SDK types and a live `grok agent --no-leader stdio` session on Grok 1.0.34.
 * Anything still unverified is marked UNVERIFIED and must not be relied on
 * until a probe confirms it.
 */

/* -------------------------------------------------------------------------- */
/* Method namespace                                                            */
/* -------------------------------------------------------------------------- */

/**
 * Grok sends its extension RPCs over the wire with a leading underscore
 * (`_x.ai/exit_plan_mode`) while its own internal constants use the bare form
 * (`x.ai/exit_plan_mode`). Matching only one spelling is how you get
 * `-32601 Method not found`, so every inbound method is normalised before
 * dispatch and we answer on whichever id the frame actually carried.
 */
export const normalizeMethod = (method: string): string => method.replace(/^_/, "");

export const GROK_EXT = {
  exitPlanMode: "x.ai/exit_plan_mode",
  askUserQuestion: "x.ai/ask_user_question",
} as const;

/**
 * The ACP filesystem capability is NOT optional for this plugin.
 *
 * Grok delivers the plan body by writing `plan.md` through `fs/write_text_file`
 * and reading it back through `fs/read_text_file`; the `exit_plan_mode` RPC
 * itself carries `planContent: null`. A client that declares the capability and
 * then answers a read with `{}` makes Grok report
 * `EmptyPlan: "Plan mode exit approved. No plan content was found"` even though
 * the file exists — the plan silently vanishes.
 *
 * So: declare `fs.readTextFile` / `fs.writeTextFile` in `initialize`, and serve
 * reads with a real `{ content: string }`.
 */
export const ACP_METHODS = {
  /** Grok's generic tool gate (Ask mode). Verified in the 1.0.34 binary. */
  requestPermission: "session/request_permission",
} as const;

export const FS_METHODS = {
  readTextFile: "fs/read_text_file",
  writeTextFile: "fs/write_text_file",
} as const;

export interface FsReadTextFileResult {
  content: string;
}

/* -------------------------------------------------------------------------- */
/* Session modes                                                               */
/* -------------------------------------------------------------------------- */

/**
 * Verified live: `session/set_mode` owns plan mode and emits a
 * `current_mode_update`. It is NOT the reasoning-effort channel — `modeId:"low"`
 * returns a successful empty result and then does nothing at all, so a
 * successful RPC result proves nothing. Only `current_mode_update` confirms a
 * mode actually changed.
 *
 * The off-state id is not stable. `session/set_mode` `agent` reports
 * `"agent"` (CLI 1.0.40). An approved `exit_plan_mode` reports `"default"`
 * (1.0.34 and 1.0.40). Plan state is `modeId === "plan"` rather than a match
 * against either off-state id.
 */
export const PLAN_MODE_ID = "plan";
export const AGENT_MODE_ID = "agent";
export const isPlanMode = (modeId: string | undefined): boolean => modeId === PLAN_MODE_ID;

/* -------------------------------------------------------------------------- */
/* Plan approval                                                               */
/* -------------------------------------------------------------------------- */

/**
 * Grok's plan review offers three actions with genuinely different effects:
 * approve (plan mode off, build starts), request changes (agent revises, plan
 * mode STAYS ON), and quit (plan discarded, plan mode off). Paseo's
 * `ProviderPermissionAction.intent` is a closed union of
 * `implement | implement_resume | dismiss`, so the three-way distinction is
 * carried by our own action ids and read back off `selectedActionId`.
 */
export const PLAN_ACTION = {
  implement: "grok.plan.implement",
  requestChanges: "grok.plan.request_changes",
  abandon: "grok.plan.abandon",
} as const;

export type PlanActionId = (typeof PLAN_ACTION)[keyof typeof PLAN_ACTION];

/**
 * Verified live against Grok 1.0.34: the reverse request carries no plan body.
 *
 *   { sessionId: string, toolCallId: string, planContent: null }
 *
 * `planContent` was null in every observed run. The plan text lives on disk at
 * `~/.grok/sessions/<url-encoded-cwd>/<sessionId>/plan.md`, which Grok writes
 * and reads through the ACP filesystem capability — see `FS_METHODS`.
 */
export interface ExitPlanModeParams {
  sessionId: string;
  toolCallId: string;
  /** Observed null in practice; read the plan file instead of trusting this. */
  planContent: string | null;
}

/**
 * Verified live: replying `{ outcome: "approved" }` is accepted — Grok answers
 * with an `interaction_resolved` notification and proceeds. The `cancelled` and
 * `abandoned` spellings come from the legacy bridge and are not yet probed.
 */
export type PlanOutcome = "approved" | "cancelled";

export interface PlanDecision {
  outcome: PlanOutcome;
  /**
   * Free-text revision notes. Grok's own review UI can send feedback both with
   * an approval ("approve w/ comments") and with a request-for-changes, so this
   * is a real channel rather than an invented field. Paseo surfaces it as
   * `deny.message`.
   */
  feedback?: string;
  /** Plan mode must stay on for `request_changes`, and only for that action. */
  keepPlanMode: boolean;
  /**
   * Quit plan: stop the planning turn and leave plan mode explicitly via
   * `session/set_mode`. Live QA showed the wire has no distinct "quit"
   * outcome — an unknown spelling ("abandoned") was treated as a revise and
   * Grok re-presented the same plan — so quitting is `cancelled` plus an
   * explicit stop + mode exit on our side.
   */
  stopTurn?: boolean;
}

export const PLAN_DECISIONS: Record<PlanActionId, PlanDecision> = {
  [PLAN_ACTION.implement]: { outcome: "approved", keepPlanMode: false },
  [PLAN_ACTION.requestChanges]: { outcome: "cancelled", keepPlanMode: true },
  [PLAN_ACTION.abandon]: { outcome: "cancelled", keepPlanMode: false, stopTurn: true },
};

/* -------------------------------------------------------------------------- */
/* Questions                                                                   */
/* -------------------------------------------------------------------------- */

/**
 * Both ends key answers by a string, and they disagree about which string.
 *
 *  - Paseo returns `updatedInput.answers` keyed by the question's `header`.
 *  - Grok expects `answers` keyed by the original question TEXT, and rejects a
 *    payload containing two identical question texts with
 *    `Duplicate question text: "..."`.
 *
 * So we synthesise a unique header per question, keep this mapping, and
 * translate back before replying. Grok's own header is folded into the body
 * text rather than used as a key.
 */
export interface QuestionBinding {
  /** Unique header we hand to Paseo, e.g. `"1. Which database?"`. */
  header: string;
  /** Verbatim `questions[].question` as Grok sent it. This is the reply key. */
  questionText: string;
  /** Grok's own `questions[].header`, displayed but never used as a key. */
  grokHeader?: string;
  optionLabels: readonly string[];
  /**
   * Display label (what Paseo shows, e.g. "postgres — Fast relational DB")
   * → Grok's original option label. A UI click returns the display label,
   * which must be folded back to what Grok offered.
   */
  displayToOriginal: Readonly<Record<string, string>>;
  skipLabel?: string;
  selectionHeaders?: readonly { header: string; label: string }[];
}

export interface QuestionCardBinding {
  /** Id of the live Grok reverse RPC this card answers. Never reused. */
  rpcId: number | string;
  sessionId: string;
  bindings: readonly QuestionBinding[];
}

/**
 * Grok accepts an answer map keyed by question text, with skipped questions
 * OMITTED rather than sent as null. A whole-card cancel is a bare
 * `{ outcome: "cancelled" }` — never an empty ACK `{}`, which Grok treats as a
 * malformed reply.
 */
export type QuestionResponse =
  | {
      outcome: "accepted";
      answers: Record<string, string>;
      partial_answers: Record<string, never>;
      annotations: Record<string, never>;
    }
  | { outcome: "cancelled" };

/* -------------------------------------------------------------------------- */
/* Reasoning effort                                                            */
/* -------------------------------------------------------------------------- */

/**
 * Verified live: effort is a session config option, and the set of valid ids is
 * per-model. On CLI 1.0.40, grok-4.7, grok-4.7-build-fast and grok-4.6 offer
 * xhigh/high/medium/low; grok-4.5 offers high/medium/low and must never be
 * shown xhigh. Switching to 4.5 while xhigh is selected leaves Grok's
 * currentValue at xhigh; the plugin rewrites that to the new model's default.
 *
 * Grok ALSO still exposes effort through the legacy `x.ai/sessionConfig`
 * surface, where efforts appear under `category: "mode"`. That path must not be
 * used: `session/set_mode` is not the effort channel for this plugin, and
 * `"high"` is never a plan state.
 */
export const EFFORT_CONFIG_ID = "reasoning_effort";

export interface GrokReasoningEffort {
  id: string;
  value: string;
  label: string;
  description?: string;
  default?: boolean;
}

/**
 * Verified live: `value` is a BARE STRING.
 *
 *   { sessionId, configId: "reasoning_effort", value: "low" }
 *
 * The vendor docs show `value: { value: "high" }`, which the shipped 1.0.34
 * binary rejects with
 *   -32602 "data did not match any variant of untagged enum SessionConfigOptionValue"
 * as does every other wrapped spelling that was tried. The same rule holds for
 * `configId: "model"`, so this is one rule for the whole enum rather than a
 * per-option quirk.
 *
 * The response is the COMPLETE updated `configOptions` list, and a
 * `config_option_update` notification mirrors it — so the confirmed effort is
 * read back from Grok rather than assumed from the value we sent.
 */
export type SessionConfigOptionValue = string;

export interface SetConfigOptionParams {
  sessionId: string;
  configId: typeof EFFORT_CONFIG_ID | "model";
  value: SessionConfigOptionValue;
}

export interface GrokConfigOption {
  id: string;
  name?: string;
  category?: string;
  type?: string;
  currentValue?: string;
  options?: Array<{ value: string; name?: string; description?: string }>;
}

/** Pull the effort Grok actually confirmed out of a config option list. */
export const readConfirmedEffort = (
  options: readonly GrokConfigOption[] | undefined,
): string | undefined => options?.find((o) => o.id === EFFORT_CONFIG_ID)?.currentValue;

/** Pull the model Grok actually confirmed out of a config option list. */
export const readConfirmedModel = (
  options: readonly GrokConfigOption[] | undefined,
): string | undefined => options?.find((o) => o.id === "model")?.currentValue;

/* -------------------------------------------------------------------------- */
/* Permission modes                                                            */
/* -------------------------------------------------------------------------- */

/**
 * Grok's documented mapping. Always-approve supersedes auto when both are set,
 * so the two flags are derived together rather than toggled independently.
 *
 * These initialize `session/new`. Grok 1.0.44 also accepts the session-scoped
 * `x.ai/yolo_mode_changed` notification for live changes and resume.
 */
export type PermissionMode = "ask" | "auto" | "always-approve";

export const PERMISSION_META: Record<PermissionMode, { yoloMode: boolean; autoMode: boolean }> = {
  ask: { yoloMode: false, autoMode: false },
  auto: { yoloMode: false, autoMode: true },
  "always-approve": { yoloMode: true, autoMode: false },
};

/**
 * Plan approval is a human gate regardless of permission mode. Grok's own docs
 * state the plan review UI "is not skipped under auto or always-approve", and
 * Paseo's Auto Accept lives inside the built-in ACP provider, which a plugin
 * provider never routes through. Both ends must stay true for this to hold, so
 * it is asserted in tests rather than assumed.
 */
export const PLAN_REQUIRES_HUMAN = true;

/* -------------------------------------------------------------------------- */
/* Compaction                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * Compaction arrives as `session/update` discriminants, not as its own method.
 * Paseo's built-in `compaction` timeline item only models `loading | completed`,
 * so all four states are emitted as a generic `plugin` timeline item under a
 * stable id — re-sending the same id replaces the row instead of duplicating it.
 */
export const COMPACTION_UPDATES = {
  auto_compact_started: "started",
  auto_compact_completed: "completed",
  auto_compact_failed: "failed",
  auto_compact_cancelled: "cancelled",
} as const;

export type CompactionState = (typeof COMPACTION_UPDATES)[keyof typeof COMPACTION_UPDATES];

/**
 * Verified 2026-09-19 (Paseo app 0.8.0): the app validates renderer kinds
 * against /^[a-z][a-z0-9-]*$/ and rejects the whole client entry otherwise
 * ("Invalid timeline renderer kind"), so no dots.
 */
export const COMPACTION_TIMELINE_KIND = "grok-compaction";
export const compactionTimelineId = (turnId: string) => `grok-compaction:${turnId}`;

/* -------------------------------------------------------------------------- */
/* Usage                                                                       */
/* -------------------------------------------------------------------------- */

/**
 * Observed live: usage arrives on the `session/prompt` RESULT under
 * `_meta.usage`, not as a streamed `usage_update`. The `usage_update`
 * discriminant does exist in Grok's enum but never fired across the probe runs,
 * so it is treated as a secondary source rather than the primary one.
 *
 * Note the binary carries a second, snake_case usage struct for internal
 * telemetry — that one is not this one.
 *
 * Unknown must stay unknown: a field we did not receive is omitted, never
 * reported as zero.
 */
export interface GrokUsageUpdate {
  costUsdTicks?: number;
  totalTokens?: number;
  /**
   * Full prompt size including cache reads and cache writes (CLI headless
   * doc: "ACP `_meta.usage.inputTokens` is still the full prompt sum").
   * `toProviderUsage` subtracts the cache buckets before reporting.
   */
  inputTokens?: number;
  outputTokens?: number;
  thoughtTokens?: number;
  /**
   * Cache reads, as CLI 1.0.40 reports them on `_meta.usage`. Prefer this over
   * `cachedWriteTokens` when both are present.
   */
  cachedReadTokens?: number;
  /** Cache writes on CLI 1.0.46 `turn_completed` usage (observed always 0). */
  cacheCreationTokens?: number;
  /** Older payloads. Used only when `cachedReadTokens` is absent. */
  cachedWriteTokens?: number;
}

/* -------------------------------------------------------------------------- */
/* Persistence                                                                 */
/* -------------------------------------------------------------------------- */

export const PERSISTENCE_VERSION = 1;

/**
 * Deliberately excludes credentials, the session environment, MCP auth headers,
 * live resolver objects, and RPC ids — an id from a dead process can never be
 * answered, and pretending otherwise is how a resumed plan card ends up wired
 * to nothing.
 */
export interface GrokPersistedSession {
  version: typeof PERSISTENCE_VERSION;
  grokSessionId: string;
  cwd: string;
  model?: string;
  /** Last effort Grok confirmed, not the last one the UI optimistically showed. */
  confirmedEffort?: string;
  permissionMode: PermissionMode;
  planMode: boolean;
  /**
   * Set when the session was suspended while a plan awaited approval. On resume
   * this only drives re-entry; the card is not shown until a FRESH reverse RPC
   * arrives to bind it to.
   */
  awaitingPlanApproval?: boolean;
}

/* -------------------------------------------------------------------------- */
/* Process                                                                     */
/* -------------------------------------------------------------------------- */

/**
 * `--no-leader` is an option of `grok agent`, not of `stdio`, so it must precede
 * the subcommand — `grok agent stdio --no-leader` fails to parse. Argument order
 * is asserted in tests, not just flag presence.
 */
export const buildGrokArgs = (options: {
  model?: string;
  effort?: string;
  alwaysApprove?: boolean;
}): string[] => {
  const args = ["agent", "--no-leader"];
  if (options.model) args.push("--model", options.model);
  if (options.effort) args.push("--reasoning-effort", options.effort);
  if (options.alwaysApprove) args.push("--always-approve");
  args.push("stdio");
  return args;
};

/* Session settings ids (Paseo `config.settings` / `session.config.settings`) */

/**
 * Composer plan toggle. Paseo only treats the id `plan_mode` as plan mode:
 * the icon turns blue while it is on, and Command Center lists On/Off.
 * Any other id is a generic control that does not change appearance.
 * Wire: `session/set_mode` plan|agent.
 */
export const PLAN_SETTING = "plan_mode";
/** Previous setting id. Still accepted on open and configure. */
export const LEGACY_PLAN_SETTING = "planMode";

/** Boolean plan toggle from a Paseo settings map, or undefined when absent. */
export function readPlanSetting(
  settings: Readonly<Record<string, unknown>> | undefined,
): boolean | undefined {
  if (!settings) return undefined;
  const value =
    PLAN_SETTING in settings ? settings[PLAN_SETTING] : settings[LEGACY_PLAN_SETTING];
  if (value === true || value === false) return value;
  return undefined;
}
/** Fallback carrier for the permission mode when a host puts it in settings. */
export const PERMISSION_SETTING = "permissionMode";

/**
 * Plugin version, mirrored from package.json by a test. Kept as a constant
 * because the server bundle has no module URL at runtime (esbuild in the
 * Paseo plugin host), so the package file cannot be located.
 */
export const PLUGIN_VERSION = "0.2.2";
