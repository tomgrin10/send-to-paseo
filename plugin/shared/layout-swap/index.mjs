// Vendored from paseo-plugin-kit v0.5.1-beta.4.2 (layout-swap/index.mjs). Do not edit; change the kit and run `paseo-kit vendor layout-swap <dir>`.
// Search that finds what you meant on either keyboard layout: a query typed with the wrong layout active still matches.
//
// Two sources of a converted query: the physical keys typed (`LayoutCapture`, web: any layout), else a table for the
// Hebrew SI-1452 and Russian (JCUKEN) key positions (phones, paste). `withLayouts` runs a search for the typed query
// and then for each converted one: typed matches first, converted matches after, never twice. Plain JS with its types
// in index.d.mts, so a standalone script can inline it too.

/** Standard Israeli SI-1452 key positions, not phonetic transliteration. Other scripts use physical capture. */
const LAYOUT_EN = "qwertyuiopasdfghjkl;'zxcvbnm,./";
const LAYOUT_HE = "/'קראטוןםפשדגכעיחלךף,זסבהנמצתץ.";
const LAYOUT_EN_RU = "`qwertyuiop[]asdfghjkl;'zxcvbnm,./";
const LAYOUT_RU = "ёйцукенгшщзхъфывапролджэячсмитьбю.";

/**
 * @param {string} text
 * @param {"english" | "hebrew"} target
 */
export function swapLayout(text, target) {
  const from = target === "english" ? LAYOUT_HE : LAYOUT_EN, to = target === "english" ? LAYOUT_EN : LAYOUT_HE;
  return [...text].map(c => { const i = from.indexOf(c.toLowerCase()); return target === "english" && c === "׳" ? "w" : i < 0 ? c : to[i]; }).join("");
}

/**
 * The queries `query` may have meant on another layout. Only script-appropriate variants; mixed-script text keeps the
 * already-correct words. A trusted physical reconstruction replaces the tables.
 * @param {string} query
 * @param {string | null} [physical]
 * @returns {string[]}
 */
export function layoutQueries(query, physical) {
  const variants = [];
  if (physical && physical !== query) return [physical];
  if (/[\u0590-\u05ff]/u.test(query)) {
    variants.push(swapLayout(query, "english"));
    // Android Hebrew puts apostrophe and hyphen on Q/W; punctuation otherwise lives in its own row.
    variants.push([...query].map(c => c === "'" ? "q" : c === "-" ? "w" : swapLayout(c, "english")).join(""));
  }
  else if (/[a-z]/i.test(query)) {
    variants.push(swapLayout(query, "hebrew"));
    variants.push([...query].map(c => c.toLowerCase() === "q" ? "'" : c.toLowerCase() === "w" ? "-" : swapLayout(c, "hebrew")).join(""));
  }
  const russian = /[\u0430-\u044f\u0451]/i.test(query);
  if (russian || /[a-z]/i.test(query)) variants.push([...query].map(c => {
    const from = russian ? LAYOUT_RU : LAYOUT_EN_RU, to = russian ? LAYOUT_EN_RU : LAYOUT_RU;
    const i = from.indexOf(c.toLowerCase()); return i < 0 ? c : to[i];
  }).join(""));
  return [...new Set(variants)].filter(q => q !== query && q.trim());
}

/**
 * Home's rule for every search: the typed query's results first, in their own order, then what each converted query
 * finds that the typed one didn't (`layoutQuery` says which). `run` is the search itself; `keyOf` tells two results
 * apart (the result by default). An empty or blank query runs once, as typed.
 * @template T
 * @param {string} query
 * @param {(query: string) => readonly T[]} run
 * @param {{ keyOf?: (hit: T) => unknown; physical?: string | null }} [opts]
 * @returns {{ hit: T; layoutQuery: string | null }[]}
 */
export function withLayouts(query, run, opts = {}) {
  const keyOf = opts.keyOf ?? (hit => hit);
  const out = run(query).map(hit => ({ hit, layoutQuery: null }));
  if (!query.trim()) return out;
  const seen = new Set(out.map(r => keyOf(r.hit)));
  for (const variant of layoutQueries(query, opts.physical)) for (const hit of run(variant)) {
    const key = keyOf(hit);
    if (seen.has(key)) continue;
    seen.add(key); out.push({ hit, layoutQuery: variant });
  }
  return out;
}

/**
 * `withLayouts` for a list filtered by a predicate (the question history, the Linked sheet): the items `matches` keeps
 * for the typed query or a converted one, in the list's own order, each with the query that found it.
 * @template T
 * @param {readonly T[]} items
 * @param {(item: T, query: string) => boolean} matches
 * @param {string} query
 * @param {string | null} [physical]
 * @returns {{ hit: T; layoutQuery: string | null }[]}
 */
export function filterWithLayouts(items, matches, query, physical) {
  const found = new Map(withLayouts(query, q => items.filter(item => matches(item, q)), { physical }).map(r => [r.hit, r.layoutQuery]));
  return items.filter(item => found.has(item)).map(item => ({ hit: item, layoutQuery: found.get(item) ?? null }));
}

/**
 * The quiet "Showing results for ..." line: the converted query, only when it finds more than the typed query did.
 * @param {readonly { layoutQuery?: string | null }[]} hits
 * @returns {string | null}
 */
export function layoutHint(hits) {
  const direct = hits.filter(h => !h.layoutQuery).length;
  const counts = new Map();
  for (const h of hits) if (h.layoutQuery) counts.set(h.layoutQuery, (counts.get(h.layoutQuery) ?? 0) + 1);
  const best = [...counts].sort((a, b) => b[1] - a[1])[0];
  return best && best[1] > direct ? best[0] : null;
}

const LAYOUT_PUNCT = { Space: " ", Minus: "-_", Equal: "=+", BracketLeft: "[{", BracketRight: "]}", Backslash: "\\|", Semicolon: ";:", Quote: "'\"", Comma: ",<", Period: ".>", Slash: "/?", Backquote: "`~" };
/**
 * The character a key event's physical key types on US QWERTY, or null.
 * @param {import("./index.d.mts").LayoutKey} e
 */
export function usKey(e) {
  if (/^Key[A-Z]$/.test(e.code)) return e.shiftKey ? e.code.slice(3) : e.code.slice(3).toLowerCase();
  if (/^Digit[0-9]$/.test(e.code)) return e.shiftKey ? ")!@#$%^&*("[Number(e.code.slice(5))] : e.code.slice(5);
  const pair = LAYOUT_PUNCT[e.code];
  return pair ? pair[e.shiftKey && pair.length > 1 ? 1 : 0] : null;
}

/** Append-only reconstruction. Anything the key event cannot explain invalidates it until the field is empty. */
export class LayoutCapture {
  constructor() {
    this.value = "";
    /** @type {string | null} */
    this.rebuilt = "";
    /** @type {{ value: string; rebuilt: string } | null} */
    this.pending = null;
  }
  reset() { this.rebuilt = null; this.pending = null; }
  /**
   * @param {import("./index.d.mts").LayoutKey} e
   * @param {string} value
   * @param {number | null} start
   * @param {number | null} end
   */
  key(e, value, start, end) {
    this.pending = null;
    if (e.isComposing || e.altKey || e.ctrlKey || e.metaKey) { this.reset(); return; }
    if (["Shift", "Control", "Alt", "Meta", "CapsLock"].includes(e.key)) return;
    if (!value) { this.value = ""; this.rebuilt = ""; }
    if (value !== this.value || start !== value.length || end !== start) { this.reset(); return; }
    if (e.key === "Backspace" && this.rebuilt !== null) {
      this.pending = { value: value.slice(0, -1), rebuilt: this.rebuilt.slice(0, -1) }; return;
    }
    if (e.key.length !== 1) { if (!["Enter", "Escape", "Tab"].includes(e.key)) this.reset(); return; }
    const key = usKey(e);
    if (!key || this.rebuilt === null) { this.reset(); return; }
    this.pending = { value: value + e.key, rebuilt: this.rebuilt + key };
  }
  /** @param {string} value @returns {string | null} */
  change(value) {
    this.rebuilt = !value ? "" : this.pending?.value === value ? this.pending.rebuilt : null;
    this.value = value; this.pending = null;
    return this.rebuilt && this.rebuilt !== value ? this.rebuilt : null;
  }
}
