import test from "node:test";
import assert from "node:assert/strict";

import { PERMISSION_META, type PermissionMode } from "../../shared/contracts";
import {
  canChangeModeInSession,
  requiresHumanApproval,
  toProviderModes,
  toSessionMeta,
} from "../dialect/permissions";

const MODES: readonly PermissionMode[] = ["ask", "auto", "always-approve"];

test("ask maps to yoloMode false, autoMode false", () => {
  assert.deepEqual(toSessionMeta("ask"), { yoloMode: false, autoMode: false });
  assert.deepEqual(toSessionMeta("ask"), PERMISSION_META.ask);
});

test("auto maps to yoloMode false, autoMode true", () => {
  assert.deepEqual(toSessionMeta("auto"), { yoloMode: false, autoMode: true });
  assert.deepEqual(toSessionMeta("auto"), PERMISSION_META.auto);
});

test("always-approve maps to yoloMode true and never sets autoMode", () => {
  const meta = toSessionMeta("always-approve");
  assert.deepEqual(meta, { yoloMode: true, autoMode: false });
  assert.equal(meta.autoMode, false);
  assert.equal(meta.yoloMode, true);
  assert.deepEqual(meta, PERMISSION_META["always-approve"]);
});

test("toProviderModes describes Ask / Auto / Always-approve, Ask first, unattended only on always-approve", () => {
  const modes = toProviderModes();
  assert.equal(modes.length, 3);
  assert.deepEqual(
    modes.map((m) => m.id),
    ["ask", "auto", "always-approve"],
  );
  assert.equal(modes[0]?.id, "ask", "Ask must be the default (first catalog entry)");
  assert.equal(modes[0]?.label, "Ask");
  assert.equal(modes[1]?.label, "Auto");
  assert.equal(modes[2]?.label, "Always-approve");

  const always = modes.find((m) => m.id === "always-approve");
  assert.equal(always?.isUnattended, true);
  for (const mode of modes) {
    if (mode.id === "always-approve") continue;
    assert.notEqual(mode.isUnattended, true, `${mode.id} must not be unattended`);
  }
});

test("plan and question require a human in every permission mode", () => {
  for (const mode of MODES) {
    // The flags change tool-call prompting; they must not skip these kinds.
    const meta = toSessionMeta(mode);
    assert.equal(requiresHumanApproval("plan"), true, `plan still gated in ${mode} (${JSON.stringify(meta)})`);
    assert.equal(requiresHumanApproval("question"), true, `question still gated in ${mode}`);
  }
});

test("permission mode supports a live session-scoped change", () => {
  assert.equal(canChangeModeInSession(), true);
});
