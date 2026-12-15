import type { ProviderSessionSummary } from "@getpaseo/plugin/server/provider";
import { withNativeClient } from "./native-client";
import { toPersistence } from "./persistence";
import { PERSISTENCE_VERSION } from "../shared/contracts";

export interface NativeSession { sessionId: string; cwd: string; title?: string; updatedAt?: string }
export function normalizeSessionList(raw: unknown, query = "", limit = 100): NativeSession[] {
  if (!Array.isArray(raw)) return [];
  const needle = query.toLowerCase();
  return raw.filter((r): r is NativeSession => r && typeof r.sessionId === "string" && typeof r.cwd === "string" &&
    [r.title, r.cwd, r.sessionId].some(v => typeof v === "string" && v.toLowerCase().includes(needle)))
    .slice(0, Math.min(500, Math.max(1, limit))).map(r => ({ sessionId: r.sessionId, cwd: r.cwd,
      ...(typeof r.title === "string" ? { title: r.title } : {}), ...(typeof r.updatedAt === "string" ? { updatedAt: r.updatedAt } : {}) }));
}
export async function listNativeSessions(options: { cwd?: string; query?: string; limit?: number; binaryOverride?: string } = {}): Promise<NativeSession[]> {
  return withNativeClient(async client => {
    const all: unknown[] = []; let cursor: string | undefined;
    const seen = new Set<string>();
    for (let page = 0; page < 20; page++) {
      const result = await client.request<{ sessions?: unknown[]; nextCursor?: string }>("session/list", {
        ...(options.cwd ? { cwd: options.cwd } : {}), ...(cursor ? { cursor } : {}),
      });
      all.push(...(Array.isArray(result.sessions) ? result.sessions : []));
      cursor = result.nextCursor;
      if (!cursor || seen.has(cursor)) break;
      seen.add(cursor);
    }
    return normalizeSessionList(all, options.query, options.limit);
  }, { binaryOverride: options.binaryOverride });
}
export function toSessionSummary(session: NativeSession): ProviderSessionSummary {
  return { cwd: session.cwd, title: session.title, updatedAt: session.updatedAt,
    persistence: toPersistence({ version: PERSISTENCE_VERSION, grokSessionId: session.sessionId, cwd: session.cwd, permissionMode: "ask", planMode: false }) };
}
