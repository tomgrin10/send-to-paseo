// daemon-connection-reaches-every-listener (AGENTS.md): every way Paseo can listen reaches the same
// connection path, for the WebSocket and the HTTP status read alike, and a failed open logs its real
// cause once. Before this the plugin built ws://${listen}/ws and opened it with Node's built-in
// WebSocket, so a daemon on a UNIX socket (or a listener list) was never reached, silently.
import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
const realRequire = createRequire(import.meta.url);
const { WebSocket, WebSocketServer } = realRequire("ws");

async function load(path, stubs = {}, fakeModules = {}) {
  const b = await build({ entryPoints: [path], bundle: true, write: false, platform: "node", format: "cjs", packages: "external", plugins: [{ name: "fixture", setup(b) { b.onResolve({ filter: /^\./ }, args => Object.hasOwn(stubs, args.path) ? { path: "fixture:" + args.path, external: true } : undefined); } }] });
  const module = { exports: {} };
  const req = id => id.startsWith("fixture:") ? stubs[id.slice(8)] : Object.hasOwn(fakeModules, id) ? fakeModules[id] : realRequire(id);
  // The real client's location, so `ws` resolves beside it the way it does inside Paseo.
  req.resolve = id => realRequire.resolve(id);
  new Function("require", "module", "exports", b.outputFiles[0].text)(req, module, module.exports);
  return module.exports;
}
const ep = await load("server/daemon-endpoint.ts");

const ipv6 = await new Promise(r => { const s = createServer(); s.once("error", () => r(false)); s.listen(0, "::1", () => s.close(() => r(true))); });

/** A stand-in daemon: /api/status and /api/health over HTTP, and a WebSocket on /ws, on one listener. */
async function fakeDaemon(listenArgs) {
  const opened = [];
  const server = createServer((req, res) => {
    if (req.url === "/api/status") { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ version: "0.99.0", serverId: "srv-example" })); return; }
    if (req.url === "/api/health") { res.end("ok"); return; }
    res.statusCode = 404; res.end();
  });
  const wss = new WebSocketServer({ server, path: "/ws" });
  wss.on("connection", (_socket, req) => opened.push(req.url));
  await new Promise((r, j) => { server.once("error", j); server.listen(...listenArgs, r); });
  const address = server.address();
  return { opened, port: typeof address === "object" ? address.port : null, async close() { for (const c of wss.clients) c.terminate(); await new Promise(r => wss.close(() => r())); await new Promise(r => server.close(() => r())); } };
}

const openWith = (factory, url) => new Promise((resolve, reject) => {
  const socket = factory(url, { headers: { "x-check": "1" } });
  socket.once("open", () => { socket.close(); resolve(); });
  socket.once("error", reject);
});

test("endpointFromListen: every form Paseo accepts", () => {
  const home = "/home/user";
  const cases = [
    [undefined, "ws://127.0.0.1:6767/ws", null],
    ["", "ws://127.0.0.1:6767/ws", null],
    ["127.0.0.1:6767", "ws://127.0.0.1:6767/ws", null],
    ["6767", "ws://127.0.0.1:6767/ws", null],
    [":6767", "ws://127.0.0.1:6767/ws", null],
    ["0.0.0.0:7000", "ws://0.0.0.0:7000/ws", null],
    ["[::1]:6767", "ws://[::1]:6767/ws", null],
    ["::1:6767", "ws://[::1]:6767/ws", null],
    ["127.0.0.1:6767, 100.64.0.1:6767", "ws://127.0.0.1:6767/ws", null],
    ["/home/user/.paseo/paseo.sock", "ws+unix:///home/user/.paseo/paseo.sock:/ws", "/home/user/.paseo/paseo.sock"],
    ["~/.paseo/paseo.sock", "ws+unix:///home/user/.paseo/paseo.sock:/ws", "/home/user/.paseo/paseo.sock"],
    ["unix:///run/paseo.sock", "ws+unix:///run/paseo.sock:/ws", "/run/paseo.sock"],
    ["\\\\.\\pipe\\paseo", "ws://localhost/ws", "\\\\.\\pipe\\paseo"],
    ["pipe://\\\\.\\pipe\\paseo", "ws://localhost/ws", "\\\\.\\pipe\\paseo"],
  ];
  for (const [listen, url, socketPath] of cases) {
    const e = ep.endpointFromListen(listen, home);
    assert.equal(e.url, url, `url for ${listen}`);
    assert.equal(e.socketPath, socketPath, `socketPath for ${listen}`);
  }
  assert.equal(ep.endpointFromUrl("ws+unix:///tmp/p.sock:/ws").socketPath, "/tmp/p.sock");
  assert.equal(ep.endpointFromUrl("wss://alice:secret@dev-box.example:443/ws?token=x").address, "wss://dev-box.example:443/ws", "no credentials or query in what gets logged");
  assert.equal(ep.endpointFromUrl("wss://dev-box.example/ws").httpOrigin, "https://dev-box.example");
  assert.equal(ep.resolveEndpoint("/run/paseo.sock", { PASEO_DAEMON_URL: "ws://127.0.0.1:9/ws" }, home).url, "ws://127.0.0.1:9/ws", "the override wins");
});

test("every listener form reaches a real WebSocket and HTTP server through one endpoint", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "stp-ep-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const forms = [
    ["host:port", ["0", "127.0.0.1"], d => `127.0.0.1:${d.port}`],
    ["bare port", ["0", "127.0.0.1"], d => `${d.port}`],
    ["listener list", ["0", "127.0.0.1"], d => `127.0.0.1:${d.port},127.0.0.1:1`],
    ["socket path", [join(root, "a.sock")], () => join(root, "a.sock")],
    ["unix://", [join(root, "b.sock")], () => `unix://${join(root, "b.sock")}`],
    ["~ socket", [join(root, "c.sock")], () => "~/c.sock"],
    ...(ipv6 ? [["IPv6", ["0", "::1"], d => `[::1]:${d.port}`]] : []),
  ];
  for (const [name, listenArgs, listen] of forms) {
    const daemon = await fakeDaemon(listenArgs.map(a => a === "0" ? 0 : a));
    try {
      const endpoint = ep.endpointFromListen(listen(daemon), root);
      await openWith(ep.webSocketFactory(WebSocket, endpoint), endpoint.url);
      assert.deepEqual(daemon.opened, ["/ws"], `${name}: the WebSocket reached the daemon`);
      const status = await ep.daemonHttpGet(endpoint, "/api/status", 2000);
      assert.equal(status.status, 200, `${name}: /api/status answered`);
      assert.equal(JSON.parse(status.body).serverId, "srv-example");
    } finally { await daemon.close(); }
  }
  // The client's default, Node's built-in WebSocket, is what used to be tried: it cannot open a socket.
  const endpoint = ep.endpointFromListen(join(root, "a.sock"), root);
  assert.throws(() => new globalThis.WebSocket(endpoint.url), /ws\+unix|ws: or wss:|scheme|protocol/i);
});

test("the plugin's one DaemonClient and its status read reach a daemon on a UNIX socket (no PASEO_DAEMON_URL)", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "stp-ep-"));
  const daemon = await fakeDaemon([join(root, "paseo.sock")]);
  const saved = { home: process.env.PASEO_HOME, url: process.env.PASEO_DAEMON_URL };
  t.after(async () => { await daemon.close(); await rm(root, { recursive: true, force: true }); process.env.PASEO_HOME = saved.home; if (saved.url === undefined) delete process.env.PASEO_DAEMON_URL; else process.env.PASEO_DAEMON_URL = saved.url; });
  process.env.PASEO_HOME = root;
  delete process.env.PASEO_DAEMON_URL;
  await writeFile(join(root, "config.json"), JSON.stringify({ daemon: { listen: join(root, "paseo.sock") } }));
  const built = [];
  // A client that connects the way DaemonClient does: its webSocketFactory when given, else the global WebSocket.
  class FakeClient {
    constructor(options) { this.options = options; built.push(options); this.state = { status: "idle" }; }
    async connect() {
      const factory = this.options.webSocketFactory ?? ((url) => new globalThis.WebSocket(url));
      await new Promise((resolve, reject) => {
        let socket;
        try { socket = factory(this.options.url, {}); } catch (error) { reject(error); return; }
        const on = (name, fn) => socket.once ? socket.once(name, fn) : socket.addEventListener(name, fn, { once: true });
        on("open", () => { this.socket = socket; resolve(); });
        on("error", (e) => reject(e?.error ?? e));
      });
      this.state = { status: "connected" };
    }
    async close() { this.socket?.close(); this.state = { status: "disposed" }; }
    getConnectionState() { return this.state; }
    async invokePluginRpc() { return null; }
  }
  const m = await load("server/daemon.ts", {
    "./settings": { settings: { read: async () => ({}) } },
    "./daemon-password": { resolveDaemonPassword: async () => undefined },
  }, {
    "@getpaseo/client": { createPaseoApi: () => ({ dispose: async () => {} }) },
    "@getpaseo/client/internal/daemon-client": { DaemonClient: FakeClient },
  });
  try {
    await m.withPaseo(async () => 1);
    assert.equal(built.length, 1);
    assert.equal(built[0].url, `ws+unix://${join(root, "paseo.sock")}:/ws`);
    assert.equal(typeof built[0].webSocketFactory, "function", "the client is given the ws package's WebSocket");
    assert.deepEqual(daemon.opened, ["/ws"]);
    const status = await m.readDaemonStatus();
    assert.deepEqual(status, { reachable: true, version: "0.99.0", serverId: "srv-example" });
  } finally { await m.closeDaemon(); m.clearDaemonCaches(); }
});

test("a failed open logs its real cause once, again after a recovery or a new cause", async () => {
  const { sharedDaemon } = await load("server/shared-daemon.ts");
  let t = 0;
  let failure = new Error("connect ENOENT /tmp/missing.sock");
  const lines = [];
  const d = sharedDaemon(async () => { if (failure) throw failure; return { close: async () => {} }; }, {
    now: () => t, backoffMs: 1, backoffMaxMs: 1,
    describeFailure: (e) => `[send-to-paseo] can't connect: ${e.message}`,
    log: (l) => lines.push(l),
  });
  for (let i = 0; i < 5; i++) { t += 10; await assert.rejects(d.run(async () => 1)); }
  assert.deepEqual(lines, ["[send-to-paseo] can't connect: connect ENOENT /tmp/missing.sock"], "five retries, one line");
  failure = new Error("Password required"); t += 10;
  await assert.rejects(d.run(async () => 1));
  assert.equal(lines.length, 2, "a new cause is logged");
  failure = null; t += 10;
  await d.run(async () => 1);
  await d.close();
  const again = sharedDaemon(async () => { throw new Error("connect ECONNREFUSED 127.0.0.1:6767"); }, { log: (l) => lines.push(l) });
  await assert.rejects(again.run(async () => 1));
  assert.equal(lines.at(-1), "connect ECONNREFUSED 127.0.0.1:6767", "the default line is the client's own reason");
  await again.close();
});

test("a failed open through daemon.ts names the address and the client's reason, never the password", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "stp-ep-"));
  const saved = { home: process.env.PASEO_HOME, url: process.env.PASEO_DAEMON_URL };
  t.after(async () => { await rm(root, { recursive: true, force: true }); process.env.PASEO_HOME = saved.home; if (saved.url === undefined) delete process.env.PASEO_DAEMON_URL; else process.env.PASEO_DAEMON_URL = saved.url; });
  process.env.PASEO_HOME = root;
  delete process.env.PASEO_DAEMON_URL;
  await writeFile(join(root, "config.json"), JSON.stringify({ daemon: { listen: join(root, "gone.sock") } }));
  class FailingClient { constructor(o) { this.o = o; } async connect() { throw new Error("connect ENOENT " + join(root, "gone.sock")); } async close() {} }
  const m = await load("server/daemon.ts", {
    "./settings": { settings: { read: async () => ({}) } },
    "./daemon-password": { resolveDaemonPassword: async () => "hunter2-example" },
  }, {
    "@getpaseo/client": { createPaseoApi: () => ({ dispose: async () => {} }) },
    "@getpaseo/client/internal/daemon-client": { DaemonClient: FailingClient },
  });
  const errors = [];
  const original = console.error;
  console.error = (...a) => errors.push(a.join(" "));
  try {
    for (let i = 0; i < 3; i++) await assert.rejects(m.withPaseo(async () => 1), /not reachable/);
  } finally { console.error = original; await m.closeDaemon(); }
  assert.equal(errors.length, 1, `logged once, got ${JSON.stringify(errors)}`);
  assert.match(errors[0], /can't connect to Paseo at .*gone\.sock: connect ENOENT/);
  assert.doesNotMatch(errors[0], /hunter2/);
});
