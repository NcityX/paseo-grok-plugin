/**
 * Translates Paseo permission modes into Grok's `session/new` `_meta` flags
 * and the `ProviderMode` catalog Paseo renders.
 *
 * Always-approve supersedes auto — the pair is derived together from
 * `PERMISSION_META` rather than toggled independently. Live changes use the session-scoped
 * `x.ai/yolo_mode_changed` notification with a native yolo readback. Plan (and question) approval is a human
 * gate in every mode; Grok's own docs say the plan review UI "is not skipped
 * under auto or always-approve".
 */
import type { ProviderMode, ProviderPermissionRequest } from "@getpaseo/plugin/server/provider";
import {
  PERMISSION_META,
  PLAN_REQUIRES_HUMAN,
  type PermissionMode,
} from "../../shared/contracts";

const MODE_ORDER: readonly PermissionMode[] = ["ask", "auto", "always-approve"];

const MODE_LABEL: Record<PermissionMode, string> = {
  ask: "Ask",
  auto: "Auto",
  "always-approve": "Always-approve",
};

const MODE_DESCRIPTION: Record<PermissionMode, string> = {
  ask: "Prompt before each action.",
  auto: "Grok evaluates tool calls for automatic approval; some still require review.",
  "always-approve": "Unattended. Plan review still requires a human.",
};

export function toSessionMeta(mode: PermissionMode): { yoloMode: boolean; autoMode: boolean } {
  return { ...PERMISSION_META[mode] };
}

export function toProviderModes(): ProviderMode[] {
  // Ask is first so the catalog treats it as the default; ProviderMode has
  // no `isDefault` field. `isUnattended` is only true for always-approve.
  return MODE_ORDER.map((id) => {
    const mode: ProviderMode = { id, label: MODE_LABEL[id], description: MODE_DESCRIPTION[id] };
    if (id === "always-approve") mode.isUnattended = true;
    return mode;
  });
}

export function requiresHumanApproval(kind: ProviderPermissionRequest["kind"]): boolean {
  if (kind === "plan") return PLAN_REQUIRES_HUMAN;
  return kind === "question";
}

/** Live session-scoped notification support verified on Grok 1.0.44. */
export function canChangeModeInSession(): true {
  return true;
}
