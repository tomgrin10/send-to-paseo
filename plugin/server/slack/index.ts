import type { SlackConnection, SlackTokenBox } from "../../shared/slack";
import { homedir } from "node:os";
import { join } from "node:path";
import { LineOwner } from "../line-owner/index";
import { settings } from "../settings";
import { explainSlackError, readToken } from "../../shared/slack-setup/index.mjs";
import { SlackApiError, slackApi, type SlackApi } from "./api";
import { createSlackApp, type SlackAppDeps } from "./app";
import { recordFailedSlackSend, sendSlackToPaseo, slackTargets } from "./send";
import { HELD_ELSEWHERE, SlackSocket, UNREADABLE, type SlackSocketState, type SlackWebSocketCtor } from "./socket";

/**
 * The Slack shortcut's lifecycle inside the plugin server. It runs only while Slack is on and both tokens are set,
 * reconciles after every settings save, and stops cleanly on unload. It depends on nothing from the browser half (no
 * pairing token, no bridge listener), so it works for someone who only uses the Slack desktop app.
 */

const DEAD_TOKEN = new Set(["invalid_auth", "not_authed", "account_inactive", "token_revoked", "token_expired"]);

/** Failures that say nothing about the setup: a trigger too old or already used, a limit, Slack or the network down. */
const PASSING = new Set(["expired_trigger_id", "exchanged_trigger_id", "ratelimited", "rate_limited", "internal_error", "fatal_error", "service_unavailable", "request_timeout"]);

export interface SlackRuntime {
  /** Re-reads settings and starts, keeps or stops the connection to match. */
  reconcile(): Promise<void>;
  /** Slack just accepted this pasted token, even if it's the one already saved. */
  accepted(box: SlackTokenBox): Promise<void>;
  connection(): SlackConnection;
  /** Someone turned this plugin's own app on, and Paseo for Slack, which had it, isn't using it any more. */
  takeBack(used: (app: string) => Promise<boolean>): Promise<void>;
  stop(): void;
}

function globalWebSocket(): SlackWebSocketCtor | null {
  const ctor = (globalThis as { WebSocket?: unknown }).WebSocket;
  return typeof ctor === "function" ? (ctor as SlackWebSocketCtor) : null;
}

export interface SlackRuntimeOptions {
  fetch?: typeof fetch;
  WebSocket?: SlackWebSocketCtor | null;
  onChange?: () => void;
  /** Tests replace the Paseo side; the plugin uses the real one. */
  paseo?: Partial<Pick<SlackAppDeps, "targets" | "send" | "recordFailure">>;
}

export function runSlack(options: SlackRuntimeOptions = {}): SlackRuntime {
  const fetcher = options.fetch ?? fetch;
  const WebSocketCtor = options.WebSocket === undefined ? globalWebSocket() : options.WebSocket;
  let since: string | null = null;
  let last: SlackSocketState = { state: "off", detail: null };
  let stopped = false;
  let botToken: string | null = null;
  /** Slack stopped accepting the bot token (revoked, app removed): said until Slack takes one again. */
  let botTrouble: string | null = null;
  const clearBotTrouble = () => {
    if (botTrouble === null) return;
    botTrouble = null;
    options.onChange?.();
  };
  /** Slack's code for the last pop-up it wouldn't open with working tokens. */
  let popupError: string | null = null;
  const setPopupError = (code: string | null) => {
    if (popupError === code) return;
    popupError = code;
    options.onChange?.();
  };
  const watched = (api: SlackApi, token: string): SlackApi => {
    const note = <A extends unknown[]>(call: (...args: A) => Promise<void>, opens: boolean) => async (...args: A) => {
      try {
        await call(...args);
        if (token !== botToken) return;
        clearBotTrouble();
        if (opens) setPopupError(null);
      } catch (error) {
        if (error instanceof SlackApiError && token === botToken) {
          if (DEAD_TOKEN.has(error.code)) {
            const { problem, fix } = explainSlackError(error.code, "bot");
            botTrouble = `${problem} ${fix}`;
            options.onChange?.();
          } else if (opens && !PASSING.has(error.code) && !error.code.startsWith("HTTP ")) {
            setPopupError(/^[a-z0-9_]{1,60}$/.test(error.code) ? error.code : "unknown_error");
          }
        }
        throw error;
      }
    };
    return { openView: note(api.openView, true), updateView: note(api.updateView, false), permalink: api.permalink };
  };

  /** The app the saved app-level token belongs to; null when the token doesn't say. */
  const appId = async () => { const { slack } = await settings.read(); return slack.appToken === null ? null : readToken(slack.appToken).appId; };
  // Read each time: tests move PASEO_HOME, and the record changes under us by design.
  const owner = () => new LineOwner({ directory: join(process.env.PASEO_HOME ?? join(homedir(), ".paseo"), "plugin-data", "slack-line"), me: "send-to-paseo" });
  /** Paseo for Slack has this app, or that can't be read: said also while the switch is off, so nobody is told to delete an app in use. */
  const held = async (): Promise<{ detail: string | null; settled: boolean }> => {
    const id = await appId();
    if (id === null) return { detail: null, settled: false };
    try {
      const o = await owner().read(id);
      return o.state === "none" || o.owner === "send-to-paseo" ? { detail: null, settled: false } : { detail: HELD_ELSEWHERE, settled: o.state === "settled" };
    } catch { return { detail: UNREADABLE, settled: false }; }
  };
  /** Once the app is the other plugin's for good, off is also what's saved: 2.10.0 doesn't read the record and would connect. */
  const letGo = async (): Promise<boolean> => {
    if (!(await held()).settled) return false;
    if ((await settings.read()).slack.enabled) await settings.updateSlack({ enabled: false });
    return true;
  };
  const may = async () => { const id = await appId(); return id === null || (await owner().mayConnect(id, true)).may; };

  const app = createSlackApp({
    readSettings: async () => (await settings.read()).slack,
    requestClaim: (claim) => settings.requestSlackClaim(claim),
    api: () => (botToken === null ? null : watched(slackApi(fetcher, botToken), botToken)),
    targets: options.paseo?.targets ?? slackTargets,
    send: options.paseo?.send ?? sendSlackToPaseo,
    recordFailure: options.paseo?.recordFailure ?? recordFailedSlackSend,
    log: (line) => console.log(line),
  });

  const socket = WebSocketCtor === null
    ? null
    : new SlackSocket({
        fetch: fetcher,
        WebSocket: WebSocketCtor,
        setTimeout: (callback, ms) => setTimeout(callback, ms),
        clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
        log: (line) => console.log(line),
        onEnvelope: app,
        may,
        onState: (state) => {
          if (state.state !== last.state) since = new Date().toISOString();
          last = state;
          if (state.state === "off" && state.detail === HELD_ELSEWHERE) letGo().catch(() => console.error("[send-to-paseo] Slack: couldn't save that this app is off here"));
          options.onChange?.();
        },
      });

  return {
    async reconcile() {
      if (stopped) return;
      await letGo();
      const { detail } = await held();
      const { slack } = await settings.read();
      if (slack.botToken !== botToken) clearBotTrouble();
      botToken = slack.botToken;
      if (socket === null) {
        last = slack.enabled ? { state: "error", detail: "This Paseo runs a Node without WebSocket (needs Node 22 or newer)." } : { state: "off", detail: null };
        return;
      }
      if (!slack.enabled) {
        if (socket.state.state !== "off" || socket.state.detail !== detail) socket.stop(detail);
        return;
      }
      if (slack.appToken === null || slack.botToken === null) {
        socket.stop(slack.appToken === null && slack.botToken === null ? "Add both tokens to connect." : slack.appToken === null ? "Add the app-level token (xapp-…) to connect." : "Add the bot token (xoxb-…) to connect.");
        return;
      }
      socket.start(slack.appToken);
    },
    async accepted(box) {
      if (box === "bot") clearBotTrouble();
      setPopupError(null);
      await this.reconcile();
    },
    async takeBack(used) {
      const id = await appId();
      if (id === null) return;
      // A record that can't be read is nobody's to take; the connection then says so.
      const may = await owner().mayConnect(id, true).then((o) => o.may, () => null);
      if (may === false && !(await used(id))) await owner().claim(id);
    },
    connection() {
      if (botTrouble !== null && last.state === "connected") return { state: "error", detail: botTrouble, since, token: "bot", popupError: null };
      return { state: last.state, detail: last.detail, since, token: last.state === "error" ? last.token ?? null : null, popupError: last.state === "connected" ? popupError : null };
    },
    stop() {
      stopped = true;
      socket?.stop(null);
    },
  };
}
