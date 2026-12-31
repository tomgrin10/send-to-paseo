# Send to Paseo privacy policy

Effective date: December 21, 2026

Send to Paseo is a developer tool that lets a user send an instruction from a GitHub or Graphite
pull-request page to a Paseo agent that the user controls.

## Data the extension handles

The extension handles only the information needed to provide that workflow:

- the repository owner, repository name, pull-request number, and related stack pull-request
  links read from the GitHub or Graphite pull-request page the user is viewing;
- the current pull-request page URL when the user chooses **Send**; the extension does not read
  the browser's history of other pages;
- instructions the user types into the Send to Paseo composer;
- Paseo bridge addresses and pairing tokens supplied by the user;
- extension preferences, agent-target choices, and limited recent-send state;
- optional machine/repository Graphite grants and PR toggle observations.

## How data is used and shared

Pull-request identifiers are sent when needed to resolve a destination. The current pull-request
URL and the user's instruction are sent when the user chooses **Send**. They go directly to the
Paseo bridge or bridges configured by the user. A configured bridge may in turn use the user's own
Paseo and GitHub connections to resolve a workspace and dispatch the instruction.

With optional Graphite browser access, commands are limited to reading and changing **Merge when
ready** in explicitly allowed repositories on specified machines. The Chrome session makes
first-party requests to Graphite; cookie values never leave Chrome. PR identifiers, head revisions,
actual toggle state and bounded action results return to the authorized Paseo machine. Direct
changes require their own browser grant; otherwise each change requires Chrome confirmation.
The setting follows the PR across later pushes. Access is revocable in extension settings.

The extension does not send this data to the extension developer. It contains no advertising,
analytics, tracking, or telemetry, and it does not sell personal information. Data is not used for
creditworthiness, lending, or purposes unrelated to the extension's single purpose.

## Optional Slack shortcut (plugin)

The Paseo plugin can also receive Slack messages from a Slack message shortcut. It is off until the user turns it on
in the plugin's settings and supplies tokens from a Slack app the user created. While it is on, the plugin connects
from the user's machine to `slack.com` (Socket Mode) with those tokens. A token pasted in the settings is sent to
`slack.com` once to check that it works, and the workspace's name is kept with it. When the user chooses **Send to Paseo** on a
Slack message, the plugin receives that message's text, file names, author, channel and thread identifiers, opens a
Slack dialog, asks Slack for the message's permalink, and passes them with the user's instruction to the user's own
Paseo agent. That dialog's choices and search results come from the user's machine and are sent to Slack to be shown:
names of workspaces, agents and projects, and, when it's why a result matched, a branch, pull request title, linked item
or the workspace's goal. Only the allowed Slack user gets them. Only the Slack user the user allowed in Paseo can send; a request to own the shortcut (that Slack user's id and
name, and the workspace's id and name) waits in the settings file until the user allows or denies it, or 15 minutes
pass. The tokens and the owner are stored in the
plugin's local settings file, readable only by the user's account; the message is not stored beyond the plugin's short
recent-send history (channel identifier and a title) and the agent's own conversation. Nothing is sent to the
developer.

If the user has the plugin Paseo for Slack and chooses Send to Paseo for its message menu, that plugin connects to Slack and
passes the same messages on, on the user's own machine; its own privacy terms cover the connection. A form that was sent is
then kept in a local file, readable only by the user's account, until its message is with an agent (normally seconds).

## Storage and retention

Settings, pairing tokens, preferences, and recent-send state are stored locally using Chrome
extension storage. The extension developer does not operate a server that stores them. Users can
remove locally stored data by clearing the extension's storage or uninstalling the extension.
Information received by a user-configured Paseo installation is governed by that installation and
the services the user has connected to it.

## Permissions

The extension runs only on supported GitHub and Graphite pull-request pages. It uses local storage
for settings and credentials, connects by default to the local Send to Paseo bridge at
`127.0.0.1:7788`, and requests an exact additional origin only when the user explicitly configures
another bridge. Optional origin access is not granted until the user approves Chrome's prompt.

## Security

Pairing tokens and browser grants remain in storage restricted to trusted extension contexts and are not inserted into page
content. Bridge requests are authenticated, and the extension refuses insecure non-loopback remote
bridge addresses.

## Changes and contact

Material changes to this policy will be published in this repository with an updated effective
date. Questions and privacy requests can be filed at
<https://github.com/tomgrin10/send-to-paseo/issues>.
