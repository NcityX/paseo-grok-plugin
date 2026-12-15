/**
 * One Paseo session <-> one private Grok process.
 *
 * The invariant this file exists to protect: a human decision made in Paseo
 * reaches the correct LIVE Grok RPC exactly once. Everything else here is in
 * service of that.
 *
 *  - Each pending card is bound to the reverse-RPC id it came from. A decision
 *    is only ever delivered to that id.
 *  - The connector refuses a second or late answer, so a double click cannot
 *    send two replies.
 *  - If the RPC is gone (process died, deadline passed, session reloaded), the
 *    decision is reported as un-deliverable rather than quietly dropped or
 *    re-targeted at a newer request.
 */
import { randomUUID } from "node:crypto";
import type { ProviderCommand, ProviderContent, ProviderEvent, ProviderMcpServerConfig, ProviderModel, ProviderPermissionResponse } from "@getpaseo/plugin/server/provider";
import {
  AcpConnector,
  ReverseRequestLateAnswerError,
  type ReverseRequestEvent,
} from "./acp-connector";
import { liveSessions } from "./live-sessions";
import { resolveGrokHome } from "./grok-home";
import { chooseAuthMethod } from "./acp-auth";
import { GrokProcess } from "./grok-process";
import { FsBridge, FsBridgeError, defaultReadOnlyRoots, grokSessionsRoot } from "./fs-bridge";
import { toTimelineItem } from "./dialect/compaction";
import { StreamAccumulator, toTimelineItem as toStreamItem } from "./dialect/stream";
import { toProviderUsage } from "./dialect/usage";
import { toAcpPromptBlocks, type AcpPromptBlock } from "./dialect/prompt";
import * as plan from "./dialect/plan";
import * as questions from "./dialect/questions";
import * as toolPermission from "./dialect/tool-permission";
import { toAcpMcpServers } from "./dialect/mcp";
import { PaseoMcpCompat } from "./mcp-compat";
import { toSessionMeta } from "./dialect/permissions";
import { resolveEffortForModel, setEffortParams, setModelParams, toProviderModels, type GrokModelState } from "./dialect/effort";
import {
  FS_METHODS,
  GROK_EXT,
  PERSISTENCE_VERSION,
  PLAN_MODE_ID,
  AGENT_MODE_ID,
  isPlanMode,
  readConfirmedEffort,
  readConfirmedModel,
  type ExitPlanModeParams,
  type GrokConfigOption,
  type GrokPersistedSession,
  type GrokUsageUpdate,
  type PermissionMode,
  type QuestionCardBinding,
  ACP_METHODS,
} from "../shared/contracts";
import { diagnosticTail, redactDiagnostic } from "./auth";
import { debugLog, errorLog } from "./log";
import { toProviderCommands, isCompactCommand, isModelTurn } from "./dialect/commands";
import { COMPACT_HINT_TOKENS, compactHintNotice } from "./dialect/compaction";

type Pending =
  | { kind: "plan"; rpcId: number | string }
  | { kind: "question"; rpcId: number | string; binding: QuestionCardBinding }
  | { kind: "tool"; rpcId: number | string; options: readonly toolPermission.GrokPermissionOption[] };

export interface GrokSessionOptions {
  sessionId: string;
  cwd: string;
  env: Readonly<Record<string, string>>;
  model?: string;
  effort?: string;
  permissionMode: PermissionMode;
  preapproved?: readonly { kind: "mcp"; server: string; tool: string }[];
  /** Paseo's MCP server map (key = server name); forwarded to Grok on session/new. */
  mcpServers?: Readonly<Record<string, ProviderMcpServerConfig>>;
  /** Paseo's system prompt (incl. daemon appendSystemPrompt); sent as `_meta.rules`. */
  systemPrompt?: string;
  planMode?: boolean;
  binaryOverride?: string;
  resume?: GrokPersistedSession;
  /**
   * The host's `session.open` requestId. Paseo resolves the open only when a
   * `session.ready` event carries this exact id (plugin-provider.js:
   * finishSessionReadyRequest / accept). A `session.ready` without it is
   * ignored, `request.completed` alone does not finish the open, and
   * createAgent hangs forever with no error.
   */
  openRequestId: string;
  emit: (event: ProviderEvent) => void;
  /**
   * Fired whenever Grok-confirmed state (plan mode, effort) changes, including
   * changes Grok reports on its own via `current_mode_update`. The connection
   * republishes `session.config` from it so the UI tracks the real state
   * rather than the last thing the user clicked (§11: never trust optimistic
   * UI state alone).
   */
  onConfigChanged?: () => void;
}

export class GrokSession {
  readonly sessionId: string;
  readonly #options: GrokSessionOptions;
  #models: readonly ProviderModel[] = [];
  #commands: ProviderCommand[] = [];
  /** True once the model has completed a turn here, or the session was resumed. */
  #hasHistory = false;
  readonly #process: GrokProcess;
  readonly #connector: AcpConnector;
  readonly #fs: FsBridge;
  readonly #pending = new Map<string, Pending>();
  readonly #responding = new Set<string>();
  #latestPlan: string | undefined;
  readonly #mcpCompat = new PaseoMcpCompat();

  #grokSessionId: string | undefined;
  #permissionSeq = 0;
  #planMode: boolean;
  #permissionMode: PermissionMode;
  #changingPermission = false;
  /** Last model Grok confirmed. Starts as the requested model, then tracks switches. */
  #model: string | undefined;
  #confirmedEffort: string | undefined;
  /** In-flight rewrite of an effort the current model does not advertise. */
  #effortCorrection: Promise<void> | null = null;
  /** From initialize `promptCapabilities.image`. False when this CLI does not advertise images. */
  #acceptsImages = false;
  #contextWindowMaxTokens: number | undefined;
  /** True while context stays at or above COMPACT_HINT_TOKENS after the hint fired. */
  #compactHintShown = false;
  #awaitingPlanApproval = false;
  #currentTurnId: string | undefined;
  #activeTurn: Promise<void> | null = null;
  #turnSeq = 0;
  readonly #turnEpoch = randomUUID();
  readonly #stream = new StreamAccumulator();

  constructor(options: GrokSessionOptions) {
    this.sessionId = options.sessionId;
    this.#options = options;
    this.#permissionMode = options.permissionMode;
    this.#planMode = options.planMode ?? options.resume?.planMode ?? false;
    this.#hasHistory = Boolean(options.resume?.grokSessionId);
    this.#model = options.resume?.model ?? options.model;
    this.#confirmedEffort = options.resume?.confirmedEffort ?? options.effort;

    this.#process = new GrokProcess({
      cwd: options.cwd,
      env: options.env,
      model: options.model,
      effort: options.effort,
      // Permission state is session-scoped; never set a process-wide launch flag.
      binaryOverride: options.binaryOverride,
    });

    const childEnv = this.#process.childEnv;
    const grokHome = resolveGrokHome(childEnv);
    this.#fs = new FsBridge({
      cwd: options.cwd,
      grokHome,
      readOnlyRoots: defaultReadOnlyRoots(childEnv.HOME, grokHome),
    });
    this.#connector = new AcpConnector(this.#process.child);
    this.#connector.onReverseRequest((event) => void this.#onReverseRequest(event));
    this.#connector.onNotification((event) => this.#onNotification(event));

    this.#process.child.once("exit", () => {
      this.#mcpCompat.close();
      if (this.#grokSessionId && liveSessions.get(this.#grokSessionId) === this) liveSessions.delete(this.#grokSessionId);
      options.emit({ type: "session.closed", sessionId: this.sessionId });
    });
  }

  get planMode(): boolean {
    return this.#planMode;
  }

  /** Models as reported by this Grok process's initialize; empty until start(). */
  get models(): readonly ProviderModel[] {
    return this.#models;
  }

  get model(): string | undefined {
    return this.#model;
  }

  get permissionMode(): PermissionMode {
    return this.#permissionMode;
  }

  get confirmedEffort(): string | undefined {
    return this.#confirmedEffort;
  }

  /* ---------------------------------------------------------------------- */
  /* Lifecycle                                                               */
  /* ---------------------------------------------------------------------- */

  /**
   * Fail loudly instead of hanging. A silent stall during the handshake looks
   * exactly like a hung tab from the outside, so every step is time-bound and
   * reports what Grok had written to stderr by then.
   */
  async #step<T>(label: string, work: Promise<T>, timeoutMs = 30_000): Promise<T> {
    const started = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        work,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            const tail = redactDiagnostic(diagnosticTail(this.#process.stderrTail), {
              ...process.env, ...this.#options.env,
            }).slice(-600);
            reject(new Error(`Grok did not answer ${label} within ${timeoutMs}ms${tail ? `; stderr: ${tail}` : ""}`));
          }, timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
      debugLog(`[grok-plugin] ${label} finished in ${Date.now() - started}ms`);
    }
  }

  async start(): Promise<void> {
    try {
      await this.#start();
    } catch (err) {
      await this.close();
      throw err;
    }
  }

  async #start(): Promise<void> {
    const init = await this.#step(
      "initialize",
      this.#connector.request<{
        agentCapabilities?: { promptCapabilities?: { image?: boolean } };
        authMethods?: unknown;
        _meta?: { modelState?: GrokModelState; availableCommands?: unknown };
      }>("initialize", {
        protocolVersion: 1,
        // Declaring these obliges us to actually serve them: Grok delivers the
        // plan body through the filesystem capability, and a client that
        // declares it but answers reads with `{}` makes every plan look empty.
        clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: false },
      }),
    );

    // initialize carries the model catalog for free; keep it so session.config
    // can list models/efforts even when this connection never ran catalog.
    if (init?._meta?.modelState) this.#models = toProviderModels(init._meta.modelState);
    this.#acceptsImages = init?.agentCapabilities?.promptCapabilities?.image === true;
    // Grok 1.0.34 lists its slash commands under initialize `_meta`
    // (fixtures/initialize.response.json); a later `available_commands_update`
    // notification replaces the list.
    this.#commands = toProviderCommands(init?._meta?.availableCommands);

    const meta: Record<string, unknown> = toSessionMeta(this.#options.permissionMode);
    // Grok appends `_meta.rules` to its system prompt (session/new only).
    const rules = this.#options.systemPrompt?.trim();
    if (rules) meta.rules = rules;
    const resumeId = this.#options.resume?.grokSessionId;
    const desiredModel = this.#model;
    const desiredEffort = this.#confirmedEffort;

    const methodId = chooseAuthMethod(init?.authMethods, this.#process.childEnv);
    if (methodId) {
      await this.#step(
        "authenticate",
        this.#connector.request("authenticate", { methodId, _meta: { headless: true } }),
      );
    }

    const result = await this.#step(
      resumeId ? "session/load" : "session/new",
      resumeId
        ? this.#openWithMcp("session/load", {
            sessionId: resumeId,
            cwd: this.#options.cwd,
            _meta: meta,
          })
        : this.#openWithMcp("session/new", { cwd: this.#options.cwd, _meta: meta }),
    );

    this.#grokSessionId = (result.sessionId as string) ?? resumeId;
    if (!this.#grokSessionId) throw new Error("Grok returned no session ID");
    await this.setPermissionMode(this.#permissionMode);
    liveSessions.set(this.#grokSessionId, this);
    const openedOptions = result.configOptions as GrokConfigOption[] | undefined;
    const confirmedModel = readConfirmedModel(openedOptions);
    if (confirmedModel) this.#model = confirmedModel;
    this.#confirmedEffort = readConfirmedEffort(openedOptions) ?? this.#confirmedEffort;
    if (resumeId && desiredModel && desiredModel !== this.#model) await this.setModel(desiredModel);
    if (resumeId && desiredEffort) await this.setEffort(desiredEffort);
    await this.#correctIllegalEffort();
    this.#syncContextWindow();

    if (this.#planMode) await this.setPlanMode(true);

    this.#options.emit({
      type: "session.ready",
      requestId: this.#options.openRequestId,
      sessionId: this.sessionId,
    });
    this.#emitCommands();
    if (this.#options.resume?.awaitingPlanApproval) {
      this.#options.emit({ type: "session.notice", sessionId: this.sessionId, notice: {
        id: "grok-plugin.restored-plan", severity: "info", title: "Plan review restored",
        description: "The previous approval expired with the old process. Ask Grok to continue planning to receive a fresh approval card; no previous approval was replayed.",
      } });
    }
    this.#emitPersistence();
  }

  get active(): boolean { return this.#currentTurnId !== undefined; }
  get savedPlan(): string | undefined { return this.#latestPlan ?? this.#fs.planText; }
  get awaitingPlanApproval(): boolean { return [...this.#pending.values()].some(p => p.kind === "plan"); }
  async inspectContext(): Promise<{ used: number; total: number; categories: { label: string; tokens: number }[] } | null> {
    const info = await this.#step("session info", this.#connector.request<{ result?: { context?: { used: number; total: number; usageCategories?: { label: string; tokens: number }[] } } }>("_x.ai/session/info", { sessionId: this.#grokSessionId }));
    const c = info.result?.context;
    if (!c || !Number.isFinite(c.used) || !Number.isFinite(c.total)) return null;
    return { used: c.used, total: c.total, categories: (c.usageCategories ?? []).filter(x => typeof x.label === "string" && Number.isFinite(x.tokens)).map(x => ({ label: x.label, tokens: x.tokens })) };
  }
  async reviewPlan(decision: "implement" | "request_changes" | "quit", notes: string): Promise<boolean> {
    const entry = [...this.#pending.entries()].find(([, pending]) => pending.kind === "plan");
    if (!entry) throw new Error("No live plan approval is waiting in this session");
    return this.respondToPermission(entry[0], decision === "implement"
      ? { behavior: "allow", selectedActionId: "grok.plan.implement", updatedInput: { feedback: notes } }
      : { behavior: "deny", selectedActionId: decision === "request_changes" ? "grok.plan.request_changes" : "grok.plan.abandon", message: notes });
  }

  /** Slash commands as last advertised by Grok (empty until start()). */
  get commands(): ProviderCommand[] {
    return this.#commands;
  }

  #emitCommands(): void {
    if (this.#commands.length === 0) return;
    this.#options.emit({ type: "session.commands", sessionId: this.sessionId, commands: this.#commands });
  }

  /**
   * Stop the in-flight turn. ACP `session/cancel` is a one-way notification;
   * Grok then finishes the pending `session/prompt` with stopReason
   * "cancelled", which `prompt()` turns into a canceled turn. Nothing to await.
   */
  interrupt(): void {
    if (!this.#grokSessionId || !this.#currentTurnId) return;
    this.#connector.notify("session/cancel", { sessionId: this.#grokSessionId });
  }

  /**
   * `session/new` and `session/load` both take `mcpServers`. A resumed Grok
   * process does not keep the servers from the process it replaced, so load
   * must send the same list as new. An invalid configuration fails explicitly.
   */
  async #openWithMcp(
    method: "session/new" | "session/load",
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const mcpServers = await this.#mcpCompat.prepare(toAcpMcpServers(this.#options.mcpServers ?? {}));
    if (mcpServers.length === 0) {
      return this.#connector.request<Record<string, unknown>>(method, { ...params, mcpServers: [] });
    }
    // Never silently discard requested tools after a generic invalid-params
    // error (which could concern sessionId, cwd or another field).
    return this.#connector.request<Record<string, unknown>>(method, { ...params, mcpServers });
  }

  async close(): Promise<void> {
    if (this.#grokSessionId && liveSessions.get(this.#grokSessionId) === this) liveSessions.delete(this.#grokSessionId);
    this.#mcpCompat.close();
    // Anything still waiting on a human will never be answered now; expire it
    // so a late decision cannot be delivered to a dead process.
    for (const [permissionId, pending] of this.#pending) {
      this.#connector.expireReverseRequest(pending.rpcId);
      this.#options.emit({ type: "session.permission_resolved", sessionId: this.sessionId, permissionId });
    }
    this.#pending.clear();
    this.#connector.close();
    this.#process.kill();
  }

  /* ---------------------------------------------------------------------- */
  /* Configuration                                                           */
  /* ---------------------------------------------------------------------- */

  /** Grok 1.0.44's session-scoped setter; read back yolo before publishing. */
  async setPermissionMode(mode: PermissionMode): Promise<void> {
    if (!this.#grokSessionId) throw new Error("Session is not started");
    if (this.active || this.#pending.size || this.#changingPermission) {
      throw new Error("Wait for the current Grok turn and approvals to finish before changing permissions");
    }
    const previous = this.#permissionMode;
    this.#changingPermission = true;
    const apply = async (value: PermissionMode) => {
      this.#connector.notify("_x.ai/yolo_mode_changed", {
        sessionId: this.#grokSessionId,
        yolo_mode: value === "always-approve",
        auto_mode: value === "auto",
      });
      const reply = await this.#step("permission confirmation", this.#connector.request<{
        result?: { sessions?: { sessionId: string; yolo?: boolean }[] };
      }>("_x.ai/sessions/list", {}));
      const actual = reply.result?.sessions?.find(s => s.sessionId === this.#grokSessionId);
      if (actual?.yolo !== (value === "always-approve")) {
        throw new Error("Grok did not confirm the requested permission mode");
      }
      // CLI exposes yolo, but not auto, in its readback. Auto uses the native
      // auto_mode setter; do not implement it by auto-accepting permission cards.
    };
    try {
      await apply(mode);
      this.#permissionMode = mode;
      this.#emitPersistence();
      // Neither `_x.ai/sessions/list` nor any notification reports Auto (CLI
      // 1.0.46), so leaving Auto for Ask cannot be confirmed. A missed switch
      // into Auto only adds approval cards; this direction could keep
      // approving tools while Paseo shows Ask, so say so.
      if (previous === "auto" && mode === "ask") {
        this.#options.emit({ type: "session.notice", sessionId: this.sessionId, notice: {
          id: "grok-plugin.auto-mode-unconfirmed", severity: "warning", title: "Grok cannot confirm Auto is off",
          description: "Ask was sent to Grok, but Grok reports only Always-approve back, not Auto. If tools keep running without approval cards, open a new Grok tab in Ask.",
        } });
      }
    } catch (error) {
      try { await apply(previous); } catch { await this.close(); }
      throw error;
    } finally {
      this.#changingPermission = false;
    }
  }

  /**
   * Set plan mode and report what Grok actually did.
   *
   * `session/set_mode` returns an empty success even for a modeId it does not
   * recognise, so the RPC result proves nothing — only the subsequent
   * `current_mode_update` notification does. The optimistic value is recorded
   * but overwritten the moment Grok tells us otherwise.
   */
  async setPlanMode(enabled: boolean): Promise<void> {
    if (!this.#grokSessionId) return;
    await this.#connector.request("session/set_mode", {
      sessionId: this.#grokSessionId,
      modeId: enabled ? PLAN_MODE_ID : AGENT_MODE_ID,
    });
    this.#planMode = enabled;
    this.#emitPersistence();
  }

  /**
   * Change reasoning effort and adopt whatever Grok confirms, not what we
   * asked for. The response is the complete updated option list. An effort
   * the current model does not advertise is rewritten to that model's default.
   */
  async setEffort(effortId: string): Promise<string | undefined> {
    if (!this.#grokSessionId) return undefined;
    await this.#writeEffort(effortId);
    await this.#correctIllegalEffort();
    this.#syncContextWindow();
    this.#emitPersistence();
    return this.#confirmedEffort;
  }

  /**
   * Change the model and adopt whatever Grok confirms. A `-32602` propagates
   * so the caller can leave the previous model in place. CLI 1.0.40 keeps an
   * illegal effort across the switch (xhigh stays selected on grok-4.5); that
   * is rewritten here to the new model's default.
   */
  async setModel(modelId: string): Promise<string | undefined> {
    if (!this.#grokSessionId) return undefined;
    const result = await this.#connector.request<{ configOptions?: GrokConfigOption[] }>(
      "session/set_config_option",
      setModelParams(this.#grokSessionId, modelId),
    );
    const confirmedModel = readConfirmedModel(result?.configOptions);
    if (confirmedModel) this.#model = confirmedModel;
    const confirmedEffort = readConfirmedEffort(result?.configOptions);
    if (confirmedEffort) this.#confirmedEffort = confirmedEffort;
    await this.#correctIllegalEffort();
    this.#syncContextWindow();
    this.#emitPersistence();
    return this.#model;
  }

  /** Send an effort and store the value Grok echoes. Does not clamp. */
  async #writeEffort(effortId: string): Promise<void> {
    if (!this.#grokSessionId) return;
    const result = await this.#connector.request<{ configOptions?: GrokConfigOption[] }>(
      "session/set_config_option",
      setEffortParams(this.#grokSessionId, effortId),
    );
    this.#confirmedEffort = readConfirmedEffort(result?.configOptions) ?? this.#confirmedEffort;
  }

  /**
   * If the confirmed effort is not in the current model's catalog, ask Grok
   * for that model's default. Concurrent callers share one in-flight rewrite
   * so a `model_changed` arriving during `setModel` cannot stack requests.
   */
  async #correctIllegalEffort(): Promise<void> {
    if (this.#effortCorrection) return this.#effortCorrection;
    const legal = this.#legalEffort(this.#model, this.#confirmedEffort);
    if (!legal || legal === this.#confirmedEffort) return;
    const job = (async () => {
      try {
        await this.#writeEffort(legal);
      } catch (err) {
        errorLog(`[grok-plugin] effort clamp failed: ${String(err)}`);
      }
    })();
    this.#effortCorrection = job;
    try {
      await job;
    } finally {
      if (this.#effortCorrection === job) this.#effortCorrection = null;
    }
  }

  /** Effort to keep for this model. Unknown catalogs are trusted as Grok sent them. */
  #legalEffort(modelId: string | undefined, effort: string | undefined): string | undefined {
    if (!modelId || !effort) return effort;
    const model = this.#models.find((candidate) => candidate.id === modelId);
    if (!model?.thinkingOptions?.length) return effort;
    return resolveEffortForModel(model, effort);
  }

  #syncContextWindow(): void {
    const model = this.#models.find((candidate) => candidate.id === this.#model);
    if (typeof model?.contextWindowMaxTokens === "number") {
      this.#contextWindowMaxTokens = model.contextWindowMaxTokens;
    }
  }

  setContextWindowMaxTokens(max: number | undefined): void {
    this.#contextWindowMaxTokens = max;
  }

  /* ---------------------------------------------------------------------- */
  /* Prompting                                                               */
  /* ---------------------------------------------------------------------- */

  /**
   * Begin a turn and return its id immediately.
   *
   * The ACP `session/prompt` request runs in the background: Paseo marks the
   * run "started" from the `session.prompt_result` this id feeds, and the
   * turn's real end arrives later as a `session.turn` completed/failed/canceled
   * event. This is essential — Grok delivers a plan/question/permission card as
   * a REVERSE request that arrives WHILE `session/prompt` is still open. If we
   * only reported the turn after that request resolved, the run would never
   * start, every event (card included) would be staged by the host, and the
   * card could never appear — the exact deadlock observed live.
   */
  startTurn(input: string | readonly ProviderContent[]): string {
    if (!this.#grokSessionId) throw new Error("Session is not started");
    if (this.#changingPermission) throw new Error("Grok permission change is still pending");
    if (this.#currentTurnId) throw new Error("Grok already has an active turn; use steering or wait for it to finish");

    // Validate before the turn is announced. An image or file the CLI will not
    // accept must fail the prompt, not go out as text with the attachment gone.
    const blocks: AcpPromptBlock[] =
      typeof input === "string"
        ? [{ type: "text", text: input }]
        : toAcpPromptBlocks(input, { image: this.#acceptsImages });

    const commandText = blocks.filter(b => b.type === "text").map(b => (b as { text: string }).text).join("").trim();
    if (/^\/(?:always-approve|yolo|auto)(?:\s|$)/i.test(commandText)) {
      throw new Error("Use Paseo's permission mode selector so Grok's applied state stays synchronized");
    }

    // A fresh turn id per prompt keeps each answer on its own timeline row;
    // the accumulator is what turns a run of chunks back into one message.
    this.#turnSeq += 1;
    const turnId = `${this.sessionId}:turn:${this.#turnEpoch}:${this.#turnSeq}`;
    this.#currentTurnId = turnId;
    this.#stream.reset();
    debugLog(`[grok-plugin] turn START turnId=${turnId}`);
    this.#options.emit({ type: "session.turn", sessionId: this.sessionId, turnId, state: "started" });

    this.#activeTurn = this.#runTurn(turnId, blocks).catch(() => undefined).finally(() => {
      if (this.#currentTurnId === turnId) { this.#currentTurnId = undefined; this.#activeTurn = null; }
    });
    return turnId;
  }

  /** Grok accepts the text into its mid-turn queue; never submit it twice. */
  async steer(content: readonly ProviderContent[]): Promise<string> {
    const turnId = this.#currentTurnId;
    if (!turnId || !this.#activeTurn || !this.#grokSessionId) throw new Error("No active Grok turn");
    const blocks = toAcpPromptBlocks(content, { image: false });
    if (blocks.some((b) => b.type !== "text")) throw new Error("Grok steering supports text only");
    const text = blocks.map((b) => (b as { text: string }).text).join("\n");
    if (!text.trim()) throw new Error("Empty steering message");
    const response = await this.#connector.request<{ result?: { status?: string } }>(
      "_x.ai/interject", { sessionId: this.#grokSessionId, text },
    );
    if (response?.result?.status !== "queued") throw new Error("Grok did not accept the steering message");
    return turnId;
  }

  /** Await the in-flight turn (tests and close()); resolves after it settles. */
  async prompt(text: string): Promise<void> {
    this.startTurn(text);
    await this.#activeTurn;
  }

  async #runTurn(turnId: string, blocks: readonly AcpPromptBlock[]): Promise<void> {
    const text = blocks
      .filter((block): block is { type: "text"; text: string } => block.type === "text")
      .map((block) => block.text)
      .join("");
    if (isCompactCommand(text) && blocks.every((block) => block.type === "text") && !this.#hasHistory) {
      // See isCompactCommand: Grok hangs on this; answer for it instead.
      this.#options.emit({
        type: "session.notice",
        sessionId: this.sessionId,
        notice: {
          id: "grok-plugin.compact-empty",
          severity: "info",
          title: "Nothing to compact yet",
          description: "Grok does not answer /compact before the model has replied in this session. Send a message first.",
        },
      });
      this.#options.emit({ type: "session.turn", sessionId: this.sessionId, turnId, state: "completed" });
      return;
    }

    let result: { stopReason?: string; _meta?: { totalTokens?: number; usage?: GrokUsageUpdate } };
    try {
      result = await this.#connector.request<{ stopReason?: string; _meta?: { totalTokens?: number; usage?: GrokUsageUpdate } }>(
        "session/prompt",
        { sessionId: this.#grokSessionId, prompt: blocks },
      );
    } catch (err) {
      this.#options.emit({
        type: "session.turn",
        sessionId: this.sessionId,
        turnId,
        state: "failed",
        error: { message: err instanceof Error ? err.message : String(err) },
      });
      return;
    }

    // ACP reports a user stop as a normal result with stopReason "cancelled";
    // surface it as a canceled turn rather than a completed one.
    debugLog(`[grok-plugin] turn RETURNED turnId=${turnId} stopReason=${String(result?.stopReason)}`);
    const canceled = result?.stopReason === "cancelled";
    if (!canceled && isModelTurn(result?._meta)) this.#hasHistory = true;
    this.#options.emit({
      type: "session.turn",
      sessionId: this.sessionId,
      turnId,
      state: canceled ? "canceled" : "completed",
    });

    // Verified live: usage rides on the prompt RESULT, not on a streamed
    // `usage_update`.
    const meta = result?._meta;
    const usage = toProviderUsage(
      meta?.usage,
      this.#contextWindowMaxTokens,
      typeof meta?.totalTokens === "number" ? meta.totalTokens : undefined,
    );
    if (usage) {
      this.#options.emit({ type: "session.usage", sessionId: this.sessionId, usage });
    }
    this.#maybeHintCompact(usage?.contextWindowUsedTokens, canceled);
  }

  /** One hint per crossing of COMPACT_HINT_TOKENS; re-armed once context drops below it. */
  #maybeHintCompact(used: number | undefined, canceled: boolean): void {
    if (typeof used !== "number") return;
    if (used < COMPACT_HINT_TOKENS) { this.#compactHintShown = false; return; }
    if (this.#compactHintShown || canceled) return;
    this.#compactHintShown = true;
    this.#options.emit({ type: "session.notice", sessionId: this.sessionId, notice: compactHintNotice(used) });
  }

  /* ---------------------------------------------------------------------- */
  /* Reverse requests                                                        */
  /* ---------------------------------------------------------------------- */

  async #onReverseRequest(event: ReverseRequestEvent): Promise<void> {
    debugLog(`[grok-plugin] reverse request method=${event.rawMethod} id=${String(event.id)}`);
    try {
      switch (event.method) {
        case FS_METHODS.readTextFile:
          return this.#serveFs(event, () =>
            this.#fs.readTextFile(event.params as Parameters<FsBridge["readTextFile"]>[0]),
          );
        case FS_METHODS.writeTextFile:
          return this.#serveFs(event, () =>
            this.#fs.writeTextFile(event.params as Parameters<FsBridge["writeTextFile"]>[0]),
          );
        case GROK_EXT.exitPlanMode:
          return this.#openPlanCard(event);
        case GROK_EXT.askUserQuestion:
          return this.#openQuestionCard(event);
        case ACP_METHODS.requestPermission:
          return this.#openToolCard(event);
        default:
          // Never auto-ACK an unknown reverse method: an empty object is a
          // valid-looking answer that silently discards whatever was asked.
          this.#connector.respondError(event.id, -32601, `Unhandled method: ${event.rawMethod}`);
      }
    } catch (err) {
      // A throw here (e.g. emitting the card fails) would otherwise leave Grok
      // waiting forever and retrying the same reverse request. Turn it into an
      // explicit error so the turn fails loudly instead of hanging silently.
      errorLog(`[grok-plugin] reverse request FAILED method=${event.rawMethod} id=${String(event.id)}: ${String(err)}`);
      try {
        this.#connector.respondError(event.id, -32603, err instanceof Error ? err.message : String(err));
      } catch {
        // The request may already be answered/expired; nothing more to do.
      }
    }
  }

  async #serveFs(event: ReverseRequestEvent, run: () => Promise<unknown>): Promise<void> {
    try {
      this.#connector.respond(event.id, await run());
    } catch (err) {
      const code = err instanceof FsBridgeError ? err.code : -32000;
      // A real error, never a fake empty success — Grok reads `{}` as "the
      // file is genuinely empty" and drops the plan.
      this.#connector.respondError(event.id, code, err instanceof Error ? err.message : String(err));
    }
  }

  #nextPermissionId(): string {
    this.#permissionSeq += 1;
    return `${this.sessionId}:perm:${this.#permissionSeq}`;
  }

  #openPlanCard(event: ReverseRequestEvent): void {
    const params = event.params as ExitPlanModeParams;
    const permissionId = this.#nextPermissionId();
    this.#pending.set(permissionId, { kind: "plan", rpcId: event.id });
    this.#awaitingPlanApproval = true;
    this.#emitPersistence();

    const planRequest = plan.toPermissionRequest(params, permissionId, this.#fs.planText);
    this.#latestPlan = plan.resolvePlanText(params, this.#fs.planText).text;
    debugLog(`[grok-plugin] emit permission kind=plan id=${permissionId} rpcId=${String(event.id)}`);
    this.#options.emit({ type: "session.permission", sessionId: this.sessionId, request: planRequest });
    debugLog(`[grok-plugin] emitted permission kind=plan id=${permissionId}`);
  }

  #openToolCard(event: ReverseRequestEvent): void {
    const permissionId = this.#nextPermissionId();
    const params = event.params as toolPermission.GrokRequestPermissionParams;
    try {
      const grant = toolPermission.preapprovedOption(params, this.#options.preapproved ?? []);
      if (grant) {
        this.#connector.respond(event.id, { outcome: { outcome: "selected", optionId: grant } });
        return;
      }
      const { request } = toolPermission.toPermissionRequest(params, permissionId);
      this.#pending.set(permissionId, { kind: "tool", rpcId: event.id, options: params.options ?? [] });
      debugLog(`[grok-plugin] emit permission kind=tool id=${permissionId} rpcId=${String(event.id)}`);
      this.#options.emit({ type: "session.permission", sessionId: this.sessionId, request });
      debugLog(`[grok-plugin] emitted permission kind=tool id=${permissionId}`);
    } catch (err) {
      this.#connector.respondError(event.id, -32602, err instanceof Error ? err.message : String(err));
    }
  }

  #openQuestionCard(event: ReverseRequestEvent): void {
    const permissionId = this.#nextPermissionId();
    try {
      const { request, binding } = questions.toPermissionRequest(
        event.params as Parameters<typeof questions.toPermissionRequest>[0],
        permissionId,
      );
      this.#pending.set(permissionId, { kind: "question", rpcId: event.id, binding });
      debugLog(`[grok-plugin] emit permission kind=question id=${permissionId} rpcId=${String(event.id)}`);
      this.#options.emit({ type: "session.permission", sessionId: this.sessionId, request });
      debugLog(`[grok-plugin] emitted permission kind=question id=${permissionId}`);
    } catch (err) {
      // A malformed question payload (duplicate question text, say) is
      // reported back to Grok rather than answered with a guess.
      this.#connector.respondError(event.id, -32602, err instanceof Error ? err.message : String(err));
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Decisions coming back from Paseo                                        */
  /* ---------------------------------------------------------------------- */

  /**
   * Deliver a human decision to the RPC it belongs to.
   *
   * Returns false when the decision could not be delivered — an unknown id, or
   * an RPC that expired or was already answered. Callers surface that; they do
   * not retry against a different request.
   */
  async respondToPermission(
    permissionId: string,
    response: ProviderPermissionResponse,
  ): Promise<boolean> {
    const pending = this.#pending.get(permissionId);
    debugLog(`[grok-plugin] respondToPermission id=${permissionId} found=${Boolean(pending)} behavior=${(response as {behavior?:string}).behavior ?? "?"}`);
    if (!pending || this.#responding.has(permissionId)) return false;
    if (pending.kind === "question") questions.toGrokResponse(response, pending.binding);
    if (pending.kind === "plan") plan.toPlanResolution(response);
    if (pending.kind === "tool") toolPermission.toGrokResponse(response, pending.options);
    if (pending.kind === "plan") {
      const notes = plan.toPlanResolution(response).approvalFeedback;
      if (notes) {
        this.#responding.add(permissionId);
        try {
          const result = await this.#step("plan feedback", this.#connector.request<{ result?: { status?: string } }>("_x.ai/interject", {
            sessionId: this.#grokSessionId, text: `Apply these review notes to the approved plan before implementing:\n${notes}`,
          }));
          if (result.result?.status !== "queued") throw new Error("Grok did not accept the plan feedback; plan was not approved");
        } finally { this.#responding.delete(permissionId); }
        if (!this.#pending.has(permissionId)) return false;
      }
    }
    // Remove first: even if delivery throws below, this decision is spent and
    // must not be replayable onto another request.
    this.#pending.delete(permissionId);

    try {
      if (pending.kind === "plan") {
        await this.#resolvePlan(pending.rpcId, response);
      } else if (pending.kind === "tool") {
        this.#connector.respond(pending.rpcId, toolPermission.toGrokResponse(response, pending.options));
      } else {
        this.#connector.respond(pending.rpcId, questions.toGrokResponse(response, pending.binding));
      }
    } catch (err) {
      if (err instanceof ReverseRequestLateAnswerError) return false;
      throw err;
    } finally {
      this.#options.emit({ type: "session.permission_resolved", sessionId: this.sessionId, permissionId });
    }
    return true;
  }

  async #resolvePlan(rpcId: number | string, response: ProviderPermissionResponse): Promise<void> {
    const resolution = plan.toPlanResolution(response);

    // Answer Grok FIRST. Grok is blocked on this reply, so touching plan mode
    // before it lands would deadlock: we would be waiting on a set_mode that
    // Grok cannot service until it is unblocked.
    this.#connector.respond(rpcId, plan.toGrokResponse(resolution));
    this.#awaitingPlanApproval = false;

    if (resolution.stopTurn) {
      // Quit plan: Grok treats "cancelled" alone as "revise", so stop the
      // planning turn and leave plan mode explicitly. current_mode_update
      // then confirms the real state.
      this.interrupt();
      await this.setPlanMode(false);
    } else if (!resolution.keepPlanMode) {
      // Implement: Grok switches itself out of plan mode and reports it via
      // current_mode_update; mirror it locally without a competing set_mode.
      this.#planMode = false;
    }
    this.#emitPersistence();

    // Revision notes go where Grok's own UI sends them: the next prompt.
    // Start it, never await it — the turn it opens waits on the NEXT plan
    // card, and awaiting here held the permission response (and the host's
    // respond call) open for the whole revision (observed: ~300s, stale card).
    if (resolution.followUpPrompt) {
      const followUp = resolution.followUpPrompt;
      void (this.#activeTurn ?? Promise.resolve()).then(() => {
        try {
          this.startTurn(followUp);
        } catch (err) {
          errorLog(`[grok-plugin] follow-up prompt failed: ${String(err)}`);
        }
      });
    }
  }


  /* ---------------------------------------------------------------------- */
  /* Notifications                                                           */
  /* ---------------------------------------------------------------------- */

  #onNotification(event: { method: string; params: unknown }): void {
    // Grok 1.0.34 sends its vendor updates (auto_compact_*, model_changed,
    // turn_completed, ...) on `_x.ai/session_notification`, not `session/update`.
    // The connector strips the leading underscore. Both channels carry the same
    // `{ sessionId, update: { sessionUpdate, ... } }` envelope. (QA-12 capture.)
    if (!["session/update", "x.ai/session/update", "x.ai/session_notification"].includes(event.method)) return;
    const params = event.params as { update?: Record<string, unknown> } | undefined;
    const update = params?.update;
    if (!update) return;

    if (update.sessionUpdate === "usage_update") {
      const raw = (update.usage ?? update) as GrokUsageUpdate;
      const maximum = typeof update.size === "number" ? update.size : this.#contextWindowMaxTokens;
      const used = typeof update.used === "number" ? update.used : raw.totalTokens;
      const usage = toProviderUsage(raw, maximum, used);
      if (usage) this.#options.emit({ type: "session.usage", sessionId: this.sessionId, usage });
      return;
    }
    if (update.sessionUpdate === "plan" && Array.isArray(update.entries)) {
      const entries = update.entries as { content: string; status: string }[];
      this.#options.emit({ type: "timeline.item", sessionId: this.sessionId, item: {
        type: "todo", id: `grok.todo:${this.sessionId}`, items: entries.filter(e => typeof e.content === "string").map((e, i) => ({
          id: String(i), text: e.content, completed: e.status === "completed",
          status: e.status === "completed" ? "completed" : e.status === "in_progress" ? "in_progress" : "pending",
        })),
      } });
      return;
    }

    if (update.sessionUpdate === "current_mode_update") {
      // Off state is "default" after an approved exit and "agent" after
      // session/set_mode agent (CLI 1.0.40). Plan state is the plan id only.
      this.#planMode = isPlanMode(update.currentModeId as string | undefined);
      this.#emitPersistence();
      return;
    }

    if (update.sessionUpdate === "available_commands_update") {
      this.#commands = toProviderCommands(update.availableCommands);
      this.#emitCommands();
      return;
    }

    if (update.sessionUpdate === "config_option_update") {
      const options = update.configOptions as GrokConfigOption[] | undefined;
      const confirmedModel = readConfirmedModel(options);
      if (confirmedModel) this.#model = confirmedModel;
      const confirmed = readConfirmedEffort(options);
      if (confirmed) this.#confirmedEffort = confirmed;
      void this.#correctIllegalEffort().finally(() => {
        this.#syncContextWindow();
        this.#emitPersistence();
      });
      return;
    }

    if (update.sessionUpdate === "model_changed") {
      const modelId = update.model_id;
      const effort = update.reasoning_effort;
      if (typeof modelId === "string" && modelId.length > 0) this.#model = modelId;
      if (typeof effort === "string" && effort.length > 0) this.#confirmedEffort = effort;
      void this.#correctIllegalEffort().finally(() => {
        this.#syncContextWindow();
        this.#emitPersistence();
      });
      return;
    }

    const turnId = this.#currentTurnId ?? this.sessionId;

    // Assistant text, reasoning and tool calls. Without this the session opens
    // and Grok answers, but nothing ever reaches the timeline and the tab looks
    // silent.
    const streamed = toStreamItem(update, { turnId, accumulator: this.#stream });
    if (streamed) {
      this.#options.emit({ type: "timeline.item", sessionId: this.sessionId, item: streamed });
      return;
    }

    const item = toTimelineItem(update, { pluginId: "grok-plugin", turnId });
    if (item) {
      this.#options.emit({ type: "timeline.item", sessionId: this.sessionId, item });
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Persistence                                                             */
  /* ---------------------------------------------------------------------- */

  snapshot(): GrokPersistedSession | undefined {
    if (!this.#grokSessionId) return undefined;
    const snapshot: GrokPersistedSession = {
      version: PERSISTENCE_VERSION,
      grokSessionId: this.#grokSessionId,
      cwd: this.#options.cwd,
      permissionMode: this.#permissionMode,
      planMode: this.#planMode,
    };
    if (this.#model) snapshot.model = this.#model;
    if (this.#confirmedEffort) snapshot.confirmedEffort = this.#confirmedEffort;
    // Records only THAT a plan was awaiting approval. The dead RPC id is
    // deliberately not persisted: on resume the card is shown again only when
    // a fresh reverse request arrives to bind it to.
    if (this.#awaitingPlanApproval) snapshot.awaitingPlanApproval = true;
    return snapshot;
  }

  #emitPersistence(): void {
    this.#options.onConfigChanged?.();
    const snapshot = this.snapshot();
    if (!snapshot) return;
    this.#options.emit({
      type: "session.persistence",
      sessionId: this.sessionId,
      persistence: { version: PERSISTENCE_VERSION, data: snapshot as never },
    });
  }
}
