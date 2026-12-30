import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { BridgeError } from "../shared/contracts";
import { resolveDaemonPassword } from "./daemon-password";
import { settings } from "./settings";
import { invokeFollowUp } from "./follow-up-id";
import { sharedDaemon } from "./shared-daemon";
import { CLIENT_SPECIFIER, daemonHttpGet, describeConnectFailure, findWebSocket, resolveEndpoint, webSocketFactory, type DaemonEndpoint } from "./daemon-endpoint/index.mjs";

/**
 * The plugin's one held daemon connection (one-held-daemon-connection, AGENTS.md).
 *
 * Only RPC handlers receive a `paseo` handle, and the bridge serves requests
 * that arrive long before any surface is opened, so it keeps its own
 * connection. Every bridge request (`withPaseo`) and every optional Follow Up
 * call (`callFollowUp`) runs on the same held DaemonClient: a request gets a
 * scoped SDK view (`createPaseoApi`) that is disposed when it ends, never a new
 * socket. A drop retires the connection and the next request opens one fresh;
 * `closeDaemon` in the plugin's teardown closes it, so a held socket never
 * hangs Paseo's "Stopping plugin" step. 2026-11-17 live: a connection per
 * request meant about 20 hellos a minute for each of the two client names
 * while a browser had the extension open.
 */

const CONNECT_TIMEOUT_MS = 10_000;
const STATUS_TIMEOUT_MS = 2_000;
/**
 * An optional Follow Up call gives up after this long. The popover's lookups never spend it on a
 * connect (they run only on a connected client, warm-daemon-connection), so it covers the RPC alone.
 */
const FOLLOW_UP_TIMEOUT_MS = 2_000;
const STATUS_TTL_MS = 15_000;

type PaseoApi = PluginHandlerContext["paseo"];

/** The subset of Paseo's DaemonClient this plugin uses. */
interface DaemonClient {
  sendMessage?: AgentMessageSender;
  connect(): Promise<void>;
  close(): Promise<void>;
  invokePluginRpc(plugin: string, method: string, input: unknown): Promise<unknown>;
  getConnectionState?(): { status: string };
}

interface ClientModule {
  createPaseoApi(client: DaemonClient): PaseoApi & { dispose(): Promise<void> };
  DaemonClient: new (options: {
    url: string;
    clientId: string;
    clientType: "cli";
    reconnect: { enabled: boolean };
    connectTimeoutMs: number;
    suppressSendErrors: boolean;
    capabilities: Record<string, boolean>;
    password?: string;
    webSocketFactory?: ReturnType<typeof webSocketFactory>;
  }) => DaemonClient;
}

/**
 * What this client says it can take (a-workspace-needs-no-project). Since Paseo 0.22 a workspace can have no project, and
 * without this Paseo leaves those, and their agents, out of every answer. A host that doesn't know it ignores it.
 */
const CLIENT_CAPABILITIES = { projectless_workspaces: true };

let clientModule: ClientModule | null = null;
/** The `ws` package Paseo's client ships with, or null when this host has none (the client then keeps its default). */
let wsModule: (new (...args: any[]) => unknown) | null | undefined;

/**
 * Borrows Paseo's own SDK and daemon client from the host at runtime.
 *
 * The specifiers are assembled rather than written as literals so the plugin
 * compiler cannot resolve them at build time. That keeps the plugin installable
 * from a directory or from Git without a package manager step, and it removes
 * any chance of a protocol version skew between a bundled copy of the SDK and
 * the daemon actually running.
 */
function loadClientModule(): ClientModule {
  if (clientModule !== null) return clientModule;
  const sdk = ["@getpaseo", "client"].join("/");
  const internal = [sdk, "internal", "daemon-client"].join("/");
  // Paseo compiles plugin backends to CommonJS, so `require` is normally right
  // here. `createRequire` keeps this working if a host ever loads the module as
  // real ESM instead, where `require` is not defined.
  const load: NodeRequire =
    typeof require === "function" ? require : createRequire(join(process.cwd(), "noop.cjs"));
  try {
    const { createPaseoApi } = load(sdk) as Pick<ClientModule, "createPaseoApi">;
    const { DaemonClient } = load(internal) as Pick<ClientModule, "DaemonClient">;
    clientModule = { createPaseoApi, DaemonClient };
    // Resolved beside Paseo's own client, so the plugin still adds no dependency
    // (daemon-connection-reaches-every-listener): Node's built-in WebSocket, the
    // client's default, cannot open a UNIX socket or a pipe. Paseo's plugin runner
    // is the reliable base; the module's own require.resolve is the fallback.
    wsModule = findWebSocket([
      () => createRequire(process.argv[1] ?? join(process.cwd(), "noop.cjs")).resolve(CLIENT_SPECIFIER),
      () => load.resolve(internal),
    ]);
  } catch (error) {
    throw new BridgeError(
      "daemon_unreachable",
      `This Paseo host does not expose its client SDK (${sdk}), which the Send to Paseo bridge needs: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  return clientModule;
}

let cachedEndpoint: DaemonEndpoint | null = null;

/**
 * Where the daemon is, from `PASEO_DAEMON_URL` or `daemon.listen` in config (Paseo's default when
 * neither says). One value for the WebSocket and the HTTP status read
 * (daemon-connection-reaches-every-listener, AGENTS.md).
 */
async function resolveDaemonEndpoint(): Promise<DaemonEndpoint> {
  if (cachedEndpoint !== null) return cachedEndpoint;
  const home = process.env.PASEO_HOME ?? join(homedir(), ".paseo");
  let listen: string | undefined;
  try {
    const raw = JSON.parse(await readFile(join(home, "config.json"), "utf8")) as {
      daemon?: { listen?: unknown };
    };
    if (typeof raw.daemon?.listen === "string") listen = raw.daemon.listen;
  } catch {
    // Fall through to the documented default.
  }
  cachedEndpoint = resolveEndpoint(listen, process.env, homedir());
  return cachedEndpoint;
}

/**
 * The daemon password, when this daemon requires one.
 *
 * A daemon that listens on anything other than loopback turns on
 * `daemon.auth.password`, and then it rejects an unauthenticated WebSocket with
 * `Password required` and answers `/api/status` with `401` — so without this the
 * plugin lists no providers, no modes, reports the daemon unreachable, and every
 * send fails. Measured against a daemon on `0.0.0.0:6767`.
 *
 * It cannot be recovered from `config.json`: what is stored there is a bcrypt
 * hash (`$2b$12$…`), by design. The plaintext has to be supplied. Four sources,
 * in order:
 *
 *   1. `SEND_TO_PASEO_DAEMON_PASSWORD` — this plugin's own override.
 *   2. `PASEO_PASSWORD` — the standard Paseo variable, the same one the `paseo`
 *      CLI reads. Honoured for the same reason `PASEO_HOME` and
 *      `PASEO_DAEMON_URL` are: a machine already configured for the CLI should
 *      not need configuring again for this.
 *   3. `~/paseo-hub/secrets/daemon-password` — the Paseo VM convention.
 *   4. `daemonPassword` in the plugin's own `settings.json`.
 *
 * The env vars are checked first, but the two files are reloadable: the plugin
 * subprocess inherits the daemon's environment, which is fixed at daemon
 * start, and restarting the daemon kills running agents. A file change is
 * picked up by `paseo plugin reload`.
 *
 * Password values are never logged, echoed into an error, or included in a
 * status payload — the same treatment as the pairing token.
 */
async function resolvePassword(): Promise<string | undefined> {
  return resolveDaemonPassword(async () => (await settings.read()).daemonPassword);
}

/**
 * Builds and connects the one client. The only place a DaemonClient is built;
 * a failure here is a `daemon_unreachable` BridgeError.
 */
async function openDaemon(): Promise<DaemonClient> {
  const { DaemonClient } = loadClientModule();
  const password = await resolvePassword();
  const endpoint = await resolveDaemonEndpoint();
  const client = new DaemonClient({
    url: endpoint.url,
    clientId: "send-to-paseo",
    clientType: "cli",
    reconnect: { enabled: false },
    connectTimeoutMs: CONNECT_TIMEOUT_MS,
    suppressSendErrors: true,
    capabilities: CLIENT_CAPABILITIES,
    // Omitted rather than passed as "" when there is none, so a daemon without
    // auth is unaffected.
    ...(password === undefined ? {} : { password }),
    ...(wsModule ? { webSocketFactory: webSocketFactory(wsModule, endpoint) } : {}),
  });
  try {
    await client.connect();
    return client;
  } catch (error) {
    await client.close().catch(() => undefined);
    let detail = describeConnectFailure(endpoint, error);
    if (endpoint.socketPath && !wsModule) detail += " (the ws package was not found beside Paseo's client, and Node's own WebSocket cannot open a socket)";
    // A daemon that wants a password is REACHABLE and refusing, which is a
    // different fix from "start Paseo". The hint has to say which.
    if (/password/i.test(detail)) {
      throw new BridgeError(
        "daemon_unreachable",
        "The Paseo daemon requires a password and the plugin does not have it.",
        "Set SEND_TO_PASEO_DAEMON_PASSWORD, ~/paseo-hub/secrets/daemon-password, or daemonPassword in the plugin settings, then run: paseo plugin reload send-to-paseo",
      );
    }
    throw new BridgeError(
      "daemon_unreachable",
      "The Paseo daemon is not reachable from the plugin.",
      detail,
    );
  }
}

/**
 * A failed open as one log line, the real cause included (the hint carries the
 * client's own reason). sharedDaemon logs it once per cause.
 */
function connectFailureLine(error: unknown): string {
  if (error instanceof BridgeError) return `[send-to-paseo] ${error.message}${error.hint ? ` ${error.hint}` : ""}`;
  return `[send-to-paseo] ${error instanceof Error ? error.message : String(error)}`;
}

const shared = sharedDaemon(openDaemon, { keepWarm: true, describeFailure: connectFailureLine });

/** Opens the held connection in the background. The plugin calls it at start so no popover pays for the connect. */
export function warmDaemon(): void {
  shared.warm();
}

/** Closes the held connection. The plugin's teardown runs it after the bridge stops. */
export function closeDaemon(): Promise<void> {
  return shared.close();
}

/**
 * Thrown when Follow-up could not be asked: no connected client yet, the call outran its budget, or
 * the socket went away. That is "couldn't check", never "Follow-up has nothing" (AGENTS.md,
 * optional-lookup-never-silent). Follow-up's own answers, absence included, are thrown as they are.
 */
export class FollowUpUnreachableError extends Error {
  readonly code = "follow_up_unreachable";
}
export const isFollowUpUnreachable = (error: unknown): boolean =>
  (error as { code?: unknown } | null)?.code === "follow_up_unreachable";

/**
 * Optional companion RPCs always target this daemon, never a browser-selected host. With
 * `ifConnected` (the popover's lookups) the call never waits on a connect: no connected client
 * means unreachable at once, and the background warm-up is already reconnecting.
 */
export async function callFollowUp(method: "follow.pr-owner" | "follow.pr-workspaces" | "follow.browser-exchange", input: unknown, options: { ifConnected?: boolean } = {}): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let reached = false;
  try {
    return await Promise.race([
      shared.run(async (client) => {
        reached = true;
        try {
          return await invokeFollowUp((plugin, m, i) => client.invokePluginRpc(plugin, m, i), method, input);
        } catch (error) {
          // The socket went away under the call: the question never got its answer.
          const status = client.getConnectionState?.().status;
          if (status !== undefined && status !== "connected") throw new FollowUpUnreachableError(error instanceof Error ? error.message : String(error));
          throw error;
        }
      }, { ifConnected: options.ifConnected === true }),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new FollowUpUnreachableError("Optional Follow Up request timed out.")), FOLLOW_UP_TIMEOUT_MS); timer.unref?.(); }),
    ]);
  } catch (error) {
    if (isFollowUpUnreachable(error)) throw error;
    // Never reached a connected client (not connected, failed open, backoff): couldn't check.
    if (!reached) throw new FollowUpUnreachableError(error instanceof Error ? error.message : String(error));
    throw error;
  } finally { if (timer) clearTimeout(timer); }
}

/**
 * Any plugin's RPC on the held connection, for the kit's `callPlugin`. Never reaching a connected client is
 * `follow_up_unreachable`-style "couldn't ask" (`PluginUnreachableError` shape), never the plugin's answer.
 */
export async function invokePlugin(plugin: string, method: string, input: unknown): Promise<unknown> {
  let reached = false;
  try {
    return await shared.run(async (client) => { reached = true; return client.invokePluginRpc(plugin, method, input); });
  } catch (error) {
    if (!reached) throw Object.assign(new Error(error instanceof Error ? error.message : String(error)), { code: "plugin_unreachable" });
    throw error;
  }
}

/** The low-level client preserves receipts that the high-level SDK currently discards. */
export type AgentMessageSender = (agentId: string, text: string, options: { activeTurnBehavior: "steer" | "queue"; messageId?: string }) => Promise<unknown>;

/** Runs work in a scoped SDK view, preserving access to the held connection's receipt. */
export async function withPaseo<T>(work: (paseo: PaseoApi, sendMessage?: AgentMessageSender) => Promise<T>): Promise<T> {
  const { createPaseoApi } = loadClientModule();
  return shared.run(async (client) => {
    const paseo = createPaseoApi(client);
    try {
      return await work(paseo, typeof client.sendMessage === "function" ? client.sendMessage.bind(client) : undefined);
    } finally {
      // Releases this request's handles and listeners, never the socket.
      await paseo.dispose().catch(() => undefined);
    }
  });
}

export interface DaemonStatus {
  reachable: boolean;
  version: string | null;
  serverId: string | null;
}

let statusCache: { at: number; status: DaemonStatus } | null = null;

/**
 * This machine's `serverId`, straight off disk.
 *
 * `$PASEO_HOME/server-id` is the daemon's own copy of the value agent deep links
 * are keyed on, and reading it needs no daemon and no credential. That matters:
 * `/api/status` is behind auth on a daemon that has a password, so a deep link
 * used to be unbuildable there even though the id was sitting in a file the
 * plugin can already read.
 *
 * Returns null rather than throwing; the caller falls back to `/api/status`.
 */
async function readServerIdFile(): Promise<string | null> {
  const home = process.env.PASEO_HOME ?? join(homedir(), ".paseo");
  try {
    const raw = (await readFile(join(home, "server-id"), "utf8")).trim();
    return raw === "" ? null : raw;
  } catch {
    return null;
  }
}

/**
 * Daemon identity over its plain HTTP status endpoint.
 *
 * `/api/status` is far cheaper than a WebSocket handshake, and `serverId` from
 * it is what agent deep links are keyed on. Cached briefly because `/v1/ping`
 * is polled by the extension's options page.
 *
 * Two things this deliberately gets right, both measured against a daemon with
 * `daemon.auth.password` set (which is what any non-loopback `listen` turns on):
 *
 *  - **`401` is not `unreachable`.** That endpoint requires auth on such a
 *    daemon, and reporting the daemon as down because we were refused is simply
 *    a false statement — the options page said "Paseo daemon unreachable" about
 *    a daemon that was running perfectly. `/api/health` is unauthenticated, so
 *    it is what liveness is actually decided by.
 *  - **`serverId` does not depend on being authorized**, because it is on disk.
 */
export async function readDaemonStatus(): Promise<DaemonStatus> {
  if (statusCache !== null && Date.now() - statusCache.at < STATUS_TTL_MS) {
    return statusCache.status;
  }
  const endpoint = await resolveDaemonEndpoint();
  let status: DaemonStatus = { reachable: false, version: null, serverId: null };
  try {
    const response = await daemonHttpGet(endpoint, "/api/status", STATUS_TIMEOUT_MS);
    if (response.status >= 200 && response.status < 300) {
      const body = JSON.parse(response.body) as { version?: unknown; serverId?: unknown };
      status = {
        reachable: true,
        version: typeof body.version === "string" ? body.version : null,
        serverId: typeof body.serverId === "string" ? body.serverId : null,
      };
    } else if (response.status === 401 || response.status === 403) {
      // It answered. It just would not tell us. Liveness comes from the
      // unauthenticated endpoint, and the id from disk.
      const health = await daemonHttpGet(endpoint, "/api/health", STATUS_TIMEOUT_MS).catch(() => null);
      status = {
        reachable: health !== null && health.status >= 200 && health.status < 300,
        version: null,
        serverId: await readServerIdFile(),
      };
    }
  } catch {
    // Unreachable is a reported state, not an error: /v1/ping still returns 200.
  }
  if (status.serverId === null) status.serverId = await readServerIdFile();
  statusCache = { at: Date.now(), status };
  return status;
}

/**
 * The daemon's `serverId`, which an agent deep link cannot be built without.
 * Bypasses the cache when it is missing so a send does not fail just because a
 * stale "unreachable" answer is still warm.
 */
export async function requireServerId(): Promise<string> {
  let status = await readDaemonStatus();
  if (status.serverId === null) {
    statusCache = null;
    status = await readDaemonStatus();
  }
  if (status.serverId === null) {
    throw new BridgeError(
      "daemon_unreachable",
      "The Paseo daemon did not report a server id, so an agent link cannot be built.",
    );
  }
  return status.serverId;
}

export function clearDaemonCaches(): void {
  statusCache = null;
  cachedEndpoint = null;
}
