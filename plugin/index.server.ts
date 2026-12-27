import { registerSettingsFeed } from "./server/settings-feed/index";
import { contributeAgentTools } from "./server/native-tools";
import { displayFeed, displayPreferences } from "./shared/display";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  addAdditionalMachine,
  clearRecentSends,
  dispatchesForAgent,
  getSummary,
  summaryFeed,
  enablePrivateAccess,
  getConnectionCode,
  getStatus,
  removeAdditionalMachine,
  regenerateToken,
  revealToken,
  testAdditionalMachine,
  updateAdditionalMachine,
  updateConfig,
} from "./shared/contracts";
import { bridgeState, getBridgeStatus, observeBridgeState, restartBridge, runBridge } from "./server/bridge";
import { ValueFeed, serveFeed } from "./server/feed";
import { closeDaemon, invokePlugin, warmDaemon } from "./server/daemon";
import { sendAttention } from "./server/attention";
import { dependencySnapshot } from "./server/deps";
import {
  listAgentProfiles,
  listEffectiveProviders,
  listModes,
  resolveSelectedProfile,
} from "./server/resolve";
import { observeRecentSends, settings } from "./server/settings";
import {
  addMachineFromCode,
  enableMachinePrivateAccess,
  getMachineConnectionCode,
  publicMachine,
  testMachine,
} from "./server/peers";
import { requireServerTarget } from "./server/target";
import { appNameFromGitUser, getSlack, liveClaim, pasteSlackToken, updateSlack, type SlackConfig } from "./shared/slack";
import { cleanName, readToken } from "./shared/slack-setup/index.mjs";
import { pasteToken } from "./server/slack/setup";
import { readGitUserName } from "./server/git";
import { runSlack } from "./server/slack/index";
import { MenuThroughPlugin } from "./server/slack/via-plugin";
import { slackMenu, slackOffer } from "./shared/slack-plugin";
import { listSlackAgents, listSlackProjects } from "./server/slack/send";
import { previewToken, type Settings } from "./server/settings";
import { withPaseo } from "./server/daemon";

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

export default function contribute(server: PluginServerContext) {
  // The sidebar row's summary, pushed on Paseo 0.16+ whenever the bridge state, a save (pairing, a send) or Follow-up's
  // hold on the failure changes; an older host refuses the feed and the row keeps its 15 s read (`push-before-poll`).
  const readSummary = async () => {
    const current = await settings.read();
    return {
      state: bridgeState(),
      paired: current.paired,
      lastSendAt: current.recentSends[0]?.at ?? null,
      // Off while Follow-up shows the failure in Needs you (`dotForLastSend`); without Follow-up, as always.
      lastSendFailed: attention.dotForLastSend(current.recentSends),
      // Someone asked to use the Slack shortcut and only Allow in Paseo can make them its owner.
      slackClaimPending: current.slack.ownerUserId === null && liveClaim(current.slack.pendingClaim) !== null,
    };
  };
  const summary = new ValueFeed(readSummary);
  // A failed send also shows in Follow-up's Needs you when Follow-up is there; only then does the red dot go.
  const attention = sendAttention(invokePlugin, undefined, () => void summary.changed());
  serveFeed(server, summaryFeed, summary, async (input) => requireServerTarget((input as { serverId: string }).serverId));
  observeBridgeState(() => void summary.changed());
  observeRecentSends((recent) => { attention.observe(recent); void summary.changed(); });
  void settings.read().then((current) => attention.observe(current.recentSends), () => undefined);
  const removeTools = contributeAgentTools(server);
  const stopDisplayFeed = registerSettingsFeed(server, displayFeed, server.registerSettings(displayPreferences));
  server.handle(getStatus, async ({ serverId }, { paseo }) => {
    await requireServerTarget(serverId);
    const current = await settings.read();
    const profile = await resolveSelectedProfile(paseo);
    const [status, providerResult, catalog, profileResult, deps] = await Promise.all([
      getBridgeStatus(),
      listEffectiveProviders(paseo, profile),
      listModes(paseo),
      listAgentProfiles(paseo),
      // Cached; a warm snapshot costs nothing, a cold one costs two --version
      // calls and one `gh auth status`, each individually timed out.
      dependencySnapshot(),
    ]);
    return {
      status,
      providers: providerResult.providers,
      providersError: providerResult.error ?? catalog.error,
      modes: catalog.modes,
      profiles: profileResult.profiles,
      profilesError: profileResult.error,
      recentSends: current.recentSends,
      dependencies: deps.dependencies,
      additionalMachines: current.additionalMachines.map(publicMachine),
    };
  });

  server.handle(getSummary, async ({ serverId }) => {
    await requireServerTarget(serverId);
    return readSummary();
  });

  server.handle(dispatchesForAgent, async ({ serverId, agentId }) => {
    await requireServerTarget(serverId);
    const current = await settings.read();
    return { sends: current.recentSends.filter((send) => send.agentId === agentId) };
  });

  server.handle(revealToken, async ({ serverId }) => {
    await requireServerTarget(serverId);
    return { token: (await settings.read()).token };
  });

  server.handle(regenerateToken, async ({ serverId }) => {
    await requireServerTarget(serverId);
    return { token: (await settings.regenerateToken()).token };
  });

  server.handle(
    updateConfig,
    async ({
      serverId,
      port,
      defaultProvider,
      defaultProfileId,
      defaultModeId,
      agentDispatch,
      externalBridgeUrl,
    }) => {
      await requireServerTarget(serverId);
      const before = await settings.read();
      const patch: {
        port?: number;
        defaultProvider?: string | null;
        defaultProfileId?: string | null;
        defaultModeId?: string | null;
        agentDispatch?: "new" | "main";
        externalBridgeUrl?: string | null;
      } = {};
      if (port !== undefined) patch.port = port;
      if (defaultProvider !== undefined) patch.defaultProvider = defaultProvider;
      if (defaultProfileId !== undefined) patch.defaultProfileId = defaultProfileId;
      if (defaultModeId !== undefined) patch.defaultModeId = defaultModeId;
      if (agentDispatch !== undefined) patch.agentDispatch = agentDispatch;
      if (externalBridgeUrl !== undefined) patch.externalBridgeUrl = externalBridgeUrl;
      await settings.update(patch);
      // Only rebinding the listener needs a restart; a provider or mode change
      // does not.
      if (port !== undefined && port !== before.port) {
        const status = await restartBridge();
        return { status, error: status.error };
      }
      const status = await getBridgeStatus();
      return { status, error: status.error };
    },
  );

  server.handle(clearRecentSends, async ({ serverId }) => {
    await requireServerTarget(serverId);
    return { removed: await settings.clearRecentSends() };
  });

  server.handle(addAdditionalMachine, async ({ serverId, connectionCode }) => {
    await requireServerTarget(serverId);
    return { machine: await addMachineFromCode(connectionCode) };
  });

  server.handle(updateAdditionalMachine, async ({ serverId, id, label, enabled }) => {
    await requireServerTarget(serverId);
    const current = await settings.read();
    const before = current.additionalMachines.find((machine) => machine.id === id);
    if (before === undefined) throw new Error("That additional Paseo machine no longer exists.");
    await settings.updateAdditionalMachine(id, {
      ...(label === undefined ? {} : { label }),
      ...(enabled === undefined ? {} : { enabled }),
    });
    const after = (await settings.read()).additionalMachines.find((machine) => machine.id === id);
    if (after === undefined) throw new Error("That additional Paseo machine no longer exists.");
    return { machine: publicMachine(after) };
  });

  server.handle(removeAdditionalMachine, async ({ serverId, id }) => {
    await requireServerTarget(serverId);
    return { removed: await settings.removeAdditionalMachine(id) };
  });

  server.handle(testAdditionalMachine, async ({ serverId, id }) => {
    await requireServerTarget(serverId);
    const machine = (await settings.read()).additionalMachines.find((item) => item.id === id);
    if (machine === undefined) {
      return { ok: false, machineName: null, detail: "That additional Paseo machine no longer exists." };
    }
    return testMachine(machine);
  });

  server.handle(getConnectionCode, async ({ serverId }) => {
    await requireServerTarget(serverId);
    return getMachineConnectionCode();
  });
  server.handle(enablePrivateAccess, async ({ serverId }) => {
    await requireServerTarget(serverId);
    return enableMachinePrivateAccess();
  });

  // The Slack shortcut: off by default, independent of the bridge and of pairing.
  const slack = runSlack();
  void slack.reconcile().catch((error: unknown) => console.error("[send-to-paseo] Slack didn't start", String(error)));

  // The same menu through Slack for Paseo, when that plugin is there and the person chose it there.
  const menu = new MenuThroughPlugin({ invoke: invokePlugin });
  server.handle(slackMenu, (call) => menu.handle(call));
  server.handle(slackOffer, async () => { await menu.offer(); return {}; });
  menu.start();

  server.handle(getSlack, async ({ serverId }) => {
    await requireServerTarget(serverId);
    const current = await settings.read();
    // Best-effort lists for the pickers: an unreachable daemon leaves them empty, never fails the screen.
    const [{ via }, projects, agents] = await Promise.all([
      menu.status(),
      listSlackProjects().catch(() => []),
      withPaseo((paseo) => listSlackAgents(paseo)).catch(() => []),
    ]);
    const suggested = current.slack.appName === null ? appNameFromGitUser(await readGitUserName()) : null;
    return { config: slackConfig(current.slack, suggested), connection: slack.connection(), projects, agents, via };
  });

  server.handle(updateSlack, async ({ serverId, enabled, removeToken, defaultTarget, defaultProjectId, replyMode, skipModal, resetOwner, answerClaim, appName, postHint }) => {
    await requireServerTarget(serverId);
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
    const suggested = next.slack.appName === null ? appNameFromGitUser(await readGitUserName()) : null;
    return { config: slackConfig(next.slack, suggested), connection: slack.connection() };
  });

  server.handle(pasteSlackToken, async ({ serverId, box, text }) => {
    await requireServerTarget(serverId);
    const result = await pasteToken(box, text, { fetch, read: async () => (await settings.read()).slack, save: async (patch) => (await settings.updateSlack(patch)).slack });
    if (result.saved !== null) await slack.accepted(result.saved);
    const current = await settings.read();
    const suggested = current.slack.appName === null ? appNameFromGitUser(await readGitUserName()) : null;
    return { ...result, config: slackConfig(current.slack, suggested), connection: slack.connection() };
  });

  const stopBridge = runBridge();
  // Connect now, not on the first popover: the click path never pays for a daemon connect (warm-daemon-connection).
  warmDaemon();
  // The held daemon connection closes after the bridge has stopped serving requests.
  return async () => {
    observeRecentSends(null);
    observeBridgeState(null);
    attention.stop();
    stopDisplayFeed();
    removeTools();
    slack.stop();
    menu.stop();
    await stopBridge();
    await closeDaemon();
  };
}
