// The plugin's connection against the real server's routes, so both sides are known to fit: a
// whole sign-in, GitHub's part played by the fake, and refreshes, also of several processes at once.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Connection, NotConnected } from "../plugin/src/connection.ts";
import { Home, type Saved } from "../plugin/src/home.ts";
import { reposOf } from "../plugin/src/repos.ts";
import { makeCheckout } from "./git-fixture.ts";
import { CHECKOUT, type PluginServer, startPluginServer } from "./reviewsmith.ts";

const PROCESS = resolve(import.meta.dirname, "plugin-process.ts");
/** A test against the real server: skipped when no Reviewsmith checkout is named. */
const withServer = it.skipIf(CHECKOUT === null);
const LIST = { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} };

let dir: string;
let clock: number;
let server: PluginServer;
let auth: PluginServer["auth"];
let alice: PluginServer["alice"];
let base: string;
let home: Home;
let lines: string[];
/** The requests the server got from programs: path and the grant asked for. */
let got: string[];

beforeEach(async () => {
  // The real time: the processes have no other clock.
  clock = Date.now();
  lines = [];
  got = [];
  for (const level of ["error", "warn", "log", "info"] as const)
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    });
  dir = mkdtempSync(join(tmpdir(), "rd-plugin-server-"));
  home = new Home(join(dir, "home"));
  server = await startPluginServer(dir, { now: () => clock, got: (what) => got.push(what) });
  ({ base, auth, alice } = server);
});
afterEach(async () => {
  await server.close();
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const connection = () => new Connection(home, fetch, () => clock);

/** A whole sign-in; what is kept after it. */
async function connect(): Promise<Saved> {
  // The plugin's own waits end when the test says so; the servers and the lock go on in real time.
  const waits: (() => void)[] = [];
  const real = globalThis.setTimeout;
  const held = vi.spyOn(globalThis, "setTimeout").mockImplementation(((f: () => void, ms?: number, ...args: []) => {
    if (ms !== 5000) return real(f, ms, ...args);
    waits.push(f);
    return real(() => undefined, 0);
  }) as typeof setTimeout);
  const nextPoll = async () => {
    await vi.waitFor(() => expect(waits).toHaveLength(1), { timeout: 10_000 });
    clock += 5000;
    waits.pop()?.();
  };
  try {
    const { link, code, done } = await connection().start(`${base}/acme/shop/12`);
    expect(link).toBe(`${base}/connect`);
    await nextPoll();
    // The next wait begins once the first poll was answered: nobody had typed the code yet.
    await vi.waitFor(() => expect(waits).toHaveLength(1), { timeout: 10_000 });
    await server.allows(code);
    await nextPoll();
    expect(await done).toBe("connected");
  } finally {
    held.mockRestore();
  }
  const saved = await home.read();
  if (saved === null) throw new Error("nothing was kept");
  return saved;
}

/** A session of the plugin in a process of its own sends one request. */
async function session(): Promise<unknown> {
  const child = spawn(process.execPath, [PROCESS, "post", "/mcp"], {
    env: { PATH: process.env.PATH, HOME: join(dir, "nobody"), REVIEWSMITH_CLAUDE_HOME: join(dir, "home") },
    stdio: ["ignore", "pipe", "inherit"],
  });
  let out = "";
  child.stdout.on("data", (chunk) => {
    out += chunk;
  });
  await once(child, "close");
  return JSON.parse(out);
}

withServer("connects with the code a person types, and its token opens /mcp", async () => {
  const saved = await connect();
  expect(saved).toMatchObject({ server: base, paused: false, sharing: null });
  expect(auth.connectedTools.connections.list(alice.person.id)).toMatchObject([
    { client: "Reviewsmith plugin for Claude Code" },
  ]);
  const res = await connection().post("/mcp", LIST);
  expect(res.status).toBe(200);
  expect(await res.text()).toContain('"tools"');
  for (const secret of [saved.access, saved.refresh]) expect(lines.join("\n")).not.toContain(secret);
});

withServer("asks for the lines of a folder with more remotes than the server takes", async () => {
  await connect();
  const fx = await makeCheckout();
  try {
    for (let i = 0; i < 51; i++) await fx.setRemoteUrl(`r${i}`, `git@github.com:acme/shop-${i}.git`);
    const repos = await reposOf(fx.work);
    expect(repos.length).toBeGreaterThan(1);
    const res = await connection().post("/mcp/selection", { repos, seen: "", paused: false });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ sharing: false });
  } finally {
    await fx.cleanup();
  }
});

withServer(
  "refreshes an old token once, a lost answer is asked again, and an ended connection is forgotten",
  async () => {
    const first = await connect();
    clock += 2 * 60 * 60_000;
    got = [];
    let losing = true;
    // The server answers the first refresh, but the answer never arrives.
    const losesOne: typeof fetch = async (input, init) => {
      const res = await fetch(input, init);
      if (!losing) return res;
      losing = false;
      throw new TypeError("fetch failed");
    };
    expect((await new Connection(home, losesOne, () => clock).post("/mcp", LIST)).status).toBe(200);
    expect(got).toEqual(["refresh_token", "refresh_token", "/mcp"]);
    const second = await home.read();
    expect(second?.refresh).not.toBe(first.refresh);
    clock += 2 * 60 * 60_000;
    expect((await connection().post("/mcp", LIST)).status).toBe(200);

    const [one] = auth.connectedTools.connections.list(alice.person.id);
    auth.connectedTools.ends.endById(one?.publicId ?? "");
    await expect(connection().post("/mcp", LIST)).rejects.toBeInstanceOf(NotConnected);
    expect(await home.read()).toBeNull();
  },
);

withServer("four processes that need a new token at once send one refresh, and all get an answer", async () => {
  await connect();
  await home.change((now) => now && { ...now, expiresAt: 0 });
  got = [];
  const answers = await Promise.all([session(), session(), session(), session()]);
  const { status } = await connection().post("/mcp", {});
  expect(status).not.toBe(401);
  expect(answers).toEqual([{ status }, { status }, { status }, { status }]);
  expect(got.filter((what) => what === "refresh_token")).toHaveLength(1);
  expect(auth.connectedTools.connections.list(alice.person.id)).toHaveLength(1);
});
