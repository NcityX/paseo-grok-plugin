import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { toProviderCommands, commandPromptText, isCompactCommand, isModelTurn } from "../dialect/commands";

const fixture = (name: string) =>
  JSON.parse(readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", name), "utf8"));

test("Grok 1.0.34's advertised commands map to composer commands", () => {
  const commands = toProviderCommands(fixture("initialize.response.json").result._meta.availableCommands);
  const names = commands.map((c) => c.name);
  assert.deepEqual(names, ["compact", "context", "session-info", "deep-research", "workflow", "goal"]);

  const compact = commands.find((c) => c.name === "compact");
  assert.equal(compact?.description, "Compress conversation history to save context window");
  assert.equal(compact?.argumentHint, "optional context about what to preserve");

  // `input: null` means no argument hint, not an empty one.
  const context = commands.find((c) => c.name === "context");
  assert.equal("argumentHint" in (context ?? {}), false);
});

test("always-approve is hidden: mode is fixed per session", () => {
  const names = toProviderCommands(fixture("initialize.response.json").result._meta.availableCommands).map((c) => c.name);
  assert.equal(names.includes("always-approve"), false);
});

test("malformed lists degrade to nothing rather than throwing", () => {
  assert.deepEqual(toProviderCommands(undefined), []);
  assert.deepEqual(toProviderCommands("nope"), []);
  assert.deepEqual(toProviderCommands([null, { description: "no name" }, { name: "" }]), []);
});

test("/context is sent as /session-info because Grok answers nothing to /context over ACP", () => {
  assert.equal(commandPromptText("context", ""), "/session-info");
  assert.equal(commandPromptText("compact", "keep the plan"), "/compact keep the plan");
  assert.equal(commandPromptText("goal", ""), "/goal");
});

test("isCompactCommand matches only the compact command", () => {
  assert.equal(isCompactCommand("/compact"), true);
  assert.equal(isCompactCommand("/compact keep the plan"), true);
  assert.equal(isCompactCommand("/compaction"), false);
  assert.equal(isCompactCommand("please /compact"), false);
});

test("isModelTurn separates model turns from host turns", () => {
  assert.equal(isModelTurn({ totalTokens: 18559, inputTokens: 18525, modelId: "grok-4.6" }), true);
  assert.equal(isModelTurn({ usage: { totalTokens: 1234, inputTokens: 1000 } }), true);
  assert.equal(isModelTurn({ totalTokens: 0, modelId: "grok-4.6" }), false);
  assert.equal(isModelTurn(undefined), false);
});
