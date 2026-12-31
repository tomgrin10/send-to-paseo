// Sending from Slack left in 3.0.0 (slack-keys-are-deleted): the first start takes the keys out of settings.json and
// changes nothing else in it. Real shapes of older files; every id and key is invented.
import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { createRequire } from "node:module";
import { mkdir, mkdtemp, readFile, readdir, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const bundle = await build({ stdin: { contents: `export * from "./server/settings.ts"; export * from "./server/slack-gone.ts";`, resolveDir: process.cwd(), loader: "ts" }, bundle: true, write: false, platform: "node", format: "cjs", packages: "external" });
/** A start of the plugin: nothing in memory. */
const start = () => { const module = { exports: {} }; new Function("require", "module", "exports", bundle.outputFiles[0].text)(createRequire(import.meta.url), module, module.exports); return module.exports; };

const APP = "A0EXAMPLE1", APP_KEY = `xapp-1-${APP}-123-invented`, BOT_KEY = "xoxb-123-invented";
const SEND = { id: "s1", at: "2026-12-01T10:00:00.000Z", prKey: null, prLabel: "Slack #acme-ops", prUrl: null };
/** Everything a person may have set, besides Slack. */
const rest = () => ({
  version: 1, token: "keep-me", port: 7799, defaultProvider: "claude/opus", defaultProfileId: "p1", defaultModeId: "plan", agentDispatch: "main", paired: true,
  recentSends: [], allowedExtensionIds: ["abc"], allowedHosts: ["box.example"], externalBridgeUrl: "https://box.example", daemonPassword: "secret",
  additionalMachines: [{ id: "m1", serverId: "srv_1", label: "Box", bridgeUrl: "https://two.example", token: "t2", enabled: true, machineName: "box" }],
});
const blocks = {
  "2.8": { enabled: true, appToken: APP_KEY, botToken: BOT_KEY, ownerUserId: "U0ALICE", ownerTeamId: "T0EXAMPLE", ownerName: "alice", ownerTeamDomain: "acme", defaultTarget: "new", defaultProjectId: null, replyMode: "post", skipModal: false },
  "2.9 to 2.11": { enabled: true, appToken: APP_KEY, botToken: BOT_KEY, ownerUserId: "U0ALICE", ownerTeamId: "T0EXAMPLE", ownerName: "alice", ownerTeamDomain: "acme", appName: "alice", postHint: "the acme CLI", teamName: "Acme", pendingClaim: null, defaultTarget: "new", defaultProjectId: "p", replyMode: "draft", skipModal: true },
};
const untouched = { enabled: false, appToken: null, botToken: null, ownerUserId: null, ownerTeamId: null, ownerName: null, ownerTeamDomain: null, appName: null, postHint: null, teamName: null, pendingClaim: null, defaultTarget: "new", defaultProjectId: null, replyMode: "post", skipModal: false };

async function home(saved, record = null, decided = null) {
  const root = await mkdtemp(join(tmpdir(), "stp-slack-gone-")), mine = join(root, "plugin-data", "send-to-paseo"), line = join(root, "plugin-data", "slack-line"), file = join(mine, "settings.json");
  await mkdir(mine, { recursive: true });
  await mkdir(line, { recursive: true });
  await writeFile(file, typeof saved === "string" ? saved : JSON.stringify(saved), { mode: 0o600 });
  if (record !== null) await writeFile(join(line, `${APP}.json`), typeof record === "string" ? record : JSON.stringify({ version: 1, app: APP, at: 1, trial: null, ...record }));
  if (decided !== null) await writeFile(join(line, `${APP}.t1.decided`), decided);
  process.env.PASEO_HOME = root;
  return { root, mine, line, file, text: () => readFile(file, "utf8"), json: async () => JSON.parse(await readFile(file, "utf8")) };
}
const quiet = (t) => { const lines = []; for (const name of ["log", "error"]) t.mock.method(console, name, (...a) => { lines.push(a.map(String).join(" ")); }); return lines; };

for (const [version, slack] of Object.entries(blocks)) test(`a ${version} file with Slack on: the keys go at the first start, everything else stays`, async (t) => {
  const lines = quiet(t), h = await home({ ...rest(), slack });
  await mkdir(join(h.mine, "slack-pending"));
  await writeFile(join(h.mine, "slack-pending", "one.json"), "{}");
  const read = await start().settings.read(), saved = await h.json(), { slackGone, ...kept } = saved;
  assert.deepEqual(kept, rest(), "pairing and every other setting");
  assert.deepEqual({ ...slackGone, at: null }, { deleteAt: `https://api.slack.com/apps/${APP}/general`, on: true, at: null });
  assert.deepEqual(read, saved);
  assert.doesNotMatch(await h.text(), /xapp|xoxb|U0ALICE|alice|T0EXAMPLE|acme/i);
  assert.equal((await stat(h.file)).mode & 0o777, 0o600);
  assert.deepEqual(await readdir(h.mine), ["settings.json"], "the unsent forms went, and no temporary file is left");
  assert.doesNotMatch(lines.join("\n"), /xapp|xoxb|keep-me|U0ALICE/);
  // The next start has nothing to do.
  const before = await h.text();
  await start().settings.read();
  assert.equal(await h.text(), before);
});

test("Slack never set up: no notice, no dot, and the file isn't even written", async (t) => {
  quiet(t);
  for (const slack of [undefined, untouched]) {
    const h = await home({ ...rest(), ...(slack ? { slack } : {}) }), before = await h.text(), m = start(), read = await m.settings.read();
    assert.equal(read.slackGone, null);
    assert.equal(read.token, "keep-me");
    assert.equal(m.slackGoneDot(read.slackGone), false);
    assert.equal(await h.text(), before);
    await m.settings.markPaired();
    await m.settings.update({ port: 7800 });
    assert.equal("slack" in await h.json(), false, "the empty block goes with the next save");
  }
});

test("turned off with its keys kept: they go too, with the notice but no dot", async (t) => {
  quiet(t);
  const h = await home({ ...rest(), slack: { ...blocks["2.8"], enabled: false } }), m = start(), { slackGone } = await m.settings.read();
  assert.deepEqual([slackGone.on, slackGone.deleteAt], [false, `https://api.slack.com/apps/${APP}/general`]);
  assert.equal(m.slackGoneDot(slackGone), false);
  assert.doesNotMatch(await h.text(), /xapp|xoxb/);
});

test("switched on but never given a key, or with a name only: nothing to say, and the block goes", async (t) => {
  quiet(t);
  for (const slack of [{ ...untouched, enabled: true }, { ...untouched, appName: "alice" }]) {
    const h = await home({ ...rest(), slack });
    assert.equal((await start().settings.read()).slackGone, null);
    assert.equal("slack" in await h.json(), false);
  }
});

test("nobody is told to delete an app that somebody else uses now", async (t) => {
  quiet(t);
  const on = { ...rest(), slack: blocks["2.8"] }, page = `https://api.slack.com/apps/${APP}/general`, trial = { id: "t1", from: "send-to-paseo", until: 1 };
  for (const [what, record, decided, deleteAt, left] of [
    ["no record", null, null, page, false],
    ["this plugin's own", { owner: "send-to-paseo" }, null, page, false],
    ["Paseo for Slack has it", { owner: "slack" }, null, null, true],
    ["a move to Paseo for Slack that worked", { owner: "slack", trial }, "slack", null, true],
    ["a move that came back", { owner: "slack", trial }, "send-to-paseo", page, false],
    ["a move not decided", { owner: "slack", trial }, null, null, true],
    ["a record nobody can read", "{", null, null, true],
    ["a newer kind of record", { version: 2, owner: "send-to-paseo" }, null, null, true],
  ]) {
    const h = await home(on, record, decided);
    assert.equal((await start().settings.read()).slackGone.deleteAt, deleteAt, what);
    assert.equal((await readdir(h.line)).includes(`${APP}.json`), left, `${what}: the record`);
    assert.doesNotMatch(await h.text(), /xapp|xoxb/, what);
  }
  // Without an app-level key that says its id nobody knows whose the app is: the key may have been taken out here because Paseo for Slack has it.
  for (const appToken of [null, "xapp-invented"]) {
    const h = await home({ ...rest(), slack: { ...blocks["2.8"], appToken } }, { owner: "slack" });
    assert.equal((await start().settings.read()).slackGone.deleteAt, null);
    assert.doesNotMatch(await h.text(), /xapp|xoxb/);
  }
});

test("the file can't be saved: it stays whole, the plugin works, and the next start does it", { skip: process.getuid?.() === 0 || process.platform === "win32" }, async (t) => {
  const lines = quiet(t), h = await home({ ...rest(), slack: blocks["2.8"] }), before = await h.text(), m = start();
  const fs = createRequire(import.meta.url)("node:fs/promises"), open = fs.open;
  t.mock.method(fs, "open", (path, ...a) => String(path).endsWith(".tmp") ? Promise.reject(Object.assign(new Error("full"), { code: "ENOSPC" })) : open(path, ...a));
  const read = await start().settings.read();
  assert.equal(read.token, "keep-me");
  assert.equal(await h.text(), before, "not one byte changed");
  assert.deepEqual(await readdir(h.mine), ["settings.json"]);
  assert.ok(lines.some((line) => /couldn't delete the Slack keys yet: ENOSPC/.test(line)), lines.join("\n"));
  t.mock.restoreAll();
  quiet(t);
  await m.settings.read();
  assert.equal((await h.json()).token, "keep-me");
  assert.doesNotMatch(await h.text(), /xapp|xoxb/);
});

test("the process before the update saves once more: the keys go again, and a clean file isn't touched", async (t) => {
  quiet(t);
  const h = await home({ ...rest(), slack: blocks["2.8"] }), m = start(), first = await m.settings.read(), clean = await h.text();
  await m.settings.slackStaysGone();
  assert.equal(await h.text(), clean);
  await writeFile(h.file, JSON.stringify({ ...rest(), slack: blocks["2.8"] }));
  await m.settings.slackStaysGone();
  assert.deepEqual(await h.json(), first);
  // A file that can't be read is left alone.
  await writeFile(h.file, "{");
  await m.settings.slackStaysGone();
  assert.equal(await h.text(), "{");
});

test("temporary files a crash left hold keys too: old ones go, a save that is running doesn't", async (t) => {
  quiet(t);
  const h = await home({ ...rest(), slack: blocks["2.8"] }), id = "0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0", old = `settings.json.${id}1.tmp`, young = `settings.json.${id}2.tmp`;
  for (const name of [old, young, "settings.json.backup"]) await writeFile(join(h.mine, name), "{}");
  await utimes(join(h.mine, old), new Date(Date.now() - 3_600_000), new Date(Date.now() - 3_600_000));
  await start().settings.read();
  assert.deepEqual((await readdir(h.mine)).sort(), ["settings.json", "settings.json.backup", young].sort());
});

test("unsent forms and half a save go at every start and at the later look, also for people with no key here", async (t) => {
  quiet(t);
  const h = await home(rest()), forms = join(h.mine, "slack-pending"), half = join(h.mine, "settings.json.0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f03.tmp"), before = await h.text(), m = start();
  const leave = async () => { await mkdir(forms); await writeFile(join(forms, "one.json"), "{}"); await writeFile(half, "{}"); const old = new Date(Date.now() - 70_000); await utimes(half, old, old); };
  await leave();
  await m.settings.read();
  assert.deepEqual(await readdir(h.mine), ["settings.json"], "at the start");
  await leave();
  await m.settings.slackStaysGone();
  assert.deepEqual(await readdir(h.mine), ["settings.json"], "at the later look");
  assert.equal(await h.text(), before, "and settings.json isn't written");
  assert.ok(m.LATER_MS > 60_000, "late enough for a file that the update left");
});

test("the dot: until Got it or two weeks, and a bad notice never costs the pairing", async (t) => {
  quiet(t);
  const m = start(), at = Date.parse("2027-01-01T00:00:00Z"), gone = { deleteAt: null, on: true, at: "2027-01-01T00:00:00Z" }, day = 86_400_000;
  assert.deepEqual([0, 13 * day, 14 * day].map((ms) => m.slackGoneDot(gone, at + ms)), [true, true, false]);
  await home({ ...rest(), slackGone: { deleteAt: 3 } });
  const read = await start().settings.read();
  assert.deepEqual([read.token, read.slackGone], ["keep-me", null]);
  const h = await home({ ...rest(), slack: blocks["2.8"] }), n = start();
  await n.settings.read();
  await n.settings.update({ slackGone: null });
  assert.equal((await start().settings.read()).slackGone, null, "Got it holds over a restart");
  assert.equal((await h.json()).token, "keep-me");
});

test("old Slack sends stay in Recent sends", async (t) => {
  quiet(t);
  const { RecentSendSchema } = await (async () => { const b = await build({ stdin: { contents: `export { RecentSendSchema } from "./shared/contracts.ts"`, resolveDir: process.cwd(), loader: "ts" }, bundle: true, write: false, platform: "node", format: "cjs", packages: "external" }); const module = { exports: {} }; new Function("require", "module", "exports", b.outputFiles[0].text)(createRequire(import.meta.url), module, module.exports); return module.exports; })();
  const row = Object.fromEntries(Object.entries(RecentSendSchema.shape).filter(([, type]) => !type.safeParse(undefined).success).map(([key, type]) => [key, [SEND[key], null, "x", false, 1, "ok"].find((value) => value !== undefined && type.safeParse(value).success)]));
  await home({ ...rest(), recentSends: [{ ...row, origin: "slack" }], slack: blocks["2.8"] });
  const read = await start().settings.read();
  assert.deepEqual([read.token, read.recentSends[0].origin], ["keep-me", "slack"]);
});
