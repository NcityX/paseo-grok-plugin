/**
 * Pick the ACP `authenticate` method for a headless Grok process.
 *
 * `methods` is the `authMethods` array from `initialize`. `env` must be the
 * environment the child actually received (`buildChildEnv`), so a session
 * override of `XAI_API_KEY` matches the process. A blank key does not count.
 *
 * `xai.api_key` wins only when that method is advertised and the key is
 * non-empty. Otherwise `cached_token` is used when advertised. Anything else,
 * including a `grok.com`-only list, returns undefined so the caller opens the
 * session without `authenticate`. `grok.com` starts a browser login and is
 * never selected.
 */
export function chooseAuthMethod(
  methods: unknown,
  env: Readonly<Record<string, string | undefined>>,
): "xai.api_key" | "cached_token" | undefined {
  const ids = new Set<string>();
  if (Array.isArray(methods)) {
    for (const method of methods) {
      if (typeof method === "string") {
        if (method) ids.add(method);
        continue;
      }
      if (method && typeof method === "object" && typeof (method as { id?: unknown }).id === "string") {
        const id = (method as { id: string }).id;
        if (id) ids.add(id);
      }
    }
  }
  const apiKey = env.XAI_API_KEY?.trim();
  if (apiKey && ids.has("xai.api_key")) return "xai.api_key";
  if (ids.has("cached_token")) return "cached_token";
  return undefined;
}
