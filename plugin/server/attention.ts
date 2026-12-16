import { AttentionReporter } from "./call-plugin/attention";
import { pluginCaller, type CallPlugin, type InvokePluginRpc } from "./call-plugin/index";
import type { RecentSend } from "../shared/contracts";

/**
 * A failed send goes to Follow-up's Needs you when Follow-up is there (`attention-works-without-follow-up`). Only the
 * last send counts, as for the sidebar dot: the next send that works, or clearing the history, clears it.
 *
 * Only when Follow-up takes it (`ok`) does the sidebar row drop its red "last send failed" dot; the history on the
 * settings screen keeps the detail. Follow-up missing, too old, slow or unreachable: the dot shows as always.
 * No polling: the set goes when the history changes, resent every half hour (TTL 1 h) only while the failure stands.
 * Nothing is sent until the first failure.
 */
export const ATTENTION_TTL_MS = 60 * 60_000;
export const sendKey = (send: Pick<RecentSend, "id">) => `send:${send.id}`;

export function sendAttentionItems(recent: readonly RecentSend[]) {
  const last = recent[0];
  if (!last || last.outcome !== "failed") return [];
  const detail = [last.prLabel, last.error].filter(Boolean).join(": ").slice(0, 240);
  return [{
    key: sendKey(last),
    ...(last.agentId ? { agentId: last.agentId } : {}),
    title: "A PR couldn't be sent to Paseo",
    ...(detail ? { detail } : {}),
    severity: "warning" as const,
  }];
}

export function sendAttention(invoke: InvokePluginRpc, call: CallPlugin = pluginCaller(invoke), onTaken?: () => void) {
  // `onTaken`: Follow-up took or dropped the failure, so the sidebar's dot may change (the summary feed).
  const reporter = new AttentionReporter({ source: "send-to-paseo", call, ttlMs: ATTENTION_TTL_MS, onTaken: () => onTaken?.() });
  let used = false;
  return {
    reporter,
    observe(recent: readonly RecentSend[]) {
      const items = sendAttentionItems(recent);
      if (items.length === 0 && !used) return;
      used = true;
      void reporter.update(items);
    },
    /** The sidebar's red dot for the last send: off only while Follow-up shows it in Needs you. */
    dotForLastSend(recent: readonly RecentSend[]): boolean {
      const last = recent[0];
      return last?.outcome === "failed" && !reporter.taken().has(sendKey(last));
    },
    stop() { reporter.stop(); },
  };
}
