<img src="https://raw.githubusercontent.com/tomgrin10/send-to-paseo/main/plugin/assets/icon.png" width="80" height="80" alt="Send to Paseo icon">

# Send to Paseo

[![npm version](https://img.shields.io/npm/v/send-to-paseo?style=for-the-badge&color=cb3837)](https://www.npmjs.com/package/send-to-paseo)
[![npm downloads](https://img.shields.io/npm/dm/send-to-paseo?style=for-the-badge&color=cb3837)](https://www.npmjs.com/package/send-to-paseo)
[![Paseo](https://img.shields.io/badge/Paseo-%E2%89%A5%200.14.0-8A63D2?style=for-the-badge)](https://paseo.sh/plugins/tomgrin10/send-to-paseo)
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
- From Slack, too: send a Slack message to an agent from the message's menu, and it answers in the thread
  as you. Optional and off by default; it works without the Chrome extension.
- With [Changed My Mind](https://paseo.sh/plugins/tomgrin10/edit-messages), edit or take back a pull request message
  right on its card in the agent's chat.
- Send work to your laptop or another connected Paseo machine.
- See where every send went: the agent's chat opens on a card with the PR, your instruction,
  and why it landed in that workspace, and the Send to Paseo screen in Paseo lists recent sends.

## Install

Requires [Paseo](https://paseo.sh) 0.14.0 or newer and `git` on the computer running Chrome.

1. **Add the extension.** Open [Send to Paseo in the Chrome Web Store](https://chromewebstore.google.com/detail/send-to-paseo/blflbbgkckbabbkoigpocilbkkmfijfg)
   and click **Add to Chrome**.
2. **Install the Paseo plugin.** Enable plugins in Paseo's **Settings → Plugins**, then run:

   ```sh
   paseo plugin install npm:send-to-paseo
   ```

   Or press Install on its [plugin page](https://paseo.sh/plugins/tomgrin10/send-to-paseo).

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

## Send a Slack message to Paseo

Hand a Slack message to an agent without leaving Slack. It's off until you turn it on, and it doesn't need the Chrome
extension: it works from the Slack desktop app and your phone, with no browser open.

### Use it

On any Slack message, open the **⋯** menu (long-press on a phone) and choose **Send to Paseo**. A small form opens:

- **Send to**: a new agent, or any workspace. Type part of its name, branch, project or agent; small typos are fine.
  With [Follow-up](https://github.com/tomgrin10/paseo-follow-up) installed, a PR number or title or a linked issue
  finds it too. The message goes to the workspace's main agent.
- **Project**: where a new agent starts. Your default project is picked for you; choose another for this message if
  you like.
- **Instruction**: what you want done. Leave it empty for "Do what's asked and reply in the thread".
- **Reply**: **Post the reply as me** (the default: the agent answers in that thread as you), **Draft a reply in the
  thread (I send it)**, or **Don't reply in Slack**.

Press **Send**. The agent gets the message, who wrote it and where, the thread to answer in, and your instruction,
each clearly labelled ("Message from bob in #acme-ops", "Instructions from alice"). Its chat in Paseo opens on a From
Slack card that shows the same.

Want one click? Turn on **Skip the pop-up**: the shortcut then sends straight to your defaults.

### Set it up, once

1. In Paseo, open **Send to Paseo → Slack** and press **Create your Slack app**. Slack opens with everything filled in,
   named after you. Pick your workspace, press **Next**, then **Create**. If you like, give the app its icon: the
   section links to the picture and to the page in Slack that takes it.
2. Paste the app's two tokens: an **app-level token** with the scope `connections:write` (Basic Information → App-Level Tokens)
   and the **Bot User OAuth Token** (Install App, right after installing the app). Each is checked as you paste it, in
   either box, and the second one connects. If your workspace requires admin approval for apps, installing sends your
   admins a request.
3. Use the shortcut on any message and press **Use as me**, then press **Allow** in the Slack section in Paseo (the
   sidebar item shows a dot while the request waits).

The plugin connects to Slack from your machine (Socket Mode), so Slack never needs a public address for it. The app
asks for one Slack permission, `commands`. Tokens stay in the plugin's own settings file and show only as previews.

Only the person you allow can use your shortcut. A request from Slack never makes an owner by itself, so a colleague
who finds the shortcut first can't start agents on your machine: you'd see their request in Paseo and press
**Deny**. One request waits at a time, for 15 minutes. You can reset the owner in the same section.

### With the plugin Paseo for Slack

If you have the plugin Paseo for Slack, you don't need a second Slack app: in that plugin's settings, choose Send to Paseo
for the message menu. The menu, the form and your defaults stay the same, and there's nothing to set up here. An app you
made here before keeps working until you turn it off in the Slack section; then you can delete it in Slack.

Sending through Paseo for Slack is new and has only been tested against a simulated Slack so far.

### For teammates

A team can share one app with the plugin Paseo for Slack: each person's menu goes to their own Paseo. Without it, each
person sets up their own Slack app with their own Paseo. Every installed app's shortcut
shows in every member's message menu, so the manifest names your app and its shortcut after you ("Send to Paseo
(alice)"). Anyone else who uses yours is told it's private.

### If the agent can't post to Slack

The agent replies with your own Slack tools, so the reply comes from you, not a bot. It looks for
`slack_send_message` (or `slack_send_message_draft`), searches for it if it isn't loaded, and says so in Paseo if it
can't post. If your agents reach Slack some other way, describe it in **How agents post to Slack** (for example "the
acme-slack CLI: acme-slack send"); leave it empty otherwise.

<details>
<summary>The Slack app manifest (without a name; the Slack section fills yours in)</summary>

```json
{
  "display_information": {
    "name": "Send to Paseo",
    "description": "Send a Slack message to a Paseo agent."
  },
  "features": {
    "bot_user": {
      "display_name": "Send to Paseo",
      "always_online": false
    },
    "shortcuts": [
      {
        "name": "Send to Paseo",
        "type": "message",
        "callback_id": "send_to_paseo",
        "description": "Send this message to a Paseo agent"
      }
    ]
  },
  "oauth_config": {
    "scopes": {
      "bot": [
        "commands"
      ]
    }
  },
  "settings": {
    "interactivity": {
      "is_enabled": true
    },
    "org_deploy_enabled": false,
    "socket_mode_enabled": true,
    "token_rotation_enabled": false
  }
}
```

</details>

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

## For agents

- `send_to_paseo_bridge_status` reports the bridge's state, port, pairing status, send mode, default provider and the
  health of the executables it needs (`git`, `gh`). Pairing tokens, connection codes, daemon credentials and recent
  prompt text are never included. It doesn't start agents, send work or change pairing.

The tool reaches interactive Claude and Codex sessions; set the agent label `plugin-tools/enabled` to `"false"` to turn
it off for one agent.

## Privacy and security

No ads, analytics, or telemetry. Requests go to the Paseo bridges you configure. Pairing tokens
stay in Chrome extension storage and are never exposed to the PR page's JavaScript. With Slack turned on, the plugin
also talks to `slack.com` with the tokens you gave it, and only for the shortcut. If you choose it for the message menu in
the plugin Paseo for Slack, that plugin talks to Slack instead.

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

The icon uses Paseo's brand mark, and the extension uses Lucide's settings icon. Paseo is Apache-2.0,
© 2025-present Mohamed Boudra; Lucide is ISC.

<!-- other-plugins:start (generated from paseo-plugin-kit's other-plugins/plugins.mjs; refresh with `npm run readme:other-plugins`) -->

<!-- prettier-ignore-start -->

## Other plugins

| | Plugin | What it does |
| --- | --- | --- |
| <a href="https://paseo.sh/plugins/tomgrin10/attach-secrets"><img src="https://raw.githubusercontent.com/tomgrin10/paseo-attach-secrets/main/assets/icon.png" width="32" height="32" alt=""></a> | [Attach Secrets](https://paseo.sh/plugins/tomgrin10/attach-secrets) | Give an agent a key or password without pasting it into the chat. |
| <a href="https://paseo.sh/plugins/tomgrin10/edit-messages"><img src="https://raw.githubusercontent.com/tomgrin10/paseo-edit-messages/main/assets/icon.png" width="32" height="32" alt=""></a> | [Changed My Mind](https://paseo.sh/plugins/tomgrin10/edit-messages) | Edit and delete messages you already sent; the agent gets a short correction. |
| <a href="https://paseo.sh/plugins/tomgrin10/defer"><img src="https://raw.githubusercontent.com/tomgrin10/paseo-defer/main/assets/icon.png" width="32" height="32" alt=""></a> | [Defer](https://paseo.sh/plugins/tomgrin10/defer) | Send a message to an agent later: after a delay, at a set time, or when your usage resets. |
| <a href="https://paseo.sh/plugins/tomgrin10/dictation"><img src="https://raw.githubusercontent.com/tomgrin10/paseo-dictation/main/assets/icon.png" width="32" height="32" alt=""></a> | [Dictation](https://paseo.sh/plugins/tomgrin10/dictation) | Dictate with a local model, and never lose a recording. |
| <a href="https://paseo.sh/plugins/tomgrin10/follow-up"><img src="https://raw.githubusercontent.com/tomgrin10/paseo-follow-up/main/assets/icon.png" width="32" height="32" alt=""></a> | [Follow-up](https://paseo.sh/plugins/tomgrin10/follow-up) | Every agent, one inbox: what all your agents need from you, ranked. |
| <a href="https://paseo.sh/plugins/tomgrin10/switcher"><img src="https://raw.githubusercontent.com/tomgrin10/paseo-switcher/main/assets/icon.png" width="32" height="32" alt=""></a> | [Navigator](https://paseo.sh/plugins/tomgrin10/switcher) | Back and forward through the workspaces, sessions and pages you visited. |
| <a href="https://paseo.sh/plugins/tomgrin10/voice"><img src="https://raw.githubusercontent.com/tomgrin10/paseo-by-voice/main/assets/icon.png" width="32" height="32" alt=""></a> | [Paseo by voice](https://paseo.sh/plugins/tomgrin10/voice) | Talk with one of your agents in the ChatGPT or Claude app, when your hands are busy. |
| <a href="https://paseo.sh/plugins/tomgrin10/slack"><img src="https://raw.githubusercontent.com/tomgrin10/paseo-slack/main/assets/icon.png" width="32" height="32" alt=""></a> | [Paseo for Slack](https://paseo.sh/plugins/tomgrin10/slack) | Write to your agents from Slack, and get their answers in the thread. |
| <a href="https://paseo.sh/plugins/tomgrin10/smart-session"><img src="https://raw.githubusercontent.com/tomgrin10/paseo-smart-session/main/assets/icon.png" width="32" height="32" alt=""></a> | [Smart Session](https://paseo.sh/plugins/tomgrin10/smart-session) | See when your plan runs out, and let agents compact themselves at a safe point. |
| <a href="https://paseo.sh/plugins/tomgrin10/transcript-search"><img src="https://raw.githubusercontent.com/tomgrin10/paseo-transcript-search/main/assets/icon.png" width="32" height="32" alt=""></a> | [Transcript Search](https://paseo.sh/plugins/tomgrin10/transcript-search) | Find what was said in any past session, on every connected host. |
| <a href="https://paseo.sh/plugins/tomgrin10/transfer"><img src="https://raw.githubusercontent.com/tomgrin10/paseo-transfer/main/assets/icon.png" width="32" height="32" alt=""></a> | [Transfer](https://paseo.sh/plugins/tomgrin10/transfer) | Copy or move a workspace to another host, with its history and conversations. |
| <a href="https://paseo.sh/plugins/tomgrin10/vitals"><img src="https://raw.githubusercontent.com/tomgrin10/paseo-vitals/main/assets/icon.png" width="32" height="32" alt=""></a> | [Vitals](https://paseo.sh/plugins/tomgrin10/vitals) | CPU, RAM and disk meters, and how much memory each agent uses. |

<!-- prettier-ignore-end -->

<!-- other-plugins:end -->

## License

[MIT](LICENSE) © 2026 Tom Gringauz.
