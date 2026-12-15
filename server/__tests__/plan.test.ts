import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  resolvePlanText,
  toPermissionRequest,
  toPlanResolution,
  toGrokResponse,
  buildPlanActions,
} from "../dialect/plan";
import { PLAN_ACTION } from "../../shared/contracts";

const fixture = (name: string) =>
  JSON.parse(
    readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", name), "utf8"),
  );

const PLAN_TEXT = "Create a single file named hello.txt.\n";

test("the real captured RPC carries a null plan body, so the file is the source", () => {
  const real = fixture("exit-plan-mode.request.json");
  assert.equal(real.params.planContent, null);

  const resolved = resolvePlanText(real.params, PLAN_TEXT);
  assert.equal(resolved.text, PLAN_TEXT);
  assert.equal(resolved.isEmpty, false);
});

test("an inline plan body wins when Grok sends one", () => {
  const resolved = resolvePlanText({ planContent: "inline plan" }, "stale file content");
  assert.equal(resolved.text, "inline plan");
});

test("an empty plan still opens an approval card", () => {
  const request = toPermissionRequest(
    { sessionId: "s1", toolCallId: "call-1", planContent: null },
    "perm-1",
  );
  assert.equal(request.kind, "plan");
  assert.equal(request.input?.plan, "");
  // Emptiness must not be a reason to skip the human gate.
  assert.ok(request.actions && request.actions.length === 3);
  assert.ok(typeof request.description === "string" && request.description.length > 0);
});

test("whitespace-only plan content counts as empty", () => {
  assert.equal(resolvePlanText({ planContent: "   \n\t " }, "  ").isEmpty, true);
});

test("the card offers three distinct actions and only one of them approves", () => {
  const actions = buildPlanActions();
  assert.equal(actions.length, 3);
  assert.equal(new Set(actions.map((a) => a.id)).size, 3);

  const allowing = actions.filter((a) => a.behavior === "allow");
  assert.equal(allowing.length, 1, "exactly one action may approve the plan");
  assert.equal(allowing[0].id, PLAN_ACTION.implement);
});

test("implement approves and turns plan mode off", () => {
  const resolution = toPlanResolution({ behavior: "allow", selectedActionId: PLAN_ACTION.implement });
  assert.equal(resolution.outcome, "approved");
  assert.equal(resolution.keepPlanMode, false);
  assert.deepEqual(toGrokResponse(resolution), { outcome: "approved" });
});

test("request changes keeps plan mode on and carries the notes as a follow-up prompt", () => {
  const resolution = toPlanResolution({
    behavior: "deny",
    selectedActionId: PLAN_ACTION.requestChanges,
    message: "  use a config file instead  ",
  });
  assert.equal(resolution.outcome, "cancelled");
  assert.equal(resolution.keepPlanMode, true, "requesting changes must not end planning");
  assert.equal(resolution.followUpPrompt, "use a config file instead");
});

test("quit plan abandons without keeping plan mode", () => {
  const resolution = toPlanResolution({ behavior: "deny", selectedActionId: PLAN_ACTION.abandon });
  assert.equal(resolution.outcome, "cancelled", "the wire has no distinct quit outcome; quit is cancelled + explicit exit");
  assert.equal(resolution.keepPlanMode, false);
  assert.equal(resolution.stopTurn, true, "quit must stop the planning turn and leave plan mode");
  assert.equal(resolution.followUpPrompt, undefined);
});

test("request changes and quit never collapse into the same behaviour", () => {
  const changes = toPlanResolution({ behavior: "deny", selectedActionId: PLAN_ACTION.requestChanges });
  const quit = toPlanResolution({ behavior: "deny", selectedActionId: PLAN_ACTION.abandon });
  // Same wire outcome (Grok 1.0.34 has no distinct quit), different behaviour.
  assert.notEqual(changes.keepPlanMode, quit.keepPlanMode);
  assert.notEqual(Boolean(changes.stopTurn), Boolean(quit.stopTurn));
});

test("an unknown action can never approve a plan", () => {
  assert.throws(() => toPlanResolution({ behavior: "allow", selectedActionId: "something-else" }));
  // A bare allow with no action id is not a user decision either.
  assert.throws(() => toPlanResolution({ behavior: "allow" }));
});

test("a deny with no action id falls back to abandon, never to approval", () => {
  const resolution = toPlanResolution({ behavior: "deny" });
  assert.equal(resolution.outcome, "cancelled");
  assert.equal(resolution.stopTurn, true);
  assert.notEqual(resolution.outcome, "approved");
});

test("an interrupted or errored deny still never becomes an approval", () => {
  const resolution = toPlanResolution({
    behavior: "deny",
    message: "the session failed",
    interrupt: true,
  });
  assert.notEqual(resolution.outcome, "approved");
});

test("the wire payload contains only the outcome", () => {
  const resolution = toPlanResolution({
    behavior: "deny",
    selectedActionId: PLAN_ACTION.requestChanges,
    message: "notes",
  });
  // Feedback travels as the next prompt; no unverified field is invented on
  // the exit_plan_mode response itself.
  assert.deepEqual(Object.keys(toGrokResponse(resolution)), ["outcome"]);
});
