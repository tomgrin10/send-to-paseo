import { z } from "zod";

/**
 * Reads the messages that Send to Paseo wrote from Slack until 3.0.0, so old chats keep their "From Slack" card. Nothing
 * here sends, and no new message has this shape.
 */

const SlackReplyModeSchema = z.enum(["draft", "post", "none"]);
type SlackReplyMode = z.infer<typeof SlackReplyModeSchema>;

const HEADER = /^\[Sent from Slack — ([A-Z0-9]+)\]$/;

/** Reads "bob (U0BOB)" or "U0BOB" back. */
function unname(value: string | null): { name: string | null; id: string | null } {
  if (value === null) return { name: null, id: null };
  const both = /^(.*) \(([A-Z0-9]+)\)$/.exec(value);
  return both ? { name: both[1]!, id: both[2]! } : { name: null, id: value };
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
