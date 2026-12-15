import { chooseAuthMethod } from "./acp-auth";
import { AcpConnector } from "./acp-connector";
import { GrokProcess } from "./grok-process";

/** A bounded, owned CLI process for catalog and management requests. */
export async function withNativeClient<T>(
  run: (client: AcpConnector) => Promise<T>,
  options: { cwd?: string; env?: Record<string, string>; binaryOverride?: string; timeoutMs?: number } = {},
): Promise<T> {
  const process = new GrokProcess({ cwd: options.cwd ?? globalThis.process.cwd(), env: options.env ?? {}, binaryOverride: options.binaryOverride });
  const client = new AcpConnector(process.child);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      (async () => {
        const init = await client.request<{ authMethods?: unknown }>("initialize", { protocolVersion: 1, clientCapabilities: {} });
        const methodId = chooseAuthMethod(init?.authMethods, process.childEnv);
        if (methodId) {
          await client.request("authenticate", { methodId, _meta: { headless: true } });
        }
        return run(client);
      })(),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Grok management request timed out")), options.timeoutMs ?? 20_000); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    client.close(); process.kill();
  }
}
