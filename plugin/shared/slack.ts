import { defineRpc } from "@getpaseo/plugin";
import { SLACK_LIMITS, cleanName, createAppUrl, ownedName } from "./slack-setup/index.mjs";
import { z } from "zod";
import { SlackViaSchema, menuThere, type SlackVia } from "./slack-plugin";

/**
 * Send a Slack message to Paseo: a Slack message shortcut, over Socket Mode, opens a pop-up and starts or messages an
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

export const BASE_NAME = "Send to Paseo";

/**
 * Each teammate makes their own app, and every installed app's shortcut shows in every member's message menu, so the
 * names carry the owner's name: "Send to Paseo (alice)", and a shortcut that fits in 24 characters ("Send to Paseo
 * (alice)", else "Paseo (<name>)"). Slack refuses some characters, so only those it takes are kept (`slackName`).
 */
export function slackAppNames(owner: string | null): { appName: string; botName: string; shortcutName: string } {
  const long = ownedName(BASE_NAME, owner, SLACK_LIMITS.botDisplayName);
  return {
    appName: ownedName(BASE_NAME, owner, SLACK_LIMITS.appName),
    botName: long,
    shortcutName: long.length <= SLACK_LIMITS.shortcutName ? long : ownedName("Paseo", owner, SLACK_LIMITS.shortcutName),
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
  const first = cleanName(userName).split(" ")[0] ?? "";
  return first === "" ? null : first;
}

/** Slack's "create an app" page with this person's manifest filled in. */
export function slackCreateUrl(owner: string | null): string {
  return createAppUrl(slackManifest(owner));
}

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
  /** The token Slack stopped accepting, when that is the reason. */
  token: z.enum(["app", "bot"]).nullable().default(null),
  /**
   * Slack's code when it wouldn't open the last pop-up though both tokens work. Two tokens from different apps are one
   * cause to check (each passes on its own); Slack documents no code for that, so nothing here claims it.
   */
  popupError: z.string().nullable().default(null),
});

export const SlackTokenBoxSchema = z.enum(["app", "bot"]);
export type SlackTokenBox = z.infer<typeof SlackTokenBoxSchema>;
/** Why a pasted token wasn't saved, for the box it belongs to; never the token or Slack's own code. */
export const SlackTokenTroubleSchema = z.object({ box: SlackTokenBoxSchema, problem: z.string(), fix: z.string(), retry: z.boolean() });
export type SlackTokenTrouble = z.infer<typeof SlackTokenTroubleSchema>;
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
  /** The app's id, read from its app-level token: links go to that app's own pages. */
  appId: z.string().nullable(),
  /** The workspace the bot token belongs to; null until a token has been checked. */
  teamName: z.string().nullable(),
  ownerUserId: z.string().nullable(),
  ownerTeamId: z.string().nullable(),
  ownerName: z.string().nullable(),
  ownerTeamDomain: z.string().nullable(),
  /** The name in the app's manifest ("Send to Paseo (alice)"); "" for none. Suggested from git until saved. */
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
    /** The menu through Paseo for Slack; null: that plugin isn't there. */
    via: SlackViaSchema.nullable().default(null),
  }),
});

export const updateSlack = defineRpc({
  name: "send-to-paseo.slack.update",
  input: SurfaceTarget.extend({
    enabled: z.boolean().optional(),
    /** Forgets one token; a new one comes in through `send-to-paseo.slack.paste`, which checks it with Slack. */
    removeToken: SlackTokenBoxSchema.optional(),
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

/** One pasted token: checked with Slack, put where it belongs and saved, or refused with why. */
export const pasteSlackToken = defineRpc({
  name: "send-to-paseo.slack.paste",
  input: SurfaceTarget.extend({ box: SlackTokenBoxSchema, text: z.string().min(1).max(1_000) }),
  output: z.object({
    saved: SlackTokenBoxSchema.nullable(),
    trouble: SlackTokenTroubleSchema.nullable(),
    config: SlackConfigSchema,
    connection: SlackConnectionSchema,
  }),
});

/**
 * How far the setup is. A saved token was accepted by Slack, so the app exists: someone who made theirs before ticks
 * the first step by pasting, without pressing Create.
 */
export function slackSetupSteps(
  config: Pick<SlackConfig, "appTokenPreview" | "botTokenPreview" | "ownerUserId">,
  connection: Pick<SlackConnection, "token">,
): { created: boolean; tokens: boolean; used: boolean } {
  return {
    created: config.appTokenPreview !== null || config.botTokenPreview !== null,
    tokens: config.appTokenPreview !== null && config.botTokenPreview !== null && connection.token === null,
    used: config.ownerUserId !== null,
  };
}

/** With both tokens saved, "off" with a reason means Paseo for Slack has this app, or that this couldn't be read. */
export function slackAppHeld(config: Pick<SlackConfig, "appTokenPreview" | "botTokenPreview">, connection: Pick<SlackConnection, "state" | "detail">): boolean {
  return config.appTokenPreview !== null && config.botTokenPreview !== null && connection.state === "off" && connection.detail !== null;
}

/**
 * One app shows several machines, and another one may run an older plugin that doesn't send the newer fields. Missing
 * reads as null, "nothing to report"; compared with `=== null` as it came, it would show a warning or a broken link.
 */
export function completeSlack<T extends { config: SlackConfig; connection: SlackConnection; via?: SlackVia | null }>(data: T): T & { via: SlackVia | null } {
  const { config, connection } = data;
  return {
    ...data,
    via: data.via ?? null,
    config: { ...config, appId: config.appId ?? null, teamName: config.teamName ?? null },
    connection: { ...connection, token: connection.token ?? null, popupError: connection.popupError ?? null },
  };
}

/** Whether the setup shows. `chosen`: what the person last picked with Setup / Hide setup, null when they haven't. */
export function slackSetupOpen(
  config: Pick<SlackConfig, "appTokenPreview" | "botTokenPreview" | "ownerUserId" | "pendingClaim">,
  connection: Pick<SlackConnection, "token" | "popupError">,
  chosen: boolean | null,
  via: SlackVia | null = null,
): boolean {
  // Paseo for Slack has the menu: nothing here needs setting up.
  if (menuThere(via)) return chosen ?? false;
  if (config.appTokenPreview === null || config.botTokenPreview === null || connection.token !== null) return true;
  return chosen ?? (connection.popupError !== null || (config.ownerUserId === null && config.pendingClaim === null));
}

/**
 * Why a paste got no answer. Paseo says "Plugin <id> does not contribute RPC <name>" when that machine's plugin is older
 * than `send-to-paseo.slack.paste`; anything else is a connection that may come back, so the box keeps the text.
 */
export function pasteFailure(error: unknown): Omit<SlackTokenTrouble, "box"> {
  const message = error instanceof Error ? error.message : String(error);
  return /does not contribute RPC/i.test(message)
    ? { problem: "That machine has an older version of this plugin.", fix: "Update Send to Paseo on that machine, then paste the token again.", retry: false }
    : { problem: "Couldn't reach Paseo.", fix: "Check the connection to this machine, then try again.", retry: true };
}

/**
 * The plugin's icon at the size Slack takes (a square of 512 to 2000 px), for the person's own app. Slack only accepts
 * it by hand, under Basic Information > Display Information: a manifest can't carry one. In the repo, not the package,
 * so it's a plain address that works from any install.
 */
export const SLACK_ICON_URL = "https://raw.githubusercontent.com/tomgrin10/send-to-paseo/main/docs/media/slack-app-icon.png";

/**
 * Offered once there's an app to give it to: Create was pressed (`pressed`; only Slack sees it finish) or a token is
 * here. Gone once the setup has been used, and while there's a token to replace.
 */
export function slackIconOffered(steps: ReturnType<typeof slackSetupSteps>, connection: Pick<SlackConnection, "token">, pressed: boolean): boolean {
  return (pressed || steps.created) && !steps.used && connection.token === null;
}
