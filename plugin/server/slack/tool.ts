import { defineAgentTool } from "@getpaseo/plugin/server";
import { lstat, readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { z } from "zod";
import { NEW_AGENT_TARGET, REPLY_MODE_LABELS, SlackReplyModeSchema, completeSlack, slackAppHeld, slackCreateUrl, type SlackTokenBox } from "../../shared/slack";
import { menuThere } from "../../shared/slack-plugin";
import { appPages, readToken } from "../../shared/slack-setup/index.mjs";
import type { SlackChange, SlackSettings } from "./service";

/**
 * What a person sees and does in Settings, Slack, for agents. A token never goes in or out as text: it comes from an
 * attached secret's file, which only this plugin reads. What can't simply be undone is said first and done with `confirm`.
 */
type View = ReturnType<typeof completeSlack<Awaited<ReturnType<SlackSettings["read"]>>>>;

const KEY = { app: "app-level token (xapp-…)", bot: "bot token (xoxb-…)" } as const;
const saved = ({ config }: View) => ({ app: config.appTokenPreview !== null, bot: config.botTokenPreview !== null });
const inTeam = (name: string, team: string | null) => `${name}${team === null ? "" : ` in ${team}`}`;

/** Settings, Slack, in a few lines. Never a token, not even its preview. */
function describe(v: View): string {
  const { config: c, connection, via } = v, has = saved(v), all = has.app && has.bot, there = menuThere(via);
  const project = c.defaultProjectId === null ? null : v.projects.find((p) => p.id === c.defaultProjectId)?.name ?? c.defaultProjectId;
  const claim = c.pendingClaim;
  const pages = appPages(c.appId);
  return [
    via === null ? null
      : via === "works" ? "The message menu works through the plugin Slack for Paseo."
        : via === "permission" ? "The plugin Slack for Paseo has the message menu, but its Slack app needs one more permission. Its settings say how."
          : via === "not-connected" ? "The plugin Slack for Paseo has the message menu, but isn't connected to Slack right now. Its settings say why."
            : via === "unknown" ? "Couldn't ask the plugin Slack for Paseo whether it has the message menu."
              : "The plugin Slack for Paseo is here too. Its Slack app can have this menu, chosen in its settings (or with its tool slack_setup), so no second app is needed.",
    slackAppHeld(c, connection) ? `The Slack app made here: ${connection.detail} Don't delete the app: it may be in use.`
      : all && !c.enabled ? "The Slack app made here is off."
        : all ? `The Slack app made here: ${connection.state === "connected" ? `connected to ${c.teamName ?? "Slack"}` : connection.detail?.replace(/\.$/, "") ?? (connection.state === "connecting" ? "connecting" : "not connected")}.${there && connection.state === "connected" ? " So Slack shows Send to Paseo twice in the menu, until this app is turned off and deleted in Slack." : ""}`
          : null,
    all && connection.popupError !== null ? `Slack wouldn't open the last pop-up (${connection.popupError}). Check that both tokens come from the same Slack app.` : null,
    all || there ? null : [
      has.app || has.bot ? `Slack isn't set up yet: the ${KEY[has.app ? "bot" : "app"]} is missing.` : "Slack isn't set up. To set it up:",
      has.app || has.bot ? null : `1. The user opens this link, picks the workspace and presses Next and Create: ${slackCreateUrl(c.appName)}`,
      `2. ${has.app ? "" : `On ${pages.appLevelTokens} they make an app-level token with connections:write (xapp-…). `}${has.bot ? "" : `On ${pages.install} they install the app and copy the bot token (xoxb-…).`}`.trim(),
      "3. They attach what is missing as secrets, or paste it in Settings. Never into the chat. Then use do: keys with the files.",
    ].filter(Boolean).join("\n"),
    all && (!there || (c.enabled && !slackAppHeld(c, connection))) ? c.ownerUserId !== null ? `Owner: ${inTeam(c.ownerName ?? c.ownerUserId, c.ownerTeamDomain ?? c.ownerTeamId)}. Only they can use it.`
      : claim !== null ? `${inTeam(claim.name ?? claim.userId, claim.teamDomain ?? claim.teamId)} (${claim.userId}) asks to use it. do: allow or do: deny, with user: "${claim.userId}".`
        : "Nobody uses it yet. The person presses Send to Paseo on a message in Slack once, and is then allowed here." : null,
    `Defaults: new agents start in ${project ?? "no project yet"}. Sends go to ${c.defaultTarget === NEW_AGENT_TARGET ? "a new agent" : `the agent ${v.agents.find((a) => a.id === c.defaultTarget)?.label ?? "with the id"} (${c.defaultTarget})`}. Reply: ${REPLY_MODE_LABELS[c.replyMode]}. The pop-up is ${c.skipModal ? "skipped" : "shown"}.${c.postHint === "" ? "" : ` Agents post to Slack with: ${c.postHint}`}`,
  ].filter((line) => line !== null).join("\n");
}

function data(v: View) {
  const { config: c, connection } = v, held = slackAppHeld(c, connection);
  return {
    throughSlackForPaseo: v.via,
    ownApp: { on: c.enabled && !held, state: connection.state, mayBeUsedBySlackForPaseo: held, saved: saved(v), app: c.appId, team: c.teamName, name: c.appName },
    owner: c.ownerUserId === null ? null : { user: c.ownerUserId, name: c.ownerName },
    asks: c.pendingClaim === null ? null : { user: c.pendingClaim.userId, name: c.pendingClaim.name, team: c.pendingClaim.teamDomain ?? c.pendingClaim.teamId },
    defaults: { project: c.defaultProjectId, sendTo: c.defaultTarget, reply: c.replyMode, skipPopup: c.skipModal, howToPost: c.postHint },
    projects: v.projects,
  };
}

/** One token from an attached secret: only from Paseo's secrets folder, wherever a link in it points. */
async function secret(path: string): Promise<string> {
  const folder = resolve(process.env.PASEO_HOME ?? join(homedir(), ".paseo"), "secrets");
  const root = await realpath(folder).catch(() => folder), full = await realpath(resolve(path)).catch(() => null);
  if (full === null || !full.startsWith(root + sep)) throw new Error("A token has to be a file in Paseo's secrets folder. Ask the user to attach it as a secret.");
  const info = await lstat(full);
  if (!info.isFile() || info.size > 1_000) throw new Error("That file isn't a Slack token.");
  return (await readFile(full, "utf8")).trim();
}

export function slackTool(slack: SlackSettings, wait: { ms: number; every: number } = { ms: 4_000, every: 100 }) {
  const look = async () => completeSlack(await slack.read());
  /** A connection takes a moment: what it became, rather than "connecting". */
  const settled = async () => {
    for (const end = Date.now() + wait.ms; ;) {
      const v = await look();
      if (v.connection.state !== "connecting" || Date.now() >= end) return v;
      await new Promise((next) => setTimeout(next, wait.every));
    }
  };
  const answer = (v: View, first: string | null, did: boolean) => ({ text: [first, describe(v)].filter(Boolean).join("\n"), structuredContent: { ...(did ? { done: true } : {}), ...data(v) } });
  const no = (text: string) => ({ text, structuredContent: { done: false, why: text } });
  const ask = (what: string) => ({ text: `${what} Nothing has changed yet. Tell the user, and call again with confirm: true once they agree.`, structuredContent: { done: false, needsConfirm: true } });
  return defineAgentTool({
    name: "send_to_paseo_slack",
    description: "See or change Send to Paseo's Slack settings: the message menu in Slack that sends a message to an agent. Without `do` it only looks, and says what comes next.",
    input: z.object({
      do: z.enum(["look", "defaults", "on", "off", "keys", "remove-keys", "allow", "deny", "reset-owner", "name"]).default("look")
        .describe("defaults: what the pop-up starts with. on, off: this plugin's own Slack app; on also takes it back from Slack for Paseo once that no longer uses it. keys: save its tokens. allow, deny: the person who asks to use it. What can't simply be undone first says what will happen"),
      project: z.string().max(400).nullable().optional().describe("For defaults: where new agents start, a project's id or name as look lists them, or null for none"),
      sendTo: z.string().max(200).optional().describe("For defaults: \"new\" for a new agent, an agent's id, or \"me\" for yourself"),
      reply: SlackReplyModeSchema.optional().describe("For defaults: post the reply as the user, only draft it, or none"),
      howToPost: z.string().max(300).optional().describe("For defaults: how agents post to Slack, when it isn't slack_send_message; \"\" for the usual way"),
      skipPopup: z.boolean().optional().describe("For defaults: send at once with these defaults, without the pop-up"),
      appKeyFile: z.string().max(4_096).optional().describe("For keys: the path of the attached secret with the app-level token (xapp-). Never read the file."),
      botKeyFile: z.string().max(4_096).optional().describe("For keys: the path of the attached secret with the bot token (xoxb-). Never read the file."),
      key: z.enum(["app", "bot"]).optional().describe("For remove-keys: only this one; both without it"),
      user: z.string().max(64).optional().describe("For allow and deny: the Slack user id that look shows"),
      name: z.string().max(80).optional().describe("For name: whose app it is, shown on the next app made from here; \"\" for none"),
      confirm: z.boolean().optional().describe("The user agreed. For allow, reset-owner, remove-keys, and keys when a token is saved already"),
    }).strict(),
    async execute(i, { agent, signal }) {
      if (signal.aborted) throw new Error("Tool call cancelled.");
      try {
        if (i.do === "look") return answer(await look(), null, false);
        const v = await look(), has = saved(v);
        switch (i.do) {
          case "defaults": {
            const change: SlackChange = {};
            if (i.project !== undefined) {
              const named = v.projects.filter((p) => p.name === i.project), project = v.projects.find((p) => p.id === i.project) ?? (named.length === 1 ? named[0] : undefined);
              if (i.project !== null && project === undefined) return no(v.projects.length === 0 ? "Paseo has no projects, or couldn't list them right now." : named.length > 1 ? "Several projects have that name. Use the id." : `There is no such project. There are: ${v.projects.map((p) => `${p.name} (${p.id})`).join(", ")}.`);
              change.defaultProjectId = project?.id ?? null;
            }
            if (i.sendTo !== undefined) {
              const to = i.sendTo === "me" ? agent.id : i.sendTo;
              if (to !== NEW_AGENT_TARGET && !v.agents.some((a) => a.id === to)) return no("That agent isn't in the list Settings offers. It has the newest agents that nobody else started and that aren't archived; it is empty while Paseo can't be asked.");
              change.defaultTarget = to;
            }
            if (i.reply !== undefined) change.replyMode = i.reply;
            if (i.howToPost !== undefined) change.postHint = i.howToPost;
            if (i.skipPopup !== undefined) change.skipModal = i.skipPopup;
            if (Object.keys(change).length === 0) return no("Say what to change: project, sendTo, reply, howToPost or skipPopup.");
            await slack.update(change);
            return answer(await look(), "Saved.", true);
          }
          case "on": {
            if (!has.app || !has.bot) return no(`There is no Slack app to turn on.\n${describe(v)}`);
            await slack.update({ enabled: true });
            const after = await settled();
            return slackAppHeld(after.config, after.connection) ? no("Slack for Paseo still uses this Slack app, or couldn't be asked, so it stays there. Disconnect it in that plugin first, then turn this on.") : answer(after, null, true);
          }
          case "off": await slack.update({ enabled: false }); return answer(await look(), null, true);
          case "keys": {
            const files = ([["app", i.appKeyFile], ["bot", i.botKeyFile]] as const).filter((f): f is readonly [SlackTokenBox, string] => f[1] !== undefined);
            if (files.length === 0) return no("Say which file: appKeyFile, botKeyFile or both. Ask the user to attach the tokens as secrets.");
            const over = files.map(([box]) => box).filter((box) => has[box]);
            if (over.length > 0 && !i.confirm) return ask(`This replaces the saved ${over.map((box) => KEY[box]).join(" and ")}. The old one can't be brought back from here.`);
            // Both files are read, and are of the right kind, before anything is saved.
            const tokens = await Promise.all(files.map(async ([box, path]) => [box, await secret(path)] as const));
            for (const [box, text] of tokens) if (readToken(text).kind !== box) return no(`The file given for the ${KEY[box]} isn't one. Nothing was saved.`);
            const done: SlackTokenBox[] = [];
            for (const [box, text] of tokens) {
              const { trouble } = await slack.paste(box, text);
              if (trouble !== null) return no(`The ${KEY[box]} wasn't saved. ${trouble.problem} ${trouble.fix}${done.length === 0 ? "" : ` The ${KEY[done[0]!]} was saved.`}`);
              done.push(box);
            }
            return answer(await settled(), "Saved.", true);
          }
          case "remove-keys": {
            const boxes = (i.key === undefined ? ["app", "bot"] as const : [i.key]).filter((box) => has[box]);
            if (boxes.length === 0) return no("There is no such token here.");
            if (!i.confirm) return ask(`This deletes the saved ${boxes.map((box) => KEY[box]).join(" and ")} here, so this plugin's own Slack app stops working until the user attaches or pastes ${boxes.length === 1 ? "it" : "them"} again. The app itself stays in Slack.`);
            for (const box of boxes) await slack.update({ removeToken: box });
            return answer(await look(), "Removed.", true);
          }
          case "allow": case "deny": {
            const claim = v.config.pendingClaim;
            if (claim === null) return no("Nobody is asking to use it.");
            if (i.user !== claim.userId) return no(`Say who: ${inTeam(claim.name ?? claim.userId, claim.teamDomain ?? claim.teamId)} asks, user: "${claim.userId}".`);
            if (i.do === "allow" && !i.confirm) return ask(`This makes ${inTeam(claim.name ?? claim.userId, claim.teamDomain ?? claim.teamId)} (${claim.userId}) the owner: they can start agents on this computer that reply as the user. Allow it only if that is the user's own Slack account.`);
            await slack.update({ answerClaim: { userId: claim.userId, allow: i.do === "allow" } });
            return answer(await look(), null, true);
          }
          case "reset-owner":
            if (v.config.ownerUserId === null) return no("Nobody owns it yet.");
            if (!i.confirm) return ask(`This forgets the owner, ${v.config.ownerName ?? v.config.ownerUserId}. The menu does nothing until somebody asks from Slack again and is allowed here.`);
            await slack.update({ resetOwner: true });
            return answer(await look(), null, true);
          case "name":
            if (i.name === undefined) return no("Say the name.");
            await slack.update({ appName: i.name });
            return answer(await look(), "Saved. It shows on the next app made from here.", true);
        }
      } catch (error) {
        return no(error instanceof Error ? error.message : String(error));
      }
    },
  });
}
