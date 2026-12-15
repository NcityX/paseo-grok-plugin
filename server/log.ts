/**
 * Plugin logging. Everything written to stdout lands in the Paseo daemon log
 * (`~/.paseo/daemon.log`, readable without daemon auth), so verbose tracing is
 * opt-in via `GROK_PLUGIN_DEBUG=1` on the daemon's environment. Failures are
 * always logged.
 */
const DEBUG = process.env.GROK_PLUGIN_DEBUG === "1";

export const debugLog = (message: string): void => {
  if (DEBUG) console.log(message);
};

export const errorLog = (message: string): void => {
  console.log(message);
};
