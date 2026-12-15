/**
 * Provider registration.
 *
 * `description` and `icon` live here rather than in `paseo-plugin.json`: the
 * manifest schema is strict and accepts only `id`, `requirements` and `build`,
 * so provider-facing metadata belongs on the registration instead.
 */
import {
  negotiateProviderCapabilities,
  type ProviderRegistration,
} from "@getpaseo/plugin/server/provider";
import { GrokConnection, SUPPORTED_CAPABILITIES, GROK_PLUGIN_ID } from "./connection";
import { debugLog } from "./log";
import { collectDiagnosticsSync, describeDiagnostics } from "./diagnostics";

export interface CreateProviderOptions {
  /** Explicit Grok binary path, for hosts where it is not on PATH. */
  binaryOverride?: string;
}

export function createGrokProvider(options: CreateProviderOptions = {}): ProviderRegistration {
  // SDK 0.9 has no diagnostics slot for plugin providers (Paseo 0.11 adds
  // `status()`, which this plugin does not implement yet); `description` is the
  // free-text field `inspect_provider` and the provider list render, and it is
  // copied at registration. So the binary/version check runs here, once.
  const diagnostics = collectDiagnosticsSync({ binaryOverride: options.binaryOverride });
  debugLog(`[grok-plugin] diagnostics: ${JSON.stringify(diagnostics)}`);
  return {
    id: GROK_PLUGIN_ID,
    label: "Grok Plugin",
    description: `Native Grok integration for Paseo. ${describeDiagnostics(diagnostics)}. Plugin ${diagnostics.pluginVersion}.`,
    icon: "icon.svg",

    async connect(request) {
      // Use the SDK's own negotiation rather than a hand-rolled filter, so a
      // spelling drift between our list and the host's cannot quietly strip a
      // capability the session depends on.
      const capabilities = negotiateProviderCapabilities(request.capabilities, SUPPORTED_CAPABILITIES);
      const version = request.versions.includes(1) ? 1 : Math.max(...request.versions);
      debugLog(
        `[grok-plugin] connect: versions=${JSON.stringify(request.versions)} ` +
          `offered=${JSON.stringify(request.capabilities)} agreed=${JSON.stringify(capabilities)}`,
      );
      return new GrokConnection({ version, capabilities, binaryOverride: options.binaryOverride });
    },
  };
}
