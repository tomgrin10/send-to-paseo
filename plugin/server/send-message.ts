import { randomUUID } from "node:crypto";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { AgentMessageSender } from "./daemon";

/**
 * Every message to an agent that already exists (the main agent of a pull request's workspace, or a Slack target) goes
 * through here (a-send-never-replaces-a-turn). Paseo announces a turn before the provider has loaded, up to a minute,
 * and a steer in that time replaces the turn, so the prompt that was starting is lost. It also replaces a turn instead
 * of steering a command into it. So:
 *
 *  - no turn running: `queue`. It starts at once, or waits if someone else's turn got there first.
 *  - a turn with something recorded under it: `steer`, so the agent reads the message now.
 *  - a turn with nothing recorded yet, a command, or an agent we couldn't read: `queue`, behind the turn.
 *
 * Same rule as Follow-up's `shared/send-behavior.ts`.
 */

type PaseoApi = PluginHandlerContext["paseo"];
type Behavior = "steer" | "queue";
type Row = { item?: unknown; turnId?: string | null };

/** How much of the timeline's end is read: a live turn's rows are the newest ones. */
const LIVE_TURN_ROWS = 20;

/** Words a provider can read as a command ("/review 12"). A path counts too, and only waits. */
const isCommand = (text: string) => /^\s*\/\S/.test(text);

function turnIdOf(activeTurn: unknown): string | null {
  const turn = activeTurn as { id?: unknown; turnId?: unknown } | null | undefined;
  const id = turn?.turnId ?? turn?.id;
  return typeof id === "string" && id !== "" ? id : null;
}

/** A row a plugin added says nothing about what the agent did. */
function isPluginRow(item: unknown): boolean {
  const row = item as { type?: unknown; pluginId?: unknown } | null | undefined;
  return row?.type === "plugin" || typeof row?.pluginId === "string";
}

/**
 * Whether something is recorded under the live turn. No rows at all is a new agent whose first turn is still starting.
 * Rows without turn ids come from a host that can't tell, and read as yes.
 */
function turnTakesMessages(rows: readonly Row[], turnId: string | null): boolean {
  if (rows.length === 0) return false;
  if (turnId === null || !rows.some((row) => row.turnId)) return true;
  return rows.some((row) => row.turnId === turnId && !isPluginRow(row.item));
}

/** What to do now. `busy`: a turn runs or may be running, so anything but a queue could replace it. */
async function decide(agent: ReturnType<PaseoApi["agents"]["ref"]>, text: string): Promise<{ behavior: Behavior; busy: boolean }> {
  let busy = true;
  try {
    const found = (await agent.refresh())?.agent as { status?: string; activeTurn?: unknown } | undefined;
    busy = found?.status === "running" || found?.status === "initializing";
    if (found?.status === "running" && !isCommand(text)) {
      const page = await agent.timeline.refetch({ direction: "tail", limit: LIVE_TURN_ROWS, projection: "canonical" });
      if (turnTakesMessages(page.entries as readonly Row[], turnIdOf(found.activeTurn))) return { behavior: "steer", busy };
    }
  } catch {
    // Couldn't read it: wait behind whatever runs.
  }
  return { behavior: "queue", busy };
}

/**
 * Paseo before 0.18.2 can't queue a message that has no agent sender. Nothing was sent when this is true: the client
 * refuses, with a sentence of its own or, in older ones, because "queue" isn't in the request's schema.
 */
function cannotQueue(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  if (/to queue a message behind a running turn/i.test(message)) return true;
  return error instanceof Error && error.name === "ZodError" && message.includes("activeTurnBehavior");
}

/** Not sent: the message could replace a running turn, and this Paseo can't hold it until the turn ends. */
export class AgentBusyError extends Error {
  constructor() {
    super("The agent is busy, so your message wasn't sent. Send it when the agent is done, or update Paseo on that machine to 0.18.2 or later.");
    this.name = "AgentBusyError";
  }
}

/**
 * Resolves with Paseo's receipt when the client returns one (`sendMessage`; the SDK's own `send` drops it).
 *
 * `byPerson`: the message is what a person wrote here, so its id starts with `by-person:` (says-who-wrote-it). Paseo names
 * nobody behind what a plugin sends, and Edit Messages reads the id to offer its icons on your own words. Never set it on a
 * message that passes on someone else's words. Both tries below are one message, so they share the id.
 */
export async function sendToExisting(
  paseo: PaseoApi,
  sendMessage: AgentMessageSender | undefined,
  agentId: string,
  text: string,
  { byPerson = false }: { byPerson?: boolean } = {},
): Promise<unknown> {
  const agent = paseo.agents.ref(agentId);
  const id = byPerson ? { messageId: `by-person:${randomUUID()}` } : {};
  // `PaseoAgentSendOptions` leaves activeTurnBehavior out, but the SDK passes it on.
  const send = (activeTurnBehavior: Behavior): Promise<unknown> =>
    sendMessage ? sendMessage(agentId, text, { activeTurnBehavior, ...id }) : agent.send(text, { activeTurnBehavior, ...id } as never);

  const { behavior, busy } = await decide(agent, text);
  try {
    return await send(behavior);
  } catch (error) {
    if (behavior !== "queue" || !cannotQueue(error)) throw error;
    if (busy) throw new AgentBusyError();
    return send("steer");
  }
}
