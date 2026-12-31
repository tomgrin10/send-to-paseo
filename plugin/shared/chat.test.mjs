// node --test --experimental-strip-types shared/chat.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { composePrompt } from "./contracts.ts";
import { bridgeToolRow, isBridgeStatusTool, personWords, provenance, ProvenanceSchema } from "./chat.ts";
import { routeLine } from "./route.ts";
import { lead, destination } from "./overview.ts";
import { summaryAttention } from "./summary.ts";
import { slackProvenance } from "./slack-card.ts";

const ref = { forge: "github", owner: "acme", repo: "billing-service", number: 421 };
const pr = { number: 421, title: "Show retry history", headBranch: "feat/retry-history", baseBranch: "feat/invoice-retries", url: "https://github.com/acme/billing-service/pull/421", state: "OPEN" };
const send = (over = {}) => ({ id: "1", at: new Date().toISOString(), prLabel: "acme/billing-service#421", prUrl: pr.url, workspaceLabel: "Invoice retry backoff", branch: "feat/invoice-retries", agentId: "a1", deepLink: null, title: "PR #421 · Add a column", provider: "claude", modeId: null, workspaceCreated: false, dryRun: false, outcome: "ok", error: null, ...over });

test("the card reads back exactly what composePrompt wrote", () => {
  const text = composePrompt({ ref, pr, prompt: "Add a column.\n\nKeep it small.", pageUrl: "https://app.graphite.com/github/pr/acme/billing-service/421" });
  const card = provenance(text);
  assert.ok(card);
  assert.equal(card.repo, "acme/billing-service");
  assert.equal(card.number, 421);
  assert.equal(card.title, "Show retry history");
  assert.equal(card.head, "feat/retry-history");
  assert.equal(card.base, "feat/invoice-retries");
  assert.equal(card.site, "graphite");
  assert.equal(card.instruction, "Add a column.\n\nKeep it small.");
  assert.equal(card.branchState, null);
});

test("stack siblings, merged branches and the degraded header", () => {
  const sibling = provenance(composePrompt({ ref, pr, prompt: "x", workspaceBranch: "feat/invoice-retries", pageUrl: "https://github.com/acme/billing-service/pull/421" }));
  assert.equal(sibling?.branchState, "sibling");
  assert.equal(sibling?.workspaceBranch, "feat/invoice-retries");
  assert.equal(sibling?.site, "github");
  const merged = provenance(composePrompt({ ref, pr, prompt: "x", workspaceBranch: "old", workspaceBranchState: "merged" }));
  assert.equal(merged?.branchState, "merged");
  assert.equal(routeLine(merged, null).attention, true);
  const degraded = provenance(composePrompt({ ref, pr, prompt: "x", workspaceBranch: "wb", prMetadataNote: "Note: gh is missing." }));
  assert.equal(degraded?.degraded, true);
  assert.equal(degraded?.title, null);
  assert.equal(degraded?.site, null);
});

test("ordinary messages are left alone", () => {
  assert.equal(provenance("Fix the test"), null);
  assert.equal(provenance("[Sent from Graphite — github/acme/x PR #1]\nno blank line"), null);
});

test("only a pull request send a person wrote has words to edit", () => {
  const text = composePrompt({ ref, pr, prompt: "Add a column.\n\nKeep it small." });
  assert.equal(personWords({ text, clientMessageId: "by-person:1" }), "Add a column.\n\nKeep it small.");
  assert.equal(personWords({ text, clientMessageId: "0b7c" }), null, "an id that doesn't say a person wrote it");
  assert.equal(personWords({ text }), null);
  assert.equal(personWords({ text: "Fix the test", clientMessageId: "by-person:1" }), null, "drawn by Paseo, not as our card");
});

test("the card keeps the ids of its message, and history without them still draws", () => {
  const card = provenance(composePrompt({ ref, pr, prompt: "x" }));
  assert.deepEqual(ProvenanceSchema.parse({ ...card, messageId: "m1", clientMessageId: "by-person:1" }), { ...card, messageId: "m1", clientMessageId: "by-person:1" });
  assert.deepEqual(ProvenanceSchema.parse(card), card);
});

test("client/cards.ts is Edit Messages' file, unchanged", async () => {
  const file = await readFile(new URL("../client/cards.ts", import.meta.url));
  assert.equal(createHash("sha256").update(file).digest("hex"), "db2c3d4ed16bfc1c4ef1f68432dd536e7afca0bd3e0074983f4e6fea2cef1efd");
});

test("route line names workspace, branch and dispatch", () => {
  const card = provenance(composePrompt({ ref, pr, prompt: "x" }));
  assert.equal(routeLine(card, send({ dispatch: "main", title: "Main" })).text, "Invoice retry backoff · on the PR's branch · sent to this agent");
  assert.equal(routeLine(card, send({ workspaceCreated: true, dispatch: "new" })).text, "New worktree for #421 · new agent");
  assert.equal(routeLine(card, null).text, "On the PR's branch");
  assert.equal(routeLine(card, send({ workspaceLabel: "brawny-dodo" })).text, "brawny-dodo · on the PR's branch");
});

test("bridge tool rows", () => {
  assert.ok(isBridgeStatusTool("mcp__paseo__send_to_paseo_bridge_status"));
  assert.ok(isBridgeStatusTool("paseo.send_to_paseo_bridge_status"));
  assert.ok(!isBridgeStatusTool("mcp__paseo__other"));
  const ok = bridgeToolRow("completed", JSON.stringify({ state: "running", port: 7788, paired: true, dependencies: [{ name: "gh", state: "ok" }] }), null);
  assert.equal(ok.line, "Checked the Send to Paseo bridge · listening on 7788 · paired");
  assert.equal(ok.tone, "neutral");
  const warn = bridgeToolRow("completed", [{ type: "text", text: JSON.stringify({ state: "running", port: 7788, paired: false, dependencies: [{ name: "gh", state: "missing" }] }) }], null);
  assert.equal(warn.line, "Checked the Send to Paseo bridge · listening on 7788 · not paired yet · gh missing");
  assert.equal(warn.tone, "warning");
});

test("overview lead and sidebar attention", () => {
  const status = { state: "running", port: 7788, configuredPort: 7788, error: null, paired: false, tokenPreview: "ab…cd", daemon: { version: "0.15.2" } };
  assert.equal(lead(status, []).kind, "setup");
  assert.equal(lead({ ...status, paired: true }, []).text, "Paired with Chrome");
  assert.match(lead({ ...status, paired: true }, [send()]).text, /1 send today/);
  assert.equal(lead({ ...status, state: "failed", error: "EADDRINUSE" }, []).kind, "down");
  assert.equal(destination(send({ dispatch: "main", title: "Main" })), "Invoice retry backoff · messaged Main");
  assert.equal(summaryAttention({ state: "running", paired: false, lastSendAt: null, lastSendFailed: false })?.tone, "warning");
  assert.equal(summaryAttention({ state: "running", paired: true, lastSendAt: null, lastSendFailed: false }), null);
  assert.equal(summaryAttention({ state: "failed", paired: true, lastSendAt: null, lastSendFailed: false })?.tone, "danger");
});

test("failed sends name the cause and the fix", async () => {
  const { failure } = await import("./overview.ts");
  assert.match(failure(send({ outcome: "failed", prLabel: "acme/web-app#81", error: "Paseo could not create a worktree for PR #81: Unable to resolve GitHub repository for pull request checkout" })), /^Paseo couldn't check out PR #81\. Add acme\/web-app as a project in Paseo/);
  assert.equal(failure(send({ outcome: "failed", error: "Something new" })), "Something new");
});

test("old Slack messages keep their card: every shape written until 3.0.0", () => {
  const head = "[Sent from Slack — C0EXAMPLE]\nTeam: acme (T0EXAMPLE)\nChannel: #acme-ops (C0EXAMPLE)\nAuthor: bob (U0BOB)\nMessage ts: 1.2\nThread ts: 1.1\n";
  const post = "Reply: When done, post your answer in that thread with your Slack send tool (slack_send_message, channel C0EXAMPLE, thread_ts 1.1). If you can't post, say so in your final message.\n";
  const draft = "Reply: When done, put your answer as a Slack draft in that thread with the acme CLI (channel C0EXAMPLE, thread_ts 1.1). Don't send it.\n", none = "Reply: Don't post in Slack.\n";
  const link = "Permalink: https://acme.slack.com/archives/C0EXAMPLE/p12\nFiles: log.txt\n", named = "\n\nInstructions from alice (who sent this to Paseo):\nDo it\nand reply";
  for (const [text, mode, message, instruction, sender, permalink] of [
    [`${head}${link}${post}Message from bob in #acme-ops:\n> The build broke\n>\n> Look?${named}`, "post", "The build broke\n\nLook?", "Do it\nand reply", "alice", "https://acme.slack.com/archives/C0EXAMPLE/p12"],
    [`${head}${draft}Message from bob in #acme-ops:\n> hi\n\nInstructions from the person who sent this:\nDo it`, "draft", "hi", "Do it", null, null],
    [`${head}${none}Note: the message below is from bob (U0BOB), not from the person who sent it to you.\nMessage:\n> hi\n\nDo it`, "none", "hi", "Do it", null, null],
    [`${head}${none}Message:\n> hi\n\nDo it`, "none", "hi", "Do it", null, null],
  ]) {
    const card = slackProvenance(text);
    assert.deepEqual([card.replyMode, card.message, card.instruction, card.senderName, card.permalink], [mode, message, instruction, sender, permalink]);
    assert.deepEqual([card.authorName, card.channelName, card.teamName, card.threadTs], ["bob", "#acme-ops", "acme", "1.1"]);
    assert.equal(provenance(text), null, "never the pull request card too");
  }
  const ids = slackProvenance("[Sent from Slack — C0EXAMPLE]\nTeam: T0EXAMPLE\nChannel: C0EXAMPLE\nAuthor: U0BOB\nMessage ts: 1.2\nThread ts: 1.2\nReply: Don't post in Slack.\nMessage:\n> hi\n\nDo it");
  assert.deepEqual([ids.authorId, ids.authorName, ids.channelId, ids.channelName], ["U0BOB", null, "C0EXAMPLE", null]);
  assert.equal(slackProvenance("[Sent from Graphite — github/acme/app PR #12]\nPR: https://github.com/acme/app/pull/12\n\nFix it."), null);
  assert.equal(slackProvenance("just a message"), null);
});

test("the sidebar says once that Slack is gone, below a failure", () => {
  const quiet = { state: "running", paired: true, lastSendAt: null, lastSendFailed: false };
  assert.deepEqual(summaryAttention({ ...quiet, slackGone: true }), { tone: "warning", label: "Sending from Slack is gone" });
  assert.equal(summaryAttention({ ...quiet, slackGone: false }), null);
  assert.equal(summaryAttention({ ...quiet, slackGone: true, lastSendFailed: true }).tone, "danger");
});
