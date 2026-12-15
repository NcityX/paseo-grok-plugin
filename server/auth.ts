/**
 * Daemon side of the Grok login panel.
 *
 * Runs `grok login --device-auth`, relays only the browser URL and the user
 * code, and reports the outcome. Credentials never cross this boundary: the
 * token lands in Grok's own `$HOME/.grok/auth.json`, and `status` reads only
 * the non-secret `email` / `expires_at` fields from it.
 *
 * Spawn conventions follow `grok-process.ts`: argument arrays, never a shell,
 * a fresh child env built from a copy of the daemon's environment (HOME must
 * be present, or Grok silently halts at auth).
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildChildEnv, resolveGrokBinary } from "./grok-process";
import { resolveGrokHome } from "./grok-home";
import { debugLog, errorLog } from "./log";

export interface AuthHandlerOptions {
  /** Explicit Grok binary; forwarded to `resolveGrokBinary`. */
  binaryOverride?: string;
  /** Base env for resolution and for the child. Defaults to `process.env` (read-only). */
  env?: NodeJS.ProcessEnv;
  /** Home directory holding `.grok/auth.json`. Defaults to `env.HOME`, then `os.homedir()`. */
  homeDir?: string;
  /** How long to wait for the device URL before giving up. Defaults to 20 s. */
  urlTimeoutMs?: number;
}

export interface AuthStatusOutput {
  binaryFound: boolean;
  loggedIn: boolean;
  email?: string;
  expiresAt?: string;
  expired?: boolean;
  loginInProgress: boolean;
}

export interface AuthLoginStartOutput {
  loginId: string;
  url: string;
  code: string;
}

export interface AuthLoginWaitOutput {
  outcome: "ok" | "failed" | "cancelled" | "unknown";
  message?: string;
}

export interface AuthHandlers {
  status: (input: Record<string, never>) => Promise<AuthStatusOutput>;
  loginStart: (input: Record<string, never>) => Promise<AuthLoginStartOutput>;
  loginWait: (input: { loginId: string }) => Promise<AuthLoginWaitOutput>;
  loginCancel: (input: { loginId: string }) => Promise<{ cancelled: boolean }>;
  logout: (input: Record<string, never>) => Promise<{ ok: boolean; message?: string }>;
  /** Kill any in-flight login. Safe to call more than once. */
  dispose: () => void;
}

const DEFAULT_URL_TIMEOUT_MS = 20_000;
/** Upper bound on retained child output, in characters. */
const OUTPUT_TAIL_LIMIT = 8000;
const MESSAGE_LINES = 10;

const ANSI_PATTERN = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const DEVICE_URL_PATTERN = /https?:\/\/\S+user_code=([A-Z0-9-]+)/;

export const stripAnsi = (text: string): string => text.replace(ANSI_PATTERN, "");

/** Scrub subprocess output before shortening it for logs or RPC errors. */
export function redactDiagnostic(text: string, env: NodeJS.ProcessEnv = process.env, code?: string): string {
  const mask = "[redacted]";
  let clean = stripAnsi(text);
  const secrets = Object.entries(env)
    .filter(([key]) => /key|token|secret|password|passwd|credential|auth|cookie|private|device_code/i.test(key))
    .map(([, value]) => value);
  secrets.push(code, parseDeviceLogin(clean)?.code);
  clean = clean
    .replace(/\bBearer\s+[^\s"',;]+/gi, "Bearer " + mask)
    .replace(/\b(?:xai|sk|ghp|github_pat|gsk|xox[baprs])[-_][\w.+/=-]+/gi, mask)
    .replace(/\b[A-Z0-9]{4}-[A-Z0-9]{4}\b/g, mask)
    .replace(/(\b(?:[\w-]*(?:token|secret|password|api[-_ ]?key)|(?:device|user|auth(?:orization)?|verification)[-_ ]?code|code|key)["']?\s*[:=]\s*)("[^"\n]*"|'[^'\n]*'|[^\s&,;"']+)/gi, "$1" + mask);
  for (const value of secrets.filter((v): v is string => !!v).sort((a, b) => b.length - a.length)) {
    clean = clean.replaceAll(value, mask);
  }
  return clean;
}

// A bounded stream can begin mid-token. Discard that incomplete line.
export function diagnosticTail(text: string): string {
  return text.length < OUTPUT_TAIL_LIMIT ? text : text.replace(/^[^\n]*/, "");
}

/** Parse the device-auth URL and the user code from Grok's login output. */
export function parseDeviceLogin(output: string): { url: string; code: string } | undefined {
  const match = DEVICE_URL_PATTERN.exec(stripAnsi(output));
  if (!match) return undefined;
  return { url: match[0], code: match[1] };
}

/** Last few non-empty lines of output, ANSI stripped. */
export function tailLines(text: string, lines = MESSAGE_LINES): string {
  return stripAnsi(text)
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0)
    .slice(-lines)
    .join("\n");
}

interface CredentialSummary {
  email?: string;
  expiresAt?: string;
}

/**
 * Read only the non-secret fields of the first credential entry. Never
 * returns, logs or retains `key` / `refresh_token`.
 */
export function readCredentialSummary(homeDir: string, grokHome = path.join(homeDir, ".grok")): CredentialSummary | undefined {
  const file = path.join(grokHome, "auth.json");
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    errorLog(`[grok-plugin] ${file} is not valid JSON; treating as not logged in`);
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const entries = Object.values(parsed as Record<string, unknown>);
  if (entries.length === 0) return undefined;
  const first = entries[0];
  if (!first || typeof first !== "object") return {};
  const entry = first as Record<string, unknown>;
  return {
    email: typeof entry.email === "string" ? entry.email : undefined,
    expiresAt: typeof entry.expires_at === "string" ? entry.expires_at : undefined,
  };
}

interface LoginState {
  id: string;
  child: ChildProcess;
  deviceCode?: string;
  stdoutTail: string;
  stderrTail: string;
  cancelled: boolean;
  exited: boolean;
  spawnError?: Error;
  /** Resolves with the exit code once the child has closed all its pipes. */
  closed: Promise<number | null>;
}

const isExecutable = (candidate: string): boolean => {
  try {
    fs.accessSync(candidate, fs.constants.X_OK);
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
};

export function createAuthHandlers(options: AuthHandlerOptions = {}): AuthHandlers {
  const baseEnv = options.env ?? process.env;
  const homeDir = options.homeDir ?? baseEnv.HOME ?? os.homedir();
  const grokHome = resolveGrokHome(baseEnv, homeDir);
  const urlTimeoutMs = options.urlTimeoutMs ?? DEFAULT_URL_TIMEOUT_MS;
  const logins = new Map<string, LoginState>();

  const childEnv = (): Record<string, string> => buildChildEnv({ HOME: homeDir, GROK_HOME: grokHome }, baseEnv);
  const binaryPath = (): string => resolveGrokBinary({ override: options.binaryOverride, env: baseEnv }).path;

  const loginDiagnostic = (state: LoginState) => tailLines(redactDiagnostic(
    diagnosticTail(state.stdoutTail) + "\n" + diagnosticTail(state.stderrTail), baseEnv, state.deviceCode,
  ));

  const activeLogin = (): LoginState | undefined => {
    for (const state of logins.values()) {
      if (!state.exited) return state;
    }
    return undefined;
  };

  const track = (id: string, child: ChildProcess): LoginState => {
    const state: LoginState = {
      id,
      child,
      stdoutTail: "",
      stderrTail: "",
      cancelled: false,
      exited: false,
      closed: Promise.resolve(null),
    };
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      state.stderrTail = (state.stderrTail + chunk).slice(-OUTPUT_TAIL_LIMIT);
    });
    state.closed = new Promise<number | null>((resolve) => {
      let settled = false;
      const finish = (code: number | null) => {
        if (settled) return;
        settled = true;
        state.exited = true;
        resolve(code);
      };
      child.once("close", (code) => finish(code));
      child.once("error", (error) => {
        state.spawnError = error;
        finish(null);
      });
    });
    return state;
  };

  const status: AuthHandlers["status"] = async () => {
    const binary = binaryPath();
    const summary = readCredentialSummary(homeDir, grokHome);
    const out: AuthStatusOutput = {
      binaryFound: isExecutable(binary),
      loggedIn: summary !== undefined,
      loginInProgress: activeLogin() !== undefined,
    };
    if (summary?.email) out.email = summary.email;
    if (summary?.expiresAt) {
      out.expiresAt = summary.expiresAt;
      const at = Date.parse(summary.expiresAt);
      if (!Number.isNaN(at)) out.expired = at < Date.now();
    }
    return out;
  };

  const loginStart: AuthHandlers["loginStart"] = async () => {
    if (activeLogin()) {
      throw new Error("A Grok login is already in progress; wait for it or cancel it first.");
    }
    // Entries that finished but were never waited on are no longer useful.
    for (const [id, state] of logins) {
      if (state.exited) logins.delete(id);
    }

    const binary = binaryPath();
    const id = randomUUID();
    debugLog(`[grok-plugin] auth: starting device login ${id}`);
    const child = spawn(binary, ["login", "--device-auth"], {
      env: childEnv(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    const state = track(id, child);
    logins.set(id, state);

    return new Promise<AuthLoginStartOutput>((resolve, reject) => {
      let done = false;
      const fail = (reason: string) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        logins.delete(id);
        if (!state.exited) {
          state.cancelled = true;
          try {
            child.kill("SIGTERM");
          } catch {
            // Already gone.
          }
        }
        reason = redactDiagnostic(reason, baseEnv);
        const tail = loginDiagnostic(state);
        errorLog(`[grok-plugin] auth: device login failed to start: ${reason}`);
        reject(new Error(tail ? `${reason}\n${tail}` : reason));
      };
      const timer = setTimeout(() => fail(`Grok did not print a login URL within ${urlTimeoutMs} ms.`), urlTimeoutMs);
      timer.unref?.();

      // Grok 1.0.34 prints the whole device-login prompt on STDERR (verified
      // 2026-09-19 with a raw capture; stdout carries a lone newline), so the
      // URL is looked for on both streams.
      const tryParse = () => {
        if (done) return;
        const parsed = parseDeviceLogin(`${state.stdoutTail}\n${state.stderrTail}`);
        if (!parsed) return;
        done = true;
        clearTimeout(timer);
        state.deviceCode = parsed.code;
        debugLog(`[grok-plugin] auth: login ${id} waiting for approval`);
        resolve({ loginId: id, url: parsed.url, code: parsed.code });
      };
      child.stdout?.on("data", (chunk: string) => {
        state.stdoutTail = (state.stdoutTail + chunk).slice(-OUTPUT_TAIL_LIMIT);
        tryParse();
      });
      child.stderr?.on("data", () => tryParse());
      void state.closed.then((code) => {
        if (state.spawnError) {
          fail(`Could not run ${binary}: ${state.spawnError.message}`);
        } else {
          fail(`Grok exited (code ${code ?? "signal"}) before printing a login URL.`);
        }
      });
    });
  };

  const loginWait: AuthHandlers["loginWait"] = async ({ loginId }) => {
    const state = logins.get(loginId);
    if (!state) return { outcome: "unknown" };
    const code = await state.closed;
    logins.delete(loginId);
    if (state.cancelled) {
      debugLog(`[grok-plugin] auth: login ${loginId} cancelled`);
      return { outcome: "cancelled" };
    }
    if (code === 0) {
      debugLog(`[grok-plugin] auth: login ${loginId} approved`);
      return { outcome: "ok" };
    }
    const message = loginDiagnostic(state);
    errorLog(`[grok-plugin] auth: login ${loginId} failed (code ${code ?? "signal"})`);
    return { outcome: "failed", message: message || `Grok login exited with code ${code ?? "signal"}.` };
  };

  const loginCancel: AuthHandlers["loginCancel"] = async ({ loginId }) => {
    const state = logins.get(loginId);
    if (!state || state.exited) return { cancelled: false };
    state.cancelled = true;
    try {
      state.child.kill("SIGTERM");
    } catch {
      // Already gone.
    }
    return { cancelled: true };
  };

  const logout: AuthHandlers["logout"] = async () => {
    const binary = binaryPath();
    return new Promise((resolve) => {
      let stderrTail = "";
      let settled = false;
      const child = spawn(binary, ["logout"], { env: childEnv(), stdio: ["ignore", "ignore", "pipe"] });
      child.stderr?.setEncoding("utf8");
      child.stderr?.on("data", (chunk: string) => {
        stderrTail = (stderrTail + chunk).slice(-OUTPUT_TAIL_LIMIT);
      });
      child.once("error", (error) => {
        if (settled) return;
        settled = true;
        errorLog(`[grok-plugin] auth: could not run logout: ${redactDiagnostic(error.message, baseEnv)}`);
        resolve({ ok: false, message: redactDiagnostic(`Could not run ${binary}: ${error.message}`, baseEnv) });
      });
      child.once("close", (code) => {
        if (settled) return;
        settled = true;
        if (code === 0) {
          resolve({ ok: true });
          return;
        }
        const message = tailLines(redactDiagnostic(diagnosticTail(stderrTail), baseEnv));
        errorLog(`[grok-plugin] auth: logout failed (code ${code ?? "signal"})`);
        resolve({ ok: false, message: message || `Grok logout exited with code ${code ?? "signal"}.` });
      });
    });
  };

  const dispose: AuthHandlers["dispose"] = () => {
    for (const state of logins.values()) {
      if (state.exited) continue;
      state.cancelled = true;
      try {
        state.child.kill("SIGTERM");
      } catch {
        // Already gone.
      }
    }
  };

  return { status, loginStart, loginWait, loginCancel, logout, dispose };
}
