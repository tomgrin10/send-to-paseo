# Send to Paseo — Chrome extension (MV3)

Puts a **Send to Paseo** button on Graphite **and github.com** PR pages. Click it, type an
instruction, and choose whether a new Paseo agent starts or the workspace's main agent continues —
creating a worktree workspace if none exists.

| Site | Content-script match | Anchor |
| --- | --- | --- |
| Graphite | `https://app.graphite.com/*`, `https://app.graphite.dev/*` | before **Review Changes** in the PR header |
| GitHub | `https://github.com/*/*/pull/*` | appended to the PR header action row, right of **Code** |

The extension never talks to the Paseo daemon. It talks only to the `send-to-paseo`
plugin's local HTTP bridge, over the frozen contract in [`../CONTRACT.md`](../CONTRACT.md).

Both scripts load on every Graphite app route so opening a PR from the inbox works without
reloading. The adapter mounts the button and resolves workspaces only on PR URLs.

---

## ⚠️ Three things that will silently break if you change them

**1. `mainworld.js` must stay a `world: "MAIN"` content script.**

A content script runs in an **isolated world**: it shares the DOM with the page but has its
own JS wrappers for every global, `history` included. Patching `history.pushState` from the
isolated content script therefore does **not** observe the page's own navigations —
Graphite's router calls the *page's* `history.pushState`, and the isolated patch never
fires. The button would then keep pointing at the PR you first loaded while you browsed the
stack, and a send would go to the wrong PR.

So the patch lives in `src/content/mainworld.ts`, registered as a second content script with
`"world": "MAIN"` in the manifest, and hands the signal to the isolated world as a DOM
`CustomEvent` (DOM events *do* cross worlds). If you ever "simplify" this by folding the two
scripts together, SPA navigation detection dies quietly — the extension will look fine on a
cold page load and be wrong on every subsequent PR. `test/e2e.mjs` case 8 is the guard: it
calls `history.pushState` from the page's MAIN world and asserts the next `/v1/resolve`
carries the new PR number.

There is a 1 s `location.href` poll as a backstop for the case where a page CSP blocks the
MAIN-world script, but it is a safety net, not the mechanism.

**2. The contract-version gate is intentionally not cached.**

`requireCompatibleContract()` pings before every `/v1/resolve` **and** every `/v1/send`. An
earlier draft memoised it for 60 s, which meant a plugin updated while the composer sat
open could still be sent to. CONTRACT.md says the extension must *refuse to send* on a
mismatch; that is a guarantee, and one loopback round trip is far cheaper than the call it
guards.

**3. `containKeyboard()` is not defensive tidying — the composer does not work without it.**

Shadow DOM isolates CSS, not events. Keyboard events are `composed`, so they escape our
shadow root, and outside it they are **retargeted**: Graphite's global listeners see
`event.target === <send-to-paseo-popover>`, never our `<textarea>`. Its shortcut layer asks
"is the user typing in a text field?", sees an opaque custom element, answers no, and
consumes the keystroke — stealing focus in the process. Measured on live Graphite: typing
`Fix merge conflicts? c/j k n p a g r` into the popover produced the literal value `"x "`.

**GitHub is the same hazard.** `@github/hotkey` runs the same `isFormField(event.target)`
check behind `s`, `/`, `c`, `t`, `g c`, `j`/`k`. Measured on live github.com 2026-09-01: 390
key-listener registrations, of which `keydown` globals are 45 on `document` in capture, 20 on
`document` in bubble and 2 on `window` in capture — and **zero** on `window` in bubble, which
makes GitHub slightly *more* containable than Graphite. Live, with containment on: 0
bubble-phase hits, 66 capture-phase, value byte-exact, focus retained.

`src/content/ui/keyboard.ts` stops the composed keyboard, composition and clipboard events at
the shadow host in **bubble** phase — late enough that our own in-shadow handlers have already
run (Cmd/Ctrl+Enter still sends), and without `preventDefault`, so characters still land in the
textarea. Both shadow hosts get it. Any new surface that takes input needs it too.

**This is why the Target dropdown renders inside the popover's own shadow root** rather than
being portalled into a host of its own next to `<body>`. Its search box is a second text input,
i.e. exactly "a new surface that takes input"; being a child of the card means it inherits the
one `containKeyboard()` the popover already installed. Cases **19b** and **28b** type the same
shortcut-shaped string into that search box on both sites and assert the same three things
(byte-exact value, focus retained, zero bubble-phase hits).

Read that file's header comment before touching key handling; it also records the ceiling —
`window`-capture listeners are unreachable from a `document_idle` content script.
`test/e2e.mjs` case **19** (Graphite) and case **28** (GitHub) are the guards, and both type
with real keystrokes because `locator.fill()` dispatches none and cannot see this class of bug
at all.

---

## Build

```bash
cd extension
npm install
npm run build        # -> extension/dist        (this is the load-unpacked root)
npm run typecheck    # must be clean
```

Other scripts:

| Script | What it does |
| --- | --- |
| `npm run build` | Shipping build into `extension/dist/`. |
| `npm run build:test` | Test build into `extension/dist-test/` (mirrors each shipping content script's path matches on the fixture-server host — used only by the e2e suite). |
| `npm run watch` | Rebuild `dist/` on change. Reload the extension in `chrome://extensions` to pick changes up. |
| `npm run typecheck` | `tsc --noEmit`. |
| `npm run test:e2e` | Real Chromium end-to-end suite, headless by default — `STP_HEADED=1` to watch it (see [VERIFICATION.md](VERIFICATION.md)). |
| `npm run verify` | typecheck + build + e2e. |

### Why esbuild

MV3 content scripts are classic scripts and cannot use ESM `import`, so each entry point
is bundled into a self-contained IIFE by `build.mjs`. Sources stay TypeScript; nothing in
`dist/` is hand-written, and `dist/` is gitignored.

Bundles produced:

| File | Runs in |
| --- | --- |
| `content.js` | Content script, **isolated world** — injection, popover, SPA lifecycle. |
| `mainworld.js` | Content script, **MAIN world** — nothing but the `history.pushState`/`replaceState` patch (see "SPA lifecycle"). |
| `background.js` | Service worker — owns the token, performs every `fetch`. |
| `options.js` | Options page. |

Icons come from one source, `plugin/assets/icon.svg`. `npm run icons` exports the PNG sizes into
`public/icons/` (and the plugin and store copies); `build.mjs` copies them into `dist/`.

## Load unpacked

**The load-unpacked root is `extension/dist`** — the directory containing `manifest.json`.
Not `extension/`, not `extension/public/`.

1. `npm run build`
2. Open `chrome://extensions`
3. Turn on **Developer mode**
4. **Load unpacked** → select `<repo>/extension/dist`

Chrome derives a stable extension ID from that directory path, so the pairing token
survives reloads as long as you don't move the folder.

## Pair with the bridge

1. In Paseo, open the **send-to-paseo** plugin surface and copy the **pairing token**.
   (It also lives at `$PASEO_HOME/plugin-data/send-to-paseo/settings.json`, mode `0600`.)
2. The settings page opens by itself the first time the extension is installed. Later, click
   the extension's toolbar icon, **Open setup** in the popover, the cog in the composer's
   header, or **Details → Extension options**.
3. Paste the token (**Paste** reads the clipboard and tests straight away). Settings save as
   you type.
4. Click **Test connection**. It tells you which of these you have:

   | Result | Meaning |
   | --- | --- |
   | green **Connected to _machine_** | Token accepted. Shows the Paseo and plugin versions; hover for the contract version and server id. The **Default provider** dropdown is now populated from the bridge. |
   | amber **Paste your token to finish** | The plugin is running but no token is stored. Paste one. |
   | red **Token rejected** | The plugin is running and refused this token. Copy it again. |
   | red **Bridge not running** | Nothing answered on this computer's bridge URL. `paseo plugin ls` should list `send-to-paseo` as running. (A remote direct connection says **Can't reach the Paseo bridge** instead.) |
   | red **Chrome hasn't been given access to this bridge** | Advanced direct mode only: press **Grant access to this address** on that connection. |
   | red **Update required** | Plugin and extension speak different contract versions. Sends are blocked until you update one of them. |
   | amber **Paseo isn't responding** | The bridge is up but its Paseo daemon didn't answer. Start the Paseo app. |

   Until pairing is done, the **Send to Paseo** button on a PR carries a small ×, and
   the popover shows a two-step **Connect to Paseo** card instead of an error.

   These are distinguishable because `GET /v1/ping` takes *optional* auth: without a token
   it still returns 200 (liveness), with a valid token it returns `paired: true` plus the
   full provider list, and with an invalid token it returns 401.

5. Optionally pick a **Default provider**. The list is the union of what every connected machine
   reports, so it is real — leave it on *(use each host's own default)* to defer to each
   plugin's own setting. It is applied to whichever host a send lands on, when that host
   offers it.
6. Open a Graphite PR (`https://app.graphite.com/github/pr/...`) or a GitHub PR
   (`https://github.com/{owner}/{repo}/pull/{n}`) and click **Send to Paseo**.

Simple setup always uses `http://127.0.0.1:7788` on the Browser machine. If the Primary Paseo
plugin uses a different port, switch to **Advanced: connect the browser directly to each Paseo
machine**, change the URL, and grant the exact permission.

### More than one Paseo machine

The extension does not configure them in the normal flow. On an Additional Paseo machine, use
**Share this Paseo machine** to enable private access and copy its connection code. Paste the code
into **Paseo machines** on the Primary Paseo machine. Chrome remains paired only to the Primary
loopback bridge; that plugin fans out resolves and proxies the chosen send.

A connection code contains the Additional machine's tailnet-only HTTPS address and token. Treat it
as a password. Machine names, provider and mode catalogs, failures, and workspace candidates come
back as separate routed slices, so the existing merged picker still shows the correct per-machine
data. An unavailable Additional machine is one warning row, not a failure of the whole composer.

<details>
<summary>Advanced direct mode</summary>

The old browser-to-every-machine design is retained under **Advanced: connect the browser directly
to each Paseo machine**. Each direct connection owns its URL and token and needs an exact Chrome
permission. Use it for unusual network layouts or to keep an existing setup unchanged. Tailscale
Serve and SSH tunnel instructions are in the repository root README; SSH tunnels end with their
terminal process and are not the recommended durable setup.

</details>

## Security model

The bridge can start agents that execute code on your machine, so its bearer token is
treated as a real credential:

- **Tokens live only in the service worker.** They are stored in `chrome.storage.local`
  and read exclusively by `src/background/bridge-client.ts`. The content script posts
  *intents* over `chrome.runtime.sendMessage`; the service worker performs every HTTP
  request and attaches the `Authorization` header. Simple mode stores only the Primary machine's
  token. Advanced direct mode stores one token per browser connection, and a request is
  built from the `HostConfig` it is going to — there is no ambient "the token".
- **`content.js` and `mainworld.js` contain no credential code at all** — no `Bearer`, no
  `Authorization`, no `chrome.storage`. The e2e suite asserts this statically against the
  built bundles *and* dynamically by scanning the page's DOM, shadow roots, attributes,
  `window`, `localStorage` and `sessionStorage` for the token string.
- Requests are sent with `credentials: "omit"`; the bridge does not send
  `Access-Control-Allow-Credentials`.
- The MAIN-world script is deliberately ~30 lines of navigation plumbing and nothing else,
  because it shares a JS context with Graphite's own code.
- **Only `http://127.0.0.1:7788/*` is a required host permission.** Simple mode needs nothing else.
  In Advanced direct mode, every other supported bridge
  origin is consented to per host through **Grant access to this address**. The manifest declares
  HTTPS origins as optional so Chrome can grant the exact remote origin at runtime; remote plain
  HTTP is never declared or accepted. A Chrome match pattern's
  host makes the port a don't-care, so the `http://127.0.0.1/*` optional permission covers any
  tunnel port without the manifest listing them — multi-host support widened nothing.
  `bridge-client.ts` checks the permission *before* fetching, because a blocked fetch fails as
  a bare network error that reads as "the bridge is down".

## Architecture

```
extension/
  build.mjs                     esbuild bundler + manifest/asset/icon emit
  public/manifest.json          MV3 manifest (source of truth; copied to dist/)
  public/options.html           options page markup + styles
  src/shared/contract.ts        client-side mirror of CONTRACT.md v1
  src/shared/errors.ts          error code -> specific headline + next step
  src/shared/format.ts          prose -> text + <code>; owns command formatting
  src/shared/messages.ts        content <-> service-worker intent protocol
  src/shared/merge.ts           merges several machine slices into one ranking (pure)
  src/background/index.ts       expands primary-plugin routes; direct-mode fan-out
  src/background/bridge-client.ts  per-host HTTP client; the only token reader
  src/background/settings.ts    chrome.storage access; the host list + its migration
  src/content/index.ts          injection loop + SPA lifecycle (site-agnostic)
  src/content/mainworld.ts      MAIN-world history patch
  src/content/popover.ts        shadow-DOM composer (target / instruction / provider / mode)
  src/content/bridge.ts         chrome.runtime.sendMessage wrapper
  src/content/ui/combobox.ts    the searchable, non-native Target picker
  src/content/ui/keyboard.ts    containKeyboard() — see item 3 at the top
  src/content/ui/{button,styles,dom}.ts
  src/content/adapters/
    types.ts                    the SiteAdapter interface
    index.ts                    registry + injectable host allowlist
    graphite.ts                 Graphite adapter
    github.ts                   GitHub adapter
  src/options/index.ts          options page logic
```

### The `SiteAdapter` seam

Everything site-specific hides behind the five required members of `SiteAdapter`
(`matches`, `parse`, `findStackPrNumbers`, `findAnchor`, `styleHint`). `src/content/index.ts`
contains no Graphite selector — not even for labelling the anchor rung, which the adapter
reports via the optional `rung` field on its `findAnchor()` result.

The seam held: adding GitHub was a new file in `adapters/`, one line in `adapters/index.ts`,
one match pattern per content script in `public/manifest.json`, and a `styleHint` branch in
`ui/styles.ts`. Not one line of `src/content/index.ts`, `popover.ts`, `bridge.ts`,
`ui/button.ts` or `ui/keyboard.ts` changed. (`mainworld.ts` gained three extra event
listeners, but site-agnostically — see "SPA lifecycle".)

Adding a third site is the same shape: implement `SiteAdapter`, register it in
`adapters/index.ts` with the `EXTRA_HOSTS` injection, add manifest matches, add a
`styleHint()` branch.

### PR identity comes from the URL

Graphite: `/github/pr/{owner}/{repo}/{number}/{slug}`.
GitHub: `/{owner}/{repo}/pull/{number}` plus any tab (`/commits`, `/checks`, `/changes` —
note the new diff experience renamed "Files changed" from `/files` to `/changes`; both
resolve and both match).

That URL is the only source of `owner`/`repo`/`number` on either site.

The single permitted DOM scrape is Graphite's stack sibling PR numbers from
`a[href^="/github/pr/{owner}/{repo}/"]` — structural, so it survives hash rotation — with the
current PR filtered out, because Graphite includes it.

**On GitHub `findStackPrNumbers()` returns `[]`, deliberately.** GitHub renders no stack, and
since 2026-09-01 the bridge derives the stack authoritatively from `gh pr list`
(`plugin/server/gh.ts` → `viewStackGraph`) using only the PR's own head branch. The field is
now a supplement for members that graph cannot see — i.e. **closed or merged** stack PRs,
since `listOpenPrs` lists open ones only. There is no structural place on a GitHub PR page to
read those from, so nothing is invented. `test/fixtures/github-pr-no-anchor.html` deliberately
contains `/pull/{n}` links and test 26 asserts `stackPrNumbers` stays `[]` anyway.

### Surviving Graphite's class-name rotation

Graphite ships CSS-module class names whose hash suffix changes on every deploy. All
selectors use attribute-**contains** matching (`[class*="PullRequestPageHeader_prPageHeader"]`).
The anchor ladder is:

1. the PR header action row, inserted **before** the `Review Changes` button
   (found via `[class*="ReviewChangesAction_"]`, then by button text as a backstop)
2. `[class*="MetadataSection_prInfoGroup"]`, appended
3. a fixed-position floating button

`test/fixtures/graphite-pr-rotated.html` is the same DOM with all 41 hashes rotated, and
the e2e suite asserts injection still lands on rung 1 there.

### Surviving GitHub's class-name rotation — yes, GitHub too

The PR header is Primer React, and its CSS-module class names carry rotating hash suffixes
in exactly the same way (`prc-PageHeader-Actions-wawWm`). The skeleton this adapter replaced
claimed GitHub had "real, stable data-testids"; it does not — there is **not one**
`data-testid` in the PR header, and the legacy `#partial-discussion-header` /
`.gh-header-actions` vocabulary is entirely gone. Everything measured is in
[`../test/fixtures/github-dom-notes.md`](../test/fixtures/github-dom-notes.md).

The GitHub anchor ladder:

1. `[class*="prc-PageHeader-Actions"]`, appended — the real action row next to **Code**
   (`display:flex; gap:8px`, so no margin of ours is needed). Present on every PR sub-route
   and on merged PRs.
2. `.gh-header-actions` (legacy Rails), appended. Not observed on live github.com in 2026-09;
   kept because it is two lines and Enterprise Server trails dotcom.
3. `[class*="prc-PageHeader-TitleArea"]`, appended — first match is the real header, the
   second is the sticky scrolled clone.
4. `nav[aria-label="Pull request navigation"]`, appended — the one semantic, unhashed hook.
   Only rung 4 because it is absent on some PR views.
5. `#partial-discussion-header` (legacy).
6. a fixed-position floating button.

`test/fixtures/github-pr-rotated.html` is the same DOM with all 47 Primer/CSS-module hashes
rotated (`test/fixtures/rotate.mjs` now handles both the `Name__hash` and the
`prc-Component-Part-hash` shapes), and test 21b asserts injection still lands on rung 1.

### SPA lifecycle

- `history.pushState` / `replaceState` are patched **in the MAIN world** — see the warning
  at the top of this file for why this is not optional. Verified on live github.com: Turbo
  calls `history.pushState` on **every** soft navigation, both a same-PR tab switch and a
  cross-page visit, so this one mechanism covers GitHub as well.
- `mainworld.ts` additionally re-announces on `turbo:load`, `turbo:render` and `soft-nav:end`,
  listened for unconditionally. This is site-agnostic by construction — they are just event
  names, and none of them ever fires on Graphite. They are belt-and-braces, not the mechanism:
  a same-PR tab switch fires only `soft-nav:*` while a cross-page Turbo visit fires the full
  `turbo:*` set, and `turbo:render` swaps DOM *after* the URL has already changed.
- Plus `popstate`, a debounced `MutationObserver` on the adapter's `observeTarget()`
  (`[data-testid="graphite-app-wrapper"]` on Graphite; `#repo-content-turbo-frame` on GitHub —
  measured to survive a cross-page Turbo navigation by element identity, unlike `react-app`,
  which is replaced), and a 1 s `location.href` poll as a backstop in case a page CSP blocks
  the MAIN-world shim.
- Injection is idempotent, guarded on the `data-send-to-paseo` marker attribute, and
  performs zero DOM writes when nothing changed — so a noisy observer cannot feed itself.
- Navigating to a different PR tears the old button down and re-creates it, so a stale PR
  number can never be sent.

### Style isolation

The button and the popover each live in their own shadow root, with all CSS injected as a
`<style>` inside it. The host page's stylesheets cannot reach in and ours cannot leak out.
Light and dark both come from `prefers-color-scheme` on custom properties.

`styleHint()` picks the visual language. The **GitHub** branch imitates Primer's default
button — 32px tall, `0 12px` padding, 8px gap, 6px radius, `500 14px` — with every colour
taken from GitHub's own tokens (`--button-default-bgColor-rest`, `--button-default-fgColor-rest`,
`--button-default-borderColor-rest`, `--focus-outlineColor`) and the measured value as a
fallback. Custom properties are *inherited* properties, so they cross the shadow boundary:
that one fact is why the button re-themes with `data-color-mode="auto"`, an explicit
`data-color-mode="dark"` and any custom Primer theme, with no JS and no re-render. Verified
live — every measured property of our button is byte-identical to GitHub's own **Code**
button in both themes.

Style isolation is all a shadow root buys you, though — **events still cross it**, which is
what `containKeyboard()` exists to deal with. See item 3 above.

### The Target combobox

The Target picker is **not** a `<select>`. A native select cannot be filtered, and a real Paseo
install has dozens of workspaces; the one thing the user reliably knows is the workspace
*name*. So `src/content/ui/combobox.ts` renders a trigger button plus a panel containing a
search input and a `role="listbox"`.

- **What the query matches**, case-insensitively, on substrings: the workspace label, the
  branch name, the reason tag (`exact match`, `stack #941`, `same project`), and the PR number
  of the create row — typed bare or with a `#`, because the haystack carries both spellings.
  Whitespace splits the query into tokens that must *each* appear somewhere, in any order, so
  `auth stack` finds the stack workspace whose slug contains "auth". The haystack is built
  separately from the visible label (`candidateSearchText()` in `popover.ts`), not scraped from
  it — "create" and "new worktree" match the create row even though it does not say either.
- **Keys.** ArrowDown/ArrowUp move the active row and **wrap** at both ends; Home/End jump;
  Enter commits the active row; **Tab commits the active row and hands focus on to the
  instruction box**, Shift+Tab closes the dropdown without committing and retreats to the
  trigger. Typing a printable character on the closed trigger opens the list and seeds the
  query with it. Committing anything moves focus to the instruction box, which is what lets a
  keyboard-only user finish with ⌘/Ctrl+Enter and never touch the mouse (case 31).
- **Esc and click-outside layer.** The popover owns a document-level *capturing* `keydown`
  listener, so it sees Escape before the event has even descended into the shadow tree — a
  listener on the search input could never win that race. It therefore asks the combobox first
  (`handleEscape()`): dropdown open → close the dropdown only and refocus the trigger; dropdown
  closed → close the popover. `pointerdown` layers the same way: inside the card but outside
  the dropdown closes the dropdown, outside the card closes everything. Case 32.
- **It grows the card**, because the panel is in normal flow (an absolutely-positioned one
  would be clipped by the card's `overflow: hidden`). Every open, close and refilter calls back
  into `position()` so the card re-anchors, the option list is capped at `min(216px, 34vh)` and
  scrolls, and `.card` itself is capped at `calc(100vh - 24px)` with the body as the scroller —
  without that cap the open dropdown overflowed a 620px-tall window by 50px, which `position()`
  can clamp but not shrink. Case 14 asserts all four edges with the dropdown open.
- **ARIA.** `role="combobox"` on the input with `aria-expanded`, `aria-controls` and
  `aria-activedescendant`; `role="listbox"` on the panel; `role="option"` with `aria-selected`
  on each row; `aria-haspopup="listbox"` + `aria-expanded` on the trigger. An empty result set
  renders a visible **No workspace matches** row (a sibling of the listbox, not a child of it —
  a listbox whose children are not options is invalid ARIA) and Enter is then a no-op that
  leaves the existing selection alone.
- **Test hooks.** `data-stp-candidates` stays on the trigger, and its `textContent` is exactly
  the committed option's label (the caret is a CSS `::after`, deliberately, so it does not end
  up in that string). Plus `data-stp-combobox[data-stp-combo-open]`, `data-stp-combo-search`,
  `data-stp-combo-list`, `data-stp-combo-option[data-stp-index][data-stp-active]` and
  `data-stp-combo-empty`. Option rows exist **only while the dropdown is open**, so a test
  cannot read a stale list — it has to drive the real widget.

Agent, Provider and Mode are native `<select>`s. They are short, closed lists that nobody needs
to search. Agent chooses **Create a new agent** or **Use main agent** for this send, initialized
from the selected host's plugin preference. Provider and Mode render only when the selected
target will start a new agent; when reusing main, the target summary names that root agent instead.
Create targets and workspaces without a reusable root agent disable the unavailable main option.

### Contract handling

The client mirror of CONTRACT.md v1 lives in `src/shared/contract.ts`, and
`src/shared/errors.ts` types its presentation table as
`Record<ContractErrorCode | LocalErrorCode, PresentedError>` — so forgetting to handle a new
error code is a **compile** error, not a runtime "failed".

Specific behaviours worth knowing:

- **`GET /v1/ping` auth is optional.** The extension uses both forms deliberately: without
  a token for a pure liveness check, with one to validate pairing and fetch providers.
- **`contract` mismatch refuses everything.** Not just `/v1/send` — the popover won't even
  resolve, so you find out before typing. **Per host**, though: two paired machines can easily
  be on different plugin versions, and one being stale must block sends to itself only. A
  mismatched host gets its own warning row and is never sent a resolve.
- **`machine.name` on `/v1/ping` is additive and optional.** A plugin that predates it omits
  `machine` entirely, and that host is then labelled by its URL authority rather than treated as
  an error.
- **`dryRun` is always present on a 200 send** and is surfaced distinctly: amber headline,
  a `DRY RUN` badge, and an explicit "nothing was sent" note. A new-agent dry run labels its
  synthetic deep link; a main-agent dry run links to the real, unchanged agent.
- **`error.message` is plain prose; `hint` carries bare shell commands.** All code
  formatting happens client-side in `src/shared/format.ts`, against an exact-match list of
  known commands (`KNOWN_COMMANDS` in `src/shared/errors.ts`) rather than a regex that
  might mangle ordinary prose. Nothing from the bridge is ever parsed as HTML.
- **`prompt` is 1..16000 Unicode code points** after trim, counted with `[...text].length`
  so an emoji counts as one. The 64 KiB body cap is separate and enforced by the bridge.
- **Permission mode is a first-class field for newly created agents.** `/v1/ping` and
  `/v1/resolve` carry a flat
  `modes[]` tagged with the provider each mode belongs to, `/v1/resolve` also carries
  `resolvedModeId`, and `/v1/send` carries `modeId`. Three rules follow from mode ids being
  **per provider**:
  - the Mode select is filtered to the bare provider of the selected `provider/model`
    (`providerIdOf()` in `src/shared/contract.ts`);
  - changing the provider re-renders and re-picks the mode from scratch — a mode is never
    carried across a provider change;
  - the preselection is `resolvedModeId` when it belongs to this provider, else this
    provider's own `isDefault`, else its first mode. Preselecting `isDefault` blindly would
    ignore a profile the plugin is following; preselecting the first entry would silently pick
    Claude's "Always Ask".
- **Unattended modes are shown, not hidden.** "Bypass" and "Full Access" appear in the
  dropdown with a `⚠` glyph, `data-stp-mode-danger="true"`, and the `--stp-warn` colour (which
  is defined for light and dark); selecting one renders a sentence saying the agent will not
  ask for permission. Hiding a dangerous option does not make it safer, it makes it invisible.
- **Main-agent reuse is additive.** Resolve `agentDispatch` initializes the dropdown, candidate
  `mainAgent` says whether reuse is available, and the optional send `agentDispatch` overrides the
  saved preference for one request. `agentCreated` and response `dispatch` report what actually
  happened. All are optional in the extension mirror, so an older plugin keeps its former behavior.
- **Additive fields are ignored — in both directions.** `modes`, `resolvedModeId`, `modeId`, and
  the reuse fields are typed optional here. A plugin that predates modes simply omits them and the
  Mode select does not render. Symmetrically, sending `modeId` to an older plugin is safe: the
  bridge's request schemas are non-strict, so an unknown field is stripped rather than
  rejected. Unknown error codes still render a specific headline naming the code.

Resolution starts when the content script mounts the PR-page button and is reused for 45 seconds
when the popover opens. This moves the project/workspace lookup off the click path. SPA navigation
changes the cache key, and the uncached compatibility ping still runs inside every resolve/send
intent; prewarming does not weaken the contract gate.

---

## Troubleshooting

| Symptom | Cause / fix |
| --- | --- |
| No button on a Graphite PR page | Check the URL is `app.graphite.com/github/pr/...` (or `.dev`). Then `chrome://extensions` → **Errors**, and the page console for `[send-to-paseo]` warnings. |
| No button on a GitHub PR page | Check the URL is `github.com/{owner}/{repo}/pull/{n}` — if GitHub redirected you to `/issues/{n}` it is an issue, not a PR, and there is deliberately no button. Otherwise same checks as above. |
| Button appears bottom-right instead of in the header | Every anchor rung is missing — usually a site redesign. The extension still works; open an issue with the new header markup. |
| Popover says **Connect to Paseo** or **Paste a new token** (× on the button) | No token, or Paseo no longer accepts the saved one. **Open setup** → paste the token from Paseo → **Test connection**. Coming back to the PR tab re-checks by itself. |
| Red dot on the button | The last send failed. Open the popover to see why; opening it clears the dot. |
| × on the button, tooltip **Couldn't reach Paseo** | The bridge didn't answer. Check that Paseo and the plugin are running; coming back to the tab re-checks. |
| A word beside the label (**Merge ready**, **Asks you**, **Conflict**, **Agent closed**, **2 need you**) | Follow-up says the PR's workspace needs you. Hover for its full line, the workspace and the machine; click to open the composer with **Open** for that workspace first. Needs Follow Up browser access on. |
| Popover says "Can't reach the Paseo bridge" | The plugin isn't running (`paseo plugin ls` should show `send-to-paseo` as `running`), or the port differs from the Bridge URL. Check `paseo plugin logs send-to-paseo`. |
| "Remote bridges require HTTPS" | Advanced direct mode only: plain HTTP is accepted only for loopback. On the Additional machine, enable private access and use its `.ts.net` address. |
| "Bridge rejected the request host" | Save the HTTPS origin as **Private bridge address** under **Share this Paseo machine**. The allowlist is exact. |
| "This repo isn't a Paseo project" | Add the repository as a project in Paseo, then reopen the popover. |
| "GitHub CLI isn't authenticated" | Run `gh auth login` on the machine running Paseo. |
| Popover says **Update required** | Plugin and extension are on different contract versions. Sends are blocked deliberately. Update whichever side is older; **Test connection** prints both numbers. |
| Options page says **Token rejected** | The bridge is up and refused the token. Re-copy it from the Paseo plugin surface. Distinct from **Bridge not running**. |
| Success state says **Dry run — nothing sent** | The plugin is running with `SEND_TO_PASEO_DRY_RUN=1`. Nothing was created and the ids are synthetic. Unset the env var and reload the plugin. |
| **Default provider** dropdown is empty | Providers come from an authenticated ping. Paste a valid token and press **Test connection** (**Test all connections** in Advanced). Defaults and Follow Up stay hidden in simple mode until Paseo has answered once. |
| "Chrome hasn't been given access to this bridge" | Only `127.0.0.1:7788` is permitted up front. Options → that host → **Grant access to this address**. |
| A host is named in a warning row under the Target picker | That machine did not answer; the others did. The row carries its own error code — `bridge_unreachable` (proxy/tunnel down or Paseo not running there), `unauthorized` (wrong token for *that* machine), `contract_mismatch` (its plugin is a different version). |
| A workspace you expect is missing from the Target list | Its host is disabled, has no token, or is in a warning row. The field label counts the hosts that answered: "4 candidates on 1 host" with two paired means one is missing. |
| A send started an agent on the wrong machine | Shouldn't be possible — the send names the host that owns the chosen target. Check the host chip on the resolved-target line and in the success state; both name the machine. |
| Esc closes the whole composer while the Target dropdown is open | The layering in `Popover.open()`'s capturing `keydown` listener is gone — it must ask `candidateCombo.handleEscape()` before `closePopover()`. `test/e2e.mjs` case 32 is the guard. |
| The Target dropdown stays open after clicking elsewhere in the card | Same listener, `pointerdown` half: a path inside the host but outside the combobox must close the dropdown. Case 32. |
| Typing in the Target search box triggers Graphite/GitHub shortcuts | The dropdown was moved into a shadow host of its own and lost `containKeyboard()`. It has to render inside the popover's shadow root. Cases 19b and 28b. |
| Typing in the instruction box triggers Graphite/GitHub shortcuts, or characters go missing | `containKeyboard()` isn't running — you're on a stale build, or key handling was refactored. Rebuild (`npm run build`), reload the extension, reload the tab. See item 3 at the top of this file; `test/e2e.mjs` cases 19 (Graphite) and 28 (GitHub) are the regression tests. |
| Button points at the wrong PR after browsing the stack | The MAIN-world history shim isn't running — check `chrome://extensions` → Errors and the page's CSP. See the warning at the top of this file. |
| Everything breaks after `npm run build` | You may have `dist-test/` loaded instead of `dist/`. Check the extension name in `chrome://extensions` — the test build is labelled "(test build)". |
| Changed code but nothing happened | Reload the extension in `chrome://extensions`, then reload the Graphite/GitHub tab. Content scripts are not hot-reloaded. |

Service-worker logs: `chrome://extensions` → **Service worker** link under the extension.
Content-script logs appear in the Graphite or GitHub page's own console.
