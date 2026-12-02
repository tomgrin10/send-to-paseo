import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";

/**
 * Where the plugin's daemon connection goes, for every way Paseo can listen
 * (daemon-connection-reaches-every-listener, AGENTS.md).
 *
 * `daemon.listen` takes the same forms Paseo's own `parseListenString` does: a
 * socket path (`/…`, `~/…`, `unix://…`), a Windows pipe (`\\.\pipe\…`,
 * `pipe://…`), a bare port, `host:port`, `[v6]:port`, and a comma list whose
 * first entry is the main listener. Both halves of the connection, the
 * WebSocket (`webSocketFactory`) and the HTTP status read (`daemonHttpGet`),
 * are built from this one value, so a form either works for both or neither.
 *
 * Before this the plugin built `ws://${listen}/ws`, which a socket path turned
 * into `ws:///…/paseo.sock/ws` (host "…", not a socket) and a listener list
 * into a URL with a comma in its host, and it opened that with Node's built-in
 * WebSocket, which cannot reach a socket at all (`ws+unix://` is refused with
 * "expected a ws: or wss: url"). Paseo itself worked; the plugin never
 * connected, and the failure was not logged.
 */
export interface DaemonEndpoint {
  /** What the WebSocket opens: `ws://host:port/ws`, or `ws+unix://<path>:/ws` for a socket. */
  url: string;
  /** The socket or pipe path, or null for TCP. */
  socketPath: string | null;
  /** Origin of the plain HTTP endpoints for TCP (`http://host:port`); unused for a socket. */
  httpOrigin: string;
  /** Safe to log: no credentials, no query. */
  address: string;
}

export const DEFAULT_LISTEN = "127.0.0.1:6767";

const bracket = (host: string) => (host.includes(":") && !host.startsWith("[") ? `[${host}]` : host);

/** The socket or pipe a listen value names, or null for TCP. Same rules as Paseo's `parseSocketTarget`. */
function socketTarget(listen: string, home: string): { path: string; pipe: boolean } | null {
  if (listen.startsWith("\\\\.\\pipe\\")) return { path: listen, pipe: true };
  if (listen.startsWith("pipe://")) return { path: listen.slice("pipe://".length), pipe: true };
  const path = listen.startsWith("unix://") ? listen.slice("unix://".length) : listen.startsWith("/") || listen.startsWith("~") ? listen : null;
  return path === null ? null : { path: path.replace(/^~(?=[/\\]|$)/, home), pipe: false };
}

function socketEndpoint(path: string, pipe: boolean): DaemonEndpoint {
  // Paseo's CLI addresses a pipe as ws://localhost/ws plus the path; a UNIX socket needs ws+unix.
  return { url: pipe ? "ws://localhost/ws" : `ws+unix://${path}:/ws`, socketPath: path, httpOrigin: "http://localhost", address: path };
}

/** The endpoint for a `daemon.listen` value (undefined or blank is Paseo's default). */
export function endpointFromListen(listen: string | undefined, home: string): DaemonEndpoint {
  const raw = listen?.trim() || DEFAULT_LISTEN;
  const socket = socketTarget(raw, home);
  if (socket) return socketEndpoint(socket.path, socket.pipe);
  // Several listeners: the first is the main one (Paseo's getMainListenAddress); the rest are extra TCP addresses.
  const main = raw.split(",", 1)[0]!.trim();
  let hostPort: string;
  if (/^\d+$/.test(main)) hostPort = `127.0.0.1:${main}`;
  else {
    const colon = main.lastIndexOf(":");
    if (colon < 0) throw new Error(`Paseo's daemon.listen is not an address the plugin understands: ${main}`);
    const host = main.slice(0, colon).replace(/^\[(.*)\]$/, "$1") || "127.0.0.1";
    hostPort = `${bracket(host)}:${main.slice(colon + 1)}`;
  }
  return { url: `ws://${hostPort}/ws`, socketPath: null, httpOrigin: `http://${hostPort}`, address: hostPort };
}

/** Strips credentials, query and fragment from a URL for a log line or an error. */
export function safeAddress(url: string): string {
  return url.replace(/\/\/[^/@]*@/, "//").replace(/[?#].*$/, "");
}

/**
 * The endpoint for a `PASEO_DAEMON_URL` override: `ws://`/`wss://` as given, or a
 * `ws+unix://<path>:/ws` socket address (what Paseo's CLI uses).
 */
export function endpointFromUrl(url: string): DaemonEndpoint {
  if (url.startsWith("ws+unix://")) {
    const path = url.slice("ws+unix://".length).replace(/:\/ws$/, "");
    return socketEndpoint(path, false);
  }
  let httpOrigin = "http://127.0.0.1:6767";
  try {
    const parsed = new URL(url);
    httpOrigin = `${parsed.protocol === "wss:" ? "https:" : "http:"}//${parsed.host}`;
  } catch {
    // An invalid override fails at connect, with the client's own reason in the log.
  }
  return { url, socketPath: null, httpOrigin, address: safeAddress(url) };
}

/** The endpoint the plugin connects to: `PASEO_DAEMON_URL` when set, else `daemon.listen`. */
export function resolveEndpoint(listen: string | undefined, env: Record<string, string | undefined>, home: string): DaemonEndpoint {
  const override = env.PASEO_DAEMON_URL;
  return override ? endpointFromUrl(override) : endpointFromListen(listen, home);
}

type WsConstructor = new (address: string, protocols: string[] | undefined, options: Record<string, unknown>) => unknown;

/**
 * The WebSocket the daemon client opens: the `ws` package (the one Paseo's own
 * client and CLI use), given the socket path for a socket or pipe. Node's
 * built-in WebSocket, the client's default, cannot reach a socket.
 */
export function webSocketFactory(WebSocket: WsConstructor, endpoint: DaemonEndpoint) {
  return (url: string, options?: { headers?: Record<string, string>; protocols?: string[] }) =>
    new WebSocket(url, options?.protocols, {
      headers: options?.headers,
      ...(endpoint.socketPath ? { socketPath: endpoint.socketPath } : {}),
      maxPayload: 100 * 1024 * 1024,
    });
}

/** A failed connect as one log line: where, and the client's own reason. */
export function describeConnectFailure(endpoint: DaemonEndpoint, error: unknown): string {
  const reason = String(error instanceof Error ? error.message : error ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 300);
  return `can't connect to Paseo at ${endpoint.address}: ${reason || "unknown error"}`;
}

/** GET a plain HTTP endpoint of the daemon (`/api/status`, `/api/health`) over the same endpoint. */
export function daemonHttpGet(endpoint: DaemonEndpoint, path: string, timeoutMs: number): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const origin = new URL(endpoint.httpOrigin);
    const request = origin.protocol === "https:" ? httpsRequest : httpRequest;
    const req = request(
      endpoint.socketPath
        ? { socketPath: endpoint.socketPath, path, method: "GET", headers: { host: "localhost" } }
        : { protocol: origin.protocol, hostname: origin.hostname.replace(/^\[(.*)\]$/, "$1"), port: origin.port || undefined, path, method: "GET" },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
        res.on("error", reject);
      },
    );
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`timed out after ${timeoutMs} ms`)));
    req.on("error", reject);
    req.end();
  });
}
