#!/usr/bin/env node
/**
 * esbuild bundler for the extension.
 *
 * MV3 content scripts are classic scripts — they cannot use ESM `import`. So
 * every entry point is bundled to a self-contained IIFE. Sources stay
 * TypeScript; nothing is hand-written into dist/.
 *
 * Usage:
 *   node build.mjs                         -> dist/       (shipping build)
 *   node build.mjs --test --port 4173      -> dist-test/  (adds localhost:4173
 *                                             to the adapter host allowlist and
 *                                             to the content-script matches)
 *   node build.mjs --watch
 *
 * THE LOADED-UNPACKED ROOT IS `extension/dist` (or `extension/dist-test`).
 * It contains manifest.json at its top level and nothing else is loadable.
 */

import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const here = dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const isTest = argv.includes("--test");
const watch = argv.includes("--watch");
const portArg = argv[argv.indexOf("--port") + 1];
const testPort = argv.includes("--port") ? Number(portArg) : 4173;
// The e2e suite's mock bridge ports. Defaults to the real 7788, but the suite
// overrides it because the actual Paseo plugin may already own that port.
//
// Comma-separated, because the multi-host tests run TWO mock bridges and each
// needs its own pre-granted host_permissions entry: `chrome.permissions.request`
// needs a user gesture, so a test build cannot consent to an extra origin at
// runtime the way the options page does.
const bridgePortArg = argv[argv.indexOf("--bridge-port") + 1];
const testBridgePorts = argv.includes("--bridge-port")
  ? String(bridgePortArg)
      .split(",")
      .map((p) => Number(p.trim()))
      .filter((p) => Number.isInteger(p) && p > 0)
  : [7788];

const outdir = join(here, isTest ? "dist-test" : "dist");

/* -------------------------------------------------------------------------- */
/* host injection                                                             */
/* -------------------------------------------------------------------------- */

// Shipping builds get an EMPTY extra-host list: no localhost ever reaches a
// real artifact. The test build injects the fixture server's origin instead of
// the adapter hardcoding it.
const extraHosts = isTest
  ? [`localhost:${testPort}`, `127.0.0.1:${testPort}`]
  : [];

/* -------------------------------------------------------------------------- */
/* icons                                                                      */
/* -------------------------------------------------------------------------- */

// One icon for everything Send to Paseo ships: plugin/assets/icon.svg (Paseo's mark with an arrow
// coming into it, on the plugin family's tile). The PNG sizes are exported from it by
// `npm run icons` (scripts/icons.mjs) and committed, so the build only copies them.
const ICON_SIZES = [16, 32, 48, 128];

function writeIcons() {
  mkdirSync(join(outdir, "icons"), { recursive: true });
  for (const size of ICON_SIZES) {
    copyFileSync(join(here, "public/icons", `icon-${size}.png`), join(outdir, "icons", `icon-${size}.png`));
  }
}

/* -------------------------------------------------------------------------- */
/* static assets                                                              */
/* -------------------------------------------------------------------------- */

function writeStatic() {
  const manifest = JSON.parse(readFileSync(join(here, "public/manifest.json"), "utf8"));
  if (isTest) {
    for (const cs of manifest.content_scripts) {
      // Mirror each shipping script's path coverage so a test-only match
      // cannot hide a missing registration on Graphite's inbox/entry page.
      const paths = [...new Set(cs.matches.map((match) => new URL(match).pathname))];
      const extraMatches = extraHosts.flatMap((host) =>
        paths.map((path) => `http://${host}${path}`),
      );
      cs.matches = [...cs.matches, ...extraMatches];
    }
    for (const port of testBridgePorts) {
      const bridgePattern = `http://127.0.0.1:${port}/*`;
      if (!manifest.host_permissions.includes(bridgePattern)) {
        manifest.host_permissions = [...manifest.host_permissions, bridgePattern];
      }
    }
    manifest.name = `${manifest.name} (test build)`;
  }
  writeFileSync(join(outdir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  writeFileSync(
    join(outdir, "options.html"),
    readFileSync(join(here, "public/options.html"), "utf8"),
  );
  // The content script draws Lucide paths (src/content/ui/dom.ts), so the shipping ZIP carries Lucide's ISC notice.
  writeFileSync(
    join(outdir, "LICENSE.lucide"),
    readFileSync(join(here, "public/LICENSE.lucide"), "utf8"),
  );
  writeIcons();
}

/* -------------------------------------------------------------------------- */
/* bundle                                                                    */
/* -------------------------------------------------------------------------- */

const options = {
  entryPoints: {
    content: join(here, "src/content/index.ts"),
    mainworld: join(here, "src/content/mainworld.ts"),
    background: join(here, "src/background/index.ts"),
    options: join(here, "src/options/index.ts"),
  },
  outdir,
  bundle: true,
  format: "iife", // MV3 content scripts cannot use ESM imports
  target: ["chrome111"],
  platform: "browser",
  sourcemap: isTest ? "inline" : false,
  minify: false, // keep dist readable; this is a dev-loaded extension
  legalComments: "none",
  logLevel: "info",
  define: {
    __STP_EXTRA_HOSTS__: JSON.stringify(extraHosts),
    // The button's workspace refresh window (content/index.ts). The test build
    // shortens it so e2e can prove the once-a-minute rule without waiting one.
    __STP_REFRESH_MS__: String(isTest ? 4000 : 60000),
  },
};

rmSync(outdir, { recursive: true, force: true });
mkdirSync(outdir, { recursive: true });

if (watch) {
  const ctx = await esbuild.context(options);
  writeStatic();
  await ctx.watch();
  console.log(`[build] watching -> ${outdir}`);
} else {
  await esbuild.build(options);
  writeStatic();
  console.log(
    `[build] ${isTest ? "TEST" : "shipping"} build -> ${outdir}` +
      (isTest ? ` (extra hosts: ${extraHosts.join(", ")}; bridge ports ${testBridgePorts.join(", ")})` : ""),
  );
}
