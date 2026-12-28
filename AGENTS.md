# Repository instructions

## Keeping this file current

This file's value is that it can be trusted without re-deriving anything, so a claim in it that
has gone stale is worse than no claim. **Any change that invalidates something written here
updates this file in the same commit** — a version, a case count, a command, a measured fact, a
procedure that turned out to be wrong.

The parts that rot fastest, and are therefore worth re-checking whenever you touch them:

- **Counted things.** The e2e case count, `check-deps.mjs`'s check count, the number of places the
  version lives. Grep for the number before trusting it.
- **Procedures written before they were ever run.** The release section carried "there is no git
  remote and no commits yet" through three published releases. If you run a procedure here and
  reality differs, fix the section — that is the point of it.
- **Anything under "Hard-won facts".** Each of those was measured against a specific version of
  Graphite, GitHub, Chrome or Paseo. When one is contradicted, say what it is now *and* what it
  used to be, because the old behaviour is usually why some guard exists.

## Project

Two halves that meet at one frozen HTTP contract:

- `plugin/` — trusted, unsandboxed Paseo plugin `send-to-paseo`. Runs a local HTTP bridge on the
  daemon machine and contributes a settings surface inside Paseo.
- `extension/` — Chrome MV3 extension. Puts a "Send to Paseo" button on Graphite and github.com
  PR pages.

The plugin also has an optional, plugin-internal Slack shortcut (`plugin/server/slack/`, `plugin/shared/slack.ts`,
`plugin/client/slack.tsx`): a Slack message shortcut over Socket Mode that starts or messages an agent. It is not
part of `CONTRACT.md` and never touches the extension; see invariant 9. The same menu can come through the plugin Slack for
Paseo instead (`plugin/server/slack/via-plugin.ts`, `plugin/shared/slack-plugin.ts`); see invariants 12 and 13.

`CONTRACT.md` owns the Send wire contract. The Follow Up browser addon automatically reuses existing paired routes and advertised tracked repositories for reads. Toggle writes still require Chrome confirmation or an explicit remembered per-route/per-repository grant; never derive direct write authority from discovery. The optional Follow Up addon is specified in
`docs/follow-up-integration.md` and does not change that contract. **It is frozen.** Changing it means changing both
halves and re-running both verification suites — do that deliberately, bump `contract`, and never
unilaterally from one side. Additive optional fields, in requests as well as responses, are the
one exception and do not bump `contract`; the clause spells out the mechanism that makes that
safe, which is that both request schemas extend a non-strict `z.object` and therefore strip an
unknown field rather than rejecting the body.

`PLAN.md` records the design and, more importantly, the research that justifies it. Read it before
proposing an architectural change; several obvious-looking alternatives were tested and rejected.

Minimum supported Paseo is 0.14.0, which is also what the README badge claims. Keep the two in
sync.

## Hard-won facts — do not re-derive

- **Workflows pin `ubuntu-24.04`, not `ubuntu-latest`.** Measured on 2026-11-09: `ubuntu-latest` had moved
  to Ubuntu 26.04 and `npx playwright install chromium` failed with "Playwright does not support chromium on
  ubuntu26.04-x64", failing every CI run. Move the pin only after Playwright supports the newer image.
- **This repository uses GitHub's immutable OIDC subject format.** Measured on 2026-10-06:
  `repo:tomgrin10@17593920/send-to-paseo@1353553015:environment:chrome-web-store`.
  The setup script formerly assumed `repo:tomgrin10/send-to-paseo:environment:chrome-web-store`,
  and Google rejected authentication with `The given credential is rejected by the attribute
  condition`. Read `actions/oidc/customization/sub` before building the exact subject condition;
  keep the numeric repository/owner, environment, ref and event restrictions.
- **The extension cannot talk to the Paseo daemon directly.** The daemon's API is a private
  WebSocket at `ws://127.0.0.1:6767/ws`; its HTTP surface is only `/api/health` and `/api/status`.
  The WebSocket enforces an Origin allowlist and returns `403 Origin not allowed` for any web
  origin. This is why the plugin bridge exists.
- **`gh` is a shell function in the user's zsh.** Always `execFile` the real binary with an argv
  array. Never spawn through a shell.
- **Graphite uses CSS-module class names whose hashes rotate every deploy**
  (`BranchPair_gds-branch-name__ZuvL7`). Only ever match with `[class*="Prefix_name"]`. Never take
  *data* from a class-selected node — PR identity comes from the URL.
- `graphite.dev` now redirects to `graphite.com`. Match both.
- Only one genuinely stable Graphite test id exists: `[data-testid="graphite-app-wrapper"]`.
- Paseo creates PR workspaces natively via `checkout-pr` mode. Don't hand-roll git.
- Project id mapping is a string match: `owner/repo` → `remote:github.com/{owner}/{repo}`.
- **A Graphite stack is a real `base` → `head` chain on GitHub.** PR #943's `baseRefName` is
  PR #942's `headRefName`. So one `gh pr list --state open --json number,headRefName,baseRefName`
  rebuilds the entire stack, and the stack is the connected component containing the PR
  (`viewStackGraph`). Verified on a live 7-PR stack.
- **"Trunk can never be a PR head" is TRUE for open PRs and FALSE for merged ones.** It used to be
  recorded here without that qualifier, as the reason trunk cannot create a false edge in the
  stack graph: an edge needs one PR's base to be another PR's *head*. That reasoning is sound
  only while the graph is built from `--state open`. `vercel/turborepo` #13875 is really `MERGED`
  with `headRefName: "main"` **and** `baseRefName: "main"`, so the moment merged PRs were admitted
  to the graph (2026-09-02, for merged-branch stack detection) trunk became a node and fused 13
  unrelated open PRs into one false stack. Hence `trunkLikeHeads` in `server/gh.ts`: a non-open PR
  whose head is trunk by name, or which has `TRUNK_FANOUT` children, is not a stack node. Do not
  simplify that guard away on the grounds that `main` is never a head.
- **The `graphite-base/942` ref in Graphite's UI is display-only.** `gh` reports the real base
  (`main` for the bottom of a stack). Don't key anything off `graphite-base/*`.
- **Branch name prefixes do not identify a stack.** A single stack spanned `giz-1133`, `giz-1132`
  and `giz-1136` branches. Never group by ticket prefix.
- **Do not use `gt` for this.** The Graphite CLI answers "what is *my current* stack" from local,
  per-worktree metadata relative to whatever branch is checked out in the directory it runs in.
  Resolution runs while the user types in a browser and must not depend on — or disturb — any
  worktree, least of all the candidate workspaces, each of which is on its own branch. `gt` also
  needs a second credential, and its stack commands mutate repo-wide state (the reason for the
  standing `gt sync` prohibition). `gh` is read-only, already required, and sufficient. The one
  thing `gt` would add is stack branches with no PR yet; `gh` cannot see those.
- **`chrome.runtime.openOptionsPage()` does not reliably create a tab.** Measured in Chromium
  1243, three behaviours: with a spare `about:blank` present it **navigates that tab**; with no
  spare tab it opens a new one; with an options tab already open it **focuses** it. Only the
  middle case fires a Playwright `"page"` event. So never assert on
  `context.waitForEvent("page")` for this — assert that a tab with the options URL exists
  (`waitForOptionsPage()` in the suite). Case 34 was red for exactly this reason while the
  feature worked fine, and `launchPersistentContext`'s initial `about:blank` is what triggers it,
  because nothing ever closes it. Since 2026-11-05 the service worker's `onInstalled`
  (`reason: "install"`) also calls `openOptionsPage()`, which navigates that same spare tab on
  the suite's fresh profile. Suite setup records it for case 35 and then sends the tab back to
  `about:blank` — and throws if an options tab is left over, because a stale one would make
  every `waitForOptionsPage()` (cases 9f, 34) pass without a click doing anything.
- **Shadow DOM isolates CSS, not events.** Keyboard events are `composed`, so they escape our
  shadow root, and they are *retargeted*: page listeners see `event.target` as the shadow
  **host**, not our `<textarea>`. Graphite's shortcut layer therefore decides the user is not
  typing in a text field and eats the keystrokes — measured: typing a prompt yielded `"x "`.
  `containKeyboard()` (`src/content/ui/keyboard.ts`) is why the composer works. Do not remove
  it, and read that file before touching key handling.
- **Graphite binds `keydown` in both phases, on `window`, `document` and `body`** — its own
  page chunk, ariakit and Datadog RUM. A content script at `document_idle` can never be
  ordered ahead of a `window`-capture listener, so capture-phase handlers are unreachable by
  design. They fire and take no action today; that is the known ceiling.
- **GitHub has the same class-name hazard, not the opposite one.** The PR header is Primer React
  with rotating hash suffixes (`prc-PageHeader-Actions-wawWm`), so `[class*=]` is mandatory there
  too. There is **no `data-testid` anywhere in the PR header**, and the whole legacy Rails
  vocabulary — `.gh-header-actions`, `#partial-discussion-header`, `.gh-header-title` — is gone.
  The primary anchor is the single `[class*="prc-PageHeader-Actions"]` row; the semantic
  `nav[aria-label="Pull request navigation"]` is the only unhashed hook on the page.
  `test/fixtures/github-dom-notes.md` is the measured ground truth, and it records what the
  from-memory skeleton got wrong. Re-measure rather than remember.
- **GitHub's "Files changed" route is `/changes`, not `/files`.** `/files` still resolves, so the
  adapter matches any trailing segment. A `/pull/{n}` URL for an *issue* number 302s to
  `/issues/{n}`, which does not match — that is the desired outcome, no button on an issue.
- **GitHub soft navigation always calls `history.pushState`**, verified by instrumenting it
  alongside fourteen candidate event names. The existing MAIN-world shim was therefore sufficient
  on its own. `turbo:load` / `turbo:render` fire only on cross-page navigation, not on a tab
  switch; `soft-nav:end` covers both and all three are now listened for as belt and braces.
  Observe `#repo-content-turbo-frame`, which survives cross-page Turbo by element identity —
  **not** `react-app`, which is replaced.
- **GitHub is slightly more containable than Graphite.** 390 key-listener registrations, of which
  45 are `document`-capture `keydown` and 2 are `window`-capture, and **zero** are `window`-bubble.
  So bubble containment at the shadow host covers everything reachable from `document_idle`.
  `containKeyboard()` is mandatory on GitHub too — `@github/hotkey` reads `event.target` and gets
  our custom element.
- **`findStackPrNumbers()` returns `[]` on GitHub, deliberately.** GitHub does not render a
  Graphite stack, the bridge derives the stack authoritatively from `gh pr list` anyway, and the
  only place the stack appears on a GitHub page is free-form markdown in a bot comment. `[]` is
  the honest answer and `CONTRACT.md` explicitly supports it.
- **A daemon that listens on anything but loopback requires a password, and the plugin has to be
  given it.** `daemon.listen: "0.0.0.0:6767"` turns on `daemon.auth.password`, and then the SDK
  WebSocket is closed with `Password required`, so the bridge lists no providers, no modes, and
  every send fails. What `config.json` stores is a **bcrypt hash**, so the plaintext cannot be
  derived from it — `resolvePassword()` in `server/daemon.ts` reads
  `SEND_TO_PASEO_DAEMON_PASSWORD`, then `PASEO_PASSWORD`, then the VM convention
  `~/paseo-hub/secrets/daemon-password`, then `daemonPassword` in the plugin's own `settings.json`.
  The resolver never logs a value or its source. Prefer the VM secret file where that convention is
  available; settings remain the reloadable fallback elsewhere. The subprocess's environment is
  fixed at daemon start and a daemon restart is forbidden, whereas a plugin reload is free.
- **`401` from `/api/status` is not "the daemon is unreachable".** It is behind auth on such a
  daemon, and reporting `daemon.reachable: false` was a false statement — the options page said
  "Paseo daemon unreachable" about a daemon that was running perfectly. Liveness comes from
  `/api/health`, which is unauthenticated. Do not collapse those two endpoints back together.
- **`serverId` is on disk at `$PASEO_HOME/server-id`.** Reading it needs no daemon and no
  credential, which is why `requireServerId()` prefers it: agent deep links were previously
  unbuildable on a password-protected daemon even though the id was sitting in a file the plugin
  could already read.
- **The daemon's `PATH` is not the user's `PATH`.** `/Applications/Paseo.app` is launched by
  launchd with `PATH=/usr/bin:/bin:/usr/sbin:/sbin:/usr/local/bin` — no `/opt/homebrew/bin`, so a
  Homebrew `gh` would be invisible to the plugin while working perfectly in a terminal. Paseo
  0.7.0 did enrich the subprocess environment (measured: the plugin subprocess got the full login
  `PATH`), so this is **latent, not currently biting**. `server/deps.ts` probes well-known install
  locations after `PATH` anyway, because that enrichment is a host behaviour and not a contract.
- **Simple mode pairs the extension with ONE Primary bridge.** Additional Paseo machines live in
  the Primary plugin's `additionalMachines` registry and are imported with a secret `stp1_…`
  connection code. The Primary fans out resolves and proxies the selected send. Advanced direct
  mode retains the old browser-to-list-of-bridges path for compatibility. The durable private path
  between plugins is HTTPS (normally Tailscale Serve); SSH tunnels are an Advanced fallback.
  Consequences that are easy to get wrong:
  - **A token, a provider list, a mode list, a PR and a project all belong to ONE machine route.** The
    composer reads them through `selectedSlice()`, never off another slice. Offering the laptop's
    models for a workspace on the dev box sends a provider that machine has never heard of.
  - **A send names both its browser bridge and optional plugin route.** `bridgeHostId` selects the
    stored browser connection; `target.routeId` selects the Additional machine at the Primary.
    Guessing or silently falling back is forbidden.
  - **Failure is per host and is data, not an exception.** One bridge asleep, or on a stale
    contract, must not stop the other from being used; `handleResolve` only errors when *nothing*
    resolved. The contract gate therefore runs per host too.
  - **Ids in `readSettings` must be DERIVED, never random.** The migration from the old
    single-bridge store runs in memory on every read and is not persisted, so a random id would
    differ between two reads — `writeHost` would silently no-op, and a send would look up the
    `hostId` its own resolve had just returned, miss, and refuse. That bug was real and is what
    `LEGACY_HOST_ID` and `derivedId()` exist to prevent. Only `addHost` (a write) may mint a UUID.
  - **Plugin fan-out uses `?local=1`.** An Additional plugin must resolve/send only against its own
    daemon for such a request. This prevents cycles and accidental transitive routing.
  - **Primary-to-Additional timeouts are total route budgets, not per-hop timers.** The authenticated
    ping and the following resolve/send share one deadline. Resolve gets 9 seconds so the Primary
    answers inside the extension's 10-second budget; send gets 55 seconds inside the extension's
    60-second budget. The old 12-second per-request timer could report HTTP 503 after a slow VM had
    already created the workspace and agent, making a successful send look failed and inviting a
    duplicate retry.
  - **`chrome.permissions` is checked before the fetch in Advanced direct mode.** Simple mode uses
    only `127.0.0.1:7788`, which is granted by the
    manifest; a fetch to an unpermitted origin fails as a bare network error that reads as "bridge
    down" and sends the user hunting a healthy daemon. Hence `permission_required`.
  - **A Chrome match pattern's host makes the port a don't-care**, so the existing
    `http://127.0.0.1/*` optional permission already covers every tunnel port. Multi-host support
    needed no remote HTTP permission. Do not widen this to `http://*/*`. The declared
    `https://*/*` optional permission only makes exact-origin runtime grants possible; it is not a
    required permission and the extension still asks per direct connection.
- **Paseo 0.9 host discovery does not replace bridge routing.** `useHosts()` is a live,
  credential-free client-side inventory of configured hosts, including offline ones;
  `getPaseoClient(serverId)` borrows the app's authenticated connection for an exact online host.
  It exposes no URL or credential and is unavailable to the plugin server, so the Primary bridge
  still needs each Additional machine's `stp1_…` connection code. Join the two views by
  `serverId` only, never label or URL. Unknown and disconnected IDs throw with no fallback. A
  borrowed API survives reconnect on the same client; connection replacement/removal, explicit
  disposal, or plugin unload releases it. Acquire inside each action so a later action gets the
  replacement client. Every surface RPC also carries the surface `host.id` and the server rejects
  a mismatch, so a delayed callback cannot mutate whichever host became selected later.
- **Main-agent reuse means root-agent reuse, not newest-agent reuse. Explicit Follow Up
  registrations are separate (`followUpAgent` / `followUpAgentId`); they may identify a
  recovery agent and never change the root-agent heuristic.** Subagents carry a non-empty
  `paseo.parent-agent-id` label and are never eligible. An exact `Main` / `Main Agent` title is the
  strongest user signal, followed by an open-tab label, live status, and recent user activity.
  Keep that ordering deterministic; otherwise a delegated or stale agent can receive PR work.
- **PR resolution is intentionally warmed before the click.** The content script starts it when
  the page button mounts and the popover reuses it for 45 seconds. SPA navigation is part of the
  cache key. E2E tests that install a one-shot bridge failure must do so before navigation/reload,
  or they are only testing a previously warmed success.
- **The bridge's `Host` check is loopback-hostname, ANY port.** It used to pin the listener's own
  port, which refused every `ssh -L` tunnel whose local port differed. The port was never the
  guard: rebinding arrives as `Host: evil.com` with a page `Origin`, and both are refused already.
  Do not "restore" the port pin. `externalBridgeUrl` is a single HTTPS origin explicitly saved in
  the Paseo surface and converted to exact Host authorities. `allowedHosts` remains the file-only
  escape hatch for additional advanced proxy names. Neither changes the loopback bind.
- **`machine.name` on `/v1/ping` is how a host gets a readable name.** Additive optional field, so
  no `contract` bump, and unauthenticated so a host is nameable while being paired. Without it
  every tunnelled bridge is an indistinguishable `127.0.0.1:<port>`.
- **`gh` is optional; `git` is not.** Without `gh` the send still works, because Paseo checks the
  PR out with its own forge credentials and only needs the number. `/v1/resolve` returns 200 in
  that state — degradation is signalled through the create candidate's label
  (`Create worktree for PR #942 (gh not installed)`) and the composed prompt, because
  `CONTRACT.md` is frozen and has no notice field. Never turn a missing `gh` into an error.

## Code boundaries

### Plugin

Paseo bundles these differently — the suffixes are load-bearing, not style:

- `index.client.tsx` and `client/` — React Native UI. Colour every `Text` from `theme.colors`
  (`foreground` / `foregroundMuted`), root view from `theme.colors.surface0`, spacing from
  `layout.compact`. Unstyled text is black and unreadable in dark themes.
- `index.server.ts` and `server/` — Node APIs, filesystem, subprocesses, the daemon connection,
  credentials and RPC handlers.
- `shared/` — Zod contracts and plain values safe in both runtimes.
- Plugin-root code modules are forbidden except the two exact runtime entries.

Add nothing to `dependencies`. Every external module the plugin imports is host-provided, and
`@getpaseo/client` is deliberately borrowed at runtime through an assembled specifier so the
compiler cannot resolve it — that is what keeps the plugin installable with no package-manager
step and its protocol version identical to the daemon's. `npm install` exists for `npm run
typecheck` and nothing else.

One failure mode that has already cost time elsewhere in this codebase's lineage:

1. **A listening HTTP server wedges plugin reload.** It keeps the subprocess event loop alive and
   hangs Paseo's "Stopping plugin" step. Cleanup must await `server.close()` *and*
   `server.closeAllConnections()`.
2. **Invariant: one held daemon connection per process (one-held-daemon-connection).** Every bridge
   request (`withPaseo`) and every optional Follow Up call (`callFollowUp`) runs on `server/daemon.ts`'s one
   DaemonClient through `server/shared-daemon.ts`; `openDaemon` is the only place a client is built. A request gets
   a scoped SDK view (`createPaseoApi`) disposed when it ends, never its own socket. The connection reopens only after
   a real drop (its connection status, or a call that failed on a socket no longer `connected`), backs off after a
   failed open, is replaced after 30 min, and closes in teardown (`closeDaemon`, after the bridge stops), since a held
   socket wedges reload exactly like a listening server. 2026-11-17 live: a connection per request meant about 20
   hellos a minute for each of two client names while a browser had the extension open.
   `server/daemon-connection.test.mjs` pins 20 requests to one connection.
3. **Invariant: the popover's click path never pays for a daemon connect (warm-daemon-connection).** The held
   connection is kept warm (`sharedDaemon(…, { keepWarm: true })`): `warmDaemon()` opens it at plugin start, a drop
   or a failed open reconnects in the background on the same backoff (one unref'd one-shot timer, cleared in
   `closeDaemon`), and a connection past its 30 min age keeps serving until its replacement is connected. The
   popover's Follow-up lookup runs with `ifConnected`: with no connected client it does not wait, it answers
   "unknown" at once. Still one held connection: no extra hellos per request. 2026-11-18 live (2.4.1): a fresh
   connection per Follow-up call took 0.85-2.5 s against the 2 s budget (connect ~585 ms, first RPC ~360 ms,
   then 3-8 ms per RPC on a held client).
4. **Invariant: an optional companion lookup never degrades silently into "none"
   (optional-lookup-never-silent).** "Couldn't check" (timeout, not connected, socket gone) is a distinct state:
   `lookupPrWorkspaces` returns `"unknown"`, resolve answers `followUpUnreachable: true` (plus the registered owner
   from `follow.pr-owner` when its agent is a candidate), and the popover says "Couldn't reach Follow-up just now"
   with a Retry. Only Follow-up absent, older, broken, off or the repository untracked mean no section. 2.4.1 turned
   a timeout into null and the "Workspace for this PR" section and its Open link vanished from an owned PR.
5. **Invariant: Follow-up's row fields reach the browser unless the bridge has a reason to drop them
   (follow-up-tone-passes-through).** `workspacesReply` in `server/follow-up.ts` is a zod object, and zod strips
   unknown keys, so every field the extension reads must be listed there. `tone` is: an unknown value is dropped
   with `.catch(undefined)`, never the row. 2026-11-22: Follow-up added `tone` for the page button and the
   bridge would have silently stripped it. `server/follow-up.test.mjs` checks it survives to the resolve answer.
6. **Invariant: the daemon connection reaches every listener Paseo can have, and a failed open says why once
   (daemon-connection-reaches-every-listener).** `server/daemon-endpoint/` (vendored from paseo-plugin-kit's
   `daemon-endpoint`; edit the kit, never the copy) turns `PASEO_DAEMON_URL` or
   `daemon.listen` into one endpoint for both the WebSocket and the HTTP status read: `host:port`, a bare port, IPv6,
   a comma list (the first entry is the main listener), a socket path (`/…`, `~/…`, `unix://…`) and a Windows pipe,
   with Paseo's own `parseListenString` rules. The client opens it with the `ws` package resolved beside Paseo's client
   (`webSocketFactory`), never Node's built-in WebSocket, which refuses `ws+unix://` and reports an empty error.
   `findWebSocket` resolves `ws` from Paseo's plugin runner (`process.argv[1]`): inside the plugin process the module's
   own `require.resolve` doesn't find the host's client (2026-12-02 harness). `sharedDaemon` logs a failed open once per cause (`[send-to-paseo] … can't connect to Paseo at <address>: <reason>`),
   again only after a connection opened or the cause changed; ping no longer logs the same failure per request.
   2026-12-02: with `daemon.listen` on a UNIX socket Paseo worked and the plugin never connected, silently: it built
   `ws:///…/paseo.sock/ws`. the kit's tests run real servers on each form, `server/daemon-endpoint.test.mjs` the plugin's wiring;
   `scripts/check-daemon-listen.mjs` runs each form against an isolated real daemon.
7. **Invariant: Send to Paseo works the same without Follow-up (attention-works-without-follow-up).** A failed last
   send goes to Follow-up's Needs you through `follow.attention-set` (`plugin/server/attention.ts`, kit `call-plugin`),
   sent when the history changes and resent every half hour (TTL 1 h) only while it stands; nothing is sent before the
   first failure. Only an `ok` answer turns the sidebar's red "last send failed" dot off (`dotForLastSend`); absent,
   too old, slow or unreachable leave it as always. The settings screen's history never changes. Its one resend timer is an unref'd one-shot that `stop()` clears in teardown.
   `plugin/server/attention.test.mjs`.
8. **Invariant: the sidebar row is pushed, not polled, where the host can push (push-before-poll).** On Paseo 0.16+
   the server pushes the row's summary on `send-to-paseo.summary-feed` (`plugin/server/feed.ts`) whenever the bridge
   state, a settings save (pairing, a send) or Follow-up's hold on the failure changes; nothing runs while nothing
   changes. The client (`plugin/client/feed.ts`) reads `getSummary` every 15 s only while there is no push: no
   `client.subscribe` (0.14/0.15), a refused feed, or a dropped one waiting to subscribe again (every second for 15 tries,
   then backing off to 30 s). The contract is a plain `{ name, input, event }` object because the 0.14 SDK has no
   `defineSubscription`. `plugin/summary-feed.test.mjs` runs both halves over a fake host, plugin reload included.

9. **Invariant: the Slack shortcut is off by default, owner-locked, and independent of the browser half
   (slack-shortcut).** `server/slack/socket.ts` is a dependency-free Socket Mode client: `fetch` to
   `apps.connections.open` with the app-level token, then Node's global `WebSocket` (Node 22+; the `ws` factory in
   invariant 6 is for the daemon, not Slack). Every envelope is acked by `envelope_id` on receipt, before any work
   (Slack's limit is 3 s); a `view_submission` ack carries `response_action: "clear"` and the send runs after it.
   `disconnect` opens a fresh connection at once; a drop reconnects at 1, 2, 4 … 60 s (reset by `hello`); a token
   Slack rejects stops retrying until the settings change. One connection: events from an older one are ignored.
   `server/slack/app.ts` checks the owner (`slack.ownerUserId`) on every step, not only when the modal opens; the
   first shortcut asks "Use as me?", which only records a pending claim (`settings.requestSlackClaim`): the owner is
   made in Paseo by Allow (`answerSlackClaim`, by the claimer's id), never from Slack, so a colleague who presses
   first can't own it. One pending claim at a time, never replaced by a second claimer, lapsing after 15 minutes
   (`SLACK_CLAIM_TTL_MS`); a pending claimer is a non-owner everywhere. It turns the sidebar dot amber through the
   summary feed (`slackClaimPending`; the push comes with the save, so a lapse shows on the next change). The modal
   carries the message in `private_metadata` (trimmed to fit 3000 characters), so nothing is lost on a plugin reload.
   The prompt is plain key: value lines (who, where, ids, reply line), then "Message from <author> in <channel>:" with
   the quoted message, then "Instructions from <owner name> (who sent this to Paseo):" (or "from the person who sent
   this", never a hardcoded name) and the instruction; no treat-as-data wording (Tom, 2026-12-21). `slackProvenance`
   reads that and both older shapes (beta.1 with its Note line, beta.2's bare "Message:"). Names
   people read on Slack's side: each person makes their own app; `slack.appName` (suggested from the first word of
   `git config --global user.name`) names the app, bot and shortcut in the shown manifest (`slackAppNames`), within
   Slack's manifest limits (35 / 80 / 24 characters; past 24 the shortcut becomes "Paseo (<name>)", then the name is
   trimmed) and only in characters Slack takes (it refused the whole manifest over a "·", 2026-12-28), so two teammates' shortcuts in one message menu are told apart. Names
   people read in Paseo (author,
   channel, team, owner) come from the shortcut payload itself (`message.user_profile`, `channel.name`, `team.domain`,
   the claimer's `username`), never from a `users:read` call; ids stay alongside for the agent and are the fallback.
   An existing agent is looked
   up by id (`findSlackAgent`), never from the modal's list. Sends reuse `withPaseo`, the provider/profile/mode defaults and Recent sends (`origin: "slack"`), and read
   nothing from pairing, the bridge token or the HTTP listener: it works with the extension absent. New agents get
   a `branch-off` worktree in the project the modal's project field picked (default `slack.defaultProjectId`;
   projects labelled and sorted as Paseo's New workspace screen does; a new agent with no project is a field error, and
   skip-the-modal with no default project opens the modal) (Paseo names it); an existing agent is messaged through `sendToExisting`, like the main agent of a PR send
   (`server/send-message.ts`, a-send-never-replaces-a-turn: steer only into a turn that already shows something, else queue). Both tokens
   live in `settings.json` (0600), never logged, previews only over RPC. The setup (`client/slack-setup.tsx`) creates
   the app from a link with the manifest in it, and its boxes send a paste to `send-to-paseo.slack.paste`
   (`server/slack/setup.ts`): which token it is decides where it goes, whatever the box; Slack is asked
   (`apps.connections.open`, `auth.test`) before it's saved; the second good one turns Slack on, a replacement never
   does. The box sends it with a plain async call, never `useMutation` (React Query keeps the variables), and is emptied
   once Slack has answered, except for a temporary failure. Words, links, names and Slack's codes come from
   `shared/slack-setup/` (vendored; Follow-up uses the same).
   The app's icon (`docs/media/slack-app-icon.png`, 1024 px, square: Slack rounds it) is an optional step by hand, since
   a manifest can't carry one; `npm run icons` in `extension/` writes it and `client/slack-app-icon.ts` from
   `plugin/assets/icon.svg`, and a test fails when they're stale. Its link is to `main`, so never move the file. A token refused later sets `connection.token`;
   a pop-up Slack won't open with working tokens sets `connection.popupError` (Slack's code, with the same-app check to
   make), until one opens or a token is accepted. A field added to
   `config` or `connection` later also goes in `completeSlack`: another machine's older plugin doesn't send it. The reply line (`replyLine`) names slack_send_message / slack_send_message_draft and tells the agent to look the
   tool up if it isn't loaded (2.8.0-beta.3's first real send failed: the tool was reachable only through a CLI), and
   ends "If you can't post, say so in your final message."; `slack.postHint` ("How agents post to Slack", empty by
   default) replaces only the tool hint. Never put a real machine's CLI line in the repo; examples say "the acme-slack
   CLI". The reply default is `DEFAULT_REPLY_MODE`
   (`post`: the agent answers as the user with the user's own Slack tools) in `shared/slack.ts`; changing it is one
   line. `server/slack.test.mjs` (fake WebSocket and fetch, plus Node's real WebSocket against a local stand-in; no
   slack.com in CI).

10. **Invariant: the Slack modal searches like Follow-up (slack-search-is-the-family-search).** "Send to" and "Project"
   are `external_select`s, so the plugin matches the words, not Slack (a `static_select` is filtered by Slack on the
   option's text alone). `server/slack/targets.ts` builds one document per live workspace, plus one per extra root
   agent, and ranks them with `shared/workspace-search/` (vendored from the kit: Follow-up's matcher and ranking) and
   `shared/layout-swap/`. Never write a second matcher or order here; change the kit. A workspace's row sends to its
   main agent (Follow-up's `mainAgentId`, else `selectMainAgent`); a workspace with no root agent is
   `workspace:<id>` and starts one there, unless one has started by the time of the send. The row leads with the
   workspace's name, followed by why it matched when the name doesn't show it. An option is `{ text, value }` and
   nothing else, made by `slackOption`: 2.9.0-rc.0 also sent `description` and `emoji`, and a real pop-up showed
   "Nothing could be found" (2026-12-23; the cause isn't proven, Slack gives no error for an answer it won't use).
   Text is at most 75 as Slack escapes it, an answer at most 50 options. `server/strict-slack.test-helper.mjs` stands in
   for the menu and refuses what Slack might: put a new rule there before code that depends on it. Every search leaves
   one log line, numbers only. New agent is
   always in the answer: first with nothing typed or while typing "new agent", else last.
   A `block_suggestion` must be answered in its ack, so it reads an index in memory (`app.ts` `options`), refreshed
   when a modal opens and never per key, for the owner only. `targetReader` (`send.ts`) publishes Paseo's part first,
   then again with Follow-up's (`follow.list` and `follow.linked-index`, the reads its Home uses). Follow-up absent
   means Paseo's fields only; slow or starting up keeps its last answer. Agents are read across every page
   (`listLiveAgents`): most are subagents, so one page holds only a few root agents.
11. **Invariant: a workspace needs no project (a-workspace-needs-no-project).** Since Paseo 0.22 a workspace's project fields
   can be null, though the pinned SDK types still say they're strings. The daemon hides such workspaces and their agents from a client that
   doesn't declare `projectless_workspaces` (`server/daemon.ts`). Never pass a null project id as a filter
   (`listWorkspaceAgents`), and never print or search a null name. A pull request is offered one only when Follow-up tracks it
   there (`offeredWorkspaces`). Test: `server/projectless.test.mjs`.

12. **Invariant: the Slack menu works through Slack for Paseo, and nothing changes without it
   (slack-menu-through-the-slack-plugin).** That plugin (id `slack`) holds one Slack app for several plugins. `via-plugin.ts`
   offers the menu to it (`slack.take`: at start, again while Paseo can't be asked, and when it asks through
   `send-to-paseo.slack.offer`); the person chooses in its settings. Its calls (`send-to-paseo.slack.menu`) run the same
   `createSlackApp`, pop-ups go out through `slack.view`. It passes on only its own person's payloads, so that person is the
   owner there; a payload from anyone else does nothing. It waits 2.2 s, so the answer goes back at once and the work runs
   after it. A submitted pop-up is saved in `plugin-data/send-to-paseo/slack-pending/` (0600) before the answer that closes
   it: after a restart one that hadn't begun is sent, one that had is recorded as failed and never sent twice, and one older
   than 15 minutes is only recorded. That plugin tells the person to press again when an answer was late, so one pop-up (its
   `view.id`), and one message without a form, is sent once. One whose send ended as a recorded failure is forgotten, after
   its file is gone, so pressing again sends it. Without that plugin: one offer nobody takes, no file, no further call. "Couldn't ask" is `unknown`, never "not there". An app of this
   plugin's own stays connected until the person turns it off, because its menu entry stays in Slack until the app is
   deleted there. `plugin/server/slack-plugin.test.mjs`.
13. **Invariant: one Slack app, one connection (one-slack-app-one-connection).** Slack hands each event to any one open
   connection, so two plugins on one app lose events to each other. `server/line-owner/` (copied from the Slack plugin, a
   change goes there first) reads who has the app before every connect and every ack; no record means it's ours, as before,
   and none is written. A record that can't be read: no connection, no ack. Turning the switch on takes the app back only
   when Slack for Paseo isn't there (asked twice, as it may be reloading) or says it doesn't use it. Until then the switch
   shows off, also when it was turned off here before, and the card never says to delete that app (`slackAppHeld`, also when
   the record can't be read). Off is saved too once the app is that plugin's for good: 2.10.0 doesn't read the record. The
   check before an ack takes a moment, so a `disconnect` waits for the events before it.
14. **Invariant: what a person can do in Settings, Slack, an agent can do too (slack-settings-for-agents).** The page's RPCs
   and the tool `send_to_paseo_slack` (`server/slack/tool.ts`) go through one `slackSettings` (`server/slack/service.ts`).
   A token goes in only as a file in Paseo's secrets folder and never comes out, not even its preview. Replacing or removing
   a token says first what will happen and needs `confirm`. **Who may use the menu is set by a person
   (slack-owner-set-by-a-person):** Allow, changing the owner and how agents post (`postHint`, which every later prompt
   from Slack carries) are only in Settings. The tool shows them and says where; it can only refuse a request. A new field in
   `updateSlack` fails `plugin/server/slack-tool.test.mjs` until the tool has it.

There are no `setInterval`s in the plugin server, and there must not be: the rate-limit window
is pruned lazily on each request precisely because a live timer in this subprocess is what hangs
teardown. The exceptions are the shared daemon's background reconnect (a one-shot, unref'd
`setTimeout` that `closeDaemon` clears) the Needs you reporter's resend (one-shot, unref'd, cleared by its `stop()`) the Slack socket's reconnect (one-shot,
unref'd, cleared by `SlackSocket.stop()`, which plugin teardown calls) and the menu offer's few tries with the look at
unfinished sends (one-shot, unref'd, cleared by `MenuThroughPlugin.stop()`). Every external command goes through `server/deps.ts`, which resolves a real executable
and `execFile`s it with an argv array; a lookup that bypasses it also bypasses the well-known-path
probe and the self-check. On Windows the executable is the `.exe` (or `.com`): `fs.access` and `execFile` don't apply
`PATHEXT`, and Node won't run a `.cmd` or `.bat` without a shell (#78). `server/deps.test.mjs` tests every platform's
lookup on any machine, and CI's `windows` job runs it on a real one.


### Extension

- The bearer token lives **only** in the service worker (`chrome.storage`). The content script
  posts intents via `chrome.runtime.sendMessage`; the service worker performs every `fetch`. A
  daemon-controlling credential must never sit next to a host page's JS.
- Button and popover render in a **shadow root**. No global CSS, ever.
- `shared/merge.ts` is the only place that decides which machine a send defaults to. It is pure and
  has no `chrome.*` dependency on purpose — that decision should be readable without a browser.
- All site-specific logic lives behind `SiteAdapter`. Adding a site touches exactly four places:
  `src/content/adapters/<site>.ts`, the `ADAPTERS` registry in `adapters/index.ts`, the
  `content_scripts[].matches` in `public/manifest.json`, and the `styleHint()` CSS branch in
  `src/content/ui/styles.ts`. Nothing else. If a change wants a fifth place, the seam is wrong —
  fix the seam.
- Injection is idempotent and must survive client-side navigation between PRs, on Graphite's
  router and on GitHub's Turbo alike.
- Both scripts match all Graphite app routes so inbox-to-PR navigation loads the lifecycle
  before the first PR. The adapter still gates mounting/resolution on PR URLs. Root replacement
  must re-run injection as well as observation, even when the replacement makes no later mutations.
- Every shadow host we attach to the page gets `containKeyboard()`. A new surface that accepts
  input and skips it will be silently unusable on both sites.
- **The page button's workspace state reads, never asks (button-state-reads-the-warm-resolve).** It comes
  from `shared/button-state.ts` (pure, unit-tested in `test/button-state.test.mjs`) over the resolve the
  page already made (`warmPopoverResolution`), and over every later resolve the popover makes
  (`onResolve`). It refreshes only on tab focus and after a send, at most once per `WORKSPACE_REFRESH_MS`
  (60 s, the bridge's `gh` cache; one deferred refresh when asked inside the window, none while hidden). Hovering or focusing the button counts as asking (the user is about to read it).
  No polling, no new endpoint: every refresh is a resolve, which runs `gh` on the bridge, and GitHub's
  rate limit is shared with the user's agents. The test build shortens the window (`__STP_REFRESH_MS__`).
- **Follow-up's group for "sending repairs" is `sending`, not `fixing`.** The extension knew only the
  pre-2.0 `fixing`, so until 2026-11-22 a Sending row sorted after Quiet in the popover and wore its grey
  dot. `GROUP_ORDER` (`shared/open-workspace.ts`) and the button accept both.
- `mainworld.js` must stay a `world: "MAIN"` content script at `document_start`. An isolated-world
  patch of `history.pushState` never sees the page's own navigations, and the button would keep
  pointing at the PR you first loaded.

## Security

The bridge can start agents that execute arbitrary code on the daemon machine. Treat it as a real
privilege boundary, and don't relax any of these without saying so out loud:

- bind `127.0.0.1` only
- bearer token on everything except `GET /v1/ping`
- reject any request with a non-`chrome-extension://` `Origin`, on the preflight *and* the real
  request — CORS alone does not stop a request firing, only a page reading the response
- validate the `Host` header (DNS rebinding)
- body cap, rate limit, no secrets in logs

The optional Slack shortcut is a second way in, with its own guard: only the Slack user allowed in Paseo can send (a claim from Slack waits for Allow)
(anyone in the Slack workspace can see an installed app's shortcut), it is off by default, and its two tokens are
kept like the pairing token. It talks only to `slack.com`; PRIVACY.md says so.

`GET /v1/ping` takes *optional* auth, which is not the same as no auth: absent means the
unauthenticated liveness check, valid means paired plus the provider and mode lists, and invalid
means `401`. That third case is the whole reason the options page can tell "bridge down" from
"bad token" — do not collapse it.

Unattended permission modes (Claude `bypassPermissions`, Codex `full-access`) are **listed, not
hidden**, and marked. Hiding them would not make them safer; it would only make the mode the agent
actually runs in harder to see.

## Verify changes

Never restart the Paseo daemon; it kills running agents. Reloading the plugin is safe, and only
the global `pluginsEnabled` switch needs `paseo reload`.

### Testing against a live daemon

**A daemon whose `listen` is not loopback requires a password, and then nothing local works
without it** — not the plugin, and not the `paseo` CLI, so you cannot even reload the plugin.
Measured on a daemon at `0.0.0.0:6767`:

| Probe | Result |
| --- | --- |
| `GET /api/health` | `200` — unauthenticated, so this is what liveness is decided by |
| `GET /api/status` | `401 Unauthorized` |
| SDK WebSocket with no password | closed with `Password required` |
| `daemon.auth.password` in `config.json` | a **bcrypt hash** (`$2b$12$…`), so the plaintext is not recoverable |

Supply the plaintext and it all works:

```sh
export PASEO_PASSWORD='…'                     # the CLI reads this one
paseo plugin reload send-to-paseo
```

For the plugin itself prefer `~/paseo-hub/secrets/daemon-password` on a VM that follows the shared
secret convention. Else use `daemonPassword` in
`$PASEO_HOME/plugin-data/send-to-paseo/settings.json`. The subprocess inherits the daemon's
environment, which is fixed at **daemon start**, so a new env var would need a daemon restart —
which is forbidden. Either file is picked up by a plugin reload.

Case 13 of the e2e suite is the only test that needs any of this. Every other case runs against
the mock bridge.

### 1. Plugin

```sh
cd plugin
npm run verify                           # typecheck + 74 server checks + 159 node tests (host-client, settings, deps, main-agent, follow-up, send-message, projectless, daemon-connection, daemon-endpoint, attention, slack, slack-plugin, slack-tool) + 10 agent-tools/chat + 1 native-tools; never touches ~/.config/gh
paseo plugin reload send-to-paseo && paseo plugin ls   # needs PASEO_PASSWORD on an authed daemon
paseo plugin logs send-to-paseo          # expect the three dependency self-check lines, no stack traces
time paseo plugin reload send-to-paseo   # must finish in seconds, twice — proves no reload hang
```

Require `running`, an empty `ERROR` column, and `bridge listening on http://127.0.0.1:7788`.

`node scripts/check-daemon-listen.mjs [form…]` (from the repo root, under the harness's slot on a shared machine)
installs this checkout's plugin into an isolated daemon per `daemon.listen` form (host-port, bare-port, ipv6,
listen-list, socket, unix-url) and requires an authenticated `/v1/ping` to reach it with no connection failure in
the plugin log. `STP_PLUGIN_DIR=<other checkout>/plugin` runs another build (say, main's) for a before/after.

### 2. Extension

```sh
cd extension
npm run typecheck
npm run build
node ../test/e2e.mjs                     # 79 cases; builds dist/ and dist-test/ itself
STP_ONLY=6b,9f node ../test/e2e.mjs      # just those cases, for proving an assertion can fail; never a release gate
```

The suite runs Chromium **headless by default** (`--headless=new` loads MV3 extensions fine, so
it no longer steals focus). Set `STP_HEADED=1` to watch it.

It starts **two** mock bridges: one in-process on `7799`, and a second as a CHILD PROCESS on
`7798` for the multi-host cases (18b–18h). A child process, not a second `createMockBridge()` —
that module keeps its config in a module singleton, so two in one process would share a port, a
token and a machine name, and these must differ. `startBridge2()` races readiness against the
child's own exit so a port left occupied by a previous run fails loudly; it once did not, and a
whole run passed green against a stale bridge.

Every multi-host test restores the single-host seed in a `finally`. Without that, a failing test
leaks a two-host store or a provider preference and the *next* tests fail instead — which is how
one broken assertion in 18h once presented as two unrelated failures in the Mode-select tests.

`findChromium()` looks under the macOS Playwright cache only. On Linux, pass
`STP_CHROMIUM=~/.cache/ms-playwright/chromium-<build>/chrome-linux64/chrome`.

The suite is the real unpacked extension in a real Chromium against captured fixtures and a mock
bridge. Case 13 additionally hits the *live* plugin bridge on 7788, and is read-only by
construction — it calls `/v1/ping` and `/v1/resolve` and never `/v1/send`, because a real send
starts a real agent on the user's machine. Keep it that way.

Case 13 must also stay **free of the operator's own data**: the fixture's owner/repo is fictional
on purpose, so the live `/v1/resolve` returns `project_not_found` and the screenshot it writes
cannot contain real workspace labels or branch names. The populated-candidate path is opt-in via
`STP_LIVE_PR="owner/repo#number"` and takes no screenshot. Do not "fix" case 13 by pointing the
fixture at a real repository — every screenshot in `docs/screenshots/` is committed.

| Test | Guards |
| --- | --- |
| 4 | Resolve prewarming: mounting the PR button reaches `/v1/resolve` before the user clicks, and the popover consumes that result. |
| 8b, 8c | First PR opened from a full inbox load, cleanup on return to inbox, and recovery when Graphite replaces the populated app root without changing the URL. Test manifest paths mirror shipping registration. |
| 8, 24 | SPA re-targeting. The MAIN-world `pushState` shim on Graphite's router and on GitHub's Turbo; a stale PR number can never reach `/v1/resolve`. |
| 10v | Settings version from the installed manifest; per-host matching, older, newer and beta plugin versions. Version differences are informational, never a contract failure or an instruction to downgrade. |
| 10g | Remote plain HTTP is rejected before Chrome permission is requested; an HTTPS proxy URL can request only its exact origin. |
| 11 | The bearer token is unreachable from the page — DOM, shadow roots, attributes, `window`, both storages, plus a static scan of the built bundles. |
| 12 | Every bridge security rule: Origin on preflight and real request, Host, body cap, rate limit and its keying. |
| 13 | The live bridge, read-only. The only test that proves the real plugin and the real extension agree. |
| 17b | The Agent dropdown initializes from the plugin preference, switches both ways, previews the reusable root agent, toggles new-agent-only provider/mode controls, sends the per-request override, and reports both outcomes truthfully. |
| 18 | No fixture host, test port or `dist-test` in a shipping artifact. The default required origin stays `127.0.0.1:7788`; loopback alternates and HTTPS proxy hosts appear only as optional permission patterns or user-entered examples. |
| 18b2 | Simple routing: one stored Primary browser bridge expands two machine slices, and an Additional-machine target sends once to the Primary with the exact `routeId`. |
| 19, 19b, 28, 28b | Keyboard containment on Graphite and on GitHub, with faithful stand-ins for both shortcut layers. `19b`/`28b` cover the Target combobox's own search input, which is a second text-entry surface inside the same shadow root and would otherwise be assumed covered rather than proved covered. |
| 20 | One workspace per stack: a stack sibling is the default, not `create`. |
| 20a–20c | The mode select is filtered per provider with the resolved default preselected and unattended modes marked, `modeId` reaches `/v1/send`, and a degraded resolve with an empty `pr.headBranch` reads as unknown rather than "a different branch". |
| 21–27 | The GitHub adapter: anchor, Paseo's mark as the idle glyph (`paseoMark`), Primer token colours, hash rotation, URL parsing, sub-routes, fallback rungs, and a full resolve-and-send. |
| 6b | Page button states: `sending` (spinner, `aria-busy`), `sent` (check + "Sent", held ~4 s, then idle), `failed` (red dot surviving close, cleared on next open), with the host's width unchanged across states. Uses the mock bridge's `sendDelayMs`. |
| 9b, 9f | Pairing failures (`unauthorized`, `not_configured`) render the setup card (`data-stp-setup`), not an error card, with no raw code visible; 9f also checks the button's `unpaired` state (an ×, "Send to Paseo, Not set up", the fix in its tooltip), **Open setup** opening the options page, and the re-check when the tab becomes visible again. |
| 35 | First install opens the options page once (`onInstalled`), in simple mode, leading with pairing, Advanced collapsed. |
| 34 | The header settings cog: present in every phase, opens the extension's own options page in a new tab (asserted on the real `page` event, not on the intent), does **not** close the popover or discard a typed draft, and activates on Enter. Its glyph is built with `createElementNS`, never `innerHTML` — a content script shares its document with the host page and github.com enforces Trusted Types, which no fixture can reproduce. |
| 33 | The merged-branch case end to end from the popover's side: a rank-2 candidate carrying `stackPrState: "merged"` is the default rather than `create`, is findable by typing "merged", and is described as landed work. The note wording is reason-scoped — it used to read "another branch of this stack" for *every* existing candidate, which is a false claim about a rank-3 "same project" workspace. The route-reason line (`data-stp-route-reason`, shown in the target box and again after a send) now uses the Paseo card's own words: "On the PR's branch" / "On <branch>, another branch of this stack" / "On <branch>, a merged branch of this stack" (amber) / "New worktree for #N". |
| 36–36d | "Workspace for this PR": Follow-up's 14px icon (`followUpMark`, named "From Follow-up") leads the heading only when the section renders, without making the label taller; resolve asks for the Follow-up view only while Follow Up browser access is on; one owner, three owners plus `more`, a tracked repo with no owner, and no section when Follow-up is absent or the repo untracked. **Open** is a real `paseo://` anchor by default; the web toggle rewrites it to `app.paseo.sh` in a new tab (click intercepted, never the network), keeps the draft and persists. |
| 36e | Follow-up not reached in time (`followUpUnreachable`) keeps the section: a quiet "Couldn't reach Follow-up just now" line with **Retry** (re-asks once, replaces the line with the real answer, keeps the draft), never "No workspace owns this PR yet"; and the registered owner's row with its Open link when `follow.pr-owner` answered. |
| 37 | The page button's workspace state (direction D) for every state in DESIGN.md's table, on Graphite and GitHub, light and dark: the label never changes; a 9px solid dot for needs-you, a 7px dot for working, an × for unreachable / not set up, nothing otherwise; the chip word only in needs-you states, sharing the dot's tone, clamped, the only thing that widens the row; an older Follow-up without `tone` still gets a dot; accessible name "Send to Paseo, <state>"; the tooltip (not `title`) describes it; nothing `aria-live`. |
| 37b | The tooltip shows on keyboard focus at once and on hover after a beat, under the button and inside the window, Esc hides it, it never covers the open composer; click opens the composer with the owning workspace first (never a deep link). |
| 37c | Refresh rules: no resolve while the page sits (no polling); tab focus refreshes once, more focuses inside the window wait for one deferred refresh; after a send the popover's own resolve repaints the button. |
| 37d | Sending and Sent win over the chip, which keeps its room so the host row never shifts. |
| 37h | Only with `STP_HERO_SHOT=<file>`: captures the README hero's left panel from the real extension (GitHub fixture, dark, Agent working, composer open, fictional data). Otherwise a no-op pass. |
| 29–32 | The Target combobox, which is a hand-built listbox rather than a `<select>`: filtering by workspace name, branch fragment, bare PR number with and without `#`, and multi-word tokens in any order; the empty-result row committing nothing; a keyboard-only path from open to send including wrap-around at both ends; and the two dismissal layers — Esc and click-outside must close the dropdown *before* the popover, which the popover's document-level capturing listeners have to cooperate on. |

When changing a test, confirm it still fails for the right reason: break the thing on purpose,
watch it fail, then restore. A test that cannot fail is worse than no test.

### 3. Keyboard behaviour

Keyboard behaviour must be tested with **real keystrokes** (`page.keyboard.type`). Playwright's
`locator.fill()` sets `value` directly and dispatches no key events, so it cannot observe host-page
shortcut interference — that is exactly how the containment bug reached a user. Tests 19 and 28
are the regression tests; verify they can still fail by stubbing out `containKeyboard`.

### 4. UI

UI changes get checked in a wide window and a compact one, in both light and dark themes. On
GitHub, also check an explicit `data-color-mode` — the button reads Primer's own custom
properties, which inherit through the shadow boundary, so a theme pinned against the OS setting is
a distinct case.

### 5. Honesty

Keep `plugin/VERIFICATION.md` and `extension/VERIFICATION.md` honest: real commands, real output,
and failures recorded as failures. A limitation that is written down is worth more than one that
is quietly not tested. When a past claim turns out to be wrong, correct it and say so rather than
deleting the record.

## Release notes

Every GitHub release, betas included, shows real notes in one shape across Tom's plugins. `scripts/release-notes.mjs`
(identical in each repo; keep the copies in sync) builds the body and the publish workflow creates the release with it:

```
<summary or "## What's new in X.Y.Z-beta.N">

### New        what a user can now do
### Improved   what got better
### Fixed      what stopped going wrong

## Install     the command for that channel, the Paseo minimum
```

- **Betas** are generated: the titles of the PRs merged since the previous tag, grouped by their prefix (`feat` is New,
  `fix` is Fixed, anything else user-visible is Improved). `docs`, `chore`, `ci`, `test`, `refactor` and `build`
  PRs, bots, merge lines and raw commit text never appear. So write PR titles as a sentence a user can read:
  `fix: remember which Follow-up plugin id answered`. No PR numbers, no em dashes.
- **Stable and rc** are curated: add `release-notes/<version>.md` (an rc uses its final version's file) before tagging. One
  summary sentence, then `### New`, `### Improved`, `### Fixed` with plain-words bullets for the person using the plugin,
  grouped by what they get and merged across every beta since the last stable. Omit empty groups. The publish workflow
  runs `node scripts/release-notes.mjs --check <tag>` first and fails a stable or rc tag that has no file, before anything
  is published.
- Releases that already exist: edit the body with `gh release edit <tag> --notes-file <file>`. Never touch the tag, assets
  or the prerelease/latest flags. In-app What's new popups stay major-only; this is GitHub only.
- `node --test test/release-notes.test.mjs` covers the generator .

## Create a release

**Release permission** (Tom, 2026-12-08: "Please don't release minor version before me approving the release notes
in an rc" / "patch versions are fine, I trust you"). No agent releases outside these rules. Features and fixes ship to
a beta by default (`vX.Y.Z-beta.N`, npm `beta` dist-tag; see Betas below); betas need no ask.

- **A minor or major stable** (`X.Y.0`: npm `latest` and the Chrome Web Store) ships only after an rc
  (`vX.Y.0-rc.N`) carried its final curated notes, was installed, and Tom approved those notes. Cut the rc, install
  it, tell him, and wait. His OK naming the version is not enough on its own. Quote his approval of the notes in the
  release commit body.
- **A patch** (fixes only) needs no per-version ask: beta first, then tell Tom it shipped. A hotfix is a patch too and
  needs no ask either (Tom, 2026-12-05: "If it's not that hard I give you perms to release a patch by yourself"); it
  may skip its own beta when the fixed code already ran live in a beta. Tell Tom after it ships.

Exercised through `v1.4.2`; npm and GitHub releases are published. Chrome publication follows
Google approval; verify its version and rollout through the store status workflow. `origin` is
`github.com/tomgrin10/send-to-paseo`, and tags live on `main`.

- Release user-facing features, bug fixes, compatibility changes, or contract changes.
  Documentation-only edits normally do not need a release.
- Use SemVer: patch for compatible fixes, minor for backward-compatible features, major for
  breaking behaviour or compatibility changes. `contract` in `CONTRACT.md` is versioned separately
  and only increments on a breaking wire change — an additive optional field does not touch it.
- The version lives in four places and they must agree: `plugin/package.json`,
  `PLUGIN_VERSION` in `plugin/shared/contracts.ts`, `extension/package.json`, and `version` in
  `extension/public/manifest.json`. Update the Paseo minimum in the README badge only when
  compatibility actually changes.
- Before pushing the release tag, require a clean tree, passing typechecks on both halves, `node
  plugin/check-deps.mjs` green, the full e2e suite green, a successful plugin reload with clean logs, and a
  secret audit of the exact release snapshot — the pairing token and `settings.json` must never be
  committed.
- Tag the exact release commit as `vX.Y.Z` and push the tag. `.github/workflows/publish-npm.yml`
  verifies both halves, checks all four versions against the tag, inspects the packed plugin,
  packages only the shipping extension, and publishes the plugin through npm Trusted Publishing.
  It then creates the GitHub release with notes from `scripts/release-notes.mjs` (see Release notes) and attaches `send-to-paseo-extension.zip`.
  Do not run `npm publish` manually except to recover from a diagnosed workflow failure.
- The release then calls `.github/workflows/publish-chrome.yml` to upload that ZIP through API v2
  and submit it for automatic publication after approval. This requires the one-time Google setup
  in `docs/chrome-web-store/AUTOMATION.md`. Missing configuration fails the Chrome job explicitly;
  it does not undo npm publication or the GitHub release.
- **Betas.** Tag `vX.Y.Z-beta.N` after bumping only `plugin/package.json` and `PLUGIN_VERSION`;
  the extension and manifest stay on their stable version (Chrome rejects `-beta`). CI publishes
  with `--tag beta`, verifies `latest` did not move, marks the GitHub release as a prerelease, and
  skips the extension ZIP and the Chrome submission. Install with
  `paseo plugin update send-to-paseo --version X.Y.Z-beta.N`.
- Wait for the workflow and npm registry propagation before updating the installed plugin.
  Google controls Chrome review timing. Store installations update through Chrome; unpacked
  installations still need the new ZIP. The workflow preserves the store's existing visibility.
- Retry a failed Chrome submission using `publish-chrome.yml`'s `workflow_dispatch` on `main`,
  with `operation=publish` and the existing release tag. Do not republish npm. The publisher
  checks store status, skips the same pending/published version, refuses stale releases or
  replacing another active submission, and waits for asynchronous upload processing to succeed.

Publisher regression tests: `node --test test/chrome-web-store.test.mjs`. Packaging verification:
`RELEASE_TAG=vX.Y.Z node scripts/check-release.mjs` and
`RELEASE_TAG=vX.Y.Z python3 scripts/package-extension.py` after a shipping build.
Changing release tooling runs these checks and both existing verification suites; no daemon restart
or product version bump is needed. Keep the Chrome service account in a personal Cloud project.

Never move or rewrite a published tag. Ship corrections as a new patch release.

**After every stable, update the plugin's listing.** As soon as npm's `latest` shows the new stable (never a beta or an rc), open a PR on [getpaseo/plugins](https://github.com/getpaseo/plugins) titled `Bump tomgrin10/send-to-paseo to X.Y.Z`. Don't wait for the registry's bump bot. In `plugins/tomgrin10/send-to-paseo.json`, repin the artifact (version, `resolved` and `integrity` from npm), set `repository.commit` to the commit `vX.Y.Z` points to and `reviewedAt` to now. Replace the previous release's review evidence: rewrite every `passed` entry that names the old version (the `integrity` summary at least) for the new tarball, and point `review.reviewUrl` at the new PR once it is open (a second commit on the same branch). Then compare the old and new npm tarballs and update the `review` block to match what the new version does: a `changes` entry, plus every capability, note or dependency entry the release widens ([REVIEW.md](https://github.com/getpaseo/plugins/blob/main/REVIEW.md)). Never understate it. Run `npm run validate -- --changed --online` there, open the PR, and never merge it or nudge the maintainers. If the icon, name, description or screenshots changed, check that https://paseo.sh/plugins/tomgrin10/send-to-paseo shows the new ones too.

### Things that will stop a release on a fresh machine

Each of these cost time on the v0.3.0 release and none of them is guessable:

- **No git identity is configured.** Commits use
  `Tom Gringauz <17593920+tomgrin10@users.noreply.github.com>`; pass it per command with
  `git -c user.name=… -c user.email=…` rather than writing it into a shared config.
- **Two GitHub accounts are logged into `gh`, and the default one cannot push.** A second (work) GitHub account has
  pull-only access; the owner `tomgrin10` has admin. `gh auth switch --user tomgrin10` before
  pushing, and switch back afterwards — it is global state other tools share.
- **`zip` is not installed.** Build the artifact with Python's `zipfile`.
- **On Linux the e2e suite can't find Chromium by itself.** `findChromium` in `test/e2e.mjs` only
  searches the macOS cache (`~/Library/Caches/ms-playwright`). Point it at the Linux one:
  `STP_CHROMIUM=~/.cache/ms-playwright/chromium-<rev>/chrome-linux64/chrome` (2026-11-12, v2.4.1).
- **A crashed e2e run leaves its mock bridges listening (7799, 7798).** The next run's bridge then
  dies with the port taken, the orphan answers its ping, and case 18e waits forever on `stopBridge2`.
  Before rerunning, `pkill -f test/mock-bridge.mjs` for your own worktree, and wrap the run in `timeout`
  (2026-11-12, v2.4.1).
- **`node test/e2e.mjs` cannot be fully green on a machine without a password-free Paseo
  daemon.** Case 13 needs one. See "Testing against a live daemon" below, and do not read a
  red 13 as a broken build.

## Automated publishing recovery

The npm release workflow supports `workflow_dispatch` with an existing `tag` for recovery without rewriting tags. It checks that the checked-out tag is on `main` and matches package versions. Use Node 24 and npm 11.20.0 with GitHub OIDC; do not set `registry-url` on setup-node or configure token-placeholder authentication. Retrying an already-published package requires its registry integrity to match the packed snapshot. A new publish is verified against the registry before downstream release steps continue.

## Public repo: no real identifiers

This repository is public, and so is everything built from it: npm packages, release files, PR and issue text. A name that lands in a commit stays in git history and in every published package, and removing it later takes a history rewrite, npm unpublishes and GitHub Support. Keep real-world identifiers out of everything you write here.

- **Never write** the developer's employer or its domain, GitHub org or repo names, Slack or Linear workspace URLs, cloud project, service, registry or deploy-label names, customer names, colleagues' GitHub logins, work email addresses, real machine hostnames, or absolute home paths. This covers code, defaults, tests, fixtures, docs, screenshots, commit messages, PR titles and descriptions, review replies and issues.
- **Use fictional stand-ins:** org `example`, repo `example/app`, project `acme`, host `dev-box`, email `alice@example.com`, path `/home/user`. Ticket keys such as `ABC-123` and first names on their own are fine.
- **Machine-specific values live on the machine.** Which services to watch, who reviews, local paths: read them from local settings. Never ship them as defaults in the code.
- **Output from real data stays local.** Logs, sample results and screenshots from a run on the developer's real setup don't go into a commit or PR as-is. Describe them, or swap every real value for a fictional one first.
- **Commit only source.** Never commit symlinks, `node_modules`, or anything that points into the local machine. Before every commit, read `git diff --cached` for absolute paths and real names.
- **Found one already in the repo?** Fix it in a commit whose message doesn't quote the value (for example "replace a real name with a fictional one"), and tell the developer so they can decide whether history and npm need cleaning too.

## Screenshots

Screenshots live in one place, so nobody has to hunt for them and nothing stray ships in the package.

- **README and listing images** (cover, plugin page media, release-note images): `docs/media/`, shipped in the package.
- **Every other screenshot** (PR evidence, before/after pairs, review renders): `docs/screenshots/<topic>/`, not in
  package.json `files`. Never `docs/pr/`, `docs/evidence/`, `.github/pr-media/` or a new folder per feature.
- Both use synthetic data only (see above).

## Settings version labels

The extension header reads its version from `chrome.runtime.getManifest().version`; the Paseo settings footer reads `PLUGIN_VERSION`. Both are selectable text. Per-host plugin versions stay visible, and differences name the extension version without prescribing an update: beta plugins can intentionally differ from the stable Chrome extension.

- The daemon connection's endpoint is the kit's `daemon-endpoint` module, vendored under `server/daemon-endpoint` (plain
  JavaScript plus `index.d.mts`; `package.json` `files` ships both).
- Display settings use the kit subscription feed, with a one-minute read only while unavailable. Release the feed on unload. Vendored settings-feed modules must match the pinned kit; edit the kit first.
