import test from "node:test";
import assert from "node:assert/strict";

import type { ProviderPermissionResponse } from "@getpaseo/plugin/server/provider";

import {
  toPermissionRequest,
  toGrokResponse,
  type AskUserQuestionParams,
} from "../dialect/questions";

/* -------------------------------------------------------------------------- */
/* toPermissionRequest                                                        */
/* -------------------------------------------------------------------------- */

test("a single question produces one native question and one binding", () => {
  const params: AskUserQuestionParams = {
    sessionId: "s1",
    toolCallId: "t1",
    questions: [
      {
        question: "Which database?",
        header: "DB",
        options: [{ label: "Postgres" }, { label: "MySQL" }],
      },
    ],
  };

  const { request, binding } = toPermissionRequest(params, "perm-1");

  assert.equal(request.id, "perm-1");
  assert.equal(request.kind, "question");
  assert.equal(binding.rpcId, "perm-1");
  assert.equal(binding.sessionId, "s1");
  assert.equal(binding.bindings.length, 1);
  assert.equal(binding.bindings[0].questionText, "Which database?");
  assert.equal(binding.bindings[0].header, "1. Which database?");
  assert.equal(binding.bindings[0].grokHeader, "DB");
  assert.deepEqual(binding.bindings[0].optionLabels, ["Postgres", "MySQL"]);

  const input = request.input as { questions: Array<Record<string, unknown>> };
  assert.equal(input.questions.length, 1);
  assert.equal(input.questions[0].id, "0");
  assert.equal(input.questions[0].header, "1. Which database?");
  // Grok's own header is folded into the body, never used as a key.
  assert.equal(input.questions[0].question, "DB: Which database?");
  assert.deepEqual(input.questions[0].options, [{ label: "Postgres" }, { label: "MySQL" }, { label: "Skip this question" }]);
  assert.equal(input.questions[0].isOther, true);
});

test("multiple questions get distinct index-prefixed headers", () => {
  const params: AskUserQuestionParams = {
    sessionId: "s1",
    toolCallId: "t1",
    questions: [{ question: "Which database?" }, { question: "Which region?" }],
  };

  const { request, binding } = toPermissionRequest(params, "perm-2");

  assert.equal(binding.bindings.length, 2);
  assert.equal(binding.bindings[0].header, "1. Which database?");
  assert.equal(binding.bindings[1].header, "2. Which region?");
  assert.equal(request.title, "Grok has 2 questions");

  const input = request.input as { questions: Array<Record<string, unknown>> };
  assert.equal(input.questions[0].id, "0");
  assert.equal(input.questions[1].id, "1");
});

test("option labels are preserved on the binding, descriptions are folded into the native label", () => {
  const params: AskUserQuestionParams = {
    sessionId: "s1",
    toolCallId: "t1",
    questions: [
      {
        question: "Which plan?",
        options: [{ label: "Free", description: "No credit card required" }, { label: "Pro" }],
      },
    ],
  };

  const { request, binding } = toPermissionRequest(params, "perm-3");

  assert.deepEqual(binding.bindings[0].optionLabels, ["Free", "Pro"]);

  const input = request.input as { questions: Array<{ options: Array<{ label: string }> }> };
  assert.equal(input.questions[0].options[0].label, "Free — No credit card required");
  assert.equal(input.questions[0].options[1].label, "Pro");
});

test("multiSelect: null is treated as not requested", () => {
  const params: AskUserQuestionParams = {
    sessionId: "s1",
    toolCallId: "t1",
    questions: [{ question: "Pick one", multiSelect: null }],
  };

  const { binding } = toPermissionRequest(params, "perm-4");
  assert.equal(binding.bindings[0].multiSelectRequested, false);
});

test("multiSelect uses independent native selections and preserves the binding", () => {
  const params: AskUserQuestionParams = {
    sessionId: "s1",
    toolCallId: "t1",
    questions: [{ question: "Pick many", multiSelect: true, options: [{ label: "A" }, { label: "B" }] }],
  };

  const { request, binding } = toPermissionRequest(params, "perm-5");

  assert.equal(binding.bindings[0].multiSelectRequested, true);

  const input = request.input as { questions: Array<Record<string, unknown>> };
  // The native card has no multiSelect concept at all — never crash, never drop the question.
  assert.equal("multiSelect" in input.questions[0], false);
  assert.equal(input.questions[0].isOther, false);
  assert.equal(input.questions.length, 3);
});

test("two Grok questions sharing the same header still produce distinct synthesized keys", () => {
  const params: AskUserQuestionParams = {
    sessionId: "s1",
    toolCallId: "t1",
    questions: [
      { question: "First question?", header: "Setup" },
      { question: "Second question?", header: "Setup" },
    ],
  };

  const { binding } = toPermissionRequest(params, "perm-6");
  assert.notEqual(binding.bindings[0].header, binding.bindings[1].header);

  const response: ProviderPermissionResponse = {
    behavior: "allow",
    updatedInput: {
      answers: {
        [binding.bindings[0].header]: "Answer one",
        [binding.bindings[1].header]: "Answer two",
      },
    },
  };

  assert.deepEqual(toGrokResponse(response, binding), {
    outcome: "accepted",
    answers: { "First question?": "Answer one", "Second question?": "Answer two" },
    partial_answers: {},
    annotations: {},
  });
});

test("duplicate question text is rejected up front, never silently overwritten", () => {
  const params: AskUserQuestionParams = {
    sessionId: "s1",
    toolCallId: "t1",
    questions: [{ question: "Same text?" }, { question: "Same text?" }],
  };

  assert.throws(() => toPermissionRequest(params, "perm-7"), /Duplicate question text: "Same text\?"/);
});

/* -------------------------------------------------------------------------- */
/* toGrokResponse                                                             */
/* -------------------------------------------------------------------------- */

test("an answer keyed by an unknown header is rejected, not guessed at", () => {
  const params: AskUserQuestionParams = { sessionId: "s1", toolCallId: "t1", questions: [{ question: "Q1?" }] };
  const { binding } = toPermissionRequest(params, "perm-8");

  const response: ProviderPermissionResponse = {
    behavior: "allow",
    updatedInput: { answers: { "not-a-real-header": "value" } },
  };

  assert.throws(() => toGrokResponse(response, binding), /Unknown answer key/);
});

test("an unanswered question is omitted from the reply, not sent as null or empty string", () => {
  const params: AskUserQuestionParams = {
    sessionId: "s1",
    toolCallId: "t1",
    questions: [{ question: "Q1?" }, { question: "Q2?" }],
  };
  const { binding } = toPermissionRequest(params, "perm-9");

  const response: ProviderPermissionResponse = {
    behavior: "allow",
    updatedInput: { answers: { [binding.bindings[0].header]: "Answered" } },
  };

  const result = toGrokResponse(response, binding);
  assert.deepEqual(result, {
    outcome: "accepted",
    answers: { "Q1?": "Answered" },
    partial_answers: {},
    annotations: {},
  });
  assert.equal("Q2?" in (result as { answers: Record<string, string> }).answers, false);
});

test("deny, for any reason, maps to cancelled", () => {
  const params: AskUserQuestionParams = { sessionId: "s1", toolCallId: "t1", questions: [{ question: "Q?" }] };
  const { binding } = toPermissionRequest(params, "perm-10");

  const response: ProviderPermissionResponse = { behavior: "deny", message: "user closed the card" };
  assert.deepEqual(toGrokResponse(response, binding), { outcome: "cancelled" });
});

test("an allow with only empty-string answers maps to cancelled, not an empty accepted map", () => {
  const params: AskUserQuestionParams = { sessionId: "s1", toolCallId: "t1", questions: [{ question: "Q?" }] };
  const { binding } = toPermissionRequest(params, "perm-11");

  const response: ProviderPermissionResponse = {
    behavior: "allow",
    updatedInput: { answers: { [binding.bindings[0].header]: "" } },
  };

  assert.deepEqual(toGrokResponse(response, binding), { outcome: "cancelled" });
});

test("the cancelled path is never a bare {} — Grok treats that as malformed", () => {
  const params: AskUserQuestionParams = { sessionId: "s1", toolCallId: "t1", questions: [{ question: "Q?" }] };
  const { binding } = toPermissionRequest(params, "perm-12");

  const denied = toGrokResponse({ behavior: "deny" }, binding);
  const emptyAllow = toGrokResponse({ behavior: "allow", updatedInput: { answers: {} } }, binding);
  const noAnswersAtAll = toGrokResponse({ behavior: "allow" }, binding);

  for (const result of [denied, emptyAllow, noAnswersAtAll]) {
    assert.deepEqual(result, { outcome: "cancelled" });
    assert.notDeepEqual(result, {});
    assert.ok("outcome" in result, "cancelled response must always carry an outcome field");
  }
});

test("a description equal to the label is not duplicated in the display label", () => {
  const { request } = toPermissionRequest(
    { sessionId: "g", toolCallId: "t", questions: [
      { question: "Which database?", header: "DB", options: [
        { label: "sqlite", description: "sqlite" },
        { label: "postgres", description: "Fast relational DB" },
      ], multiSelect: null },
    ] } as never,
    "p1",
  );
  const labels = (request.input as { questions: { options: { label: string }[] }[] }).questions[0].options.map((o) => o.label);
  assert.deepEqual(labels, ["sqlite", "postgres — Fast relational DB", "Skip this question"]);
});

test("a clicked display label is folded back to Grok's original option label", () => {
  const { request, binding } = toPermissionRequest(
    { sessionId: "g", toolCallId: "t", questions: [
      { question: "Which database?", header: "DB", options: [
        { label: "postgres", description: "Fast relational DB" },
        { label: "sqlite" },
      ], multiSelect: null },
    ] } as never,
    "p2",
  );
  const header = (request.input as { questions: { header: string }[] }).questions[0].header;
  const clicked = toGrokResponse({ behavior: "allow", updatedInput: { answers: { [header]: "postgres — Fast relational DB" } } }, binding);
  assert.deepEqual(clicked, { outcome: "accepted", answers: { "Which database?": "postgres" }, partial_answers: {}, annotations: {} });
  // Free text ("Other") is passed through as typed.
  const other = toGrokResponse({ behavior: "allow", updatedInput: { answers: { [header]: "cockroachdb" } } }, binding);
  assert.equal((other as { answers: Record<string, string> }).answers["Which database?"], "cockroachdb");
});


test("multiple selections and individual skip round-trip without changing question keys", () => {
  const { binding } = toPermissionRequest({ sessionId: "s", toolCallId: "t", questions: [
    { question: "Features?", multiSelect: true, options: [{ label: "A" }, { label: "B" }, { label: "C" }] },
    { question: "Region?", options: [{ label: "EU" }] },
  ] }, "p");
  const [features, region] = binding.bindings;
  const answers = { [features.header]: features.skipLabel!, [region.header]: region.skipLabel!,
    [features.selectionHeaders![0].header]: "Include",
    [features.selectionHeaders![1].header]: "Do not include",
    [features.selectionHeaders![2].header]: "Include" };
  assert.deepEqual(toGrokResponse({ behavior: "allow", updatedInput: { answers } }, binding), {
    outcome: "accepted", answers: { "Features?": "A, C" }, partial_answers: {}, annotations: {},
  });
});
