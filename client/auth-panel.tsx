/**
 * Workspace panel for signing in to Grok CLI on the daemon host.
 *
 * The daemon runs `grok login --device-auth` (see `shared/auth.ts`) and relays
 * only the browser URL and confirmation code. This panel shows those two
 * values, waits for the login to settle, then re-reads the status. Nothing
 * besides email, expiry, code, URL, and outcome messages is ever rendered.
 */
import type { PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo, useState } from "react";
import { ActivityIndicator, Linking, Pressable, ScrollView, Text, View } from "react-native";
import type { PressableStateCallbackType, TextStyle, ViewStyle } from "react-native";
import {
  authLoginCancel,
  authLoginStart,
  authLoginWait,
  authLogout,
  authStatus,
} from "../shared/auth";

type LoginPhase =
  | { readonly kind: "idle" }
  | { readonly kind: "pending"; readonly loginId: string; readonly url: string; readonly code: string }
  | { readonly kind: "settled"; readonly ok: boolean; readonly message: string };

const MONOSPACE_FONT = "Menlo, Consolas, monospace";

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return "Unknown error";
}

/** Human-readable local time; the raw ISO string is the fallback when unparseable. */
function formatExpiry(expiresAt: string): string {
  const parsed = new Date(expiresAt);
  return Number.isNaN(parsed.getTime()) ? expiresAt : parsed.toLocaleString();
}

export function GrokLoginPanel({ theme, layout, host }: PluginWorkspacePanelProps) {
  const queryClient = useQueryClient();
  const status = useRpc(authStatus);
  const loginStart = useRpc(authLoginStart);
  const loginWait = useRpc(authLoginWait);
  const loginCancel = useRpc(authLoginCancel);
  const logout = useRpc(authLogout);

  const statusKey = useMemo(() => ["grok-plugin", "auth", "status", host.id] as const, [host.id]);
  const statusQuery = useQuery({
    queryKey: statusKey,
    queryFn: () => status({}),
  });
  const refetchStatus = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: statusKey });
    void queryClient.invalidateQueries({ queryKey: ["grok-plugin", "usage", host.id] });
  }, [queryClient, statusKey, host.id]);

  const [phase, setPhase] = useState<LoginPhase>({ kind: "idle" });

  const waitMutation = useMutation({
    mutationFn: (loginId: string) => loginWait({ loginId }),
    onSuccess: (result) => {
      if (result.outcome === "ok") {
        setPhase({ kind: "settled", ok: true, message: "Signed in" });
      } else if (result.outcome === "cancelled") {
        setPhase({ kind: "settled", ok: false, message: result.message ?? "Sign-in cancelled" });
      } else {
        setPhase({ kind: "settled", ok: false, message: result.message ?? "Sign-in failed" });
      }
    },
    onError: (error) => {
      setPhase({ kind: "settled", ok: false, message: errorMessage(error) });
    },
    onSettled: () => {
      void refetchStatus();
    },
  });

  const startMutation = useMutation({
    mutationFn: () => loginStart({}),
    onSuccess: (result) => {
      setPhase({ kind: "pending", loginId: result.loginId, url: result.url, code: result.code });
      waitMutation.mutate(result.loginId);
    },
    onError: (error) => {
      setPhase({ kind: "settled", ok: false, message: errorMessage(error) });
      void refetchStatus();
    },
  });

  const cancelMutation = useMutation({
    mutationFn: (loginId: string) => loginCancel({ loginId }),
    onError: (error) => {
      setPhase({ kind: "settled", ok: false, message: errorMessage(error) });
    },
    onSettled: () => {
      void refetchStatus();
    },
  });

  const logoutMutation = useMutation({
    mutationFn: () => logout({}),
    onSuccess: (result) => {
      setPhase({
        kind: "settled",
        ok: result.ok,
        message: result.message ?? (result.ok ? "Logged out" : "Log out failed"),
      });
    },
    onError: (error) => {
      setPhase({ kind: "settled", ok: false, message: errorMessage(error) });
    },
    onSettled: () => {
      void refetchStatus();
    },
  });

  const styles = useMemo(() => {
    const compact = layout.compact;
    return {
      screen: {
        flex: 1,
        backgroundColor: theme.colors.surface0,
      } satisfies ViewStyle,
      content: {
        padding: compact ? 16 : 24,
        gap: compact ? 10 : 14,
      } satisfies ViewStyle,
      title: {
        color: theme.colors.foreground,
        fontSize: compact ? 18 : 22,
        fontWeight: "600",
      } satisfies TextStyle,
      body: {
        color: theme.colors.foreground,
        fontSize: compact ? 14 : 15,
      } satisfies TextStyle,
      muted: {
        color: theme.colors.foregroundMuted,
        fontSize: compact ? 12 : 13,
      } satisfies TextStyle,
      danger: {
        color: theme.colors.statusDanger,
        fontSize: compact ? 13 : 14,
      } satisfies TextStyle,
      success: {
        color: theme.colors.statusSuccess,
        fontSize: compact ? 13 : 14,
      } satisfies TextStyle,
      card: {
        padding: compact ? 12 : 16,
        gap: compact ? 8 : 12,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
      } satisfies ViewStyle,
      code: {
        color: theme.colors.foreground,
        fontFamily: MONOSPACE_FONT,
        fontSize: compact ? 28 : 36,
        fontWeight: "700",
        letterSpacing: 2,
        textAlign: "center",
      } satisfies TextStyle,
      link: {
        color: theme.colors.accent,
        fontSize: compact ? 13 : 14,
        textDecorationLine: "underline",
      } satisfies TextStyle,
      row: {
        flexDirection: "row",
        flexWrap: "wrap",
        alignItems: "center",
        gap: compact ? 8 : 12,
      } satisfies ViewStyle,
      buttonPrimary: {
        paddingVertical: compact ? 8 : 10,
        paddingHorizontal: compact ? 14 : 18,
        borderRadius: 6,
        backgroundColor: theme.colors.accent,
      } satisfies ViewStyle,
      buttonPrimaryText: {
        color: theme.colors.accentForeground,
        fontSize: compact ? 14 : 15,
        fontWeight: "600",
      } satisfies TextStyle,
      buttonSecondary: {
        paddingVertical: compact ? 8 : 10,
        paddingHorizontal: compact ? 14 : 18,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
      } satisfies ViewStyle,
      buttonSecondaryText: {
        color: theme.colors.foreground,
        fontSize: compact ? 14 : 15,
        fontWeight: "500",
      } satisfies TextStyle,
    };
  }, [theme, layout.compact]);

  const pressedOpacity = useCallback(
    (base: ViewStyle) =>
      ({ pressed }: PressableStateCallbackType): ViewStyle => ({
        ...base,
        opacity: pressed ? 0.7 : 1,
      }),
    [],
  );

  const busy =
    startMutation.isPending ||
    waitMutation.isPending ||
    cancelMutation.isPending ||
    logoutMutation.isPending;

  const openUrl = useCallback((url: string) => {
    Linking.openURL(url).catch((error: unknown) => {
      setPhase((current) =>
        current.kind === "pending"
          ? current
          : { kind: "settled", ok: false, message: `Could not open browser: ${errorMessage(error)}` },
      );
    });
  }, []);

  const renderStatus = () => {
    if (statusQuery.isPending) {
      return (
        <View style={styles.row}>
          <ActivityIndicator color={theme.colors.accent} />
          <Text style={styles.muted}>Checking Grok CLI…</Text>
        </View>
      );
    }
    if (statusQuery.isError) {
      return (
        <View style={styles.card}>
          <Text style={styles.danger}>Could not read login status</Text>
          <Text style={styles.muted}>{errorMessage(statusQuery.error)}</Text>
          <View style={styles.row}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Retry status check"
              onPress={() => void statusQuery.refetch()}
              style={pressedOpacity(styles.buttonSecondary)}
            >
              <Text style={styles.buttonSecondaryText}>Retry</Text>
            </Pressable>
          </View>
        </View>
      );
    }

    const data = statusQuery.data;

    if (!data.binaryFound) {
      return (
        <View style={styles.card}>
          <Text style={styles.body}>Grok CLI not found on this host</Text>
          <Text style={styles.muted}>
            Install the Grok CLI on {host.label} so Paseo can start it.
          </Text>
        </View>
      );
    }

    if (data.loggedIn) {
      const expiryLine =
        data.expiresAt !== undefined
          ? `${data.expired ? "Token expired" : "Token expires"} ${formatExpiry(data.expiresAt)}`
          : "Expiry not recorded";
      return (
        <View style={styles.card}>
          <Text style={styles.body}>Logged in as {data.email ?? "unknown account"}</Text>
          <Text style={styles.muted}>Account usage appears in Paseo's built-in usage view.</Text>
          <Text style={data.expired ? styles.danger : styles.muted}>{expiryLine}</Text>
          {data.expired ? (
            <Text style={styles.muted}>Grok refreshes the token on its own when it next runs.</Text>
          ) : null}
          <View style={styles.row}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Log out of Grok"
              disabled={busy}
              onPress={() => logoutMutation.mutate()}
              style={pressedOpacity({ ...styles.buttonSecondary, opacity: busy ? 0.5 : 1 })}
            >
              <Text style={styles.buttonSecondaryText}>Log out</Text>
            </Pressable>
            {logoutMutation.isPending ? <ActivityIndicator color={theme.colors.accent} /> : null}
          </View>
        </View>
      );
    }

    if (phase.kind === "pending") {
      return (
        <View style={styles.card}>
          <Text style={styles.body}>Enter this code in your browser</Text>
          <Text style={styles.code} selectable accessibilityLabel={`Device code ${phase.code}`}>
            {phase.code}
          </Text>
          <Pressable
            accessibilityRole="link"
            accessibilityLabel="Open the Grok sign-in page"
            onPress={() => openUrl(phase.url)}
          >
            <Text style={styles.link} selectable>
              {phase.url}
            </Text>
          </Pressable>
          <View style={styles.row}>
            <ActivityIndicator color={theme.colors.accent} />
            <Text style={styles.muted}>Waiting for approval…</Text>
          </View>
          <View style={styles.row}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Cancel sign-in"
              disabled={cancelMutation.isPending}
              onPress={() => cancelMutation.mutate(phase.loginId)}
              style={pressedOpacity({
                ...styles.buttonSecondary,
                opacity: cancelMutation.isPending ? 0.5 : 1,
              })}
            >
              <Text style={styles.buttonSecondaryText}>Cancel</Text>
            </Pressable>
          </View>
        </View>
      );
    }

    const startDisabled = busy || data.loginInProgress;
    return (
      <View style={styles.card}>
        <Text style={styles.body}>Not logged in</Text>
        {data.loginInProgress ? (
          <Text style={styles.muted}>
            A device login is already waiting for approval on this host.
          </Text>
        ) : null}
        <View style={styles.row}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Sign in with device code"
            disabled={startDisabled}
            onPress={() => startMutation.mutate()}
            style={pressedOpacity({ ...styles.buttonPrimary, opacity: startDisabled ? 0.5 : 1 })}
          >
            <Text style={styles.buttonPrimaryText}>Sign in with device code</Text>
          </Pressable>
          {startMutation.isPending ? <ActivityIndicator color={theme.colors.accent} /> : null}
        </View>
      </View>
    );
  };

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      <Text style={styles.title} accessibilityRole="header">
        Grok login
      </Text>
      <Text style={styles.muted}>Signs in the Grok CLI on {host.label}.</Text>
      {renderStatus()}
      {phase.kind === "settled" ? (
        <Text style={phase.ok ? styles.success : styles.danger}>{phase.message}</Text>
      ) : null}
    </ScrollView>
  );
}
