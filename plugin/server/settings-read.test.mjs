// A settings file that can't be read isn't an empty one (unread-is-not-empty): it keeps the pairing token. Every value is invented.
import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { createRequire } from "node:module";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const require = createRequire(import.meta.url), fs = require("node:fs/promises");
const bundle = await build({ stdin: { contents: `export * from "./server/settings.ts"; export * from "./server/bridge.ts"; export * from "./server/slack/index.ts";`, resolveDir: process.cwd(), loader: "ts" }, bundle: true, write: false, platform: "node", format: "cjs", packages: "external" });
const code = bundle.outputFiles[0].text.replace("START_AGAIN_MS = 15e3", "START_AGAIN_MS = 60");
assert.match(code, /START_AGAIN_MS = 60;/);
const start = () => { const module = { exports: {} }; new Function("require", "module", "exports", code)(require, module, module.exports); return module.exports; };
const freePort = () => new Promise((done) => { const s = createServer().listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => done(port)); }); });

async function home(text) {
  const root = await mkdtemp(join(tmpdir(), "stp-settings-read-")), dir = join(root, "plugin-data", "send-to-paseo"), file = join(dir, "settings.json");
  await mkdir(dir, { recursive: true });
  if (text !== null) await writeFile(file, text, { mode: 0o600 });
  process.env.PASEO_HOME = root;
  return { file, text: () => readFile(file, "utf8") };
}
const saved = (port = 7799) => JSON.stringify({ version: 1, token: "keep-me", port, defaultProvider: null, paired: true, recentSends: [], allowedExtensionIds: ["abc"] });
const quiet = (t) => { for (const name of ["log", "error"]) t.mock.method(console, name, () => {}); };
/** Reads of `file` fail with `code` while `on()` is true. */
function failing(t, file, errorCode, on) {
  const real = fs.readFile; let reads = 0;
  t.mock.method(fs, "readFile", (path, ...rest) => {
    if (String(path) === file) { reads += 1; if (on(reads)) return Promise.reject(Object.assign(new Error(`${errorCode}: ${file}`), { code: errorCode })); }
    return real(path, ...rest);
  });
}

test("a read error that passes is only a short wait", async (t) => {
  quiet(t); const h = await home(saved()); failing(t, h.file, "EMFILE", (n) => n <= 2);
  assert.equal((await start().settings.read()).token, "keep-me");
  assert.equal(await h.text(), saved());
});

for (const errorCode of ["EMFILE", "EACCES", "EIO"]) test(`${errorCode} that stays: every read and save fails, nothing is written, and the next read works`, async (t) => {
  quiet(t); const h = await home(saved()); let broken = true; failing(t, h.file, errorCode, () => broken);
  const { settings } = start();
  await assert.rejects(settings.read(), (error) => error.message.includes(errorCode) && !error.message.includes(h.file));
  await assert.rejects(settings.markPaired());
  broken = false;
  assert.equal(await h.text(), saved());
  assert.equal((await settings.read()).token, "keep-me");
});

test("no file yet still makes new settings", async (t) => {
  quiet(t); const h = await home(null), { token } = await start().settings.read();
  assert.ok(token.length > 30); assert.equal(JSON.parse(await h.text()).token, token);
});

test("the bridge waits for its settings instead of starting on the default port, then starts by itself", async (t) => {
  quiet(t); const port = await freePort(), h = await home(saved(port)); let broken = true; failing(t, h.file, "EIO", () => broken);
  const plugin = start(), states = []; let arrived; const running = new Promise((done) => { arrived = done; }), failed = new Promise((done) => { plugin.observeBridgeState(() => { const state = plugin.bridgeState(); states.push(state); if (state === "failed") done(); if (state === "running") arrived(); }); });
  const stop = plugin.runBridge();
  // The next try never keeps a process alive (it's unref'd), so the test has to.
  const awake = setInterval(() => {}, 1_000);
  t.after(async () => { clearInterval(awake); await stop(); });
  await failed;
  assert.ok(!states.includes("running"));
  broken = false;
  await running;
  // A preflight answers from the saved settings alone; a ping would also open a connection to a real Paseo.
  const preflight = async (id) => (await fetch(`http://127.0.0.1:${port}/v1/ping`, { method: "OPTIONS", headers: { origin: `chrome-extension://${id}` } })).status;
  assert.deepEqual([await preflight("abc"), await preflight("other")], [204, 403]);
  assert.equal(await h.text().then((text) => JSON.parse(text).token), "keep-me");
});

test("Slack that couldn't start with unreadable settings starts at the next change of the bridge, once", async (t) => {
  quiet(t); let tries = 0, broken = true;
  const { tryAgain } = start().startSlack({ reconcile: async () => { tries += 1; if (broken) throw new Error("couldn't read"); } });
  await new Promise(setImmediate);
  broken = false;
  tryAgain();
  await new Promise(setImmediate);
  assert.equal(tries, 2);
  tryAgain();
  await new Promise(setImmediate);
  assert.equal(tries, 2, "a later change doesn't start Slack again");
});

test("Slack also starts when the settings can be read again but the bridge's port is taken", async (t) => {
  quiet(t); const busy = createServer(); await new Promise((done) => busy.listen(0, "127.0.0.1", done));
  const h = await home(saved(busy.address().port)); let broken = true; failing(t, h.file, "EIO", () => broken);
  const plugin = start(); let started = 0, arrived; const slackStarts = new Promise((done) => { arrived = done; });
  const { tryAgain } = plugin.startSlack({ reconcile: async () => { await plugin.settings.read(); started += 1; arrived(); } });
  const failed = new Promise((done) => { plugin.observeBridgeState(() => { tryAgain(); if (plugin.bridgeState() === "failed") done(); }); });
  const stop = plugin.runBridge(), awake = setInterval(() => {}, 1_000);
  t.after(async () => { clearInterval(awake); await stop(); busy.close(); });
  await failed;
  broken = false;
  await slackStarts;
  assert.equal(started, 1);
});
