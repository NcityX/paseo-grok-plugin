import test from "node:test";
import assert from "node:assert/strict";

import { PLAN_SETTING, readPlanSetting } from "../../shared/contracts";

test("the composer plan toggle uses the id Paseo highlights", () => {
  assert.equal(PLAN_SETTING, "plan_mode");
});

test("plan setting reads plan_mode and the previous planMode id", () => {
  assert.equal(readPlanSetting({ plan_mode: true }), true);
  assert.equal(readPlanSetting({ planMode: false }), false);
  assert.equal(readPlanSetting({ plan_mode: false, planMode: true }), false);
  assert.equal(readPlanSetting({ plan_mode: "yes" }), undefined);
  assert.equal(readPlanSetting(undefined), undefined);
});
