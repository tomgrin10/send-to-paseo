// Vendored from paseo-plugin-kit v0.5.1-beta.4.2 (daemon-endpoint/index.d.mts). Do not edit; change the kit and run `paseo-kit vendor daemon-endpoint <dir>`.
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
export type WebSocketConstructor = new (address: string, protocols: string[] | undefined, options: Record<string, unknown>) => any;
export type WebSocketFactory = (url: string, options?: { headers?: Record<string, string>; protocols?: string[] }) => any;
export declare const DEFAULT_LISTEN: string;
export declare const CLIENT_SPECIFIER: string;
export declare function endpointFromListen(listen: string | undefined, home?: string): DaemonEndpoint;
export declare function endpointFromUrl(url: string, home?: string): DaemonEndpoint;
export declare function resolveEndpoint(listen: string | undefined, env: Record<string, string | undefined> | undefined, home?: string): DaemonEndpoint;
export declare function safeAddress(url: string): string;
export declare function findWebSocket(bases?: Array<() => string>): WebSocketConstructor | null;
export declare function webSocketFactory(WebSocket: WebSocketConstructor, endpoint: DaemonEndpoint): WebSocketFactory;
export declare function describeConnectFailure(endpoint: DaemonEndpoint, error: unknown): string;
export declare function failureLog(log?: (line: string) => void): { failed(line: string): void; opened(): void };
export declare function daemonHttpGet(endpoint: DaemonEndpoint, path: string, timeoutMs: number): Promise<{ status: number; body: string }>;
