import { z } from "zod";
import { NEW_AGENT_TARGET } from "../../shared/slack";
import { withLayouts } from "../../shared/layout-swap/index.mjs";
import { excerpt, indexDocs, queryTokens, search, type SearchDoc, type SearchField, type SearchHit, type SearchIndex } from "../../shared/workspace-search/index.mjs";
import { agentDisplayTitle, isRoot, selectMainAgent, type ListedAgent } from "../main-agent";

/**
 * What the Slack modal's "Send to" searches: every live workspace, found and ordered by the family's one workspace
 * search (`shared/workspace-search/`, vendored from the kit; Follow-up's rules). Pure: `send.ts` reads Paseo and
 * Follow-up, this turns them into rows, an index and Slack options.
 *
 * A workspace's row sends to its main agent (Follow-up's, else `selectMainAgent`); its other root agents each get a
 * row of their own. A workspace with no root agent starts one there (`workspace:<id>`).
 */

/** Fewer than Slack's 100: nobody reads further, and typing another letter is quicker. */
const TARGET_LIMIT = 50;
/** Slack's cap on an option's text. */
const TEXT_LIMIT = 75;
export const WORKSPACE_TARGET = "workspace:";

/** The parts of Paseo's workspace descriptor a row needs. */
export interface TargetWorkspace {
  id: string;
  name: string;
  /** A workspace can have no project (Paseo 0.22): then these are null. */
  projectId?: string | null;
  projectDisplayName: string | null;
  projectCustomName?: string | null;
  branch?: string | null;
  gitRuntime?: { currentBranch?: string | null } | null;
  githubRuntime?: { pullRequest?: { number?: number; title: string } | null } | null;
  activityAt?: string | null;
  archivingAt?: string | null;
  background?: boolean;
}

/** What only Follow-up knows about a workspace. */
export interface FollowWorkspace {
  title: string;
  mainAgentId: string | null;
  goal: string | null;
  prs: { key: string; number: number; title: string | null; stack: string | null }[];
  linked: string[];
}
export type FollowIndex = ReadonlyMap<string, FollowWorkspace>;

export interface TargetRow {
  /** An agent id, or `workspace:<id>` when the workspace has no agent yet. */
  value: string;
  /** The workspace's name, or "Workspace › Agent". */
  label: string;
  /** What follows the name when the search has nothing to explain. */
  detail: string;
  at: string | null;
  /** Started in the background by an agent or plugin: found by a search, left out of the recent list. */
  background: boolean;
}
export interface TargetIndex {
  rows: ReadonlyMap<string, TargetRow>;
  search: SearchIndex;
}
export const EMPTY_TARGETS: TargetIndex = { rows: new Map(), search: { entries: [] } };

const NO_PROJECT = "No project";
const time = (at: string | null) => { const t = at === null ? NaN : Date.parse(at); return Number.isFinite(t) ? t : 0; };

function sharedFields(workspace: TargetWorkspace, follow: FollowWorkspace | undefined, project: string | null): SearchDoc["fields"] {
  const fields: SearchDoc["fields"] = [];
  if (follow && follow.title !== workspace.name) fields.push({ field: "name", text: follow.title });
  const branch = workspace.branch ?? workspace.gitRuntime?.currentBranch ?? null;
  if (branch) fields.push({ field: "branch", text: branch });
  const prs = new Map<string, string>();
  const own = workspace.githubRuntime?.pullRequest;
  if (own) prs.set(String(own.number ?? own.title), `${own.number ? `#${own.number} ` : ""}${own.title}`);
  for (const pr of follow?.prs ?? []) {
    prs.delete(String(pr.number));
    prs.set(pr.key, `#${pr.number}${pr.title ? ` ${pr.title}` : ""}`);
  }
  for (const text of prs.values()) fields.push({ field: "pr", text });
  for (const stack of new Set((follow?.prs ?? []).map((pr) => pr.stack))) if (stack && stack !== branch && !stack.startsWith("PR #")) fields.push({ field: "branch", text: stack });
  for (const text of new Set(follow?.linked ?? [])) if (text) fields.push({ field: "linked", text });
  if (project) fields.push({ field: "project", text: project });
  if (follow?.goal && follow.goal !== follow.title) fields.push({ field: "ask", text: follow.goal });
  return fields;
}

export function buildTargets(workspaces: readonly TargetWorkspace[], agents: readonly ListedAgent[], follow: FollowIndex | null): TargetIndex {
  const rows = new Map<string, TargetRow>();
  const docs: SearchDoc[] = [];
  const add = (row: TargetRow, title: string, fields: SearchDoc["fields"]) => {
    rows.set(row.value, row);
    docs.push({ key: row.value, title, group: "live", at: row.at, fields: [{ field: "name", text: title }, ...fields] });
  };
  const byWorkspace = new Map<string, ListedAgent[]>();
  for (const agent of agents) {
    if (agent.archivedAt != null) continue;
    const key = agent.workspaceId ?? "";
    const list = byWorkspace.get(key);
    if (list) list.push(agent); else byWorkspace.set(key, [agent]);
  }
  const listed = new Set<string>();
  for (const workspace of workspaces) {
    listed.add(workspace.id);
    if (workspace.archivingAt) continue;
    const mine = byWorkspace.get(workspace.id) ?? [];
    const roots = mine.filter(isRoot);
    const known = follow?.get(workspace.id);
    const main = roots.find((agent) => agent.id === known?.mainAgentId) ?? selectMainAgent(roots, workspace.id);
    const name = workspace.name.trim() || workspace.id;
    const project = workspace.projectCustomName ?? workspace.projectDisplayName;
    const fields = sharedFields(workspace, known, project);
    const background = workspace.background === true;
    // The main agent and its helpers: another root agent's title leads to that agent's own row instead.
    const titles = new Set(mine.filter((agent) => agent === main || !isRoot(agent)).map((agent) => agent.title?.trim() ?? "").filter(Boolean));
    const mainTitle = main?.title?.trim() ?? "";
    add(
      {
        value: main?.id ?? `${WORKSPACE_TARGET}${workspace.id}`,
        label: name,
        detail: main === null ? "No agent yet: starts one here" : mainTitle !== "" && mainTitle !== name ? mainTitle : (project ?? NO_PROJECT),
        at: workspace.activityAt ?? main?.updatedAt ?? null,
        background,
      },
      name,
      [...fields, ...[...titles].map((text) => ({ field: "agent" as const, text }))],
    );
    for (const agent of roots) {
      if (agent === main) continue;
      const title = agentDisplayTitle(agent);
      add({ value: agent.id, label: `${name} › ${title}`, detail: project ?? NO_PROJECT, at: agent.updatedAt, background }, `${name} › ${title}`, fields);
    }
  }
  // Root agents whose workspace Paseo didn't list: still reachable, by their own title.
  for (const agent of agents) {
    if (agent.archivedAt != null || !isRoot(agent) || listed.has(agent.workspaceId ?? "")) continue;
    const title = agentDisplayTitle(agent);
    add({ value: agent.id, label: title, detail: "Agent", at: agent.updatedAt, background: false }, title, []);
  }
  return { rows, search: indexDocs(docs) };
}

// ---------- Slack options ----------

/**
 * Exactly the two fields in Slack's own example for an external list. 2.9.0-rc.0 also sent a `description` (and `emoji`)
 * and Slack showed "Nothing could be found"; it says nothing when it won't use an answer, so only what's documented goes.
 */
export interface SlackOption {
  text: { type: "plain_text"; text: string };
  value: string;
}

/** What a character costs against Slack's limits: it escapes these three. */
const COST: Record<string, number> = { "&": 5, "<": 4, ">": 4 };
const cost = (text: string) => { let n = 0; for (const ch of text) n += COST[ch] ?? ch.length; return n; };
/** One line, no outer spaces, at most `limit`, never half a character. */
function fit(text: string, limit: number): string {
  const line = text.replace(/[\u0000-\u001f\u007f\s]+/g, " ").replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, "").trim();
  if (cost(line) <= limit) return line;
  let out = "";
  let used = 1;
  for (const ch of line) {
    used += COST[ch] ?? ch.length;
    if (used > limit) break;
    out += ch;
  }
  return `${out.trimEnd()}…`;
}

const SEPARATOR = " · ";
/** The least room a reason gets beside a long name, and a mere detail beside any. */
const REASON_ROOM = 36;
const DETAIL_ROOM = 12;

/** "Name · detail" in one option's text. A reason it matched may shorten the name; a mere detail only takes what's left. */
export function slackOption(value: string, name: string, detail: (room: number) => string = () => "", reason = false): SlackOption {
  const title = fit(name, TEXT_LIMIT) || value.slice(0, TEXT_LIMIT);
  const lead = reason ? fit(title, TEXT_LIMIT - SEPARATOR.length - REASON_ROOM) : title;
  const room = TEXT_LIMIT - SEPARATOR.length - cost(lead);
  const rest = room < DETAIL_ROOM ? "" : fit(detail(room), room);
  return { text: { type: "plain_text", text: rest === "" ? title : `${lead}${SEPARATOR}${rest}` }, value };
}

const NEW_OPTION: SlackOption = slackOption(NEW_AGENT_TARGET, "New agent");

const VIA: Record<SearchField, string> = { name: "Name", branch: "Branch", pr: "PR", linked: "Linked", agent: "Agent", project: "Project", ask: "Goal" };

function option(row: TargetRow, hit?: SearchHit): SlackOption {
  // Why it matched, when the name doesn't show it: "Oak · PR #1402 Retry failed webhooks".
  if (hit?.via) {
    const { field, text, ranges } = hit.via;
    return slackOption(row.value, row.label, (room) => `${VIA[field]} ${excerpt(text, ranges, Math.max(8, room - VIA[field].length - 3), 8).text}`, true);
  }
  // The name is cut and took the matched word with it: show that part of it instead.
  const shown = fit(row.label, TEXT_LIMIT);
  const lost = hit?.titleRanges.filter(([start, end]) => !shown.includes(hit.title.slice(start, end))) ?? [];
  if (hit !== undefined && lost.length > 0) return slackOption(row.value, row.label, (room) => excerpt(hit.title, lost, Math.max(8, room - 2), 8).text, true);
  return slackOption(row.value, row.label, () => row.detail);
}

/** The option the modal opens on: the settings default, or New agent when that agent is gone. */
export function targetOption(index: TargetIndex, value: string): SlackOption {
  const row = index.rows.get(value);
  return row === undefined ? NEW_OPTION : option(row);
}

/**
 * The answer to a typed search. Nothing typed: New agent, then the most recent. Otherwise the ranked matches with New
 * agent after them, or before them when the words are the start of "new agent". New agent is always there.
 */
export function targetSuggestions(index: TargetIndex, query: string, now = Date.now()): SlackOption[] {
  const typed = queryTokens(query);
  if (typed.length === 0) {
    const recent = [...index.rows.values()].filter((row) => !row.background).sort((a, b) => time(b.at) - time(a.at) || a.label.localeCompare(b.label));
    return [NEW_OPTION, ...recent.slice(0, TARGET_LIMIT - 1).map((row) => option(row))];
  }
  const hits = searchTyped(index.search, query, TARGET_LIMIT - 1, now).map((hit) => option(index.rows.get(hit.key)!, hit));
  const meansNew = typed.every((word) => "new".startsWith(word) || "agent".startsWith(word));
  return meansNew ? [NEW_OPTION, ...hits] : [...hits, NEW_OPTION];
}

/** As typed first; another keyboard layout only when that finds nothing, since every layout is a whole search more. */
function searchTyped(index: SearchIndex, query: string, limit: number, now = Date.now()): SearchHit[] {
  const direct = search(index, query, { now, limit });
  return direct.length > 0 ? direct : search(index, query, { now, limit, withLayouts });
}

/** The same matching over projects; nothing typed keeps the given order. */
export function searchProjects<T extends { id: string; name: string }>(projects: readonly T[], query: string): T[] {
  if (queryTokens(query).length === 0) return [...projects];
  const byId = new Map(projects.map((project) => [project.id, project]));
  const index = indexDocs(projects.map((project) => ({ key: project.id, title: project.name, group: "live", at: null, fields: [{ field: "name" as const, text: project.name }] })));
  return searchTyped(index, query, Infinity).map((hit) => byId.get(hit.key)!);
}

// ---------- Follow-up's answers ----------

const listEntry = z.object({
  id: z.string(),
  title: z.string(),
  archived: z.boolean().optional(),
  mainAgentId: z.string().nullish(),
  goal: z.string().nullish(),
  prs: z.array(z.object({ key: z.string(), number: z.number(), stack: z.string().nullish(), snapshot: z.object({ title: z.string().nullish() }).nullish() })).catch([]),
  settledPrs: z.array(z.object({ key: z.string(), number: z.number(), stack: z.string().nullish(), snapshot: z.object({ title: z.string().nullish() }).nullish() })).optional().catch(undefined),
});
const listReply = z.object({ workspaces: z.array(z.unknown()), error: z.string().nullish() });
const linkedReply = z.object({ workspaces: z.record(z.string(), z.array(z.object({ key: z.string(), kind: z.string(), title: z.string().nullable() }))) });

/** A linked item as Follow-up searches it: issue keys with their title; a bare link by its site and last part. */
function linkedText(item: { key: string; kind: string; title: string | null }): string {
  if (item.kind === "linear" || item.kind === "issue") return item.title ? `${item.key} ${item.title}` : item.key;
  if (item.title) return item.title;
  if (item.kind !== "link" && item.kind !== "doc") return "";
  try {
    const url = new URL(item.key);
    const tail = url.pathname.split("/").filter(Boolean).at(-1);
    return `${url.hostname.replace(/^www\./, "")}${tail ? ` › ${decodeURIComponent(tail).slice(0, 60)}` : ""}`;
  } catch {
    return "";
  }
}

/** Follow-up's `follow.list` and `follow.linked-index` as one map; null when the list isn't a usable answer. */
export function readFollowIndex(list: unknown, linked: unknown): FollowIndex | null {
  const reply = listReply.safeParse(list);
  // Still starting up: Follow-up answers an empty list with the reason in `error`.
  if (!reply.success || (reply.data.error && reply.data.workspaces.length === 0)) return null;
  const links = linkedReply.safeParse(linked);
  const out = new Map<string, FollowWorkspace>();
  for (const raw of reply.data.workspaces) {
    const entry = listEntry.safeParse(raw);
    if (!entry.success || entry.data.archived) continue;
    const { id, title, mainAgentId, goal, prs, settledPrs } = entry.data;
    out.set(id, {
      title,
      mainAgentId: mainAgentId ?? null,
      goal: goal ?? null,
      prs: [...prs, ...(settledPrs ?? [])].map((pr) => ({ key: pr.key, number: pr.number, title: pr.snapshot?.title ?? null, stack: pr.stack ?? null })),
      linked: links.success ? (links.data.workspaces[id] ?? []).map(linkedText).filter(Boolean) : [],
    });
  }
  return out;
}
