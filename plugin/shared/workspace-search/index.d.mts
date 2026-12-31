// Vendored from paseo-plugin-kit v0.5.1-beta.4.2 (workspace-search/index.d.mts). Do not edit; change the kit and run `paseo-kit vendor workspace-search <dir>`.
// Types for workspace-search/index.mjs (plain JS, so a standalone script can inline it).
export type Token = { t: string; start: number; end: number };
export type Range = [start: number, end: number];
export type SearchField = "name" | "branch" | "pr" | "linked" | "agent" | "project" | "ask";
export type SearchDoc<G extends string = string> = {
  key: string;
  title: string;
  /** "archived" sorts after everything else; other groups are the caller's. */
  group: G | "archived";
  at: string | null;
  fields: { field: SearchField; text: string }[];
};
export type SearchIndex<G extends string = string> = { entries: { doc: SearchDoc<G>; parts: { field: SearchField; text: string; tokens: Token[]; joined: string }[] }[] };
/** `tier`: the worst field tier any token needed. `strength` (title tier): 2 a word or its start, 1 a typo, 0 inside a word. */
export type Rank = { tier: 0 | 1 | 2; strength: 0 | 1 | 2 };
export type SearchHit<G extends string = string> = {
  key: string;
  title: string;
  group: G | "archived";
  score: number;
  titleRanges: Range[];
  /** Where it matched when that's not the title. */
  via: { field: SearchField; text: string; ranges: Range[] } | null;
  rank?: Rank;
  /** The query read on another keyboard layout; absent on direct hits. */
  layoutQuery?: string;
};
export type WithLayouts = <T>(query: string, run: (query: string) => readonly T[], opts?: { keyOf?: (hit: T) => unknown; physical?: string | null }) => { hit: T; layoutQuery: string | null }[];
export const FIELD_WEIGHT: Record<SearchField, number>;
export const FIELD_TIER: Record<SearchField, 0 | 1 | 2>;
export const FIELD_LABEL: Record<SearchField, string>;
export function tokenize(text: string): Token[];
export const queryTokens: (query: string) => string[];
export function withinOneEdit(a: string, b: string): boolean;
export function tokenMatch(q: string, t: string): number;
export function indexDocs<G extends string>(docs: readonly SearchDoc<G>[]): SearchIndex<G>;
export function byRank(a: Pick<SearchHit, "rank" | "layoutQuery"> | undefined, b: Pick<SearchHit, "rank" | "layoutQuery"> | undefined): number;
export function search<G extends string>(index: SearchIndex<G>, query: string, opts?: { now?: number; limit?: number; withLayouts?: WithLayouts; physical?: string | null }): SearchHit<G>[];
export function excerpt(text: string, ranges: Range[], max?: number, lead?: number): { text: string; ranges: Range[] };
