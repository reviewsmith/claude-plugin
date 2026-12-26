import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Home, HomeError, homeDir, LockLost, type Saved } from "../plugin/src/home.ts";

const PROCESS = resolve(import.meta.dirname, "plugin-process.ts");
const SAVED: Saved = {
  id: "connection-1",
  server: "https://reviewsmith.example",
  refresh: "refresh-secret",
  access: "access-secret",
  expiresAt: 1000,
  paused: false,
  sharing: true,
};

let root: string;
let dir: string;
let file: string;
let home: Home;
let children: ChildProcess[];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "rd-plugin-home-"));
  dir = join(root, "config", "claude-code");
  file = join(dir, "connection.json");
  home = new Home(dir);
  children = [];
  // The temporary folder may lie under the real home folder: the errors then name it as it is.
  vi.stubEnv("HOME", join(root, "nobody"));
});
afterEach(async () => {
  for (const child of children) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    child.kill("SIGKILL");
    await once(child, "exit");
  }
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const mode = (path: string) => statSync(path).mode & 0o777;
const lockEntries = () => (existsSync(join(dir, "lock")) ? readdirSync(join(dir, "lock")) : []);

/** The error's text, which must be a `HomeError` and hold no token. */
async function refusal(work: Promise<unknown>): Promise<string> {
  const error = await work.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(HomeError);
  const text = `${(error as Error).stack}`;
  expect(text).not.toContain("secret");
  return (error as Error).message;
}

function start(...args: string[]): ChildProcess {
  const child = spawn(process.execPath, [PROCESS, ...args], {
    env: { PATH: process.env.PATH, HOME: join(root, "nobody"), REVIEWSMITH_CLAUDE_HOME: dir },
    stdio: ["ignore", "pipe", "inherit"],
  });
  children.push(child);
  return child;
}

describe("the folder", () => {
  it("is REVIEWSMITH_CLAUDE_HOME, else under XDG_CONFIG_HOME, else under ~/.config", () => {
    const env = { HOME: "/home/a", XDG_CONFIG_HOME: "/cfg", REVIEWSMITH_CLAUDE_HOME: "/own" };
    expect(homeDir(env)).toBe("/own");
    expect(homeDir({ ...env, REVIEWSMITH_CLAUDE_HOME: "" })).toBe("/cfg/reviewsmith/claude-code");
    expect(homeDir({ HOME: "/home/a" })).toBe("/home/a/.config/reviewsmith/claude-code");
    // The XDG specification: a relative path is to be ignored.
    expect(homeDir({ HOME: "/home/a", XDG_CONFIG_HOME: "cfg" })).toBe("/home/a/.config/reviewsmith/claude-code");
    expect(() => homeDir({ ...env, REVIEWSMITH_CLAUDE_HOME: "own" })).toThrow(HomeError);
  });

  it("is not made by a read", async () => {
    expect(await home.look()).toEqual({ saved: null, problem: null });
    expect(existsSync(dir)).toBe(false);
  });

  it("is 0700 and its file 0600, also with a wide umask", async () => {
    const before = process.umask(0);
    try {
      expect(await home.change(() => SAVED)).toEqual(SAVED);
    } finally {
      process.umask(before);
    }
    expect([mode(dir), mode(file), mode(join(dir, "lock"))]).toEqual([0o700, 0o600, 0o700]);
    expect(await new Home(dir).read()).toEqual(SAVED);
    expect(readdirSync(dir).sort()).toEqual(["connection.json", "lock"]);
  });

  it("that is a file, or lies under one, is refused with its name", async () => {
    writeFileSync(join(root, "config"), "");
    const under = refusal(home.change(() => SAVED));
    expect(await under).toContain(dir);
    const itself = new Home(join(root, "config"));
    expect(await refusal(itself.change(() => SAVED))).toContain(join(root, "config"));
  });

  it("open to others is refused with its name", async () => {
    mkdirSync(dir, { recursive: true });
    chmodSync(dir, 0o750);
    for (const work of [() => home.read(), () => home.change(() => SAVED)])
      expect(await refusal(work())).toContain(dir);
    expect(readdirSync(dir)).toEqual([]);
  });
});

describe("the file", () => {
  beforeEach(async () => {
    await home.change(() => SAVED);
  });

  it("that others can read is refused with its name", async () => {
    chmodSync(file, 0o640);
    for (const work of [() => home.read(), () => home.change(() => SAVED)])
      expect(await refusal(work())).toContain(file);
    expect(lockEntries()).toEqual([]);
  });

  it("that is a symbolic link is refused with its name, and what it names is left alone", async () => {
    const other = join(root, "other.json");
    writeFileSync(other, JSON.stringify(SAVED), { mode: 0o600 });
    rmSync(file);
    symlinkSync(other, file);
    for (const work of [() => home.read(), () => home.change(() => null)])
      expect(await refusal(work())).toContain(file);
    expect(readFileSync(other, "utf8")).toBe(JSON.stringify(SAVED));
  });

  it("of another user is refused with its name", async () => {
    const uid = statSync(file).uid;
    // The folder is asked about first.
    vi.spyOn(process as Required<typeof process>, "getuid")
      .mockReturnValueOnce(uid)
      .mockReturnValueOnce(uid + 1);
    expect(await refusal(home.read())).toContain(file);
  });

  it.each([
    ["half written", JSON.stringify(SAVED).slice(0, 70)],
    ["empty", ""],
    ["not an object", "null"],
    ["without a field", JSON.stringify({ ...SAVED, refresh: undefined })],
    ["without its id", JSON.stringify({ ...SAVED, id: undefined })],
    ["with a token no header can hold", JSON.stringify({ ...SAVED, access: "access-secret\n" })],
    ["with an address that is not allowed", JSON.stringify({ ...SAVED, server: "http://reviewsmith.example" })],
    ["with more than an origin", JSON.stringify({ ...SAVED, server: "https://reviewsmith.example/x" })],
  ])("%s counts as not connected, is named, and stays", async (_, text) => {
    writeFileSync(file, text);
    const [{ saved, problem }] = await Promise.all([home.look(), new Home(join(root, "none")).look()]);
    expect(saved).toBeNull();
    expect(problem).toContain(file);
    expect(problem).not.toContain("secret");
    expect(await home.change((now) => now)).toBeNull();
    expect(readFileSync(file, "utf8")).toBe(text);
    // A new connection takes its place.
    await home.change(() => SAVED);
    expect(await home.look()).toEqual({ saved: SAVED, problem: null });
  });

  it("goes when the change says null, and nothing else does", async () => {
    expect(await home.change(() => null)).toBeNull();
    expect(readdirSync(dir)).toEqual(["lock"]);
  });

  it("stays as it was when the change fails, and the lock is free again", async () => {
    await expect(
      home.change(() => {
        throw new Error("no");
      }),
    ).rejects.toThrow("no");
    expect(await home.read()).toEqual(SAVED);
    expect(lockEntries()).toEqual([]);
  });

  it("has its place made ready before the change runs, so a full disk shows by then", async () => {
    await home.change((now) => {
      const [name = ""] = lockEntries();
      const temp = join(dir, `connection.json.${name}.tmp`);
      expect([mode(temp), statSync(temp).size]).toEqual([0o600, 4096]);
      return now;
    });
    expect(readdirSync(dir).sort()).toEqual(["connection.json", "lock"]);
  });
});

describe("the lock", () => {
  /** Puts a lock of `pid` there that is `age` ms old. */
  function lockedBy(pid: number, age = 0): string {
    const entry = join(dir, "lock", `${pid}.other`);
    mkdirSync(join(dir, "lock"), { recursive: true, mode: 0o700 });
    writeFileSync(entry, "");
    const at = (Date.now() - age) / 1000;
    utimesSync(entry, at, at);
    return entry;
  }
  const count = (now: Saved | null) => (now === null ? null : { ...now, expiresAt: now.expiresAt + 1 });

  beforeEach(async () => {
    await home.change(() => SAVED);
  });

  it("lets one change at a time through, over the whole of it", async () => {
    let inside = 0;
    const slow = async (now: Saved | null) => {
      expect(++inside).toBe(1);
      await new Promise((r) => setTimeout(r, 20));
      inside--;
      return count(now);
    };
    await Promise.all([home.change(slow), new Home(dir).change(slow), home.change(slow)]);
    expect((await home.read())?.expiresAt).toBe(SAVED.expiresAt + 3);
  });

  it("holds between processes, also when they find one a dead process left", async () => {
    const dead = start("count", "0");
    await once(dead, "exit");
    lockedBy(dead.pid ?? 0);
    const counting = Array.from({ length: 5 }, () => start("count", "15"));
    const codes = await Promise.all(counting.map(async (child) => (await once(child, "exit"))[0]));
    expect(codes).toEqual([0, 0, 0, 0, 0]);
    expect((await home.read())?.expiresAt).toBe(SAVED.expiresAt + 75);
    expect(lockEntries()).toEqual([]);
  });

  it("is waited for while its process lives, and taken over once it is gone", async () => {
    const holder = start("hold");
    await once(holder.stdout as NodeJS.ReadableStream, "data");
    let done = false;
    const waiting = home.change(count).then(() => {
      done = true;
    });
    await new Promise((r) => setTimeout(r, 300));
    expect(done).toBe(false);
    holder.kill("SIGKILL");
    await waiting;
    expect((await home.read())?.expiresAt).toBe(SAVED.expiresAt + 1);
  });

  it("of a living process is taken over after 30 s, not before", async () => {
    const entry = lockedBy(process.pid, 25_000);
    let done = false;
    const waiting = home.change(count).then(() => {
      done = true;
    });
    await new Promise((r) => setTimeout(r, 300));
    expect(done).toBe(false);
    // The computer slept: a holder that lives gets a moment to end its change.
    const at = (Date.now() - 31_000) / 1000;
    utimesSync(entry, at, at);
    await new Promise((r) => setTimeout(r, 300));
    expect(done).toBe(false);
    await waiting;
    expect(existsSync(entry)).toBe(false);
  });

  it("taken over from a change keeps it from writing, and from freeing the lock of the next", async () => {
    const theirs: Saved = { ...SAVED, paused: true };
    const late = home.change(async () => {
      for (const name of lockEntries()) unlinkSync(join(dir, "lock", name));
      lockedBy(process.pid);
      writeFileSync(file, JSON.stringify(theirs));
      return { ...SAVED, expiresAt: 7 };
    });
    await expect(late).rejects.toBeInstanceOf(LockLost);
    expect(await home.read()).toEqual(theirs);
    expect(lockEntries()).toEqual([`${process.pid}.other`]);
  });

  it("leaves nothing of a process that died, and touches nothing of one that lives", async () => {
    const dead = start("count", "0");
    await once(dead, "exit");
    for (const pid of [dead.pid, process.pid]) {
      writeFileSync(join(dir, `connection.json.${pid}.0123456789abcdef.tmp`), "{", { mode: 0o600 });
      writeFileSync(join(dir, `editor-0a1b-2.json.${pid}.0123456789abcdef.tmp`), "{", { mode: 0o600 });
      mkdirSync(join(dir, `lock.${pid}.0123456789abcdef`));
      writeFileSync(join(dir, `lock.${pid}.0123456789abcdef`, `${pid}.0123456789abcdef`), "");
    }
    await home.change((now) => now);
    expect(readdirSync(dir).sort()).toEqual([
      "connection.json",
      `connection.json.${process.pid}.0123456789abcdef.tmp`,
      `editor-0a1b-2.json.${process.pid}.0123456789abcdef.tmp`,
      "lock",
      `lock.${process.pid}.0123456789abcdef`,
    ]);
  });

  it("taken over leaves the next holder's half-made file alone", async () => {
    const next: Saved = { ...SAVED, paused: true };
    let finish: () => void = () => undefined;
    let inside: () => void = () => undefined;
    const reached = new Promise<void>((resolve) => {
      inside = resolve;
    });
    let theirs: Promise<Saved | null> | undefined;
    const late = home.change(async () => {
      for (const name of lockEntries()) unlinkSync(join(dir, "lock", name));
      theirs = new Home(dir).change(async () => {
        inside();
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
        return next;
      });
      await reached;
      return { ...SAVED, expiresAt: 7 };
    });
    await expect(late).rejects.toBeInstanceOf(LockLost);
    const [holder = ""] = lockEntries();
    expect(readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toEqual([`connection.json.${holder}.tmp`]);
    finish();
    await theirs;
    expect(await home.read()).toEqual(next);
  });

  it("tells a change whether it still holds it", async () => {
    const late = home.change(async (now, held) => {
      await held();
      for (const name of lockEntries()) unlinkSync(join(dir, "lock", name));
      await held();
      return now;
    });
    await expect(late).rejects.toBeInstanceOf(LockLost);
  });

  it("of a computer that slept is still the change's own while nobody took it", async () => {
    const late = home.change(() => {
      const [name = ""] = lockEntries();
      const at = (Date.now() - 31_000) / 1000;
      utimesSync(join(dir, "lock", name), at, at);
      return { ...SAVED, expiresAt: 7 };
    });
    expect(await late).toEqual({ ...SAVED, expiresAt: 7 });
  });
});

it("names a path under the home folder with ~, so no login is in an error", async () => {
  vi.stubEnv("HOME", root);
  mkdirSync(dir, { recursive: true, mode: 0o755 });
  chmodSync(dir, 0o755);
  for (const work of [() => home.read(), () => home.change(() => SAVED)]) {
    const said = await refusal(work());
    expect(said).toContain("~/config/claude-code can be opened by others");
    expect(said).not.toContain(root);
  }
  chmodSync(dir, 0o700);
  writeFileSync(file, "{", { mode: 0o600 });
  const { problem } = await home.look();
  expect(problem).toContain("~/config/claude-code/connection.json");
  expect(problem).not.toContain(root);
  expect(new LockLost(dir).message).toMatch(/^~\/config\/claude-code: /);
});
