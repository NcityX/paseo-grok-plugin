/**
 * `collectDiagnostics()` reports the plugin version, the resolved Grok
 * binary path, and the REAL Grok CLI version obtained by executing that
 * binary with `--version` — never the plugin's own version and never the
 * Node runtime version. A missing or non-executable binary is reported as a
 * diagnostic with a useful message; this never throws.
 */
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { PLUGIN_VERSION } from "../shared/contracts";
import { resolveGrokBinary, type GrokBinarySource } from "./grok-process";

const execFileAsync = promisify(execFile);

/** Matches `grok X.Y.Z (hash) [channel]`; the `[channel]` group is optional. */
const GROK_VERSION_PATTERN = /^grok\s+(\S+)\s+\(([^)]+)\)(?:\s+\[([^\]]+)\])?/;

export interface GrokVersionInfo {
  /** Exact stdout of `grok --version`, trimmed. */
  raw: string;
  version?: string;
  commit?: string;
  channel?: string;
}

export interface GrokBinaryDiagnostic {
  path: string;
  source: GrokBinarySource;
  available: boolean;
  version?: GrokVersionInfo;
  error?: string;
}

export interface PluginDiagnostics {
  pluginVersion: string;
  grok: GrokBinaryDiagnostic;
}

export interface CollectDiagnosticsOptions {
  binaryOverride?: string;
  env?: NodeJS.ProcessEnv;
}

// No filesystem lookup: the bundled server runs without a module URL and the
// plugin root is unknown at runtime. A test keeps this in sync with package.json.
const readPluginVersion = (): string => PLUGIN_VERSION;

/** Parse `grok --version` output. Unparseable output is preserved verbatim in `raw`. */
export function parseGrokVersion(raw: string): GrokVersionInfo {
  const trimmed = raw.trim();
  const match = GROK_VERSION_PATTERN.exec(trimmed);
  if (!match) {
    return { raw: trimmed };
  }
  const [, version, commit, channel] = match;
  return { raw: trimmed, version, commit, channel };
}

function describeSpawnError(err: unknown, binaryPath: string): string {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ENOENT") {
    return `Grok binary not found at "${binaryPath}". Install grok or configure an explicit path.`;
  }
  if (code === "EACCES") {
    return `Grok binary at "${binaryPath}" is not executable. Check file permissions.`;
  }
  const message = err instanceof Error ? err.message : String(err);
  return `Failed to run "${binaryPath} --version": ${message}`;
}

/**
 * Collect plugin + Grok CLI diagnostics. Never throws: a missing/broken
 * binary comes back as `grok.available === false` with `grok.error` set.
 */
export async function collectDiagnostics(options: CollectDiagnosticsOptions = {}): Promise<PluginDiagnostics> {
  const pluginVersion = readPluginVersion();
  const resolved = resolveGrokBinary({ override: options.binaryOverride, env: options.env });

  try {
    const { stdout } = await execFileAsync(resolved.path, ["--version"], {
      env: options.env ?? process.env,
      timeout: 10_000,
    });
    return {
      pluginVersion,
      grok: {
        path: resolved.path,
        source: resolved.source,
        available: true,
        version: parseGrokVersion(stdout),
      },
    };
  } catch (err) {
    return {
      pluginVersion,
      grok: {
        path: resolved.path,
        source: resolved.source,
        available: false,
        error: describeSpawnError(err, resolved.path),
      },
    };
  }
}

/**
 * Synchronous variant for plugin registration. Paseo calls the plugin's server
 * entry synchronously and copies `ProviderRegistration.description` at that
 * moment, so anything that should appear in `inspect_provider` / the provider
 * list must be known before `registerProvider()` returns. Bounded by a short
 * timeout; never throws.
 */
export function collectDiagnosticsSync(options: CollectDiagnosticsOptions = {}): PluginDiagnostics {
  const pluginVersion = readPluginVersion();
  const resolved = resolveGrokBinary({ override: options.binaryOverride, env: options.env });
  try {
    const stdout = execFileSync(resolved.path, ["--version"], {
      env: options.env ?? process.env,
      timeout: 3_000,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return {
      pluginVersion,
      grok: { path: resolved.path, source: resolved.source, available: true, version: parseGrokVersion(stdout) },
    };
  } catch (err) {
    return {
      pluginVersion,
      grok: { path: resolved.path, source: resolved.source, available: false, error: describeSpawnError(err, resolved.path) },
    };
  }
}

/** One line for the provider description, e.g. `Grok CLI 1.0.34 (~/.local/bin/grok)`. */
export function describeDiagnostics(d: PluginDiagnostics): string {
  if (!d.grok.available) return `Grok CLI unavailable: ${d.grok.error ?? "unknown error"}`;
  const version = d.grok.version?.version ?? d.grok.version?.raw ?? "unknown version";
  return `Grok CLI ${version} (${d.grok.path})`;
}
