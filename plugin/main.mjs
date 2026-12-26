// The plugin's program, which Claude Code starts in each session: an MCP server on stdio (R-304). Plain
// JavaScript without a static import, so that an older Node reads it and is told what is wrong before it meets
// the TypeScript it cannot run.

const version = process.versions.node;
if (Number(version.split(".")[0]) < 24) {
  process.stderr.write(`The Reviewsmith plugin needs Node 24 or later on PATH; this is ${version}.\n`);
  process.exitCode = 1;
} else {
  start().catch((e) => {
    // A `HomeError` here names a setting and no path; anything else is named alone, as its words may not be.
    const why = e && e.name === "HomeError" ? e.message : (e && (e.code || e.name)) || "unknown";
    process.stderr.write(`The Reviewsmith plugin did not start: ${why}\n`);
    process.exitCode = 1;
  });
}

async function start() {
  const { Console } = await import("node:console");
  // stdout is the protocol's: whatever any module prints goes to stderr.
  globalThis.console = new Console(process.stderr);
  const [{ homedir }, { join }] = await Promise.all([import("node:os"), import("node:path")]);
  const [{ Connection }, { Editor }, { Home, homeDir }, { runLoop }, { reposOf }, { serveStdio }, { programTools }] =
    await Promise.all([
      import("./src/connection.ts"),
      import("./src/editor.ts"),
      import("./src/home.ts"),
      import("./src/loop.ts"),
      import("./src/repos.ts"),
      import("./src/stdio.ts"),
      import("./src/tools.ts"),
    ]);
  const dir = homeDir(process.env);
  const home = new Home(dir);
  const connection = new Connection(home);
  const folder = process.env.CLAUDE_PROJECT_DIR || process.cwd();
  let stdio;
  let loop;
  const editor = new Editor({
    folder,
    claudeDir: process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"),
    home: dir,
    onDiff: () => loop.onDiff(),
    onOwner: () => loop.onOwner(),
  });
  const tools = programTools(
    connection,
    home,
    editor,
    () => stdio.changed(),
    () => loop,
  );
  stdio = serveStdio(tools, process.stdin, process.stdout);
  // A signal ends it as the end of stdin does; Claude Code sends both, and a second does not cut it short.
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => stdio.close());
  const ending = new AbortController();
  loop = runLoop({
    connection,
    home,
    editor,
    repos: () => reposOf(folder),
    signal: ending.signal,
    follow: tools.follow,
    answered: tools.answered,
  });
  await stdio.closed;
  ending.abort();
  // The lock file goes with the program. A token that was asked for is kept first: the used one would end the
  // connection of every session (R-297).
  await Promise.all([loop.done, connection.close()]);
  process.exit(0);
}
