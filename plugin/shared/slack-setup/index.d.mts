// Vendored from paseo-plugin-kit v0.5.1-beta.4.2 (slack-setup/index.d.mts). Do not edit; change the kit and run `paseo-kit vendor slack-setup <dir>`.
/** Slack's limits on names in an app manifest, in characters. */
export declare const SLACK_LIMITS: { readonly appName: 35; readonly botDisplayName: 80; readonly shortcutName: 24 };
/** Slack's "create an app" page with `manifest` filled in. */
export declare function createAppUrl(manifest: object): string;
/** A name as typed, tidied to one line with nothing a link can't hold. */
export declare function cleanName(name: string | null | undefined): string;
/** What of a person's name Slack takes (plain letters, digits, space, dot, dash, underscore); "" for nothing. */
export declare function slackName(name: string | null | undefined): string;
/** "Product (name)", the name cut so all of it fits in `limit`; just the product when there is no name Slack takes. */
export declare function ownedName(product: string, name: string | null | undefined, limit: number): string;
/** The line under the name field when the app won't be called exactly what was typed, or null. */
export declare function nameNote(product: string, name: string | null | undefined): string | null;
/** What to ask when Create is pressed and `slackName` is "" (`back` is the default). Never for an app that exists. */
export declare function noNameAsk(product: string): { title: string; why: string; back: string; create: string };
export type SlackTokenKind = "app" | "bot" | "user" | "config" | "unknown";
/** What was pasted. `token` is null for "unknown"; `appId` only from an app-level token that carries one. */
export declare function readToken(text: string): { kind: SlackTokenKind; token: string | null; appId: string | null };
/** The app's own pages, or the list of the person's apps while its id isn't known. */
export declare function appPages(appId: string | null | undefined): { appLevelTokens: string; oauth: string; install: string; appHome: string };
/** Slack's error code in plain words. Never repeats a code it doesn't know, a token or anything pasted. */
export declare function explainSlackError(code: string, tokenKind: "app" | "bot"): { problem: string; fix: string };
