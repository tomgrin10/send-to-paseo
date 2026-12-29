import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
async function load(path, stubs = {}) {
  const b = await build({ entryPoints: [path], bundle: true, write: false, platform: "node", format: "cjs", packages: "external", plugins: [{ name: "fixture", setup(b) { b.onResolve({ filter: /^\./ }, args => Object.hasOwn(stubs, args.path) ? { path: "fixture:" + args.path, external: true } : undefined); } }] });
  const module = { exports: {} }; new Function("require", "module", "exports", b.outputFiles[0].text)(id => id.startsWith("fixture:") ? stubs[id.slice(8)] : require(id), module, module.exports); return module.exports;
}
const row = (turnId, item = { type: "assistant_message", text: "Working on it" }) => ({ turnId, item });
/** An agent as the SDK's handle shows it. `agent` and `rows` can be an Error: that read fails. */
function machine({ agent = { status: "idle" }, rows = [], refuse } = {}) {
  const sent = [], reads = [], ids = [];
  const answer = value => { if (value instanceof Error) throw value; return value; };
  const send = async (text, options) => { ids.push(options.messageId); const refused = refuse?.(options.activeTurnBehavior); if (refused) throw refused; sent.push({ text, behavior: options.activeTurnBehavior }); };
  const paseo = { agents: { ref: () => ({ refresh: async () => (agent === null ? null : { agent: answer(agent) }), timeline: { refetch: async options => { reads.push(options); return { entries: answer(rows) }; } }, send }) } };
  return { paseo, sent, reads, ids, sendMessage: async (_id, text, options) => { await send(text, options); return { deliveryStatus: "queued" }; } };
}
const running = { status: "running", activeTurn: { turnId: "t-2" } };
const SENTENCE = new Error("Update the Paseo host to queue a message behind a running turn without an agent sender.");
const SCHEMA = Object.assign(new Error('[{"code":"invalid_value","values":["interrupt","steer"],"path":["activeTurnBehavior"]}]'), { name: "ZodError" });
const { sendToExisting } = await load("server/send-message.ts");

test("a message never replaces a turn: it queues unless the running turn already shows something", async () => {
  for (const [name, state, text, want] of [
    ["idle", {}, "Fix it", "queue"],
    ["still loading", { agent: { status: "initializing" } }, "Fix it", "queue"],
    ["announced, nothing recorded yet", { agent: running, rows: [row("t-1")] }, "Fix it", "queue"],
    ["a new agent's first turn, nothing recorded at all", { agent: running, rows: [] }, "Fix it", "queue"],
    ["only a plugin's own row", { agent: running, rows: [row("t-1"), row("t-2", { type: "plugin" })] }, "Fix it", "queue"],
    ["its prompt is recorded", { agent: running, rows: [row("t-2", { type: "user_message", text: "Hi" })] }, "Fix it", "steer"],
    ["at work", { agent: running, rows: [row("t-1"), row("t-2")] }, "Fix it", "steer"],
    ["a command", { agent: running, rows: [row("t-2")] }, " /review 12", "queue"],
    ["a host without turn ids", { agent: running, rows: [{ item: { type: "assistant_message" } }] }, "Fix it", "steer"],
    ["the agent can't be read", { agent: new Error("timed out") }, "Fix it", "queue"],
    ["its rows can't be read", { agent: running, rows: new Error("timed out") }, "Fix it", "queue"],
  ]) {
    const m = machine(state);
    await sendToExisting(m.paseo, m.sendMessage, "agent-1", text);
    assert.deepEqual(m.sent, [{ text, behavior: want }], name);
  }
});

test("the receipt comes back, and a client without sendMessage uses the agent's handle", async () => {
  const m = machine();
  assert.deepEqual(await sendToExisting(m.paseo, m.sendMessage, "agent-1", "Fix it"), { deliveryStatus: "queued" });
  assert.equal(await sendToExisting(m.paseo, undefined, "agent-1", "Again"), undefined);
  assert.deepEqual(m.sent.map(s => s.behavior), ["queue", "queue"]);
  assert.equal(m.reads.length, 0, "an idle agent's timeline isn't read");
});

test("a host too old to queue: sent when the agent is free, refused in plain words when it's busy", async () => {
  for (const error of [SENTENCE, SCHEMA]) {
    const refuse = behavior => (behavior === "queue" ? error : null);
    const free = machine({ refuse });
    await sendToExisting(free.paseo, free.sendMessage, "agent-1", "Fix it");
    assert.deepEqual(free.sent.map(s => s.behavior), ["steer"]);
    for (const agent of [running, { status: "initializing" }, new Error("timed out")]) {
      const busy = machine({ agent, refuse });
      await assert.rejects(sendToExisting(busy.paseo, busy.sendMessage, "agent-1", "Fix it"), /busy.*wasn't sent.*0\.18\.2/);
      assert.equal(busy.sent.length, 0);
    }
  }
  const other = machine({ refuse: () => new Error("Agent not found") });
  await assert.rejects(sendToExisting(other.paseo, other.sendMessage, "agent-1", "Fix it"), /Agent not found/);
});

test("a person's own message says so in its id, and a second try keeps the id (says-who-wrote-it)", async () => {
  const m = machine({ refuse: behavior => (behavior === "queue" ? SENTENCE : null) });
  await sendToExisting(m.paseo, m.sendMessage, "agent-1", "Fix it", { byPerson: true });
  assert.match(m.ids[0], /^by-person:[0-9a-f-]{36}$/);
  assert.deepEqual(m.ids, [m.ids[0], m.ids[0]]);
  await sendToExisting(m.paseo, undefined, "agent-1", "Fix it", { byPerson: true });
  assert.match(m.ids[2], /^by-person:/, "the agent's handle gets it too");
  assert.notEqual(m.ids[2], m.ids[0]);
  const plain = machine();
  await sendToExisting(plain.paseo, plain.sendMessage, "agent-1", "Fix it");
  assert.deepEqual(plain.ids, [undefined]);
});

test("a Slack send to an existing agent follows the same rule", async () => {
  for (const [state, want] of [[{ agent: running, rows: [row("t-1")] }, "queue"], [{ agent: running, rows: [row("t-2")] }, "steer"]]) {
    const m = machine(state);
    const recorded = [];
    const slack = await load("server/slack/send.ts", {
      "../daemon": { withPaseo: f => f(m.paseo, m.sendMessage), requireServerId: async () => "server", invokePlugin: async () => null },
      "../send": { isDryRun: () => false },
      "../settings": { settings: { read: async () => ({ slack: { ownerName: "alice", postHint: null, defaultProjectId: null } }), recordSend: async s => { recorded.push(s); } } },
      "../resolve": {},
    });
    const live = { id: "agent-1", title: "Main", status: "running", labels: {}, archivedAt: null, workspaceId: "w-1" };
    const refresh = m.paseo.agents.ref; m.paseo.agents.ref = id => { const h = refresh(id); return { ...h, refresh: async () => ({ agent: { ...live, ...state.agent } }) }; };
    await slack.sendSlackToPaseo({ target: "agent-1", projectId: null, instruction: "Look into this", replyMode: "none", permalink: null, ref: { channelId: "C0EXAMPLE", channelName: "acme-ops", ts: "1.2", text: "It broke", files: [] } });
    assert.equal(m.sent[0].behavior, want);
    assert.deepEqual(m.ids, [undefined], "it quotes someone else's message, so it isn't marked as the person's own words");
    assert.equal(recorded[0].outcome, "ok");
  }
});
