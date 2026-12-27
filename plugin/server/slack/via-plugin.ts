import { homedir } from "node:os";
import { join } from "node:path";
import { MENU_RPC, SLACK_PLUGIN, pluginStatusSchema, pluginViewSchema, viaOf, type PluginStatus, type SlackMenuCall, type SlackVia } from "../../shared/slack-plugin";
import { pluginCaller, type InvokePluginRpc } from "../call-plugin/index";
import { settings } from "../settings";
import { SlackApiError, type SlackApi } from "./api";
import { createSlackApp, type SlackAppDeps, type SlackSendInput } from "./app";
import { PendingSends, type Pending } from "./pending";
import { recordFailedSlackSend, sendSlackToPaseo, slackTargets } from "./send";
import { readSubmission } from "./views";

/**
 * The message menu through Slack for Paseo (slack-menu-through-the-slack-plugin): the same `createSlackApp` as with an
 * app of its own, but Slack's payloads come in as a plugin RPC and the pop-ups go out as `slack.view`.
 *
 * Whoever presses is checked there: only its one person's payloads are passed on, so that person is the owner here. With
 * no such plugin there is one unanswered offer at start and nothing else: no file, no timer, no further call.
 */

const VIEW_MS = 8_000;
const STATUS_MS = 1_500;
/** An offer that couldn't be made (Paseo still starting) is tried again this often; a missing plugin isn't. */
const OFFER_AGAIN_MS = [2_000, 10_000, 60_000] as const;
/** A reload may overlap with the process before it, which finishes its own sends. */
const LEFT_AFTER_MS = 10_000;
export const RESTARTED = "Paseo restarted while this was being sent. Check whether an agent has it before you send it again.";

export interface MenuThroughPluginOptions {
  invoke: InvokePluginRpc;
  directory?: string;
  paseo?: Partial<Pick<SlackAppDeps, "targets" | "send" | "recordFailure">>;
  log?: (line: string) => void;
  offerAgainMs?: readonly number[];
  leftAfterMs?: number;
}

export class MenuThroughPlugin {
  private readonly pending: PendingSends;
  private readonly log: (line: string) => void;
  /** The offer asks every time: "not installed" a moment ago says nothing once that plugin asks for it. */
  private readonly ask;
  private readonly look;
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private stopped = false;
  private readonly app;
  private from: { user: string; name: string | null } = { user: "", name: null };

  constructor(private readonly o: MenuThroughPluginOptions) {
    this.log = o.log ?? ((line) => console.log(line));
    this.ask = pluginCaller(o.invoke, { absentTtlMs: 0 });
    this.look = pluginCaller(o.invoke);
    this.pending = new PendingSends(o.directory ?? join(process.env.PASEO_HOME ?? join(homedir(), ".paseo"), "plugin-data", "send-to-paseo", "slack-pending"));
    // One for every call, because a typed search is answered from what the pop-up read when it opened.
    this.app = this.make(() => this.from, (input) => this.send(input));
  }

  start(): void {
    void this.offer(0);
    this.later(this.o.leftAfterMs ?? LEFT_AFTER_MS, () => this.finishLeft());
  }
  stop(): void {
    this.stopped = true;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
  }

  /** "I can take the message menu." Whether it's ours is what the person chose in that plugin's settings. */
  async offer(attempt?: number): Promise<void> {
    const answer = await this.ask(SLACK_PLUGIN, "slack.take", { v: 1, plugin: "send-to-paseo", label: "Send to Paseo", menu: MENU_RPC });
    const again = this.o.offerAgainMs ?? OFFER_AGAIN_MS;
    if (answer.status === "unknown" && attempt !== undefined && attempt < again.length) this.later(again[attempt]!, () => this.offer(attempt + 1));
  }

  async status(): Promise<{ via: SlackVia | null; status: PluginStatus | null }> {
    const answer = await this.look(SLACK_PLUGIN, "slack.status", { v: 1 }, { timeoutMs: STATUS_MS });
    if (answer.status === "absent") return { via: null, status: null };
    const status = answer.status === "ok" ? pluginStatusSchema.safeParse(answer.value) : null;
    return status?.success ? { via: viaOf(status.data), status: status.data } : { via: "unknown", status: null };
  }

  /** One payload from Slack. The answer goes back at once; the work runs after it. */
  async handle(call: SlackMenuCall): Promise<{ ack?: Record<string, unknown> }> {
    const from = personOf(call);
    // The payload says who pressed; the call says whose app it is. They are the same person or nothing happens.
    if (payloadUser(call) !== call.person.user) return {};
    this.from = from;
    const submitted = call.payload.type === "view_submission";
    if (submitted) return this.submit(call);
    const reply = this.app({ envelope_id: "", type: "interactive", payload: call.payload });
    const ack = await reply?.ack;
    this.work(reply?.after);
    return ack === undefined ? {} : { ack };
  }

  private async submit(call: SlackMenuCall): Promise<{ ack?: Record<string, unknown> }> {
    let entry: Pending | null = null;
    const reply = this.submission(call, () => entry);
    const ack = await reply?.ack;
    if (reply?.after === undefined) return ack === undefined ? {} : { ack };
    // Saved before Slack closes the pop-up. When it can't be, this throws, and the pop-up stays open with the words in it.
    entry = await this.pending.save(call);
    this.finish(entry, reply.after);
    return ack === undefined ? {} : { ack };
  }
  private submission(call: SlackMenuCall, entry: () => Pending | null) {
    const from = personOf(call);
    return this.make(() => from, async (input) => {
      const now = entry();
      if (now !== null) await this.pending.write({ ...now, began: true });
      await this.send(input, from);
    })({ envelope_id: "", type: "interactive", payload: call.payload });
  }
  /** Kept when it didn't get as far as an answer, so the next start looks at it. */
  private finish(entry: Pending, after: () => Promise<void>): void {
    this.work(async () => { await after(); await this.pending.done(entry.id); });
  }

  private async finishLeft(): Promise<void> {
    for (const left of await this.pending.left()) {
      const entry: Pending = { ...left, pid: process.pid };
      const reply = left.began ? undefined : this.submission(left.call, () => entry);
      if (reply?.after !== undefined) { await this.pending.write(entry); this.finish(entry, reply.after); continue; }
      const { ref, target, projectId, instruction, replyMode } = readSubmission(left.call.payload.view as never);
      if (ref !== null) await this.recordFailure({ ref, target, projectId, instruction, replyMode: replyMode ?? "none", permalink: null }, new Error(RESTARTED));
      await this.pending.done(left.id);
    }
  }

  private make(from: () => { user: string }, send: SlackAppDeps["send"]) {
    return createSlackApp({
      readSettings: async () => ({ ...(await settings.read()).slack, ownerUserId: from().user, pendingClaim: null }),
      requestClaim: async () => "owned",
      api: () => this.api,
      targets: this.o.paseo?.targets ?? slackTargets,
      send,
      recordFailure: (input, error) => this.recordFailure(input, error),
      log: this.log,
    });
  }
  private send(input: SlackSendInput, from = this.from): Promise<void> {
    return (this.o.paseo?.send ?? sendSlackToPaseo)({ ...input, sender: from });
  }
  private recordFailure(input: SlackSendInput, error: Error): Promise<void> { return (this.o.paseo?.recordFailure ?? recordFailedSlackSend)(input, error); }

  private readonly api: SlackApi = {
    openView: async (trigger, view) => { await this.view("views.open", { do: "open", trigger, view }); },
    updateView: async (id, view, hash) => { await this.view("views.update", { do: "update", id, view, ...(hash === undefined ? {} : { hash }) }); },
    permalink: async (channel, ts) => (await this.view("chat.getPermalink", { do: "permalink", channel, ts }).catch(() => null))?.permalink ?? null,
  };
  private async view(method: string, input: Record<string, unknown>) {
    const answer = await this.ask(SLACK_PLUGIN, "slack.view", { v: 1, ...input }, { timeoutMs: VIEW_MS });
    const said = answer.status === "ok" ? pluginViewSchema.safeParse(answer.value) : null;
    if (said?.success !== true) throw new SlackApiError(method, "slack_plugin_unavailable");
    if (!said.data.ok) throw new SlackApiError(method, said.data.refused?.code ?? "unknown_error");
    return said.data;
  }

  private work(after: (() => Promise<void>) | undefined): void {
    after?.().catch((error: unknown) => this.log(`[send-to-paseo] Slack menu: ${error instanceof Error ? error.message : String(error)}`));
  }
  private later(ms: number, run: () => Promise<void>): void {
    if (this.stopped) return;
    const timer = setTimeout(() => { this.timers.delete(timer); this.work(run); }, ms);
    timer.unref?.();
    this.timers.add(timer);
  }
}

type PayloadUser = { user?: { id?: unknown; username?: unknown; name?: unknown } };
const payloadUser = (call: SlackMenuCall) => (call.payload as PayloadUser).user?.id;
function personOf(call: SlackMenuCall): { user: string; name: string | null } {
  const { username, name } = (call.payload as PayloadUser).user ?? {};
  const said = username ?? name;
  return { user: call.person.user, name: typeof said === "string" && said !== "" ? said : null };
}
