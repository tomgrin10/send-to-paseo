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
export type Pending = { version: 1; id: string; pid: number; began: boolean; call: SlackMenuCall };

export class PendingSends {
  constructor(private readonly directory: string) {}

  async save(call: SlackMenuCall): Promise<Pending> {
    const entry: Pending = { version: 1, id: randomUUID(), pid: process.pid, began: false, call };
    await this.write(entry);
    return entry;
  }
  async write(entry: Pending): Promise<void> { await writeFileAtomic(this.path(entry.id), JSON.stringify(entry)); }
  async done(id: string): Promise<void> { await rm(this.path(id), { force: true }); }

  /** What an earlier process left. One that still runs is finishing its own. */
  async left(): Promise<Pending[]> {
    const names = await readdir(this.directory).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return [] as string[]; throw error; });
    const found: Pending[] = [];
    for (const name of names.filter((entry) => entry.endsWith(".json"))) {
      const text = await readIfThere(join(this.directory, name));
      let entry: Pending | null = null;
      try { entry = text === null ? null : JSON.parse(text) as Pending; } catch { /* not ours */ }
      if (entry?.version === 1 && entry.pid !== process.pid && !running(entry.pid)) found.push(entry);
    }
    return found;
  }
  private path(id: string): string { return join(this.directory, `${id}.json`); }
}

function running(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}
