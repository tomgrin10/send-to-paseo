// Vendored from paseo-plugin-kit v0.5.1-beta.4.1 (daemon-endpoint/index.mjs). Do not edit; change the kit and run `paseo-kit vendor daemon-endpoint <dir>`.
// Where a plugin's own daemon connection goes, for every way Paseo can listen, and how it reports a failure.
//
// `daemon.listen` takes the forms Paseo's own `parseListenString` does: a socket path (`/...`, `~/...`, `unix://...`), a
// Windows pipe (`\\.\pipe\...`, `pipe://...`), a bare port, `host:port`, `[v6]:port`, and a comma list whose first entry is
// the main listener. A plugin builds its DaemonClient (`url` plus `webSocketFactory`) and its plain HTTP reads
// (`daemonHttpGet`) from the one endpoint, so a form works for both or neither.
//
// Plain JavaScript (types in index.d.mts) so it runs anywhere a plugin's code does: Paseo's plugin compiler, a
// standalone bridge script, `node` with no flags.
import { createRequire } from "node:module";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";

export const DEFAULT_LISTEN = "127.0.0.1:6767";
export const CLIENT_SPECIFIER = ["@getpaseo", "client", "internal", "daemon-client"].join("/");

const bracket = host => (host.includes(":") && !host.startsWith("[") ? `[${host}]` : host);

/** The socket or pipe a listen value names, or null for TCP. Same rules as Paseo's `parseSocketTarget`. */
function socketTarget(listen, home) {
  if (listen.startsWith("\\\\.\\pipe\\")) return { path: listen, pipe: true };
  if (listen.startsWith("pipe://")) return { path: listen.slice("pipe://".length), pipe: true };
  const path = listen.startsWith("unix://") ? listen.slice("unix://".length) : listen.startsWith("/") || listen.startsWith("~") ? listen : null;
  return path === null ? null : { path: home ? path.replace(/^~(?=[/\\]|$)/, home) : path, pipe: false };
}

function socketEndpoint(path, pipe) {
  // Paseo's CLI addresses a pipe as ws://localhost/ws plus the path; a UNIX socket needs ws+unix.
  return { url: pipe ? "ws://localhost/ws" : `ws+unix://${path}:/ws`, socketPath: path, httpOrigin: "http://localhost", address: path };
}

/** The endpoint for a `daemon.listen` value (undefined or blank is Paseo's default). `home` expands a leading `~`. */
export function endpointFromListen(listen, home) {
  const raw = (typeof listen === "string" ? listen.trim() : "") || DEFAULT_LISTEN;
  const socket = socketTarget(raw, home);
  if (socket) return socketEndpoint(socket.path, socket.pipe);
  const main = raw.split(",", 1)[0].trim();
  let hostPort;
  if (/^\d+$/.test(main)) hostPort = `127.0.0.1:${main}`;
  else {
    const colon = main.lastIndexOf(":");
    if (colon < 0) throw new Error(`daemon.listen is not an address this plugin understands: ${main}`);
    const host = main.slice(0, colon).replace(/^\[(.*)\]$/, "$1") || "127.0.0.1";
    hostPort = `${bracket(host)}:${main.slice(colon + 1)}`;
  }
  return { url: `ws://${hostPort}/ws`, socketPath: null, httpOrigin: `http://${hostPort}`, address: hostPort };
}

/** A URL without credentials, query or fragment, for a log line or an error. */
export function safeAddress(url) {
  return String(url).replace(/\/\/[^/@]*@/, "//").replace(/[?#].*$/, "");
}

/** The endpoint for a `PASEO_DAEMON_URL`-style URL: `ws://`/`wss://` as given, or `ws+unix://<path>:/ws`. */
export function endpointFromUrl(url, home) {
  if (url.startsWith("ws+unix://")) {
    const path = url.slice("ws+unix://".length).replace(/:\/ws$/, "");
    return socketEndpoint(home ? path.replace(/^~(?=[/\\]|$)/, home) : path, false);
  }
  let httpOrigin = "http://127.0.0.1:6767";
  try {
    const parsed = new URL(url);
    httpOrigin = `${parsed.protocol === "wss:" ? "https:" : "http:"}//${parsed.host}`;
  } catch {
    // An invalid URL fails at connect, with the client's own reason.
  }
  return { url, socketPath: null, httpOrigin, address: safeAddress(url) };
}

/** `env.PASEO_DAEMON_URL` when set, else `daemon.listen`. */
export function resolveEndpoint(listen, env, home) {
  const override = env?.PASEO_DAEMON_URL;
  return override ? endpointFromUrl(override, home) : endpointFromListen(listen, home);
}

/**
 * The `ws` package Paseo's client ships with, or null. Node's built-in WebSocket (DaemonClient's default) cannot open a
 * UNIX socket or a pipe. `bases` are tried in order, each a function returning a path to resolve `ws` from; the
 * default is Paseo's client as Paseo's plugin runner (`process.argv[1]`) resolves it. Inside a plugin process the
 * plugin's own `require.resolve` does not find the host's client, so don't rely on it alone.
 */
export function findWebSocket(bases = [() => createRequire(process.argv[1]).resolve(CLIENT_SPECIFIER)]) {
  for (const base of bases) {
    try {
      const ws = createRequire(base())("ws");
      return ws.WebSocket ?? ws;
    } catch {
      // Next base.
    }
  }
  return null;
}

/** DaemonClient's `webSocketFactory`: the `ws` package, given the socket path for a socket or pipe. */
export function webSocketFactory(WebSocket, endpoint) {
  return (url, options) =>
    new WebSocket(url, options?.protocols, {
      headers: options?.headers,
      ...(endpoint.socketPath ? { socketPath: endpoint.socketPath } : {}),
      maxPayload: 100 * 1024 * 1024,
    });
}

/** A failed connect as one line: where (no credentials) and the client's own reason. */
export function describeConnectFailure(endpoint, error) {
  // An Error, a bare string, or an event-like object with a message; anything else (an ErrorEvent with no message) is unknown.
  const raw = typeof error === "string" ? error : typeof error?.message === "string" ? error.message : "";
  const reason = raw.replace(/\s+/g, " ").trim().slice(0, 300);
  return `can't connect to Paseo at ${endpoint.address}: ${reason || "unknown error"}`;
}

/**
 * Logs a connection failure once per cause: `failed(line)` logs a line that differs from the last one logged,
 * `opened()` forgets it, so the next outage is logged again. A reconnect loop stays quiet while the cause holds.
 */
export function failureLog(log = line => console.error(line)) {
  let last = null;
  return {
    failed(line) { if (line !== last) { last = line; log(line); } },
    opened() { last = null; },
  };
}

/** GET one of the daemon's plain HTTP endpoints (`/api/status`, `/api/health`) over the endpoint. */
export function daemonHttpGet(endpoint, path, timeoutMs) {
  return new Promise((resolve, reject) => {
    const origin = new URL(endpoint.httpOrigin);
    const request = origin.protocol === "https:" ? httpsRequest : httpRequest;
    const req = request(
      endpoint.socketPath
        ? { socketPath: endpoint.socketPath, path, method: "GET", headers: { host: "localhost" } }
        : { protocol: origin.protocol, hostname: origin.hostname.replace(/^\[(.*)\]$/, "$1"), port: origin.port || undefined, path, method: "GET" },
      res => {
        const chunks = [];
        res.on("data", chunk => chunks.push(chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
        res.on("error", reject);
      },
    );
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`timed out after ${timeoutMs} ms`)));
    req.on("error", reject);
    req.end();
  });
}
