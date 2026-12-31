import { useEffect, useState, useSyncExternalStore } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import type { PluginClientContext, PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { ExternalLink, Icon, ScrollView } from "@getpaseo/plugin/client/ui";

import { dispatchesForAgent, type RecentSend } from "../shared/contracts";
import { PROVENANCE_CARD_KIND, ProvenanceSchema, TOOL_ROW_KIND, ToolRowSchema, bridgeToolRow, isBridgeStatusTool, personWords, provenance, type Provenance, type ToolRow } from "../shared/chat";
import { routeLine, siteLabel } from "../shared/route";
import { SLACK_CARD_KIND, SlackProvenanceSchema, slackProvenance, type SlackProvenance } from "../shared/slack-card";
import { addCards, editorOf, onMeeting, type CardMessage, type CardState } from "./cards";
import { raised } from "./theme";

/** GitHub's mark (Octicons mark-github, MIT), drawn in the text colour. */
const GITHUB_MARK = { svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="currentColor"><path d="M8 0c4.42 0 8 3.58 8 8a8.013 8.013 0 0 1-5.45 7.59c-.4.08-.55-.17-.55-.38 0-.27.01-1.13.01-2.2 0-.75-.25-1.23-.54-1.48 1.78-.2 3.65-.88 3.65-3.95 0-.88-.31-1.59-.82-2.15.08-.2.36-1.02-.08-2.12 0 0-.67-.22-2.2.82-.64-.18-1.32-.27-2-.27-.68 0-1.36.09-2 .27-1.53-1.03-2.2-.82-2.2-.82-.44 1.1-.16 1.92-.08 2.12-.51.56-.82 1.28-.82 2.15 0 3.06 1.86 3.75 3.64 3.95-.23.2-.44.55-.51 1.07-.46.21-1.61.55-2.33-.66-.15-.24-.6-.83-1.23-.82-.67.01-.27.38.01.53.34.19.73.9.82 1.13.16.45.68 1.31 2.69.94 0 .67.01 1.3.01 1.49 0 .21-.15.45-.55.38A7.995 7.995 0 0 1 0 8c0-4.42 3.58-8 8-8Z"/></svg>' };

const mono = () => (Platform.OS === "ios" ? "Menlo" : Platform.OS === "android" ? "monospace" : "ui-monospace, SFMono-Regular, Menlo, monospace");

type Rpc = PluginClientContext["rpc"];

/** One lookup per agent and host, shared by every card in that chat. */
const lookups = new Map<string, Promise<RecentSend[]>>();
function sendsFor(rpc: Rpc, serverId: string, agentId: string): Promise<RecentSend[]> {
  const key = `${serverId}:${agentId}`;
  let pending = lookups.get(key);
  if (pending === undefined) {
    pending = rpc(dispatchesForAgent, { serverId, agentId }).then((result) => result.sends, () => []);
    lookups.set(key, pending);
    // Fresh enough for a chat that stays open; a later send is a new card anyway.
    setTimeout(() => lookups.delete(key), 60_000);
  }
  return pending;
}

/** The recorded send nearest this message, within a few minutes of it. */
function nearest(sends: RecentSend[], at: Date, number: number): RecentSend | null {
  let best: RecentSend | null = null;
  let gap = 5 * 60_000;
  for (const send of sends) {
    if (send.outcome !== "ok" || !send.prLabel.endsWith(`#${number}`)) continue;
    const delta = Math.abs(Date.parse(send.at) - at.getTime());
    if (delta <= gap) { gap = delta; best = send; }
  }
  return best;
}

const nothing = () => () => {};
/** A pointer that can hover finds the icons by pointing at the card. Anywhere else they are always there. */
const hovers = () => Platform.OS === "web" && (globalThis as { matchMedia?: (query: string) => { matches: boolean } }).matchMedia?.("(hover: hover)").matches === true;

/** What Edit Messages, when it is installed on this host, knows about the message behind a card. */
function useEditing(hostId: string, message: CardMessage | null): { there: boolean; state: CardState } {
  const editor = useSyncExternalStore(onMeeting, () => (message === null ? null : editorOf(hostId)));
  const state = useSyncExternalStore(editor === null ? nothing : (listener) => editor.subscribe(listener), () => (editor === null || message === null ? null : editor.state(message.ids)));
  return { there: editor !== null, state };
}

function ProvenanceCard({ item, theme, layout, host, agentId, timestamp, rpc }: PluginTimelineItemProps<Provenance> & { rpc: Rpc }) {
  const c = theme.colors;
  const card = item.data;
  const [expanded, setExpanded] = useState(false);
  const [send, setSend] = useState<RecentSend | null>(null);
  useEffect(() => {
    let live = true;
    void sendsFor(rpc, host.id, agentId).then((sends) => { if (live) setSend(nearest(sends, timestamp, card.number)); });
    return () => { live = false; };
  }, [rpc, host.id, agentId, timestamp, card.number]);

  const site = siteLabel(card.site);
  const route = routeLine(card, send);
  const tight = layout.compact;

  const words = personWords(card);
  const message: CardMessage | null = words === null ? null
    : { agentId, ids: [card.messageId, card.clientMessageId].filter((id) => id !== undefined), words, sentAt: timestamp.getTime() };
  const { there, state } = useEditing(host.id, message);
  const [pointed, setPointed] = useState(false);
  const [focused, setFocused] = useState(false);
  const shown = pointed || focused || tight || !hovers();
  // Looked up again at every press: a reload of Edit Messages replaces it.
  const icon = (name: string, label: string, press: "edit" | "takeBack") => (
    <Pressable accessibilityRole="button" accessibilityLabel={label} hitSlop={4} onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}
      onPress={() => { if (message !== null) editorOf(host.id)?.[press](message); }} style={{ padding: 4, opacity: shown ? 1 : 0 }}>
      {(pressable) => <Icon name={name} size={16} color={(pressable as { hovered?: boolean }).hovered ? c.foreground : c.foregroundMuted} />}
    </Pressable>
  );
  return <View onPointerEnter={() => setPointed(true)} onPointerLeave={() => setPointed(false)} style={{ alignSelf: tight ? "stretch" : "flex-end", width: "100%", maxWidth: 600, marginVertical: 4 }}>
    <View style={[{ borderRadius: 12, backgroundColor: c.surface1, overflow: "hidden" }, raised(c)]}>
      <View style={{ paddingHorizontal: 14, paddingTop: 11, paddingBottom: 10, gap: 3 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          {card.forge === "github" ? <Icon icon={GITHUB_MARK} size={14} color={c.foreground} /> : <Icon name="GitPullRequest" size={14} color={c.foreground} />}
          <Text numberOfLines={1} style={{ flexShrink: 1, color: c.foregroundMuted, fontSize: 12, lineHeight: 17, fontVariant: ["tabular-nums"] }}>
            <Text style={{ color: c.foreground, fontWeight: "600" }}>{card.repo} #{card.number}</Text>
            {site === null || tight ? "" : ` · sent from ${site}`}
          </Text>
          <View style={{ flex: 1 }} />
          <ExternalLink href={card.prUrl} accessibilityLabel={`Open ${card.repo} pull request ${card.number}`}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 6, paddingVertical: 2 }}>
              <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>Open PR</Text>
            </View>
          </ExternalLink>
        </View>
        <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 8, marginTop: 2, marginBottom: 4 }}>
          <View style={{ paddingTop: 2 }}><Icon name={route.attention ? "TriangleAlert" : "Route"} size={13} color={route.attention ? c.statusWarning : c.foregroundMuted} /></View>
          <Text style={{ flex: 1, color: route.attention ? c.statusWarning : c.foregroundMuted, fontSize: 13, lineHeight: 18 }}>{tight && site !== null ? `From ${site} · ${route.text}` : route.text}</Text>
        </View>
        {card.title === null ? null : <Text numberOfLines={2} style={{ color: c.foreground, fontSize: 13, lineHeight: 18 }}>{card.title}</Text>}
        {card.head === null ? null : (
          <Text numberOfLines={1} style={{ color: c.foregroundMuted, fontFamily: mono(), fontSize: 12, lineHeight: 17 }}>{card.head} → {card.base}</Text>
        )}
      </View>
      <View style={{ borderTopWidth: 1, borderTopColor: c.border, paddingHorizontal: 14, paddingVertical: 10 }}>
        <Text selectable style={{ color: state === null ? c.foreground : c.foregroundMuted, fontSize: 14, lineHeight: 21 }}>{card.instruction}</Text>
      </View>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingLeft: 14, paddingRight: 10, paddingBottom: 8 }}>
        {state === null ? null : <Text style={{ color: c.foregroundMuted, fontSize: 13 }}>{state.kind === "edited" ? "Edited" : "Taken back"}</Text>}
        {state?.kind === "taken-back" && state.undo ? (
          <Pressable accessibilityRole="button" hitSlop={10} onPress={() => { if (message !== null) editorOf(host.id)?.undo(message.ids); }}><Text style={{ color: c.foreground, fontSize: 13, fontWeight: "600" }}>Undo</Text></Pressable>
        ) : null}
        <View style={{ flex: 1 }} />
        {there && state?.kind !== "taken-back" ? <>{icon("Pencil", "Edit message", "edit")}{icon("Trash2", "Take back message", "takeBack")}</> : null}
        <Pressable accessibilityRole="button" aria-expanded={expanded} accessibilityLabel={expanded ? "Hide what the agent received" : "Show what the agent received"} onPress={() => setExpanded((value) => !value)} hitSlop={6}
          style={(state) => ({ flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 8, paddingVertical: 4, borderRadius: 6, borderWidth: 1, borderColor: c.border, backgroundColor: state.pressed ? c.surface2 : "transparent" })}>
          <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>{expanded ? "Hide" : "What the agent got"}</Text>
          <View style={{ transform: [{ rotate: expanded ? "180deg" : "0deg" }] }}><Icon name="ChevronDown" size={12} color={c.foregroundMuted} /></View>
        </Pressable>
      </View>
      {expanded ? <View style={{ borderTopWidth: 1, borderTopColor: c.border }}>
        <ScrollView style={[{ maxHeight: 300 }, Platform.OS === "web" ? ({ overscrollBehavior: "contain" } as object) : null]} contentContainerStyle={{ padding: 14 }}>
          <Text selectable style={{ color: c.foregroundMuted, fontFamily: mono(), fontSize: 12, lineHeight: 18 }}>{card.text}</Text>
        </ScrollView>
      </View> : null}
    </View>
  </View>;
}

/** Slack's mark (Simple Icons, CC0), drawn in the text colour. */
const SLACK_MARK = { svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor"><path d="M5.042 15.165a2.528 2.528 0 0 1-2.52 2.523A2.528 2.528 0 0 1 0 15.165a2.527 2.527 0 0 1 2.522-2.52h2.52v2.52zm1.271 0a2.527 2.527 0 0 1 2.521-2.52 2.527 2.527 0 0 1 2.521 2.52v6.313A2.528 2.528 0 0 1 8.834 24a2.528 2.528 0 0 1-2.521-2.522v-6.313zM8.834 5.042a2.528 2.528 0 0 1-2.521-2.52A2.528 2.528 0 0 1 8.834 0a2.528 2.528 0 0 1 2.521 2.522v2.52H8.834zm0 1.271a2.528 2.528 0 0 1 2.521 2.521 2.528 2.528 0 0 1-2.521 2.521H2.522A2.528 2.528 0 0 1 0 8.834a2.528 2.528 0 0 1 2.522-2.521h6.312zm10.122 2.521a2.528 2.528 0 0 1 2.522-2.521A2.528 2.528 0 0 1 24 8.834a2.528 2.528 0 0 1-2.522 2.521h-2.522V8.834zm-1.268 0a2.528 2.528 0 0 1-2.523 2.521 2.527 2.527 0 0 1-2.52-2.521V2.522A2.527 2.527 0 0 1 15.165 0a2.528 2.528 0 0 1 2.523 2.522v6.312zm-2.523 10.122a2.528 2.528 0 0 1 2.523 2.522A2.528 2.528 0 0 1 15.165 24a2.527 2.527 0 0 1-2.52-2.522v-2.522h2.52zm0-1.268a2.527 2.527 0 0 1-2.52-2.523 2.526 2.526 0 0 1 2.52-2.52h6.313A2.527 2.527 0 0 1 24 15.165a2.528 2.528 0 0 1-2.522 2.523h-6.313z"/></svg>' };

/** "Reply: posted as you" etc., in the card's own words. */
function replySummary(card: SlackProvenance): string | null {
  if (card.replyMode === null) return null;
  return card.replyMode === "post" ? "Replies in the thread as you" : card.replyMode === "draft" ? "Drafts a reply in the thread" : "No reply in Slack";
}

/** A Slack message sent to this agent: author and channel ids (names need scopes the app doesn't ask for), the instruction. */
function SlackCard({ item, theme, layout }: PluginTimelineItemProps<SlackProvenance>) {
  const c = theme.colors;
  const card = item.data;
  const [expanded, setExpanded] = useState(false);
  const tight = layout.compact;
  const reply = replySummary(card);
  return <View style={{ alignSelf: tight ? "stretch" : "flex-end", width: "100%", maxWidth: 600, marginVertical: 4 }}>
    <View style={[{ borderRadius: 12, backgroundColor: c.surface1, overflow: "hidden" }, raised(c)]}>
      <View style={{ paddingHorizontal: 14, paddingTop: 11, paddingBottom: 10, gap: 3 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Icon icon={SLACK_MARK} size={13} color={c.foreground} />
          <Text numberOfLines={1} style={{ flexShrink: 1, color: c.foregroundMuted, fontSize: 12, lineHeight: 17, fontVariant: ["tabular-nums"] }}>
            <Text style={{ color: c.foreground, fontWeight: "600" }}>From Slack</Text>
            {` · ${card.authorName ?? card.authorId ?? "someone"} in ${card.channelName ?? card.channelId}`}
          </Text>
          <View style={{ flex: 1 }} />
          {card.permalink === null ? null : <ExternalLink href={card.permalink} accessibilityLabel="Open the message in Slack">
            <View style={{ flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 6, paddingVertical: 2 }}>
              <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>Open in Slack</Text>
            </View>
          </ExternalLink>}
        </View>
        {card.message === "" ? null : (
          <View style={{ gap: 3, marginTop: 6 }}>
            <Text style={{ color: c.foregroundMuted, fontSize: 12, lineHeight: 17 }}>{`Message from ${card.authorName ?? card.authorId ?? "someone"} in ${card.channelName ?? card.channelId}`}</Text>
            <View style={{ flexDirection: "row", gap: 8 }}>
              <View style={{ width: 3, borderRadius: 2, backgroundColor: c.border }} />
              <Text numberOfLines={3} style={{ flex: 1, color: c.foregroundMuted, fontSize: 13, lineHeight: 18 }}>{card.message}</Text>
            </View>
          </View>
        )}
        {reply === null ? null : (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8, marginTop: 4 }}>
            <Icon name={card.replyMode === "none" ? "MessageSquareOff" : "Reply"} size={13} color={c.foregroundMuted} />
            <Text style={{ flex: 1, color: c.foregroundMuted, fontSize: 12, lineHeight: 17 }}>{reply}</Text>
          </View>
        )}
      </View>
      <View style={{ borderTopWidth: 1, borderTopColor: c.border, paddingHorizontal: 14, paddingVertical: 10, gap: 3 }}>
        <Text style={{ color: c.foregroundMuted, fontSize: 12, lineHeight: 17 }}>{card.senderName === null ? "Instructions" : `Instructions from ${card.senderName}`}</Text>
        <Text selectable style={{ color: c.foreground, fontSize: 14, lineHeight: 21 }}>{card.instruction}</Text>
      </View>
      <View style={{ flexDirection: "row", justifyContent: "flex-end", paddingHorizontal: 10, paddingBottom: 8 }}>
        <Pressable accessibilityRole="button" aria-expanded={expanded} accessibilityLabel={expanded ? "Hide what the agent received" : "Show what the agent received"} onPress={() => setExpanded((value) => !value)} hitSlop={6}
          style={(state) => ({ flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 8, paddingVertical: 4, borderRadius: 6, borderWidth: 1, borderColor: c.border, backgroundColor: state.pressed ? c.surface2 : "transparent" })}>
          <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>{expanded ? "Hide" : "What the agent got"}</Text>
          <View style={{ transform: [{ rotate: expanded ? "180deg" : "0deg" }] }}><Icon name="ChevronDown" size={12} color={c.foregroundMuted} /></View>
        </Pressable>
      </View>
      {expanded ? <View style={{ borderTopWidth: 1, borderTopColor: c.border }}>
        <ScrollView style={[{ maxHeight: 300 }, Platform.OS === "web" ? ({ overscrollBehavior: "contain" } as object) : null]} contentContainerStyle={{ padding: 14 }}>
          <Text selectable style={{ color: c.foregroundMuted, fontFamily: mono(), fontSize: 12, lineHeight: 18 }}>{card.text}</Text>
        </ScrollView>
      </View> : null}
    </View>
  </View>;
}

/** The bridge-status agent tool as one quiet line, sized like Paseo's own tool rows. */
function ToolRowView({ item, theme }: PluginTimelineItemProps<ToolRow>) {
  const c = theme.colors;
  const row = item.data;
  const [expanded, setExpanded] = useState(false);
  const [hovered, setHovered] = useState(false);
  const openable = row.detail !== "";
  const open = expanded && openable;
  const active = openable && (hovered || expanded);
  const alert = row.tone === "danger" ? c.statusDanger : row.tone === "warning" ? c.statusWarning : null;
  return <View style={{ marginHorizontal: -13 }}>
    <Pressable disabled={!openable} onPress={() => setExpanded((value) => !value)} onHoverIn={() => setHovered(true)} onHoverOut={() => setHovered(false)}
      accessibilityRole={openable ? "button" : undefined} aria-expanded={openable ? expanded : undefined} aria-busy={row.state === "running"}
      style={{ flexDirection: "row", alignItems: "center", borderRadius: 8, borderWidth: 1, borderColor: open ? c.border : "transparent", borderBottomLeftRadius: open ? 0 : 8, borderBottomRightRadius: open ? 0 : 8, backgroundColor: open ? c.surface1 : "transparent", paddingHorizontal: 8, paddingVertical: 4 }}>
      <View style={{ width: 22, height: 22, marginRight: 4, alignItems: "center", justifyContent: "center" }}>
        {active
          ? <View style={{ transform: [{ rotate: expanded ? "90deg" : "0deg" }] }}><Icon name="ChevronRight" size={14} color={c.foreground} /></View>
          : <Icon name={alert ? "TriangleAlert" : "Send"} size={12} color={alert ?? c.foregroundMuted} />}
      </View>
      <Text numberOfLines={1} style={{ flexShrink: 1, fontSize: 14, fontVariant: ["tabular-nums"], color: alert ?? (active || row.state === "running" ? c.foreground : c.foregroundMuted), opacity: row.state === "running" ? 0.72 : 1 }}>{row.line}</Text>
    </Pressable>
    {open ? <View style={{ borderWidth: 1, borderTopWidth: 0, borderColor: c.border, borderBottomLeftRadius: 8, borderBottomRightRadius: 8, overflow: "hidden" }}>
      <ScrollView style={[{ maxHeight: 240 }, Platform.OS === "web" ? ({ overscrollBehavior: "contain" } as object) : null]} contentContainerStyle={{ paddingHorizontal: 12, paddingVertical: 8 }}>
        <Text selectable style={{ color: c.foreground, fontFamily: mono(), fontSize: 12, lineHeight: 18 }}>{row.detail}</Text>
      </ScrollView>
    </View> : null}
  </View>;
}

export function contributeChat(client: PluginClientContext) {
  const rpc: Rpc = client.rpc.bind(client);
  const Card = (props: PluginTimelineItemProps<Provenance>) => <ProvenanceCard {...props} rpc={rpc} />;
  const removers = [
    // Edit Messages reads the person's own words from here, and leaves the card in place after an edit.
    addCards({
      // Throws until there is a connection; the address is known without asking anyone.
      hostId: () => { try { return client.paseo.agents.ref("this-host").address.serverId; } catch { return null; } },
      words: personWords,
    }),
    client.addTimelineTransformer({
      id: "send-to-paseo-provenance",
      query: { itemType: "user_message" },
      transform({ item }) {
        const card = provenance(item.text);
        if (card !== null) return { items: [{ type: "plugin" as const, kind: PROVENANCE_CARD_KIND, version: 1, data: { ...card, ...(item.messageId === undefined ? {} : { messageId: item.messageId }), ...(item.clientMessageId === undefined ? {} : { clientMessageId: item.clientMessageId }) } }] };
        const slack = slackProvenance(item.text);
        return slack === null ? undefined : { items: [{ type: "plugin" as const, kind: SLACK_CARD_KIND, version: 1, data: slack }] };
      },
    }),
    client.addTimelineTransformer({
      id: "send-to-paseo-tool-calls",
      query: { itemType: "tool_call" },
      transform({ item }) {
        if (!isBridgeStatusTool(item.name)) return undefined;
        const detail = item.detail as { output?: unknown; result?: unknown } | undefined;
        const row = bridgeToolRow(item.status, detail?.output ?? detail?.result ?? detail, item.error);
        return { items: [{ type: "plugin" as const, kind: TOOL_ROW_KIND, version: 1, data: row }] };
      },
    }),
    client.addTimelineRenderer({ kind: PROVENANCE_CARD_KIND, version: 1, schema: ProvenanceSchema, Component: Card }),
    client.addTimelineRenderer({ kind: SLACK_CARD_KIND, version: 1, schema: SlackProvenanceSchema, Component: SlackCard }),
    client.addTimelineRenderer({ kind: TOOL_ROW_KIND, version: 1, schema: ToolRowSchema, Component: ToolRowView }),
  ];
  return () => { for (const remove of removers) if (typeof remove === "function") void remove(); };
}
