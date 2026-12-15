/**
 * One Paseo provider connection, owning a set of independent Grok sessions.
 *
 * Isolation is the point: every session gets its own `--no-leader` Grok
 * process and its own permission state, so changing one tab's permission mode
 * cannot reach another tab. Nothing process-global is mutable here.
 */
import type {
  ProviderCatalog,
  ProviderConnection,
  ProviderEvent,
  ProviderInput,
  ProviderModel,
  ProviderPersistence,
} from "@getpaseo/plugin/server/provider";
import { listNativeSessions, toSessionSummary } from "./session-catalog";
import { GrokSession } from "./session";
import { AcpConnector } from "./acp-connector";
import { GrokProcess } from "./grok-process";
import { toProviderModels, type GrokModelState } from "./dialect/effort";
import { toProviderModes } from "./dialect/permissions";
import { fromPersistence, PersistenceVersionError } from "./persistence";
import { PLAN_SETTING, PERMISSION_SETTING, readPlanSetting, type PermissionMode } from "../shared/contracts";
import { debugLog, errorLog } from "./log";
import { commandPromptText } from "./dialect/commands";

export const GROK_PLUGIN_ID = "grok-plugin";

export const SUPPORTED_CAPABILITIES: readonly string[] = [
  "prompt.message",
  // Forwarded only when this process's initialize sets promptCapabilities.image.
  // A build that does not advertise images fails the turn instead of dropping it.
  "prompt.image",
  // Grok's slash commands (/compact, /context, ...) reach the composer via
  // session.commands; a command prompt is sent to Grok as "/name args" text.
  "prompt.command",
  // Grok 1.0.44 accepts text through the interject extension. Steering stays text-only.
  "prompt.steer",
  "permission",
  // Exact MCP grants select only Grok's offered allow_once option.
  "permission.tool_policy",
  "session.configure",
  "session.persistence",
  "session.list",
  "timeline.plugin",
];

/**
 * Read the model catalog from a throwaway Grok process.
 *
 * Grok reports its models and per-model reasoning efforts in the reply to
 * `initialize`, so there is no cheaper source; the process is killed as soon
 * as the reply lands. This read does not call `authenticate`.
 */
export async function readCatalog(binaryOverride?: string): Promise<ProviderCatalog> {
  const proc = new GrokProcess({ cwd: process.cwd(), env: { ...process.env } as Record<string, string>, binaryOverride });
  const connector = new AcpConnector(proc.child);
  try {
    const init = await connector.request<{ _meta?: { modelState?: GrokModelState } }>("initialize", {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: false },
    });
    const modelState = init?._meta?.modelState ?? {};
    const models = toProviderModels(modelState);
    return {
      models,
      modes: toProviderModes(),
      defaultModel: modelState.currentModelId ?? models.find((m) => m.isDefault)?.id,
    };
  } finally {
    connector.close();
    proc.kill();
  }
}

const asPermissionMode = (value: unknown): PermissionMode | undefined =>
  value === "ask" || value === "auto" || value === "always-approve" ? value : undefined;

/**
 * The permission mode the user actually picked.
 *
 * Because the catalog declares Ask/Auto/Always-approve as provider MODES, the
 * selection arrives as `config.mode`; `settings` is only a fallback for hosts
 * or profiles that carry it there. Anything unrecognised falls back to "ask" —
 * never to a more permissive mode.
 */
const readPermissionMode = (config: {
  mode?: string;
  settings?: Readonly<Record<string, unknown>>;
}): PermissionMode =>
  asPermissionMode(config.mode) ?? asPermissionMode(config.settings?.[PERMISSION_SETTING]) ?? "ask";

export interface GrokConnectionOptions {
  version: number;
  capabilities: readonly string[];
  binaryOverride?: string;
  /** Injectable catalog reader for deterministic tests; defaults to `readCatalog`. */
  catalogReader?: (binaryOverride?: string) => Promise<ProviderCatalog>;
}

export class GrokConnection implements ProviderConnection {
  readonly version: number;
  readonly capabilities: readonly string[];

  readonly #sessions = new Map<string, GrokSession>();
  readonly #listeners = new Set<(event: ProviderEvent) => void>();
  readonly #binaryOverride: string | undefined;
  readonly #readCatalog: (binaryOverride?: string) => Promise<ProviderCatalog>;
  #models: readonly ProviderModel[] = [];
  #lastCatalog: ProviderCatalog | undefined;

  constructor(options: GrokConnectionOptions) {
    this.version = options.version;
    this.capabilities = options.capabilities;
    this.#binaryOverride = options.binaryOverride;
    this.#readCatalog = options.catalogReader ?? readCatalog;
  }

  onEvent(listener: (event: ProviderEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #emit(event: ProviderEvent): void {
    for (const listener of this.#listeners) listener(event);
  }

  #fail(requestId: string, err: unknown): void {
    this.#emit({
      type: "request.failed",
      requestId,
      error: { message: err instanceof Error ? err.message : String(err) },
    });
  }

  async send(input: ProviderInput): Promise<void> {
    switch (input.type) {
      case "catalog":
        return this.#handleCatalog(input.requestId);
      case "sessions":
        try {
          const sessions = await listNativeSessions({ cwd: input.cwd, query: input.query, limit: input.limit, binaryOverride: this.#binaryOverride });
          this.#emit({ type: "sessions", requestId: input.requestId, sessions: sessions.map(toSessionSummary) });
          this.#emit({ type: "request.completed", requestId: input.requestId });
        } catch (err) { this.#fail(input.requestId, err); }
        return;
      case "session.open":
        return this.#handleOpen(input);
      case "session.prompt":
        return this.#handlePrompt(input);
      case "session.permission":
        return this.#handlePermission(input);
      case "session.configure":
        return this.#handleConfigure(input);
      case "session.interrupt": {
        // Paseo's Stop button. Fire-and-forget on the wire; the running prompt
        // settles on its own with a canceled turn.
        this.#sessions.get(input.sessionId)?.interrupt();
        this.#emit({ type: "request.completed", requestId: input.requestId });
        return;
      }
      case "session.close":
        return this.#handleClose(input.requestId, input.sessionId);
      default:
        // Unsupported inputs are declined explicitly. Silently ignoring one
        // leaves Paseo waiting on a request that will never complete.
        if ("requestId" in input && typeof input.requestId === "string") {
          this.#fail(input.requestId, new Error(`Unsupported input: ${input.type}`));
        }
    }
  }

  async #handleCatalog(requestId: string): Promise<void> {
    try {
      let catalog = await this.#readCatalog(this.#binaryOverride);
      // A throwaway `grok` process can return an empty modelState on a transient
      // auth-file refresh or quota/backend hiccup; retry once before falling back.
      if (catalog.models.length === 0) {
        catalog = await this.#readCatalog(this.#binaryOverride);
      }
      if (catalog.models.length > 0) {
        this.#models = catalog.models;
        this.#lastCatalog = catalog;
        this.#emit({ type: "catalog", requestId, catalog });
        this.#emit({ type: "request.completed", requestId });
        return;
      }
      if (this.#lastCatalog) {
        this.#emit({ type: "catalog", requestId, catalog: this.#lastCatalog });
        this.#emit({ type: "request.completed", requestId });
        return;
      }
      this.#fail(requestId, new Error("Grok returned an empty model catalog"));
    } catch (err) {
      if (this.#lastCatalog) {
        this.#emit({ type: "catalog", requestId, catalog: this.#lastCatalog });
        this.#emit({ type: "request.completed", requestId });
        return;
      }
      this.#fail(requestId, err);
    }
  }

  /**
   * Publish the session's current config. Paseo derives `currentModeId`,
   * `availableModes`, the effort picker and the settings toggles from this
   * event (plugin-provider.js: case "session.config"); without it the UI
   * shows no mode and no plan toggle even though the session is running.
   * Values come from what Grok confirmed, not from what we asked for.
   */
  #emitConfig(session: GrokSession): void {
    const models = session.models.length > 0 ? session.models : this.#models;
    const model = models.find((m) => m.id === session.model);
    this.#emit({
      type: "session.config",
      sessionId: session.sessionId,
      config: {
        model: session.model,
        mode: session.permissionMode,
        thinkingOption: session.confirmedEffort,
        models,
        modes: toProviderModes(),
        thinkingOptions: model?.thinkingOptions ?? [],
        settings: [
          {
            type: "toggle",
            id: PLAN_SETTING,
            label: "Plan mode",
            description: "Grok writes a plan for approval before editing files.",
            value: session.planMode,
          },
        ],
      },
    });
  }

  async #handleOpen(input: Extract<ProviderInput, { type: "session.open" }>): Promise<void> {
    try {
      let resume;
      try {
        resume = fromPersistence(input.persistence as ProviderPersistence | undefined);
      } catch (err) {
        // A persistence version we don't understand is worth telling the user
        // about; it means history was dropped, not that the session is broken.
        if (!(err instanceof PersistenceVersionError)) throw err;
        this.#emit({
          type: "session.notice",
          sessionId: input.sessionId,
          notice: {
            id: "grok-plugin.persistence",
            severity: "warning",
            title: "Previous Grok session could not be restored",
            description: err.message,
          },
        });
      }

      const session = new GrokSession({
        sessionId: input.sessionId,
        cwd: input.config.cwd,
        env: input.config.env,
        model: input.config.model,
        effort: input.config.thinkingOption,
        permissionMode: readPermissionMode(input.config),
        mcpServers: input.config.mcpServers,
        preapproved: input.config.toolPolicy?.preapproved,
        systemPrompt: input.config.systemPrompt,
        planMode: readPlanSetting(input.config.settings) ?? resume?.planMode,
        binaryOverride: this.#binaryOverride,
        resume,
        openRequestId: input.requestId,
        emit: (event) => this.#emit(event),
        onConfigChanged: () => {
          const live = this.#sessions.get(input.sessionId);
          if (live) this.#emitConfig(live);
        },
      });

      const model = this.#models.find((m) => m.id === input.config.model);
      session.setContextWindowMaxTokens(model?.contextWindowMaxTokens);
      this.#sessions.set(input.sessionId, session);

      this.#emit({
        type: "session.opened",
        requestId: input.requestId,
        sessionId: input.sessionId,
        capabilities: this.capabilities,
        restoration: "core",
        cwd: input.config.cwd,
      });

      debugLog(`[grok-plugin] session.open start id=${input.sessionId} cwd=${input.config.cwd}`);
      await session.start();
      debugLog(`[grok-plugin] session.open ready id=${input.sessionId}`);
      this.#emitConfig(session);
      this.#emit({ type: "request.completed", requestId: input.requestId });
    } catch (err) {
      errorLog(`[grok-plugin] session.open FAILED id=${input.sessionId}: ${String(err)}`);
      const failed = this.#sessions.get(input.sessionId);
      this.#sessions.delete(input.sessionId);
      await failed?.close();
      this.#fail(input.requestId, err);
    }
  }

  async #handlePrompt(input: Extract<ProviderInput, { type: "session.prompt" }>): Promise<void> {
    const session = this.#sessions.get(input.sessionId);
    if (!session) return;

    if (input.prompt.delivery === "steer") {
      try {
        if (input.prompt.input.type !== "message") throw new Error("Only messages can steer an active turn");
        const turnId = await session.steer(input.prompt.input.content);
        this.#emit({ type: "session.prompt_result", sessionId: input.sessionId,
          clientMessageId: input.prompt.clientMessageId, result: { type: "steer", turnId } });
      } catch (err) {
        this.#emit({ type: "session.prompt_result", sessionId: input.sessionId,
          clientMessageId: input.prompt.clientMessageId,
          result: { type: "failed", error: { message: err instanceof Error ? err.message : String(err) } } });
      }
      return;
    }

    const turnInput =
      input.prompt.input.type === "message"
        ? input.prompt.input.content
        : commandPromptText(input.prompt.input.name, input.prompt.input.arguments);

    // Report the turn as STARTED right away (result type "turn"), not after it
    // finishes. Paseo marks the run started from this and begins dispatching
    // events; the turn's real end arrives later as a session.turn event. Doing
    // this late would stage every mid-turn card until the run timed out.
    try {
      const turnId = session.startTurn(turnInput);
      this.#emit({
        type: "session.prompt_result",
        sessionId: input.sessionId,
        clientMessageId: input.prompt.clientMessageId,
        result: { type: "turn", turnId },
      });
    } catch (err) {
      this.#emit({
        type: "session.prompt_result",
        sessionId: input.sessionId,
        clientMessageId: input.prompt.clientMessageId,
        result: {
          type: "failed",
          error: { message: err instanceof Error ? err.message : String(err) },
        },
      });
    }
  }

  async #handlePermission(input: Extract<ProviderInput, { type: "session.permission" }>): Promise<void> {
    const session = this.#sessions.get(input.sessionId);
    if (!session) return;

    const delivered = await session.respondToPermission(input.permissionId, input.response);
    if (delivered) return;

    // The decision was real but the request it belonged to is gone. Say so
    // rather than letting the UI imply the choice took effect.
    this.#emit({
      type: "session.notice",
      sessionId: input.sessionId,
      notice: {
        id: `grok-plugin.stale-permission.${input.permissionId}`,
        severity: "warning",
        title: "That request expired before your answer reached Grok",
        description: "Grok stopped waiting on it. Nothing was sent, and no approval was applied.",
      },
    });
  }

  async #handleConfigure(input: Extract<ProviderInput, { type: "session.configure" }>): Promise<void> {
    const session = this.#sessions.get(input.sessionId);
    if (!session) {
      this.#fail(input.requestId, new Error(`Unknown session: ${input.sessionId}`));
      return;
    }
    try {
      if (typeof input.changes.model === "string") {
        await session.setModel(input.changes.model);
      }
      if (typeof input.changes.thinkingOption === "string") {
        await session.setEffort(input.changes.thinkingOption);
      }
      const planMode = readPlanSetting(input.changes.settings);
      if (planMode !== undefined && planMode !== session.planMode) {
        await session.setPlanMode(planMode);
      }

      if (typeof input.changes.mode === "string") {
        const mode = asPermissionMode(input.changes.mode);
        if (!mode) throw new Error(`Unsupported Grok permission mode: ${input.changes.mode}`);
        await session.setPermissionMode(mode);
      }
      this.#emitConfig(session);
      this.#emit({ type: "request.completed", requestId: input.requestId });
    } catch (err) {
      this.#fail(input.requestId, err);
    }
  }

  async #handleClose(requestId: string, sessionId: string): Promise<void> {
    const session = this.#sessions.get(sessionId);
    this.#sessions.delete(sessionId);
    await session?.close();
    this.#emit({ type: "request.completed", requestId });
  }

  /** Stop every child this connection owns. Never a name- or group-wide kill. */
  async close(): Promise<void> {
    const sessions = [...this.#sessions.values()];
    this.#sessions.clear();
    await Promise.all(sessions.map((session) => session.close()));
    this.#listeners.clear();
  }
}
