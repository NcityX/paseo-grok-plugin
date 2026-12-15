import type { PluginHostProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Pressable, ScrollView, Text, TextInput, View } from "react-native";
import { sessionList, sessionDetails, sessionFork, sessionExport, sessionReviewPlan } from "../shared/sessions";

type Ref = { sessionId: string; cwd: string };
export function GrokSessionsPanel(props: PluginHostProps) {
  return <SessionsPanel key={props.host.id} {...props} />;
}
function SessionsPanel({ theme, layout, host }: PluginHostProps) {
  const list = useRpc(sessionList); const details = useRpc(sessionDetails); const fork = useRpc(sessionFork);
  const exportChat = useRpc(sessionExport); const review = useRpc(sessionReviewPlan); const cache = useQueryClient();
  const [selected, select] = useState<Ref | null>(null); const [query, setQuery] = useState(""); const [notes, setNotes] = useState("");
  const [transcript, setTranscript] = useState<string | null>(null);
  const listKey = ["grok-plugin", "sessions", host.id];
  const sessions = useQuery({ queryKey: listKey, queryFn: () => list({}), retry: false });
  const detailKey = [...listKey, selected?.sessionId];
  const info = useQuery({ queryKey: detailKey, queryFn: () => details(selected!), enabled: selected !== null, retry: false, refetchInterval: 15_000 });
  const action = useMutation({ mutationFn: async (kind: "fork" | "export" | "implement" | "request_changes" | "quit") => {
    if (!selected) return;
    if (kind === "fork") { const child = await fork(selected); select(child); setTranscript(null); await cache.invalidateQueries({ queryKey: listKey }); }
    else if (kind === "export") setTranscript((await exportChat(selected)).markdown);
    else { const result = await review({ ...selected, decision: kind, notes }); if (!result.delivered) throw new Error("This approval has already expired"); setNotes(""); }
    await cache.invalidateQueries({ queryKey: detailKey });
  } });
  const colors = theme.colors;
  const text = { color: colors.foreground }; const muted = { color: colors.foregroundMuted };
  const button = (label: string, onPress: () => void, disabled = false) => <Pressable accessibilityRole="button" disabled={disabled} onPress={onPress} style={{ padding: 10, borderWidth: 1, borderColor: colors.border, borderRadius: 6, opacity: disabled ? 0.5 : 1 }}><Text style={text}>{label}</Text></Pressable>;
  const error = sessions.error ?? info.error ?? action.error;
  const data = info.data;
  return <ScrollView style={{ backgroundColor: colors.surface0 }} contentContainerStyle={{ padding: layout.compact ? 12 : 24, gap: 12 }}>
    <Text style={{ ...text, fontSize: 22, fontWeight: "600" }}>Grok sessions</Text>
    <Text style={muted}>Native history on {host.label}. Use Paseo’s session import to continue a listed or forked session.</Text>
    {button("Refresh", () => { void cache.invalidateQueries({ queryKey: listKey }); })}
    {error ? <Text accessibilityRole="alert" style={text}>{error instanceof Error ? error.message : String(error)}</Text> : null}
    <TextInput accessibilityLabel="Filter Grok sessions" placeholder="Filter sessions" placeholderTextColor={colors.foregroundMuted} value={query} onChangeText={setQuery} style={{ ...text, padding: 10, borderWidth: 1, borderColor: colors.border }} />
    {sessions.isPending ? <Text style={muted}>Loading sessions…</Text> : null}
    <ScrollView style={{ maxHeight: 300 }} contentContainerStyle={{ gap: 8 }}>
    {(sessions.data?.sessions ?? []).filter(s => `${s.title ?? ""} ${s.cwd} ${s.sessionId}`.toLowerCase().includes(query.toLowerCase())).map(s => <Pressable key={s.sessionId} disabled={action.isPending} accessibilityRole="button" onPress={() => { select(s); setNotes(""); setTranscript(null); action.reset(); }} style={{ padding: 10, borderWidth: 1, borderColor: selected?.sessionId === s.sessionId ? colors.accent : colors.border, borderRadius: 6 }}>
      <Text style={text}>{s.title ?? "Untitled Grok session"}</Text><Text style={muted}>{s.cwd}</Text><Text selectable style={muted}>{s.sessionId}</Text>
    </Pressable>)}
    </ScrollView>
    {selected ? <View style={{ gap: 12 }}>
      <Text selectable style={text}>Selected: {selected.sessionId}</Text>
      {info.isFetching ? <Text style={muted}>Updating session details…</Text> : null}
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        {button("Fork conversation", () => action.mutate("fork"), action.isPending || data?.active === true)}
        {button("Show Markdown export", () => action.mutate("export"), action.isPending)}
      </View>
      {data ? <>
        <Text style={text}>Recorded input: {data.usage.inputTokens ?? "unknown"} · output: {data.usage.outputTokens ?? "unknown"} · cached: {data.usage.cachedInputTokens ?? "unknown"}</Text>
        <Text style={text}>Recorded cost: {data.usage.totalCostUsd === null ? "not reported" : `$${data.usage.totalCostUsd.toFixed(6)}`} (USD; not subscription credits)</Text>
        {data.context ? <><Text style={text}>Context: {data.context.used} / {data.context.total}</Text>{data.context.categories.map((c, i) => <Text key={i} style={muted}>{c.label}: {c.tokens}</Text>)}</> : null}
        <Text style={{ ...text, fontWeight: "600" }}>Saved plan</Text>
        <Text selectable style={text}>{data.plan ?? "No saved plan."}</Text>
        {data.awaitingPlanApproval ? <>
          <TextInput accessibilityLabel="Plan review notes" multiline placeholder="Review notes, including line references" placeholderTextColor={colors.foregroundMuted} value={notes} onChangeText={setNotes} style={{ ...text, padding: 12, minHeight: 100, borderWidth: 1, borderColor: colors.border }} />
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            {button("Implement with notes", () => action.mutate("implement"), action.isPending)}
            {button("Request changes", () => action.mutate("request_changes"), action.isPending || !notes.trim())}
            {button("Quit plan", () => action.mutate("quit"), action.isPending)}
          </View>
        </> : null}
      </> : null}
      {transcript !== null ? <><Text style={{ ...text, fontWeight: "600" }}>Markdown export</Text><Text selectable style={text}>{transcript}</Text></> : null}
    </View> : null}
  </ScrollView>;
}
