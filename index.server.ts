import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createAuthHandlers } from "./server/auth";
import { createGrokProvider } from "./server/provider";
import { authLoginCancel, authLoginStart, authLoginWait, authLogout, authStatus } from "./shared/auth";
import { sessionList, sessionDetails, sessionFork, sessionExport, sessionReviewPlan } from "./shared/sessions";
import { listNativeSessions } from "./server/session-catalog";
import { inspectSession, forkSession, exportSession, reviewSessionPlan } from "./server/session-management";

// Account usage is Paseo's built-in Grok usage source (0.11+), so the plugin
// registers no usage RPC of its own.
export default function contribute(server: PluginServerContext) {
  server.registerProvider(createGrokProvider());

  server.handle(sessionList, async input => ({ sessions: await listNativeSessions(input) }));
  server.handle(sessionDetails, inspectSession);
  server.handle(sessionFork, forkSession);
  server.handle(sessionExport, exportSession);
  server.handle(sessionReviewPlan, reviewSessionPlan);

  const auth = createAuthHandlers();
  server.handle(authStatus, (input) => auth.status(input));
  server.handle(authLoginStart, (input) => auth.loginStart(input));
  server.handle(authLoginWait, (input) => auth.loginWait(input));
  server.handle(authLoginCancel, (input) => auth.loginCancel(input));
  server.handle(authLogout, (input) => auth.logout(input));

  return () => {
    auth.dispose();
  };
}
