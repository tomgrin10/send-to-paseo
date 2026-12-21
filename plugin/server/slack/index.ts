import type { SlackConnection } from "../../shared/slack";
import { settings } from "../settings";
import { slackApi } from "./api";
import { createSlackApp, type SlackAppDeps } from "./app";
import { recordFailedSlackSend, sendSlackToPaseo, slackTargets } from "./send";
import { SlackSocket, type SlackSocketState, type SlackWebSocketCtor } from "./socket";

/**
 * The Slack shortcut's lifecycle inside the plugin server. It runs only while Slack is on and both tokens are set,
 * reconciles after every settings save, and stops cleanly on unload. It depends on nothing from the browser half (no
 * pairing token, no bridge listener), so it works for someone who only uses the Slack desktop app.
 */

export interface SlackRuntime {
  /** Re-reads settings and starts, keeps or stops the connection to match. */
  reconcile(): Promise<void>;
  connection(): SlackConnection;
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

  const app = createSlackApp({
    readSettings: async () => (await settings.read()).slack,
    claimOwner: (userId, teamId, names) => settings.claimSlackOwner(userId, teamId, names),
    api: () => (botToken === null ? null : slackApi(fetcher, botToken)),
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
        onState: (state) => {
          if (state.state !== last.state) since = new Date().toISOString();
          last = state;
          options.onChange?.();
        },
      });

  return {
    async reconcile() {
      if (stopped) return;
      const { slack } = await settings.read();
      botToken = slack.botToken;
      if (socket === null) {
        last = slack.enabled ? { state: "error", detail: "This Paseo runs a Node without WebSocket (needs Node 22 or newer)." } : { state: "off", detail: null };
        return;
      }
      if (!slack.enabled) {
        if (socket.state.state !== "off" || socket.state.detail !== null) socket.stop(null);
        return;
      }
      if (slack.appToken === null || slack.botToken === null) {
        socket.stop(slack.appToken === null && slack.botToken === null ? "Add both tokens to connect." : slack.appToken === null ? "Add the app-level token (xapp-…) to connect." : "Add the bot token (xoxb-…) to connect.");
        return;
      }
      socket.start(slack.appToken);
    },
    connection() {
      return { state: last.state, detail: last.detail, since };
    },
    stop() {
      stopped = true;
      socket?.stop(null);
    },
  };
}
