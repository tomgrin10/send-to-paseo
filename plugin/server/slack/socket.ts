/**
 * A Slack Socket Mode client with no dependencies: `fetch` for `apps.connections.open`, then a WebSocket (Node's
 * global one by default). Socket Mode is why this works on a machine with no public URL.
 *
 * Rules it keeps (Slack's, and this plugin's):
 * - every envelope is acked by `envelope_id` the moment it arrives, before any work (Slack's limit is 3 s);
 * - `hello` means connected; `disconnect` means open a fresh connection now; a drop reconnects with capped backoff;
 * - one connection at a time: a newer one always closes the older, and events from an older one are ignored;
 * - a token Slack rejects stops retrying until the settings change, since retrying a bad token only spams Slack;
 * - no intervals: the only timer is one unref'd one-shot for the next reconnect, cleared by `stop()`, so a plugin
 *   reload never hangs on it.
 * Tokens are never logged or put into a status detail.
 */

import { explainSlackError } from "../../shared/slack-setup/index.mjs";

export interface SlackWebSocketLike {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open" | "message" | "close" | "error", listener: (event: { data?: unknown; code?: number; reason?: string; message?: string }) => void): void;
}

export type SlackWebSocketCtor = new (url: string) => SlackWebSocketLike;

export interface SlackEnvelope {
  envelope_id: string;
  type: string;
  payload?: unknown;
  accepts_response_payload?: boolean;
}

/** What to send back in the ack (`{ envelope_id, payload }`), and the work to run after the ack has gone. */
export interface EnvelopeReply {
  /** A promise when the answer has to be read first; it must settle well inside Slack's 3 s. */
  ack?: Record<string, unknown> | Promise<Record<string, unknown>>;
  after?: () => Promise<void>;
}

export type SlackSocketState =
  | { state: "off"; detail: string | null }
  | { state: "connecting"; detail: string | null }
  | { state: "connected"; detail: null }
  /** `token`: Slack refused the app-level token, so a new one is the fix. */
  | { state: "error"; detail: string; token?: "app" };

export interface SlackSocketDeps {
  fetch: typeof fetch;
  WebSocket: SlackWebSocketCtor;
  setTimeout: (callback: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
  log: (line: string) => void;
  onEnvelope: (envelope: SlackEnvelope) => EnvelopeReply | undefined;
  /**
   * Whether this plugin may be connected to the app, asked before every connect and every ack
   * (one-slack-app-one-connection). Throws when that can't be read: then nothing connects and nothing is acked.
   */
  may?: () => Promise<boolean>;
  onState: (state: SlackSocketState) => void;
}

/** 1 s, 2 s, 4 s … capped at 60 s; reset by a `hello`. */
export const BACKOFF_MS = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 60_000] as const;
const OPEN_TIMEOUT_MS = 10_000;
export const HELD_ELSEWHERE = "Slack for Paseo uses this Slack app now, so this connection is off.";
export const UNREADABLE = "Couldn't read which plugin uses this Slack app.";
/** Errors from `apps.connections.open` that no retry will fix. */
const FATAL = new Set(["invalid_auth", "not_authed", "account_inactive", "token_revoked", "token_expired", "not_allowed_token_type", "missing_scope"]);

function fatalDetail(error: string): string {
  const { problem, fix } = explainSlackError(error, "app");
  return `${problem} ${fix}`;
}

export class SlackSocket {
  private token: string | null = null;
  /** Bumped by every connect and every stop; events from an older generation are ignored. */
  private generation = 0;
  private socket: SlackWebSocketLike | null = null;
  private timer: unknown = null;
  private attempt = 0;
  /** Events whose app is being checked, or whose answer is being made. */
  private readonly answering = new Set<Promise<unknown>>();
  private current: SlackSocketState = { state: "off", detail: null };

  constructor(private readonly deps: SlackSocketDeps) {}

  get state(): SlackSocketState {
    return this.current;
  }

  /** Starts (or keeps) a connection for this app token. Same token while connecting or connected: no-op. */
  start(appToken: string): void {
    if (this.token === appToken && (this.current.state === "connecting" || this.current.state === "connected")) return;
    this.stop(null);
    this.token = appToken;
    this.attempt = 0;
    void this.connect();
  }

  /** Closes everything; `detail` says why it is off (null: turned off). */
  stop(detail: string | null = null): void {
    this.generation += 1;
    this.token = null;
    this.clearTimer();
    this.closeSocket();
    this.setState({ state: "off", detail });
  }

  private setState(next: SlackSocketState): void {
    this.current = next;
    try { this.deps.onState(next); } catch { /* a listener never breaks the socket */ }
  }

  private clearTimer(): void {
    if (this.timer !== null) this.deps.clearTimeout(this.timer);
    this.timer = null;
  }

  private closeSocket(): void {
    const socket = this.socket;
    this.socket = null;
    if (socket === null) return;
    try { socket.close(1000, "closing"); } catch { /* already closed */ }
  }

  private scheduleReconnect(detail: string): void {
    if (this.token === null) return;
    const delay = BACKOFF_MS[Math.min(this.attempt, BACKOFF_MS.length - 1)]!;
    this.attempt += 1;
    this.setState({ state: "connecting", detail: `${detail} Retrying in ${Math.round(delay / 1_000)} s.` });
    this.clearTimer();
    const generation = this.generation;
    const handle = this.deps.setTimeout(() => {
      this.timer = null;
      if (generation === this.generation) void this.connect();
    }, delay);
    (handle as { unref?: () => void } | null)?.unref?.();
    this.timer = handle;
  }

  private async connect(): Promise<void> {
    const token = this.token;
    if (token === null) return;
    this.generation += 1;
    const generation = this.generation;
    this.clearTimer();
    this.closeSocket();
    if (this.current.state !== "connecting") this.setState({ state: "connecting", detail: null });

    if (this.deps.may !== undefined) {
      let may: boolean | null = null;
      try { may = await this.deps.may(); } catch { /* couldn't be read */ }
      if (generation !== this.generation) return;
      if (may === null) { this.scheduleReconnect(UNREADABLE); return; }
      if (!may) { this.stop(HELD_ELSEWHERE); return; }
    }

    let url: string;
    try {
      const response = await this.deps.fetch("https://slack.com/api/apps.connections.open", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/x-www-form-urlencoded" },
        signal: timeoutSignal(OPEN_TIMEOUT_MS),
      });
      const body = (await response.json().catch(() => ({}))) as { ok?: boolean; url?: string; error?: string };
      if (generation !== this.generation) return;
      if (body.ok !== true || typeof body.url !== "string") {
        const error = body.error ?? `HTTP ${response.status}`;
        if (FATAL.has(error)) {
          this.deps.log(`[send-to-paseo] Slack refused the app-level token (${error})`);
          this.generation += 1;
          this.setState({ state: "error", detail: fatalDetail(error), token: "app" });
          return;
        }
        this.scheduleReconnect(`Slack didn't open a connection (${error}).`);
        return;
      }
      url = body.url;
    } catch (error) {
      if (generation !== this.generation) return;
      this.scheduleReconnect(`Couldn't reach Slack (${error instanceof Error ? error.name : "network error"}).`);
      return;
    }

    let socket: SlackWebSocketLike;
    try {
      socket = new this.deps.WebSocket(url);
    } catch (error) {
      this.scheduleReconnect(`Couldn't open the Slack socket (${error instanceof Error ? error.message : String(error)}).`);
      return;
    }
    this.socket = socket;
    socket.addEventListener("message", (event) => {
      if (generation !== this.generation) return;
      this.onMessage(socket, typeof event.data === "string" ? event.data : String(event.data ?? ""));
    });
    socket.addEventListener("close", (event) => {
      if (generation !== this.generation) return;
      this.socket = null;
      this.scheduleReconnect(`The Slack connection closed${event.code === undefined ? "" : ` (${event.code})`}.`);
    });
    socket.addEventListener("error", () => {
      // A close event follows an error; reconnecting happens there, once.
    });
  }

  private onMessage(socket: SlackWebSocketLike, raw: string): void {
    let message: { type?: unknown; envelope_id?: unknown; reason?: unknown };
    try {
      message = JSON.parse(raw) as typeof message;
    } catch {
      return;
    }
    if (message.type === "hello") {
      this.attempt = 0;
      this.setState({ state: "connected", detail: null });
      return;
    }
    if (message.type === "disconnect") {
      // Slack is about to close this one (refresh, or a warning): open a fresh connection now.
      this.deps.log(`[send-to-paseo] Slack asked to reconnect (${typeof message.reason === "string" ? message.reason : "no reason"})`);
      // What came before it is answered first: the new connection closes this one.
      if (this.answering.size === 0) { void this.connect(); return; }
      const generation = this.generation;
      void Promise.allSettled(this.answering).then(() => { if (generation === this.generation) void this.connect(); });
      return;
    }
    if (typeof message.envelope_id !== "string") return;
    const envelope = message as SlackEnvelope;
    if (this.deps.may === undefined) { this.take(socket, envelope); return; }
    const generation = this.generation;
    this.answer(this.deps.may().then(
      (may) => {
        if (generation !== this.generation) return;
        if (may) return this.take(socket, envelope);
        this.stop(HELD_ELSEWHERE);
      },
      () => this.deps.log(`[send-to-paseo] Slack: left a ${envelope.type} event alone: couldn't read which plugin uses this app`),
    ));
  }
  private answer(work: Promise<unknown>): void {
    this.answering.add(work);
    void work.finally(() => this.answering.delete(work)).catch(() => undefined);
  }

  private take(socket: SlackWebSocketLike, envelope: SlackEnvelope): Promise<void> | void {
    let reply: EnvelopeReply | undefined;
    try {
      reply = this.deps.onEnvelope(envelope);
    } catch (error) {
      this.deps.log(`[send-to-paseo] Slack: couldn't handle a ${envelope.type} event: ${error instanceof Error ? error.message : String(error)}`);
    }
    // The ack goes first, always: Slack retries (and shows the user an error) after 3 s without one.
    if (reply?.ack instanceof Promise) {
      return reply.ack.then(
        (payload) => this.acknowledge(socket, envelope, payload, reply.after),
        (error: unknown) => {
          this.deps.log(`[send-to-paseo] Slack: couldn't answer a ${envelope.type} event: ${error instanceof Error ? error.message : String(error)}`);
          this.acknowledge(socket, envelope, undefined, reply.after);
        },
      );
    }
    this.acknowledge(socket, envelope, reply?.ack, reply?.after);
  }

  private acknowledge(socket: SlackWebSocketLike, envelope: SlackEnvelope, payload: Record<string, unknown> | undefined, after?: () => Promise<void>): void {
    try {
      socket.send(JSON.stringify(payload === undefined ? { envelope_id: envelope.envelope_id } : { envelope_id: envelope.envelope_id, payload }));
    } catch (error) {
      this.deps.log(`[send-to-paseo] Slack: couldn't ack an event: ${error instanceof Error ? error.message : String(error)}`);
    }
    after?.().catch((error: unknown) => {
      this.deps.log(`[send-to-paseo] Slack: ${envelope.type} work failed: ${error instanceof Error ? error.message : String(error)}`);
    });
  }
}

/** `AbortSignal.timeout`, which this package's TypeScript lib doesn't declare. */
function timeoutSignal(ms: number): AbortSignal {
  return (AbortSignal as unknown as { timeout(ms: number): AbortSignal }).timeout(ms);
}
