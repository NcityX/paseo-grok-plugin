import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { EFFORT_CONFIG_ID, readConfirmedEffort, type GrokConfigOption } from "../../shared/contracts";
import {
  resolveEffortForModel,
  setEffortParams,
  setModelParams,
  toProviderModels,
  type GrokModelState,
} from "../dialect/effort";

const fixture = (name: string) =>
  JSON.parse(
    readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", name), "utf8"),
  );

const capturedModelState = (): GrokModelState => fixture("initialize.response.json").result._meta.modelState;

const capturedModels = () => {
  const models = toProviderModels(capturedModelState());
  const grok46 = models.find((m) => m.id === "grok-4.6");
  const grok45 = models.find((m) => m.id === "grok-4.5");
  assert.ok(grok46, "captured catalog must include grok-4.6");
  assert.ok(grok45, "captured catalog must include grok-4.5");
  return { models, grok46, grok45 };
};

test("the captured catalog maps grok-4.6 and grok-4.5 with their real labels", () => {
  const { grok46, grok45 } = capturedModels();
  assert.equal(grok46.label, "Grok 4.6");
  assert.equal(grok46.description, "SpaceXAI's latest frontier model");
  assert.equal(grok46.isDefault, true);
  assert.equal(grok45.label, "Grok 4.5");
  assert.ok(!("description" in grok45), "grok-4.5 has no description on the wire");
  assert.ok(!("isDefault" in grok45) || grok45.isDefault !== true);
});

test("grok-4.6 exposes xhigh; grok-4.5 does not (release blocker)", () => {
  const { grok46, grok45 } = capturedModels();
  const ids46 = (grok46.thinkingOptions ?? []).map((o) => o.id);
  const ids45 = (grok45.thinkingOptions ?? []).map((o) => o.id);
  assert.deepEqual(ids46, ["xhigh", "high", "medium", "low"]);
  assert.ok(ids46.includes("xhigh"));
  assert.ok(!ids45.includes("xhigh"), "xhigh must never be offered on grok-4.5");
  assert.deepEqual(ids45, ["high", "medium", "low"]);
});

test("default effort is high for both captured models", () => {
  const { grok46, grok45 } = capturedModels();
  assert.equal(grok46.defaultThinkingOptionId, "high");
  assert.equal(grok45.defaultThinkingOptionId, "high");
  assert.equal(grok46.thinkingOptions?.find((o) => o.isDefault)?.id, "high");
  assert.equal(grok45.thinkingOptions?.find((o) => o.isDefault)?.id, "high");
});

test("contextWindowMaxTokens is 500000 on both captured models", () => {
  const { grok46, grok45 } = capturedModels();
  assert.equal(grok46.contextWindowMaxTokens, 500000);
  assert.equal(grok45.contextWindowMaxTokens, 500000);
});

test("switching grok-4.6@xhigh to grok-4.5 falls back to grok-4.5's default, not xhigh", () => {
  const { grok45 } = capturedModels();
  assert.equal(resolveEffortForModel(grok45, "xhigh"), "high");
  assert.notEqual(resolveEffortForModel(grok45, "xhigh"), "xhigh");
});

test("switching grok-4.6@medium to grok-4.5 keeps medium", () => {
  const { grok45, grok46 } = capturedModels();
  assert.equal(resolveEffortForModel(grok46, "medium"), "medium");
  assert.equal(resolveEffortForModel(grok45, "medium"), "medium");
});

test("grok-4.6 keeps xhigh because it supports it", () => {
  const { grok46 } = capturedModels();
  assert.equal(resolveEffortForModel(grok46, "xhigh"), "xhigh");
});

test("a model with no efforts omits thinkingOptions entirely", () => {
  const models = toProviderModels({
    currentModelId: "plain",
    availableModels: [
      { modelId: "plain", name: "Plain", _meta: { totalContextTokens: 8000 } },
      { modelId: "empty-array", name: "Empty", _meta: { reasoningEfforts: [] } },
    ],
  });
  assert.equal(models.length, 2);
  for (const model of models) {
    assert.ok(!("thinkingOptions" in model), `${model.id} must omit thinkingOptions, not send []`);
    assert.ok(!("defaultThinkingOptionId" in model));
    assert.equal(resolveEffortForModel(model, "high"), undefined);
  }
});

test("setEffortParams produces a bare string value, never a wrapped object", () => {
  const params = setEffortParams("sess-1", "low");
  assert.equal(params.sessionId, "sess-1");
  assert.equal(params.configId, EFFORT_CONFIG_ID);
  assert.equal(params.configId, "reasoning_effort");
  assert.equal(typeof params.value, "string");
  assert.notEqual(typeof params.value, "object");
  assert.equal(params.value, "low");
  assert.deepEqual(params, { sessionId: "sess-1", configId: "reasoning_effort", value: "low" });
});

test("setModelParams produces a bare string value", () => {
  assert.deepEqual(setModelParams("sess-1", "grok-4.7"), {
    sessionId: "sess-1",
    configId: "model",
    value: "grok-4.7",
  });
});

test("readConfirmedEffort against the captured config_option_update returns what Grok confirmed", () => {
  const notification = fixture("config-option-update.notification.json");
  const options = notification.params.update.configOptions as GrokConfigOption[];
  assert.equal(readConfirmedEffort(options), "low");

  const success = fixture("set-config-option.success.json");
  assert.equal(readConfirmedEffort(success.result.configOptions as GrokConfigOption[]), "low");
});

test("when the plural array is absent, the deprecated singular effort is used as a fallback", () => {
  const models = toProviderModels({
    currentModelId: "legacy",
    availableModels: [
      {
        modelId: "legacy",
        name: "Legacy",
        _meta: {
          supports_reasoning_effort: true,
          reasoningEffort: { id: "high", value: "high", label: "High Effort", default: true },
        },
      },
    ],
  });
  assert.equal(models[0]?.defaultThinkingOptionId, "high");
  assert.deepEqual(
    models[0]?.thinkingOptions?.map((o) => o.id),
    ["high"],
  );
});
