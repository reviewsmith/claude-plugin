# Reviewsmith plugin for Claude Code

[Reviewsmith](https://reviewsmith.dev) is a pull-request review UI on top of GitHub. This plugin brings it into Claude Code. The lines you select in a review on its Changes page show in your Claude Code session as an IDE's selection does (`⧉ 3 lines selected`) and go with your next message. It also gives Claude Code Reviewsmith's review tools: Claude can read a pull request there, write comments that wait as pending and propose to resolve conversations; only you send, resolve on GitHub, approve or merge.

## What you need

- An account on [app.reviewsmith.dev](https://app.reviewsmith.dev). It is a limited-time preview: sign in with GitHub there to request access.
- Claude Code on Linux or macOS (tried on Linux only), and Node 24 or later on `PATH`.

## Install

In Claude Code:

1. `/plugin marketplace add reviewsmith/claude-plugin`
2. `/plugin install reviewsmith@reviewsmith`

If `/reviewsmith:connect` is not there yet, type `/reload-plugins`.

To try a checkout of this repository instead, start Claude Code with `claude --plugin-dir <checkout>/plugin`.

## Connect

Once per computer, in Claude Code:

1. `/reviewsmith:connect https://app.reviewsmith.dev`. It shows a link and a code: open the link in any browser, type the code and press `Allow`.
2. In `/config`: `Auto-connect to IDE (external terminal)` on, and `Diff tool` on `terminal`. If `Diff tool` is not listed, set it after step 3, once `/reviewsmith:status` says that the session is attached. Without it, Claude Code would ask you to approve edits without showing them; the plugin then stops until you run `/reviewsmith:connect` again.
3. On Reviewsmith's `Account` page, under `Connected tools`, turn on `Share the lines I select with Claude Code`.

Then start Claude Code in a checkout of the pull request's repository and select code. The lines go with one message; select again for another. `/reviewsmith:status` says what is on.

## What it sends and stores

To the server you connected, and nowhere else, the plugin sends the `owner/name` of the folder's github.com remotes, to receive the lines you select for them, and what Claude passes to the review tools. The lines it receives are shown to Claude Code, which sends them on with your next message.

On your computer it keeps:

- In `$XDG_CONFIG_HOME/reviewsmith/claude-code/` (`~/.config/reviewsmith/claude-code/` without that variable): the server's address, the sign-in tokens, whether sharing is on or paused, and a local port and its token for each folder you used it in. The folder and its files are open to you alone. `REVIEWSMITH_CLAUDE_HOME`, an absolute folder, names another place.
- In Claude Code's folder (`~/.claude/ide/<port>.lock`, or under `CLAUDE_CONFIG_DIR`): the file Claude Code finds the plugin by, there only while you are connected and share.

## Disconnect and uninstall

To end the connection, press `Disconnect` on Reviewsmith's `Account` page, under `Connected tools`. To stop only the selected lines, turn off the switch there.

To remove the plugin:

1. `Disconnect` as above.
2. In Claude Code: `/plugin uninstall reviewsmith@reviewsmith`, then `/plugin marketplace remove reviewsmith`.
3. Delete the folder `~/.config/reviewsmith/claude-code/` (or the one you named): uninstalling does not remove it.

## Update

In a shell:

```
claude plugin marketplace update reviewsmith
claude plugin update reviewsmith@reviewsmith
```

Then start a new session, or type `/reload-plugins`.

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

Some tests hold the plugin against a real Reviewsmith server. The server's repository is private, so without a checkout of it 7 of the tests (of 338) are skipped and the rest run. With one, its dependencies installed:

```
REVIEWSMITH_CHECKOUT=<absolute path of the checkout> pnpm test
```

Numbers such as R-305 in the code are Reviewsmith's requirement numbers, kept in the server's repository.

## Coming from Reviewdesk

Reviewsmith was called Reviewdesk, and nothing of the old `reviewdesk` plugin is read by this one. Run `/plugin uninstall reviewdesk@reviewdesk` and `/plugin marketplace remove reviewdesk`, then Install and Connect above. Disconnect the old row on the `Account` page, rename permission rules from `mcp__plugin_reviewdesk_reviewdesk__*` to `mcp__plugin_reviewsmith_reviewsmith__*`, delete `~/.config/reviewdesk/claude-code/`, and use `REVIEWSMITH_CLAUDE_HOME` for `REVIEWDESK_CLAUDE_HOME`.

## License

[MIT](LICENSE)
