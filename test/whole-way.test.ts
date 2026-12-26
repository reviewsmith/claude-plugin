// The whole way of selected lines: the real server's routes on a fake GitHub, the plugin as
// Claude Code starts it, and a stand-in for Claude Code's side of both its connections.
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Home } from "../plugin/src/home.ts";
import { FakeClaude, type Lock, locks } from "./fake-claude-editor.ts";
import { type Checkout, makeCheckout } from "./git-fixture.ts";
import { CHECKOUT, type PluginServer, type SelectionBody, selectionLabel, startPluginServer } from "./reviewsmith.ts";

const MAIN = resolve(import.meta.dirname, "../plugin/main.mjs");
const LINES: SelectionBody = {
  page: "page-1",
  seq: 1,
  headSha: "a".repeat(40),
  mergeBase: "b".repeat(40),
  headRef: "feat/cart-total",
  baseRef: "main",
  side: "RIGHT",
  path: "src/cart.ts",
  from: 41,
  to: 43,
  text: "const secretTotal = 0;\nadd();\nreturn 1;",
};

let dir: string;
let claudeDir: string;
let server: PluginServer | undefined;
let checkout: Checkout;
let child: ChildProcessWithoutNullStreams | undefined;
let claude: FakeClaude | undefined;
let lines: string[];

beforeEach(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "rd-whole-way-")));
  claudeDir = join(dir, "claude");
  lines = [];
  server = undefined;
  child = undefined;
  claude = undefined;
  for (const level of ["error", "warn", "log", "info"] as const)
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    });
  checkout = await makeCheckout();
  await checkout.setRemoteUrl("github", "git@github.com:Acme/Shop.git");
});
afterEach(async () => {
  claude?.close();
  if (child !== undefined && child.exitCode === null && child.signalCode === null) {
    child.kill("SIGKILL");
    await once(child, "exit");
  }
  await server?.close();
  await checkout.cleanup();
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

/** The plugin's program in the checkout. */
function start(): ChildProcessWithoutNullStreams {
  child = spawn(process.execPath, [MAIN], {
    env: {
      PATH: process.env.PATH,
      HOME: join(dir, "nobody"),
      REVIEWSMITH_CLAUDE_HOME: join(dir, "home"),
      CLAUDE_CONFIG_DIR: claudeDir,
      CLAUDE_PROJECT_DIR: checkout.work,
    },
    cwd: dir,
  });
  return child;
}

it.skipIf(CHECKOUT === null)(
  "lines selected in Reviewsmith reach Claude Code, are cleared, and end with Disconnect",
  {
    timeout: 90_000,
  },
  async () => {
    const reviewsmith = await startPluginServer(dir);
    server = reviewsmith;
    const program = start();
    let out = "";
    let err = "";
    program.stdout.on("data", (chunk) => {
      out += chunk;
    });
    program.stderr.on("data", (chunk) => {
      err += chunk;
    });
    const until = (f: () => void) => vi.waitFor(f, { timeout: 20_000, interval: 20 });
    let id = 0;
    const tool = async (name: string, args: object = {}): Promise<string> => {
      const mine = ++id;
      const params = { name, arguments: args };
      program.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: mine, method: "tools/call", params })}\n`);
      const answer = () =>
        out
          .split("\n")
          .slice(0, -1)
          .map((line) => JSON.parse(line))
          .find((message) => message.id === mine);
      await until(() => expect(answer()).toBeDefined());
      return answer().result.content[0].text;
    };
    const page = async (method: string, path: string, body: object) => {
      const headers = { ...reviewsmith.alice.headers, "Content-Type": "application/json" };
      const res = await fetch(`${reviewsmith.base}${path}`, { method, headers, body: JSON.stringify(body) });
      expect(res.status).toBe(200);
    };
    const SELECTION = "/api/prs/acme/shop/12/selection";

    // Connect with the code. Nothing is shared yet, so there is no editor.
    const said = await tool("connect", { address: reviewsmith.base });
    const code = /type the code (\S+)\./.exec(said)?.[1] ?? "";
    await reviewsmith.allows(code);
    await vi.waitFor(async () => expect(await tool("status")).toContain(`Connected to ${reviewsmith.base}.`), {
      timeout: 20_000,
      interval: 200,
    });
    await vi.waitFor(async () => expect(await tool("status")).toContain("Sharing selected lines: off"), {
      timeout: 20_000,
      interval: 200,
    });
    expect(locks(claudeDir)).toEqual([]);

    // Share.
    await page("PUT", "/api/selection-sharing", { on: true });
    await until(() => expect(locks(claudeDir)).toHaveLength(1));
    const lock = locks(claudeDir)[0] as Lock;
    expect(lock).toMatchObject({ pid: program.pid, workspaceFolders: expect.arrayContaining([checkout.work]) });
    const session = await FakeClaude.connect(lock);
    claude = session;
    await until(() => expect(session.selections).toHaveLength(1));
    expect(session.selections[0]?.filePath).toBe("");
    const status = await tool("status");
    expect(status).toContain("Sharing selected lines: on.");
    expect(status).toContain("Claude Code session attached: yes.");

    // Select, and deselect.
    await page("PUT", SELECTION, LINES);
    await until(() => expect(session.selections).toHaveLength(2));
    expect(session.selections[1]).toMatchObject({
      filePath: await selectionLabel({ owner: "acme", repo: "shop", number: 12 }, LINES),
      text: LINES.text,
      selection: { start: { line: 40 }, end: { line: 42 }, isEmpty: false },
    });
    await page("DELETE", SELECTION, { page: LINES.page, seq: 2 });
    await until(() => expect(session.selections).toHaveLength(3));
    expect(session.selections[2]).toMatchObject({ filePath: "", text: "", selection: { isEmpty: true } });

    // Disconnect, with lines on show: they go at once, not when the wait at the server ends by itself (25 s).
    await page("PUT", SELECTION, { ...LINES, seq: 3 });
    await until(() => expect(session.selections).toHaveLength(4));
    const kept = JSON.parse(readFileSync(join(dir, "home", "connection.json"), "utf8"));
    const [connection] = reviewsmith.auth.connectedTools.connections.list(reviewsmith.alice.person.id);
    const from = performance.now();
    await page("DELETE", `/api/tools/${connection?.publicId}`, {});
    await session.closed;
    await until(() => expect(readdirSync(join(claudeDir, "ide"))).toEqual([]));
    expect(performance.now() - from).toBeLessThan(15_000);
    expect(await tool("status")).toContain("Not connected to Reviewsmith");

    program.stdin.end();
    expect((await once(program, "close"))[0]).toBe(0);
    expect(err).toBe("");
    for (const secret of [code, kept.access, kept.refresh, lock.authToken, "secretTotal"])
      expect(`${err}${lines.join("\n")}`).not.toContain(secret);
  },
);

it.each(["SIGTERM", "SIGINT", "SIGHUP"] as const)("%s takes the lock file away", async (signal) => {
  const home = new Home(join(dir, "home"));
  // Nobody answers at this address: the editor opens from what was last known.
  await home.change(() => ({
    id: "connection-1",
    server: "http://127.0.0.1:9",
    refresh: "r",
    access: "a",
    expiresAt: Date.now() + 3_600_000,
    paused: false,
    sharing: true,
  }));
  const program = start();
  await vi.waitFor(() => expect(locks(claudeDir)).toHaveLength(1), { timeout: 20_000 });
  const exit = once(program, "exit");
  program.kill(signal);
  expect(await exit).toEqual([0, null]);
  expect(readdirSync(join(claudeDir, "ide"))).toEqual([]);
});
