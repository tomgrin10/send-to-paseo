import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { LABEL_ORIGIN, buildAgentDeepLink } from "../../shared/contracts";
import { NEW_AGENT_TARGET, channelLabel, composeSlackPrompt, slackAgentTitle } from "../../shared/slack";
import { requireServerId, withPaseo } from "../daemon";
import { isDryRun } from "../send";
import { profileProviderId, resolveDefaultMode, resolveDefaultProvider, resolveSelectedProfile } from "../resolve";
import { settings } from "../settings";
import type { SlackSendInput } from "./app";
import { sortProjects, type TargetOptions } from "./views";

/**
 * A Slack message into Paseo, on the same machinery as a PR send: the one held daemon connection (`withPaseo`), the
 * provider / profile / mode defaults, the agent labels, and Recent sends. It reads nothing from the browser side: no
 * pairing, no bridge token, no page, so it works with the Chrome extension absent.
 *
 * A new agent gets its own worktree in the default project (git), or the project folder itself (not git); an existing
 * agent is messaged in place, steering a running turn rather than interrupting it, as the main-agent path does.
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

/** Recent root agents, newest first, labelled "<title> · <workspace>". Subagents are never offered. */
export async function listSlackAgents(paseo: PaseoApi): Promise<{ id: string; label: string }[]> {
  const result = await paseo.agents.list({
    filter: { includeArchived: false },
    sort: [{ key: "updated_at", direction: "desc" }],
    page: { limit: 100 },
  });
  return result.entries
    .filter((entry) => eligible(entry.agent))
    .slice(0, AGENT_OPTIONS)
    .map((entry) => ({ id: entry.agent.id, label: agentLabel(entry.agent, entry.project) }));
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

/** The modal's "Send to" choices. */
/** The modal's "Send to" choices and the projects a new agent can start in (labelled as Paseo labels them). */
export async function slackTargets(): Promise<TargetOptions> {
  return withPaseo(async (paseo) => {
    const [projects, agents] = await Promise.all([paseo.projects.list(), listSlackAgents(paseo)]);
    return {
      newLabel: "New agent",
      agents,
      projects: sortProjects(projects.projects.map((project) => ({ id: project.projectId, name: projectName(project) }))),
    };
  });
}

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

export async function sendSlackToPaseo(input: SlackSendInput): Promise<void> {
  const current = await settings.read();
  // The owner pressed the shortcut (only the owner can), so their Slack name labels the instructions.
  const prompt = composeSlackPrompt({ ref: input.ref, permalink: input.permalink, instruction: input.instruction, replyMode: input.replyMode, sender: current.slack.ownerName, postHint: current.slack.postHint });
  const title = slackAgentTitle(input.instruction, input.ref.text);
  const dryRun = isDryRun();
  const labels = { [LABEL_ORIGIN]: "slack", [LABEL_SLACK]: `${input.ref.channelId}/${input.ref.ts}` };

  const outcome = await withPaseo(async (paseo, sendMessage) => {
    const serverId = await requireServerId();
    if (input.target !== NEW_AGENT_TARGET) {
      const agent = await findSlackAgent(paseo as never, input.target);
      if (agent === null) throw new Error("That agent is archived or gone. Pick another one.");
      if (!dryRun) {
        if (sendMessage) await sendMessage(agent.id, prompt, { activeTurnBehavior: "steer" });
        else await paseo.agents.ref(agent.id).send(prompt, { activeTurnBehavior: "steer" } as never);
      }
      return { agentId: agent.id, workspaceLabel: agent.label, workspaceCreated: false, provider: "existing", modeId: null, dispatch: "main" as const, deepLink: buildAgentDeepLink({ serverId, agentId: agent.id }), agentTitle: agent.label };
    }

    // The modal's choice, else the settings default (skip-the-modal only sends when there is one).
    const projectId = input.projectId ?? current.slack.defaultProjectId;
    if (projectId === null) throw new Error("Choose a project for the new agent.");
    const project = (await paseo.projects.list()).projects.find((entry) => entry.projectId === projectId);
    if (project === undefined) throw new Error("That project is no longer in Paseo. Choose another.");
    const profile = await resolveSelectedProfile(paseo);
    const provider = await resolveDefaultProvider(paseo, profile);
    const modeId = await resolveDefaultMode(paseo, provider, { profile });
    const thinkingOptionId = profileProviderId(profile) === provider ? (profile?.thinkingOptionId ?? null) : null;
    if (dryRun) {
      return { agentId: `agt_dryrun_slack`, workspaceLabel: projectName(project), workspaceCreated: true, provider, modeId: modeId ?? null, dispatch: "new" as const, deepLink: null, agentTitle: title };
    }
    const { workspace, handle } = await newWorkspace(paseo, project, title);
    const agent = await handle.agents.create({
      config: { provider, ...(modeId === undefined ? {} : { modeId }), ...(thinkingOptionId === null ? {} : { thinkingOptionId }) },
      title,
      prompt,
      labels,
    });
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
    workspaceLabel: input.target === NEW_AGENT_TARGET ? "new agent" : input.target,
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
