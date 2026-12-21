import { SLACK_CALLBACK_ID, type SlackMessageRef, type SlackReplyMode } from "../../shared/slack";
import type { SlackApi } from "./api";
import type { EnvelopeReply, SlackEnvelope } from "./socket";
import {
  CLAIM_ACTION_ID,
  SEND_VIEW_ID,
  claimView,
  decodeRef,
  errorView,
  privateView,
  readSubmission,
  refFromShortcut,
  sendView,
  type TargetOptions,
} from "./views";

/**
 * What a Slack interaction does. Pure of I/O: everything it touches comes in through `deps`, so the tests drive it
 * with fakes. Every reply acks at once (`socket.ts` sends it before running `after`).
 *
 * The owner lock: an installed app's shortcut is usable by anyone in the Slack workspace, but this one starts agents
 * on the owner's machine. Only `ownerUserId` may send. Unclaimed, the first shortcut asks "Use as me?"; anyone else
 * after that is told it is private. Checked again on every step, never only when the modal opened.
 */

export interface SlackOwnerSettings {
  ownerUserId: string | null;
  defaultTarget: string;
  replyMode: SlackReplyMode;
  skipModal: boolean;
}

export interface SlackSendInput {
  ref: SlackMessageRef;
  target: string;
  instruction: string;
  replyMode: SlackReplyMode;
  permalink: string | null;
}

export interface SlackAppDeps {
  readSettings(): Promise<SlackOwnerSettings>;
  claimOwner(userId: string, teamId: string | null, names: { name: string | null; teamDomain: string | null }): Promise<string>;
  /** Null when there is no bot token. */
  api(): SlackApi | null;
  /** The "Send to" choices. Must answer fast: the trigger_id is only good for 3 s. */
  targets(): Promise<TargetOptions>;
  send(input: SlackSendInput): Promise<void>;
  recordFailure(input: SlackSendInput, error: Error): Promise<void>;
  log(line: string): void;
}

interface Interaction {
  type?: unknown;
  callback_id?: unknown;
  trigger_id?: unknown;
  user?: { id?: unknown; team_id?: unknown; name?: unknown; username?: unknown };
  team?: { id?: unknown; domain?: unknown };
  view?: { id?: unknown; hash?: unknown; callback_id?: unknown; private_metadata?: unknown; state?: unknown };
  actions?: { action_id?: unknown }[];
}

const TARGETS_BUDGET_MS = 1_500;

function str(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

export function createSlackApp(deps: SlackAppDeps): (envelope: SlackEnvelope) => EnvelopeReply | undefined {
  /** The targets, or just "New agent" when the daemon is slow: an expired trigger_id would lose the modal. */
  async function targetsInTime(): Promise<TargetOptions> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const fallback = new Promise<TargetOptions>((resolve) => {
      timer = setTimeout(() => resolve({ newLabel: "New agent", agents: [] }), TARGETS_BUDGET_MS);
      timer.unref?.();
    });
    try {
      return await Promise.race([deps.targets().catch(() => ({ newLabel: "New agent", agents: [] })), fallback]);
    } finally {
      clearTimeout(timer);
    }
  }

  async function sendAndReport(input: SlackSendInput, api: SlackApi, triggerId: string | null): Promise<void> {
    try {
      await deps.send(input);
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      deps.log(`[send-to-paseo] Slack send failed: ${failure.message}`);
      await deps.recordFailure(input, failure).catch(() => undefined);
      // A trigger_id lives 3 s; a fast failure still gets a modal, a slow one shows in Recent sends.
      if (triggerId !== null) await api.openView(triggerId, errorView(failure.message)).catch(() => undefined);
    }
  }

  async function onShortcut(payload: Interaction): Promise<void> {
    const api = deps.api();
    const triggerId = str(payload.trigger_id);
    const userId = str(payload.user?.id);
    const ref = refFromShortcut(payload);
    if (api === null || triggerId === null || userId === null || ref === null) return;
    const current = await deps.readSettings();
    if (current.ownerUserId === null) {
      await api.openView(triggerId, claimView(ref, userId));
      return;
    }
    if (current.ownerUserId !== userId) {
      await api.openView(triggerId, privateView());
      return;
    }
    if (current.skipModal) {
      const permalink = await api.permalink(ref.channelId, ref.ts);
      await sendAndReport({ ref, target: current.defaultTarget, instruction: "", replyMode: current.replyMode, permalink }, api, triggerId);
      return;
    }
    const targets = await targetsInTime();
    await api.openView(triggerId, sendView({ ref, targets, defaultTarget: current.defaultTarget, replyMode: current.replyMode }));
  }

  async function onClaim(payload: Interaction): Promise<void> {
    const api = deps.api();
    const userId = str(payload.user?.id);
    const viewId = str(payload.view?.id);
    const ref = decodeRef(payload.view?.private_metadata);
    if (api === null || userId === null || viewId === null || ref === null) return;
    const teamId = str(payload.user?.team_id) ?? str(payload.team?.id);
    const owner = await deps.claimOwner(userId, teamId, { name: str(payload.user?.username) ?? str(payload.user?.name), teamDomain: str(payload.team?.domain) ?? ref.teamDomain });
    if (owner !== userId) {
      await api.updateView(viewId, privateView());
      return;
    }
    deps.log("[send-to-paseo] Slack shortcut claimed");
    const current = await deps.readSettings();
    const targets = await targetsInTime();
    await api.updateView(viewId, sendView({ ref, targets, defaultTarget: current.defaultTarget, replyMode: current.replyMode }));
  }

  async function onSubmit(payload: Interaction): Promise<void> {
    const api = deps.api();
    const userId = str(payload.user?.id);
    const submission = readSubmission(payload.view);
    if (api === null || userId === null || submission.ref === null) return;
    const current = await deps.readSettings();
    if (current.ownerUserId !== userId) {
      deps.log("[send-to-paseo] Slack: ignored a submission from someone other than the owner");
      return;
    }
    const permalink = await api.permalink(submission.ref.channelId, submission.ref.ts);
    await sendAndReport(
      {
        ref: submission.ref,
        target: submission.target,
        instruction: submission.instruction,
        replyMode: submission.replyMode ?? current.replyMode,
        permalink,
      },
      api,
      str(payload.trigger_id),
    );
  }

  return (envelope) => {
    if (envelope.type !== "interactive") return undefined;
    const payload = (envelope.payload ?? {}) as Interaction;
    if (payload.type === "message_action" && payload.callback_id === SLACK_CALLBACK_ID) {
      return { after: () => onShortcut(payload) };
    }
    if (payload.type === "block_actions" && (payload.actions ?? []).some((action) => action.action_id === CLAIM_ACTION_ID)) {
      return { after: () => onClaim(payload) };
    }
    if (payload.type === "view_submission" && payload.view?.callback_id === SEND_VIEW_ID) {
      // Close the modal now; the send (a new worktree can take a while) runs after the ack.
      return { ack: { response_action: "clear" }, after: () => onSubmit(payload) };
    }
    return undefined;
  };
}
