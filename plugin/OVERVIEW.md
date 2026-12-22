# Send to Paseo

**Send a pull request to a Paseo agent from GitHub or Graphite.**

A Chrome extension adds a **Send to Paseo** button to GitHub and Graphite pull requests. Write an instruction, choose a
workspace, start a new agent or continue with an existing one, and send. This plugin is the local bridge the extension
talks to.

## What it does

- **The right workspace.** Reuse the workspace already on the pull request's branch, keep stacked pull requests
  together, or check the pull request out in a new worktree.
- **A card for every send.** The agent's chat opens on a card with the pull request, your instruction and why it landed
  in that workspace. The Send to Paseo screen lists recent sends, each one opening its agent.
- **With Follow-up**, the pull request page shows which workspace owns it and what it needs, and the button says when
  it's your turn (**Merge ready**, **Asks you**, **Conflict**). A failed send shows in Follow-up's Needs you.
- **From Slack, too.** Turn on Slack and a Slack message's **⋯** menu gets **Send to Paseo**: pick a new agent or
  search any workspace, add an instruction, and the agent answers in the thread as you (or drafts it, or stays quiet). Works
  from the Slack desktop app with no browser; the plugin connects to Slack over Socket Mode. Off by default.
- **Several machines.** One bridge beside the browser can forward sends to other Paseo machines over HTTPS, for example
  on your tailnet with Tailscale Serve.
- **For agents.** `send_to_paseo_bridge_status` reports the bridge's state and the health of the tools it needs, never
  a token or a prompt. Set the agent label `plugin-tools/enabled` to `"false"` to turn it off.
- **Pairing.** Copy the pairing token from the Send to Paseo screen into the extension's options. Regenerating it
  unpairs any extension that has the old one.

## What it never does on its own

It starts or messages an agent only when you send from a paired extension, or, with Slack turned on, when the Slack
user you allowed in Paseo sends a message with it (a claim made in Slack waits for your Allow). The bridge listens on `127.0.0.1` (port
7788 by default), needs the pairing token for every request but a health check, and refuses requests from web pages.
The agent runs on this host with the permission mode you chose, so pair only extensions you trust. No ads, analytics
or telemetry.

## Requirements

Paseo 0.14 or newer, the Send to Paseo Chrome extension (not needed for Slack), and `git` on the daemon host. Slack
needs a Slack app you create from the manifest in the Slack section, and Node 22 or newer under Paseo. The GitHub CLI (`gh`) is
optional: without it pull request titles and branches are missing and the default becomes a new worktree.
