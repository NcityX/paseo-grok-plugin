/**
 * Translates Grok's per-model reasoning-effort catalog into Paseo's
 * `ProviderModel` / thinking-option shape, and builds the
 * `session/set_config_option` params that actually change it.
 *
 * Verified live: `value` is a bare string
 * (`{ sessionId, configId: "reasoning_effort", value: "low" }`). The wrapped
 * form `{ value: { value: "low" } }` is rejected by the 1.0.34 binary. The
 * confirmed effort is whatever Grok echoes back in `configOptions` — never
 * the value we sent.
 *
 * Effort ids are per-model. grok-4.7 and grok-4.6 offer xhigh; grok-4.5 does
 * not, so a model switch must re-resolve rather than reuse the previous id.
 */
import type { ProviderModel, ProviderThinkingOption } from "@getpaseo/plugin/server/provider";
import {
  EFFORT_CONFIG_ID,
  type GrokReasoningEffort,
  type SetConfigOptionParams,
} from "../../shared/contracts";

export interface GrokAvailableModel {
  modelId: string;
  name: string;
  description?: string;
  _meta?: GrokModelMeta;
}

export interface GrokModelState {
  currentModelId?: string;
  availableModels?: readonly GrokAvailableModel[];
}

interface GrokModelMeta {
  totalContextTokens?: number;
  reasoningEfforts?: readonly GrokReasoningEffort[];
  /** Deprecated singular catalog entry or current-id string. */
  reasoningEffort?: GrokReasoningEffort | string;
  supportsReasoningEffort?: boolean;
  /** Deprecated snake_case twin of `supportsReasoningEffort`. */
  supports_reasoning_effort?: boolean;
}

function isEffortObject(value: unknown): value is GrokReasoningEffort {
  if (typeof value !== "object" || value === null) return false;
  const rec = value as { id?: unknown; value?: unknown; label?: unknown };
  return typeof rec.id === "string" && typeof rec.value === "string" && typeof rec.label === "string";
}

/**
 * Prefer the plural `reasoningEfforts` array. The singular fields are
 * deprecated and only consulted when that array is missing entirely — an
 * empty array means "this model has no efforts", not "look at the fallback".
 */
function readReasoningEfforts(meta: GrokModelMeta | undefined): GrokReasoningEffort[] {
  if (!meta) return [];
  if (Array.isArray(meta.reasoningEfforts)) {
    return meta.reasoningEfforts.filter(isEffortObject);
  }

  if (isEffortObject(meta.reasoningEffort)) return [meta.reasoningEffort];

  const supports = meta.supportsReasoningEffort ?? meta.supports_reasoning_effort;
  if (typeof meta.reasoningEffort === "string" && meta.reasoningEffort.length > 0 && supports !== false) {
    return [{ id: meta.reasoningEffort, value: meta.reasoningEffort, label: meta.reasoningEffort, default: true }];
  }
  return [];
}

function toThinkingOption(effort: GrokReasoningEffort): ProviderThinkingOption {
  const option: ProviderThinkingOption = { id: effort.id, label: effort.label };
  if (effort.description) option.description = effort.description;
  if (effort.default) option.isDefault = true;
  return option;
}

export function toProviderModels(modelState: GrokModelState): ProviderModel[] {
  const currentModelId = modelState.currentModelId;
  const available = modelState.availableModels ?? [];

  return available.map((raw) => {
    const model: ProviderModel = { id: raw.modelId, label: raw.name };
    if (raw.description) model.description = raw.description;
    if (currentModelId !== undefined && raw.modelId === currentModelId) model.isDefault = true;

    const total = raw._meta?.totalContextTokens;
    if (typeof total === "number") model.contextWindowMaxTokens = total;

    const efforts = readReasoningEfforts(raw._meta);
    // An empty list must omit the key: the UI hides the control only when
    // `thinkingOptions` is absent, not when it is `[]`.
    if (efforts.length === 0) return model;

    model.thinkingOptions = efforts.map(toThinkingOption);
    const defaultEffort = efforts.find((effort) => effort.default === true);
    if (defaultEffort) model.defaultThinkingOptionId = defaultEffort.id;
    return model;
  });
}

export function resolveEffortForModel(model: ProviderModel, desiredEffortId: string): string | undefined {
  const options = model.thinkingOptions;
  if (!options || options.length === 0) return undefined;
  if (options.some((option) => option.id === desiredEffortId)) return desiredEffortId;

  if (model.defaultThinkingOptionId && options.some((option) => option.id === model.defaultThinkingOptionId)) {
    return model.defaultThinkingOptionId;
  }
  return options.find((option) => option.isDefault)?.id;
}

export function setEffortParams(sessionId: string, effortId: string): SetConfigOptionParams {
  return { sessionId, configId: EFFORT_CONFIG_ID, value: effortId };
}

/** Same bare-string rule as effort. Verified on CLI 1.0.40. */
export function setModelParams(sessionId: string, modelId: string): SetConfigOptionParams {
  return { sessionId, configId: "model", value: modelId };
}
