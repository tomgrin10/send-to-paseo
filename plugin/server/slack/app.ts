import { NEW_AGENT_TARGET, SLACK_CALLBACK_ID, liveClaim, type SlackClaim, type SlackMessageRef, type SlackReplyMode } from "../../shared/slack";
import type { SlackApi } from "./api";
import type { EnvelopeReply, SlackEnvelope } from "./socket";
import {
  CLAIM_ACTION_ID,
  SEND_VIEW_ID,
  claimView,
  confirmView,
  decodeRef,
  errorView,
  privateView,
  readSubmission,
  refFromShortcut,
  projectSuggestions,
  sendView,
  waitingView,
  BLOCK,
  type TargetOptions,
} from "./views";
import { EMPTY_TARGETS, targetSuggestions, type SlackOption } from "./targets";

/**
 * What a Slack interaction does. Pure of I/O: everything it touches comes in through `deps`, so the tests drive it
 * with fakes. Every reply acks at once (`socket.ts` sends it before running `after`).
 *
 * The owner lock: an installed app's shortcut is usable by anyone in the Slack workspace, but this one starts agents
 * on the owner's machine. Only `ownerUserId` may send. Unclaimed, the shortcut asks "Use as me?", and pressing it only
 * records a pending claim: the owner is made in Paseo (Allow), never from Slack. One pending claim at a time; anyone else
 * after that is told it is private. Checked again on every step, never only when the modal opened.
 */

export interface SlackOwnerSettings {
  ownerUserId: string | null;
  pendingClaim: SlackClaim | null;
  defaultTarget: string;
  /** Where a new agent starts unless the modal picks another; null: the modal asks. */
  defaultProjectId: string | null;
  replyMode: SlackReplyMode;
  skipModal: boolean;
}

export interface SlackSendInput {
  ref: SlackMessageRef;
  target: string;
  /** The project for a new agent; null for an existing-agent target. */
  projectId: string | null;
  instruction: string;
  replyMode: SlackReplyMode;
  permalink: string | null;
  /** Who pressed, when it isn't this plugin's own app that says so (`via-plugin.ts`). */
  sender?: { user: string; name: string | null };
}

export interface SlackAppDeps {
  readSettings(): Promise<SlackOwnerSettings>;
  /** Records a pending claim (never an owner): Allow in Paseo makes the owner. */
  requestClaim(claim: Omit<SlackClaim, "requestedAt">): Promise<"owner" | "owned" | "pending" | "pending-other">;
  /** Null when there is no bot token. */
  api(): SlackApi | null;
  /**
   * Reads what the modal can send to. Calls `publish` as soon as Paseo has answered and again once Follow-up has added
   * to it, and settles when there is nothing more to come.
   */
  targets(publish: (options: TargetOptions) => void): Promise<void>;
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
  action_id?: unknown;
  value?: unknown;
}

const TARGETS_BUDGET_MS = 1_500;
/** With a list from an earlier modal there is something to open with; the fresh one lands while the owner reads. */
const KNOWN_TARGETS_BUDGET_MS = 400;

function str(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

export function createSlackApp(deps: SlackAppDeps): (envelope: SlackEnvelope) => EnvelopeReply | undefined {
  /**
   * What the last modal can send to, and the owner last read: a typed search (`block_suggestion`) must be answered in
   * its ack, so it can't wait for Paseo, Follow-up or the settings file. Refreshed when a modal opens, never per key.
   */
  let options: TargetOptions = { targets: EMPTY_TARGETS, projects: [] };
  let loads = 0;
  let knownOwner: string | null = null;
  const readSettings = async (): Promise<SlackOwnerSettings> => {
    const current = await deps.readSettings();
    knownOwner = current.ownerUserId;
    return current;
  };
  const modal = (ref: SlackMessageRef, targets: TargetOptions, current: SlackOwnerSettings) =>
    sendView({ ref, targets, defaultTarget: current.defaultTarget, defaultProjectId: current.defaultProjectId, replyMode: current.replyMode });

  /** Refreshes `options`; a load that a newer one overtook changes nothing. A failed one keeps what was there. */
  async function refresh(): Promise<void> {
    const load = ++loads;
    try {
      await deps.targets((next) => { if (load === loads) options = next; });
    } catch (error) {
      deps.log(`[send-to-paseo] Slack: couldn't read the workspaces: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** What to open the modal with: the fresh answer, or what's there when Paseo is slow (an expired trigger_id would lose the modal). */
  async function targetsInTime(): Promise<TargetOptions> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const budget = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, options.targets.rows.size > 0 ? KNOWN_TARGETS_BUDGET_MS : TARGETS_BUDGET_MS);
      timer.unref?.();
    });
    await Promise.race([refresh(), budget]);
    clearTimeout(timer);
    return options;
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
    const current = await readSettings();
    if (current.ownerUserId === null) {
      const pending = liveClaim(current.pendingClaim);
      await api.openView(triggerId, pending === null ? claimView(ref, userId) : pending.userId === userId ? confirmView() : waitingView());
      return;
    }
    if (current.ownerUserId !== userId) {
      await api.openView(triggerId, privateView());
      return;
    }
    const newAgent = current.defaultTarget === NEW_AGENT_TARGET;
    // Skip the modal only when the defaults say everything; a new agent with no default project opens the modal.
    if (current.skipModal && !(newAgent && current.defaultProjectId === null)) {
      const permalink = await api.permalink(ref.channelId, ref.ts);
      await sendAndReport({ ref, target: current.defaultTarget, projectId: newAgent ? current.defaultProjectId : null, instruction: "", replyMode: current.replyMode, permalink }, api, triggerId);
      return;
    }
    const started = Date.now();
    const targets = await targetsInTime();
    await api.openView(triggerId, modal(ref, targets, current));
    deps.log(`[send-to-paseo] Slack pop-up opened with ${targets.targets.rows.size} rows and ${targets.projects.length} projects in ${Date.now() - started} ms`);
  }

  async function onClaim(payload: Interaction): Promise<void> {
    const api = deps.api();
    const userId = str(payload.user?.id);
    const viewId = str(payload.view?.id);
    const ref = decodeRef(payload.view?.private_metadata);
    if (api === null || userId === null || viewId === null || ref === null) return;
    const teamId = str(payload.user?.team_id) ?? str(payload.team?.id);
    const outcome = await deps.requestClaim({ userId, teamId, name: str(payload.user?.username) ?? str(payload.user?.name), teamDomain: str(payload.team?.domain) ?? ref.teamDomain });
    if (outcome === "pending") {
      deps.log("[send-to-paseo] Slack: someone asked to use the shortcut; waiting for Allow in Paseo");
      await api.updateView(viewId, confirmView());
      return;
    }
    if (outcome !== "owner") {
      await api.updateView(viewId, outcome === "pending-other" ? waitingView() : privateView());
      return;
    }
    // Already the owner (an old claim modal): carry on to the send modal.
    const current = await readSettings();
    const targets = await targetsInTime();
    await api.updateView(viewId, modal(ref, targets, current));
  }

  async function onSubmit(payload: Interaction): Promise<void> {
    const api = deps.api();
    const userId = str(payload.user?.id);
    const submission = readSubmission(payload.view);
    if (api === null || userId === null || submission.ref === null) return;
    const current = await readSettings();
    if (current.ownerUserId !== userId) {
      deps.log("[send-to-paseo] Slack: ignored a submission from someone other than the owner");
      return;
    }
    const permalink = await api.permalink(submission.ref.channelId, submission.ref.ts);
    await sendAndReport(
      {
        ref: submission.ref,
        target: submission.target,
        projectId: submission.target === NEW_AGENT_TARGET ? submission.projectId : null,
        instruction: submission.instruction,
        replyMode: submission.replyMode ?? current.replyMode,
        permalink,
      },
      api,
      str(payload.trigger_id),
    );
  }

  /**
   * A typed search. Answered from memory at once; only a pop-up from before a plugin reload has to read first, inside
   * the same budget as opening one. Slack shows nothing for a missing, late or refused answer, so each one leaves a line
   * in the log: numbers only, never what was typed or found.
   */
  function onSearch(payload: Interaction, field: typeof BLOCK.project | typeof BLOCK.target): EnvelopeReply {
    const started = Date.now();
    const userId = str(payload.user?.id);
    const query = typeof payload.value === "string" ? payload.value : "";
    let line = "";
    const answer = (): { options: SlackOption[] } => {
      // Only the owner's pop-up gets answers.
      const mine = knownOwner !== null && userId === knownOwner;
      const found = !mine ? [] : field === BLOCK.project ? projectSuggestions(options.projects, query) : targetSuggestions(options.targets, query);
      const rows = field === BLOCK.project ? options.projects.length : options.targets.rows.size;
      line = `owner ${mine ? "yes" : "NO"}, ${query.length} typed, ${rows} rows, ${found.length} options`;
      return { options: found };
    };
    const read = async () => {
      const current = await readSettings();
      if (current.ownerUserId === userId && loads === 0) await targetsInTime();
      return answer();
    };
    return {
      ack: knownOwner === null || (userId === knownOwner && loads === 0) ? read() : answer(),
      after: async () => deps.log(`[send-to-paseo] Slack search (${field}): ${line}, answered in ${Date.now() - started} ms`),
    };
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
    if (payload.type === "block_suggestion" && (payload.action_id === BLOCK.project || payload.action_id === BLOCK.target)) {
      return onSearch(payload, payload.action_id);
    }
    if (payload.type === "view_submission" && payload.view?.callback_id === SEND_VIEW_ID) {
      const submission = readSubmission(payload.view);
      if (submission.target === NEW_AGENT_TARGET && submission.projectId === null) {
        // Keep the modal open with the field marked, rather than failing the send later.
        return { ack: { response_action: "errors", errors: { [BLOCK.project]: "Choose a project for the new agent." } } };
      }
      // Close the modal now; the send (a new worktree can take a while) runs after the ack.
      return { ack: { response_action: "clear" }, after: () => onSubmit(payload) };
    }
    deps.log(`[send-to-paseo] Slack: nothing here answers a ${String(payload.type).slice(0, 40)} event`);
    return undefined;
  };
}
