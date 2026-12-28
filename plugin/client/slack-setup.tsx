import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { copyText, useToast } from "@getpaseo/plugin/client/react-native";
import { ExternalLink, Icon } from "@getpaseo/plugin/client/ui";
import React, { useRef, useState } from "react";
import { ActivityIndicator, Pressable, Text, TextInput, View } from "react-native";
import { BASE_NAME, pasteFailure, pasteSlackToken, slackCreateUrl, slackIconOffered, slackManifestText, slackSetupSteps, SLACK_ICON_URL, type SlackConfig, type SlackConnection, type SlackTokenBox } from "../shared/slack";
import { appPages, explainSlackError, nameNote, noNameAsk, readToken, slackName } from "../shared/slack-setup/index.mjs";
import { SLACK_APP_ICON } from "./slack-app-icon";
import { tabular, tint } from "./theme";

/**
 * Setting up the Slack app: create it from a filled-in link, then paste two tokens. Each one is checked with Slack as
 * it's pasted, whichever box it lands in, and the second good one connects. No Save button and no address to copy.
 *
 * A pasted token lives only in its box and the one call that carries it: a plain async call, not a mutation, because
 * React Query keeps a mutation's variables. The box is emptied as soon as Slack has answered.
 */

type Styles = { body: object; muted: object; mono: object; row: object; input: object; tokenBox: object; primary: object; primaryText: object };
type BoxState = { text: string; checking: boolean; trouble: { problem: string; fix: string; retry: boolean } | null };
/** What to ask when Create is pressed without a name. */
const ASK = noNameAsk(BASE_NAME);
const EMPTY: BoxState = { text: "", checking: false, trouble: null };
/** Characters arriving at once: a paste (or a password manager), not typing. */
const PASTE = 12;

const BOXES = {
  app: { name: "App-level token", hint: "xapp-…", where: "On Basic Information, under App-Level Tokens, generate a token with the scope connections:write, then copy it.", link: "Open Basic Information" },
  bot: { name: "Bot token", hint: "xoxb-…", where: "On OAuth & Permissions, press Install to Workspace, then Allow, and copy the Bot User OAuth Token.", link: "Open OAuth & Permissions" },
} as const;

/** One step. `open`: its content shows; a finished one is a single line that can be opened again. */
function Step({ n, done, open, onToggle, title, children, theme, styles }: { n: number; done: boolean; open: boolean; onToggle?: () => void; title: string; children: React.ReactNode; theme: PluginTheme; styles: Styles }) {
  const c = theme.colors;
  return (
    <View style={{ flexDirection: "row", gap: 10 }}>
      <View style={{ width: 22, height: 22, borderRadius: 11, alignItems: "center", justifyContent: "center", backgroundColor: done ? c.statusSuccess : c.surface2 }}>
        <Text style={{ color: done ? c.surface0 : c.foreground, fontSize: 12, fontWeight: "600", ...tabular }}>{done ? "✓" : n}</Text>
      </View>
      <View style={{ flex: 1, minWidth: 0, gap: 8, paddingTop: 2 }}>
        <View style={[styles.row, { justifyContent: "space-between" }]}>
          <Text style={{ ...styles.body, flex: 1, fontWeight: "600" }}>{title}</Text>
          {onToggle === undefined ? null : <TextButton inRow label={open ? "Hide" : "Show"} accessibilityLabel={`${open ? "Hide" : "Show"}: ${title}`} onPress={onToggle} styles={styles} />}
        </View>
        {open ? children : null}
      </View>
    </View>
  );
}

function TextButton({ label, accessibilityLabel, onPress, styles, inRow = false }: { inRow?: boolean; label: string; accessibilityLabel?: string; onPress: () => void; styles: Styles }) {
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={accessibilityLabel ?? label} hitSlop={8} onPress={onPress} style={{ alignSelf: inRow ? "center" : "flex-start" }}>
      <Text style={{ ...styles.muted, textDecorationLine: "underline" }}>{label}</Text>
    </Pressable>
  );
}

/**
 * Notices a press on a link inside without taking part in it: the mouse button's release on the web, a touch on a phone.
 * Not `onClick`: the link stops its click from coming this far. If neither gets here, the icon waits for the first token.
 */
const passingPress = (seen: () => void) => ({ onMouseUp: seen, onTouchEnd: seen }) as object;

function Link({ href, label, styles }: { href: string; label: string; styles: Styles }) {
  return <ExternalLink href={href} accessibilityLabel={label}><Text style={{ ...styles.body, textDecorationLine: "underline" }}>{label}</Text></ExternalLink>;
}

export function SlackSetup({ hostId, theme, compact, styles, config, connection, onSaved, saveName, removeToken }: {
  hostId: string;
  theme: PluginTheme;
  compact: boolean;
  styles: Styles;
  config: SlackConfig;
  connection: SlackConnection;
  onSaved: () => void;
  saveName: (name: string) => void;
  removeToken: (box: SlackTokenBox) => void;
}) {
  const c = theme.colors;
  const toast = useToast();
  const send = useRpc(pasteSlackToken);
  const [name, setName] = useState<string | null>(null);
  const [showManifest, setShowManifest] = useState(false);
  const [pressedCreate, setPressedCreate] = useState(false);
  const [asking, setAsking] = useState(false);
  const nameField = useRef<TextInput>(null);
  const [boxes, setBoxes] = useState<Record<SlackTokenBox, BoxState>>({ app: EMPTY, bot: EMPTY });
  const [shown, setShown] = useState<Partial<Record<"create" | "tokens" | "use", boolean>>>({});
  const [replacing, setReplacing] = useState<SlackTokenBox | null>(null);
  const calls = useRef({ app: 0, bot: 0 });
  const owner = name ?? config.appName;
  const pages = appPages(config.appId);
  const steps = slackSetupSteps(config, connection);
  // Without a name Slack takes, Create asks first; never for an app that is already made.
  const nameless = !steps.created && !slackName(owner);
  const note = nameNote(BASE_NAME, owner);
  const saved = { app: config.appTokenPreview, bot: config.botTokenPreview };

  const set = (box: SlackTokenBox, next: Partial<BoxState>) => setBoxes((all) => ({ ...all, [box]: { ...all[box], ...next } }));

  async function check(box: SlackTokenBox, text: string) {
    if (text.trim() === "") return;
    const { kind } = readToken(text);
    const wrong = kind === "unknown" ? "not_a_token" : kind === "user" ? "user_token" : kind === "config" ? "config_token" : null;
    // Not one of the two tokens: say so here, without sending it anywhere.
    if (wrong !== null) return set(box, { text: "", trouble: { ...explainSlackError(wrong, box), retry: false } });
    // A token in the wrong box moves to its own.
    const home = kind as SlackTokenBox;
    if (home !== box) set(box, EMPTY);
    set(home, { text, checking: true, trouble: null });
    const call = ++calls.current[home];
    try {
      const result = await send({ serverId: hostId, box: home, text });
      if (call !== calls.current[home]) return;
      set(home, { text: result.trouble?.retry ? text : "", checking: false, trouble: result.trouble });
      if (result.saved !== null) setReplacing(null);
      onSaved();
    } catch (error) {
      if (call !== calls.current[home]) return;
      const trouble = pasteFailure(error);
      set(home, { text: trouble.retry ? text : "", checking: false, trouble });
    }
  }

  const box = (kind: SlackTokenBox) => {
    const state = boxes[kind];
    const copy = BOXES[kind];
    const lost = connection.token === kind && state.trouble === null && !state.checking;
    const good = saved[kind] !== null && !lost && state.trouble === null && !state.checking;
    // A token that works is one line; Replace opens its box again.
    if (good && replacing !== kind) {
      return (
        <View style={[styles.row, { flexWrap: "wrap" }]}>
          <Text style={{ ...styles.body, flex: 1, minWidth: 120 }}>{copy.name}</Text>
          <Text style={{ ...styles.muted, color: c.statusSuccess }}>✓ Works</Text>
          <TextButton inRow label="Replace" accessibilityLabel={`Replace the ${copy.name.toLowerCase()}`} onPress={() => setReplacing(kind)} styles={styles} />
        </View>
      );
    }
    return (
      <View style={{ gap: 6 }}>
        <View style={[styles.row, { justifyContent: "space-between", flexWrap: "wrap" }]}>
          <Text style={styles.body}>{copy.name}</Text>
          {/* Until the app's id is known this can only open the list of apps, so it says so. */}
          <Link href={kind === "app" ? pages.appLevelTokens : pages.oauth} label={config.appId === null ? "Your Slack apps" : copy.link} styles={styles} />
        </View>
        <Text style={styles.muted}>{copy.where}</Text>
        <View style={[styles.row, { flexWrap: "wrap" }]}>
          <TextInput
            value={state.text}
            editable={!state.checking}
            onChangeText={(text) => {
              set(kind, { text, trouble: null });
              if (text.length - state.text.length >= PASTE) void check(kind, text);
            }}
            onSubmitEditing={() => void check(kind, state.text)}
            onBlur={() => { if (!state.checking && state.trouble === null) void check(kind, state.text); }}
            placeholder={saved[kind] ?? `Paste ${copy.hint}`}
            placeholderTextColor={c.foregroundMuted}
            secureTextEntry
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect={false}
            style={[styles.input, { flex: 1, minWidth: compact ? 160 : 260 }, state.trouble !== null || lost ? { borderColor: c.statusDanger } : null]}
            accessibilityLabel={`Slack ${copy.name.toLowerCase()}`}
          />
          {saved[kind] === null ? null : <TextButton inRow label="Remove" accessibilityLabel={`Remove the ${copy.name.toLowerCase()}`} onPress={() => { setReplacing(null); removeToken(kind); }} styles={styles} />}
        </View>
        <View accessibilityLiveRegion="polite">
          {state.checking ? <View style={[styles.row, { gap: 6 }]}><ActivityIndicator size="small" color={c.foregroundMuted} /><Text style={styles.muted}>Checking with Slack</Text></View> : null}
          {state.trouble === null ? null : (
            <Text style={{ ...styles.muted, color: c.foreground }}>
              <Text style={{ color: c.statusDanger, fontWeight: "600" }}>{state.trouble.problem}</Text>{` ${state.trouble.fix}`}
            </Text>
          )}
          {lost ? <Text style={{ ...styles.muted, color: c.statusDanger }}>{connection.detail}</Text> : null}
          {state.trouble?.retry ? <TextButton label="Try again" onPress={() => void check(kind, state.text)} styles={styles} /> : null}
        </View>
      </View>
    );
  };

  // Creating and pasting go together (nothing tells us the app was made until a token arrives); finished steps fold.
  const step = (id: "create" | "tokens" | "use", done: boolean, ready: boolean) => ({
    done,
    // A pop-up Slack wouldn't open: the tokens are what to check.
    open: shown[id] ?? ((!done && ready) || (id === "tokens" && connection.popupError !== null)),
    ...(done ? { onToggle: () => setShown((all) => ({ ...all, [id]: !(all[id] ?? (id === "tokens" && connection.popupError !== null)) })) } : {}),
    theme,
    styles,
  });
  // A token Slack stopped accepting: only its box, nothing to look for.
  const lost = connection.token;
  return (
    <View style={{ gap: 14, paddingTop: 6 }}>
      <Step n={1} title="Create your Slack app" {...step("create", steps.created, true)}>
        <View style={{ gap: 4 }}>
          <Text style={styles.muted}>Name on the app</Text>
          <View style={styles.row}>
            <Text style={styles.body}>{`${BASE_NAME} (`}</Text>
            <TextInput
              ref={nameField}
              value={owner}
              onChangeText={setName}
              onBlur={() => { if (name !== null && name !== config.appName) saveName(name); }}
              placeholder="Your name"
              placeholderTextColor={c.foregroundMuted}
              autoCorrect={false}
              maxLength={40}
              style={[styles.input, { flex: 1, maxWidth: 220 }]}
              accessibilityLabel="Name on the Slack app"
            />
            <Text style={styles.body}>)</Text>
          </View>
          {note === null ? null : <Text accessibilityLiveRegion="polite" style={styles.muted}>{note}</Text>}
        </View>
        {nameless && asking ? (
          <View accessibilityLiveRegion="polite" style={{ borderWidth: 1, borderColor: c.border, borderRadius: 6, padding: 12, gap: 10 }}>
            <View style={{ gap: 2 }}>
              <Text style={{ ...styles.body, fontWeight: "600" }}>{ASK.title}</Text>
              <Text style={styles.muted}>{ASK.why}</Text>
            </View>
            <View style={[styles.row, { flexWrap: "wrap", columnGap: 16, rowGap: 10 }]}>
              <Pressable accessibilityRole="button" accessibilityLabel={ASK.back} onPress={() => { setAsking(false); nameField.current?.focus(); }}>
                <View style={styles.primary}><Text style={styles.primaryText}>{ASK.back}</Text></View>
              </Pressable>
              {/* The question goes a moment later: a phone opens the link only after the touch has ended. */}
              <View {...passingPress(() => { setPressedCreate(true); setTimeout(() => setAsking(false), 600); })}>
                <Link href={slackCreateUrl(owner)} label={ASK.create} styles={styles} />
              </View>
            </View>
          </View>
        ) : (
          <View style={{ flexDirection: "row" }}>
            {nameless ? (
              <Pressable accessibilityRole="button" accessibilityLabel="Create your Slack app" onPress={() => setAsking(true)}>
                <View style={styles.primary}><Text style={styles.primaryText}>Create your Slack app ↗</Text></View>
              </Pressable>
            ) : (
              // A real link, so it still works, or can be copied, where a script may not open a page. The press only passes by.
              <View {...passingPress(() => setPressedCreate(true))}>
                <ExternalLink href={slackCreateUrl(owner)} accessibilityLabel="Create your Slack app">
                  <View style={styles.primary}><Text style={styles.primaryText}>Create your Slack app ↗</Text></View>
                </ExternalLink>
              </View>
            )}
          </View>
        )}
        <Text style={styles.muted}>Slack opens with everything filled in. Pick your workspace, then press Next and Create.</Text>
        <TextButton label={showManifest ? "Hide the manifest" : "Copy the manifest instead"} onPress={() => setShowManifest(!showManifest)} styles={styles} />
        {showManifest ? (
          <View style={{ gap: 8 }}>
            <View style={[styles.tokenBox, { backgroundColor: tint(c.foreground, c) }]}>
              <Text selectable style={[styles.mono, { fontSize: 11, lineHeight: 16 }]}>{slackManifestText(owner)}</Text>
            </View>
            <TextButton
              label="Copy manifest"
              styles={styles}
              onPress={() => void copyText(slackManifestText(owner)).then(
                () => { setPressedCreate(true); toast.show("Manifest copied", { variant: "success" }); },
                () => toast.error("Copy is unavailable here; select the manifest text instead."),
              )}
            />
          </View>
        ) : null}
      </Step>
      {/* Also there when the first step is opened again later. */}
      {slackIconOffered(steps, connection, pressedCreate) || (steps.used && shown.create === true) ? (
        <View style={{ flexDirection: "row", gap: 12, paddingLeft: 32 }}>
          {/* Rounded as Slack will show it; the file itself is square. */}
          <View style={{ width: 44, height: 44, borderRadius: 10, overflow: "hidden" }}>
            <Icon icon={SLACK_APP_ICON} size={44} color={c.foreground} />
          </View>
          <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
            <Text style={styles.body}>Give it an icon (optional)</Text>
            <Text style={styles.muted}>Open the icon and save it. Then add it in Slack, on Basic Information under Display Information.</Text>
            <View style={[styles.row, { flexWrap: "wrap", columnGap: 16 }]}>
              <Link href={SLACK_ICON_URL} label="Open the icon" styles={styles} />
              <Link href={pages.appLevelTokens} label={config.appId === null ? "Your Slack apps" : "Open Basic Information"} styles={styles} />
            </View>
          </View>
        </View>
      ) : null}
      <Step n={2} title={lost === null ? "Paste its two tokens" : "Paste a new token"} {...step("tokens", steps.tokens, true)}>
        <View style={{ gap: 14 }}>
          {lost === "bot" ? null : box("app")}
          {lost === "app" ? null : box("bot")}
        </View>
        {steps.tokens || lost !== null ? null : (
          <Text style={styles.muted}>Each is checked as you paste it and kept only on this machine. If your workspace approves apps first, installing sends your admins a request.</Text>
        )}
      </Step>
      <Step n={3} title="Use it once" {...step("use", steps.used, steps.tokens)}>
        <Text style={styles.muted}>
          On any Slack message, open ⋯ and choose Send to Paseo, then press Use as me. Come back here and press Allow.
        </Text>
      </Step>
    </View>
  );
}
