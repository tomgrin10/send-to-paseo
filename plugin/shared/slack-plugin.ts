import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * Paseo for Slack (plugin id `slack`) holds one Slack app for several plugins. When it's there and the person chose Send
 * to Paseo for the message menu, Slack's events come from it and the pop-ups go through it, so Send to Paseo needs no app
 * of its own. The contract is that plugin's (`docs/contract.md` there); this is the part used here. Optional, always.
 */
export const SLACK_PLUGIN = "slack";
export const MENU_RPC = "send-to-paseo.slack.menu";

/** What Paseo for Slack passes on: Slack's payload as it came, from the person it belongs to. Answered within 2 s. */
export const slackMenu = defineRpc({
  name: MENU_RPC,
  input: z.object({
    v: z.literal(1),
    app: z.string(),
    person: z.object({ id: z.string().min(1), user: z.string().min(1), team: z.string() }),
    payload: z.record(z.string(), z.unknown()),
  }),
  output: z.object({ ack: z.record(z.string(), z.unknown()).optional() }),
});
export type SlackMenuCall = z.infer<typeof slackMenu.input>;

/** Paseo for Slack was installed after this plugin started: offer the menu again. */
export const slackOffer = defineRpc({ name: "send-to-paseo.slack.offer", input: z.object({ v: z.literal(1) }), output: z.object({}) });

/** `slack.status`, as far as it matters here. */
export const pluginStatusSchema = z.object({ connected: z.boolean(), state: z.string(), app: z.string().nullable(), scopes: z.array(z.string()), menu: z.string().nullable() });
export type PluginStatus = z.infer<typeof pluginStatusSchema>;
export const pluginViewSchema = z.object({ ok: z.boolean(), permalink: z.string().nullable().optional(), refused: z.object({ code: z.string() }).optional() });

/**
 * How the menu goes through Paseo for Slack. Null: that plugin isn't there. `unknown`: it didn't answer, which is never
 * "not there".
 */
export const SlackViaSchema = z.enum(["works", "permission", "not-connected", "not-chosen", "not-set-up", "unknown"]);
export type SlackVia = z.infer<typeof SlackViaSchema>;

export function viaOf(status: PluginStatus): SlackVia {
  if (!status.connected) return "not-set-up";
  if (status.menu !== "send-to-paseo") return "not-chosen";
  // An empty list means Slack hasn't said yet, and with a team's app behind a relay it never does: nothing is known to be missing.
  if (status.scopes.length > 0 && !status.scopes.includes("commands")) return "permission";
  return status.state === "connected" ? "works" : "not-connected";
}

/** The person chose Send to Paseo for the menu there, whether it works right now or not. */
export const menuThere = (via: SlackVia | null): boolean => via === "works" || via === "permission" || via === "not-connected";
