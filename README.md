# send-to-paseo

[![npm version](https://img.shields.io/npm/v/send-to-paseo?style=for-the-badge&color=cb3837)](https://www.npmjs.com/package/send-to-paseo)
[![npm downloads](https://img.shields.io/npm/dm/send-to-paseo?style=for-the-badge&color=cb3837)](https://www.npmjs.com/package/send-to-paseo)
[![Paseo](https://img.shields.io/badge/Paseo-%E2%89%A5%200.14.0-8A63D2?style=for-the-badge)](https://paseo.sh)
[![License](https://img.shields.io/github/license/tomgrin10/send-to-paseo?style=for-the-badge&color=2563eb)](LICENSE)
[![Chrome Web Store](https://img.shields.io/badge/Chrome_Web_Store-Install-4285F4?style=for-the-badge)](https://chromewebstore.google.com/detail/send-to-paseo/blflbbgkckbabbkoigpocilbkkmfijfg)

Send instructions from GitHub and Graphite pull requests to your [Paseo](https://paseo.sh) agents.
Choose a workspace, start a new agent or continue with an existing one, and send.

![Send to Paseo open on a GitHub pull request, and the card the send becomes in the agent's chat in Paseo](plugin/docs/media/send-to-paseo-hero-dark.png)

<sub>Screenshots use synthetic repositories and data.</sub>

- Reuse an existing workspace or check out the pull request in a new worktree.
- Keep stacked pull requests in the same workspace.
- With [Follow-up](https://github.com/tomgrin10/paseo-follow-up), see which workspace owns the PR and what it needs, and open it in Paseo from the PR page.
  The button itself shows when it's your turn: a word like **Merge ready**, **Asks you** or
  **Conflict** beside the label, a small blue dot while an agent works, nothing while you wait.
- Send work to your laptop or another connected Paseo machine.
- See where every send went: the agent's chat opens on a card with the PR, your instruction,
  and why it landed in that workspace, and the Send to Paseo screen in Paseo lists recent sends.

## Install

Requires [Paseo](https://paseo.sh) 0.14.0 or newer and `git` on the computer running Chrome.

1. **Add the extension.** Open [Send to Paseo in the Chrome Web Store](https://chromewebstore.google.com/detail/send-to-paseo/blflbbgkckbabbkoigpocilbkkmfijfg)
   and click **Add to Chrome**.
2. **Install the Paseo plugin.** Enable plugins in Paseo's **Settings → Plugins**, then run:

   ```sh
   paseo plugin install send-to-paseo
   ```

3. **Pair once.** In Paseo, open **Send to Paseo** and press **Copy token**. Chrome opens the
   extension's setup page when you add it (later: click the extension's icon); paste the token
   and press **Test connection**. The Send to Paseo screen switches to your send history once
   Chrome connects.

   <picture>
     <source media="(prefers-color-scheme: light)" srcset="plugin/docs/media/send-to-paseo-card-light.png">
     <img alt="A send as it appears in the agent's chat: the PR, where it landed and why, the PR title and branches, and the instruction" src="plugin/docs/media/send-to-paseo-card-dark.png" width="640">
   </picture>

Open a GitHub or Graphite pull request, click **Send to Paseo**, type an instruction, and press
**Send**. Chrome keeps the extension up to date automatically.

## Connect Follow Up

When [Follow Up](https://github.com/tomgrin10/paseo-follow-up) is installed on a destination
machine, the composer selects the agent registered for that PR. You can still choose a new agent.
Without Follow Up, normal workspace and main-agent matching continue to work.

With Follow Up installed, a send that failed shows in its Needs you instead of the red dot on
Send to Paseo's sidebar item. Without it, the red dot stays as it is.

To control Graphite’s **Merge when ready** from Follow Up, use Send to Paseo 2.2+ and Follow Up
0.3.4+, and keep Graphite open and signed in. Follow Up connects automatically through the
existing Send to Paseo pairing and uses its tracked repositories. There is no second setup.

Toggle changes ask for confirmation in Chrome. You can allow future changes for that repository
on the confirmation, then revoke that permission or turn off browser access in extension settings
→ **Follow Up**. This controls the PR setting, including later pushes.
See the [integration and security contract](docs/follow-up-integration.md).

## Add another Paseo machine

Configure the other computer as a host in Paseo and install the plugin there, then:

1. On that computer, open **Send to Paseo → Share this Paseo machine**, click **Enable private
   access**, and copy the connection code.
2. On the computer running Chrome, open **Send to Paseo → Paseo machines**, find that machine,
   paste the code, and click **Connect additional machine**.

Private access uses Tailscale Serve on the other computer. Keep connection codes private.
See the [connection guide](plugin/README.md#connect-primary-and-additional-paseo-machines)
for requirements and manual setup.

## Troubleshooting

- **No button:** check that the extension is enabled and refresh the GitHub or Graphite PR page.
- **An × on the button:** Send to Paseo couldn't reach Paseo, or isn't set up yet. Hover or
  focus the button to see which.
- **Can't reach Paseo:** run `paseo plugin ls` to check that the plugin is running, then
  `paseo plugin logs send-to-paseo` for details.
- **Token rejected:** copy the pairing token again from the plugin on the computer running Chrome.
- **Update required:** update the plugin and extension so they use compatible versions.

More help: [plugin troubleshooting](plugin/README.md#troubleshooting) and
[extension troubleshooting](extension/README.md#troubleshooting).

## Privacy and security

No ads, analytics, or telemetry. Requests go to the Paseo bridges you configure. Pairing tokens
stay in Chrome extension storage and are never exposed to the PR page's JavaScript.

The plugin runs locally and can start agents on your machine. See the
[privacy policy](PRIVACY.md) and [security model](plugin/README.md#security-model) for details.

## Development

<details>
<summary>Build from source or install an unpacked extension</summary>

To build the extension, install Node and npm, then run:

```sh
git clone https://github.com/tomgrin10/send-to-paseo
cd send-to-paseo/extension
npm install
npm run build
```

Open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, and select
`extension/dist`. Alternatively, unzip `send-to-paseo-extension.zip` from the
[latest release](https://github.com/tomgrin10/send-to-paseo/releases/latest) and load that folder.
Keep the folder in a permanent location; unpacked installations need manual updates.

To install the plugin from a checkout:

```sh
paseo plugin add /absolute/path/to/send-to-paseo/plugin
```

See [AGENTS.md](AGENTS.md) for verification commands and release procedures.
Version tags trigger npm publication, the GitHub release and extension ZIP, and Chrome review
submission. [Publishing setup and recovery](docs/chrome-web-store/AUTOMATION.md).

</details>

- [Plugin docs](plugin/README.md): requirements, configuration, workspace resolution, and security.
- [Extension docs](extension/README.md): building, pairing, and browser integration.
- [Bridge contract](CONTRACT.md) and [design notes](PLAN.md).
- Verification records: [plugin](plugin/VERIFICATION.md) and [extension](extension/VERIFICATION.md).

## Credits

The extension uses Paseo's brand mark and Lucide's settings icon. Paseo is Apache-2.0,
© 2025-present Mohamed Boudra; Lucide is ISC.

## License

[MIT](LICENSE) © 2026 Tom Gringauz.

## Other plugins

- [Defer](https://github.com/tomgrin10/paseo-defer) — Schedule messages for later delivery.
- [Follow-up](https://github.com/tomgrin10/paseo-follow-up) — Track workspace PRs, remaining tasks and completion.
- [Smart Session](https://github.com/tomgrin10/paseo-smart-session) — Context compaction and usage insights.
- [Transcript Search](https://github.com/tomgrin10/paseo-transcript-search) — Search conversations across connected hosts.
- [Transfer](https://github.com/tomgrin10/paseo-transfer) — Copy or move workspaces between hosts.
- [Vitals](https://github.com/tomgrin10/paseo-vitals) — Host, process, agent and Docker monitoring.
- [Workspace Switcher](https://github.com/tomgrin10/paseo-switcher) — Arc-style Ctrl+Tab between recent workspaces.
