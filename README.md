# Reviewsmith plugin for Claude Code

Reviewsmith is a pull-request review UI on top of GitHub. With this plugin the lines you select on its Changes page show in your Claude Code session (`⧉ 3 lines selected`) and go with your next message. It also gives Claude Code Reviewsmith's review tools: it can read a pull request there and write comments that wait as pending; only you send the review, approve or merge.

It needs:

- Claude Code on Linux or macOS (tried on Linux only), and Node 24 or later on `PATH`.
- Access to this repository.
- A Reviewsmith server whose admin turned connected tools on (`REVIEWSMITH_MCP=on`), and that your computer reaches without another sign-in in front of it.

## Install

In Claude Code:

1. `/plugin marketplace add reviewsmith/claude-plugin`
2. `/plugin install reviewsmith@reviewsmith`

If `/reviewsmith:connect` is not there yet, type `/reload-plugins`.

The repository was `bartekbp/reviewdesk-claude-plugin` until 2026-12-26. GitHub passes the old address on, so a marketplace added from it still updates.

To try a checkout of this repository instead, start Claude Code with `claude --plugin-dir <checkout>/plugin`.

## Coming from Reviewdesk

Reviewsmith was called Reviewdesk, and the plugin `reviewdesk`. Nothing of the old plugin is read by the new one, and a Reviewsmith server takes the new plugin only. Once per computer:

1. `/plugin uninstall reviewdesk@reviewdesk`, then `/plugin marketplace remove reviewdesk`.
2. The two lines under Install, then `/reload-plugins`.
3. `/reviewsmith:connect <server address>`, and allow it with the code. On the account page, `Disconnect` the old `Reviewdesk plugin for Claude Code` row if it is still listed.
4. In your Claude Code settings, rename permission rules that name `mcp__plugin_reviewdesk_reviewdesk__*` to `mcp__plugin_reviewsmith_reviewsmith__*`.

The old folder `~/.config/reviewdesk/claude-code/` is no longer used: remove it. A variable `REVIEWDESK_CLAUDE_HOME` is now `REVIEWSMITH_CLAUDE_HOME`.

## Connect

Once per computer, in Claude Code:

1. `/reviewsmith:connect <server address>`. It shows a link and a code: open the link in any browser, type the code and press `Allow`.
2. In `/config`: `Auto-connect to IDE (external terminal)` on, and `Diff tool` on `terminal`. If `Diff tool` is not listed, set it after step 3, once `/reviewsmith:status` says that the session is attached. Without it, Claude Code would ask you to approve edits without showing them; the plugin then stops until you run `/reviewsmith:connect` again.
3. On Reviewsmith's account page, under `Connected tools`, turn on `Share the lines I select with Claude Code`.

Then start Claude Code in a checkout of the pull request's repository and select code. The lines go with one message; select again for another. `/reviewsmith:status` says what is on.

## Settings

The plugin keeps the server's address, one sign-in token and its ports in `$XDG_CONFIG_HOME/reviewsmith/claude-code/` (`~/.config/reviewsmith/claude-code/` without that variable), open to you alone. `REVIEWSMITH_CLAUDE_HOME`, an absolute folder, names another place. To end the connection, press `Disconnect` on Reviewsmith's account page.

## Limits

- It stands as an editor beside Claude Code, over a protocol that is not official. A release of Claude Code may end it: selections then stop until the plugin is updated, and the review tools keep working.
- While VS Code is connected to the session, Reviewsmith stays silent; pick it in `/ide`.
- When sharing was off for more than about 20 seconds, or the plugin had stopped, pick Reviewsmith in `/ide` to get the lines again.
- After a very long drag the highlight on the page can begin further on than the lines sent: the count in Claude Code is the right one.
- Only remotes on github.com count as the folder's repositories, not an ssh host alias.
- Windows is not covered. macOS and a real VS Code beside it are not tried.

## Development

The plugin is the folder `plugin/`, which Claude Code copies and runs with Node as it is: no build and no dependency. The tests need pnpm.

```
pnpm install
pnpm typecheck
pnpm lint
pnpm test
```

Some tests hold the plugin against a real Reviewsmith server. They need a checkout of Reviewsmith with its dependencies installed, and are skipped without one:

```
REVIEWSMITH_CHECKOUT=<absolute path of the checkout> pnpm test
```

Numbers such as R-305 in the code are Reviewsmith's requirement numbers, kept in its own repository.
