---
description: Connect this computer to a Reviewsmith server
argument-hint: <server address>
disable-model-invocation: true
---

Call the tool `mcp__plugin_reviewsmith_reviewsmith__connect` with `address` set to `$ARGUMENTS`, or without `address` when that is empty.

Show the person the tool's answer word for word, in full, with nothing added, left out or reworded: it holds a link and a code that they need exactly.

If there is no such tool, the plugin's program did not start. Say so, and that it needs Node 24 or later on PATH, and that `/mcp` shows its state.
