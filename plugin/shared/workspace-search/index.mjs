// Vendored from paseo-plugin-kit v0.5.1-beta.4.1 (workspace-search/index.mjs). Do not edit; change the kit and run `paseo-kit vendor workspace-search <dir>`.
/**
 * The one search over workspaces in Tom's plugins: Follow-up's word matcher and ranking, so the same words find the
 * same workspaces in the same order wherever they're typed. A plugin builds the documents; this only matches and orders.
 *
 * Matching is token based and case-insensitive: every query token must match a word of the document, by exact word,
 * prefix, a single typo (four letters or more) or, from three characters, inside a word. Numbers match exactly or by
 * prefix only. Ranking: the title first (a whole word or word start, then a typo, then inside a word), then linked
 * items, branch and PR, then agent, project and ask. Ties break by score, which weighs the field, a whole phrase, a
 * name that starts with the query, and a little recency.
 *
 * Plain JS with types beside it, no imports. Wrong-keyboard-layout search comes from the caller: pass `withLayouts`
 * from the `layout-swap` module.
 */

const WORD = /[\p{L}\p{N}]+/gu;
/** @param {string} text @returns {{ t: string; start: number; end: number }[]} */
export function tokenize(text) {
  const lower = text.toLowerCase();
  // toLowerCase keeps offsets for the scripts we see here; when it doesn't, fall back to unhighlighted tokens.
  const same = lower.length === text.length;
  const out = [];
  for (const m of lower.matchAll(WORD)) out.push({ t: m[0], start: same ? m.index : 0, end: same ? m.index + m[0].length : 0 });
  return out;
}
/** @param {string} query @returns {string[]} */
export const queryTokens = query => [...new Set(tokenize(query).map(t => t.t))];

/** True when a and b differ by at most one edit (insert, delete, substitute or swap of neighbours). */
export function withinOneEdit(a, b) {
  if (a === b) return true;
  const la = a.length, lb = b.length;
  if (Math.abs(la - lb) > 1) return false;
  let i = 0;
  while (i < la && i < lb && a[i] === b[i]) i++;
  if (la === lb) return a.slice(i + 1) === b.slice(i + 1) || (a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2));
  return la > lb ? a.slice(i + 1) === b.slice(i) : a.slice(i) === b.slice(i + 1);
}

/** How well one query token matches one word, 0 for no match. */
export function tokenMatch(q, t) {
  if (t === q) return 1;
  if (t.startsWith(q)) return 0.85;
  // Numbers are identities (ACME-1312, PR #1402): 1352 isn't a typo of 1312. Exact or a prefix while typing, nothing fuzzy.
  if (/^\d+$/.test(q)) return 0;
  if (q.length >= 4) {
    if (withinOneEdit(q, t)) return 0.55;
    // A typo while still typing: compare against the word's start.
    if (t.length > q.length && withinOneEdit(q, t.slice(0, q.length))) return 0.45;
  }
  if (q.length >= 3 && t.includes(q)) return 0.4;
  return 0;
}

/** How much a match in each field counts. */
export const FIELD_WEIGHT = { name: 100, branch: 70, pr: 70, linked: 60, agent: 55, project: 40, ask: 30 };
/** The rank tier a field's match puts a workspace in: 0 the title, 1 linked items, branch and PR, 2 the rest. */
export const FIELD_TIER = { name: 0, branch: 1, pr: 1, linked: 1, agent: 2, project: 2, ask: 2 };
export const FIELD_LABEL = { name: "Name", branch: "Branch", pr: "PR", linked: "Linked", agent: "Agent", project: "Project", ask: "Ask" };

export function indexDocs(docs) {
  return { entries: docs.map(doc => ({ doc, parts: doc.fields.filter(f => f.text.trim()).map(f => {
    const tokens = tokenize(f.text);
    return { field: f.field, text: f.text, tokens, joined: tokens.map(t => t.t).join(" ") };
  }) })) };
}

const strengthOf = m => m >= 0.85 ? 2 : m >= 0.45 ? 1 : 0;
const LAST = { tier: 2, strength: 0 };
/** A lower tier first, then a stronger title match; hits found only on another keyboard layout after direct ones. */
export function byRank(a, b) {
  const x = a?.rank ?? LAST, y = b?.rank ?? LAST;
  return Number(!!a?.layoutQuery) - Number(!!b?.layoutQuery) || x.tier - y.tier || y.strength - x.strength;
}
const byScore = (a, b) => byRank(a, b) || b.score - a.score || a.title.localeCompare(b.title) || a.key.localeCompare(b.key);
const archivedLast = (a, b) => Number(a.group === "archived") - Number(b.group === "archived") || byScore(a, b);

const DAY = 86_400_000;
/** Every document matching all the query's tokens, best first, archived ones last. An empty query returns nothing. */
export function search(index, query, { now = Date.now(), limit = 60, withLayouts, physical } = {}) {
  if (!queryTokens(query).length) return [];
  const hits = withLayouts
    ? withLayouts(query, q => searchTyped(index, q, now), { keyOf: h => h.key, physical }).map(r => r.layoutQuery ? { ...r.hit, layoutQuery: r.layoutQuery } : r.hit)
    : searchTyped(index, query, now);
  return hits.sort(archivedLast).slice(0, limit);
}

function searchTyped(index, query, now) {
  const qs = queryTokens(query);
  if (!qs.length) return [];
  const phrase = qs.join(" ");
  const hits = [];
  for (const { doc, parts } of index.entries) {
    let score = 0;
    let ok = true;
    const matched = new Map();
    const rank = { tier: 0, strength: 2 };
    for (const q of qs) {
      let best = 0;
      let at = null;
      // This token's best tier, and its best title strength.
      let tier = 2, strength = 0;
      for (const part of parts) for (const token of part.tokens) {
        const m = tokenMatch(q, token.t);
        if (!m) continue;
        tier = Math.min(tier, FIELD_TIER[part.field]);
        if (part.field === "name") strength = Math.max(strength, strengthOf(m));
        const s = m * FIELD_WEIGHT[part.field];
        if (s > best) { best = s; at = part; }
        // Highlight every word the token matches in a part, not only the best one.
        const list = matched.get(part) ?? [];
        if (token.end > token.start && !list.some(r => r[0] === token.start)) list.push([token.start, token.end]);
        matched.set(part, list);
      }
      if (!at) { ok = false; break; }
      score += best;
      rank.tier = Math.max(rank.tier, tier);
      rank.strength = Math.min(rank.strength, strength);
    }
    if (!ok) continue;
    const phraseIn = parts.filter(p => p.joined.includes(phrase)).map(p => FIELD_WEIGHT[p.field]);
    if (qs.length > 1 && phraseIn.length) score += Math.max(...phraseIn) * 0.3;
    // A name that starts with the query beats one that only contains it.
    if (parts.some(p => p.field === "name" && p.joined.startsWith(phrase))) score += 15;
    const t = doc.at ? Date.parse(doc.at) : NaN;
    if (Number.isFinite(t)) score += 8 * Math.exp(-Math.max(0, now - t) / (7 * DAY));
    const name = parts.find(p => p.field === "name");
    const titleRanges = name ? merge(matched.get(name) ?? []) : [];
    const others = parts.filter(p => p.field !== "name" && matched.has(p))
      .sort((a, b) => (matched.get(b).length - matched.get(a).length) || FIELD_WEIGHT[b.field] - FIELD_WEIGHT[a.field]);
    // Say where it matched only when the title alone doesn't explain it.
    const coveredByTitle = qs.every(q => name?.tokens.some(tk => tokenMatch(q, tk.t) > 0));
    const via = !coveredByTitle && others[0] ? { field: others[0].field, text: others[0].text, ranges: merge(matched.get(others[0])) } : null;
    hits.push({ key: doc.key, title: doc.title, group: doc.group, score, titleRanges, via, rank: rank.tier ? { tier: rank.tier, strength: 0 } : rank });
  }
  return hits;
}

function merge(ranges) {
  const sorted = [...ranges].sort((a, b) => a[0] - b[0]);
  const out = [];
  for (const r of sorted) { const last = out.at(-1); if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]); else out.push([...r]); }
  return out;
}

/** A long field cut around its first match so the match stays visible, at most `max` characters plus the ellipses. */
export function excerpt(text, ranges, max = 80, lead = 20) {
  if (text.length <= max || !ranges.length) return { text: text.length <= max ? text : `${text.slice(0, max - 1)}…`, ranges: ranges.filter(r => r[1] <= max - 1) };
  // `lead`: the words kept before the match; a narrow row (a panel section) keeps fewer so the match stays on screen.
  let start = Math.max(0, Math.min(ranges[0][0] - lead, text.length - max));
  // Never cut into an id ("#143", "APP-139"): from the start when the match already fits, else at a word boundary.
  // (A one-line row shows roughly the first 60% of `max` beside its badges, so "fits" means it ends inside that.)
  if (ranges[0][1] <= Math.floor(max * 0.6)) start = 0;
  else if (start > 0 && /\S/.test(text[start - 1])) { const next = text.indexOf(" ", start); if (next >= 0 && next < ranges[0][0]) start = next + 1; }
  const end = Math.min(text.length, start + max);
  const pre = start > 0 ? "…" : "";
  const shift = pre.length - start;
  return { text: `${pre}${text.slice(start, end)}${end < text.length ? "…" : ""}`, ranges: ranges.filter(r => r[0] >= start && r[1] <= end).map(r => [r[0] + shift, r[1] + shift]) };
}
