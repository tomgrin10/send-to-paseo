/**
 * Who may connect to a Slack app on this computer (AGENTS.md, one-slack-app-one-connection).
 *
 * Slack hands each message to any open connection of an app, so two plugins that connect to one app lose messages to each
 * other. Both read the same small record before every connect and before every ack, and it changes hands in one step.
 *
 * - `<app>.json` names the owner. While a move is tried it also says who had the app before (`from`) and until when.
 * - `<app>.<trial>.decided` ends a trial. It can only be created once, by whoever is first: the new owner once everything
 *   works (`confirm`), or the old one when time is up (`mayConnect`). So a frozen process that wakes late never wins
 *   a second time, whatever its clock says.
 * - After `until` with no decision nobody but `from` may connect, and `from` decides for itself first. The new owner being
 *   removed, off or crashed changes nothing about that.
 *
 * Copied from the Slack plugin (`paseo-slack`, server/line-owner), which keeps the same file: a change goes there first.
 */
import { randomUUID } from "node:crypto";
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { createFileOnce, readIfThere, writeFileAtomic } from "./files";

/** A move that isn't confirmed by then is over. */
export const TRIAL_MS = 120_000;

type Trial = { id: string; from: string; until: number };
type RecordFile = { version: 1; app: string; owner: string; trial: Trial | null; at: number };

export type Ownership =
  /** Nobody ever wrote a record: the app is with whoever had it before there were records. */
  | { state: "none" }
  | { state: "settled"; owner: string }
  | { state: "trial"; owner: string; from: string; until: number; id: string }
  /** Time is up and nothing is decided yet: only `from` may decide. */
  | { state: "expired"; owner: string; from: string; id: string };

/** `again`: when to ask again (ms), when time alone can change the answer. */
export type MayConnect = { may: boolean; again: number | null };

export class LineOwner {
  private readonly directory: string;
  private readonly me: string;
  private readonly now: () => number;
  constructor(o: { directory: string; me: string; now?: () => number }) {
    this.directory = o.directory; this.me = o.me; this.now = o.now ?? Date.now;
  }

  private record(app: string) { return join(this.directory, `${appId(app)}.json`); }
  private decided(app: string, id: string) { return join(this.directory, `${appId(app)}.${id}.decided`); }

  async read(app: string): Promise<Ownership> {
    const text = await readIfThere(this.record(app));
    if (text === null) return { state: "none" };
    const r = JSON.parse(text) as RecordFile;
    if (r?.version !== 1 || typeof r.owner !== "string") throw new Error("The record of who has this Slack app can't be read.");
    if (!r.trial) return { state: "settled", owner: r.owner };
    const { id, from, until } = r.trial;
    const decision = await readIfThere(this.decided(app, id));
    if (decision === r.owner || decision === from) return { state: "settled", owner: decision };
    return this.now() < until ? { state: "trial", owner: r.owner, from, until, id } : { state: "expired", owner: r.owner, from, id };
  }

  /** Before every connect and every ack. `whenNone`: the answer when there is no record. Throws when it can't be read: then nobody connects. */
  async mayConnect(app: string, whenNone: boolean): Promise<MayConnect> {
    const o = await this.read(app);
    if (o.state === "none") return { may: whenNone, again: null };
    if (o.state === "settled") return { may: o.owner === this.me, again: null };
    if (o.state === "trial") return { may: o.owner === this.me, again: o.until };
    if (o.from !== this.me) return { may: false, again: null };
    await createFileOnce(this.decided(app, o.id), this.me);
    const after = await this.read(app);
    return { may: after.state === "settled" && after.owner === this.me, again: null };
  }

  /** The app is this plugin's, with nothing to try: a first setup, when nobody else has it. */
  async claim(app: string): Promise<void> { await this.write({ version: 1, app: appId(app), owner: this.me, trial: null, at: this.now() }); }

  /** Give the app to `to`, to be confirmed within `ms`. The caller has closed its connection before. Returns the trial. */
  async give(app: string, to: string, ms = TRIAL_MS): Promise<Trial> {
    const trial: Trial = { id: randomUUID(), from: this.me, until: this.now() + ms };
    await this.write({ version: 1, app: appId(app), owner: to, trial, at: this.now() });
    return trial;
  }

  /** The new owner: everything works. True only when the app is really its own from now on. */
  async confirm(app: string): Promise<boolean> {
    const o = await this.read(app);
    if (o.state === "trial" && o.owner === this.me) await createFileOnce(this.decided(app, o.id), this.me);
    const after = await this.read(app);
    return after.state === "settled" && after.owner === this.me;
  }

  /** The new owner: it didn't work, so the old one has it again at once. False when it was confirmed before. */
  async giveUp(app: string): Promise<boolean> {
    const o = await this.read(app);
    if (o.state === "trial" && o.owner === this.me) await createFileOnce(this.decided(app, o.id), o.from);
    const after = await this.read(app);
    return !(after.state === "settled" && after.owner === this.me);
  }

  private async write(r: RecordFile): Promise<void> {
    await writeFileAtomic(this.record(r.app), JSON.stringify(r));
    // Decisions of earlier trials say nothing about the record that is there now.
    for (const name of await readdir(this.directory).catch(() => [] as string[]))
      if (name.startsWith(`${r.app}.`) && name.endsWith(".decided") && name !== `${r.app}.${r.trial?.id}.decided`) await rm(join(this.directory, name), { force: true }).catch(() => undefined);
  }
}

function appId(app: string): string {
  if (!/^A[A-Z0-9]{6,20}$/.test(app)) throw new Error("That isn't a Slack app id.");
  return app;
}
