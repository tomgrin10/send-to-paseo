// The message menu through Paseo for Slack (slack-menu-through-the-slack-plugin), and never two connections to one Slack
// app (one-slack-app-one-connection). That plugin is a stand-in here: what it answers, by RPC. Nothing talks to
// slack.com; every id, name and token is invented.
import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const require = createRequire(import.meta.url);
async function load(contents) {
  const b = await build({ stdin: { contents, resolveDir: process.cwd(), loader: "ts" }, bundle: true, write: false, platform: "node", format: "cjs", packages: "external" });
  const module = { exports: {} }; new Function("require", "module", "exports", b.outputFiles[0].text)(require, module, module.exports); return module.exports;
}
const home = await mkdtemp(join(tmpdir(), "stp-slack-plugin-"));
process.env.PASEO_HOME = home;
const m = await load(`
  export * from "./server/slack/via-plugin.ts";
  export * from "./server/slack/index.ts";
  export * from "./server/slack/socket.ts";
  export * from "./server/slack/targets.ts";
  export { composeSlackPrompt, completeSlack, slackAppHeld, slackSetupOpen } from "./shared/slack.ts";
  export * from "./shared/slack-plugin.ts";
  export { LineOwner } from "./server/line-owner/index.ts";
  export { senderName } from "./server/slack/send.ts";
  export { settings } from "./server/settings.ts";
`);
async function waitFor(check, ms = 5_000) {
  const end = Date.now() + ms;
  for (;;) { const value = await check(); if (value) return value; if (Date.now() > end) throw new Error("timed out waiting"); await new Promise((r) => setTimeout(r, 5)); }
}

const PERSON = { id: "T0EXAMPLE-U0DANA", user: "U0DANA", team: "T0EXAMPLE" };
const STATUS = { v: 1, connected: true, state: "connected", app: "A0EXAMPLE1", team: "T0EXAMPLE", scopes: ["chat:write", "commands"], person: null, chat: null, agent: null, menu: "send-to-paseo" };
const PROJECTS = [{ id: "p-acme", name: "acme" }];
const space = { id: "w-1", name: "Lantern", projectId: "p-acme", projectDisplayName: "acme", activityAt: new Date().toISOString() };
const TARGETS = m.buildTargets([space], [], null);
const call = (payload, user = "U0DANA") => ({ v: 1, app: "A0EXAMPLE1", person: PERSON, payload: { user: { id: user, username: "dana", team_id: "T0EXAMPLE" }, team: { id: "T0EXAMPLE", domain: "acme" }, ...payload } });
const shortcut = (user) => call({ type: "message_action", callback_id: "send_to_paseo", trigger_id: "trig-1", channel: { id: "C0EXAMPLE", name: "acme-ops" }, message: { ts: "1734770000.000100", user: "U0BOB", text: "Bump the timeout?" } }, user);
const submit = (view, values = { project: { project: { selected_option: { value: "p-acme" } } } }) => call({ type: "view_submission", trigger_id: "trig-2", view: { ...view, state: { values } } });

let dirs = 0;
function rig(t, over = {}) {
  const calls = [], sends = [], failures = [], logs = [];
  const answers = { "slack.take": () => ({ chat: false, menu: true }), "slack.status": () => STATUS, "slack.view": (i) => ({ ok: true, permalink: i.do === "permalink" ? "https://acme.example/p1" : null }), ...over.answers };
  const invoke = async (plugin, rpc, input) => {
    calls.push({ plugin, rpc, input });
    if (!answers[rpc]) throw new Error("Plugin is not available: slack");
    return answers[rpc](input);
  };
  const directory = over.directory ?? join(home, `pending-${++dirs}`);
  const menu = new m.MenuThroughPlugin({ invoke, directory, log: (l) => logs.push(l), offerAgainMs: [5, 5], leftAfterMs: 5, leftAgainMs: 20, absentAgainMs: 5,
    paseo: { targets: async (publish) => publish({ targets: TARGETS, projects: PROJECTS }), send: over.send ?? (async (i) => { sends.push(i); }), recordFailure: async (input, error) => { failures.push({ input, error: error.message }); } } });
  t.after(() => menu.stop());
  const views = (what) => calls.filter((c) => c.rpc === "slack.view" && c.input.do === what);
  return { menu, answers, calls, sends, failures, logs, directory, views, left: async () => (await readdir(directory).catch(() => [])).filter((f) => f.endsWith(".json")) };
}
/** Opens the pop-up as Slack would and gives its view back. */
async function opened(r) {
  assert.deepEqual(await r.menu.handle(shortcut()), {}, "answered at once, with nothing to say");
  return (await waitFor(() => r.views("open")[0])).input.view;
}

test("without Paseo for Slack: one offer nobody takes, and no file, no second call, no setting", async (t) => {
  const r = rig(t, { answers: { "slack.take": undefined, "slack.status": undefined } });
  r.menu.start();
  await waitFor(() => r.calls.length === 1);
  await new Promise((done) => setTimeout(done, 40)); // the point is that nothing happens
  assert.deepEqual(r.calls.map((c) => c.rpc), ["slack.take"]);
  assert.equal(existsSync(r.directory), false);
  assert.deepEqual(await r.menu.status(), { via: null, status: null });
});

test("the offer: made at start, again while Paseo can't be asked, and again when that plugin asks for it", async (t) => {
  let busy = 2;
  const r = rig(t, { answers: { "slack.take": () => { if (busy-- > 0) throw new Error("starting"); return { chat: false, menu: false }; } } });
  r.menu.start();
  await waitFor(() => r.calls.length === 3);
  assert.deepEqual(r.calls[2], { plugin: "slack", rpc: "slack.take", input: { v: 1, plugin: "send-to-paseo", label: "Send to Paseo", menu: "send-to-paseo.slack.menu" } });
  // Not installed a moment ago, installed now: its question is answered with an offer, not from memory.
  const late = rig(t, { answers: { "slack.take": undefined } });
  await late.menu.offer(); late.answers["slack.take"] = () => ({ chat: false, menu: false });
  await late.menu.offer(); assert.equal(late.calls.length, 2);
});

test("the whole way: shortcut, pop-up, search, submit; the agent gets it once, with who pressed", async (t) => {
  const r = rig(t), view = await opened(r);
  assert.equal(r.views("open")[0].input.trigger, "trig-1"); assert.equal(view.callback_id, "send_to_paseo_modal");
  const found = await r.menu.handle(call({ type: "block_suggestion", action_id: "target", block_id: "target", value: "lantern" }));
  assert.match(JSON.stringify(found.ack.options), /Lantern/);
  assert.deepEqual(await r.menu.handle(submit(view)), { ack: { response_action: "clear" } });
  await waitFor(() => r.sends.length === 1);
  assert.deepEqual([r.sends[0].projectId, r.sends[0].ref.text, r.sends[0].permalink, r.sends[0].sender], ["p-acme", "Bump the timeout?", "https://acme.example/p1", { user: "U0DANA", name: "dana" }]);
  await waitFor(async () => (await r.left()).length === 0);
  assert.equal(r.failures.length, 0);
});

test("somebody else's payload does nothing, whatever the call says about the person", async (t) => {
  const r = rig(t);
  assert.deepEqual(await r.menu.handle(shortcut("U0STRANGER")), {});
  assert.deepEqual(await r.menu.handle(call({ type: "view_submission", view: {} }, "U0STRANGER")), {});
  await new Promise((done) => setTimeout(done, 20));
  assert.equal(r.calls.length, 0); assert.equal(r.sends.length, 0); assert.deepEqual(await r.left(), []);
});

test("a submitted pop-up is on disk before Slack closes it, for nobody else to read; a field error saves nothing", async (t) => {
  let go; const wait = new Promise((r) => { go = r; });
  const r = rig(t, { send: () => wait }), view = await opened(r);
  const wrong = await r.menu.handle(submit(view, {}));
  assert.equal(wrong.ack.response_action, "errors"); assert.deepEqual(await r.left(), []);
  await r.menu.handle(submit(view));
  const [name] = await r.left(); assert.ok(name, "saved when the answer goes out");
  assert.equal((await stat(join(r.directory, name))).mode & 0o777, 0o600);
  go(); await waitFor(async () => (await r.left()).length === 0);
});

test("a pop-up that can't be saved isn't closed", async (t) => {
  const file = join(home, "a-file"); await writeFile(file, "");
  const r = rig(t, { directory: join(file, "no") }), view = await opened(r);
  await assert.rejects(r.menu.handle(submit(view)));
  assert.equal(r.sends.length, 0);
});

test("a restart in between: not begun is sent, begun is said, and one a running process has is left alone", async (t) => {
  const first = rig(t), view = await opened(first);
  // A process that has ended: its number says so.
  const gone = spawnSync(process.execPath, ["-e", "0"]).pid;
  await mkdir(first.directory, { recursive: true });
  const entry = (id, more) => writeFile(join(first.directory, `${id}.json`), JSON.stringify({ version: 1, id, pid: gone, run: "before", at: Date.now(), began: false, call: submit(view), ...more }));
  await entry("one"); await entry("two", { began: true }); await entry("three", { pid: process.ppid });
  const r = rig(t, { directory: first.directory }); r.menu.start();
  await waitFor(() => r.sends.length === 1 && r.failures.length === 1);
  assert.equal(r.failures[0].error, m.RESTARTED); assert.equal(r.failures[0].input.ref.text, "Bump the timeout?");
  await waitFor(async () => (await r.left()).length === 1);
  assert.deepEqual(await r.left(), ["three.json"]); assert.equal(r.sends.length, 1);
});

const DEAD = spawnSync(process.execPath, ["-e", "0"]).pid;
/** Saved forms as an earlier process left them. */
async function leftOver(t, entries, over) {
  const first = rig(t), view = await opened(first); await mkdir(first.directory, { recursive: true });
  for (const [id, more] of Object.entries(entries)) await writeFile(join(first.directory, `${id}.json`), JSON.stringify({ version: 1, id, pid: DEAD, run: "before", at: Date.now(), began: false, call: submit({ ...view, id: `V-${id}` }), ...more }));
  return { r: rig(t, { ...over, directory: first.directory }), view };
}

test("the same pop-up pressed again is sent once: after a late answer, at the same moment, and with its file from before a restart", async (t) => {
  const r = rig(t), view = { ...(await opened(r)), id: "V0EXAMPLE" };
  assert.equal((await r.menu.handle(submit(view, {}))).ack.response_action, "errors", "a field error doesn't count as sent");
  const clear = { ack: { response_action: "clear" } };
  assert.deepEqual(await Promise.all([r.menu.handle(submit(view)), r.menu.handle(submit(view))]), [clear, clear]);
  await waitFor(async () => r.sends.length === 1 && (await r.left()).length === 0);
  assert.deepEqual(await r.menu.handle(submit(view)), clear); await new Promise((done) => setTimeout(done, 20));
  assert.equal(r.sends.length, 1);
  await r.menu.handle(submit({ ...view, id: "V0OTHER" })); await waitFor(() => r.sends.length === 2);
  const after = await leftOver(t, { one: {} });
  assert.deepEqual(await after.r.menu.handle(submit({ ...after.view, id: "V-one" })), clear);
  after.r.menu.start(); await waitFor(async () => (await after.r.left()).length === 0); assert.equal(after.r.sends.length, 1);
  assert.deepEqual(await after.r.menu.handle(submit({ ...after.view, id: "V-one" })), clear); await new Promise((done) => setTimeout(done, 20));
  assert.equal(after.r.sends.length, 1, "also once its file is gone");
});

test("a pop-up that couldn't be saved can be pressed again", async (t) => {
  const file = join(home, "in-the-way"); await writeFile(file, "");
  const r = rig(t, { directory: join(file, "no") }), view = { ...(await opened(r)), id: "V0EXAMPLE" };
  await assert.rejects(r.menu.handle(submit(view))); await rm(file);
  await r.menu.handle(submit(view)); await waitFor(() => r.sends.length === 1);
});

test("a pop-up whose send failed can be pressed again, also while the failure is still being shown; one still being sent can't", async (t) => {
  const sent = []; let fail; const first = new Promise((_, no) => { fail = no; });
  const r = rig(t, { send: async (i) => { sent.push(i); if (sent.length === 1) await first; } }), view = { ...(await opened(r)), id: "V0EXAMPLE" };
  await r.menu.handle(submit(view)); await waitFor(() => sent.length === 1);
  await r.menu.handle(submit(view)); await new Promise((done) => setTimeout(done, 20)); assert.equal(sent.length, 1);
  r.answers["slack.view"] = () => new Promise(() => {}); // Slack doesn't answer the pop-up that says so
  fail(new Error("That agent is archived or gone.")); await waitFor(async () => r.failures.length === 1 && (await r.left()).length === 0);
  r.answers["slack.view"] = () => ({ ok: true, permalink: null });
  await r.menu.handle(submit(view)); await waitFor(() => sent.length === 2);
  await waitFor(async () => (await r.left()).length === 0);
  await r.menu.handle(submit(view)); await new Promise((done) => setTimeout(done, 20)); assert.equal(sent.length, 2, "sent now, so not again");
});

test("a saved form recorded as too old or cut off can be pressed again", async (t) => {
  const { r, view } = await leftOver(t, { old: { at: Date.now() - 16 * 60_000 }, began: { began: true } });
  r.menu.start(); await waitFor(async () => r.failures.length === 2 && (await r.left()).length === 0); assert.equal(r.sends.length, 0);
  await r.menu.handle(submit({ ...view, id: "V-old" })); await r.menu.handle(submit({ ...view, id: "V-began" }));
  await waitFor(() => r.sends.length === 2);
});

test("without a form, the same message pressed again right away is sent once; one that failed can be sent again", async (t) => {
  await m.settings.updateSlack({ skipModal: true, defaultTarget: "new", defaultProjectId: "p-acme" }); t.after(() => m.settings.updateSlack({ skipModal: false, defaultProjectId: null }));
  const r = rig(t); await r.menu.handle(shortcut()); await waitFor(() => r.sends.length === 1);
  await r.menu.handle(shortcut()); await waitFor(() => r.logs.some((l) => /just sent/.test(l))); assert.equal(r.sends.length, 1);
  let tries = 0; const f = rig(t, { send: async () => { tries += 1; throw new Error("no"); } });
  await f.menu.handle(shortcut()); await waitFor(() => f.failures.length === 1); await f.menu.handle(shortcut()); await waitFor(() => tries === 2);
});

test("left forms: our own pid from an earlier run and a pid used by something else aren't running ones; an old form isn't sent", async (t) => {
  const old = Date.now() - 16 * 60_000;
  const { r } = await leftOver(t, { same: { pid: process.pid }, reused: { pid: process.ppid, at: Date.now() - 6 * 60_000 }, old: { at: old }, timeless: { at: undefined }, began: { at: old, began: true } });
  r.menu.start(); await waitFor(async () => (await r.left()).length === 0);
  assert.equal(r.sends.length, 2); assert.deepEqual(r.failures.map((f) => f.error).sort(), [m.TOO_OLD, m.TOO_OLD, m.RESTARTED].sort());
});

test("a form another process is still finishing is looked at again once that one is gone", async (t) => {
  const other = spawn(process.execPath, ["-e", "setInterval(() => {}, 60_000)"]); t.after(() => other.kill());
  const { r } = await leftOver(t, { one: { pid: other.pid } });
  r.menu.start(); await new Promise((done) => setTimeout(done, 60)); assert.equal(r.sends.length, 0);
  other.kill(); await waitFor(() => r.sends.length === 1);
});

test("one bad saved form doesn't stop the others", async (t) => {
  const { r } = await leftOver(t, { a: { began: true, call: {} }, b: { began: true, call: { payload: {} } }, c: {} });
  await writeFile(join(r.directory, "0.json"), "{"); await mkdir(join(r.directory, "00.json"));
  r.menu.start(); await waitFor(() => r.sends.length === 1);
});

test("before its app is taken, that plugin is asked now, and twice when it isn't there", async (t) => {
  const r = rig(t, { answers: { "slack.status": undefined } });
  assert.equal((await r.menu.status()).via, null); r.answers["slack.status"] = () => STATUS;
  assert.equal((await r.menu.status()).via, null, "the page's look remembers");
  assert.equal(await r.menu.uses("A0EXAMPLE1"), true); assert.equal(await r.menu.uses("A0OTHER"), false);
  let asked = 0; r.answers["slack.status"] = () => { if (++asked === 1) throw new Error("Plugin is not available: slack"); return STATUS; };
  assert.equal(await r.menu.uses("A0EXAMPLE1"), true, "it was only reloading");
  r.answers["slack.status"] = undefined; assert.equal(await r.menu.uses("A0EXAMPLE1"), false);
  r.answers["slack.status"] = () => { throw new Error("starting"); }; assert.equal(await r.menu.uses("A0EXAMPLE1"), true, "couldn't ask");
});

test("a pop-up Paseo for Slack can't open, and a send that fails, are said and recorded", async (t) => {
  const r = rig(t, { send: async () => { throw new Error("That workspace is archived or gone."); } }), view = await opened(r);
  await r.menu.handle(submit(view)); await waitFor(() => r.failures.length === 1);
  assert.match(r.failures[0].error, /archived or gone/);
  await waitFor(async () => (await r.left()).length === 0);
  r.answers["slack.view"] = () => ({ ok: false, refused: { code: "expired_trigger_id", words: "", retry: false } });
  await r.menu.handle(shortcut()); await waitFor(() => r.logs.some((l) => /expired_trigger_id/.test(l)));
});

test("the settings say how the menu stands; a plugin that couldn't be asked is never called missing", async (t) => {
  const r = rig(t), via = async (status) => { r.answers["slack.status"] = () => ({ ...STATUS, ...status }); return (await r.menu.status()).via; };
  assert.equal(await via({}), "works");
  assert.equal(await via({ menu: null }), "not-chosen");
  assert.equal(await via({ menu: null, connected: false }), "not-set-up");
  assert.equal(await via({ scopes: ["chat:write"] }), "permission");
  assert.equal(await via({ scopes: [] }), "works", "a team's app behind a relay: Slack never says the permissions");
  assert.equal(await via({ state: "backoff" }), "not-connected");
  r.answers["slack.status"] = () => { throw new Error("starting"); }; assert.equal((await r.menu.status()).via, "unknown");
  r.answers["slack.status"] = () => ({ odd: true }); assert.equal((await r.menu.status()).via, "unknown");
  // Another machine's older plugin says nothing about it.
  assert.equal(m.completeSlack({ config: {}, connection: {} }).via, null);
  const none = { appTokenPreview: null, botTokenPreview: null, ownerUserId: null, pendingClaim: null }, ok = { token: null, popupError: null };
  assert.equal(m.slackSetupOpen(none, ok, null, "works"), false, "no app to make here"); assert.equal(m.slackSetupOpen(none, ok, null, "not-chosen"), true);
});

test("the owner's name labels only the owner's instructions", () => {
  const own = { ownerUserId: "U0DANA", ownerName: "Dana" };
  assert.equal(m.senderName({}, own), "Dana");
  assert.equal(m.senderName({ sender: { user: "U0DANA", name: "dana" } }, own), "Dana");
  assert.equal(m.senderName({ sender: { user: "U0OTHER", name: "kim" } }, own), "kim");
  assert.equal(m.senderName({ sender: { user: "U0OTHER", name: null } }, own), null);
});

// ---------------------------------------------------------------------------------------------------------------
// Its own app, when that is the one Paseo for Slack has
// ---------------------------------------------------------------------------------------------------------------
const APP = "A0EXAMPLE1", APP_TOKEN = `xapp-1-${APP}-100-${"a".repeat(24)}`;
async function own(t) {
  await m.settings.updateSlack({ enabled: true, appToken: APP_TOKEN, botToken: "xoxb-1-EXAMPLE", ownerUserId: "U0DANA" });
  const sockets = [], opens = [];
  class Socket {
    constructor() { this.sent = []; this.closed = false; this.on = {}; sockets.push(this); }
    addEventListener(type, fn) { this.on[type] = fn; }
    send(data) { this.sent.push(JSON.parse(data)); }
    close() { this.closed = true; }
    message(o) { this.on.message({ data: JSON.stringify(o) }); }
  }
  const fetch = async (url) => { opens.push(url); return { status: 200, json: async () => ({ ok: true, url: "wss://wss.example.invalid/" }) }; };
  const runtime = m.runSlack({ fetch, WebSocket: Socket, paseo: { targets: async () => {}, send: async () => {}, recordFailure: async () => {} } });
  t.after(() => runtime.stop());
  const record = join(home, "plugin-data", "slack-line"), theirs = new m.LineOwner({ directory: record, me: "slack" });
  return { runtime, sockets, opens, record, theirs };
}
const envelope = { envelope_id: "e-1", type: "interactive", payload: { type: "block_suggestion", action_id: "target", user: { id: "U0DANA" }, value: "" } };

test("no record: it connects and acks as before, and writes none", async (t) => {
  const r = await own(t); await r.runtime.reconcile();
  const ws = await waitFor(() => r.sockets[0]); ws.message({ type: "hello" }); ws.message(envelope);
  await waitFor(() => ws.sent.length === 1); assert.equal(existsSync(r.record), false);
});

test("the app is Paseo for Slack's: no connection; taken while connected: no ack, closed; a press takes it back only once it isn't used", async (t) => {
  const r = await own(t); await r.runtime.reconcile();
  const ws = await waitFor(() => r.sockets[0]); ws.message({ type: "hello" });
  await r.theirs.claim(APP);
  ws.message(envelope); await waitFor(() => ws.closed);
  assert.deepEqual(ws.sent, [], "left for the one who has the app"); assert.equal(r.runtime.connection().detail, m.HELD_ELSEWHERE);
  await waitFor(async () => (await m.settings.read()).slack.enabled === false); // 2.10.0 doesn't read the record: the file says off too
  const before = r.opens.length;
  await r.runtime.reconcile(); await waitFor(() => r.runtime.connection().state === "off");
  await r.runtime.takeBack(async () => true); await r.runtime.reconcile(); await waitFor(() => r.runtime.connection().state === "off");
  assert.equal(r.opens.length, before, "Slack was never asked");
  await m.settings.updateSlack({ enabled: true });
  await r.runtime.takeBack(async () => false); await r.runtime.reconcile();
  await waitFor(() => r.sockets.length === 2);
  assert.deepEqual(await r.theirs.read(APP), { state: "settled", owner: "send-to-paseo" });
});

test("turned off here while Paseo for Slack has the app: it says so, so nobody is told to delete an app in use", async (t) => {
  const r = await own(t), saved = { appTokenPreview: "xapp-…", botTokenPreview: "xoxb-…" }, held = () => m.slackAppHeld(saved, r.runtime.connection());
  await m.settings.updateSlack({ enabled: false });
  await r.theirs.claim(APP); await r.runtime.reconcile();
  assert.equal(r.runtime.connection().detail, m.HELD_ELSEWHERE); assert.equal(held(), true); assert.equal(r.opens.length, 0);
  assert.equal(m.slackAppHeld({ ...saved, appTokenPreview: null }, r.runtime.connection()), false, "a missing token is something else");
  await r.runtime.takeBack(async () => false); await r.runtime.reconcile();
  assert.deepEqual([r.runtime.connection().state, r.runtime.connection().detail, held()], ["off", null, false]);
});

test("an app that is only being tried by Paseo for Slack stays on in the file", async (t) => {
  const r = await own(t); await r.theirs.claim(APP);
  await writeFile(join(r.record, `${APP}.json`), JSON.stringify({ version: 1, app: APP, owner: "slack", trial: { id: "t-1", from: "send-to-paseo", until: Date.now() + 60_000 }, at: Date.now() }));
  await r.runtime.reconcile(); await waitFor(() => r.runtime.connection().detail === m.HELD_ELSEWHERE);
  assert.equal((await m.settings.read()).slack.enabled, true);
});

test("a record that can't be read, with the switch off: the card says so instead of offering to delete the app; turning it on goes on", async (t) => {
  const r = await own(t), saved = { appTokenPreview: "xapp-…", botTokenPreview: "xoxb-…" }; await m.settings.updateSlack({ enabled: false });
  await mkdir(r.record, { recursive: true }); await writeFile(join(r.record, `${APP}.json`), "{");
  await r.runtime.reconcile(); assert.equal(r.runtime.connection().detail, m.UNREADABLE); assert.equal(m.slackAppHeld(saved, r.runtime.connection()), true);
  await m.settings.updateSlack({ enabled: true });
  await r.runtime.takeBack(async () => false); await r.runtime.reconcile();
  await waitFor(() => /Couldn't read which plugin.*Retrying/.test(r.runtime.connection().detail ?? "")); assert.equal(r.opens.length, 0);
  assert.equal(await readFile(join(r.record, `${APP}.json`), "utf8"), "{", "not taken");
});

test("an event right before Slack's disconnect is answered on its own connection; after a stop it isn't", async (t) => {
  const r = await own(t); await rm(join(r.record, `${APP}.json`), { force: true }); await r.runtime.reconcile();
  const first = await waitFor(() => r.sockets[0]); first.message({ type: "hello" });
  first.message(envelope); first.message({ type: "disconnect", reason: "refresh_requested" });
  await waitFor(() => r.sockets.length === 2);
  assert.deepEqual(first.sent.map((s) => s.envelope_id), ["e-1"]); assert.equal(first.closed, true);
  const second = r.sockets[1]; second.message({ type: "hello" }); second.message(envelope); r.runtime.stop();
  await new Promise((done) => setTimeout(done, 30)); assert.deepEqual(second.sent, []);
});

test("a record that can't be read: no connection, and it says why", async (t) => {
  const r = await own(t); await mkdir(r.record, { recursive: true }); await writeFile(join(r.record, `${APP}.json`), "{");
  await r.runtime.reconcile(); await waitFor(() => /Couldn't read which plugin/.test(r.runtime.connection().detail ?? ""));
  assert.equal(r.opens.length, 0);
});
