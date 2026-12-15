import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * Grok login RPCs. The daemon side runs `grok login --device-auth` and relays
 * only the browser URL and the confirmation code; tokens stay in Grok's own
 * `~/.grok/auth.json` on the daemon host and never cross this boundary.
 */

export const authStatus = defineRpc({
  name: "auth.status",
  input: z.object({}),
  output: z.object({
    /** Grok binary found on the daemon host. */
    binaryFound: z.boolean(),
    /** A credential entry exists in ~/.grok/auth.json. */
    loggedIn: z.boolean(),
    email: z.string().optional(),
    /** ISO timestamp of the access token expiry, if recorded. */
    expiresAt: z.string().optional(),
    /** True when expiresAt is in the past (Grok refreshes on its own; informational). */
    expired: z.boolean().optional(),
    /** A device login is currently waiting for approval. */
    loginInProgress: z.boolean(),
  }),
});

export const authLoginStart = defineRpc({
  name: "auth.login.start",
  input: z.object({}),
  output: z.object({
    loginId: z.string(),
    /** URL to open in any browser (contains the user code). */
    url: z.string(),
    /** Code the user confirms in the browser, e.g. "YJSH-CDR3". */
    code: z.string(),
  }),
});

export const authLoginWait = defineRpc({
  name: "auth.login.wait",
  input: z.object({ loginId: z.string() }),
  output: z.object({
    outcome: z.enum(["ok", "failed", "cancelled", "unknown"]),
    /** Last lines of Grok's output on failure, never credentials. */
    message: z.string().optional(),
  }),
});

export const authLoginCancel = defineRpc({
  name: "auth.login.cancel",
  input: z.object({ loginId: z.string() }),
  output: z.object({ cancelled: z.boolean() }),
});

export const authLogout = defineRpc({
  name: "auth.logout",
  input: z.object({}),
  output: z.object({ ok: z.boolean(), message: z.string().optional() }),
});
