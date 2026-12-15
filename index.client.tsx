import type { PluginClientContext } from "@getpaseo/plugin/client";
import { GrokSessionsPanel } from "./client/sessions-panel";
import { GrokLoginPanel } from "./client/auth-panel";
import {
  COMPACTION_TIMELINE_VERSION,
  compactionDataSchema,
  CompactionTimelineItem,
} from "./client/compaction";
import { COMPACTION_TIMELINE_KIND } from "./shared/contracts";

// Contribution ids must match /^[a-z][a-z0-9-]*$/ (no dots).
const LOGIN_PANEL_ID = "grok-login";
const SESSIONS_PANEL_ID = "grok-sessions-panel";

// Panels open from the Command Center. Paseo 0.11 deprecates addSurface and
// addSidebarItem, so the plugin adds no sidebar entries.
export default function contribute(client: PluginClientContext) {
  const removeSessionsPanel = client.addWorkspacePanel({
    id: SESSIONS_PANEL_ID,
    title: "Grok sessions",
    icon: "History",
    context: "workspace",
    Component: GrokSessionsPanel,
  });

  const removeSessionsCommand = client.addCommandCenterItem({
    id: "open-grok-sessions",
    title: "Grok: sessions / plans",
    icon: "History",
    context: "workspace",
    keywords: ["grok", "sessions", "plan", "fork", "export"],
    onSelect({ openPanel }) {
      openPanel(SESSIONS_PANEL_ID);
    },
  });

  const removeCompactionRenderer = client.addTimelineRenderer({
    kind: COMPACTION_TIMELINE_KIND,
    version: COMPACTION_TIMELINE_VERSION,
    schema: compactionDataSchema,
    Component: CompactionTimelineItem,
  });

  const removeLoginPanel = client.addWorkspacePanel({
    id: LOGIN_PANEL_ID,
    title: "Grok login",
    icon: "KeyRound",
    context: "workspace",
    Component: GrokLoginPanel,
  });

  const removeLoginCommand = client.addCommandCenterItem({
    id: "open-grok-login",
    title: "Grok: sign in / account",
    icon: "KeyRound",
    context: "workspace",
    keywords: ["grok", "login", "sign in", "account", "logout"],
    onSelect({ openPanel }) {
      openPanel(LOGIN_PANEL_ID);
    },
  });

  return () => {
    removeSessionsCommand();
    removeSessionsPanel();
    removeLoginCommand();
    removeLoginPanel();
    removeCompactionRenderer();
  };
}
