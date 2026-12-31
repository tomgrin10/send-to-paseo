import { randomUUID } from "node:crypto";
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { readIfThere, writeFileAtomic } from "../line-owner/files";
import type { SlackMenuCall } from "../../shared/slack-plugin";

/**
 * A pop-up that was sent off, kept until its message is with an agent: Slack closes the pop-up at the ack, and a plugin
 * reload right after it would lose what was typed. `began`: Paseo was already being asked, so sending it again could
 * start a second agent.
 */
export type Pending = { version: 1; id: string; pid: number; run: string; at: number; began: boolean; call: SlackMenuCall };

/** This process's own mark: a pid is used again after a restart, in a container often the same one. */
const RUN = randomUUID();
/** A send takes seconds. An entry this old isn't being finished by anybody, whatever its pid says. */
const BUSY_MS = 5 * 60_000;
/** The pop-up it came from, which keeps its id while it stays open. */
export const viewOf = (call: SlackMenuCall): string | null => {
  const id = (call.payload.view as { id?: unknown } | undefined)?.id;
  return typeof id === "string" && id !== "" ? id : null;
};

export class PendingSends {
  constructor(private readonly directory: string) {}

  async save(call: SlackMenuCall): Promise<Pending> {
    const entry: Pending = { version: 1, id: randomUUID(), ...this.mine(), at: Date.now(), began: false, call };
    await this.write(entry);
    return entry;
  }
  /** What marks an entry as this process's. */
  mine(): Pick<Pending, "pid" | "run"> { return { pid: process.pid, run: RUN }; }
  /** This pop-up is saved here already, by whichever process. */
  async has(view: string): Promise<boolean> { return (await this.all()).some((entry) => viewOf(entry.call) === view); }
  async write(entry: Pending): Promise<void> { await writeFileAtomic(this.path(entry.id), JSON.stringify(entry)); }
  async done(id: string): Promise<void> { await rm(this.path(id), { force: true }); }

  /** What an earlier process left. `busy`: another one may still be finishing its own, so look again. */
  async left(): Promise<{ left: Pending[]; busy: boolean }> {
    const others = (await this.all()).filter((entry) => entry.run !== RUN);
    const busy = others.filter((entry) => entry.pid !== process.pid && Math.abs(Date.now() - entry.at) < BUSY_MS && running(entry.pid));
    return { left: others.filter((entry) => !busy.includes(entry)), busy: busy.length > 0 };
  }
  private async all(): Promise<Pending[]> {
    const names = await readdir(this.directory).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return [] as string[]; throw error; });
    const found: Pending[] = [];
    for (const name of names.filter((entry) => entry.endsWith(".json"))) {
      // One file that can't be read says nothing about the others.
      try {
        const text = await readIfThere(join(this.directory, name)), entry = text === null ? null : JSON.parse(text) as Pending;
        if (entry?.version === 1 && typeof entry.call?.payload === "object" && entry.call.payload !== null) found.push(entry);
      } catch { /* not ours, or not now */ }
    }
    return found;
  }
  private path(id: string): string { return join(this.directory, `${id}.json`); }
}

function running(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}
