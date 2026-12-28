// Vendored from paseo-plugin-kit v0.5.1-beta.4.1 (layout-swap/index.d.mts). Do not edit; change the kit and run `paseo-kit vendor layout-swap <dir>`.
// Types for layout-swap/index.mjs (plain JS, so a standalone script can inline it).
export type LayoutKey = { key: string; code: string; shiftKey?: boolean; ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean; isComposing?: boolean };
export function swapLayout(text: string, target: "english" | "hebrew"): string;
export function layoutQueries(query: string, physical?: string | null): string[];
export function withLayouts<T>(query: string, run: (query: string) => readonly T[], opts?: { keyOf?: (hit: T) => unknown; physical?: string | null }): { hit: T; layoutQuery: string | null }[];
export function filterWithLayouts<T>(items: readonly T[], matches: (item: T, query: string) => boolean, query: string, physical?: string | null): { hit: T; layoutQuery: string | null }[];
export function layoutHint(hits: readonly { layoutQuery?: string | null }[]): string | null;
export function usKey(e: LayoutKey): string | null;
export class LayoutCapture {
  reset(): void;
  key(e: LayoutKey, value: string, start: number | null, end: number | null): void;
  change(value: string): string | null;
}
