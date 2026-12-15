/**
 * Translates Paseo's MCP server map into the Agent Client Protocol shape
 * expected by `session/new`.
 *
 * Paseo keeps MCP servers as a `name -> config` record; ACP wants a flat
 * array where each entry carries its own `name`. Paseo also stores `env`
 * and `headers` as plain records, while ACP represents both as arrays of
 * `{name, value}` pairs. This module only reshapes — it never talks to a
 * server or validates reachability.
 *
 * `alwaysLoad` is a Paseo-only scheduling hint (whether the server starts
 * eagerly vs. on first tool use) with no ACP counterpart, so it is read but
 * intentionally dropped here rather than smuggled into an unknown field.
 *
 * Insertion order of the input record is preserved in the output array —
 * `Object.entries` walks string keys in insertion order, so no explicit
 * sort is needed — and the input is never mutated.
 */
import type { ProviderMcpServerConfig } from "@getpaseo/plugin/server/provider";

export interface AcpEnvVar {
  name: string;
  value: string;
}

export interface AcpHeader {
  name: string;
  value: string;
}

export type AcpMcpServer =
  | {
      name: string;
      command: string;
      args: string[];
      env: AcpEnvVar[];
    }
  | {
      type: "http" | "sse";
      name: string;
      url: string;
      headers: AcpHeader[];
    };

function toPairs(record: Readonly<Record<string, string>> | undefined): Array<{ name: string; value: string }> {
  if (!record) return [];
  return Object.entries(record).map(([name, value]) => ({ name, value }));
}

export function toAcpMcpServers(servers: Readonly<Record<string, ProviderMcpServerConfig>>): AcpMcpServer[] {
  return Object.entries(servers).map(([name, config]) => {
    if (config.type === "stdio") {
      return {
        name,
        command: config.command,
        args: config.args ? [...config.args] : [],
        env: toPairs(config.env),
      };
    }

    return {
      type: config.type,
      name,
      url: config.url,
      headers: toPairs(config.headers),
    };
  });
}
