import { chmod, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  DEFAULT_PORT,
  ExternalBridgeUrlSchema,
  RecentSendSchema,
  type RecentSend,
} from "../shared/contracts";
import { SlackGoneSchema, keepsSlack, leaveSlack, sweepLeftFiles } from "./slack-gone";

/**
 * The bridge's own state: the pairing token, the port, the default provider
 * and a short send history for the Paseo surface.
 *
 * The token controls an endpoint that can start agents, so the file is written
 * `0600` inside a `0700` directory and is never logged, echoed into an error,
 * or included in a status payload. Only the explicit reveal RPC returns it.
 */

const SettingsSchema = z.object({
  version: z.literal(1),
  token: z.string().min(1),
  port: z.number().int().min(1).max(65535),
  /** `provider/model`, or null to follow the daemon's own default. */
  defaultProvider: z.string().nullable(),
  /**
   * A Paseo agent profile id (`daemon.agentProfiles[].id`) to follow, or null.
   *
   * Both of these are `.default(null)` rather than required so that a
   * settings.json written before permission modes existed still validates. A
   * failed parse regenerates the file — and with it the pairing token — which
   * would silently unpair the extension on upgrade.
   */
  defaultProfileId: z.string().nullable().default(null),
  /** Permission mode override, or null to follow the resolution chain. */
  defaultModeId: z.string().nullable().default(null),
  /** Create a fresh agent, or reuse the best root agent in the target workspace. */
  agentDispatch: z.enum(["new", "main"]).default("new"),
  /** Advisory: flipped true after the first authenticated request succeeds. */
  paired: z.boolean(),
  /** Newest first, capped at RECENT_LIMIT. */
  recentSends: z.array(RecentSendSchema),
  /**
   * When non-empty, only these `chrome-extension://<id>` origins are accepted.
   * Empty means any extension origin, which is the documented default.
   */
  allowedExtensionIds: z.array(z.string()),
  /**
   * Extra `Host` header values this bridge will answer on, beyond loopback.
   *
   * Exact `host:port` matches, empty by default. Only needed when a reverse
   * proxy that presents a real name (Tailscale Serve, a corporate ingress)
   * fronts the bridge; a plain `ssh -L` tunnel already arrives as loopback and
   * needs nothing here. `.default([])` for the same reason as the fields above:
   * a settings.json written before this existed must still validate, or the
   * parse failure would regenerate the file and silently rotate the pairing
   * token on upgrade.
   *
   * File-only, with no UI, because this is the advanced multi-name escape
   * hatch. Normal remote setup uses the single, validated
   * `externalBridgeUrl` below — see `hostAllowed` in server/bridge.ts.
   */
  allowedHosts: z.array(z.string()).default([]),
  /**
   * HTTPS origin of a reverse proxy the user explicitly configured in Paseo.
   * The listener remains on loopback; this only authorizes the proxy's Host
   * header. Null keeps the default local-only posture.
   */
  externalBridgeUrl: ExternalBridgeUrlSchema.nullable().default(null),
  /**
   * Plaintext password for a Paseo daemon that requires one, or null.
   *
   * A daemon listening on anything but loopback enables `daemon.auth.password`,
   * and then it rejects an unauthenticated WebSocket outright — without this the
   * plugin lists no providers or modes and every send fails. What `config.json`
   * holds is a bcrypt hash, so the plaintext cannot be derived and has to be
   * given here (or through an environment variable or the VM secret file).
   *
   * Treated exactly like `token`: file-only with no UI, 0600, never logged,
   * never echoed into an error, and never part of a status payload. See
   * `resolvePassword` in server/daemon.ts.
   */
  daemonPassword: z.string().nullable().default(null),
  /** Additional Paseo machines this plugin routes browser requests to. */
  additionalMachines: z
    .array(
      z.object({
        id: z.string().min(1),
        /** Added in v1.2.0; learned from a new code or the next authenticated ping. */
        serverId: z.string().nullable().default(null),
        label: z.string(),
        bridgeUrl: ExternalBridgeUrlSchema,
        token: z.string().min(1),
        enabled: z.boolean(),
        machineName: z.string().default(""),
      }),
    )
    .default([]),
  /** The notice that sending from Slack is gone, for people who had it, until "Got it" (`slack-gone.ts`). Never a reason to fail the parse. */
  slackGone: SlackGoneSchema.nullable().default(null).catch(null),
});

export type Settings = z.infer<typeof SettingsSchema>;

const RECENT_LIMIT = 20;

function dataDir(): string {
  const home = process.env.PASEO_HOME ?? join(homedir(), ".paseo");
  return join(home, "plugin-data", "send-to-paseo");
}

const filePath = () => join(dataDir(), "settings.json");

function newToken(): string {
  return randomBytes(32).toString("base64url");
}

function defaults(): Settings {
  return {
    version: 1,
    token: newToken(),
    port: DEFAULT_PORT,
    defaultProvider: null,
    defaultProfileId: null,
    defaultModeId: null,
    agentDispatch: "new",
    paired: false,
    recentSends: [],
    allowedExtensionIds: [],
    allowedHosts: [],
    externalBridgeUrl: null,
    daemonPassword: null,
    additionalMachines: [],
    slackGone: null,
  };
}

/**
 * Single-writer store. HTTP requests and RPC handlers share one process, so a
 * promise chain is enough to keep read-modify-write sequences from interleaving
 * and losing a token rotation.
 */
let tail: Promise<unknown> = Promise.resolve();

function serialize<T>(work: () => Promise<T>): Promise<T> {
  const next = tail.then(work, work);
  tail = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

/** In-memory copy so the hot auth path never touches the filesystem. */
let cached: Settings | null = null;

/** How long to wait before each new try at a file that is there and can't be read. */
const READ_AGAIN_MS = [50, 200, 750];

/**
 * The saved file's text, or null when there is none yet. Any other error (too many open files, a disk that hiccups, no
 * permission) is thrown after a few tries and nothing is written: the file still holds the pairing token, and new
 * settings in its place would unpair the browser and drop every machine (unread-is-not-empty).
 */
async function readSaved(): Promise<string | null> {
  for (let tries = 0; ; tries += 1) {
    try {
      return await readFile(filePath(), "utf8");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "unknown", wait = READ_AGAIN_MS[tries];
      if (code === "ENOENT") return null;
      if (wait === undefined) throw new Error(`Send to Paseo couldn't read its settings (${code}). They were left as they are.`);
      await new Promise((done) => setTimeout(done, wait));
    }
  }
}

async function load(): Promise<Settings> {
  if (cached !== null) return cached;
  await sweepLeftFiles(dataDir());
  let parsed: Settings | null = null;
  const raw = await readSaved();
  if (raw !== null) try {
    const saved: unknown = JSON.parse(raw), result = SettingsSchema.safeParse(saved);
    if (result.success) {
      parsed = keepsSlack(saved) ? await withoutSlack(saved, result.data) : result.data;
    } else {
      // Never log the file contents; it holds the token.
      console.error("[send-to-paseo] settings failed validation; regenerating");
    }
  } catch {
    console.error("[send-to-paseo] settings aren't valid JSON; regenerating");
  }
  if (parsed === null) {
    parsed = defaults();
    await persist(parsed);
    console.log("[send-to-paseo] generated a new pairing token");
  }
  cached = parsed;
  return parsed;
}

/**
 * The first start after Slack left (slack-keys-are-deleted): the file was read whole and is valid, so it is saved again
 * without the Slack keys. When that fails the old file stays as it was, everything works, and the next save or start
 * takes them out.
 */
async function withoutSlack(saved: unknown, current: Settings): Promise<Settings> {
  let next = current;
  try {
    next = { ...current, slackGone: await leaveSlack(saved, join(dataDir(), "..")) ?? current.slackGone };
    await persist(next);
    console.log("[send-to-paseo] sending from Slack is gone; its keys were deleted from the settings");
  } catch (error) {
    console.error("[send-to-paseo] couldn't delete the Slack keys yet:", (error as NodeJS.ErrnoException).code ?? "unknown");
  }
  return next;
}

/** Hears each saved history (`server/attention.ts`); a listener never fails a save. */
let onRecent: ((recent: readonly RecentSend[]) => void) | null = null;
export function observeRecentSends(listener: ((recent: readonly RecentSend[]) => void) | null): void { onRecent = listener; }

async function persist(settings: Settings): Promise<void> {
  const dir = dataDir();
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700).catch(() => undefined);
  const target = filePath();
  const temp = `${target}.${randomUUID()}.tmp`;
  // Synced before it takes the old file's place, so a power cut leaves one whole file or the other.
  try {
    const file = await open(temp, "wx", 0o600);
    try { await file.writeFile(JSON.stringify(settings, null, 2), "utf8"); await file.sync(); } finally { await file.close(); }
    await chmod(temp, 0o600);
    await rename(temp, target);
  } catch (error) {
    // It holds the pairing token, so a save that failed leaves nothing behind.
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
  cached = settings;
  try { onRecent?.(settings.recentSends); } catch { /* never fails a save */ }
}

export const settings = {
  read: (): Promise<Settings> => serialize(load),

  /** Applies a partial patch and persists. Returns the new settings. */
  update: (patch: Partial<Omit<Settings, "version">>): Promise<Settings> =>
    serialize(async () => {
      const current = await load();
      const next: Settings = { ...current, ...patch, version: 1 };
      await persist(next);
      return next;
    }),

  regenerateToken: (): Promise<Settings> =>
    serialize(async () => {
      const current = await load();
      // Rotation also un-pairs: the old extension copy no longer works.
      const next: Settings = { ...current, token: newToken(), paired: false };
      await persist(next);
      console.log("[send-to-paseo] pairing token regenerated");
      return next;
    }),

  markPaired: (): Promise<void> =>
    serialize(async () => {
      const current = await load();
      if (current.paired) return;
      await persist({ ...current, paired: true });
    }),

  recordSend: (entry: Omit<RecentSend, "id" | "at">): Promise<void> =>
    serialize(async () => {
      const current = await load();
      const row: RecentSend = { id: randomUUID(), at: new Date().toISOString(), ...entry };
      const recentSends = [row, ...current.recentSends].slice(0, RECENT_LIMIT);
      await persist({ ...current, recentSends });
    }),

  /**
   * On an update the process before this one may save once more, with the keys it still had in memory, or leave a form or
   * half a save. Looked at once, `LATER_MS` after the start: only a file that has the keys again is saved again.
   */
  slackStaysGone: (): Promise<void> =>
    serialize(async () => {
      const current = await load();
      const saved = await readFile(filePath(), "utf8").then((raw) => JSON.parse(raw) as unknown).catch(() => null);
      if (keepsSlack(saved)) await persist(current);
      await sweepLeftFiles(dataDir());
    }),

  clearRecentSends: (): Promise<number> =>
    serialize(async () => {
      const current = await load();
      const removed = current.recentSends.length;
      if (removed > 0) await persist({ ...current, recentSends: [] });
      return removed;
    }),

  addAdditionalMachine: (machine: Settings["additionalMachines"][number]): Promise<Settings> =>
    serialize(async () => {
      const current = await load();
      const additionalMachines = [
        ...current.additionalMachines.filter((item) => item.id !== machine.id),
        machine,
      ];
      const next = { ...current, additionalMachines };
      await persist(next);
      return next;
    }),

  updateAdditionalMachine: (
    id: string,
    patch: Partial<Omit<Settings["additionalMachines"][number], "id" | "token" | "bridgeUrl">>,
  ): Promise<Settings> =>
    serialize(async () => {
      const current = await load();
      const additionalMachines = current.additionalMachines.map((item) =>
        item.id === id ? { ...item, ...patch } : item,
      );
      const next = { ...current, additionalMachines };
      await persist(next);
      return next;
    }),

  removeAdditionalMachine: (id: string): Promise<boolean> =>
    serialize(async () => {
      const current = await load();
      const additionalMachines = current.additionalMachines.filter((item) => item.id !== id);
      if (additionalMachines.length === current.additionalMachines.length) return false;
      await persist({ ...current, additionalMachines });
      return true;
    }),
};

/** Constant-time bearer comparison, so a wrong token leaks no timing signal. */
export function tokenMatches(expected: string, presented: string): boolean {
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(presented, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/** `Cg7x…9fQk`: enough to tell two tokens apart, not enough to use one. */
export function previewToken(token: string): string {
  if (token.length <= 12) return "•".repeat(token.length);
  return `${token.slice(0, 4)}…${token.slice(-4)}`;
}
