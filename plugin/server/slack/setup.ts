import { explainSlackError, readToken } from "../../shared/slack-setup/index.mjs";
import type { SlackTokenBox, SlackTokenTrouble } from "../../shared/slack";
import type { Settings } from "../settings";

/**
 * A token pasted in the Slack setup: read which kind it is (a swapped paste goes where it belongs), ask Slack whether
 * it works, and only then save it. The second good token turns Slack on. Nothing here logs, returns or throws a token,
 * and Slack's own error code goes no further than `explainSlackError`.
 */

type SlackSettings = Settings["slack"];
export interface SlackSetupDeps {
  fetch: typeof fetch;
  read(): Promise<SlackSettings>;
  save(patch: Partial<SlackSettings>): Promise<SlackSettings>;
}
export interface PasteResult {
  saved: SlackTokenBox | null;
  trouble: SlackTokenTrouble | null;
}

const TIMEOUT_MS = 8_000;
/** Slack's own trouble or ours to reach it: the token may be fine, so the box keeps it for another try. */
const TEMPORARY = new Set(["network", "ratelimited", "rate_limited", "internal_error", "fatal_error", "service_unavailable", "request_timeout"]);

export function trouble(code: string, box: SlackTokenBox): SlackTokenTrouble {
  return { box, ...explainSlackError(code, box), retry: TEMPORARY.has(code) };
}

/** Asks Slack about one token: null when it works (with the workspace's name for a bot token), else Slack's code. */
async function check(fetcher: typeof fetch, box: SlackTokenBox, token: string): Promise<{ code: string | null; team: string | null }> {
  let body: { ok?: unknown; error?: unknown; team?: unknown };
  try {
    const response = await fetcher(`https://slack.com/api/${box === "app" ? "apps.connections.open" : "auth.test"}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/x-www-form-urlencoded" },
      signal: (AbortSignal as unknown as { timeout(ms: number): AbortSignal }).timeout(TIMEOUT_MS),
    });
    if (response.status === 429) return { code: "ratelimited", team: null };
    body = (await response.json().catch(() => ({ ok: false, error: "service_unavailable" }))) as typeof body;
  } catch {
    return { code: "network", team: null };
  }
  if (body.ok !== true) return { code: typeof body.error === "string" ? body.error : "service_unavailable", team: null };
  return { code: null, team: typeof body.team === "string" && body.team.trim() !== "" ? body.team.trim() : null };
}

export async function pasteToken(box: SlackTokenBox, text: string, deps: SlackSetupDeps): Promise<PasteResult> {
  const { kind, token } = readToken(text);
  if (kind === "user") return { saved: null, trouble: trouble("user_token", box) };
  if (kind === "config") return { saved: null, trouble: trouble("config_token", box) };
  if (kind === "unknown" || token === null) return { saved: null, trouble: trouble("not_a_token", box) };
  const { code, team } = await check(deps.fetch, kind, token);
  if (code !== null) return { saved: null, trouble: trouble(code, kind) };
  const before = await deps.read();
  const next = await deps.save(kind === "app" ? { appToken: token } : { botToken: token, teamName: team });
  // The pair is complete for the first time: connect. Replacing a token never turns on what someone turned off.
  const wasComplete = before.appToken !== null && before.botToken !== null;
  if (!wasComplete && next.appToken !== null && next.botToken !== null) await deps.save({ enabled: true });
  return { saved: kind, trouble: null };
}
