/**
 * Provider session persistence.
 *
 * What gets persisted is a security and correctness decision, not a
 * convenience one, so this module is deliberately a whitelist: it builds the
 * stored object field by field and validates it field by field on the way back
 * in. Anything unrecognised is dropped rather than round-tripped.
 *
 * Never persisted, by design:
 *  - credentials of any kind, the session environment, MCP auth headers
 *  - live resolver/Promise objects
 *  - RPC ids. An id from a dead process can never be answered, and a resumed
 *    plan card wired to one looks approvable while doing nothing. Resume
 *    records only THAT a plan was awaiting approval; the card is not shown
 *    until a fresh reverse RPC arrives to bind it to.
 */
import type { ProviderPersistence } from "@getpaseo/plugin/server/provider";
import {
  PERSISTENCE_VERSION,
  PERMISSION_META,
  type GrokPersistedSession,
  type PermissionMode,
} from "../shared/contracts";

export class PersistenceVersionError extends Error {
  constructor(readonly found: unknown) {
    super(`Unsupported grok-plugin persistence version: ${String(found)}`);
    this.name = "PersistenceVersionError";
  }
}

const isPermissionMode = (value: unknown): value is PermissionMode =>
  typeof value === "string" && Object.prototype.hasOwnProperty.call(PERMISSION_META, value);

const optionalString = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined;

/** Build the stored payload. Only the listed fields can ever be written. */
export function toPersistence(session: GrokPersistedSession): ProviderPersistence {
  const data: Record<string, unknown> = {
    version: PERSISTENCE_VERSION,
    grokSessionId: session.grokSessionId,
    cwd: session.cwd,
    permissionMode: session.permissionMode,
    planMode: session.planMode,
  };

  if (session.model) data.model = session.model;
  // Only an effort Grok actually confirmed is stored. Persisting an
  // optimistic UI value would resurrect a setting the agent never applied.
  if (session.confirmedEffort) data.confirmedEffort = session.confirmedEffort;
  if (session.awaitingPlanApproval) data.awaitingPlanApproval = true;

  return { version: PERSISTENCE_VERSION, data: data as ProviderPersistence["data"] };
}

/**
 * Read a stored payload back.
 *
 * Returns `undefined` for anything unusable rather than throwing, so a corrupt
 * or foreign blob degrades to "start a fresh session" instead of wedging the
 * provider. A version we don't understand is the one case worth reporting, so
 * the caller can tell the user why history was dropped.
 */
export function fromPersistence(
  persistence: ProviderPersistence | undefined,
): GrokPersistedSession | undefined {
  if (!persistence) return undefined;
  if (persistence.version !== PERSISTENCE_VERSION) {
    throw new PersistenceVersionError(persistence.version);
  }

  const data = persistence.data;
  if (typeof data !== "object" || data === null || Array.isArray(data)) return undefined;
  const raw = data as Record<string, unknown>;

  const grokSessionId = optionalString(raw.grokSessionId);
  const cwd = optionalString(raw.cwd);
  // Without both of these there is nothing to resume onto.
  if (!grokSessionId || !cwd) return undefined;

  const restored: GrokPersistedSession = {
    version: PERSISTENCE_VERSION,
    grokSessionId,
    cwd,
    permissionMode: isPermissionMode(raw.permissionMode) ? raw.permissionMode : "ask",
    planMode: raw.planMode === true,
  };

  const model = optionalString(raw.model);
  if (model) restored.model = model;
  const confirmedEffort = optionalString(raw.confirmedEffort);
  if (confirmedEffort) restored.confirmedEffort = confirmedEffort;
  if (raw.awaitingPlanApproval === true) restored.awaitingPlanApproval = true;

  return restored;
}

/**
 * Fields that must never appear in a persisted payload. Asserted in tests so a
 * future edit that starts storing a token or an rpc id fails loudly.
 */
export const FORBIDDEN_PERSISTENCE_KEYS = [
  "env",
  "environment",
  "token",
  "accessToken",
  "apiKey",
  "authorization",
  "headers",
  "mcpServers",
  "rpcId",
  "toolCallId",
  "pendingRequests",
  "resolver",
] as const;
