import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { LABEL_ORIGIN, buildAgentDeepLink } from "../../shared/contracts";
import { NEW_AGENT_TARGET, channelLabel, composeSlackPrompt, slackAgentTitle } from "../../shared/slack";
import { invokePlugin, requireServerId, withPaseo } from "../daemon";
import { isDryRun } from "../send";
import { sendToExisting } from "../send-message";
import { profileProviderId, resolveDefaultMode, resolveDefaultProvider, resolveSelectedProfile } from "../resolve";
import { settings } from "../settings";
import type { SlackSendInput } from "./app";
import { agentDisplayTitle, isRoot, listLiveAgents, listWorkspaceAgents, selectMainAgent, type ListedAgent } from "../main-agent";
import { pluginCaller, type CallPlugin } from "../call-plugin/index";
import { sortProjects, type ProjectOption, type TargetOptions } from "./views";
import { WORKSPACE_TARGET, buildTargets, readFollowIndex, type FollowIndex, type TargetWorkspace } from "./targets";

/**
 * A Slack message into Paseo, on the same machinery as a PR send: the one held daemon connection (`withPaseo`), the
 * provider / profile / mode defaults, the agent labels, and Recent sends. It reads nothing from the browser side: no
 * pairing, no bridge token, no page, so it works with the Chrome extension absent.
 *
 * A new agent gets its own worktree in the default project (git), or the project folder itself (not git); an existing
 * agent is messaged in place, without ever replacing its turn (`sendToExisting`), as the main-agent path does.
 */

type PaseoApi = PluginHandlerContext["paseo"];
type PaseoWorkspace = Awaited<ReturnType<PaseoApi["workspaces"]["list"]>>["entries"][number];
type PaseoWorkspaceHandle = ReturnType<PaseoApi["workspaces"]["ref"]>;
type PaseoProject = Awaited<ReturnType<PaseoApi["projects"]["list"]>>["projects"][number];

export const LABEL_SLACK = "send-to-paseo/slack";
const READY_TIMEOUT_MS = 60_000;
const READY_POLL_MS = 750;
const PARENT_AGENT_LABEL = "paseo.parent-agent-id";
const AGENT_OPTIONS = 20;
const WORKSPACE_PAGES = 10;

function projectName(project: PaseoProject): string {
  return project.projectCustomName ?? project.projectDisplayName;
}

/** The settings screen's project list: every project Paseo knows. */
export async function listSlackProjects(): Promise<{ id: string; name: string }[]> {
  return withPaseo(async (paseo) => {
    const { projects } = await paseo.projects.list();
    return projects.map((project) => ({ id: project.projectId, name: projectName(project) }));
  });
}

/** The settings screen's agents: the most recent root agents, labelled "<title> · <workspace>". Subagents are never offered. */
export async function listSlackAgents(paseo: PaseoApi): Promise<{ id: string; label: string }[]> {
  const [agents, workspaces] = await Promise.all([listLiveAgents(paseo), listWorkspaces(paseo)]);
  const names = new Map(workspaces.map((workspace) => [workspace.id, workspace.name]));
  return agents.filter((agent) => agent.archivedAt == null && isRoot(agent)).slice(0, AGENT_OPTIONS).map((agent) => {
    const where = names.get(agent.workspaceId ?? "");
    return { id: agent.id, label: where ? `${agentDisplayTitle(agent)} · ${where}` : agentDisplayTitle(agent) };
  });
}

async function listWorkspaces(paseo: PaseoApi): Promise<PaseoWorkspace[]> {
  const workspaces: PaseoWorkspace[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < WORKSPACE_PAGES; page += 1) {
    const result = await paseo.workspaces.list({ page: { limit: 200, ...(cursor === undefined ? {} : { cursor }) } });
    workspaces.push(...result.entries);
    cursor = result.pageInfo.nextCursor ?? undefined;
    if (!result.pageInfo.hasMore || cursor === undefined) break;
  }
  return workspaces;
}

type AgentSnapshot = { id: string; title?: string | null; archivedAt?: string | null; labels: Record<string, string> };
type ProjectSnapshot = { workspaceName?: string | null; projectName: string } | null;

/** Root and not archived: the only agents a Slack message may go to. */
function eligible(agent: AgentSnapshot): boolean {
  return agent.archivedAt == null && !(agent.labels[PARENT_AGENT_LABEL] ?? "").trim();
}

function agentLabel(agent: AgentSnapshot, project: ProjectSnapshot): string {
  const title = agent.title?.trim() || `Agent ${agent.id.slice(0, 7)}`;
  const where = project?.workspaceName ?? project?.projectName;
  return where ? `${title} · ${where}` : title;
}

/**
 * The agent the modal named, looked up by id: it may have left the newest 20 since the modal opened. Still only a
 * root agent that isn't archived; anything else is "gone".
 */
export async function findSlackAgent(
  paseo: { agents: { ref(id: string): { refresh(): Promise<{ agent: AgentSnapshot; project: ProjectSnapshot } | null> } } },
  agentId: string,
): Promise<{ id: string; label: string } | null> {
  const found = await paseo.agents.ref(agentId).refresh().catch(() => null);
  if (found === null || found.agent.id !== agentId || !eligible(found.agent)) return null;
  return { id: found.agent.id, label: agentLabel(found.agent, found.project) };
}

interface PaseoTargets {
  workspaces: readonly TargetWorkspace[];
  agents: readonly ListedAgent[];
  projects: ProjectOption[];
}

/**
 * Reads everything the modal can send to: Paseo's answer first, then again with what Follow-up adds (PRs, linked items,
 * goals and main agents, over the reads its own Home uses). Follow-up is optional: absent means the search covers what
 * Paseo knows; couldn't-ask (slow, restarting) keeps its last answer and never reads as "nothing".
 */
export function targetReader(readPaseo: () => Promise<PaseoTargets>, ask: CallPlugin): (publish: (options: TargetOptions) => void) => Promise<void> {
  let last: FollowIndex | null = null;
  const readFollowUp = async (): Promise<FollowIndex | null> => {
    const [list, linked] = await Promise.all([ask("follow-up", "follow.list", {}), ask("follow-up", "follow.linked-index", {})]);
    if (list.status === "absent") return null;
    if (list.status === "unknown") return last;
    return readFollowIndex(list.value, linked.status === "ok" ? linked.value : null) ?? last;
  };
  return async (publish) => {
    let answered = false;
    const following = readFollowUp().catch(() => last).finally(() => { answered = true; });
    const { workspaces, agents, projects } = await readPaseo();
    // Building the index holds up everything else for a moment: once, when Follow-up has already answered.
    if (!answered) publish({ targets: buildTargets(workspaces, agents, last), projects });
    const early = answered;
    const follow = await following;
    if (!early && follow === last) return;
    last = follow;
    publish({ targets: buildTargets(workspaces, agents, follow), projects });
  };
}

export const slackTargets = targetReader(
  () => withPaseo(async (paseo) => {
    const [listed, agents, workspaces] = await Promise.all([paseo.projects.list(), listLiveAgents(paseo), listWorkspaces(paseo)]);
    return { workspaces, agents, projects: sortProjects(listed.projects.map((project) => ({ id: project.projectId, name: projectName(project) }))) };
  }),
  pluginCaller(invokePlugin),
);

async function newWorkspace(paseo: PaseoApi, project: PaseoProject, title: string): Promise<{ workspace: PaseoWorkspace; handle: PaseoWorkspaceHandle }> {
  const handle = await paseo.workspaces.create({
    title,
    source: project.projectKind === "git"
      ? { kind: "worktree", projectId: project.projectId, action: "branch-off" }
      : { kind: "directory", path: project.projectRootPath, projectId: project.projectId },
  });
  const deadline = Date.now() + READY_TIMEOUT_MS;
  let snapshot = handle.current();
  while (Date.now() < deadline) {
    if (snapshot !== null && snapshot.workspaceDirectory !== "") return { workspace: snapshot, handle };
    await new Promise((done) => {
      const timer = setTimeout(done, READY_POLL_MS);
      timer.unref?.();
    });
    snapshot = await handle.refresh().catch(() => snapshot);
  }
  throw new Error(`The new workspace in ${projectName(project)} never became ready.`);
}

function workspaceLabel(workspace: PaseoWorkspace): string {
  const slug = workspace.worktreeSlug;
  if (typeof slug === "string" && slug !== "") return slug;
  return workspace.name === "" ? workspace.id : workspace.name;
}

/** The provider, mode and thinking option a new agent gets: the selected profile's, else Paseo's defaults. */
async function agentDefaults(paseo: PaseoApi): Promise<{ config: { provider: string; modeId?: string; thinkingOptionId?: string } }> {
  const profile = await resolveSelectedProfile(paseo);
  const provider = await resolveDefaultProvider(paseo, profile);
  const modeId = await resolveDefaultMode(paseo, provider, { profile });
  const thinkingOptionId = profileProviderId(profile) === provider ? (profile?.thinkingOptionId ?? null) : null;
  return { config: { provider, ...(modeId === undefined ? {} : { modeId }), ...(thinkingOptionId === null ? {} : { thinkingOptionId }) } };
}

/** A workspace that had no agent when the modal opened. If it has one by now, that agent; never a second one beside it. */
export async function workspaceTarget(paseo: PaseoApi, workspaceId: string): Promise<{ workspace: PaseoWorkspace; handle: PaseoWorkspaceHandle; agentId: string | null }> {
  const handle = paseo.workspaces.ref(workspaceId);
  const workspace = await handle.refresh().catch(() => null);
  if (workspace === null || workspace.archivingAt) throw new Error("That workspace is archived or gone. Pick another one.");
  const agents = await listWorkspaceAgents(paseo, workspace);
  return { workspace, handle, agentId: selectMainAgent(agents, workspaceId)?.id ?? null };
}

/** The owner's name is only theirs: someone else who came through Paseo for Slack goes by what Slack called them. */
export const senderName = ({ sender }: SlackSendInput, own: { ownerUserId: string | null; ownerName: string | null }): string | null =>
  sender === undefined || sender.user === own.ownerUserId ? own.ownerName : sender.name;

export async function sendSlackToPaseo(input: SlackSendInput): Promise<void> {
  const current = await settings.read();
  // The owner pressed the shortcut (only the owner can), so their Slack name labels the instructions.
  const prompt = composeSlackPrompt({ ref: input.ref, permalink: input.permalink, instruction: input.instruction, replyMode: input.replyMode, sender: senderName(input, current.slack), postHint: current.slack.postHint });
  const title = slackAgentTitle(input.instruction, input.ref.text);
  const dryRun = isDryRun();
  const labels = { [LABEL_ORIGIN]: "slack", [LABEL_SLACK]: `${input.ref.channelId}/${input.ref.ts}` };

  const outcome = await withPaseo(async (paseo, sendMessage) => {
    const serverId = await requireServerId();
    if (input.target !== NEW_AGENT_TARGET) {
      const empty = input.target.startsWith(WORKSPACE_TARGET) ? await workspaceTarget(paseo, input.target.slice(WORKSPACE_TARGET.length)) : null;
      if (empty !== null && empty.agentId === null) {
        const start = await agentDefaults(paseo);
        const made = dryRun ? null : await empty.handle.agents.create({ config: start.config, title, prompt, labels });
        const agentId = made?.id ?? "agt_dryrun_slack";
        return { agentId, workspaceLabel: workspaceLabel(empty.workspace), workspaceCreated: false, provider: start.config.provider, modeId: start.config.modeId ?? null, dispatch: "new" as const, deepLink: made === null ? null : buildAgentDeepLink({ serverId, agentId }), agentTitle: title };
      }
      const agent = await findSlackAgent(paseo as never, empty?.agentId ?? input.target);
      if (agent === null) throw new Error("That agent is archived or gone. Pick another one.");
      // No `byPerson`: the prompt quotes a Slack message, usually someone else's words.
      if (!dryRun) await sendToExisting(paseo, sendMessage, agent.id, prompt);
      return { agentId: agent.id, workspaceLabel: agent.label, workspaceCreated: false, provider: "existing", modeId: null, dispatch: "main" as const, deepLink: buildAgentDeepLink({ serverId, agentId: agent.id }), agentTitle: agent.label };
    }

    // The modal's choice, else the settings default (skip-the-modal only sends when there is one).
    const projectId = input.projectId ?? current.slack.defaultProjectId;
    if (projectId === null) throw new Error("Choose a project for the new agent.");
    const project = (await paseo.projects.list()).projects.find((entry) => entry.projectId === projectId);
    if (project === undefined) throw new Error("That project is no longer in Paseo. Choose another.");
    const { config } = await agentDefaults(paseo);
    const { provider, modeId } = config;
    if (dryRun) {
      return { agentId: `agt_dryrun_slack`, workspaceLabel: projectName(project), workspaceCreated: true, provider, modeId: modeId ?? null, dispatch: "new" as const, deepLink: null, agentTitle: title };
    }
    const { workspace, handle } = await newWorkspace(paseo, project, title);
    const agent = await handle.agents.create({ config, title, prompt, labels });
    return { agentId: agent.id, workspaceLabel: workspaceLabel(workspace), workspaceCreated: true, provider, modeId: modeId ?? null, dispatch: "new" as const, deepLink: buildAgentDeepLink({ serverId, agentId: agent.id }), agentTitle: title };
  });

  // Never log the prompt or the message: they are someone's Slack text.
  console.log(`[send-to-paseo] ${dryRun ? "dry-run " : ""}sent a Slack message to ${outcome.dispatch === "new" ? "a new agent" : "an existing agent"} (${outcome.agentId})`);
  await settings
    .recordSend({
      origin: "slack",
      prLabel: `Slack ${channelLabel(input.ref.channelName) ?? input.ref.channelId}`,
      prUrl: input.permalink ?? "",
      workspaceLabel: outcome.workspaceLabel,
      branch: null,
      agentId: outcome.agentId,
      deepLink: outcome.deepLink,
      title: outcome.dispatch === "main" ? outcome.agentTitle : title,
      provider: outcome.provider,
      modeId: outcome.modeId,
      workspaceCreated: outcome.workspaceCreated,
      dryRun,
      outcome: "ok",
      error: null,
      dispatch: outcome.dispatch,
    })
    .catch((error: unknown) => console.error("[send-to-paseo] could not record the Slack send", String(error)));
}

/** A failed Slack send in Recent sends (and so in Follow-up's Needs you, when it's there). */
export async function recordFailedSlackSend(input: SlackSendInput, error: Error): Promise<void> {
  await settings.recordSend({
    origin: "slack",
    prLabel: `Slack ${channelLabel(input.ref.channelName) ?? input.ref.channelId}`,
    prUrl: input.permalink ?? "",
    workspaceLabel: input.target === NEW_AGENT_TARGET ? "new agent" : input.target.replace(WORKSPACE_TARGET, ""),
    branch: null,
    agentId: null,
    deepLink: null,
    title: slackAgentTitle(input.instruction, input.ref.text),
    provider: "default",
    modeId: null,
    workspaceCreated: false,
    dryRun: isDryRun(),
    outcome: "failed",
    error: error.message,
  });
}
