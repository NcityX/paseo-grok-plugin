import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
export const sessionRef = z.object({ sessionId: z.string().uuid(), cwd: z.string().min(1) });
export const sessionList = defineRpc({ name: "sessions.list", input: z.object({ query: z.string().optional() }), output: z.object({ sessions: z.array(sessionRef.extend({ title: z.string().optional(), updatedAt: z.string().optional() })) }) });
export const sessionDetails = defineRpc({ name: "sessions.details", input: sessionRef, output: z.object({
  plan: z.string().nullable(), awaitingPlanApproval: z.boolean(), active: z.boolean(),
  usage: z.object({ inputTokens: z.number().nullable(), outputTokens: z.number().nullable(), cachedInputTokens: z.number().nullable(), totalCostUsd: z.number().nullable() }),
  context: z.object({ used: z.number(), total: z.number(), categories: z.array(z.object({ label: z.string(), tokens: z.number() })) }).nullable(),
}) });
export const sessionFork = defineRpc({ name: "sessions.fork", input: sessionRef, output: sessionRef });
export const sessionExport = defineRpc({ name: "sessions.export", input: sessionRef, output: z.object({ markdown: z.string() }) });
export const sessionReviewPlan = defineRpc({ name: "sessions.review-plan", input: sessionRef.extend({ decision: z.enum(["implement", "request_changes", "quit"]), notes: z.string().max(64_000) }), output: z.object({ delivered: z.boolean() }) });
