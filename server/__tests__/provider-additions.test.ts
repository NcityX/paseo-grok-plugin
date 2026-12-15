import test from "node:test";
import assert from "node:assert/strict";
import { resolveGrokHome } from "../grok-home";
import { buildChildEnv } from "../grok-process";
import { toProviderUsage } from "../dialect/usage";
import { preapprovedOption } from "../dialect/tool-permission";
import { normalizeSessionList, toSessionSummary } from "../session-catalog";
import { validateSessionRef } from "../session-management";
import { toPlanResolution } from "../dialect/plan";
import { PLAN_ACTION } from "../../shared/contracts";

const id = "12345678-1234-4234-8234-123456789abc";
test("custom Grok home matches the child environment and rejects relative paths", () => {
  assert.equal(resolveGrokHome({ HOME: "/tmp/user" }), "/tmp/user/.grok");
  assert.equal(buildChildEnv({ GROK_HOME: "~/alternate" }, { HOME: "/tmp/user" }).GROK_HOME, "/tmp/user/alternate");
  assert.throws(() => resolveGrokHome({ GROK_HOME: "relative" }), /absolute/);
});
test("cost ticks are USD, context-only updates survive, invalid usage stays absent", () => {
  assert.equal(toProviderUsage({ costUsdTicks: 1250000000 })?.totalCostUsd, 0.125);
  assert.deepEqual(toProviderUsage(undefined, 256000, 123), { contextWindowUsedTokens: 123, contextWindowMaxTokens: 256000 });
  assert.equal(toProviderUsage({ inputTokens: -1, outputTokens: NaN, costUsdTicks: Infinity }), undefined);
});
test("preapproval matches only the use_tool target and never broadens a permission", () => {
  const grants = [{ kind: "mcp" as const, server: "paseo", tool: "list" }];
  // Shape of a Grok 1.0.46 MCP permission request, from the tools/compat-smoke.ts
  // capture on 2026-10-07. Option kinds other than allow_once are inferred from
  // how the capture was mapped.
  const options = [
    { optionId: "always-allow", name: "always allow", kind: "allow_always" },
    { optionId: "allow-once", name: "allow once", kind: "allow_once" },
    { optionId: "reject-once", name: "reject once", kind: "reject_once" },
  ];
  const useTool = (toolName: string, toolInput: unknown = {}) =>
    ({ variant: "UseTool", tool_name: toolName, tool_input: toolInput });
  const params = { toolCall: { kind: "other", title: "paseo__list", rawInput: useTool("paseo__list") }, options };
  assert.equal(preapprovedOption(params, grants), "allow-once");

  const call = (toolCall: Record<string, unknown>) => preapprovedOption({ ...params, toolCall }, grants);
  // The granted name in another tool's arguments or title does not borrow the grant.
  assert.equal(call({ kind: "other", title: "paseo__kill", rawInput: useTool("paseo__kill", { name: "paseo__list" }) }), undefined);
  assert.equal(call({ kind: "other", title: "paseo__list", rawInput: useTool("paseo__kill") }), undefined);
  assert.equal(call({ kind: "other", title: "paseo__list", rawInput: { name: "paseo__list" } }), undefined);
  assert.equal(call({ kind: "other", title: "paseo__list" }), undefined);
  assert.equal(call({ kind: "other", rawInput: useTool("paseo__list_all") }), undefined);
  // Only use_tool requests with a declared kind qualify.
  assert.equal(call({ title: "paseo__list", rawInput: useTool("paseo__list") }), undefined);
  assert.equal(call({ kind: "execute", rawInput: useTool("paseo__list") }), undefined);
  assert.equal(call({ kind: "other", rawInput: { tool_name: "paseo__list", tool_input: {} } }), undefined);
  assert.equal(call({ kind: "other", rawInput: { ...useTool("paseo__list"), variant: "SpawnSubagent" } }), undefined);
  // Never anything wider than one call, and nothing without a grant.
  assert.equal(preapprovedOption({ ...params, options: [options[0], options[2]] }, grants), undefined);
  assert.equal(preapprovedOption(params, []), undefined);
});
test("catalog filters malformed records and creates resumable persistence", () => {
  const rows = normalizeSessionList([null, {}, { sessionId: id, cwd: "/tmp", title: "Example", secret: "omit" }], "EXAMPLE");
  assert.deepEqual(rows, [{ sessionId: id, cwd: "/tmp", title: "Example" }]);
  assert.ok(toSessionSummary(rows[0]).persistence);
  assert.deepEqual(normalizeSessionList(rows, "absent"), []);
});
test("session management rejects option injection and relative storage paths", () => {
  assert.doesNotThrow(() => validateSessionRef({ sessionId: id, cwd: "/tmp" }));
  assert.throws(() => validateSessionRef({ sessionId: "--help", cwd: "/tmp" }));
  assert.throws(() => validateSessionRef({ sessionId: id, cwd: "../tmp" }));
});
test("approval notes use the SDK updatedInput field", () => {
  assert.equal(toPlanResolution({ behavior: "allow", selectedActionId: PLAN_ACTION.implement, updatedInput: { feedback: "  preserve tests  " } }).approvalFeedback, "preserve tests");
});
