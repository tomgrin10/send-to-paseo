#!/usr/bin/env node
// Exports every PNG Send to Paseo ships from the one source, plugin/assets/icon.svg.
// Run from extension/: `npm run icons` (uses its @resvg/resvg-js devDependency). Commit the outputs.
import { createRequire } from "node:module";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { SLACK_ICON_PX, clientModule, squareSvg } from "./slack-icon.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const { Resvg } = createRequire(join(root, "extension/package.json"))("@resvg/resvg-js");
const svg = readFileSync(join(root, "plugin/assets/icon.svg"), "utf8");
// 16 px hint: the mark's ~1 px line turns grey at 16 px, so that size alone draws the glyph strokes 1.3x
// heavier (1.5x closes the loops into a blob). The tile hairline (stroke-width 2) is left alone.
const HINT = { 16: 1.3 };
const hinted = (k) =>
  svg.replace(/stroke-width="([\d.]+)"/g, (m, w) => (w === "2" ? m : `stroke-width="${(Number(w) * k).toFixed(2)}"`));
const render = (px) =>
  new Resvg(HINT[px] ? hinted(HINT[px]) : svg, { fitTo: { mode: "width", value: px } }).render().asPng();

const outputs = [
  ["plugin/assets/icon.png", 256], // Paseo plugin icon (paseo-plugin.json) and README header
  ["docs/chrome-web-store/icon-128.png", 128], // Chrome Web Store listing
  ...[16, 32, 48, 128].map((px) => [`extension/public/icons/icon-${px}.png`, px]), // manifest + toolbar
];
for (const [file, px] of outputs) {
  writeFileSync(join(root, file), render(px));
  console.log(`${file} (${px} px)`);
}
// The icon people give their own Slack app: the file the setup links to, and the copy it draws.
writeFileSync(join(root, "docs/media/slack-app-icon.png"), new Resvg(squareSvg(svg), { fitTo: { mode: "width", value: SLACK_ICON_PX } }).render().asPng());
writeFileSync(join(root, "plugin/client/slack-app-icon.ts"), clientModule(svg));
console.log(`docs/media/slack-app-icon.png (${SLACK_ICON_PX} px), plugin/client/slack-app-icon.ts`);
