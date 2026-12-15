/**
 * Spawns and owns a single Grok child process for one session.
 *
 * Binary resolution never hard-codes a user's home directory: it prefers an
 * explicit override, then `grok` found by walking `PATH`, and only falls back
 * to `~/.local/bin/grok` (computed via `os.homedir()`) as a last resort.
 *
 * The child is always spawned with an argument array — never a shell string —
 * so paths containing spaces survive, and `process.env` is never mutated: the
 * child's env is a fresh object built from the caller-supplied session env.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveGrokHome } from "./grok-home";
import { buildGrokArgs } from "../shared/contracts";

export type GrokBinarySource = "override" | "path" | "fallback";

export interface ResolvedGrokBinary {
  path: string;
  source: GrokBinarySource;
}

export interface ResolveGrokBinaryOptions {
  /** Explicit path supplied by the caller. Always wins when present. */
  override?: string;
  /** Env to search `PATH` in. Defaults to `process.env` (read-only use). */
  env?: NodeJS.ProcessEnv;
}

function isExecutableFile(candidate: string): boolean {
  try {
    const stat = fs.statSync(candidate);
    if (!stat.isFile()) return false;
    fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findOnPath(binaryName: string, env: NodeJS.ProcessEnv): string | undefined {
  const pathValue = env.PATH ?? env.Path;
  if (!pathValue) return undefined;
  for (const dir of pathValue.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, binaryName);
    if (isExecutableFile(candidate)) return candidate;
  }
  return undefined;
}

/**
 * Resolve the Grok binary: override -> PATH -> `~/.local/bin/grok` fallback.
 *
 * This never throws and never verifies the fallback exists — a missing or
 * non-executable binary is a spawn-time / diagnostics-time concern, reported
 * with a useful message rather than blowing up resolution itself.
 */
export function resolveGrokBinary(options: ResolveGrokBinaryOptions = {}): ResolvedGrokBinary {
  const env = options.env ?? process.env;
  if (options.override) {
    return { path: options.override, source: "override" };
  }
  const fromPath = findOnPath("grok", env);
  if (fromPath) {
    return { path: fromPath, source: "path" };
  }
  const fallback = path.join(os.homedir(), ".local", "bin", "grok");
  return { path: fallback, source: "fallback" };
}

/** Injected into the child's env only; `process.env` itself is untouched. */
const CHILD_ENV_OVERRIDES = {
  GROK_ASK_USER_QUESTION_TIMEOUT_ENABLED: "0",
} as const;

/**
 * Build the child's environment.
 *
 * Paseo's `session.open` env carries only session-specific additions, not a
 * whole environment. Spawning from that alone leaves the child with no HOME —
 * so Grok cannot find `~/.grok/auth.json` and silently fails to authenticate —
 * and no PATH, so nothing resolves. The daemon's environment is the base, the
 * session overrides it, and our own overrides win last.
 *
 * `baseEnv` defaults to `process.env`, which is READ here and never written.
 */
export function buildChildEnv(
  sessionEnv: Readonly<Record<string, string>>,
  baseEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const merged: Record<string, string> = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (typeof value === "string") merged[key] = value;
  }
  const result = { ...merged, ...sessionEnv, ...CHILD_ENV_OVERRIDES };
  return { ...result, GROK_HOME: resolveGrokHome(result) };
}

/** Upper bound on retained stderr, in characters. */
const STDERR_TAIL_LIMIT = 8000;

export interface GrokProcessOptions {
  cwd: string;
  /** Session env. Copied, never mutated, never the same object as `process.env`. */
  env: Readonly<Record<string, string>>;
  model?: string;
  effort?: string;
  alwaysApprove?: boolean;
  /** Explicit binary override, forwarded to `resolveGrokBinary`. */
  binaryOverride?: string;
  /** Grace period between SIGTERM and SIGKILL, in ms. Defaults to 5000. */
  killGraceMs?: number;
}

export interface GrokProcessDiagnostics {
  binaryPath: string;
  binarySource: GrokBinarySource;
  args: readonly string[];
}

/** Owns exactly one Grok child. `kill()` only ever touches this child. */
export class GrokProcess {
  readonly binaryPath: string;
  readonly binarySource: GrokBinarySource;
  readonly args: readonly string[];
  /** Environment the child was spawned with. Auth method selection reads this. */
  readonly childEnv: Record<string, string>;
  readonly child: ChildProcessWithoutNullStreams;

  #stderrTail = "";

  private readonly killGraceMs: number;
  private killTimer: ReturnType<typeof setTimeout> | undefined;
  private exited = false;

  constructor(options: GrokProcessOptions) {
    const childEnv = buildChildEnv(options.env);
    this.childEnv = childEnv;

    const resolved = resolveGrokBinary({ override: options.binaryOverride, env: childEnv });
    this.binaryPath = resolved.path;
    this.binarySource = resolved.source;
    this.args = buildGrokArgs({
      model: options.model,
      effort: options.effort,
      alwaysApprove: options.alwaysApprove,
    });
    this.killGraceMs = options.killGraceMs ?? 5000;

    this.child = spawn(this.binaryPath, this.args, {
      cwd: options.cwd,
      env: childEnv,
      stdio: ["pipe", "pipe", "pipe"],
    });

    // An unread stderr pipe fills at ~64KB and then blocks the child mid-write,
    // taking its JSON-RPC loop down with it. Always drain; keep only a bounded
    // tail so a chatty session cannot grow without limit.
    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk: string) => {
      this.#stderrTail = (this.#stderrTail + chunk).slice(-STDERR_TAIL_LIMIT);
    });

    this.child.once("exit", () => {
      this.exited = true;
      if (this.killTimer) {
        clearTimeout(this.killTimer);
        this.killTimer = undefined;
      }
    });
  }

  /** Recent stderr, for diagnostics. Never parsed, never logged wholesale. */
  get stderrTail(): string {
    return this.#stderrTail;
  }

  get diagnostics(): GrokProcessDiagnostics {
    return { binaryPath: this.binaryPath, binarySource: this.binarySource, args: [...this.args] };
  }

  /**
   * Terminate only this child: SIGTERM first, SIGKILL after a grace period if
   * it hasn't exited by then. Never a process-group or name-based kill.
   */
  kill(): void {
    if (this.exited) return;
    try {
      this.child.kill("SIGTERM");
    } catch {
      // Already gone; the "exit" listener will have flipped `exited`.
    }
    if (this.killTimer) return;
    this.killTimer = setTimeout(() => {
      this.killTimer = undefined;
      if (this.exited) return;
      try {
        this.child.kill("SIGKILL");
      } catch {
        // Already gone.
      }
    }, this.killGraceMs);
    this.killTimer.unref?.();
  }
}
