import {
  DEFAULT_INSTRUCTION,
  NEW_AGENT_TARGET,
  REPLY_MODE_LABELS,
  SlackMessageRefSchema,
  SlackReplyModeSchema,
  type SlackMessageRef,
  type SlackReplyMode,
} from "../../shared/slack";

/**
 * Slack modal payloads (Block Kit), pure so the tests can read them. The message travels in the view's
 * `private_metadata` (Slack's limit is 3000 characters), so the plugin keeps no per-modal state that a reload would lose.
 */

export const SEND_VIEW_ID = "send_to_paseo_modal";
export const CLAIM_ACTION_ID = "send_to_paseo_claim";
export const BLOCK = { target: "target", project: "project", instruction: "instruction", reply: "reply" } as const;
export const ACTION = { target: "target", project: "project", instruction: "instruction", reply: "reply" } as const;
/** Slack's cap on a select's options; more projects than this use a searchable external_select. */
export const MAX_OPTIONS = 100;

const METADATA_LIMIT = 2_900;
const QUOTE_LIMIT = 500;
const OPTION_TEXT_LIMIT = 75;

/** The message as metadata, trimming its text until the JSON fits Slack's limit. */
export function encodeRef(ref: SlackMessageRef): string {
  let current = ref;
  let encoded = JSON.stringify(current);
  while (encoded.length > METADATA_LIMIT && current.text.length > 0) {
    const over = encoded.length - METADATA_LIMIT;
    // JSON escaping can make a character cost more than one; cut a little extra each round.
    current = { ...current, text: current.text.slice(0, Math.max(0, current.text.length - over - 16)), textTrimmed: true };
    encoded = JSON.stringify(current);
  }
  return encoded;
}

export function decodeRef(raw: unknown): SlackMessageRef | null {
  if (typeof raw !== "string" || raw === "") return null;
  try {
    const parsed = SlackMessageRefSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function plain(text: string) {
  return { type: "plain_text", text, emoji: true };
}

function clip(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit - 1)}…`;
}

/** The quoted message at the top of every modal: author, channel, the text trimmed. */
function quote(ref: SlackMessageRef) {
  const who = ref.authorId === null ? "A message" : `<@${ref.authorId}>`;
  const body = clip(ref.text.trim(), QUOTE_LIMIT);
  const quoted = body === "" ? ">_(no text)_" : body.split("\n").map((line) => `>${line}`).join("\n");
  const files = ref.files.length === 0 ? "" : `\n_${ref.files.length} file${ref.files.length === 1 ? "" : "s"}: ${clip(ref.files.join(", "), 200)}_`;
  return { type: "section", text: { type: "mrkdwn", text: `${who} in <#${ref.channelId}>\n${quoted}${files}` } };
}

export interface TargetOptions {
  newLabel: string;
  agents: { id: string; label: string }[];
  /** Where a new agent can start; empty when Paseo didn't answer in time. */
  projects?: ProjectOption[];
}

export interface ProjectOption {
  id: string;
  name: string;
}

/** As Paseo's New workspace screen orders them: by name (numbers in order, case ignored), then id. */
export function sortProjects(projects: readonly ProjectOption[]): ProjectOption[] {
  return [...projects].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }) || a.id.localeCompare(b.id));
}

function projectOption(project: ProjectOption) {
  return { text: plain(clip(project.name, OPTION_TEXT_LIMIT)), value: project.id };
}

/** The options for a typed search in the external_select: name contains the query, at most 100. */
export function projectSuggestions(projects: readonly ProjectOption[], query: string) {
  const q = query.trim().toLowerCase();
  return sortProjects(projects).filter((project) => q === "" || project.name.toLowerCase().includes(q)).slice(0, MAX_OPTIONS).map(projectOption);
}

/**
 * The project for a new agent: one field, preselected from settings. Up to 100 projects a static_select; more (or a
 * list Paseo didn't send in time) a searchable external_select fed over Socket Mode (`block_suggestion`). Optional to
 * Slack because an existing-agent target ignores it; a new agent without one is a field error on submit.
 */
function projectBlock(projects: readonly ProjectOption[], defaultProjectId: string | null) {
  const sorted = sortProjects(projects);
  const chosen = sorted.find((project) => project.id === defaultProjectId);
  const initial = chosen === undefined ? {} : { initial_option: projectOption(chosen) };
  const element = sorted.length > 0 && sorted.length <= MAX_OPTIONS
    ? { type: "static_select", action_id: ACTION.project, placeholder: plain("Choose a project"), options: sorted.map(projectOption), ...initial }
    : { type: "external_select", action_id: ACTION.project, placeholder: plain("Search projects"), min_query_length: 0, ...initial };
  return { type: "input", block_id: BLOCK.project, optional: true, label: plain("Project (for a new agent)"), element };
}

export function sendView(input: {
  ref: SlackMessageRef;
  targets: TargetOptions;
  defaultTarget: string;
  defaultProjectId?: string | null;
  replyMode: SlackReplyMode;
}) {
  const options = [
    { text: plain(clip(input.targets.newLabel, OPTION_TEXT_LIMIT)), value: NEW_AGENT_TARGET },
    ...input.targets.agents.slice(0, 99).map((agent) => ({ text: plain(clip(agent.label, OPTION_TEXT_LIMIT)), value: agent.id })),
  ];
  const initialTarget = options.find((option) => option.value === input.defaultTarget) ?? options[0]!;
  const replies = (Object.keys(REPLY_MODE_LABELS) as SlackReplyMode[]).map((mode) => ({ text: plain(REPLY_MODE_LABELS[mode]), value: mode }));
  const initialReply = replies.find((option) => option.value === input.replyMode) ?? replies[0]!;
  return {
    type: "modal",
    callback_id: SEND_VIEW_ID,
    private_metadata: encodeRef(input.ref),
    title: plain("Send to Paseo"),
    submit: plain("Send"),
    close: plain("Cancel"),
    blocks: [
      quote(input.ref),
      {
        type: "input",
        block_id: BLOCK.target,
        label: plain("Send to"),
        element: { type: "static_select", action_id: ACTION.target, options, initial_option: initialTarget },
      },
      projectBlock(input.targets.projects ?? [], input.defaultProjectId ?? null),
      {
        type: "input",
        block_id: BLOCK.instruction,
        optional: true,
        label: plain("Instruction"),
        element: { type: "plain_text_input", action_id: ACTION.instruction, multiline: true, placeholder: plain(DEFAULT_INSTRUCTION) },
      },
      {
        type: "input",
        block_id: BLOCK.reply,
        label: plain("Reply"),
        element: { type: "radio_buttons", action_id: ACTION.reply, options: replies, initial_option: initialReply },
      },
    ],
  };
}

/** Nobody owns the shortcut yet: the first person to use it is asked to claim it. */
export function claimView(ref: SlackMessageRef, userId: string) {
  return {
    type: "modal",
    private_metadata: encodeRef(ref),
    title: plain("Send to Paseo"),
    close: plain("Cancel"),
    blocks: [
      {
        type: "section",
        text: { type: "mrkdwn", text: `*Use Send to Paseo as <@${userId}>?*\nOnly you will be able to send messages to your Paseo agents with this shortcut. You confirm it in Paseo next, and can reset it there.` },
      },
      {
        type: "actions",
        elements: [{ type: "button", action_id: CLAIM_ACTION_ID, style: "primary", text: plain("Use as me"), value: "claim" }],
      },
    ],
  };
}

/** A claim is waiting for Allow in Paseo; nothing is sent until then. */
export function confirmView() {
  return {
    type: "modal",
    title: plain("Send to Paseo"),
    close: plain("Close"),
    blocks: [
      {
        type: "section",
        text: { type: "mrkdwn", text: "*Confirm in Paseo*\nOpen Send to Paseo → Slack and press *Allow*, then use the shortcut again." },
      },
      { type: "context", elements: [{ type: "mrkdwn", text: "The request lapses after 15 minutes." }] },
    ],
  };
}

/** Someone else's claim is waiting for the owner's answer. */
export function waitingView() {
  return {
    type: "modal",
    title: plain("Send to Paseo"),
    close: plain("Close"),
    blocks: [{ type: "section", text: { type: "mrkdwn", text: "This shortcut is private: it's waiting for its owner to confirm in Paseo." } }],
  };
}

/** Anyone but the owner. */
export function privateView() {
  return {
    type: "modal",
    title: plain("Send to Paseo"),
    close: plain("Close"),
    blocks: [{ type: "section", text: { type: "mrkdwn", text: "This shortcut is private: it sends to someone else's Paseo." } }],
  };
}

export function errorView(detail: string) {
  return {
    type: "modal",
    title: plain("Send to Paseo"),
    close: plain("Close"),
    blocks: [{ type: "section", text: { type: "mrkdwn", text: `*Not sent.* ${clip(detail, 2_800)}` } }],
  };
}

/** The submitted choices, read from `view.state.values`. */
export function readSubmission(view: unknown): { ref: SlackMessageRef | null; target: string; projectId: string | null; instruction: string; replyMode: SlackReplyMode | null } {
  const record = (view ?? {}) as { private_metadata?: unknown; state?: { values?: Record<string, Record<string, Record<string, unknown>>> } };
  const values = record.state?.values ?? {};
  const target = (values[BLOCK.target]?.[ACTION.target]?.selected_option as { value?: unknown } | undefined)?.value;
  const instruction = values[BLOCK.instruction]?.[ACTION.instruction]?.value;
  const project = (values[BLOCK.project]?.[ACTION.project]?.selected_option as { value?: unknown } | null | undefined)?.value;
  const reply = (values[BLOCK.reply]?.[ACTION.reply]?.selected_option as { value?: unknown } | undefined)?.value;
  const parsedReply = SlackReplyModeSchema.safeParse(reply);
  return {
    ref: decodeRef(record.private_metadata),
    target: typeof target === "string" && target !== "" ? target : NEW_AGENT_TARGET,
    projectId: typeof project === "string" && project !== "" ? project : null,
    instruction: typeof instruction === "string" ? instruction : "",
    replyMode: parsedReply.success ? parsedReply.data : null,
  };
}

/** The message a `message_action` payload carries. */
export function refFromShortcut(payload: unknown): SlackMessageRef | null {
  const p = (payload ?? {}) as {
    team?: { id?: unknown; domain?: unknown };
    user?: { team_id?: unknown };
    channel?: { id?: unknown; name?: unknown };
    message?: { ts?: unknown; thread_ts?: unknown; user?: unknown; text?: unknown; files?: unknown; user_profile?: { display_name?: unknown; real_name?: unknown; name?: unknown } };
    message_ts?: unknown;
  };
  const channelId = p.channel?.id;
  const ts = p.message?.ts ?? p.message_ts;
  if (typeof channelId !== "string" || typeof ts !== "string") return null;
  const teamId = typeof p.team?.id === "string" ? p.team.id : typeof p.user?.team_id === "string" ? p.user.team_id : "";
  const threadTs = typeof p.message?.thread_ts === "string" && p.message.thread_ts !== "" ? p.message.thread_ts : ts;
  const files = Array.isArray(p.message?.files)
    ? p.message.files.map((file) => (file as { name?: unknown }).name).filter((name): name is string => typeof name === "string")
    : [];
  return {
    teamId,
    channelId,
    ts,
    threadTs,
    authorId: typeof p.message?.user === "string" ? p.message.user : null,
    text: typeof p.message?.text === "string" ? p.message.text : "",
    files,
    textTrimmed: false,
    teamDomain: text(p.team?.domain),
    channelName: text(p.channel?.name),
    // The profile Slack attaches to the message: no users:read needed.
    authorName: text(p.message?.user_profile?.display_name) ?? text(p.message?.user_profile?.real_name) ?? text(p.message?.user_profile?.name),
  };
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}
