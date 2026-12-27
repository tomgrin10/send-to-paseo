import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/react-native";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import React, { useState } from "react";
import { Pressable, Switch, Text, TextInput, View } from "react-native";
import {
  NEW_AGENT_TARGET,
  REPLY_MODE_LABELS,
  completeSlack,
  getSlack,
  slackAppHeld,
  slackAppNames,
  slackSetupOpen,
  updateSlack,
  type SlackConnection,
  type SlackReplyMode,
} from "../shared/slack";
import { menuThere, type SlackVia } from "../shared/slack-plugin";
import { appPages } from "../shared/slack-setup/index.mjs";
import { ExternalLink } from "@getpaseo/plugin/client/ui";
import { ago } from "../shared/overview";
import { SlackSetup } from "./slack-setup";
import { tint } from "./theme";

/**
 * The Slack section of the settings screen: the setup (`slack-setup.tsx`) until it's connected, then on/off, connection
 * status, who owns the shortcut, the defaults the modal starts from and skip-the-modal.
 * When Slack for Paseo has the message menu, the same defaults apply and nothing here needs setting up; an app of this
 * plugin's own that is still connected moves down to a row of its own, to be turned off.
 * Drawn with the screen's own styles and controls (passed in), so it looks like the rest of it.
 */

const QUERY_KEY = ["send-to-paseo", "slack"];

type Styles = {
  card: object; heading: object; body: object; muted: object; mono: object; row: object; wrapRow: object; input: object;
  tokenBox: object; primary: object; primaryText: object; danger: object; selectedRow: object; choiceRow: object;
};
export interface SlackSectionProps<S extends Styles> {
  hostId: string;
  theme: PluginTheme;
  compact: boolean;
  styles: S;
  Button: (props: { label: string; onPress: () => void; styles: S; primary?: boolean; disabled?: boolean }) => React.ReactElement;
  Choice: (props: { on: boolean; styles: S; children: React.ReactNode }) => React.ReactElement;
}

/** On the web and desktop an on switch's knob has its own prop; without it React Native Web draws it teal. */
const webThumb = (color: string) => ({ activeThumbColor: color }) as object;

function connectionText(connection: SlackConnection, enabled: boolean, team: string | null): string {
  if (!enabled) return "Off";
  switch (connection.state) {
    case "connected":
      return `Connected to ${team ?? "Slack"}`;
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
  if (connection.state === "connected") return connection.popupError === null ? theme.colors.statusSuccess : theme.colors.statusWarning;
  if (connection.state === "error") return theme.colors.statusDanger;
  return theme.colors.statusWarning;
}

/** What Slack for Paseo means for the menu, in a line. `own`: this plugin has an app of its own set up. */
export function viaText(via: SlackVia, own: boolean): string {
  switch (via) {
    case "works":
      return "Works through the plugin Slack for Paseo";
    case "permission":
      return "The plugin Slack for Paseo has the message menu, but its Slack app needs one more permission. Its settings say how.";
    case "not-connected":
      return "The plugin Slack for Paseo has the message menu, but it isn't connected to Slack right now. Its settings say why.";
    case "not-chosen":
      return `The plugin Slack for Paseo can have this menu too${own ? "" : ", so you don't need another Slack app"}. In its settings, choose Send to Paseo for the message menu.`;
    case "not-set-up":
      return `You also have the plugin Slack for Paseo. Set up your Slack app there, and this menu can use it${own ? " too" : " instead of one of its own"}.`;
    case "unknown":
      return "Couldn't ask the plugin Slack for Paseo whether it has this menu. Trying again.";
  }
}

export function SlackSection<S extends Styles>({ hostId, theme, compact, styles, Button, Choice }: SlackSectionProps<S>) {
  const c = theme.colors;
  const toast = useToast();
  const queryClient = useQueryClient();
  const fetchSlack = useRpc(getSlack);
  const update = useRpc(updateSlack);
  const [hintDraft, setHintDraft] = useState<string | null>(null);
  const [showSetup, setShowSetup] = useState<boolean | null>(null);
  const [picking, setPicking] = useState<"project" | "target" | null>(null);

  const query = useQuery({
    queryKey: [...QUERY_KEY, hostId],
    queryFn: () => fetchSlack({ serverId: hostId }),
    // Quick while it connects, so "Connected" shows as soon as it's true.
    refetchInterval: (current) => (current.state.data?.connection.state === "connecting" ? 1_000 : 5_000),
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
  const { config, connection, projects, agents, via } = completeSlack(data);
  const there = menuThere(via);
  const hasTokens = config.appTokenPreview !== null && config.botTokenPreview !== null;
  // While Slack for Paseo has the app, the switch is off, so one press asks for it back.
  const held = slackAppHeld(config, connection);
  const on = config.enabled && !held;
  // Its own app can still be asked for while the menu also comes through Slack for Paseo.
  const ownUsed = !there || on;
  const setupOpen = slackSetupOpen(config, connection, showSetup, via);
  const project = projects.find((entry) => entry.id === config.defaultProjectId) ?? null;
  const newLabel = project === null ? "New agent (choose a project)" : `New agent in ${project.name}`;
  const targetLabel = config.defaultTarget === NEW_AGENT_TARGET
    ? newLabel
    : agents.find((agent) => agent.id === config.defaultTarget)?.label ?? "An agent that's gone (pick another)";

  const radio = (on: boolean, label: string, hint: string | null, onPress: () => void, key?: string) => (
    <Pressable key={key} accessibilityRole="radio" aria-checked={on} accessibilityLabel={label} onPress={onPress} style={on ? styles.selectedRow : styles.choiceRow}>
      <Choice on={on} styles={styles}>
        <Text style={styles.body}>{label}</Text>
        {hint === null ? null : <Text style={styles.muted}>{hint}</Text>}
      </Choice>
    </Pressable>
  );

  const ownSwitch = (label: string) => (
    <Switch
      value={on}
      onValueChange={(enabled) => save.mutate({ enabled })}
      disabled={save.isPending}
      trackColor={{ false: c.surface2, true: c.accent }}
      thumbColor={on ? c.accentForeground : c.foregroundMuted}
      {...webThumb(c.accentForeground)}
      accessibilityLabel={label}
    />
  );
  const dot = (color: string) => <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: color }} />;

  return (
    <View style={styles.card} testID="slack-section">
      <View style={[styles.row, { justifyContent: "space-between" }]}>
        <Text style={styles.heading}>Slack</Text>
        {!hasTokens || there ? null : ownSwitch("Send Slack messages to Paseo")}
      </View>
      <Text style={styles.muted}>
        Send a Slack message to an agent from the message&apos;s ⋯ menu (long-press on a phone). The agent gets the
        message and where to reply. Works without the Chrome extension.
      </Text>
      {via === null ? null : there ? (
        <View testID="slack-via" style={[styles.row, { gap: 8 }]}>
          {dot(via === "works" ? c.statusSuccess : c.statusWarning)}
          <Text style={{ ...styles.body, flex: 1 }}>{viaText(via, hasTokens)}</Text>
        </View>
      ) : <Text testID="slack-via" style={{ ...styles.muted, color: c.foreground }}>{viaText(via, hasTokens)}</Text>}
      {!there || !hasTokens ? null : (
        <View testID="slack-own-app" style={{ ...styles.row, borderTopWidth: 1, borderTopColor: c.border, paddingTop: 10 }}>
          <View style={{ flex: 1, gap: 4 }}>
            <Text style={styles.body}>{held ? "The Slack app you made here" : "Your other Slack app"}, {slackAppNames(config.appName).appName}</Text>
            <Text style={styles.muted}>
              {held ? connection.detail : on
                ? `${connection.token !== null ? "Not connected: one token needs replacing" : connectionText(connection, true, config.teamName).replace(/\.$/, "")}.${connection.state !== "connected" ? "" : " Until you delete it, Slack shows Send to Paseo twice in the menu. Once the new one has worked for you, turn this off and delete the app in Slack."}`
                : "Off. You can delete it in Slack, or turn it on again here."}
            </Text>
            <ExternalLink href={appPages(config.appId).appLevelTokens} accessibilityLabel="Open the app in Slack">
              <Text style={{ ...styles.muted, color: c.foreground, textDecorationLine: "underline" }}>{config.appId === null ? "Your Slack apps" : "Open it in Slack"}</Text>
            </ExternalLink>
          </View>
          {ownSwitch("Keep your other Slack app connected")}
        </View>
      )}
      {!hasTokens || there ? null : (
        <View style={[styles.row, { gap: 8 }]}>
          {dot(connectionTone(connection, config.enabled || held, theme))}
          <Text style={{ ...styles.body, flex: 1, color: config.enabled && connection.state === "error" ? c.statusDanger : c.foreground }}>
            {connection.token !== null && config.enabled ? "Not connected: one token needs replacing" : connectionText(connection, config.enabled || held, config.teamName)}
          </Text>
          {connection.token !== null ? null : (
            <Pressable accessibilityRole="button" aria-expanded={setupOpen} onPress={() => setShowSetup(!setupOpen)} hitSlop={8}>
              <Text style={{ ...styles.muted, textDecorationLine: "underline" }}>{setupOpen ? "Hide setup" : "Setup"}</Text>
            </Pressable>
          )}
        </View>
      )}
      {!hasTokens || there || connection.popupError === null ? null : (
        <Text accessibilityRole="alert" style={{ ...styles.muted, color: c.foreground }}>
          <Text style={{ color: c.statusWarning, fontWeight: "600" }}>Slack wouldn&apos;t open the last pop-up</Text>
          {` (${connection.popupError}). Check that both tokens come from the same Slack app, "${slackAppNames(config.appName).appName}". If they don't, replace them below.`}
        </Text>
      )}
      {setupOpen ? (
        <SlackSetup
          hostId={hostId}
          theme={theme}
          compact={compact}
          styles={styles}
          config={config}
          connection={connection}
          onSaved={() => void queryClient.invalidateQueries({ queryKey: QUERY_KEY })}
          saveName={(appName) => save.mutate({ appName })}
          removeToken={(box) => save.mutate({ removeToken: box })}
        />
      ) : null}

      {config.pendingClaim === null || !ownUsed ? null : (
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

      {!hasTokens && !there ? null : <>
      {config.ownerUserId === null || !ownUsed ? null : (
        <View style={{ ...styles.row, borderTopWidth: 1, borderTopColor: c.border, paddingTop: 10, flexWrap: "wrap" }}>
          <View style={{ flex: 1, gap: 2, minWidth: 176 }}>
            <Text style={styles.body}>Owner</Text>
            <Text style={config.ownerName === null ? styles.mono : styles.muted}>
              {`${config.ownerName ?? config.ownerUserId}${(config.ownerTeamDomain ?? config.ownerTeamId) === null ? "" : ` in ${config.ownerTeamDomain ?? config.ownerTeamId}`}`}
            </Text>
          </View>
          <Button label="Reset owner" styles={styles} onPress={() => save.mutate({ resetOwner: true })} />
        </View>
      )}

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
        <Text style={styles.muted}>Each one gets its own new worktree. The pop-up starts on this project; you can pick another for each message.</Text>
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
        <Text style={styles.muted}>The pop-up starts here; you can pick another agent for each message.</Text>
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
          <Text style={styles.body}>Skip the pop-up</Text>
          <Text style={styles.muted}>One click: the shortcut sends straight to the default above, with the default reply and no instruction.</Text>
        </View>
        <Switch
          value={config.skipModal}
          onValueChange={(skipModal) => save.mutate({ skipModal })}
          disabled={save.isPending}
          trackColor={{ false: c.surface2, true: c.accent }}
          thumbColor={config.skipModal ? c.accentForeground : c.foregroundMuted}
          {...webThumb(c.accentForeground)}
          accessibilityLabel="Skip the pop-up"
        />
      </View>
      </>}
    </View>
  );
}
