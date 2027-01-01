# The Reviewsmith plugin for Claude Code

The plugin passes Reviewsmith's review tools on to Claude Code and stands as its editor, so the lines a person selects on Reviewsmith's Changes page go with their next message. `README.md` says how to install and use it. The server's side, the requirements (`R-…` numbers) and the design are in Reviewsmith's repository. Keep this file current with the code, in the same commit. The product was called Reviewdesk until 2026-12-26: this repository is `reviewsmith/claude-plugin` (moved from `bartekbp/reviewdesk-claude-plugin` that day; the server's is `reviewsmith/reviewsmith`), and `README.md` has what a person coming from the old plugin does once; nothing else reads or accepts an old name.

## Layout

- `.claude-plugin/marketplace.json`: the marketplace `reviewsmith`, whose one plugin is `./plugin`.
- `plugin/`: what gets installed, and nothing else. It runs from a copy of the folder with Node 24 alone: no dependency, no build, nothing imported from outside the folder, erasable TypeScript only, `.ts` in imports.
- `test/`: the tests and their helpers, outside `plugin/` so that nobody installs them.
- The version is in `plugin/.claude-plugin/plugin.json` and `package.json`, the same in both. An installed copy updates only when it changes, so a change under `plugin/` raises its patch number.

## Rules

- **No test or proof runs the real `claude`, or touches `~/.claude`, `~/.config/reviewsmith` or port 4870.** Tests always set `REVIEWSMITH_CLAUDE_HOME` and `CLAUDE_CONFIG_DIR` (and `HOME`, for a process of their own) to temporary folders. `test/fake-claude-editor.ts` stands for Claude Code's side.
- Only an editor: no hook as a second way for the lines. Nothing for a sign-in in front of the server.
- No log line or error message holds a token, a code, selected text, a path or a login.
- A review looks first for: a second token, or a file open to others, in the plugin's folder; an editor open while sharing is off or after `openDiff`, on another address than 127.0.0.1, or to a wrong token; lines shown to a session of another repository; a model that can run `connect` without the person.
- Nothing private in this repository, which is meant to be public: no names of companies, hosts or people (but the public addresses of Reviewsmith and the copyright line of `LICENSE`), no home paths.
- Use they/them for people.

## How it works

`plugin/main.mjs` is a stdio MCP server, one per Claude Code session.

**Tools** (`tools.ts`, `stdio.ts`): `connect` and `status` are the plugin's own; the rest is passed to the server's `/mcp`. A session that began while the server was down lists the rest once a wait is answered (`answered`). `connect` carries `_meta["anthropic/requiresUserInteraction"]: true` and its command `disable-model-invocation: true`, so the person is asked each time and sees the address: text in a review must not connect them to another server. `INSTRUCTIONS` in `stdio.ts` is a copy of the server's words (those for a person whose tools may resolve, R-1027) with the plugin's own on `propose_resolve` and selected lines; `main.test.ts` holds the copy against the server with a checkout, as it does the list of tools, which is no copy.

**The kept folder** (`home.ts`, `ports.ts`): `$XDG_CONFIG_HOME/reviewsmith/claude-code/` (`~/.config` without that variable), or the absolute `REVIEWSMITH_CLAUDE_HOME`; 0700, files 0600, anything looser or a symbolic link refused. It holds the address, one refresh token, whether it is paused, and each folder's port and editor token. All sessions of a computer share the connection (`connection.ts`): a refresh happens inside `Home.change`, under the lock, after reading the file again, since a refresh token used twice ends the connection.

**The editor** (`editor.ts`, `websocket.ts`): 127.0.0.1, a token compared in constant time, a request with an `Origin` refused, and `ide/<port>.lock` under Claude Code's folder, the only file touched there. The lock file exists only while the person is connected, shares, the folder has a GitHub remote and nothing is paused. Sessions of one folder share a port and token; the one that binds the port owns it and keeps it while sharing is off. A holder of the port that proves nothing gets the token changed. `openDiff` closes the connection, pauses the computer's connection in the kept file and stays so until `/reviewsmith:connect`.

**The loop** (`loop.ts`) holds `POST /mcp/selection` for the repositories of the folder's remotes (`repos.ts`: github.com, `www.` and `ssh.github.com`; not an ssh host alias). Old lines are cleared once the last good answer is over 35 s old. Git is asked again at each 5 s look while it fails, and once a minute while the folder has no such remote. `Loop.problem` is why the last wait failed, for `status`; the wait after a failed one tells no version (`seen: ""`), so the server answers it at once and `problem` ends with that answer, not 25 s later; `sharing` is null in the kept file until the server has said, and nothing opens then.

## What is known of the editor protocol

It is unofficial. Seen with Claude Code 2.1.358 on Linux, not with a real VS Code, macOS or Windows:

| Fact | Follows |
|---|---|
| The selection shows about 10 ms after it is sent | The server's way there decides the speed |
| Without auto-connect, `--ide` or a pick in `/ide`, nothing connects | The set-up names the setting |
| One editor at a time; an open VS Code wins; no change to another editor when the connected one quits | Silent beside VS Code |
| While an editor is connected, an edit's approval says `Opened changes in Reviewsmith` and shows no diff, also when the program refuses. `Diff tool: terminal` shows it again, and is offered in `/config` with only Reviewsmith connected | The pause at `openDiff` |
| Text is cut at 20,000 characters | The server cuts there too |
| A path need not exist on disk; one with a branch in it is shown as usual | The path names the pull request |
| An empty path clears the prompt box; a path without lines sends "The user opened the file" | Clearing sends an empty path |
| Two sessions in one folder connected to one program; when it quit, the other lost its editor | One owner of the port |
| Another program on the same port with the same token got the session back in 3 s | One owner of the port |
| The lock file of a killed program is removed at the next session's start | No clean-up of our own |

## Tests

`pnpm typecheck`, `pnpm lint` (`pnpm format` fixes formatting) and `pnpm test`; `pnpm test <path>` runs one file.

- `REVIEWSMITH_CHECKOUT`, the absolute path of a Reviewsmith checkout with its dependencies installed, runs the tests against its real server too: `connection-server.test.ts`, the first test of `whole-way.test.ts` (from the page's request to Claude Code's side) and `with a server` in `main.test.ts`. Without it they are skipped and the run says so; a wrong path fails the run. A checkout whose `node_modules` are older than its code can answer 500 at `/mcp`: run `pnpm install` there first. `test/reviewsmith.ts` loads the checkout's `test/plugin-server.ts` and has the types of what is used of it.
- Run them with a checkout before a change that touches what is sent to or read from the server. A change of the server's side is tested the same way, with that branch's checkout.
- Wait for the event, never for a time. The 30 s limits catch a test that hangs.

## Known limits

- A session killed between the server's change of the refresh token and its storing must connect again. A lock holder that slept and needs over 1 s to wake can be taken over.
- A session gives up on the editor about 20 s after sharing went off or the plugin paused; after that the person picks Reviewsmith in `/ide`.
- Another user of the same machine who takes the port at the moment the owner goes can be given the editor's token, as Claude Code connects again at once. The programs notice a holder that does not prove to be of the folder and change the token, but not one that comes and goes between two looks (a second apart), or that has learnt the token and proves it: that one could read later selections.
- Selected code is other people's text, and the protocol has no field to mark it as data. Only the path says where it is from.
- Ten sessions in one folder take about 6% of one core. Windows is not covered.
