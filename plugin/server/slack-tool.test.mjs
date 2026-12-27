// The agent tool for Settings, Slack (slack-settings-for-agents): the same code as the page, on real settings in a home of
// its own. Slack is a stand-in; every id, name and token is invented.
import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { createRequire } from "node:module";
import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const require = createRequire(import.meta.url);
async function load(contents) {
  const b = await build({ stdin: { contents, resolveDir: process.cwd(), loader: "ts" }, bundle: true, write: false, platform: "node", format: "cjs", packages: "external" });
  const module = { exports: {} }; new Function("require", "module", "exports", b.outputFiles[0].text)(require, module, module.exports); return module.exports;
}
const home = await mkdtemp(join(tmpdir(), "stp-slack-tool-")), secrets = join(home, "secrets", "s-1");
process.env.PASEO_HOME = home;
await mkdir(secrets, { recursive: true });
const m = await load(`
  export { slackSettings } from "./server/slack/service.ts";
  export { slackTool } from "./server/slack/tool.ts";
  export { settings } from "./server/settings.ts";
  export { updateSlack } from "./shared/slack.ts";
  export { HELD_ELSEWHERE } from "./server/slack/socket.ts";
`);
const APP = `xapp-1-A0EXAMPLE1-100-${"a".repeat(24)}`, APP2 = `xapp-1-A0EXAMPLE1-200-${"c".repeat(24)}`, BOT = `xoxb-1-${"b".repeat(24)}`;
const file = async (name, text) => { const path = join(secrets, name); await writeFile(path, `${text}\n`); return path; };
const app = await file("app", APP), app2 = await file("app2", APP2), bot = await file("bot", BOT);

const EMPTY = { enabled: false, appToken: null, botToken: null, teamName: null, ownerUserId: null, ownerTeamId: null, ownerName: null, ownerTeamDomain: null, pendingClaim: null, appName: "dana", postHint: null, defaultTarget: "new", defaultProjectId: null, replyMode: "post", skipModal: false };
const saved = async () => (await m.settings.read()).slack;
async function setup(t, slack = {}, { via = null, refuse = null, held = false, detail = null } = {}) {
  await m.settings.updateSlack({ ...EMPTY, ...slack });
  const real = globalThis.fetch, asked = []; t.after(() => { globalThis.fetch = real; });
  globalThis.fetch = async (url) => { asked.push(String(url)); return { status: 200, json: async () => refuse ? { ok: false, error: refuse } : { ok: true, team: "Acme Example" } }; };
  let connection = { state: "off", detail: held ? m.HELD_ELSEWHERE : detail, since: null, token: null, popupError: null };
  const runtime = {
    reconcile: async () => { const s = await saved(); if (!held) connection = { ...connection, state: s.enabled && s.appToken && s.botToken ? detail === null ? "connected" : "backoff" : "off" }; },
    accepted: async () => runtime.reconcile(), connection: () => connection, takeBack: async () => {}, stop() {},
  };
  await runtime.reconcile();
  const service = m.slackSettings(runtime, { status: async () => ({ via, status: null }), uses: async () => held });
  // The lists come from Paseo itself, which isn't here.
  const lists = { projects: [{ id: "p-1", name: "acme" }, { id: "p-2", name: "twin" }, { id: "p-3", name: "twin" }], agents: [{ id: "caller", label: "Fixture" }, { id: "a-2", label: "Site helper" }], via };
  const tool = m.slackTool({ ...service, read: async () => ({ ...(await service.update({})), ...lists }) }, { ms: 50, every: 5 });
  const seen = [];
  const call = async (input = {}) => { const r = await tool.execute(tool.input.parse(input), { agent: { id: "caller" }, paseo: {}, signal: new AbortController().signal }); seen.push(JSON.stringify(r)); return r; };
  t.after(() => { for (const secret of [APP, APP2, BOT, "a".repeat(8), "b".repeat(8)]) assert.ok(!seen.some((r) => r.includes(secret)), "a token in an answer"); });
  return { call, asked };
}
const both = { appToken: APP, botToken: BOT, teamName: "Acme Example" };

test("looking says what is left to do, and changes nothing", async (t) => {
  const { call } = await setup(t), before = await saved(), r = await call();
  assert.match(r.text, /isn't set up/); assert.match(r.text, /https:\/\/api\.slack\.com\/apps\?/); assert.match(r.text, /Never into the chat/);
  assert.deepEqual(r.structuredContent.ownApp.saved, { app: false, bot: false }); assert.equal(r.structuredContent.done, undefined);
  assert.deepEqual(await saved(), before);
});

test("why it isn't connected ends in one full stop", async (t) => {
  const { call } = await setup(t, { ...both, enabled: true }, { detail: "Slack closed the connection. Retrying in 1 s." });
  assert.match((await call()).text, /Retrying in 1 s\.(\n|$)/);
});

test("the defaults: each one, checked against what there is", async (t) => {
  const { call } = await setup(t, { ...both, postHint: "acme-slack send" });
  await call({ do: "defaults", project: "acme", sendTo: "me", reply: "draft", skipPopup: true });
  const { defaultProjectId, defaultTarget, replyMode, postHint, skipModal } = await saved();
  assert.deepEqual({ defaultProjectId, defaultTarget, replyMode, postHint, skipModal }, { defaultProjectId: "p-1", defaultTarget: "caller", replyMode: "draft", postHint: "acme-slack send", skipModal: true });
  for (const [input, why] of [[{ project: "nope" }, /no such project/], [{ project: "twin" }, /Several/], [{ sendTo: "a-9" }, /isn't in the list/], [{}, /Say what/]]) {
    const r = await call({ do: "defaults", ...input }); assert.equal(r.structuredContent.done, false); assert.match(r.text, why);
  }
  assert.equal((await saved()).defaultProjectId, "p-1", "a refused one changes nothing");
  await call({ do: "defaults", project: null, sendTo: "new" });
  const after = await saved(); assert.deepEqual([after.defaultProjectId, after.defaultTarget, after.postHint], [null, "new", "acme-slack send"]);
});

test("keys: only from Paseo's secrets folder, of the right kind, and a saved one is replaced only with confirm", async (t) => {
  const { call, asked } = await setup(t);
  const outside = join(home, "outside"); await writeFile(outside, APP); const link = join(secrets, "link"); await symlink(outside, link);
  for (const path of [outside, link, join(secrets, "..", "..", "outside"), join(secrets, "missing")]) {
    const r = await call({ do: "keys", appKeyFile: path }); assert.equal(r.structuredContent.done, false); assert.match(r.text, /secrets folder/);
  }
  assert.match((await call({ do: "keys", appKeyFile: bot, botKeyFile: app })).text, /isn't one. Nothing was saved/);
  assert.deepEqual([(await saved()).appToken, (await saved()).botToken, asked], [null, null, []]);
  const r = await call({ do: "keys", appKeyFile: app, botKeyFile: bot });
  assert.equal(r.structuredContent.done, true); assert.match(r.text, /connected to Acme Example/);
  assert.deepEqual([(await saved()).appToken, (await saved()).botToken, (await saved()).enabled], [APP, BOT, true]);
  assert.equal((await call({ do: "keys", appKeyFile: app2 })).structuredContent.needsConfirm, true); assert.equal((await saved()).appToken, APP);
  await call({ do: "keys", appKeyFile: app2, confirm: true }); assert.equal((await saved()).appToken, APP2);
});

test("a key Slack refuses isn't saved, and it says why", async (t) => {
  const { call } = await setup(t, {}, { refuse: "invalid_auth" }), r = await call({ do: "keys", appKeyFile: app, botKeyFile: bot });
  assert.equal(r.structuredContent.done, false); assert.match(r.text, /wasn't saved/); assert.equal((await saved()).appToken, null);
});

test("on and off; without keys there is nothing to turn on; an app Slack for Paseo still uses stays there", async (t) => {
  const { call } = await setup(t, both);
  assert.equal((await call({ do: "on" })).structuredContent.ownApp.on, true); assert.equal((await saved()).enabled, true);
  assert.match((await call({ do: "off" })).text, /is off/); assert.equal((await saved()).enabled, false);
  const none = await setup(t); assert.equal((await none.call({ do: "on" })).structuredContent.done, false); assert.equal((await saved()).enabled, false);
  const held = await setup(t, both, { held: true, via: "works" }), r = await held.call({ do: "on" });
  assert.equal(r.structuredContent.done, false); assert.match(r.text, /still uses this Slack app/); assert.match((await held.call()).text, /Don't delete the app/);
});

test("who may use it, and how agents post, are shown but set only by a person in Settings; deny names who asks", async (t) => {
  const pendingClaim = { userId: "U0DANA", name: "dana", teamId: "T0EXAMPLE", teamDomain: "acme-example", requestedAt: new Date().toISOString() };
  const { call } = await setup(t, { ...both, pendingClaim, postHint: "acme-slack send" }), before = await saved();
  const { text } = await call(); assert.match(text, /dana in acme-example \(U0DANA\) asks/); assert.match(text, /press Allow in Settings, Send to Paseo, Slack/); assert.match(text, /acme-slack send/);
  for (const input of [{ do: "allow", user: "U0DANA", confirm: true }, { do: "reset-owner", confirm: true }, { do: "defaults", howToPost: "x", confirm: true }]) await assert.rejects(call(input));
  assert.deepEqual(await saved(), before);
  assert.equal((await call({ do: "deny", user: "U0OTHER" })).structuredContent.done, false); assert.ok((await saved()).pendingClaim);
  await call({ do: "deny", user: "U0DANA" }); assert.deepEqual([(await saved()).ownerUserId, (await saved()).pendingClaim], [null, null]);
  const owned = await setup(t, { ...both, enabled: true, ownerUserId: "U0DANA", ownerName: "dana" });
  assert.match((await owned.call()).text, /Owner: dana.*A person can change that in Settings/);
});

test("removing keys asks first; the name is saved", async (t) => {
  const { call } = await setup(t, { ...both, enabled: true });
  assert.equal((await call({ do: "remove-keys" })).structuredContent.needsConfirm, true); assert.equal((await saved()).appToken, APP);
  await call({ do: "remove-keys", key: "bot", confirm: true }); assert.deepEqual([(await saved()).appToken, (await saved()).botToken], [APP, null]);
  await call({ do: "remove-keys", confirm: true }); assert.equal((await saved()).appToken, null);
  await call({ do: "name", name: "kim" }); assert.equal((await saved()).appName, "kim");
});

test("everything the page can change, the tool can too, except what only a person sets", () => {
  const tool = { enabled: "on", removeToken: "remove-keys", defaultTarget: "sendTo", defaultProjectId: "project", replyMode: "reply", skipModal: "skipPopup", appName: "name", answerClaim: "deny" }, person = ["resetOwner", "postHint"];
  assert.deepEqual(Object.keys(m.updateSlack.input.shape).filter((key) => key !== "serverId").sort(), [...Object.keys(tool), ...person].sort(), "a new setting on the page needs its way in the tool (server/slack/tool.ts), then add it here");
  const { shape } = m.slackTool({}).input, does = JSON.stringify(m.slackTool({}).input.toJSONSchema?.() ?? "");
  for (const way of Object.values(tool)) assert.ok(way in shape || does.includes(`"${way}"`), way);
});
