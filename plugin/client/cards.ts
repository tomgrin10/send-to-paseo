// How a plugin that draws a message as its own card offers "Edit" and "Take back" on it.
//
// This file is the whole agreement. It is the same in Edit Messages and in every plugin with such a card: copy it
// unchanged, and bump VERSION on any change to `Editor` or `Cards`. Both sides meet in one object on globalThis,
// because Paseo runs the app side of all plugins, of every host, in one place. Where it doesn't, nobody finds anybody:
// the card has no icons and a corrected message is Edit Messages' plain bubble, as without this file.

/** Copies with another number never see each other. */
export const VERSION = 1;
const KEY = Symbol.for("paseo-edit-messages.cards");
/** The shared object's own shape. It never changes: anything new goes on the entries, behind VERSION. */
const SHAPE = 1;

/** A message on a card. `words`: only what the person wrote themselves. `ids`: every id Paseo gives for it. */
export interface CardMessage { agentId: string; ids: string[]; words: string; sentAt: number; files?: string[] }
/** Null: nothing happened to the message. `undo`: the agent doesn't know yet, so it can still be undone. */
export type CardState = null | { readonly kind: "edited" } | { readonly kind: "taken-back"; readonly undo: boolean };

/** Edit Messages, one per host. Look it up at every press: a reload of the plugin puts a new one here. */
export interface Editor {
  version: number;
  /** Null while there is no connection to the host yet. */
  hostId(): string | null;
  /** The same object until it changes, so it fits useSyncExternalStore. */
  state(ids: readonly string[]): CardState;
  subscribe(listener: () => void): () => void;
  /** Opens the edit box. A message that was edited before opens with its newest text, whatever `words` says. */
  edit(message: CardMessage): void;
  takeBack(message: CardMessage): void;
  undo(ids: readonly string[]): void;
}

/** A plugin with cards, one per host. */
export interface Cards {
  version: number;
  hostId(): string | null;
  /** The person's own words, when this plugin draws the message as its card and the message is theirs. Else null. Only from what it is given, and quick. */
  words(message: { text: string; clientMessageId?: string }): string | null;
}

interface Meeting { shape: number; editors: Set<Editor>; cards: Set<Cards>; listeners: Set<() => void> }
type Scope = Record<symbol, unknown>;
const everyone = globalThis as unknown as Scope;

function meeting(scope: Scope): Meeting | null {
  const there = scope[KEY] as Meeting | undefined;
  if (there) return there.shape === SHAPE ? there : null;
  const made: Meeting = { shape: SHAPE, editors: new Set(), cards: new Set(), listeners: new Set() };
  scope[KEY] = made;
  return made;
}

function join<T>(entry: T, pick: (m: Meeting) => Set<T>, scope: Scope): () => void {
  const at = meeting(scope);
  if (!at) return () => {};
  // One listener that fails never stops the others.
  const tell = () => { for (const listener of [...at.listeners]) try { listener(); } catch { /* its own business */ } };
  pick(at).add(entry); tell();
  return () => { if (pick(at).delete(entry)) tell(); };
}

/** Both return what takes it away again; a plugin calls that in its cleanup. */
export const addEditor = (editor: Omit<Editor, "version">, scope: Scope = everyone) => join<Editor>({ ...editor, version: VERSION }, (m) => m.editors, scope);
export const addCards = (cards: Omit<Cards, "version">, scope: Scope = everyone) => join<Cards>({ ...cards, version: VERSION }, (m) => m.cards, scope);

/** Called when an editor or a plugin with cards comes or goes. */
export function onMeeting(listener: () => void, scope: Scope = everyone): () => void {
  const at = meeting(scope);
  at?.listeners.add(listener);
  return () => { at?.listeners.delete(listener); };
}

/** The editor of this host, or null: then the card has no icons. */
export function editorOf(hostId: string, scope: Scope = everyone): Editor | null {
  for (const editor of meeting(scope)?.editors ?? []) if (editor.version === VERSION && editor.hostId() === hostId) return editor;
  return null;
}

/** The person's own words in a message that a plugin of this host draws as its card, or null when none does. */
export function cardWords(hostId: string | null, message: { text: string; clientMessageId?: string }, scope: Scope = everyone): string | null {
  if (hostId === null) return null;
  for (const cards of meeting(scope)?.cards ?? []) {
    if (cards.version !== VERSION || cards.hostId() !== hostId) continue;
    try { const words = cards.words(message); if (typeof words === "string") return words; } catch { /* then it isn't its card */ }
  }
  return null;
}
