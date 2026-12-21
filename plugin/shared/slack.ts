import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * Send a Slack message to Paseo: a Slack message shortcut, over Socket Mode, opens a modal and starts or messages an
 * agent with the message and its Slack metadata. Plugin-internal: nothing here touches CONTRACT.md or the extension.
 *
 * Pure values only, safe in both runtimes: the manifest the settings screen shows, the reply modes, the prompt the
 * agent receives and the parser that turns that prompt back into the "From Slack" card in chat.
 */

export const SLACK_CALLBACK_ID = "send_to_paseo";

export const SlackReplyModeSchema = z.enum(["draft", "post", "none"]);
export type SlackReplyMode = z.infer<typeof SlackReplyModeSchema>;

/**
 * The agent posts its answer in the thread as the user, through the user's own Slack tools. Settings and the modal
 * both read this one line; the modal still offers a draft or no reply per send.
 */
export const DEFAULT_REPLY_MODE: SlackReplyMode = "post";

/** In the order the modal and the settings screen list them. */
export const REPLY_MODE_LABELS: Record<SlackReplyMode, string> = {
  post: "Post the reply as me",
  draft: "Draft a reply in the thread (I send it)",
  none: "Don't reply in Slack",
};

export const DEFAULT_INSTRUCTION = "Do what's asked and reply in the thread";

/** The modal's "New agent" choice; any other value is an agent id. */
export const NEW_AGENT_TARGET = "new";

/**
 * The Slack app manifest the user pastes into api.slack.com ("From a manifest"). Generic on purpose: no ids, no
 * workspace names. Socket Mode means Slack never needs a public URL for this machine.
 */
export const SLACK_MANIFEST = {
  display_information: {
    name: "Send to Paseo",
    description: "Send a Slack message to a Paseo agent.",
  },
  features: {
    bot_user: { display_name: "Send to Paseo", always_online: false },
    shortcuts: [
      {
        name: "Send to Paseo",
        type: "message",
        callback_id: SLACK_CALLBACK_ID,
        description: "Send this message to a Paseo agent",
      },
    ],
  },
  oauth_config: { scopes: { bot: ["commands"] } },
  settings: {
    interactivity: { is_enabled: true },
    org_deploy_enabled: false,
    socket_mode_enabled: true,
    token_rotation_enabled: false,
  },
} as const;

export const SLACK_MANIFEST_TEXT = JSON.stringify(SLACK_MANIFEST, null, 2);

/**
 * Slack's manifest limits (docs.slack.dev/reference/app-manifest, read 2026-12-21): app name 35 characters, bot display
 * name 80, shortcut name 24. A name is trimmed to fit, never allowed to make an invalid manifest.
 */
export const SLACK_LIMITS = { appName: 35, botDisplayName: 80, shortcutName: 24 } as const;
const BASE_NAME = "Send to Paseo";

/** The name part as typed, tidied: one line, single spaces. Empty means none. */
export function cleanAppName(value: string | null): string {
  return (value ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
}

function fit(prefix: string, name: string, limit: number): string {
  return `${prefix}${name.slice(0, Math.max(0, limit - prefix.length)).trim()}`;
}

/**
 * Each teammate makes their own app, and every installed app's shortcut shows in every member's message menu, so the
 * names carry the owner's name: "Send to Paseo · alice", and a shortcut that fits in 24 characters ("Send to Paseo ·
 * alice", else "Paseo · <name>").
 */
export function slackAppNames(owner: string | null): { appName: string; botName: string; shortcutName: string } {
  const name = cleanAppName(owner);
  if (name === "") return { appName: BASE_NAME, botName: BASE_NAME, shortcutName: BASE_NAME };
  const long = `${BASE_NAME} · ${name}`;
  return {
    appName: fit(`${BASE_NAME} · `, name, SLACK_LIMITS.appName),
    botName: fit(`${BASE_NAME} · `, name, SLACK_LIMITS.botDisplayName),
    shortcutName: long.length <= SLACK_LIMITS.shortcutName ? long : fit("Paseo · ", name, SLACK_LIMITS.shortcutName),
  };
}

/** The manifest with the owner's name in it; `SLACK_MANIFEST` is the same with none. */
export function slackManifest(owner: string | null) {
  const names = slackAppNames(owner);
  return {
    ...SLACK_MANIFEST,
    display_information: { ...SLACK_MANIFEST.display_information, name: names.appName },
    features: {
      ...SLACK_MANIFEST.features,
      bot_user: { ...SLACK_MANIFEST.features.bot_user, display_name: names.botName },
      shortcuts: SLACK_MANIFEST.features.shortcuts.map((shortcut) => ({ ...shortcut, name: names.shortcutName })),
    },
  };
}

export function slackManifestText(owner: string | null): string {
  return JSON.stringify(slackManifest(owner), null, 2);
}

/** The first word of a git `user.name`, as the suggested name; null when there is none. */
export function appNameFromGitUser(userName: string | null): string | null {
  const first = cleanAppName(userName).split(" ")[0] ?? "";
  return first === "" ? null : first;
}

export const SLACK_SETUP_STEPS = [
  "Create a Slack app at api.slack.com/apps: From a manifest, pick your workspace, paste the manifest below.",
  "Install it to the workspace, then copy the Bot User OAuth Token (xoxb-…) from OAuth & Permissions. If your workspace requires admin approval for apps, installing sends your admins a request.",
  "Under Basic Information → App-Level Tokens, generate one with connections:write and copy it (xapp-…).",
  "Paste both tokens here and turn Slack on. Then use the shortcut on any message, press Use as me, and press Allow here in Paseo.",
] as const;

/** A Slack message as the shortcut delivers it, trimmed to what the agent needs. */
export const SlackMessageRefSchema = z.object({
  teamId: z.string(),
  channelId: z.string(),
  /** The message's own ts. */
  ts: z.string(),
  /** The thread to reply in: the message's thread_ts, or its ts when it is top-level. */
  threadTs: z.string(),
  authorId: z.string().nullable(),
  text: z.string(),
  files: z.array(z.string()),
  /** True when `text` was cut to fit. */
  textTrimmed: z.boolean(),
  /**
   * Names for people to read, from the shortcut payload itself (no extra scopes): the workspace's domain, the
   * channel's name (Slack sends `directmessage` / `privategroup` for DMs), the author's profile name. Null when Slack
   * didn't say; ids are the fallback. Defaulted so metadata from before names existed still decodes.
   */
  teamDomain: z.string().nullable().default(null),
  channelName: z.string().nullable().default(null),
  authorName: z.string().nullable().default(null),
});
export type SlackMessageRef = z.infer<typeof SlackMessageRefSchema>;

/** "#acme-ops", "a DM", or null when Slack sent no name. */
export function channelLabel(name: string | null): string | null {
  if (name === null || name.trim() === "") return null;
  if (name === "directmessage" || name === "privategroup" || name.startsWith("mpdm-")) return "a DM";
  return `#${name}`;
}

/** "bob (U0BOB)" when there is a name, else the id alone. */
function named(name: string | null, id: string): string {
  return name === null || name === "" ? id : `${name} (${id})`;
}

/** Reads "bob (U0BOB)" or "U0BOB" back. */
function unname(value: string | null): { name: string | null; id: string | null } {
  if (value === null) return { name: null, id: null };
  const both = /^(.*) \(([A-Z0-9]+)\)$/.exec(value);
  return both ? { name: both[1]!, id: both[2]! } : { name: null, id: value };
}

const LOOK_IT_UP = "if it isn't loaded, look it up (your tool search, an MCP proxy's search tool, or whatever your instructions say)";
const SAY_SO = "If you can't post, say so in your final message.";

/**
 * How the agent answers in the thread. With no setup it names the usual Slack tool and says to look it up, since an
 * agent may reach Slack through a tool search or a proxy rather than a loaded tool. `postHint` ("How agents post to
 * Slack" in settings) replaces only that tool hint, for machines that reach Slack some other way.
 */
export function replyLine(mode: SlackReplyMode, ref: Pick<SlackMessageRef, "channelId" | "threadTs">, postHint: string | null = null): string {
  if (mode === "none") return "Don't post in Slack.";
  const hint = (postHint ?? "").trim();
  const where = `channel ${ref.channelId}, thread_ts ${ref.threadTs}`;
  const tool = hint !== ""
    ? `${hint} (${where})`
    : mode === "draft"
      ? `your Slack draft tool (slack_send_message_draft, ${where}); ${LOOK_IT_UP}`
      : `your Slack send tool (slack_send_message, ${where}); ${LOOK_IT_UP}`;
  return mode === "draft"
    ? `When done, put your answer as a Slack draft in that thread with ${tool}. Don't send it. ${SAY_SO}`
    : `When done, post your answer in that thread with ${tool}. ${SAY_SO}`;
}

const HEADER = /^\[Sent from Slack — ([A-Z0-9]+)\]$/;

/**
 * The agent's opening message. Key: value lines, then the message quoted line by line (so the header block has no
 * blank line in it), then a blank line and the instruction. `slackProvenance` reads exactly this back.
 */
export function composeSlackPrompt(input: {
  ref: SlackMessageRef;
  permalink: string | null;
  instruction: string;
  replyMode: SlackReplyMode;
  /** "How agents post to Slack" from settings; null or blank: the default tool hint. */
  postHint?: string | null;
  /** Who pressed the shortcut (the owner's Slack name), for the instructions' label. Null: generic wording. */
  sender?: string | null;
}): string {
  const { ref } = input;
  const lines = [
    `[Sent from Slack — ${ref.channelId}]`,
    `Team: ${named(ref.teamDomain, ref.teamId)}`,
    `Channel: ${named(channelLabel(ref.channelName), ref.channelId)}`,
    `Author: ${ref.authorId === null ? "unknown" : named(ref.authorName, ref.authorId)}`,
    `Message ts: ${ref.ts}`,
    `Thread ts: ${ref.threadTs}`,
  ];
  if (input.permalink !== null) lines.push(`Permalink: ${input.permalink}`);
  if (ref.files.length > 0) lines.push(`Files: ${ref.files.join(", ")}`);
  lines.push(`Reply: ${replyLine(input.replyMode, ref, input.postHint ?? null)}`);
  const body = ref.text.trim() === "" ? ["> (no text)"] : ref.text.split("\n").map((line) => (line.trim() === "" ? ">" : `> ${line}`));
  // Whose words are whose, plainly: the Slack author's message, then the sender's instructions.
  const author = ref.authorName ?? ref.authorId ?? "someone";
  const where = channelLabel(ref.channelName) ?? ref.channelId;
  lines.push(`Message from ${author} in ${where}:`, ...body);
  if (ref.textTrimmed) lines.push("(The message was trimmed; read the rest from the permalink.)");
  const instruction = input.instruction.trim() === "" ? DEFAULT_INSTRUCTION : input.instruction.trim();
  const sender = (input.sender ?? "").trim();
  const label = sender === "" ? "Instructions from the person who sent this:" : `Instructions from ${sender} (who sent this to Paseo):`;
  return `${lines.join("\n")}\n\n${label}\n${instruction}`;
}

export const SlackProvenanceSchema = z.object({
  teamId: z.string(),
  channelId: z.string(),
  authorId: z.string().nullable(),
  /** Display names; null in prompts written before names existed, and when Slack sent none. */
  teamName: z.string().nullable().default(null),
  channelName: z.string().nullable().default(null),
  authorName: z.string().nullable().default(null),
  ts: z.string(),
  threadTs: z.string(),
  permalink: z.string().nullable(),
  replyMode: SlackReplyModeSchema.nullable(),
  message: z.string(),
  instruction: z.string(),
  /** Who sent it to Paseo, from the instructions' label; null in older prompts and when unnamed. */
  senderName: z.string().nullable().default(null),
  text: z.string(),
});
export type SlackProvenance = z.infer<typeof SlackProvenanceSchema>;
export const SLACK_CARD_KIND = "send-to-paseo-slack";

/** The "From Slack" card for a message Send to Paseo wrote from Slack, or null for anything else. */
export function slackProvenance(text: string): SlackProvenance | null {
  const split = text.indexOf("\n\n");
  if (split < 0) return null;
  const lines = text.slice(0, split).split("\n");
  const header = HEADER.exec(lines[0] ?? "");
  if (!header) return null;
  const field = (name: string) => {
    const line = lines.find((entry) => entry.startsWith(`${name}: `));
    return line === undefined ? null : line.slice(name.length + 2).trim();
  };
  const team = unname(field("Team"));
  const channel = unname(field("Channel"));
  const channelId = channel.id ?? header[1]!;
  const ts = field("Message ts");
  if (ts === null) return null;
  const reply = field("Reply") ?? "";
  // By wording first (a custom hint can name any tool), then by the tool names older prompts used.
  const replyMode: SlackReplyMode | null = /as a Slack draft|slack_send_message_draft/.test(reply)
    ? "draft"
    : /^When done, post your answer|slack_send_message\b/.test(reply)
      ? "post"
      : /^Don't post in Slack/.test(reply)
        ? "none"
        : null;
  const authorField = field("Author");
  const author = authorField === "unknown" ? { name: null, id: null } : unname(authorField);
  // "Message:" (2.8.0-beta.1/2) or "Message from bob in #acme-ops:".
  const start = lines.findIndex((line) => line === "Message:" || /^Message from .+:$/.test(line));
  const message = start < 0
    ? ""
    : lines.slice(start + 1).filter((line) => line.startsWith(">")).map((line) => line.replace(/^> ?/, "")).join("\n");
  return {
    teamId: team.id ?? "",
    channelId,
    authorId: author.id,
    teamName: team.name,
    channelName: channel.name,
    authorName: author.name,
    ts,
    threadTs: field("Thread ts") ?? ts,
    permalink: field("Permalink"),
    replyMode,
    message,
    ...instructionsOf(text.slice(split + 2)),
    text,
  };
}

/** The instructions after the header, without their label; older prompts have no label. */
function instructionsOf(rest: string): { instruction: string; senderName: string | null } {
  const [first = "", ...others] = rest.split("\n");
  const named = /^Instructions from (.+) \(who sent this to Paseo\):$/.exec(first);
  if (named) return { instruction: others.join("\n").trim(), senderName: named[1]! };
  if (/^Instructions from the person who sent this:$/.test(first)) return { instruction: others.join("\n").trim(), senderName: null };
  return { instruction: rest.trim(), senderName: null };
}

/** `Slack · <first line>` for the agent list. */
export function slackAgentTitle(instruction: string, messageText: string): string {
  const source = instruction.trim() !== "" ? instruction : messageText;
  const first = source.split("\n", 1)[0]?.trim() ?? "";
  const summary = first.length <= 60 ? first : `${first.slice(0, 59)}…`;
  return summary === "" ? "Slack message" : `Slack · ${summary}`;
}

// ---------------------------------------------------------------------------
// Surface RPCs
// ---------------------------------------------------------------------------

export const SlackConnectionSchema = z.object({
  state: z.enum(["off", "connecting", "connected", "error"]),
  /** Why it is off or failing, in words; never a token. */
  detail: z.string().nullable(),
  since: z.string().nullable(),
});
export type SlackConnection = z.infer<typeof SlackConnectionSchema>;

export const SlackProjectOptionSchema = z.object({ id: z.string(), name: z.string() });
export const SlackAgentOptionSchema = z.object({ id: z.string(), label: z.string() });

/**
 * Someone in Slack asked to own the shortcut. Not an owner: it becomes one only when the user presses Allow in Paseo,
 * so a colleague who finds the shortcut first can't start agents on this machine. One at a time; it lapses after
 * `SLACK_CLAIM_TTL_MS`, and then the next person may ask.
 */
export const SlackClaimSchema = z.object({
  userId: z.string(),
  name: z.string().nullable(),
  teamId: z.string().nullable(),
  teamDomain: z.string().nullable(),
  requestedAt: z.string(),
});
export type SlackClaim = z.infer<typeof SlackClaimSchema>;
export const SLACK_CLAIM_TTL_MS = 15 * 60_000;

/** The claim while it still stands, or null once it has lapsed. */
export function liveClaim(claim: SlackClaim | null, now = Date.now()): SlackClaim | null {
  if (claim === null) return null;
  const at = Date.parse(claim.requestedAt);
  return Number.isNaN(at) || now - at >= SLACK_CLAIM_TTL_MS ? null : claim;
}

export const SlackConfigSchema = z.object({
  enabled: z.boolean(),
  /** Previews only (`xapp…9fQk`); the tokens themselves never leave the server. */
  appTokenPreview: z.string().nullable(),
  botTokenPreview: z.string().nullable(),
  ownerUserId: z.string().nullable(),
  ownerTeamId: z.string().nullable(),
  ownerName: z.string().nullable(),
  ownerTeamDomain: z.string().nullable(),
  /** The name in the app's manifest ("Send to Paseo · alice"); "" for none. Suggested from git until saved. */
  appName: z.string(),
  /** "How agents post to Slack"; "" when unset (the default tool hint). */
  postHint: z.string(),
  /** A claim waiting for Allow or Deny; null when none, or when it lapsed. */
  pendingClaim: SlackClaimSchema.nullable(),
  defaultTarget: z.string(),
  defaultProjectId: z.string().nullable(),
  replyMode: SlackReplyModeSchema,
  skipModal: z.boolean(),
});
export type SlackConfig = z.infer<typeof SlackConfigSchema>;

const SurfaceTarget = z.object({ serverId: z.string().min(1).max(200) });

export const getSlack = defineRpc({
  name: "send-to-paseo.slack.get",
  input: SurfaceTarget,
  output: z.object({
    config: SlackConfigSchema,
    connection: SlackConnectionSchema,
    projects: z.array(SlackProjectOptionSchema),
    agents: z.array(SlackAgentOptionSchema),
  }),
});

export const updateSlack = defineRpc({
  name: "send-to-paseo.slack.update",
  input: SurfaceTarget.extend({
    enabled: z.boolean().optional(),
    /** Empty string clears. */
    appToken: z.string().max(400).optional(),
    botToken: z.string().max(400).optional(),
    defaultTarget: z.string().min(1).max(200).optional(),
    defaultProjectId: z.string().max(400).nullable().optional(),
    replyMode: SlackReplyModeSchema.optional(),
    skipModal: z.boolean().optional(),
    /** True forgets the owner; the next shortcut asks to claim again. */
    resetOwner: z.boolean().optional(),
    /** "How agents post to Slack"; "" for the default wording. */
    postHint: z.string().max(300).optional(),
    /** The name in the manifest; "" for none. */
    appName: z.string().max(80).optional(),
    /**
     * Answers the pending claim from this Slack user id. Named by id so an answer can only ever apply to the claim
     * the person saw; a different or lapsed claim is refused.
     */
    answerClaim: z.object({ userId: z.string().min(1).max(64), allow: z.boolean() }).optional(),
  }),
  output: z.object({ config: SlackConfigSchema, connection: SlackConnectionSchema }),
});

/** `xapp-1-…` / `xoxb-…` shape checks, so a swapped paste says so instead of failing later. */
export function slackTokenProblem(kind: "app" | "bot", value: string): string | null {
  const token = value.trim();
  if (token === "") return null;
  if (/\s/.test(token)) return "A token has no spaces.";
  if (kind === "app" && !token.startsWith("xapp-")) {
    return token.startsWith("xoxb-") ? "That's the bot token. The app-level token starts with xapp-." : "The app-level token starts with xapp-.";
  }
  if (kind === "bot" && !token.startsWith("xoxb-")) {
    return token.startsWith("xapp-") ? "That's the app-level token. The bot token starts with xoxb-." : "The bot token starts with xoxb-.";
  }
  return null;
}
