import { registerSettingsFeed } from "./server/settings-feed/index";
import { contributeAgentTools } from "./server/native-tools";
import { displayFeed, displayPreferences } from "./shared/display";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  addAdditionalMachine,
  clearRecentSends,
  dispatchesForAgent,
  getSummary,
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
import { getBridgeStatus, restartBridge, runBridge } from "./server/bridge";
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

export default function contribute(server: PluginServerContext) {
  // A failed send also shows in Follow-up's Needs you when Follow-up is there; only then does the red dot go.
  const attention = sendAttention(invokePlugin);
  observeRecentSends((recent) => attention.observe(recent));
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
    const [status, current] = await Promise.all([getBridgeStatus(), settings.read()]);
    const last = current.recentSends[0];
    return {
      state: status.state,
      paired: status.paired,
      lastSendAt: last?.at ?? null,
      // Off while Follow-up shows the failure in Needs you (`dotForLastSend`); without Follow-up, as always.
      lastSendFailed: attention.dotForLastSend(current.recentSends),
    };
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

  const stopBridge = runBridge();
  // Connect now, not on the first popover: the click path never pays for a daemon connect (warm-daemon-connection).
  warmDaemon();
  // The held daemon connection closes after the bridge has stopped serving requests.
  return async () => {
    observeRecentSends(null);
    attention.stop();
    stopDisplayFeed();
    removeTools();
    await stopBridge();
    await closeDaemon();
  };
}
