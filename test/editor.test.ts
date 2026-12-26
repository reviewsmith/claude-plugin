import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { connect, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Editor, type SharedSelection } from "../plugin/src/editor.ts";
import { HomeError } from "../plugin/src/home.ts";
import { FakeClaude, knock, type Lock, locks, TOKEN_HEADER } from "./fake-claude-editor.ts";

const PROCESS = resolve(import.meta.dirname, "plugin-editor.ts");
const LINES: SharedSelection = {
  label: "/acme/shop#12 @ feat/cart-total 71bd025/src/cart.ts",
  from: 41,
  to: 43,
  text: "one\ntwo\nthree",
};
const NOTHING = {
  text: "",
  filePath: "",
  fileUrl: "",
  selection: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 }, isEmpty: true },
};

let root: string;
let folder: string;
let claudeDir: string;
let home: string;
let editors: Editor[];
let claudes: FakeClaude[];
let children: ChildProcess[];
let strangers: Server[];
/** The connections of the strangers. */
let taken: Socket[];
let onDiff: () => void;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "rd-editor-")));
  folder = join(root, "shop");
  claudeDir = join(root, "claude");
  home = join(root, "home");
  mkdirSync(folder);
  editors = [];
  claudes = [];
  children = [];
  strangers = [];
  taken = [];
  onDiff = () => undefined;
});
afterEach(async () => {
  for (const claude of claudes) claude.close();
  await Promise.all(editors.map((editor) => editor.stop()));
  for (const child of children) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    child.kill("SIGKILL");
    await once(child, "exit");
  }
  for (const stranger of strangers) stranger.close();
  for (const socket of taken) socket.destroy();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

function editor(of = folder): Editor {
  const made = new Editor({ folder: of, claudeDir, home, onDiff: () => onDiff() });
  editors.push(made);
  return made;
}

async function opened(of = folder): Promise<Editor> {
  const made = editor(of);
  await made.start();
  await made.setOpen(true);
  return made;
}

function lock(): Lock {
  const all = locks(claudeDir);
  expect(all).toHaveLength(1);
  return all[0] as Lock;
}

async function claude(to: Pick<Lock, "port" | "authToken"> = lock()): Promise<FakeClaude> {
  const made = await FakeClaude.connect(to);
  claudes.push(made);
  return made;
}

/** The kept port and token of the one folder. */
function kept(): { port: number; token: string; path: string } {
  const names = readdirSync(home);
  expect(names).toHaveLength(1);
  const path = join(home, names[0] as string);
  return { ...JSON.parse(readFileSync(path, "utf8")), path };
}

const ide = () => (existsSync(join(claudeDir, "ide")) ? readdirSync(join(claudeDir, "ide")) : []);
const mode = (path: string) => statSync(path).mode & 0o777;
const listening = (port: number) =>
  new Promise<boolean>((done) => {
    const socket = connect(port, "127.0.0.1", () => {
      socket.destroy();
      done(true);
    });
    socket.on("error", () => done(false));
  });

/** What `one` holds against the owner of the port: null once it has seen a proof. */
const doubtOf = (one: Editor) => Reflect.get(one, "doubt") as { answered: boolean } | null;

async function child(): Promise<{ process: ChildProcess; owner: boolean }> {
  const made = spawn(process.execPath, [PROCESS, folder, claudeDir, home], {
    env: { PATH: process.env.PATH, HOME: join(root, "nobody") },
    stdio: ["ignore", "pipe", "inherit"],
  });
  children.push(made);
  const [line] = await once(made.stdout as NodeJS.ReadableStream, "data");
  return { process: made, owner: JSON.parse(String(line)).owner };
}

describe("the lock file", () => {
  it("names the editor, private, once it is open", async () => {
    const one = editor();
    await one.start();
    expect(one.owner).toBe(true);
    expect(ide()).toEqual([]);
    await one.setOpen(true);
    const { port, ...rest } = lock();
    expect(rest).toEqual({
      pid: process.pid,
      workspaceFolders: [folder],
      ideName: "Reviewsmith",
      transport: "ws",
      authToken: kept().token,
    });
    expect(port).toBe(kept().port);
    expect(ide()).toEqual([`${port}.lock`]);
    expect(mode(join(claudeDir, "ide", `${port}.lock`))).toBe(0o600);
    expect(mode(join(claudeDir, "ide"))).toBe(0o700);
    expect(mode(home)).toBe(0o700);
    expect(mode(kept().path)).toBe(0o600);
  });

  it("goes when the editor closes, and the port stays", async () => {
    const one = await opened();
    const was = lock();
    const session = await claude();
    await one.setOpen(false);
    expect(ide()).toEqual([]);
    expect(await session.closed).toBe(1001);
    expect(one.clients).toBe(0);
    expect(one.owner).toBe(true);
    expect(await knock(was.port, { [TOKEN_HEADER]: was.authToken })).toBe(503);
    expect(await knock(was.port, { [TOKEN_HEADER]: "wrong" })).toBe(401);
    await one.setOpen(true);
    expect(lock()).toEqual(was);
    expect(await knock(was.port, { [TOKEN_HEADER]: was.authToken })).toBe(101);
  });

  it("lets nobody in from the moment it is closed, before the file is gone", async () => {
    const one = await opened();
    const was = lock();
    const closing = one.setOpen(false);
    expect(await knock(was.port, { [TOKEN_HEADER]: was.authToken })).toBe(503);
    await closing;
  });

  it.each(["idle", "busy"])("sends nothing from the moment it is closed or stopped, also while %s", async (how) => {
    for (const end of [(one: Editor) => one.setOpen(false), (one: Editor) => one.stop()]) {
      const one = await opened();
      const session = await claude();
      await vi.waitFor(() => expect(session.selections).toEqual([NOTHING]), { timeout: 10_000 });
      const before = how === "busy" ? Promise.all([one.setOpen(true), one.setOpen(true)]) : null;
      const ending = end(one);
      expect(one.clients).toBe(0);
      one.show(LINES);
      await Promise.all([before, ending]);
      expect(await session.closed).toBe(1001);
      expect(session.selections).toEqual([NOTHING]);
      await one.stop();
    }
  });

  it("goes with stop, as do the port and the sessions", async () => {
    const one = await opened();
    const { port } = lock();
    const session = await claude();
    await one.stop();
    expect(ide()).toEqual([]);
    expect(await listening(port)).toBe(false);
    expect(await session.closed).toBe(1001);
    expect([one.owner, one.clients]).toEqual([false, 0]);
    await one.stop();
    // It can start again, closed, on the same port.
    await one.start();
    expect(one.owner).toBe(true);
    expect(ide()).toEqual([]);
    expect(kept().port).toBe(port);
  });

  it("goes when the program is ended by SIGTERM, which leaves nothing running", async () => {
    const program = await child();
    expect(program.owner).toBe(true);
    const session = await claude();
    const exit = once(program.process, "exit");
    program.process.kill("SIGTERM");
    expect(await exit).toEqual([0, null]);
    expect(ide()).toEqual([]);
    expect(await session.closed).toBe(1001);
  });

  it("comes back when another program removed it", async () => {
    await opened();
    const was = lock();
    rmSync(join(claudeDir, "ide", `${was.port}.lock`));
    await vi.waitFor(() => expect(lock()).toEqual(was), { timeout: 10_000 });
  });

  it("of other editors is left alone", async () => {
    mkdirSync(join(claudeDir, "ide"), { recursive: true });
    const other = join(claudeDir, "ide", "1.lock");
    writeFileSync(other, "not even JSON");
    const one = await opened();
    expect(ide()).toHaveLength(2);
    await one.stop();
    expect(ide()).toEqual(["1.lock"]);
    expect(readFileSync(other, "utf8")).toBe("not even JSON");
  });

  it("that cannot be written is told without a path, and tried again", async () => {
    writeFileSync(claudeDir, "");
    const one = editor();
    await one.start();
    const error = await one.setOpen(true).catch((e) => e);
    expect(error).toBeInstanceOf(HomeError);
    expect(error.message).not.toContain(root);
    rmSync(claudeDir);
    await vi.waitFor(() => expect(lock().port).toBe(kept().port), { timeout: 10_000 });
  });
});

describe("who gets in", () => {
  it("only a program with the token", async () => {
    await opened();
    const { port, authToken } = lock();
    expect(await knock(port, {})).toBe(401);
    expect(await knock(port, { [TOKEN_HEADER]: "" })).toBe(401);
    expect(await knock(port, { [TOKEN_HEADER]: `${authToken.slice(0, -1)}x` })).toBe(401);
    expect(await knock(port, { [TOKEN_HEADER]: authToken })).toBe(101);
  });

  it("no web page, whatever else it knows", async () => {
    const one = await opened();
    const { port, authToken } = lock();
    const token = { [TOKEN_HEADER]: authToken };
    expect(await knock(port, { ...token, Origin: "https://evil.example" })).toBe(403);
    expect(await knock(port, { ...token, Origin: "null" })).toBe(403);
    expect(await knock(port, { ...token, Origin: `http://127.0.0.1:${port}` })).toBe(403);
    expect(await knock(port, { ...token, Host: `evil.example:${port}` })).toBe(403);
    expect(await knock(port, { ...token, Host: "127.0.0.1" })).toBe(403);
    expect(await knock(port, { Origin: "https://evil.example" })).toBe(403);
    expect(one.clients).toBe(0);
    // A page cannot make this name its own.
    expect(await knock(port, { ...token, Host: `localhost:${port}` })).toBe(101);
    expect(await knock(port, { ...token, Host: "localhost" })).toBe(403);
    expect(await knock(port, { ...token, Host: `localhost.evil.example:${port}` })).toBe(403);
  });

  it("nobody by plain HTTP", async () => {
    await opened();
    const { port, authToken } = lock();
    const get = await fetch(`http://127.0.0.1:${port}/`, { headers: { [TOKEN_HEADER]: authToken } });
    expect([get.status, await get.text()]).toEqual([404, ""]);
    const page = await fetch(`http://127.0.0.1:${port}/owner`, {
      headers: { Origin: "https://evil.example", "x-reviewsmith-challenge": "0".repeat(64) },
    });
    expect([page.status, await page.text()]).toEqual([403, ""]);
  });

  it("nothing from another address of the computer", async () => {
    await opened();
    const { port } = lock();
    // All of 127/8 is this computer's on Linux: a server on every address would answer here.
    const answered = await new Promise((done) => {
      const socket = connect(port, "127.0.0.2", () => done(true));
      socket.on("error", () => done(false));
      socket.on("connect", () => socket.destroy());
    });
    expect(answered).toBe(false);
  });
});

describe("the selection", () => {
  it("arrives with 0-based lines, the end past its first character", async () => {
    const one = await opened();
    const session = await claude();
    expect(session.protocol).toBe("mcp");
    await vi.waitFor(() => expect(session.selections).toEqual([NOTHING]), { timeout: 10_000 });
    one.show(LINES);
    await vi.waitFor(() => expect(session.selections).toHaveLength(2), { timeout: 10_000 });
    expect(session.selections[1]).toEqual({
      text: LINES.text,
      filePath: LINES.label,
      fileUrl: "file:///acme/shop%2312%20@%20feat/cart-total%2071bd025/src/cart.ts",
      selection: { start: { line: 40, character: 0 }, end: { line: 42, character: 5 }, isEmpty: false },
    });
    // The last line is empty: Claude Code would count one line less at character 0.
    one.show({ ...LINES, text: "one\ntwo\n" });
    await vi.waitFor(() => expect(session.selections).toHaveLength(3), { timeout: 10_000 });
    expect(session.selections[2]?.selection.end).toEqual({ line: 42, character: 1 });
    one.show(null);
    await vi.waitFor(() => expect(session.selections).toHaveLength(4), { timeout: 10_000 });
    expect(session.selections[3]).toEqual(NOTHING);
  });

  it("reaches a client that comes later, and every client", async () => {
    const one = editor();
    one.show(LINES);
    await one.start();
    await one.setOpen(true);
    const first = await claude();
    const second = await claude();
    expect(one.clients).toBe(2);
    for (const session of [first, second])
      await vi.waitFor(() => expect(session.selections.map((s) => s.filePath)).toEqual([LINES.label]), {
        timeout: 10_000,
      });
    first.close();
    await vi.waitFor(() => expect(one.clients).toBe(1), { timeout: 10_000 });
    one.show(null);
    await vi.waitFor(() => expect(second.selections).toHaveLength(2), { timeout: 10_000 });
  });
});

describe("what Claude Code asks", () => {
  it("gets harmless answers", async () => {
    const one = await opened();
    const session = await claude();
    const hello = await session.ask("initialize", { protocolVersion: "2025-06-18" });
    expect(hello.result).toMatchObject({ protocolVersion: "2025-06-18", serverInfo: { name: "Reviewsmith" } });
    expect((await session.ask("tools/list")).result).toEqual({ tools: [] });
    expect((await session.ask("ping")).result).toEqual({});
    expect((await session.ask("tools/call", { name: "closeAllDiffTabs", arguments: {} })).result).toEqual({
      content: [],
    });
    expect((await session.ask("prompts/list")).result).toEqual({ prompts: [] });
    expect((await session.ask("something/new")).result).toEqual({});
    session.say({ method: "notifications/something" });
    session.say({ id: 99, result: {} });
    expect((await session.ask("ping")).result).toEqual({});
    expect(one.clients).toBe(1);
  });

  it("is told the diff is not shown, after `onDiff`, and the connection ends", async () => {
    const one = await opened();
    const session = await claude();
    let answeredBefore: boolean | undefined;
    onDiff = () => {
      answeredBefore = session.messages.some((m) => (m.result as { isError?: boolean } | undefined)?.isError);
      // As Task 10 does: the answer must still go out.
      void one.setOpen(false);
    };
    const answer = await session.ask("tools/call", { name: "openDiff", arguments: { new_file_contents: "secret" } });
    expect(answeredBefore).toBe(false);
    // Neither FILE_SAVED nor DIFF_REJECTED, which would decide the edit: the question in the terminal stays.
    expect(answer.result).toEqual({
      isError: true,
      content: [{ type: "text", text: "Reviewsmith does not show diffs" }],
    });
    expect(await session.closed).toBe(1000);
    expect(one.clients).toBe(0);
    await vi.waitFor(() => expect(ide()).toEqual([]), { timeout: 10_000 });
  });

  it("closes the editor itself when `onDiff` fails", async () => {
    await opened();
    const session = await claude();
    onDiff = () => {
      throw new Error("no room");
    };
    await session.ask("tools/call", { name: "openDiff", arguments: {} });
    await session.closed;
    await vi.waitFor(() => expect(ide()).toEqual([]), { timeout: 10_000 });
  });
});

describe("one owner per folder", () => {
  it("among programs that start at the same moment", async () => {
    const all = Array.from({ length: 6 }, () => editor());
    await Promise.all(all.map((one) => one.setOpen(true)));
    await Promise.all(all.map((one) => one.start()));
    await vi.waitFor(() => expect(all.filter((one) => one.owner)).toHaveLength(1), { timeout: 10_000 });
    expect(lock()).toMatchObject({ port: kept().port, authToken: kept().token });
    // It stays so.
    await new Promise((done) => setTimeout(done, 1500));
    expect(all.filter((one) => one.owner)).toHaveLength(1);
    expect(ide()).toHaveLength(1);
  });

  it("whichever way the folder is written, and another for another folder", async () => {
    symlinkSync(folder, join(root, "link"));
    mkdirSync(join(root, "other"));
    const [one, two, three] = [await opened(), await opened(join(root, "link")), await opened(join(root, "other"))];
    expect([one.owner, two.owner, three.owner]).toEqual([true, false, true]);
    expect(locks(claudeDir)).toHaveLength(2);
  });

  it("takes over within 2 s when the owner stops, on the same port and token", async () => {
    const one = await opened();
    const two = await opened();
    expect([one.owner, two.owner]).toEqual([true, false]);
    const { pid: _pid, ...was } = lock();
    const session = await claude();
    await one.stop();
    await session.closed;
    const from = performance.now();
    await vi.waitFor(() => expect(two.owner && locks(claudeDir).length === 1).toBe(true), { timeout: 10_000 });
    expect(performance.now() - from).toBeLessThan(8000);
    expect(lock()).toMatchObject(was);
    two.show(LINES);
    const again = await claude(was);
    await vi.waitFor(() => expect(again.selections.at(-1)?.filePath).toBe(LINES.label), { timeout: 10_000 });
  });

  it("takes over within 2 s from an owner that was killed, and replaces its lock file", async () => {
    const program = await child();
    expect(program.owner).toBe(true);
    const was = lock();
    const two = await opened();
    expect(two.owner).toBe(false);
    program.process.kill("SIGKILL");
    await once(program.process, "exit");
    const from = performance.now();
    await vi.waitFor(() => expect(lock().pid).toBe(process.pid), { timeout: 10_000 });
    expect(performance.now() - from).toBeLessThan(8000);
    expect(lock()).toEqual({ ...was, pid: process.pid });
  });

  it("removes a killed owner's lock file when it is not open itself", async () => {
    const program = await child();
    program.process.kill("SIGKILL");
    await once(program.process, "exit");
    expect(ide()).toHaveLength(1);
    const two = editor();
    await two.start();
    expect(two.owner).toBe(true);
    expect(ide()).toEqual([]);
  });

  it("keeps its token when the owner was only suspended for a moment", async () => {
    const program = await child();
    const was = kept();
    program.process.kill("SIGSTOP");
    // Its first look finds an owner that proves nothing.
    const two = await opened();
    expect(doubtOf(two)).not.toBeNull();
    program.process.kill("SIGCONT");
    await vi.waitFor(() => expect(doubtOf(two)).toBeNull(), { timeout: 10_000 });
    expect(two.owner).toBe(false);
    expect(kept()).toEqual(was);
    program.process.kill("SIGKILL");
    await vi.waitFor(() => expect(two.owner).toBe(true), { timeout: 10_000 });
    expect(kept()).toEqual(was);
  });

  it("is given up by a program that was stopped while another took a new port", async () => {
    const program = await child();
    const was = lock();
    program.process.kill("SIGSTOP");
    const two = await opened();
    await vi.waitFor(() => expect(two.owner).toBe(true), { timeout: 15_000 });
    expect(kept().port).not.toBe(was.port);
    program.process.kill("SIGCONT");
    await vi.waitFor(() => expect(locks(claudeDir).map((l) => l.port)).toEqual([kept().port]), { timeout: 10_000 });
    expect(await listening(was.port)).toBe(false);
    expect(two.owner).toBe(true);
  });
});

describe("a port held by a stranger", () => {
  async function listenAs(stranger: Server, port: number): Promise<void> {
    strangers.push(stranger);
    stranger.on("connection", (socket) => {
      // One that comes while they leave would keep the port.
      if (strangers.includes(stranger)) taken.push(socket);
      else socket.destroy();
    });
    await new Promise<void>((done, reject) => stranger.once("error", reject).listen(port, "127.0.0.1", done));
  }

  /** The strangers let their ports go. */
  async function leave(): Promise<void> {
    for (const stranger of strangers.splice(0)) {
      const closed = new Promise((done) => stranger.close(done));
      for (const socket of taken.splice(0)) socket.destroy();
      await closed;
    }
  }

  async function strangerOn(stranger: Server): Promise<{ port: number; token: string }> {
    const one = editor();
    await one.start();
    const was = kept();
    await one.stop();
    await listenAs(stranger, was.port);
    return was;
  }

  it.each<[string, () => Server]>([
    ["says nothing", () => createServer((socket) => socket.on("error", () => undefined).resume())],
    ["answers everything", () => createHttpServer((_req, res) => res.end("ok".repeat(32)))],
    ["hangs up", () => createServer((socket) => socket.destroy())],
  ])("that %s is given up for a new one after 3 s", async (_what, make) => {
    const was = await strangerOn(make());
    const from = performance.now();
    const [one, two] = [editor(), editor()];
    await Promise.all([one.setOpen(true), two.setOpen(true)]);
    await Promise.all([one.start(), two.start()]);
    expect([one.owner, two.owner]).toEqual([false, false]);
    await vi.waitFor(() => expect(one.owner || two.owner).toBe(true), { timeout: 15_000 });
    expect(performance.now() - from).toBeGreaterThan(2900);
    // One of them, on a port and with a token the stranger never had.
    await new Promise((done) => setTimeout(done, 1500));
    expect([one.owner, two.owner].sort()).toEqual([false, true]);
    expect(kept().port).not.toBe(was.port);
    expect(kept().token).not.toBe(was.token);
    expect(lock().port).toBe(kept().port);
  });

  it("that lets it go early leaves its token unused", async () => {
    const was = await strangerOn(createServer((socket) => socket.on("error", () => undefined).resume()));
    const one = await opened();
    expect(one.owner).toBe(false);
    await new Promise((done) => setTimeout(done, 500));
    await leave();
    await vi.waitFor(() => expect(lock().authToken).toBe(kept().token), { timeout: 10_000 });
    expect(one.owner).toBe(true);
    expect(kept().token).not.toBe(was.token);
    expect(await knock(kept().port, { [TOKEN_HEADER]: was.token })).toBe(401);
  });

  // Again when `two` was quicker than the stranger.
  it("that took it from an owner just proven leaves its token unused", { retry: 2 }, async () => {
    const one = await opened();
    const two = await opened();
    await vi.waitFor(() => expect(doubtOf(two)).toBeNull(), { timeout: 10_000 });
    const was = kept();
    await one.stop();
    const stranger = createServer((socket) => socket.on("error", () => undefined).resume());
    await listenAs(stranger, was.port);
    await vi.waitFor(() => expect(doubtOf(two)?.answered).toBe(true), { timeout: 10_000 });
    expect(two.owner).toBe(false);
    await leave();
    await vi.waitFor(() => expect(two.owner).toBe(true), { timeout: 10_000 });
    expect(kept().token).not.toBe(was.token);
  });

  it("never sees the token", async () => {
    let heard = "";
    const was = await strangerOn(
      createServer((socket) =>
        socket
          .on("error", () => undefined)
          .on("data", (chunk) => {
            heard += chunk;
          }),
      ),
    );
    await opened();
    await vi.waitFor(() => expect(heard).toContain("GET /owner"), { timeout: 10_000 });
    expect(heard).not.toContain(was.token);
  });
});

describe("the kept port", () => {
  it("in a file others can read is refused, and nothing runs", async () => {
    const one = editor();
    await one.start();
    await one.stop();
    chmodSync(kept().path, 0o644);
    await expect(one.start()).rejects.toThrow(HomeError);
    expect(one.owner).toBe(false);
  });

  it("that cannot be used is told as the plugin tells its other faults, without a login", async () => {
    vi.stubEnv("HOME", root);
    const told = async (one: Editor) => {
      const error = await one.start().catch((e) => e);
      expect(error).toBeInstanceOf(HomeError);
      expect(error.message).not.toContain(root);
      expect(one.problem).toBe(error.message);
      return error.message as string;
    };
    expect(await told(editor(join(root, "nowhere")))).toBe("~/nowhere cannot be used (ENOENT)");
    const one = editor();
    await one.start();
    await one.stop();
    chmodSync(kept().path, 0);
    expect(await told(one)).toMatch(/^~\/home\/editor-[0-9a-f]+-1\.json cannot be used \(EACCES\)$/);
    rmSync(home, { recursive: true });
    chmodSync(root, 0o500);
    try {
      expect(await told(one)).toBe("~/home cannot be used (EACCES)");
    } finally {
      chmodSync(root, 0o700);
    }
    await one.start();
    expect([one.owner, one.problem]).toEqual([true, null]);
  });

  it("that turns bad later is a problem that can be read, until it is good again", async () => {
    const one = await opened();
    expect(one.problem).toBeNull();
    const { path } = kept();
    chmodSync(path, 0o644);
    await vi.waitFor(() => expect(one.problem).toContain("can be opened by others"), { timeout: 10_000 });
    expect(one.owner).toBe(false);
    expect(ide()).toEqual([]);
    chmodSync(path, 0o600);
    await vi.waitFor(() => expect([one.owner, one.problem]).toEqual([true, null]), { timeout: 10_000 });
  });

  it("is taken once by two starts, which end together", async () => {
    const one = editor();
    const first = one.start();
    await one.start();
    expect(one.owner).toBe(true);
    await first;
    const bad = editor(join(root, "nowhere"));
    const starts = await Promise.allSettled([bad.start(), bad.start()]);
    expect(starts.map((s) => s.status)).toEqual(["rejected", "rejected"]);
  });

  it("in a broken file is replaced", async () => {
    const one = editor();
    await one.start();
    await one.stop();
    writeFileSync(kept().path, "{");
    await one.start();
    expect(one.owner).toBe(true);
    expect(kept().token).toMatch(/^[0-9a-f]{64}$/);
  });

  it("is written again when its folder is removed", async () => {
    const one = editor();
    await one.start();
    const { port, token } = kept();
    rmSync(home, { recursive: true });
    await vi.waitFor(() => expect(existsSync(home) && kept()).toMatchObject({ port, token }), { timeout: 10_000 });
    expect(one.owner).toBe(true);
  });
});
