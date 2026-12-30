import { homedir } from "node:os";
import { join } from "node:path";
import { MENU_RPC, SLACK_PLUGIN, pluginStatusSchema, pluginViewSchema, viaOf, type PluginStatus, type SlackMenuCall, type SlackVia } from "../../shared/slack-plugin";
import { pluginCaller, type InvokePluginRpc } from "../call-plugin/index";
import { settings } from "../settings";
import { SlackApiError, type SlackApi } from "./api";
import { createSlackApp, type SlackAppDeps, type SlackSendInput } from "./app";
import { PendingSends, viewOf, type Pending } from "./pending";
import { recordFailedSlackSend, sendSlackToPaseo, slackTargets } from "./send";
import { readSubmission } from "./views";

/**
 * The message menu through Paseo for Slack (slack-menu-through-the-slack-plugin): the same `createSlackApp` as with an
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
/** While another process may still be finishing its own, look again this often. */
const LEFT_AGAIN_MS = 30_000;
/** A form is sent after a restart only while the person still expects it. */
const TOO_OLD_MS = 15 * 60_000;
/** Paseo for Slack says "try again" when an answer was late: the same message without a form isn't sent twice within this. */
const SAME_MESSAGE_MS = 2 * 60_000;
/** "Not there" can be a reload: asked again after this before its app is taken. */
const ABSENT_AGAIN_MS = 3_000;
const REMEMBERED = 200;
export const TOO_OLD = "Paseo stopped before this was sent, and it's too old to send now. Send it again if you still want it.";
export const RESTARTED = "Paseo restarted while this was being sent. Check whether an agent has it before you send it again.";

export interface MenuThroughPluginOptions {
  invoke: InvokePluginRpc;
  directory?: string;
  paseo?: Partial<Pick<SlackAppDeps, "targets" | "send" | "recordFailure">>;
  log?: (line: string) => void;
  offerAgainMs?: readonly number[];
  leftAfterMs?: number;
  leftAgainMs?: number;
  absentAgainMs?: number;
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
  /** Pop-ups that were accepted, by their id, with their saving. */
  private readonly accepted = new Map<string, Promise<void>>();
  /** Messages sent without a form, and when. */
  private readonly direct = new Map<string, number>();
  private from: { user: string; name: string | null } = { user: "", name: null };

  constructor(private readonly o: MenuThroughPluginOptions) {
    this.log = o.log ?? ((line) => console.log(line));
    this.ask = pluginCaller(o.invoke, { absentTtlMs: 0 });
    this.look = pluginCaller(o.invoke);
    this.pending = new PendingSends(o.directory ?? join(process.env.PASEO_HOME ?? join(homedir(), ".paseo"), "plugin-data", "send-to-paseo", "slack-pending"));
    // One for every call, because a typed search is answered from what the pop-up read when it opened.
    this.app = this.make(() => this.from, (input) => this.sendDirect(input));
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

  /**
   * Whether that plugin uses this app, asked now: before its app is taken, a remembered "not there" isn't enough, and one
   * fresh one may be a reload. "Couldn't ask" counts as in use.
   */
  async uses(app: string): Promise<boolean> {
    for (let again = false; ; again = true) {
      const answer = await this.ask(SLACK_PLUGIN, "slack.status", { v: 1 }, { timeoutMs: STATUS_MS });
      if (answer.status === "ok") { const status = pluginStatusSchema.safeParse(answer.value); return !status.success || status.data.app === app; }
      if (answer.status === "unknown") return true;
      if (again) return false;
      await new Promise((next) => setTimeout(next, this.o.absentAgainMs ?? ABSENT_AGAIN_MS));
    }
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
    const after = reply.after, view = viewOf(call);
    // Saved before Slack closes the pop-up. When it can't be, this throws, and the pop-up stays open with the words in it.
    const save = async () => {
      if (view !== null && await this.pending.has(view)) return;
      entry = await this.pending.save(call);
      this.finish(entry, after);
    };
    // A late answer makes Paseo for Slack say "press the button again": the same pop-up is sent once.
    const saving = (view === null ? undefined : this.accepted.get(view)) ?? save();
    if (view !== null) this.accept(view, saving);
    try { await saving; } catch (error) { if (view !== null) this.accepted.delete(view); throw error; }
    return ack === undefined ? {} : { ack };
  }
  private accept(view: string, saving: Promise<void>): void {
    this.accepted.set(view, saving);
    for (const old of this.accepted.keys()) { if (this.accepted.size <= REMEMBERED) break; this.accepted.delete(old); }
  }
  private submission(call: SlackMenuCall, entry: () => Pending | null) {
    const from = personOf(call);
    return this.make(() => from, async (input) => {
      const now = entry();
      if (now !== null) await this.pending.write({ ...now, began: true });
      await this.send(input, from);
    }, async (input, error) => {
      try { await this.recordFailure(input, error); } finally { await this.over(entry()); }
    })({ envelope_id: "", type: "interactive", payload: call.payload });
  }
  /** Failed, and said so: the same pop-up, still open after a late answer, may be sent again. Its file goes first. */
  private async over(entry: Pending | null): Promise<void> {
    if (entry === null) return;
    await this.pending.done(entry.id);
    const view = viewOf(entry.call);
    if (view !== null) this.accepted.delete(view);
  }
  /** Kept when it didn't get as far as an answer, so the next start looks at it. */
  private finish(entry: Pending, after: () => Promise<void>): void {
    this.work(async () => { await after(); await this.pending.done(entry.id); });
  }

  private async finishLeft(): Promise<void> {
    const { left, busy } = await this.pending.left();
    for (const entry of left) {
      // One that can't be handled doesn't stop the others.
      try { await this.finishOne(entry); } catch (error) { this.log(`[send-to-paseo] Slack menu: couldn't finish a saved form: ${error instanceof Error ? error.name : "error"}`); }
    }
    if (busy) this.later(this.o.leftAgainMs ?? LEFT_AGAIN_MS, () => this.finishLeft());
  }
  private async finishOne(left: Pending): Promise<void> {
    const entry: Pending = { ...left, ...this.pending.mine() }, view = viewOf(left.call);
    const old = !(Math.abs(Date.now() - left.at) < TOO_OLD_MS);
    if (view !== null) this.accept(view, Promise.resolve());
    const reply = left.began || old ? undefined : this.submission(left.call, () => entry);
    if (reply?.after !== undefined) { await this.pending.write(entry); this.finish(entry, reply.after); return; }
    const { ref, target, projectId, instruction, replyMode } = readSubmission(left.call.payload.view as never);
    if (ref !== null) await this.recordFailure({ ref, target, projectId, instruction, replyMode: replyMode ?? "none", permalink: null }, new Error(left.began ? RESTARTED : TOO_OLD));
    await this.over(left);
  }

  private make(from: () => { user: string }, send: SlackAppDeps["send"], recordFailure: SlackAppDeps["recordFailure"] = (input, error) => this.recordFailure(input, error)) {
    return createSlackApp({
      readSettings: async () => ({ ...(await settings.read()).slack, ownerUserId: from().user, pendingClaim: null }),
      requestClaim: async () => "owned",
      api: () => this.api,
      targets: this.o.paseo?.targets ?? slackTargets,
      send,
      recordFailure,
      log: this.log,
    });
  }
  /** Without a form. One that failed may be pressed again at once. */
  private async sendDirect(input: SlackSendInput): Promise<void> {
    const key = `${input.ref.channelId}/${input.ref.ts}`, now = Date.now();
    for (const [old, at] of this.direct) if (now - at >= SAME_MESSAGE_MS) this.direct.delete(old);
    if (this.direct.has(key)) { this.log("[send-to-paseo] Slack menu: this message was just sent, so not again"); return; }
    this.direct.set(key, now);
    try { await this.send(input); } catch (error) { this.direct.delete(key); throw error; }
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
