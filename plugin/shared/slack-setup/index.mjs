// Vendored from paseo-plugin-kit v0.5.1-beta.4.2 (slack-setup/index.mjs). Do not edit; change the kit and run `paseo-kit vendor slack-setup <dir>`.
/**
 * The pure parts of setting up a Slack app: the link that creates it, a name that fits, which token was pasted, the
 * app's own pages, and Slack's error codes in plain words. No imports, nothing calls Slack, and no text here ever
 * holds what was pasted. Each plugin keeps its own manifest, screen, storage and Slack calls.
 */

/** Slack's limits, in characters (docs.slack.dev/reference/app-manifest, read 2026-12-22). */
export const SLACK_LIMITS = Object.freeze({ appName: 35, botDisplayName: 80, shortcutName: 24 });

const APPS = "https://api.slack.com/apps";

/** Slack's "create an app" page with `manifest` filled in. Quotes and brackets are encoded too, so the link survives being pasted into Markdown. */
export function createAppUrl(manifest) {
  const json = encodeURIComponent(JSON.stringify(manifest)).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${APPS}?new_app=1&manifest_json=${json}`;
}

/** A name as typed, tidied: one line, single spaces, composed accents, no broken half of a character. */
export function cleanName(name) {
  return String(name ?? "").replace(/[\ud800-\udfff]/gu, "").replace(/[\u202a-\u202e\u2066-\u2069]/g, "").replace(/[\x00-\x1f\x7f-\x9f\s]+/g, " ").trim().normalize("NFC");
}

/** Letters that don't come apart into a plain letter and an accent. */
const PLAIN = { "\u00c6": "AE", "\u00e6": "ae", "\u00d8": "O", "\u00f8": "o", "\u00df": "ss", "\u00d0": "D", "\u00f0": "d", "\u00de": "Th", "\u00fe": "th", "\u0110": "D", "\u0111": "d", "\u0131": "i", "\u0141": "L", "\u0142": "l", "\u0152": "OE", "\u0153": "oe" };

/**
 * What of a person's name an app can be called in Slack, or "" for nothing. Slack makes the bot's username out of its
 * display name and refuses the whole manifest when it can't ("The display_name cannot be converted to a username"): a
 * middle dot is enough, and so are names in other alphabets. Its reference (docs.slack.dev/reference/app-manifest, read
 * 2026-12-28) lists no characters for the app's and the shortcut's names, so all three get the ones known to work:
 * letters a to z, digits, space, dot, dash and underscore. Accents become their plain letters, the rest goes.
 */
export function slackName(name) {
  const plain = cleanName(name).replace(/[\u00c6-\u0153]/g, c => PLAIN[c] ?? c).normalize("NFD")
    .replace(/['`\u0300-\u036f\u02bc\u2018\u2019\u200b-\u200f\u2060\ufeff]/g, "").replace(/[^A-Za-z0-9._-]+/g, " ").trim();
  return /[A-Za-z0-9]/.test(plain) ? plain : "";
}

/** "Product (name)" in at most `limit` characters: the name is cut, never the bracket. Just the product when there is no name Slack takes. */
export function ownedName(product, name, limit) {
  const owner = slackName(name).slice(0, Math.max(0, limit - product.length - 3)).trim();
  return owner ? `${product} (${owner})` : product;
}

/** The line under the name field when the app won't be called exactly what was typed; null when it will, or nothing was typed. */
export function nameNote(product, name) {
  const typed = cleanName(name), shown = ownedName(product, name, SLACK_LIMITS.appName);
  if (!typed || shown === `${product} (${typed})`) return null;
  return shown === product ? `Slack only takes names in English letters, so the app would be called just ${product}.` : `In Slack it will be called ${shown}.`;
}

/** What to ask, in the page, when Create is pressed and `slackName` is "". Only for an app that isn't made yet; `back` is the default. */
export function noNameAsk(product) {
  return {
    title: "Create it without a name?",
    why: `Everyone in your Slack workspace sees this app. When a teammate makes one too, two apps called just "${product}" look the same, and it's easy to pick the wrong one.`,
    back: "Add a name",
    create: "Create without a name",
  };
}

/** An app-level token carries its app's id: xapp-1-A0EXAMPLE1-... */
const APP_IN_TOKEN = /^xapp-\d+-(A[A-Z0-9]{6,20})-/;

/** What was pasted, by its prefix alone (Slack says whether it works). `token` is null when it is no Slack token. */
export function readToken(text) {
  const token = String(text ?? "").replace(/[\u200b-\u200d\u2060\ufeff]/g, "").trim().replace(/^(["'`])(.*)\1$/, "$2").trim();
  const kind = /^xapp-[A-Za-z0-9-]+$/.test(token) ? "app"
    : /^xoxb-[A-Za-z0-9-]+$/.test(token) ? "bot"
      : /^xoxp-[A-Za-z0-9-]+$/.test(token) ? "user"
        : /^xoxe[.-][A-Za-z0-9.-]+$/.test(token) ? "config" : "unknown";
  return { kind, token: kind === "unknown" ? null : token, appId: kind === "app" ? APP_IN_TOKEN.exec(token)?.[1] ?? null : null };
}

/** The app's own pages; the list of the person's apps while its id isn't known. */
export function appPages(appId) {
  const at = typeof appId === "string" && /^A[A-Z0-9]{6,20}$/.test(appId) ? page => `${APPS}/${appId}/${page}` : () => APPS;
  return { appLevelTokens: at("general"), oauth: at("oauth"), install: at("install-on-team"), appHome: at("app-home") };
}

const FIND = {
  app: "Copy the App-level token (it starts with xapp-) from Basic Information → App-Level Tokens.",
  bot: "Copy the Bot User OAuth Token (it starts with xoxb-) from Install App.",
};
const AGAIN = "Wait a moment, then try again.";

/**
 * Slack's error code in plain words: what is wrong and how to fix it. `tokenKind` is the box it was for, "app" or
 * "bot". Four codes are ours: "user_token", "config_token" and "not_a_token" (what readToken saw), and "network".
 * A code this doesn't know gets a general answer that never repeats it.
 */
export function explainSlackError(code, tokenKind) {
  const app = tokenKind === "app", find = app ? FIND.app : FIND.bot;
  switch (code) {
    case "user_token": return { problem: "That's a user token (xoxp-).", fix: find };
    case "config_token": return { problem: "That's a configuration token (xoxe-).", fix: find };
    case "not_a_token": return { problem: "That isn't a Slack token.", fix: find };
    case "not_allowed_token_type": return { problem: "That's the wrong kind of token.", fix: find };
    case "invalid_auth": case "not_authed": return { problem: "Slack doesn't know this token.", fix: `It may be cut short. ${find}` };
    case "token_revoked": case "token_expired": return { problem: "This token no longer works.", fix: app ? "Make a new one under Basic Information → App-Level Tokens." : "Under Install App, install it again, then copy the new Bot User OAuth Token." };
    case "account_inactive": return { problem: "The app was removed from the workspace.", fix: "Under Install App, install it again, then copy the new Bot User OAuth Token." };
    case "missing_scope": case "no_permission": return app
      ? { problem: "This token is missing the connections:write permission.", fix: "Make a new App-level token and add connections:write to it." }
      : { problem: "The app is missing a permission.", fix: "Add the missing scopes under OAuth & Permissions, install it again under Install App, then copy the new token." };
    case "access_denied": case "team_access_not_granted": case "app_not_approved": case "admin_approval_required": return { problem: "Your workspace hasn't approved the app.", fix: "Ask a workspace admin to approve it, then try again." };
    case "ratelimited": case "rate_limited": return { problem: "Slack is limiting requests.", fix: AGAIN };
    case "internal_error": case "fatal_error": case "service_unavailable": case "request_timeout": return { problem: "Slack is having trouble.", fix: AGAIN };
    case "network": return { problem: "Couldn't reach Slack.", fix: "Check this machine's connection, then try again." };
    default: return { problem: "Slack refused this token.", fix: find };
  }
}
