// attention-works-without-follow-up: a failed send goes to Follow-up's Needs you, and only when Follow-up takes it does
// the sidebar drop its red "last send failed" dot. Follow-up missing, too old, slow or unreachable: the dot shows as always.
import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
async function load(path) {
  const b = await build({ entryPoints: [path], bundle: true, write: false, platform: "node", format: "cjs", packages: "external" });
  const module = { exports: {} }; new Function("require", "module", "exports", b.outputFiles[0].text)(require, module, module.exports); return module.exports;
}
const m = await load("server/attention.ts");
const { summaryAttention } = await load("shared/summary.ts");

const send = (patch = {}) => ({ id: "s1", at: "2026-01-01T00:00:00Z", prLabel: "example/app#12", prUrl: "https://github.com/example/app/pull/12", workspaceLabel: "app", branch: "feature",
  agentId: null, deepLink: null, title: "Invented PR", provider: "claude", modeId: null, workspaceCreated: false, dryRun: false, outcome: "failed", error: "Paseo refused the workspace", ...patch });
const settle = (ms = 40) => new Promise(r => setTimeout(r, ms));

function followUp(kind, sent = []) {
  let connects = 0;
  const invoke = async (plugin, method, input) => {
    connects += 1;
    if (kind === "unreachable") throw Object.assign(new Error("no connection"), { code: "plugin_unreachable" });
    sent.push(input);
    if (kind === "absent") throw new Error(`Plugin is not available: ${plugin}`);
    if (kind === "too-old") throw new Error(`Plugin ${plugin} does not contribute RPC ${method}`);
    if (kind === "slow") return new Promise(r => setTimeout(() => r({ accepted: 0 }), 3000).unref());
    return { accepted: input.items.length, expiresAt: "2026-01-01T01:00:00Z" };
  };
  return { invoke, sent, connects: () => connects };
}
const dot = (lastSendFailed) => summaryAttention({ state: "running", paired: true, lastSendAt: "2026-01-01T00:00:00Z", lastSendFailed });

test("only the last send, and only when it failed, is an item", () => {
  assert.deepEqual(m.sendAttentionItems([send({ outcome: "ok", error: null }), send({ id: "s0" })]), []);
  const [item] = m.sendAttentionItems([send()]);
  assert.deepEqual(item, { key: "send:s1", title: "A PR couldn't be sent to Paseo", detail: "example/app#12: Paseo refused the workspace", severity: "warning" });
});

test("a history with no failure never calls Follow-up", async () => {
  const f = followUp("present");
  const a = m.sendAttention(f.invoke);
  a.observe([send({ outcome: "ok", error: null })]);
  await settle();
  assert.equal(f.connects(), 0);
  a.stop();
});

test("with Follow-up: sent, taken, and the red dot goes; the next good send clears both", async () => {
  const f = followUp("present");
  const a = m.sendAttention(f.invoke);
  const recent = [send()];
  assert.equal(a.dotForLastSend(recent), true, "before Follow-up answers the dot shows");
  a.observe(recent);
  await settle();
  assert.deepEqual(f.sent.at(-1), { source: "send-to-paseo", ttlMs: m.ATTENTION_TTL_MS, items: m.sendAttentionItems(recent) });
  assert.equal(a.dotForLastSend(recent), false);
  assert.equal(dot(a.dotForLastSend(recent)), null, "the sidebar row is quiet");
  const next = [send({ id: "s2", outcome: "ok", error: null }), ...recent];
  a.observe(next);
  await settle();
  assert.deepEqual(f.sent.at(-1).items, []);
  assert.equal(a.dotForLastSend(next), false);
  a.stop();
});

for (const kind of ["absent", "too-old", "slow", "unreachable"]) {
  test(`Follow-up ${kind}: the red dot shows exactly as before`, async () => {
    const f = followUp(kind);
    const a = m.sendAttention(f.invoke, undefined);
    const recent = [send()];
    a.observe(recent);
    await settle(kind === "slow" ? 2200 : 40);
    assert.equal(a.reporter.taken().size, 0);
    assert.equal(a.dotForLastSend(recent), true);
    assert.deepEqual(dot(a.dotForLastSend(recent)), { tone: "danger", label: "The last send failed" });
    a.stop();
  });
}
