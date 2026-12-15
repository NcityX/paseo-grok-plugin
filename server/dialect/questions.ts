/**
 * Translates Grok's `x.ai/ask_user_question` reverse RPC into Paseo's native
 * "question" permission card, and translates the resulting
 * `ProviderPermissionResponse` back into the `QuestionResponse` Grok expects.
 *
 * Both ends key answers by a different string (see `shared/contracts.ts`):
 * Grok replies keyed by the original question TEXT and rejects a payload
 * with two identical question texts; Paseo's native card returns answers
 * keyed by the question's `header`. This module owns synthesis of a unique
 * header per question and the translation in both directions — Grok's own
 * `header` is displayed but never used as a key.
 *
 * `multiSelect` is adapted into one Include/Do not include native question
 * per option plus an optional free-text answer. The reply remains keyed by
 * the original question text. A synthetic skip option omits that answer.
 */
import type { ProviderPermissionRequest, ProviderPermissionResponse } from "@getpaseo/plugin/server/provider";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import { GROK_EXT, type QuestionBinding, type QuestionCardBinding, type QuestionResponse } from "../../shared/contracts";

/* -------------------------------------------------------------------------- */
/* Grok's wire shape                                                          */
/* -------------------------------------------------------------------------- */

export interface GrokQuestionOption {
  label: string;
  description?: string;
}

export interface GrokQuestion {
  question: string;
  header?: string;
  options?: GrokQuestionOption[];
  /** `null` and `undefined` both mean "not requested"; only `true` matters. */
  multiSelect?: boolean | null;
}

export interface AskUserQuestionParams {
  sessionId: string;
  toolCallId: string;
  questions: GrokQuestion[];
}

/* -------------------------------------------------------------------------- */
/* Binding extension                                                          */
/* -------------------------------------------------------------------------- */

/** Retain the original request alongside the native-card answer mapping. */
export interface QuestionBindingWithMultiSelect extends QuestionBinding {
  multiSelectRequested: boolean;
}

export interface QuestionCardBindingWithMultiSelect extends QuestionCardBinding {
  bindings: readonly QuestionBindingWithMultiSelect[];
}

/* -------------------------------------------------------------------------- */
/* Native card shape (Paseo's reference `question` permission input)          */
/* -------------------------------------------------------------------------- */

interface NativeQuestionOption {
  label: string;
}

interface NativeQuestion {
  id: string;
  header: string;
  question: string;
  options: NativeQuestionOption[];
  isOther: boolean;
}

/* -------------------------------------------------------------------------- */
/* Grok -> Paseo                                                              */
/* -------------------------------------------------------------------------- */

export function toPermissionRequest(
  params: AskUserQuestionParams,
  permissionId: string,
): { request: ProviderPermissionRequest; binding: QuestionCardBindingWithMultiSelect } {
  if (params.questions.length === 0) {
    throw new Error("ask_user_question sent with no questions");
  }

  const seenQuestionTexts = new Set<string>();
  const bindings: QuestionBindingWithMultiSelect[] = [];
  const nativeQuestions: NativeQuestion[] = [];

  params.questions.forEach((q, index) => {
    // Never silently overwrite an answer: two questions sharing text would
    // collide once translated back to Grok's question-text-keyed reply.
    if (seenQuestionTexts.has(q.question)) {
      throw new Error(`Duplicate question text: "${q.question}"`);
    }
    seenQuestionTexts.add(q.question);

    // Index-prefixed so it stays unique even when Grok reuses the same
    // `header` across questions; Grok's header is never used as a key.
    const header = `${index + 1}. ${q.question}`;
    const multiSelectRequested = q.multiSelect === true;
    const options = q.options ?? [];

    // Fold the description into the label only when it adds information;
    // Grok sometimes sends description === label, which would render as
    // "sqlite — sqlite".
    const displayLabel = (o: { label: string; description?: string }): string =>
      o.description && o.description.trim() !== o.label.trim() ? `${o.label} — ${o.description}` : o.label;
    const displayToOriginal: Record<string, string> = {};
    for (const o of options) displayToOriginal[displayLabel(o)] = o.label;

    let skipLabel = multiSelectRequested ? "No additional choices" : "Skip this question";
    while (Object.hasOwn(displayToOriginal, skipLabel)) skipLabel += " (skip)";
    const selectionHeaders = multiSelectRequested ? options.map((o, i) => ({
      header: `${header} [option ${i + 1}]`, label: o.label,
    })) : undefined;

    bindings.push({
      header,
      questionText: q.question,
      grokHeader: q.header,
      optionLabels: options.map((o) => o.label),
      displayToOriginal,
      multiSelectRequested,
      skipLabel,
      selectionHeaders,
    });

    for (const [i, selection] of (selectionHeaders ?? []).entries()) {
      nativeQuestions.push({ id: `${index}-option-${i}`, header: selection.header,
        question: `${q.question} — Include ${displayLabel(options[i])}?`,
        options: [{ label: "Include" }, { label: "Do not include" }], isOther: false });
    }
    nativeQuestions.push({
      id: String(index),
      header,
      // Grok's own header is folded into the body instead of used as a key.
      question: multiSelectRequested ? `${q.question} — Additional choices (or skip if none)`
        : q.header ? `${q.header}: ${q.question}` : q.question,
      // The native option has no description slot, so fold it into the label
      // rather than drop it silently.
      options: [...(multiSelectRequested ? [] : options.map((o) => ({ label: displayLabel(o) }))), { label: skipLabel }],
      isOther: true,
    });
  });

  const request: ProviderPermissionRequest = {
    id: permissionId,
    name: GROK_EXT.askUserQuestion,
    kind: "question",
    title:
      params.questions.length === 1
        ? params.questions[0].question
        : `Grok has ${params.questions.length} questions`,
    // `NativeQuestion` has no index signature, so TS won't structurally match
    // it against the recursive `JsonValue` type on its own even though every
    // field is a plain string/array/boolean built by us above — safe to cast.
    input: { questions: nativeQuestions as unknown as JsonValue },
  };

  return {
    request,
    binding: { rpcId: permissionId, sessionId: params.sessionId, bindings },
  };
}

/* -------------------------------------------------------------------------- */
/* Paseo -> Grok                                                              */
/* -------------------------------------------------------------------------- */

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function toGrokResponse(response: ProviderPermissionResponse, binding: QuestionCardBinding): QuestionResponse {
  // Any deny reason maps the same way; Grok has no channel for *why* here,
  // and a bare `{}` is explicitly malformed on the wire — never send it.
  if (response.behavior === "deny") {
    return { outcome: "cancelled" };
  }

  const updatedInput = response.updatedInput;
  const rawAnswers: Record<string, unknown> =
    isPlainObject(updatedInput) && isPlainObject(updatedInput.answers) ? updatedInput.answers : {};

  const allowedHeaders = new Set(binding.bindings.flatMap(b => [b.header, ...(b.selectionHeaders ?? []).map(s => s.header)]));
  for (const [header, value] of Object.entries(rawAnswers)) {
    if (!allowedHeaders.has(header)) throw new Error(`Unknown answer key (not part of this question card): "${header}"`);
    if (typeof value !== "string") throw new Error(`Answer for header "${header}" is not a string`);
  }
  const answers: Record<string, string> = {};
  for (const match of binding.bindings) {
    const selected: string[] = [];
    for (const option of match.selectionHeaders ?? []) {
      const choice = rawAnswers[option.header];
      if (choice === "Include") selected.push(option.label);
      else if (choice && choice !== "Do not include") throw new Error(`Choose Include or Do not include for "${option.header}"`);
    }
    const value = rawAnswers[match.header];
    if (typeof value === "string" && value && value !== match.skipLabel) selected.push(match.displayToOriginal[value] ?? value);
    if (selected.length) answers[match.questionText] = selected.join(", ");
  }

  if (Object.keys(answers).length === 0) {
    // No question actually got an answer — cancel rather than accept an
    // empty map, which Grok would otherwise read as "answered with nothing".
    return { outcome: "cancelled" };
  }

  return { outcome: "accepted", answers, partial_answers: {}, annotations: {} };
}
