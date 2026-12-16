/**
 * Pushes in place of client polls (plugin subscriptions, Paseo 0.16+; invariant `push-before-poll`). Port of Smart
 * Session's `server/feed.ts`.
 *
 * A feed is one shared serve per topic. When something the value is made of changes, the owner calls `changed()`; the
 * feed reads the value once and pushes it only to subscribers whose last value differs. A new subscriber gets the
 * current value through the same pass, so a first read can never land after a newer one. No timer here: nothing runs
 * while nothing changes. Imports nothing, so `node --experimental-strip-types` tests load it as is.
 */
type Push<E> = (event: E) => Promise<void>;

export class ValueFeed<E> {
  private subs = new Set<{ push: Push<E>; key: string | null }>();
  private reading: Promise<void> | null = null;
  private again = false;
  private read: () => Promise<E>;
  constructor(read: () => Promise<E>) { this.read = read; }
  get size() { return this.subs.size; }

  /** Serves one subscriber until the returned cleanup runs; a second cleanup does nothing. */
  serve(push: Push<E>): () => void {
    const sub = { push, key: null as string | null };
    this.subs.add(sub);
    void this.changed();
    return () => { this.subs.delete(sub); };
  }

  /** Something the value is made of may have changed. Calls during a read coalesce into one more read. */
  changed(): Promise<void> {
    if (!this.subs.size) return Promise.resolve();
    if (this.reading) { this.again = true; return this.reading; }
    this.reading = (async () => {
      do {
        this.again = false;
        const value = await this.read();
        const key = JSON.stringify(value);
        await Promise.all([...this.subs].map((sub) => {
          if (sub.key === key) return undefined;
          sub.key = key;
          // A push that didn't go out isn't held: the next change pushes again, even an unchanged value.
          return sub.push(value).catch(() => { sub.key = null; });
        }));
      } while (this.again && this.subs.size);
    })().catch(() => undefined).finally(() => { this.reading = null; });
    return this.reading;
  }
}

/** The slice of `PluginServerContext.handle` a subscription needs (absent from the 0.14 SDK's types). */
type HandleSubscription = (contract: unknown, handler: (input: unknown, context: { push(event: unknown): Promise<void>; signal?: AbortSignal }) => () => void) => void;

/**
 * Serves `feed` under `contract`, to subscribers whose input `accept` takes (a refused one gets nothing, as its RPC
 * read would fail). The cleanup is returned (0.21+) and also runs on abort (earlier hosts ignore the return value); it
 * runs once either way. A host without plugin subscriptions throws here and its clients keep polling.
 */
export function serveFeed<E>(
  server: { handle: unknown },
  contract: { name: string },
  feed: ValueFeed<E>,
  accept: (input: unknown) => Promise<void> = async () => undefined,
): boolean {
  try {
    (server.handle as HandleSubscription).call(server, contract, (input, context) => {
      let done = false;
      let stop = () => {};
      const cleanup = () => { if (!done) { done = true; stop(); } };
      context.signal?.addEventListener("abort", cleanup, { once: true });
      void accept(input).then(() => { if (!done) stop = feed.serve((event) => context.push(event)); }, () => undefined);
      return cleanup;
    });
    return true;
  } catch (error) {
    console.error(`[send-to-paseo] ${contract.name} unavailable`, String(error));
    return false;
  }
}
