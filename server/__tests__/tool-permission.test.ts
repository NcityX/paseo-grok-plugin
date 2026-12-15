import { test } from "node:test";
import assert from "node:assert/strict";
import { toPermissionRequest, toGrokResponse, type GrokPermissionOption } from "../dialect/tool-permission";

const options: GrokPermissionOption[] = [
  { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
  { optionId: "allow_always_bash", name: "Always allow bash", kind: "allow_always" },
  { optionId: "reject_once", name: "Reject", kind: "reject_once" },
];

test("a tool request becomes a native tool card with Grok's own options as actions", () => {
  const { request } = toPermissionRequest(
    { toolCall: { toolCallId: "c1", title: "Run `ls`", kind: "execute", rawInput: { command: "ls" } }, options },
    "perm-1",
  );
  assert.equal(request.kind, "tool");
  assert.equal(request.id, "perm-1");
  assert.deepEqual(request.actions?.map((a) => [a.id, a.behavior]), [
    ["allow_once", "allow"],
    ["allow_always_bash", "allow"],
    ["reject_once", "deny"],
  ]);
  assert.deepEqual(request.input, { command: "ls" });
});

test("a request with no options is rejected rather than shown with nothing to click", () => {
  assert.throws(() => toPermissionRequest({ toolCall: { title: "x" }, options: [] }, "p"));
});

test("the selected option is echoed back verbatim", () => {
  assert.deepEqual(toGrokResponse({ behavior: "allow", selectedActionId: "allow_always_bash" }, options), {
    outcome: { outcome: "selected", optionId: "allow_always_bash" },
  });
  assert.deepEqual(toGrokResponse({ behavior: "deny", selectedActionId: "reject_once" }, options), {
    outcome: { outcome: "selected", optionId: "reject_once" },
  });
});

test("deny without a selection cancels; it never becomes an allow", () => {
  assert.deepEqual(toGrokResponse({ behavior: "deny" }, options), { outcome: { outcome: "cancelled" } });
});

test("allow without a selection picks allow_once only, never a broader grant", () => {
  assert.deepEqual(toGrokResponse({ behavior: "allow" }, options), {
    outcome: { outcome: "selected", optionId: "allow_once" },
  });
  const twoOnce: GrokPermissionOption[] = [
    { optionId: "a", kind: "allow_once" },
    { optionId: "b", kind: "allow_once" },
  ];
  assert.throws(() => toGrokResponse({ behavior: "allow" }, twoOnce));
});

test("a decision cannot select an option of the opposite behavior or an unknown one", () => {
  assert.throws(() => toGrokResponse({ behavior: "allow", selectedActionId: "reject_once" }, options));
  assert.throws(() => toGrokResponse({ behavior: "deny", selectedActionId: "allow_once" }, options));
  assert.throws(() => toGrokResponse({ behavior: "allow", selectedActionId: "nope" }, options));
});
