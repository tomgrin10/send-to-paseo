/**
 * The sidebar row's summary reaches the client as a server push on a host with plugin subscriptions (Paseo 0.16+), with
 * no poll RPC, also after a plugin reload; a host without them, or one that refuses the feed, keeps the 15 s reads
 * (invariant `push-before-poll`). Runs the real server feed and the real client watch over a fake host that serves
 * subscriptions the way Paseo does (ack, push, close on a worker restart).
 */
import assert from "node:assert/strict";
import { mock, test } from "node:test";

import { watchSummary } from "./client/feed.ts";
import { ValueFeed, serveFeed } from "./server/feed.ts";
import { getSummary, summaryFeed } from "./shared/contracts.ts";

const settle = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
const contracts = { read: getSummary, feed: summaryFeed };
const summaryOf = (state) => ({ ...state });

function fakeHost(o) {
  const handlers = new Map();
  const open = new Set();
  const rpcCalls = [];
  const server = { handle(contract, handler) { handlers.set(contract.name, handler); } };
  const client = { rpc: async (contract, input) => { rpcCalls.push(contract.name); return o.rpc(input); } };
  if (o.subscriptions !== false) client.subscribe = (contract, input, onEvent, options) => {
    const abort = new AbortController();
    const entry = { abort, onClosed: options?.onClosed };
    const handler = handlers.get(contract.name);
    let ready;
    if (handler === undefined) { ready = Promise.reject(new Error(`unknown subscription ${contract.name}`)); ready.catch(() => undefined); }
    else {
      open.add(entry);
      handler(input, { push: async (event) => { if (!abort.signal.aborted) onEvent(event); }, signal: abort.signal });
      ready = Promise.resolve();
    }
    return Object.assign(() => { open.delete(entry); abort.abort(); }, { ready });
  };
  return {
    server, client, rpcCalls,
    get open() { return open.size; },
    /** A plugin reload: every open subscription closes, and the new worker serves again. */
    restart(serve) {
      handlers.clear();
      for (const entry of [...open]) { open.delete(entry); entry.abort.abort(); entry.onClosed?.(); }
      serve();
    },
  };
}

test("sidebar summary: a change is pushed with no poll RPC, also after a plugin reload", async (t) => {
  mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  t.after(() => mock.timers.reset());
  const state = { state: "running", paired: false, lastSendAt: null, lastSendFailed: false };
  const host = fakeHost({ rpc: () => summaryOf(state) });
  let feed;
  const serve = () => {
    feed = new ValueFeed(async () => summaryOf(state));
    serveFeed(host.server, summaryFeed, feed, async (input) => assert.equal(input.serverId, "server-a"));
  };
  serve();
  const seen = [];
  const stop = watchSummary(host.client, contracts, "server-a", (value) => seen.push(value));
  t.after(stop);
  await settle();
  assert.equal(host.open, 1, "subscribed");
  const reads = host.rpcCalls.length;
  assert.ok(reads <= 1, "one read at most, before the feed is acknowledged");
  assert.equal(seen.at(-1).paired, false);

  state.paired = true;
  await feed.changed(); // the server hears a save
  await settle();
  assert.equal(seen.at(-1).paired, true, "the change shows at once");
  for (let i = 0; i < 20; i++) { mock.timers.tick(15_000); await settle(); } // 5 minutes
  assert.equal(host.rpcCalls.length, reads, "no poll while the feed is open");

  host.restart(serve);
  await settle();
  const afterClose = host.rpcCalls.length;
  assert.equal(afterClose, reads + 1, "one read when the feed drops");
  mock.timers.tick(1_000); // the first retry
  await settle();
  assert.equal(host.open, 1, "subscribed again to the new worker");
  state.lastSendFailed = true;
  await feed.changed();
  await settle();
  assert.equal(seen.at(-1).lastSendFailed, true, "pushed after the reload too");
  for (let i = 0; i < 20; i++) { mock.timers.tick(15_000); await settle(); }
  assert.equal(host.rpcCalls.length, afterClose, "and still no poll");

  stop();
  await settle();
  assert.equal(host.open, 0, "closing the row ends the subscription");
  assert.equal(feed.size, 0, "and the server forgets it");
});

test("sidebar summary: with no subscriptions, or a feed the host refuses, the 15 s reads still run", async (t) => {
  t.after(() => mock.timers.reset());
  for (const subscriptions of [false, true]) {
    mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    const state = { state: "running", paired: true, lastSendAt: null, lastSendFailed: false };
    // `true` with nothing served: a host whose worker doesn't know the feed refuses it.
    const host = fakeHost({ subscriptions, rpc: () => summaryOf(state) });
    const seen = [];
    const stop = watchSummary(host.client, contracts, "server-a", (value) => seen.push(value));
    await settle();
    const first = host.rpcCalls.length;
    state.state = "failed";
    mock.timers.tick(15_000);
    await settle();
    assert.equal(host.rpcCalls.length, first + 1, `read (subscriptions: ${subscriptions})`);
    assert.equal(seen.at(-1).state, "failed");
    for (let i = 0; i < 12; i++) { mock.timers.tick(15_000); await settle(); }
    assert.ok(host.rpcCalls.length >= first + 13, "every 15 s");
    assert.ok(host.rpcCalls.every((name) => name === getSummary.name));
    stop();
    mock.timers.reset();
  }
});

test("summary feed: pushes only a changed value, and a refused subscriber gets nothing", async () => {
  let value = { state: "running" };
  const feed = new ValueFeed(async () => value);
  const handlers = new Map();
  serveFeed({ handle(contract, handler) { handlers.set(contract.name, handler); } }, summaryFeed, feed, async (input) => {
    if (input.serverId !== "server-a") throw new Error("another host");
  });
  const handler = handlers.get(summaryFeed.name);
  const pushed = [], refused = [];
  const abort = new AbortController();
  handler({ serverId: "server-a" }, { push: async (event) => { pushed.push(event); }, signal: abort.signal });
  handler({ serverId: "server-b" }, { push: async (event) => { refused.push(event); }, signal: new AbortController().signal });
  await settle();
  assert.deepEqual(pushed, [{ state: "running" }]);
  await feed.changed();
  assert.equal(pushed.length, 1, "an unchanged value pushes nothing");
  value = { state: "stopped" };
  await feed.changed();
  assert.deepEqual(pushed.at(-1), { state: "stopped" });
  assert.deepEqual(refused, []);
  abort.abort();
  assert.equal(feed.size, 0, "abort ends the serve");
});
