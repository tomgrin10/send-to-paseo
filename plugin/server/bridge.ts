import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { hostname } from "node:os";
import {
  BridgeError,
  CONTRACT_VERSION,
  DEFAULT_PORT,
  externalBridgeHostAuthorities,
  MAX_BODY_BYTES,
  PLUGIN_NAME,
  PLUGIN_VERSION,
  RATE_LIMIT_MAX,
  RATE_LIMIT_WINDOW_MS,
  ResolveRequestSchema,
  SendRequestSchema,
  type BridgeStatus,
  type ErrorBody,
  type ModeOption,
  type PingResponse,
  type ProviderOption,
  type ResolveRoute,
} from "../shared/contracts";
import { readDaemonStatus, withPaseo } from "./daemon";
import { logDependencySelfCheck } from "./deps";
import {
  handleResolve,
  listEffectiveProviders,
  listModes,
  resolveSelectedProfile,
} from "./resolve";
import { handleSend, isDryRun, recordFailedSend } from "./send";
import { previewToken, settings, tokenMatches } from "./settings";
import { machineById, resolveOnMachine, sendToMachine } from "./peers";
import { browserExchange, exchangeBrowser } from "./browser-bridge";

/**
 * The local HTTP bridge the Chrome extension talks to.
 *
 * This endpoint can start agents that run arbitrary code on this machine, so it
 * is treated as a real privilege boundary rather than a convenience:
 *
 *  - it binds `127.0.0.1` only, never `0.0.0.0`;
 *  - it rejects any request carrying a non-extension `Origin`, on the preflight
 *    as well as the real request, because CORS only stops a page *reading* a
 *    response and would not stop the side effect;
 *  - it rejects any `Host` whose hostname is not loopback (or explicitly
 *    allow-listed), which closes DNS rebinding;
 *  - it requires a bearer token everywhere except `GET /v1/ping`;
 *  - it caps bodies and rate limits per origin.
 *
 * It also owns the reload story. A listening HTTP server keeps the plugin
 * subprocess event loop alive, which wedges Paseo's "Stopping plugin" step, so
 * teardown closes the listener *and* every keep-alive socket and waits for the
 * close to complete. The v0.8 server entry owns that lifecycle directly.
 */

const BIND_HOST = "127.0.0.1";
/** Bounded drain so an oversized upload gets a real 413 instead of a reset. */
const DRAIN_CEILING_BYTES = MAX_BODY_BYTES * 16;
const SHUTDOWN_GRACE_MS = 3_000;

type BridgeState = "starting" | "running" | "failed" | "stopped";

interface Runtime {
  server: Server;
  sockets: Set<Socket>;
  port: number;
}

/** Hears each bridge state change (the sidebar summary feed); a listener never fails a transition. */
let onState: (() => void) | null = null;
export function observeBridgeState(listener: (() => void) | null): void { onState = listener; }
function setState(state: BridgeState): void {
  if (status.state === state) return;
  status.state = state;
  try { onState?.(); } catch { /* never fails a transition */ }
}
export const bridgeState = (): BridgeState => status.state;

let runtime: Runtime | null = null;
let startPromise: Promise<void> | null = null;
let stopping = false;

const status = {
  state: "starting" as BridgeState,
  port: DEFAULT_PORT,
  configuredPort: DEFAULT_PORT,
  error: null as string | null,
  startedAt: null as string | null,
  lastRequestAt: null as string | null,
  requestCount: 0,
};

// ---------------------------------------------------------------------------
// Rate limiting
// ---------------------------------------------------------------------------

/**
 * Sliding window per origin. Pruned lazily on each request rather than on a
 * timer, because a live `setInterval` in this subprocess is exactly what hangs
 * plugin teardown.
 */
const hits = new Map<string, number[]>();

function rateLimited(key: string): boolean {
  const now = Date.now();
  const window = (hits.get(key) ?? []).filter((at) => now - at < RATE_LIMIT_WINDOW_MS);
  if (window.length >= RATE_LIMIT_MAX) {
    hits.set(key, window);
    return true;
  }
  window.push(now);
  hits.set(key, window);
  if (hits.size > 64) {
    for (const [otherKey, timestamps] of hits) {
      if (timestamps.every((at) => now - at >= RATE_LIMIT_WINDOW_MS)) hits.delete(otherKey);
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// Request plumbing
// ---------------------------------------------------------------------------

function writeJson(
  res: ServerResponse,
  code: number,
  body: unknown,
  headers: Record<string, string>,
): void {
  const payload = JSON.stringify(body);
  res.writeHead(code, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    // Sent on every response, allowed or not, so no cache can mix them up.
    Vary: "Origin",
    ...headers,
  });
  res.end(payload);
}

/** CORS echo for an origin that already passed the extension-origin check. */
function corsHeaders(origin: string | undefined): Record<string, string> {
  if (origin === undefined) return {};
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Access-Control-Max-Age": "600",
    // Deliberately no Access-Control-Allow-Credentials.
  };
}

function fail(
  res: ServerResponse,
  error: BridgeError,
  headers: Record<string, string> = {},
): void {
  const body: ErrorBody = error.toBody();
  writeJson(res, error.status, body, headers);
}

/** Hostnames that can only ever mean this machine. */
const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

/** The hostname half of a `Host` header. IPv6 keeps its brackets. */
function hostnameOf(hostHeader: string): string {
  const h = hostHeader.trim().toLowerCase();
  if (h.startsWith("[")) {
    const close = h.indexOf("]");
    return close === -1 ? h : h.slice(0, close + 1);
  }
  const colon = h.indexOf(":");
  return colon === -1 ? h : h.slice(0, colon);
}

/**
 * DNS-rebinding guard on the `Host` header.
 *
 * The rule is **loopback hostname, any port** — deliberately not "the exact
 * `host:port` this listener bound", which is what it used to be. That older
 * form broke the supported way to reach a second Paseo machine: an `ssh -L
 * 7789:127.0.0.1:7788 devbox` tunnel makes the browser send `Host:
 * 127.0.0.1:7789` while the remote bridge is bound on 7788, and the request was
 * refused with `forbidden_host` even though it came from the extension over a
 * loopback socket the user themselves opened.
 *
 * Pinning the port added no security on top of the hostname test. Rebinding
 * works by making an attacker-controlled *name* resolve to 127.0.0.1; the
 * request then carries `Host: evil.com` and `Origin: https://evil.com`, and both
 * are already refused here — the hostname is not loopback, and the origin is not
 * `chrome-extension://`. A port number was never what stood in the way.
 *
 * `externalBridgeUrl` is the declared reverse-proxy origin. Saving it is an
 * explicit allowlist decision in the Paseo surface; the listener still binds
 * 127.0.0.1 only, so the user must separately run that proxy. `allowedHosts`
 * remains as a backwards-compatible file-only escape hatch.
 */
function hostAllowed(
  host: string | undefined,
  externalBridgeUrl: string | null,
  extraAllowed: readonly string[],
): boolean {
  if (host === undefined) return false;
  const h = host.trim().toLowerCase();
  if (LOOPBACK_HOSTNAMES.has(hostnameOf(h))) return true;
  return [...externalBridgeHostAuthorities(externalBridgeUrl), ...extraAllowed].some(
    (allowed) => allowed.trim().toLowerCase() === h,
  );
}

/**
 * Reads at most `MAX_BODY_BYTES`, but keeps draining past that so an oversized
 * request still receives its 413 rather than a connection reset.
 */
function readBody(req: IncomingMessage): Promise<{ body: Buffer; tooLarge: boolean }> {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers["content-length"] ?? "");
    let tooLarge = Number.isFinite(declared) && declared > MAX_BODY_BYTES;
    const chunks: Buffer[] = [];
    let total = 0;
    let drained = 0;

    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      drained += chunk.length;
      if (total > MAX_BODY_BYTES) {
        tooLarge = true;
        chunks.length = 0;
        if (drained > DRAIN_CEILING_BYTES) req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve({ body: Buffer.concat(chunks), tooLarge }));
    req.on("error", reject);
    req.on("aborted", () => resolve({ body: Buffer.alloc(0), tooLarge }));
  });
}

function parseJsonBody(body: Buffer): unknown {
  if (body.length === 0) {
    throw new BridgeError("bad_request", "A JSON body is required.");
  }
  try {
    return JSON.parse(body.toString("utf8"));
  } catch {
    throw new BridgeError("bad_request", "The request body is not valid JSON.");
  }
}

/** Turns a Zod failure into one readable sentence for the popover. */
function badRequest(issues: { path: PropertyKey[]; message: string }[]): BridgeError {
  const first = issues[0];
  const where = first === undefined ? "" : first.path.map(String).join(".");
  const detail =
    first === undefined
      ? "The request body did not match the expected shape."
      : where === ""
        ? first.message
        : `${where}: ${first.message}`;
  return new BridgeError("bad_request", detail);
}

/** True when the caller sent any `Authorization` header at all. */
function hasAuthHeader(req: IncomingMessage): boolean {
  const header = req.headers.authorization;
  return typeof header === "string" && header.trim() !== "";
}

async function requireToken(req: IncomingMessage): Promise<void> {
  const header = req.headers.authorization;
  const presented =
    typeof header === "string" && header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (presented === "") {
    throw new BridgeError(
      "unauthorized",
      "This request needs the Send to Paseo pairing token.",
      "Copy the token from Paseo -> Send to Paseo into the extension options page.",
    );
  }
  const current = await settings.read();
  if (!tokenMatches(current.token, presented)) {
    throw new BridgeError(
      "unauthorized",
      "That pairing token is not valid for this Paseo bridge.",
      "Copy the current token from Paseo -> Send to Paseo.",
    );
  }
  if (!current.paired) await settings.markPaired().catch(() => undefined);
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

/**
 * This machine's own name, for a bridge to introduce itself with.
 *
 * The point is the extension's host list: with two Paseo machines reached
 * through loopback tunnels, every bridge URL is some `127.0.0.1:<port>`, and
 * "127.0.0.1:7789" is a useless name for "devbox". Sending the hostname lets
 * the extension label a host the way the user thinks of it without them typing
 * anything. Unauthenticated too, so it is available while pairing.
 *
 * Not a secret: it is already all over the deep links and the daemon's own
 * status endpoint, and the request had to clear the extension-origin check to
 * get here. Falls back to "" rather than throwing on a host with no name.
 */
function machineName(): string {
  try {
    return hostname() || "";
  } catch {
    return "";
  }
}

/**
 * Health, and the one place the extension can validate a pasted token.
 *
 * Auth is optional but not ignored, per CONTRACT.md "Token validation on ping":
 * no header is the unauthenticated liveness check (so the options page can tell
 * "bridge down" from "bad token"), a valid token also returns the provider list,
 * and an invalid token is a 401 rather than a cheerful 200.
 */
async function ping(authenticated: boolean): Promise<PingResponse> {
  const daemon = await readDaemonStatus();
  let providers: ProviderOption[] = [];
  let modes: ModeOption[] = [];
  if (authenticated) {
    try {
      ({ providers, modes } = await withPaseo(async (paseo) => {
        // The same effective default the popover preselects, so ping and
        // resolve never disagree about which model is "the" default.
        const profile = await resolveSelectedProfile(paseo);
        const [providerResult, catalog] = await Promise.all([
          listEffectiveProviders(paseo, profile),
          listModes(paseo),
        ]);
        return { providers: providerResult.providers, modes: catalog.modes };
      }));
    } catch (error) {
      // Ping reports status; it does not fail. An unreachable daemon already
      // shows up in `daemon.reachable`.
      // A connection that did not open is logged once, with its cause, by the
      // shared daemon connection; logging it again here on every ping is noise.
      if (!(error instanceof BridgeError && error.code === "daemon_unreachable")) {
        console.error("[send-to-paseo] could not list providers for ping", String(error));
      }
    }
  }
  return {
    ok: true,
    name: PLUGIN_NAME,
    version: PLUGIN_VERSION,
    contract: CONTRACT_VERSION,
    capabilities: { followUpRouting: true },
    daemon,
    machine: { name: machineName() },
    paired: authenticated,
    providers,
    modes,
  };
}

async function route(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  localOnly: boolean,
): Promise<void> {
  const cors = corsHeaders(req.headers.origin);

  if (path === "/v1/ping") {
    if (req.method !== "GET") throw methodNotAllowed();
    // An Authorization header, once sent, is validated: a garbage token must not
    // come back as a 200 that the options page would read as "paired".
    const authenticated = hasAuthHeader(req);
    if (authenticated) await requireToken(req);
    writeJson(res, 200, await ping(authenticated), cors);
    return;
  }

  if (path === "/v1/resolve" || path === "/v1/send" || path === "/follow-up/v1/exchange") {
    if (req.method !== "POST") throw methodNotAllowed();
    const { body, tooLarge } = await readBody(req);
    if (tooLarge) {
      throw new BridgeError(
        "payload_too_large",
        `The request body is larger than the ${MAX_BODY_BYTES / 1024} KiB limit.`,
      );
    }
    await requireToken(req);
    const json = parseJsonBody(body);
    if (path === "/follow-up/v1/exchange") {
      const parsed = browserExchange.safeParse(json);
      if (!parsed.success) throw badRequest(parsed.error.issues);
      writeJson(res, 200, await exchangeBrowser(parsed.data, localOnly), cors);
      return;
    }

    if (path === "/v1/resolve") {
      const parsed = ResolveRequestSchema.safeParse(json);
      if (!parsed.success) throw badRequest(parsed.error.issues);
      if (localOnly) {
        writeJson(res, 200, await handleResolve(parsed.data), cors);
        return;
      }

      const configured = (await settings.read()).additionalMachines.filter(
        (machine) => machine.enabled,
      );
      if (configured.length === 0) {
        writeJson(res, 200, await handleResolve(parsed.data), cors);
        return;
      }

      let localError: unknown = null;
      const localAttempt = handleResolve(parsed.data).catch((error: unknown) => {
        localError = error;
        return null;
      });
      // Local and Additional machines run together. A dev VM should add no
      // more latency than whichever machine is slowest.
      const [local, peerRoutes] = await Promise.all([
        localAttempt,
        Promise.all(configured.map((machine) => resolveOnMachine(machine, parsed.data))),
      ]);
      const localRoute: ResolveRoute = {
        routeId: "local",
        routeLabel: machineName() || "Primary Paseo machine",
        bridgeAuthority: `127.0.0.1:${runtime?.port ?? status.port}`,
        resolved: local,
        error:
          local === null
            ? errorPayload(localError, "The primary Paseo machine could not resolve this pull request.")
            : null,
      };
      const routes = [localRoute, ...peerRoutes];
      const base = local ?? peerRoutes.find((item) => item.resolved !== null)?.resolved ?? null;
      if (base === null) {
        if (localError instanceof BridgeError) throw localError;
        throw new BridgeError(
          "daemon_unreachable",
          "No connected Paseo machine could resolve this pull request.",
        );
      }
      writeJson(res, 200, { ...base, routes }, cors);
      return;
    }

    const parsed = SendRequestSchema.safeParse(json);
    if (!parsed.success) throw badRequest(parsed.error.issues);
    try {
      const routeId = parsed.data.target.routeId;
      if (!localOnly && routeId !== undefined && routeId !== "local") {
        const machine = await machineById(routeId);
        if (machine === null || !machine.enabled) {
          throw new BridgeError(
            "bad_request",
            "The additional Paseo machine for this target is no longer connected. Reopen the composer.",
          );
        }
        try {
          writeJson(res, 200, await sendToMachine(machine, parsed.data), cors);
        } catch (error) {
          if (error instanceof BridgeError) throw error;
          throw new BridgeError(
            "daemon_unreachable",
            error instanceof Error ? error.message : String(error),
            "Check Tailscale and the Send to Paseo plugin on the Additional machine. If this followed Send, check Paseo there before retrying because the request may still have completed.",
          );
        }
        return;
      }
      writeJson(res, 200, await handleSend(parsed.data), cors);
    } catch (error) {
      // Validation noise does not belong in the surface's send history; a real
      // failure to create a workspace or an agent does.
      const isValidation = error instanceof BridgeError && error.code === "bad_request";
      if (error instanceof Error && !isValidation) await recordFailedSend(parsed.data, error);
      throw error;
    }
    return;
  }

  // The path is not echoed back: it is caller-controlled, and a response body
  // is no place to reflect it.
  throw new BridgeError(
    "bad_request",
    "No such endpoint on this bridge.",
    "Valid paths are /v1/ping, /v1/resolve and /v1/send.",
  );
}

function errorPayload(error: unknown, fallback: string): ErrorBody["error"] {
  if (error instanceof BridgeError) return error.toBody().error;
  return { code: "internal", message: fallback };
}

function methodNotAllowed(): BridgeError {
  return new BridgeError("bad_request", "That method is not allowed on this endpoint.");
}

async function onRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const port = runtime?.port ?? status.port;
  const origin = req.headers.origin;
  const cors = corsHeaders(origin);
  // Read once: both the Origin pin and the Host allowlist come from settings,
  // and the store is memory-cached so this does not touch the filesystem.
  const current = await settings.read().catch(() => null);

  // 1. Origin. A page origin is refused outright, on the preflight too, so the
  //    real request is never even sent by the browser.
  if (origin !== undefined) {
    const pinned = current?.allowedExtensionIds ?? [];
    const isExtension = origin.startsWith("chrome-extension://");
    const isPinned =
      pinned.length === 0 || pinned.some((id) => origin === `chrome-extension://${id}`);
    if (!isExtension || !isPinned) {
      console.error(`[send-to-paseo] refused a request from a non-extension origin`);
      fail(
        res,
        new BridgeError(
          "forbidden_origin",
          "This bridge only accepts requests from the Send to Paseo browser extension.",
        ),
      );
      return;
    }
  }

  // 2. Host. Closes DNS rebinding from a page that resolves a name to 127.0.0.1.
  if (
    !hostAllowed(
      req.headers.host,
      current?.externalBridgeUrl ?? null,
      current?.allowedHosts ?? [],
    )
  ) {
    fail(
      res,
      new BridgeError(
        "forbidden_host",
        "This Host header is not allowed by the bridge configuration.",
        "Set the Private bridge address under Share this Paseo machine, then reconnect it on the Primary Paseo machine.",
      ),
      cors,
    );
    return;
  }

  // 3. Rate limit, before any work is done. Keyed on Origin when there is one
  //    and on the remote address otherwise, so a curl flood from the CLI cannot
  //    consume the extension's budget.
  if (rateLimited(origin ?? `ip:${req.socket.remoteAddress ?? "unknown"}`)) {
    fail(res, new BridgeError("rate_limited", "Too many requests; slow down."), {
      ...cors,
      "Retry-After": String(Math.ceil(RATE_LIMIT_WINDOW_MS / 1000)),
    });
    return;
  }

  status.requestCount += 1;
  status.lastRequestAt = new Date().toISOString();

  // 4. Preflight. Browsers never attach Authorization to it.
  if (req.method === "OPTIONS") {
    res.writeHead(204, { Vary: "Origin", "Cache-Control": "no-store", ...cors });
    res.end();
    return;
  }

  const requestUrl = new URL(req.url ?? "/", `http://${BIND_HOST}:${port}`);
  const path = requestUrl.pathname;
  try {
    await route(req, res, path, requestUrl.searchParams.get("local") === "1");
  } catch (error) {
    if (error instanceof BridgeError) {
      fail(res, error, cors);
      return;
    }
    // Anything unexpected is generic on the wire; the detail goes to the log.
    console.error("[send-to-paseo] request failed", String(error));
    fail(res, new BridgeError("internal", "The Send to Paseo bridge hit an unexpected error."), cors);
  }
}

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

function describeListenError(error: NodeJS.ErrnoException, port: number): string {
  if (error.code === "EADDRINUSE") {
    return `Port ${port} is already in use, so the Send to Paseo bridge did not start. Pick another port under Connection details on the Send to Paseo screen.`;
  }
  if (error.code === "EACCES") {
    return `Port ${port} needs elevated privileges, so the Send to Paseo bridge did not start. Pick a port above 1024.`;
  }
  return `The Send to Paseo bridge could not listen on 127.0.0.1:${port}: ${error.message}`;
}

/** The next try after the settings couldn't be read (unread-is-not-empty). */
const START_AGAIN_MS = 15_000;
let startAgain: NodeJS.Timeout | undefined;

async function startBridge(): Promise<void> {
  clearTimeout(startAgain);
  if (stopping) return;
  let port: number;
  try {
    port = (await settings.read()).port;
  } catch (error) {
    // Never on the default port instead: the browser knows the saved one, and the pinned extensions are unknown.
    setState("failed");
    status.error = error instanceof Error ? error.message : String(error);
    console.error(`[send-to-paseo] ${status.error}`);
    if (!stopping) {
      startAgain = setTimeout(() => { startPromise = startBridge(); }, START_AGAIN_MS);
      startAgain.unref?.();
    }
    return;
  }
  if (stopping) return;
  status.configuredPort = port;
  status.port = port;
  setState("starting");
  status.error = null;

  const sockets = new Set<Socket>();
  const server = createServer((req, res) => {
    void onRequest(req, res).catch((error: unknown) => {
      console.error("[send-to-paseo] request handler crashed", String(error));
      if (!res.headersSent) {
        fail(res, new BridgeError("internal", "The Send to Paseo bridge hit an unexpected error."));
      }
    });
  });
  // Keep-alive sockets are what hold a plugin subprocess open; keep them short
  // lived and track every one so teardown can destroy them.
  server.keepAliveTimeout = 5_000;
  server.headersTimeout = 10_000;
  server.requestTimeout = 60_000;
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });

  try {
    await new Promise<void>((resolveListen, rejectListen) => {
      const onError = (error: Error) => {
        server.removeListener("listening", onListening);
        rejectListen(error);
      };
      const onListening = () => {
        server.removeListener("error", onError);
        resolveListen();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(port, BIND_HOST);
    });
  } catch (error) {
    setState("failed");
    status.error = describeListenError(error as NodeJS.ErrnoException, port);
    console.error(`[send-to-paseo] ${status.error}`);
    server.close();
    return;
  }

  // A late error must not take the subprocess down with it.
  server.on("error", (error) => {
    console.error("[send-to-paseo] bridge server error", String(error));
  });

  runtime = { server, sockets, port };
  setState("running");
  status.startedAt = new Date().toISOString();
  console.log(
    `[send-to-paseo] bridge listening on http://${BIND_HOST}:${port}${isDryRun() ? " (dry run)" : ""}`,
  );

  // One line per external command, once, to `paseo plugin logs send-to-paseo`.
  // Deliberately not awaited: the bridge is already serving, and a slow
  // `gh auth status` must not delay that. Runs once per plugin start.
  void logDependencySelfCheck();

  if (stopping) await stopBridge();
}

async function stopBridge(): Promise<void> {
  clearTimeout(startAgain);
  const active = runtime;
  runtime = null;
  if (active === null) {
    setState("stopped");
    return;
  }
  const closed = new Promise<void>((done) => {
    active.server.close(() => done());
  });
  // `close()` alone waits forever on idle keep-alive sockets, which is exactly
  // the failure that wedges "Stopping plugin".
  active.server.closeAllConnections();
  for (const socket of active.sockets) socket.destroy();
  active.sockets.clear();

  const timeout = new Promise<void>((done) => {
    const timer = setTimeout(done, SHUTDOWN_GRACE_MS);
    timer.unref?.();
  });
  await Promise.race([closed, timeout]);
  setState("stopped");
  console.log("[send-to-paseo] bridge stopped");
}

/** Rebinds the listener, used when the port changes from the Paseo surface. */
export async function restartBridge(): Promise<BridgeStatus> {
  await startPromise?.catch(() => undefined);
  await stopBridge();
  stopping = false;
  startPromise = startBridge();
  await startPromise;
  return getBridgeStatus();
}

export async function getBridgeStatus(): Promise<BridgeStatus> {
  const [current, daemon] = await Promise.all([settings.read(), readDaemonStatus()]);
  return {
    state: status.state,
    port: status.port,
    configuredPort: current.port,
    error: status.error,
    startedAt: status.startedAt,
    lastRequestAt: status.lastRequestAt,
    requestCount: status.requestCount,
    paired: current.paired,
    dryRun: isDryRun(),
    tokenPreview: previewToken(current.token),
    defaultProvider: current.defaultProvider,
    defaultProfileId: current.defaultProfileId,
    defaultModeId: current.defaultModeId,
    agentDispatch: current.agentDispatch,
    externalBridgeUrl: current.externalBridgeUrl,
    daemon,
  };
}

/** Start the bridge for the v0.8 server entry and return its cleanup. */
export function runBridge(): () => Promise<void> {
  stopping = false;
  startPromise = startBridge().catch((error: unknown) => {
    setState("failed");
    status.error = error instanceof Error ? error.message : String(error);
    console.error("[send-to-paseo] bridge failed to start", status.error);
  });

  return async () => {
    stopping = true;
    await startPromise?.catch(() => undefined);
    await stopBridge();
  };
}
