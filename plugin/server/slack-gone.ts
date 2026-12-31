import { readFile, readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

/**
 * Sending from Slack left in 3.0.0 (slack-keys-are-deleted). What it kept is cleaned up once, at the first start: both
 * tokens and everything else in the `slack` block of settings.json, forms that weren't sent yet, and this plugin's claim
 * on its Slack app. What stays, until "Got it", is where the old app can be deleted. No key and no person.
 */
export const SlackGoneSchema = z.object({
  /** The old app's page at Slack. Null: somebody else uses the app now, or that can't be told (its id isn't known, the record can't be read), so nobody is told to delete it. */
  deleteAt: z.string().nullable(),
  /** Slack was on until the update. */
  on: z.boolean(),
  at: z.string(),
});
export type SlackGone = z.infer<typeof SlackGoneSchema>;

const APPS = "https://api.slack.com/apps";
const ME = "send-to-paseo";
const DOT_MS = 14 * 24 * 60 * 60_000;
/** A temporary settings file this old was left by a crash; a younger one may be a save that is running. */
const LEFT_MS = 60_000;
/** The look after a start: by then a file that the process before left counts as left. */
export const LATER_MS = LEFT_MS + 15_000;

/** The sidebar's dot: only for people who had Slack on, until "Got it" or two weeks. */
export function slackGoneDot(gone: SlackGone | null, now = Date.now()): boolean {
  if (gone === null || !gone.on) return false;
  const age = now - Date.parse(gone.at);
  return age >= 0 && age < DOT_MS;
}

const text = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);
const blockOf = (raw: unknown): Record<string, unknown> | null => {
  const slack = (raw as { slack?: unknown } | null)?.slack;
  return typeof slack === "object" && slack !== null ? slack as Record<string, unknown> : null;
};

/** Whether the file still says anything about Slack that must go. The untouched block every file has doesn't: it goes with the next save. */
export function keepsSlack(raw: unknown): boolean {
  const slack = blockOf(raw);
  return slack !== null && (slack.enabled === true || ["appToken", "botToken", "ownerUserId", "pendingClaim", "appName", "postHint", "teamName"].some((key) => slack[key] !== null && slack[key] !== undefined));
}

/**
 * Cleans up beside settings.json and returns the notice, or null for somebody who never had a key here. Runs before the
 * keys leave the file, and every step can run again: a start that breaks off is finished by the next one.
 */
export async function leaveSlack(raw: unknown, pluginData: string, now = Date.now()): Promise<SlackGone | null> {
  const slack = blockOf(raw);
  const app = text(slack?.appToken), bot = text(slack?.botToken);
  if (app === null && bot === null) return null;
  const id = app === null ? null : /^xapp-\d+-(A[A-Z0-9]{6,20})-/.exec(app)?.[1] ?? null;
  const deleteAt = id !== null && await release(id, join(pluginData, "slack-line")) ? `${APPS}/${id}/general` : null;
  return { deleteAt, on: slack?.enabled === true, at: new Date(now).toISOString() };
}

/**
 * What lies beside settings.json, whatever that file says: forms that weren't sent (they hold a Slack message and its
 * person, also for people who never had a key here), and temporary settings files that a crash left, which hold the same
 * as the file. At every start and once later, as the process before an update can still leave one. Never throws.
 */
export async function sweepLeftFiles(directory: string, now = Date.now()): Promise<void> {
  await rm(join(directory, "slack-pending"), { recursive: true, force: true }).catch(said("the unsent forms"));
  for (const name of await readdir(directory).catch(() => [] as string[])) {
    if (!/^settings\.json\.[0-9a-f-]{36}\.tmp$/.test(name)) continue;
    const path = join(directory, name), at = await stat(path).catch(() => null);
    if (at !== null && now - at.mtimeMs > LEFT_MS) await rm(path, { force: true }).catch(said("a left file"));
  }
}

/**
 * Whether the app was only this plugin's, by the record it shares with Paseo for Slack (`slack-line/<app>.json`, and
 * `<app>.<trial>.decided` once a move is over). Then the record goes too, or that plugin could never use the app.
 * A move that isn't decided, and a record that can't be read, are not this plugin's.
 */
async function release(app: string, directory: string): Promise<boolean> {
  const record = join(directory, `${app}.json`);
  try {
    const now = await readIfThere(record);
    if (now === null) return true;
    const { version, owner, trial } = JSON.parse(now) as { version?: unknown; owner?: unknown; trial?: { id?: unknown } | null };
    if (version !== 1) return false;
    const settled = trial === null || trial === undefined ? owner : typeof trial.id === "string" && /^[\w-]+$/.test(trial.id) ? await readIfThere(join(directory, `${app}.${trial.id}.decided`)) : null;
    if (settled !== ME) return false;
    await rm(record, { force: true });
    return true;
  } catch (error) { said("who has the Slack app")(error); return false; }
}

async function readIfThere(path: string): Promise<string | null> {
  try { return await readFile(path, "utf8"); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}
/** Never the contents, which can hold a key. */
const said = (what: string) => (error: unknown): void => console.error(`[send-to-paseo] Slack clean-up: ${what}: ${(error as NodeJS.ErrnoException).code ?? "failed"}`);
