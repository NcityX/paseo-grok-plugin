/**
 * Renders the generic `grok-compaction` plugin timeline item.
 *
 * Paseo's built-in `compaction` timeline item only models `loading |
 * completed`, so `server/dialect/compaction.ts` emits all four of Grok's
 * states (`started`, `completed`, `failed`, `cancelled`) as a generic
 * `plugin` item instead. This is the renderer for that item. It stays one
 * quiet row: compaction is background maintenance, not a headline event.
 */
import type { PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/react-native";
import { Text, View } from "react-native";
import { z } from "zod";
import { COMPACTION_TIMELINE_KIND, type CompactionState } from "../shared/contracts";

export const COMPACTION_TIMELINE_VERSION = 1;

interface StatePresentation {
  readonly label: string;
  /** Lucide icon name. */
  readonly icon: string;
  readonly colorKey: "accent" | "statusSuccess" | "statusDanger" | "foregroundMuted";
}

/**
 * `Record<CompactionState, ...>` is the exhaustiveness check: if the shared
 * `CompactionState` union ever gains or loses a member, this object literal
 * fails to typecheck instead of silently rendering the wrong thing for a
 * state nobody described here.
 */
const STATE_PRESENTATION: Record<CompactionState, StatePresentation> = {
  started: { label: "Compacting context", icon: "Loader2", colorKey: "accent" },
  completed: { label: "Compacted context", icon: "CheckCircle2", colorKey: "statusSuccess" },
  failed: { label: "Compaction failed", icon: "XCircle", colorKey: "statusDanger" },
  cancelled: { label: "Compaction cancelled", icon: "Ban", colorKey: "foregroundMuted" },
};

// Reuses STATE_PRESENTATION's keys as the zod enum's values, so the wire
// schema can never drift from the state set the switch above actually covers.
const compactionStateValues = Object.keys(STATE_PRESENTATION) as [
  CompactionState,
  ...CompactionState[],
];

/**
 * Every numeric/string field is optional: the server only sets a field when
 * Grok's frame actually carried it (see `GrokCompactionFields` in
 * `server/dialect/compaction.ts`), and an absent field must render as
 * absent rather than as 0 or a placeholder string.
 */
export const compactionDataSchema = z.object({
  state: z.enum(compactionStateValues),
  tokensUsed: z.number().optional(),
  contextWindow: z.number().optional(),
  percentage: z.number().optional(),
  tokensBefore: z.number().optional(),
  tokensAfter: z.number().optional(),
  summaryPreview: z.string().optional(),
});

export type CompactionTimelineData = z.output<typeof compactionDataSchema>;

/** 120000 -> "120k". Custom rather than Intl so output is deterministic across hosts/locales. */
function formatTokenCount(value: number): string {
  const abs = Math.abs(value);
  if (abs >= 1_000_000) return `${trimDecimal(value / 1_000_000)}m`;
  if (abs >= 1_000) return `${trimDecimal(value / 1_000)}k`;
  return String(value);
}

function trimDecimal(value: number): string {
  const rounded = Math.round(value * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

/**
 * Builds the one-line numeric detail, omitting any part whose fields are
 * absent rather than substituting 0 or "unknown". Before/after wins over
 * used/window when both pairs happen to be present, since before/after is
 * the more informative figure once a compaction has actually completed.
 */
function buildDetail(data: CompactionTimelineData): string | undefined {
  const parts: string[] = [];

  if (data.percentage !== undefined) {
    parts.push(`${Math.round(data.percentage)}%`);
  }

  if (data.tokensBefore !== undefined && data.tokensAfter !== undefined) {
    parts.push(
      `${formatTokenCount(data.tokensBefore)} → ${formatTokenCount(data.tokensAfter)} tokens`,
    );
  } else if (data.tokensBefore !== undefined) {
    parts.push(`${formatTokenCount(data.tokensBefore)} tokens before`);
  } else if (data.tokensAfter !== undefined) {
    parts.push(`${formatTokenCount(data.tokensAfter)} tokens after`);
  } else if (data.tokensUsed !== undefined && data.contextWindow !== undefined) {
    parts.push(`${formatTokenCount(data.tokensUsed)} / ${formatTokenCount(data.contextWindow)} tokens`);
  } else if (data.tokensUsed !== undefined) {
    parts.push(`${formatTokenCount(data.tokensUsed)} tokens used`);
  } else if (data.contextWindow !== undefined) {
    parts.push(`${formatTokenCount(data.contextWindow)} token window`);
  }

  return parts.length > 0 ? parts.join(" · ") : undefined;
}

export function CompactionTimelineItem({
  theme,
  item,
}: PluginTimelineItemProps<CompactionTimelineData>) {
  const presentation = STATE_PRESENTATION[item.data.state];
  const detail = buildDetail(item.data);
  const stateColor = theme.colors[presentation.colorKey];

  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        alignSelf: "flex-start",
        gap: 6,
        paddingVertical: 4,
        paddingHorizontal: 8,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
      }}
    >
      <Icon name={presentation.icon} size={13} color={stateColor} />
      <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "500" }}>
        {presentation.label}
      </Text>
      {detail !== undefined ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{detail}</Text>
      ) : null}
      {item.data.summaryPreview !== undefined ? (
        <Text
          style={{ color: theme.colors.foregroundMuted, fontSize: 12, fontStyle: "italic" }}
          numberOfLines={1}
        >
          {item.data.summaryPreview}
        </Text>
      ) : null}
    </View>
  );
}
