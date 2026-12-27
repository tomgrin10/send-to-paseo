import { appNameFromGitUser, liveClaim, type SlackConfig, type SlackConnection, type SlackReplyMode, type SlackTokenBox, type SlackTokenTrouble } from "../../shared/slack";
import type { SlackVia } from "../../shared/slack-plugin";
import { cleanName, readToken } from "../../shared/slack-setup/index.mjs";
import { withPaseo } from "../daemon";
import { readGitUserName } from "../git";
import { previewToken, settings, type Settings } from "../settings";
import type { SlackRuntime } from "./index";
import { listSlackAgents, listSlackProjects } from "./send";
import { pasteToken } from "./setup";
import type { MenuThroughPlugin } from "./via-plugin";

/** Everything Settings does with Slack, in one place: the page's RPCs and the agent tool both go through here. */
export interface SlackChange {
  enabled?: boolean;
  removeToken?: SlackTokenBox;
  defaultTarget?: string;
  defaultProjectId?: string | null;
  replyMode?: SlackReplyMode;
  skipModal?: boolean;
  resetOwner?: boolean;
  postHint?: string;
  appName?: string;
  answerClaim?: { userId: string; allow: boolean };
}
type Now = { config: SlackConfig; connection: SlackConnection };
export interface SlackSettings {
  read(): Promise<Now & { projects: { id: string; name: string }[]; agents: { id: string; label: string }[]; via: SlackVia | null }>;
  update(change: SlackChange): Promise<Now>;
  paste(box: SlackTokenBox, text: string): Promise<Now & { saved: SlackTokenBox | null; trouble: SlackTokenTrouble | null }>;
}

function slackConfig(slack: Settings["slack"], suggestedName: string | null): SlackConfig {
  return {
    enabled: slack.enabled,
    appTokenPreview: slack.appToken === null ? null : previewToken(slack.appToken),
    botTokenPreview: slack.botToken === null ? null : previewToken(slack.botToken),
    appId: slack.appToken === null ? null : readToken(slack.appToken).appId,
    teamName: slack.teamName,
    ownerUserId: slack.ownerUserId,
    ownerTeamId: slack.ownerTeamId,
    ownerName: slack.ownerName,
    ownerTeamDomain: slack.ownerTeamDomain,
    pendingClaim: slack.ownerUserId === null ? liveClaim(slack.pendingClaim) : null,
    postHint: slack.postHint ?? "",
    appName: slack.appName ?? suggestedName ?? "",
    defaultTarget: slack.defaultTarget,
    defaultProjectId: slack.defaultProjectId,
    replyMode: slack.replyMode,
    skipModal: slack.skipModal,
  };
}

export function slackSettings(slack: SlackRuntime, menu: Pick<MenuThroughPlugin, "status">): SlackSettings {
  const now = async (current: Settings): Promise<Now> => ({
    config: slackConfig(current.slack, current.slack.appName === null ? appNameFromGitUser(await readGitUserName()) : null),
    connection: slack.connection(),
  });
  return {
    async read() {
      const current = await settings.read();
      // Best-effort lists for the pickers: an unreachable daemon leaves them empty, never fails the screen.
      const [{ via }, projects, agents] = await Promise.all([
        menu.status(),
        listSlackProjects().catch(() => []),
        withPaseo((paseo) => listSlackAgents(paseo)).catch(() => []),
      ]);
      return { ...(await now(current)), projects, agents, via };
    },
    async update({ enabled, removeToken, defaultTarget, defaultProjectId, replyMode, skipModal, resetOwner, answerClaim, appName, postHint }) {
      const patch: Partial<Settings["slack"]> = {};
      if (removeToken === "app") patch.appToken = null;
      if (removeToken === "bot") Object.assign(patch, { botToken: null, teamName: null });
      if (enabled !== undefined) patch.enabled = enabled;
      if (defaultTarget !== undefined) patch.defaultTarget = defaultTarget;
      if (defaultProjectId !== undefined) patch.defaultProjectId = defaultProjectId;
      if (replyMode !== undefined) patch.replyMode = replyMode;
      if (skipModal !== undefined) patch.skipModal = skipModal;
      if (appName !== undefined) patch.appName = cleanName(appName);
      if (postHint !== undefined) patch.postHint = postHint.trim() === "" ? null : postHint.trim().replace(/\s+/g, " ");
      if (resetOwner === true) {
        patch.ownerUserId = null;
        patch.ownerTeamId = null;
        patch.ownerName = null;
        patch.ownerTeamDomain = null;
        patch.pendingClaim = null;
      }
      if (answerClaim !== undefined && !(await settings.answerSlackClaim(answerClaim.userId, answerClaim.allow))) {
        throw new Error("That request is no longer waiting: it was answered, it lapsed, or someone already owns the shortcut.");
      }
      const next = await settings.updateSlack(patch);
      // "Couldn't ask" counts as in use: two connections to one app lose messages.
      if (enabled === true) await slack.takeBack(async () => { const { via, status } = await menu.status(); return via === "unknown" || (status !== null && status.app === readToken(next.slack.appToken ?? "").appId); });
      await slack.reconcile();
      return now(next);
    },
    async paste(box, text) {
      const result = await pasteToken(box, text, { fetch, read: async () => (await settings.read()).slack, save: async (patch) => (await settings.updateSlack(patch)).slack });
      if (result.saved !== null) await slack.accepted(result.saved);
      return { ...result, ...(await now(await settings.read())) };
    },
  };
}
