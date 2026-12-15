import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs/promises";
import path from "node:path";
import { buildChildEnv, resolveGrokBinary } from "./grok-process";
import { resolveGrokHome } from "./grok-home";
import { liveSessions } from "./live-sessions";
import { withNativeClient } from "./native-client";
import { toProviderUsage } from "./dialect/usage";
import type { GrokUsageUpdate } from "../shared/contracts";

const run = promisify(execFile);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function validateSessionRef(ref: { sessionId: string; cwd: string }): void {
  if (!uuid.test(ref.sessionId) || !path.isAbsolute(ref.cwd)) throw new Error("Invalid Grok session reference");
}
async function cli(args: string[]): Promise<string> {
  const { stdout } = await run(resolveGrokBinary().path, args, { env: buildChildEnv({}), timeout: 20_000, maxBuffer: 2 * 1024 * 1024 });
  return stdout;
}
export async function exportSession(ref: { sessionId: string; cwd: string }) {
  validateSessionRef(ref);
  return { markdown: await cli(["export", ref.sessionId]) };
}
export async function forkSession(ref: { sessionId: string; cwd: string }) {
  validateSessionRef(ref);
  if (liveSessions.get(ref.sessionId)?.active) throw new Error("Wait for the current turn to finish before forking");
  return withNativeClient(async client => {
    const r = await client.request<{ newSessionId?: string; newCwd?: string }>("_x.ai/session/fork", {
      sourceSessionId: ref.sessionId, sourceCwd: ref.cwd, newCwd: ref.cwd,
    });
    if (!r.newSessionId || !uuid.test(r.newSessionId)) throw new Error("Grok did not return a forked session ID");
    return { sessionId: r.newSessionId, cwd: r.newCwd ?? ref.cwd };
  });
}
async function readPlan(ref: { sessionId: string; cwd: string }): Promise<string | null> {
  const live = liveSessions.get(ref.sessionId)?.savedPlan;
  if (live !== undefined) return live;
  const root = path.join(resolveGrokHome(), "sessions");
  const file = path.join(root, encodeURIComponent(ref.cwd), ref.sessionId, "plan.md");
  try {
    const realRoot = await fs.realpath(root); const real = await fs.realpath(file);
    if (!real.startsWith(realRoot + path.sep)) throw new Error("Plan path escapes Grok session storage");
    if ((await fs.stat(real)).size > 1024 * 1024) throw new Error("Plan exceeds the display limit");
    return await fs.readFile(real, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}
export async function inspectSession(ref: { sessionId: string; cwd: string }) {
  validateSessionRef(ref);
  const raw = JSON.parse(await cli(["usage", ref.sessionId])) as { session?: GrokUsageUpdate };
  const usage = toProviderUsage(raw.session) ?? {};
  const live = liveSessions.get(ref.sessionId);
  return { plan: await readPlan(ref), awaitingPlanApproval: live?.awaitingPlanApproval ?? false, active: live?.active ?? false,
    context: live ? await live.inspectContext() : null,
    usage: { inputTokens: usage.inputTokens ?? null, outputTokens: usage.outputTokens ?? null,
      cachedInputTokens: usage.cachedInputTokens ?? null, totalCostUsd: usage.totalCostUsd ?? null },
  };
}
export async function reviewSessionPlan(input: { sessionId: string; cwd: string; decision: "implement" | "request_changes" | "quit"; notes: string }) {
  validateSessionRef(input);
  const live = liveSessions.get(input.sessionId);
  if (!live) throw new Error("Open this session through Grok Plugin before reviewing its plan");
  return { delivered: await live.reviewPlan(input.decision, input.notes) };
}
