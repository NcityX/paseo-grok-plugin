/**
 * Plan approval: Grok's `_x.ai/exit_plan_mode` <-> Paseo's `kind: "plan"` card.
 *
 * Two things here are easy to get wrong and both are release blockers.
 *
 * 1. The plan body usually does NOT travel in the RPC. `planContent` was null
 *    in the first captured run; Grok had written the text to `plan.md` through
 *    the ACP filesystem capability and expected the client to read it back. In
 *    a later run, where our filesystem handler returned a proper error for a
 *    not-yet-existing file instead of a fake success, `planContent` arrived
 *    inline. So both paths are real and both must be handled — a client that
 *    only reads one of them shows an empty plan some of the time.
 *
 * 2. Grok's review offers three actions with genuinely different effects, and
 *    Paseo's `intent` union only has `implement | implement_resume | dismiss`.
 *    The distinction is therefore carried by our own action ids, read back off
 *    `selectedActionId` — collapsing "request changes" into "quit" loses the
 *    user's revision notes and silently ends the planning loop.
 */
import type {
  ProviderPermissionAction,
  ProviderPermissionRequest,
  ProviderPermissionResponse,
} from "@getpaseo/plugin/server/provider";
import {
  GROK_EXT,
  PLAN_ACTION,
  PLAN_DECISIONS,
  type ExitPlanModeParams,
  type PlanActionId,
  type PlanDecision,
  type PlanOutcome,
} from "../../shared/contracts";

/** Shown when a plan is approved with no text, so the card is never blank. */
const EMPTY_PLAN_NOTICE =
  "Grok exited plan mode without writing a plan.\n\n" +
  "Approve to start implementing anyway, request changes to keep planning, or quit plan mode.";

/**
 * Work out what to show, given the RPC and whatever the filesystem bridge
 * captured for this session's `plan.md`.
 *
 * An empty plan is a legitimate state — Grok's own review surface still opens
 * with an empty-state message — so this never suppresses the card. It returns
 * the text plus whether it was actually empty, and the caller decides what to
 * render; approval is never skipped on account of emptiness.
 */
export function resolvePlanText(
  params: Pick<ExitPlanModeParams, "planContent">,
  planFileContent?: string,
): { text: string; isEmpty: boolean } {
  const inline = params.planContent?.trim();
  if (inline) return { text: params.planContent as string, isEmpty: false };

  const fromFile = planFileContent?.trim();
  if (fromFile) return { text: planFileContent as string, isEmpty: false };

  return { text: "", isEmpty: true };
}

export function buildPlanActions(): ProviderPermissionAction[] {
  return [
    {
      id: PLAN_ACTION.implement,
      label: "Implement",
      behavior: "allow",
      variant: "primary",
      intent: "implement",
    },
    {
      // Deny at the Paseo level, but semantically "keep planning" — Grok
      // revises and plan mode stays on. The user's notes ride along as a
      // follow-up prompt, which is exactly what Grok's own TUI does.
      id: PLAN_ACTION.requestChanges,
      label: "Request changes",
      behavior: "deny",
      variant: "secondary",
      intent: "dismiss",
    },
    {
      id: PLAN_ACTION.abandon,
      label: "Quit plan",
      behavior: "deny",
      variant: "danger",
      intent: "dismiss",
    },
  ];
}

export function toPermissionRequest(
  params: ExitPlanModeParams,
  permissionId: string,
  planFileContent?: string,
): ProviderPermissionRequest {
  const { text, isEmpty } = resolvePlanText(params, planFileContent);

  return {
    id: permissionId,
    name: GROK_EXT.exitPlanMode,
    kind: "plan",
    title: "Plan",
    ...(isEmpty ? { description: EMPTY_PLAN_NOTICE } : {}),
    input: { plan: text },
    actions: buildPlanActions(),
  };
}

const isPlanActionId = (value: unknown): value is PlanActionId =>
  typeof value === "string" && Object.prototype.hasOwnProperty.call(PLAN_DECISIONS, value);

export interface PlanResolution extends PlanDecision {
  /**
   * Revision notes to send as a fresh prompt after the RPC is answered.
   *
   * Grok 1.0.34 exposes no verified feedback field on the exit_plan_mode
   * response, and inventing one would be rejected, so feedback travels the
   * same way it does in Grok's own UI: as the next prompt, with plan mode
   * still on.
   */
  followUpPrompt?: string;
  approvalFeedback?: string;
}

/**
 * Map a Paseo permission response onto a Grok outcome.
 *
 * An unrecognised or missing action is deliberately NOT treated as approval.
 * A malformed response, an error, or a future action id we don't know about
 * all fall through to "abandoned" on a deny and throw on an allow — approving
 * a plan is something the user has to have actually chosen.
 */
export function toPlanResolution(response: ProviderPermissionResponse): PlanResolution {
  const actionId = response.selectedActionId;

  if (response.behavior === "allow") {
    if (!isPlanActionId(actionId) || actionId !== PLAN_ACTION.implement) {
      throw new Error(
        `Refusing to approve a plan for an unrecognised action: ${String(actionId)}`,
      );
    }
    const notes = response.updatedInput?.feedback;
    return { ...PLAN_DECISIONS[PLAN_ACTION.implement], ...(typeof notes === "string" && notes.trim() ? { approvalFeedback: notes.trim() } : {}) };
  }

  // Deny: distinguish "keep planning" from "give up", defaulting to the
  // conservative one (abandon) when the client didn't tell us which.
  if (actionId === PLAN_ACTION.requestChanges) {
    const feedback = response.message?.trim();
    return {
      ...PLAN_DECISIONS[PLAN_ACTION.requestChanges],
      ...(feedback ? { feedback, followUpPrompt: feedback } : {}),
    };
  }

  return { ...PLAN_DECISIONS[PLAN_ACTION.abandon] };
}

/** The exact payload sent back on the reverse RPC. Nothing else is invented. */
export function toGrokResponse(resolution: PlanDecision): { outcome: PlanOutcome } {
  return { outcome: resolution.outcome };
}
