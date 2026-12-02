// daemon-connection-reaches-every-listener (AGENTS.md): the plugin's wiring of the vendored kit module
// (server/daemon-endpoint, whose listen forms are tested in paseo-plugin-kit): every way Paseo can listen
// reaches the same connection path, for the WebSocket and the HTTP status read alike, and a failed open
// logs its real cause once. Before this the plugin built ws://${listen}/ws and opened it with Node's built-in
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
const { WebSocketServer } = realRequire("ws");

async function load(path, stubs = {}, fakeModules = {}) {
  const b = await build({ entryPoints: [path], bundle: true, write: false, platform: "node", format: "cjs", packages: "external", plugins: [{ name: "fixture", setup(b) { b.onResolve({ filter: /^\./ }, args => Object.hasOwn(stubs, args.path) ? { path: "fixture:" + args.path, external: true } : undefined); } }] });
  const module = { exports: {} };
  const req = id => id.startsWith("fixture:") ? stubs[id.slice(8)] : Object.hasOwn(fakeModules, id) ? fakeModules[id] : realRequire(id);
  // The real client's location, so `ws` resolves beside it the way it does inside Paseo.
  req.resolve = id => realRequire.resolve(id);
  new Function("require", "module", "exports", b.outputFiles[0].text)(req, module, module.exports);
  return module.exports;
}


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
