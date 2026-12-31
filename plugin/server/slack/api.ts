/**
 * The three Slack Web API calls the shortcut needs, with the bot token: `views.open`, `views.update` and
 * `chat.getPermalink`. All are covered by the `commands` scope (getPermalink needs none). The token is never logged
 * and never part of a thrown message.
 */

export interface SlackApi {
  openView(triggerId: string, view: Record<string, unknown>): Promise<void>;
  updateView(viewId: string, view: Record<string, unknown>, hash?: string): Promise<void>;
  /** Null when Slack won't say (deleted message, no access, network): the prompt simply has no Permalink line. */
  permalink(channelId: string, ts: string): Promise<string | null>;
}

const TIMEOUT_MS = 8_000;

export class SlackApiError extends Error {
  constructor(readonly method: string, readonly code: string) {
    super(`Slack ${method} failed: ${code}`);
  }
}

export function slackApi(fetcher: typeof fetch, botToken: string): SlackApi {
  async function call(method: string, body: Record<string, unknown>, form = false): Promise<Record<string, unknown>> {
    const response = await fetcher(`https://slack.com/api/${method}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${botToken}`,
        "content-type": form ? "application/x-www-form-urlencoded" : "application/json; charset=utf-8",
      },
      body: form
        ? new URLSearchParams(Object.entries(body).map(([key, value]) => [key, String(value)])).toString()
        : JSON.stringify(body),
      signal: timeoutSignal(TIMEOUT_MS),
    });
    const json = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (json.ok !== true) throw new SlackApiError(method, typeof json.error === "string" ? json.error : `HTTP ${response.status}`);
    return json;
  }
  return {
    async openView(triggerId, view) {
      await call("views.open", { trigger_id: triggerId, view });
    },
    async updateView(viewId, view, hash) {
      await call("views.update", { view_id: viewId, view, ...(hash === undefined ? {} : { hash }) });
    },
    async permalink(channelId, ts) {
      try {
        const json = await call("chat.getPermalink", { channel: channelId, message_ts: ts }, true);
        return typeof json.permalink === "string" ? json.permalink : null;
      } catch {
        return null;
      }
    },
  };
}

/** `AbortSignal.timeout`, which this package's TypeScript lib doesn't declare. */
function timeoutSignal(ms: number): AbortSignal {
  return (AbortSignal as unknown as { timeout(ms: number): AbortSignal }).timeout(ms);
}
