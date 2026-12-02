#!/usr/bin/env node
// Does the installed plugin reach a real Paseo daemon however `daemon.listen` is set?
//
// For each listen form it starts an isolated daemon (its own PASEO_HOME and HOME in a temp dir, no
// PASEO_DAEMON_URL, relay off), installs this checkout's plugin with the bridge on a free port, and
// asks the bridge an authenticated /v1/ping, which opens the plugin's held daemon connection and
// reads its status endpoint. A form passes when the ping reports the daemon reachable, the daemon
// logged the plugin's client, and the plugin log names no failed connection.
//
//   node scripts/check-daemon-listen.mjs                # every form
//   node scripts/check-daemon-listen.mjs socket ipv6    # just these
//
// Never touches the operator's own Paseo: every daemon here is spawned and killed by this script.
import { execFile, spawn } from "node:child_process";
import { createServer } from "node:net";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { openSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
// STP_PLUGIN_DIR installs another checkout's plugin (say, main's) for a before/after comparison.
const PLUGIN = process.env.STP_PLUGIN_DIR ? resolve(process.env.STP_PLUGIN_DIR) : resolve(dirname(fileURLToPath(import.meta.url)), "..", "plugin");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = async (host = "127.0.0.1") => {
  const s = createServer();
  await new Promise((r, j) => { s.once("error", j); s.listen(0, host, r); });
  const port = s.address().port;
  await new Promise((r) => s.close(r));
  return port;
};
const ipv6 = await freePort("::1").then(() => true, () => false);

const FORMS = {
  "host-port": async () => `127.0.0.1:${await freePort()}`,
  "bare-port": async () => `${await freePort()}`,
  ipv6: async () => (ipv6 ? `[::1]:${await freePort("::1")}` : null),
  "listen-list": async () => `127.0.0.1:${await freePort()},127.0.0.1:${await freePort()}`,
  socket: async (root) => join(root, "paseo.sock"),
  "unix-url": async (root) => `unix://${join(root, "paseo.sock")}`,
};

async function check(form, root) {
  const listen = await FORMS[form](root);
  if (listen === null) return { form, skipped: "no IPv6 loopback on this machine" };
  const home = join(root, "paseo"), fakeHome = join(root, "home");
  await mkdir(join(home, "plugin-data", "send-to-paseo"), { recursive: true });
  await mkdir(fakeHome, { recursive: true });
  await writeFile(join(home, "config.json"), JSON.stringify({
    pluginsEnabled: true,
    daemon: { listen, relay: { enabled: false }, mcp: { enabled: false } },
  }));
  const bridgePort = await freePort();
  const token = "check-daemon-listen-token";
  await writeFile(join(home, "plugin-data", "send-to-paseo", "settings.json"), JSON.stringify({
    version: 1, token, port: bridgePort, defaultProvider: null, paired: false, recentSends: [], allowedExtensionIds: [],
  }), { mode: 0o600 });
  const env = { ...process.env, HOME: fakeHome, XDG_CONFIG_HOME: join(fakeHome, ".config"), PASEO_HOME: home, PASEO_RELAY_ENABLED: "false" };
  for (const k of Object.keys(env)) if (/^(PASEO_(DAEMON_URL|HOST|PASSWORD|PASSWORD_FILE|AGENT_ID|WORKSPACE_ID)|SEND_TO_PASEO_|CLAUDE|CODEX)/.test(k)) delete env[k];
  const log = openSync(join(root, "daemon.log"), "a");
  const daemon = spawn("paseo", ["daemon", "run", "--home", home], { env, stdio: ["ignore", log, log] });
  const cli = (...args) => exec("paseo", ["--home", home, ...args], { env, timeout: 120_000, maxBuffer: 16 << 20 });
  try {
    for (let i = 0; ; i++) {
      try { await cli("--json", "workspace", "ls"); break; } catch {
        if (daemon.exitCode !== null) throw new Error(`daemon exited; see ${root}/daemon.log`);
        if (i > 150) throw new Error("daemon did not start");
        await sleep(300);
      }
    }
    await cli("plugin", "install", PLUGIN);
    const base = `http://127.0.0.1:${bridgePort}`;
    let ping = null;
    for (let i = 0; i < 60 && ping === null; i++) {
      try {
        const res = await fetch(`${base}/v1/ping`, { headers: { authorization: `Bearer ${token}`, origin: "chrome-extension://checkdaemonlistenaaaaaaaaaaaaaaa" } });
        if (res.ok) ping = await res.json();
      } catch { await sleep(500); }
    }
    if (ping === null) throw new Error("bridge never answered /v1/ping");
    const logs = (await cli("plugin", "logs", "send-to-paseo").catch((e) => ({ stdout: e.stdout ?? "" }))).stdout;
    const failures = logs.split("\n").filter((l) => /could not list providers|can't connect to Paseo|not reachable|Invalid URL|expected a ws/i.test(l));
    // The plugin's own connection, seen from the daemon: its hello names clientId "send-to-paseo".
    const daemonLog = await readFile(join(root, "daemon.log"), "utf8").catch(() => "");
    const result = {
      form, listen: listen.replace(root, "<tmp>"),
      reachable: ping.daemon?.reachable === true,
      providers: ping.providers?.length ?? 0,
      modes: ping.modes?.length ?? 0,
      // The daemon's websocket-server logs each session with its clientId; the plugin's own client is "send-to-paseo".
      daemonSawPlugin: daemonLog.split("\n").filter((l) => l.includes('"module":"websocket-server"') && l.includes('"clientId":"send-to-paseo"')).length,
      failureLines: failures.length,
      firstFailure: failures[0]?.replace(new RegExp(root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g"), "<tmp>").slice(0, 300),
    };
    // An isolated daemon has no agent providers installed, so an empty provider/mode list is normal;
    // the connection is proved by the daemon seeing the plugin's client and no failure in the plugin log.
    result.pass = result.reachable && result.daemonSawPlugin > 0 && result.failureLines === 0;
    return result;
  } finally {
    daemon.kill("SIGTERM");
    for (let i = 0; i < 20 && daemon.exitCode === null; i++) await sleep(250);
    if (daemon.exitCode === null) daemon.kill("SIGKILL");
  }
}

const wanted = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const forms = wanted.length ? wanted : Object.keys(FORMS);
const results = [];
for (const form of forms) {
  if (!FORMS[form]) throw new Error(`unknown form ${form}; one of ${Object.keys(FORMS).join(", ")}`);
  // A short root: a UNIX socket path is capped at about 100 bytes.
  const root = await mkdtemp(join(tmpdir(), "stp-"));
  try { results.push(await check(form, root)); }
  catch (error) { results.push({ form, pass: false, error: String(error?.message ?? error).slice(0, 300) }); }
  finally { if (!process.argv.includes("--keep")) await rm(root, { recursive: true, force: true }); }
}
console.log(JSON.stringify(results, null, 1));
process.exit(results.every((r) => r.pass || r.skipped) ? 0 : 1);
