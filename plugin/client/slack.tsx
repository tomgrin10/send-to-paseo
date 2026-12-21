import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { copyText, useToast } from "@getpaseo/plugin/client/react-native";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import React, { useState } from "react";
import { Pressable, Switch, Text, TextInput, View } from "react-native";
import {
  NEW_AGENT_TARGET,
  REPLY_MODE_LABELS,
  slackManifestText,
  SLACK_SETUP_STEPS,
  getSlack,
  slackTokenProblem,
  updateSlack,
  type SlackConnection,
  type SlackReplyMode,
} from "../shared/slack";
import { ago } from "../shared/overview";
import { tabular, tint } from "./theme";

/**
 * The Slack section of the settings screen: on/off, the two tokens (previews only), connection status, who owns the
 * shortcut, the defaults the modal starts from, skip-the-modal, and the manifest with the four setup steps.
 * Drawn with the screen's own styles and controls (passed in), so it looks like the rest of it.
 */

const QUERY_KEY = ["send-to-paseo", "slack"];

type Styles = {
  card: object; heading: object; body: object; muted: object; mono: object; row: object; wrapRow: object; input: object;
  tokenBox: object; danger: object; selectedRow: object; choiceRow: object;
};
export interface SlackSectionProps<S extends Styles> {
  hostId: string;
  theme: PluginTheme;
  compact: boolean;
  styles: S;
  Button: (props: { label: string; onPress: () => void; styles: S; primary?: boolean; disabled?: boolean }) => React.ReactElement;
  Choice: (props: { on: boolean; styles: S; children: React.ReactNode }) => React.ReactElement;
}

function connectionText(connection: SlackConnection, enabled: boolean): string {
  if (!enabled) return "Off";
  switch (connection.state) {
    case "connected":
      return "Connected to Slack";
    case "connecting":
      return connection.detail ?? "Connecting to Slack…";
    case "error":
      return connection.detail ?? "Can't connect to Slack";
    case "off":
      return connection.detail ?? "Not connected";
  }
}

function connectionTone(connection: SlackConnection, enabled: boolean, theme: PluginTheme): string {
  if (!enabled) return theme.colors.foregroundMuted;
  if (connection.state === "connected") return theme.colors.statusSuccess;
  if (connection.state === "error") return theme.colors.statusDanger;
  return theme.colors.statusWarning;
}

function Step({ n, children, theme }: { n: number; children: React.ReactNode; theme: PluginTheme }) {
  const c = theme.colors;
  return (
    <View style={{ flexDirection: "row", gap: 10 }}>
      <View style={{ width: 22, height: 22, borderRadius: 11, alignItems: "center", justifyContent: "center", backgroundColor: c.surface2 }}>
        <Text style={{ color: c.foreground, fontSize: 12, fontWeight: "600", ...tabular }}>{n}</Text>
      </View>
      <View style={{ flex: 1, gap: 8, paddingTop: 2 }}>{children}</View>
    </View>
  );
}

export function SlackSection<S extends Styles>({ hostId, theme, compact, styles, Button, Choice }: SlackSectionProps<S>) {
  const c = theme.colors;
  const toast = useToast();
  const queryClient = useQueryClient();
  const fetchSlack = useRpc(getSlack);
  const update = useRpc(updateSlack);
  const [appDraft, setAppDraft] = useState("");
  const [botDraft, setBotDraft] = useState("");
  const [hintDraft, setHintDraft] = useState<string | null>(null);
  const [nameDraft, setNameDraft] = useState<string | null>(null);
  const [showSetup, setShowSetup] = useState<boolean | null>(null);
  const [picking, setPicking] = useState<"project" | "target" | null>(null);

  const query = useQuery({
    queryKey: [...QUERY_KEY, hostId],
    queryFn: () => fetchSlack({ serverId: hostId }),
    refetchInterval: 5_000,
  });
  const save = useMutation({
    mutationFn: async (patch: Omit<Parameters<typeof update>[0], "serverId">) => update({ serverId: hostId, ...patch }),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: QUERY_KEY }),
    onError: (error: unknown) => toast.error(error instanceof Error ? error.message : String(error)),
  });

  const data = query.data;
  if (data === undefined) {
    return (
      <View style={styles.card}>
        <Text style={styles.heading}>Slack</Text>
        <Text style={styles.muted}>{query.isError ? "Slack settings unavailable." : "Loading…"}</Text>
      </View>
    );
  }
  const { config, connection, projects, agents } = data;
  const hasTokens = config.appTokenPreview !== null && config.botTokenPreview !== null;
  const setupOpen = showSetup ?? !hasTokens;
  const project = projects.find((entry) => entry.id === config.defaultProjectId) ?? null;
  const newLabel = project === null ? "New agent (choose a project)" : `New agent in ${project.name}`;
  const targetLabel = config.defaultTarget === NEW_AGENT_TARGET
    ? newLabel
    : agents.find((agent) => agent.id === config.defaultTarget)?.label ?? "An agent that's gone (pick another)";

  const appName = nameDraft ?? config.appName;
  const manifestText = slackManifestText(appName);

  async function onCopyManifest() {
    try {
      if (nameDraft !== null && nameDraft !== config.appName) save.mutate({ appName: nameDraft });
      await copyText(manifestText);
      toast.show("Manifest copied", { variant: "success" });
    } catch {
      toast.error("Copy is unavailable here; select the manifest text instead.");
    }
  }

  function saveToken(kind: "app" | "bot", value: string) {
    const problem = slackTokenProblem(kind, value);
    if (problem !== null) return toast.error(problem);
    save.mutate(kind === "app" ? { appToken: value } : { botToken: value }, {
      onSuccess: () => {
        if (kind === "app") setAppDraft(""); else setBotDraft("");
        toast.show(kind === "app" ? "App-level token saved" : "Bot token saved", { variant: "success" });
      },
    });
  }

  const tokenRow = (kind: "app" | "bot") => {
    const preview = kind === "app" ? config.appTokenPreview : config.botTokenPreview;
    const draft = kind === "app" ? appDraft : botDraft;
    const setDraft = kind === "app" ? setAppDraft : setBotDraft;
    return (
      <View style={{ gap: 6 }}>
        <Text style={styles.body}>{kind === "app" ? "App-level token" : "Bot token"}</Text>
        <View style={[styles.row, { flexWrap: "wrap" }]}>
          <TextInput
            value={draft}
            onChangeText={setDraft}
            placeholder={preview ?? (kind === "app" ? "xapp-…" : "xoxb-…")}
            placeholderTextColor={c.foregroundMuted}
            secureTextEntry
            autoCapitalize="none"
            autoCorrect={false}
            style={[styles.input, { flex: 1, minWidth: compact ? 160 : 260 }]}
            accessibilityLabel={kind === "app" ? "Slack app-level token" : "Slack bot token"}
          />
          <Button label="Save" styles={styles} primary disabled={draft.trim() === "" || save.isPending} onPress={() => saveToken(kind, draft)} />
          {preview === null ? null : <Button label="Remove" styles={styles} onPress={() => save.mutate(kind === "app" ? { appToken: "" } : { botToken: "" })} />}
        </View>
      </View>
    );
  };

  const radio = (on: boolean, label: string, hint: string | null, onPress: () => void, key?: string) => (
    <Pressable key={key} accessibilityRole="radio" aria-checked={on} accessibilityLabel={label} onPress={onPress} style={on ? styles.selectedRow : styles.choiceRow}>
      <Choice on={on} styles={styles}>
        <Text style={styles.body}>{label}</Text>
        {hint === null ? null : <Text style={styles.muted}>{hint}</Text>}
      </Choice>
    </Pressable>
  );

  return (
    <View style={styles.card}>
      <View style={[styles.row, { justifyContent: "space-between" }]}>
        <Text style={styles.heading}>Slack</Text>
        <Switch
          value={config.enabled}
          onValueChange={(enabled) => save.mutate({ enabled })}
          disabled={save.isPending}
          trackColor={{ false: c.surface2, true: c.accent }}
          thumbColor={config.enabled ? c.accentForeground : c.foregroundMuted}
          accessibilityLabel="Send Slack messages to Paseo"
        />
      </View>
      <Text style={styles.muted}>
        Send a Slack message to an agent from the message&apos;s ⋯ menu (long-press on a phone). The agent gets the
        message and where to reply. Works without the Chrome extension.
      </Text>
      <View style={[styles.row, { gap: 8 }]}>
        <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: connectionTone(connection, config.enabled, theme) }} />
        <Text style={{ ...styles.body, flex: 1, color: config.enabled && connection.state === "error" ? c.statusDanger : c.foreground }}>
          {connectionText(connection, config.enabled)}
        </Text>
      </View>

      <Pressable accessibilityRole="button" aria-expanded={setupOpen} onPress={() => setShowSetup(!setupOpen)} hitSlop={6}>
        <Text style={{ color: c.foreground, fontSize: 12, textDecorationLine: "underline" }}>{setupOpen ? "Hide setup" : "Setup and manifest"}</Text>
      </Pressable>
      {setupOpen ? (
        <View style={{ gap: 12, paddingTop: 4 }}>
          <Step n={1} theme={theme}>
            <Text style={styles.body}>{SLACK_SETUP_STEPS[0]}</Text>
            <View style={{ gap: 4 }}>
              <Text style={styles.body}>Name on the app</Text>
              <View style={[styles.row, { flexWrap: "wrap" }]}>
                <TextInput
                  value={appName}
                  onChangeText={setNameDraft}
                  placeholder="Your name"
                  placeholderTextColor={c.foregroundMuted}
                  autoCorrect={false}
                  maxLength={40}
                  style={[styles.input, { flex: 1, minWidth: compact ? 160 : 220 }]}
                  accessibilityLabel="Name on the Slack app"
                />
                <Button label="Save" styles={styles} disabled={nameDraft === null || nameDraft === config.appName || save.isPending}
                  onPress={() => save.mutate({ appName: nameDraft ?? "" }, { onSuccess: () => setNameDraft(null) })} />
              </View>
              <Text style={styles.muted}>Teammates who make their own app see yours in their message menu too, so the name tells them apart.</Text>
            </View>
            <View style={[styles.tokenBox, { backgroundColor: tint(c.foreground, c) }]}>
              <Text selectable style={[styles.mono, { fontSize: 11, lineHeight: 16 }]}>{manifestText}</Text>
            </View>
            <View style={styles.wrapRow}><Button label="Copy manifest" styles={styles} onPress={() => void onCopyManifest()} /></View>
          </Step>
          <Step n={2} theme={theme}><Text style={styles.body}>{SLACK_SETUP_STEPS[1]}</Text>{tokenRow("bot")}</Step>
          <Step n={3} theme={theme}><Text style={styles.body}>{SLACK_SETUP_STEPS[2]}</Text>{tokenRow("app")}</Step>
          <Step n={4} theme={theme}><Text style={styles.body}>{SLACK_SETUP_STEPS[3]}</Text></Step>
        </View>
      ) : null}

      {config.pendingClaim === null ? null : (
        <View
          accessibilityRole="alert"
          style={{ ...styles.row, flexWrap: "wrap", borderRadius: 8, padding: 10, backgroundColor: tint(c.statusWarning, c) }}
        >
          <View style={{ flex: 1, gap: 2, minWidth: 176 }}>
            <Text style={styles.body}>
              {config.pendingClaim.name ?? config.pendingClaim.userId}
              {(config.pendingClaim.teamDomain ?? config.pendingClaim.teamId) === null ? "" : ` in ${config.pendingClaim.teamDomain ?? config.pendingClaim.teamId}`} wants to use this shortcut
              <Text style={styles.muted}>{` · ${ago(config.pendingClaim.requestedAt)}`}</Text>
            </Text>
            <Text style={styles.muted}>Allow only if it&apos;s you: the owner can start agents on this machine that reply as them.</Text>
          </View>
          <Button label="Deny" styles={styles} disabled={save.isPending} onPress={() => save.mutate({ answerClaim: { userId: config.pendingClaim!.userId, allow: false } })} />
          <Button label="Allow" styles={styles} primary disabled={save.isPending} onPress={() => save.mutate({ answerClaim: { userId: config.pendingClaim!.userId, allow: true } })} />
        </View>
      )}

      <View style={{ ...styles.row, borderTopWidth: 1, borderTopColor: c.border, paddingTop: 10, flexWrap: "wrap" }}>
        <View style={{ flex: 1, gap: 2, minWidth: 176 }}>
          <Text style={styles.body}>Owner</Text>
          <Text style={config.ownerUserId === null ? styles.muted : config.ownerName === null ? styles.mono : styles.muted}>
            {config.ownerUserId === null
              ? "Nobody yet. Use the shortcut in Slack, press Use as me, then Allow here. Until then it sends nothing."
              : `${config.ownerName ?? config.ownerUserId}${(config.ownerTeamDomain ?? config.ownerTeamId) === null ? "" : ` in ${config.ownerTeamDomain ?? config.ownerTeamId}`}`}
          </Text>
        </View>
        {config.ownerUserId === null ? null : <Button label="Reset owner" styles={styles} onPress={() => save.mutate({ resetOwner: true })} />}
      </View>

      <View style={{ gap: 4, borderTopWidth: 1, borderTopColor: c.border, paddingTop: 10 }}>
        <View style={[styles.row, { justifyContent: "space-between" }]}>
          <View style={{ flex: 1, gap: 2 }}>
            <Text style={styles.body}>New agents start in</Text>
            <Text style={project === null ? { ...styles.muted, color: c.statusWarning } : styles.muted}>{project?.name ?? "No project chosen yet"}</Text>
          </View>
          <Button label={picking === "project" ? "Done" : "Change"} styles={styles} onPress={() => setPicking(picking === "project" ? null : "project")} />
        </View>
        {picking === "project"
          ? projects.length === 0
            ? <Text style={styles.muted}>No projects in Paseo yet.</Text>
            : projects.map((entry) => radio(entry.id === config.defaultProjectId, entry.name, null, () => save.mutate({ defaultProjectId: entry.id }), entry.id))
          : null}
        <Text style={styles.muted}>Each one gets its own new worktree. The modal starts on this project; you can pick another for each message.</Text>
      </View>

      <View style={{ gap: 4, borderTopWidth: 1, borderTopColor: c.border, paddingTop: 10 }}>
        <View style={[styles.row, { justifyContent: "space-between" }]}>
          <View style={{ flex: 1, gap: 2 }}>
            <Text style={styles.body}>Send to</Text>
            <Text style={styles.muted}>{targetLabel}</Text>
          </View>
          <Button label={picking === "target" ? "Done" : "Change"} styles={styles} onPress={() => setPicking(picking === "target" ? null : "target")} />
        </View>
        {picking === "target" ? (
          <>
            {radio(config.defaultTarget === NEW_AGENT_TARGET, newLabel, null, () => save.mutate({ defaultTarget: NEW_AGENT_TARGET }), NEW_AGENT_TARGET)}
            {agents.map((agent) => radio(config.defaultTarget === agent.id, agent.label, null, () => save.mutate({ defaultTarget: agent.id }), agent.id))}
          </>
        ) : null}
        <Text style={styles.muted}>The modal starts here; you can pick another agent for each message.</Text>
      </View>

      <View style={{ gap: 2, borderTopWidth: 1, borderTopColor: c.border, paddingTop: 10 }}>
        <Text style={styles.body}>Reply</Text>
        {(Object.keys(REPLY_MODE_LABELS) as SlackReplyMode[]).map((mode) =>
          radio(config.replyMode === mode, REPLY_MODE_LABELS[mode], null, () => save.mutate({ replyMode: mode }), mode),
        )}
        <Text style={styles.muted}>The agent replies with your own Slack tools, so a reply comes from you, not a bot.</Text>
        <View style={{ gap: 4, marginTop: 6 }}>
          <Text style={styles.body}>How agents post to Slack</Text>
          <View style={[styles.row, { flexWrap: "wrap" }]}>
            <TextInput
              value={hintDraft ?? config.postHint}
              onChangeText={setHintDraft}
              placeholder="e.g. the acme-slack CLI: acme-slack send (drafts: acme-slack draft)"
              placeholderTextColor={c.foregroundMuted}
              autoCapitalize="none"
              autoCorrect={false}
              maxLength={300}
              style={[styles.input, { flex: 1, minWidth: compact ? 160 : 260 }]}
              accessibilityLabel="How agents post to Slack"
            />
            <Button label="Save" styles={styles} disabled={hintDraft === null || hintDraft === config.postHint || save.isPending}
              onPress={() => save.mutate({ postHint: hintDraft ?? "" }, { onSuccess: () => setHintDraft(null) })} />
          </View>
          <Text style={styles.muted}>Optional. Empty: agents use slack_send_message, looking it up if it isn&apos;t loaded. Fill it in only if they reach Slack another way.</Text>
        </View>
      </View>

      <View style={{ ...styles.row, borderTopWidth: 1, borderTopColor: c.border, paddingTop: 10 }}>
        <View style={{ flex: 1, gap: 2 }}>
          <Text style={styles.body}>Skip the modal</Text>
          <Text style={styles.muted}>One click: the shortcut sends straight to the default above, with the default reply and no instruction.</Text>
        </View>
        <Switch
          value={config.skipModal}
          onValueChange={(skipModal) => save.mutate({ skipModal })}
          disabled={save.isPending}
          trackColor={{ false: c.surface2, true: c.accent }}
          thumbColor={config.skipModal ? c.accentForeground : c.foregroundMuted}
          accessibilityLabel="Skip the modal"
        />
      </View>
    </View>
  );
}
