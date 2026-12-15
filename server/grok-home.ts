import os from "node:os";
import path from "node:path";

/** Resolve the same home used by the child CLI without reading credentials. */
export function resolveGrokHome(env: NodeJS.ProcessEnv = process.env, home = env.HOME ?? os.homedir()): string {
  const custom = env.GROK_HOME?.trim();
  if (!custom) return path.join(home, ".grok");
  if (custom === "~") return home;
  if (custom.startsWith("~/")) return path.resolve(home, custom.slice(2));
  if (!path.isAbsolute(custom)) throw new Error("GROK_HOME must be an absolute path");
  return path.normalize(custom);
}
