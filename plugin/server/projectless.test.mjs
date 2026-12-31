// a-workspace-needs-no-project (AGENTS.md): since Paseo 0.22 a workspace can have no project. Paseo hides it, and its
// agents, from a client that doesn't say it can take one; the fake below does the same, and refuses a null project key.
import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { createRequire } from "node:module";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const realRequire = createRequire(import.meta.url);

// A Paseo home of its own, with the server id agent links need and an address nothing listens on: never the machine's Paseo.
const home = mkdtempSync(join(tmpdir(), "stp-projectless-"));
writeFileSync(join(home, "server-id"), "srv_fixture\n");
writeFileSync(join(home, "config.json"), JSON.stringify({ daemon: { listen: "127.0.0.1:1" } }));
process.env.PASEO_HOME = home;
for (const name of ["PASEO_DAEMON_URL", "PASEO_LISTEN", "PASEO_HOST", "PASEO_PORT", "PASEO_PASSWORD"]) delete process.env[name];
test.after(() => rmSync(home, { recursive: true, force: true }));

const page = entries => ({ entries, pageInfo: { hasMore: false, nextCursor: null } });
const agent = (id, workspaceId) => ({ id, workspaceId, title: "Main", labels: {}, archivedAt: null, status: "idle", provider: "fixture", model: null, updatedAt: "2026-12-01T10:00:00Z", createdAt: "2026-12-01T10:00:00Z" });
const workspace = (id, name, project) => ({ id, name, projectId: project, projectDisplayName: project === null ? null : "billing-service", projectCustomName: null, projectRootPath: project === null ? null : "/fixture/app", projectKind: project === null ? null : "git", workspaceDirectory: `/fixture/${id}`, workspaceKind: "checkout", archivingAt: null, gitRuntime: { currentBranch: "feature" } });

function paseoHost({ owner = null } = {}) {
  const project = { projectId: "remote:github.com/example/app", projectDisplayName: "app", projectRootPath: "/fixture/app", projectKind: "git" };
  const workspaces = [workspace("w-app", "App work", project.projectId), workspace("w-loose", "Loose notes", null), workspace("w-empty", "Empty one", null)];
  const agents = [agent("a-app", "w-app"), agent("a-loose", "w-loose")];
  const sent = [], started = [];
  class Client {
    constructor(options) { this.sees = options.capabilities?.projectless_workspaces === true; }
    async connect() {} async close() {}
    getConnectionState() { return { status: "connected" }; }
    subscribeConnectionStatus() { return () => {}; }
    async sendMessage(id) { sent.push(id); }
    async invokePluginRpc(_plugin, method) { if (method === "follow.pr-owner") return { owner }; throw new Error("not installed"); }
  }
  const createPaseoApi = client => {
    const shown = workspaces.filter(w => client.sees || w.projectId !== null);
    const mine = agents.filter(a => shown.some(w => w.id === a.workspaceId));
    return {
      dispose: async () => {},
      projects: { list: async () => ({ projects: [project] }) },
      workspaces: {
        list: async () => page(shown),
        ref: w => { const id = w.id ?? w; return { refresh: async () => shown.find(x => x.id === id) ?? null, agents: { create: async () => { if (!shown.some(x => x.id === id)) throw new Error("no available directory"); started.push(id); return { id: "a-new" }; } } }; },
      },
      agents: {
        list: async ({ filter }) => {
          for (const key of filter.projectKeys ?? []) if (typeof key !== "string") throw new Error("invalid projectKeys");
          return page(mine.filter(a => !filter.projectKeys || filter.projectKeys.includes(workspaces.find(w => w.id === a.workspaceId).projectId)).map(a => ({ agent: a, project: null })));
        },
        ref: a => { const id = a.id ?? a; return { refresh: async () => { const found = mine.find(x => x.id === id); return found ? { agent: found, project: null } : null; } }; },
      },
    };
  };
  return { sent, started, modules: { "@getpaseo/client": { createPaseoApi }, "@getpaseo/client/internal/daemon-client": { DaemonClient: Client } } };
}

async function load(host) {
  const stubs = {
    "daemon-password": { resolveDaemonPassword: async () => undefined },
    gh: { ...Object.fromEntries(["lookupPr"].map(k => [k, async () => ({ pr: { number: 7, title: "Fixture", headBranch: "other", baseBranch: "main", state: "OPEN", url: "https://github.com/example/app/pull/7" }, outage: null })])) },
    settings: { settings: { read: async () => ({ agentDispatch: "main", slack: { ownerName: "alice", postHint: null, defaultProjectId: null } }), recordSend: async () => {} } },
  };
  const b = await build({
    stdin: { contents: `export * from "./server/daemon.ts"; export { slackTargets, sendSlackToPaseo } from "./server/slack/send.ts"; export { handleSend } from "./server/send.ts"; export { offeredWorkspaces } from "./server/resolve.ts";`, resolveDir: process.cwd(), loader: "ts" },
    bundle: true, write: false, platform: "node", format: "cjs", packages: "external",
    plugins: [{ name: "fixture", setup(x) { x.onResolve({ filter: /^\./ }, args => { const name = args.path.split("/").at(-1); return Object.hasOwn(stubs, name) ? { path: "fixture:" + name, external: true } : undefined; }); } }],
  });
  const module = { exports: {} };
  const require = id => host.modules[id] ?? (id.startsWith("fixture:") ? stubs[id.slice(8)] : realRequire(id));
  new Function("require", "module", "exports", b.outputFiles[0].text)(require, module, module.exports);
  return module.exports;
}
const slack = target => ({ target, projectId: null, instruction: "Look into this", replyMode: "none", permalink: null, ref: { channelId: "C0EXAMPLE", channelName: "acme-ops", ts: "1.2", text: "It broke", files: [] } });

test("Slack lists workspaces without a project, and sends to their agent", async () => {
  const host = paseoHost(); const m = await load(host);
  try {
    let options; await m.slackTargets(o => { options = o; });
    const rows = [...options.targets.rows.values()].map(r => [r.label, r.value, r.detail]);
    assert.deepEqual(rows, [["App work", "a-app", "Main"], ["Loose notes", "a-loose", "Main"], ["Empty one", "workspace:w-empty", "No agent yet: starts one here"]]);
    await m.sendSlackToPaseo(slack("a-loose"));
    await m.sendSlackToPaseo(slack("workspace:w-loose"));
    assert.deepEqual(host.sent, ["a-loose", "a-loose"]);
  } finally { await m.closeDaemon(); }
});

test("a pull request offers the Follow-up owner's workspace without a project, and no other one", async () => {
  const all = [workspace("w-app", "App work", "p"), workspace("w-loose", "Loose notes", null), workspace("w-empty", "Empty one", null), { ...workspace("w-old", "Old", null), archivingAt: "2026-12-01T10:00:00Z" }];
  const m = await load(paseoHost());
  assert.deepEqual(m.offeredWorkspaces(all, "p", undefined).map(w => w.id), ["w-app"]);
  assert.deepEqual(m.offeredWorkspaces(all, "p", "w-loose").map(w => w.id), ["w-app", "w-loose"]);
  assert.deepEqual(m.offeredWorkspaces(all, "p", "w-old").map(w => w.id), ["w-app"]);
});

test("a pull request goes to the agent of a workspace without a project", async () => {
  const host = paseoHost({ owner: { workspaceId: "w-loose", agentId: "a-loose" } }); const m = await load(host);
  try {
    const reply = await m.handleSend({ forge: "github", owner: "example", repo: "app", number: 7, prompt: "Fix it", target: { kind: "existing", workspaceId: "w-loose" }, agentDispatch: "main", followUpAgentId: "a-loose" });
    assert.equal(reply.agentId, "a-loose");
    assert.deepEqual(host.sent, ["a-loose"]);
  } finally { await m.closeDaemon(); }
});
