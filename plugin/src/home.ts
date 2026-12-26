// What the plugin keeps on disk (R-304): one connection for every Claude Code session of the computer, in a
// folder and file only the person can read, changed by one session at a time. Node's own modules only.
import { randomBytes } from "node:crypto";
import { constants, type Stats } from "node:fs";
import {
  type FileHandle,
  lstat,
  mkdir,
  open,
  readdir,
  rename,
  rm,
  stat,
  unlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, sep } from "node:path";
import { originOf } from "./address.ts";

/** The connection to `server` (an origin), and what was last known of it. */
export type Saved = {
  /** New each time the person connects, also to the same server, and kept through refreshes: sessions tell by it. */
  id: string;
  server: string;
  refresh: string;
  access: string;
  expiresAt: number;
  paused: boolean;
  /** Null until the server has said. */
  sharing: boolean | null;
};

/** `path` as a message names it: with `~` for the home folder, so that no login is in it. */
function shown(path: string): string {
  const home = homedir();
  return home !== sep && (path === home || path.startsWith(`${home}${sep}`)) ? `~${path.slice(home.length)}` : path;
}

/** A folder or file that must not be used. The message names it and the fault, never what it holds. */
export class HomeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HomeError";
  }
}

/** `e` in words that can be shown: the system's own hold the whole path. */
export function asHomeError(e: unknown): HomeError {
  if (e instanceof HomeError) return e;
  const { path, code, name } = (e ?? {}) as NodeJS.ErrnoException;
  return new HomeError(`${path ? shown(path) : "The plugin's folder"} cannot be used (${code ?? name ?? "unknown"})`);
}

/** The change took so long that its lock is not its own any more: nothing was written. */
export class LockLost extends HomeError {
  constructor(dir: string) {
    super(`${shown(dir)}: another session took over, and nothing was written`);
    this.name = "LockLost";
  }
}

/** A lock older than this is taken over, so a change must end well within it. */
const LOCK_MS = 30_000;
/** A change waits this long for its turn: a session that hangs costs the others `LOCK_MS`. */
const WAIT_MS = 2 * LOCK_MS;
/** How often a waiter must see an old lock of a living process before it takes it: over a second. */
const OLD_LOOKS = 40;
/** Room for a connection, taken on the disk before a change begins. */
const ROOM = 4096;
/** What a change, and `ports.ts`, make beside the file and the lock, named after its process: `<pid>.<random>`. */
const LEFTOVER = /^(?:connection\.json|lock|editor-[0-9a-f]+-\d+\.json)\.(\d+)\.[0-9a-f]+(?:\.tmp)?$/;
/** What a header can hold: a broken file never reaches one, whose error would name the token. */
export const TOKEN_TEXT = /^[\x21-\x7e]+$/;

export const codeOf = (e: unknown) => (e as NodeJS.ErrnoException | null)?.code;

/** The plugin's folder for `env`: `REVIEWSMITH_CLAUDE_HOME`, else in the person's config folder. */
export function homeDir(env: Record<string, string | undefined>): string {
  const own = env.REVIEWSMITH_CLAUDE_HOME;
  if (own) {
    if (!isAbsolute(own)) throw new HomeError("REVIEWSMITH_CLAUDE_HOME must be an absolute path");
    return own;
  }
  const xdg = env.XDG_CONFIG_HOME;
  const config = xdg && isAbsolute(xdg) ? xdg : join(env.HOME || homedir(), ".config");
  return join(config, "reviewsmith", "claude-code");
}

/**
 * The kept connection. A folder or file that others can open, that belongs to another user or is a symbolic
 * link is refused with a `HomeError`. A file that does not read as a connection counts as none and stays until
 * a new connection replaces it; `look` says so.
 */
export class Home {
  private readonly dir: string;
  private readonly file: string;
  private readonly lock: string;

  constructor(dir: string) {
    this.dir = dir;
    this.file = join(dir, "connection.json");
    this.lock = join(dir, "lock");
  }

  async read(): Promise<Saved | null> {
    return (await this.look()).saved;
  }

  /** The kept connection, and what is wrong with a file that holds none; both null when there is no file. */
  async look(): Promise<{ saved: Saved | null; problem: string | null }> {
    if (!(await privateDir(this.dir))) return { saved: null, problem: null };
    const text = await readPrivate(this.file);
    if (text === null) return { saved: null, problem: null };
    const saved = savedOf(text);
    const broken = `${shown(this.file)} does not hold a connection: it is broken or half written`;
    return { saved, problem: saved === null ? broken : null };
  }

  /**
   * Puts what `f` makes of the kept connection in its place (null: none) and answers it. No other session
   * changes anything while `f` runs, which must end well within 30 s: after that another may take over, and
   * `LockLost` is thrown. `held` throws it too: `f` asks before each step that must not be done twice.
   */
  async change(
    f: (now: Saved | null, held: () => Promise<void>) => Saved | null | Promise<Saved | null>,
  ): Promise<Saved | null> {
    await makePrivateDir(this.dir);
    const name = await this.take();
    const temp = join(this.dir, `connection.json.${name}.tmp`);
    let file: FileHandle | undefined;
    try {
      await this.sweep();
      // Made and filled before `f`, so a full disk or a folder that takes no file shows before a token is used up.
      file = await open(temp, "wx", 0o600);
      await file.chmod(0o600);
      await file.writeFile(" ".repeat(ROOM));
      await file.sync();
      const now = await this.read();
      const next = await f(now, () => this.held(name));
      if (next === now) return now;
      await this.held(name);
      if (next === null) {
        await rm(this.file, { force: true });
      } else {
        const text = Buffer.from(JSON.stringify(next));
        await file.write(text, 0, text.length, 0);
        await file.truncate(text.length);
        await file.sync();
        await this.held(name);
        await rename(temp, this.file);
      }
      await this.syncDir();
      return next;
    } finally {
      // Only this change's own: a lock taken over meanwhile is another's. What cannot be removed hides neither
      // the change's end nor its error; a later change removes it, and the lock grows old.
      await file?.close().catch(() => undefined);
      await rm(temp, { force: true }).catch(() => undefined);
      await rm(join(this.lock, name), { force: true }).catch(() => undefined);
    }
  }

  /**
   * Throws `LockLost` once another session took the lock over. Else the lock is as good as new: after a sleep of
   * the computer it is old, but still this change's.
   */
  private async held(name: string): Promise<void> {
    const now = new Date();
    try {
      await utimes(join(this.lock, name), now, now);
    } catch (e) {
      if (codeOf(e) === "ENOENT") throw new LockLost(this.dir);
      throw e;
    }
  }

  /** So a power cut does not bring back the file before, whose token is used up. Not every disk can: no failure. */
  private async syncDir(): Promise<void> {
    try {
      const dir = await open(this.dir, constants.O_RDONLY);
      try {
        await dir.sync();
      } finally {
        await dir.close();
      }
    } catch {
      // The change itself is done.
    }
  }

  /** Removes what changes of processes that are gone left behind; a half-made file may hold tokens. */
  private async sweep(): Promise<void> {
    for (const name of await readdir(this.dir)) {
      const pid = LEFTOVER.exec(name)?.[1];
      if (pid !== undefined && !alive(Number(pid))) await rm(join(this.dir, name), { recursive: true, force: true });
    }
  }

  /**
   * Waits for the lock and takes it: the name of its entry. The lock is a folder with one entry,
   * `<process>.<random>`, and free while it is empty or missing. A folder made ready beside it is renamed onto
   * it, which works only onto an empty one, and an entry is removed by its own name. So of two sessions that
   * both find a dead process's lock, neither can remove or replace the lock the other has just taken.
   */
  private async take(): Promise<string> {
    // A clock that a sleep of the computer does not turn on.
    const until = performance.now() + WAIT_MS;
    const looks = new Map<string, number>();
    for (;;) {
      if (await this.free(looks)) {
        const name = `${process.pid}.${randomBytes(8).toString("hex")}`;
        const ready = `${this.lock}.${name}`;
        await mkdir(ready, { mode: 0o700 });
        try {
          await writeFile(join(ready, name), "", { mode: 0o600 });
          await rename(ready, this.lock);
          return name;
        } catch (e) {
          await rm(ready, { recursive: true, force: true });
          if (codeOf(e) !== "ENOTEMPTY" && codeOf(e) !== "EEXIST") throw e;
        }
      }
      if (performance.now() >= until) throw new HomeError(`${shown(this.lock)} is held by another session`);
      await new Promise((resolve) => setTimeout(resolve, 20 + Math.random() * 40));
    }
  }

  /**
   * Whether nobody holds the lock, once the entry of a process that is gone, or an old one, is removed. After a
   * sleep of the computer every lock is old, and its holder may be about to store the tokens it just got: a
   * living one is given `OLD_LOOKS` looks (`looks` counts them), in which `held` makes its lock new again.
   * A holder that needs longer is taken over; it then rescues its tokens itself, if the other did not send the
   * used one first, which ends the connection. That much is not solved.
   */
  private async free(looks: Map<string, number>): Promise<boolean> {
    let names: string[];
    try {
      names = await readdir(this.lock);
    } catch (e) {
      if (codeOf(e) === "ENOENT") return true;
      throw e;
    }
    for (const name of names) {
      const entry = join(this.lock, name);
      if (alive(Number.parseInt(name, 10))) {
        const seen = (await isFresh(entry)) ? 0 : (looks.get(name) ?? 0) + 1;
        looks.set(name, seen);
        if (seen < OLD_LOOKS) return false;
      }
      await unlink(entry).catch((e) => {
        if (codeOf(e) !== "ENOENT") throw e;
      });
    }
    return true;
  }
}

/** Whether the folder is there; one that others can open, or that is no folder of the person's, is refused. */
export async function privateDir(dir: string): Promise<boolean> {
  let st: Stats;
  try {
    st = await lstat(dir);
  } catch (e) {
    if (codeOf(e) === "ENOENT") return false;
    if (codeOf(e) === "ENOTDIR") throw new HomeError(`${shown(dir)} cannot be made: it lies under a file`);
    throw e;
  }
  if (st.isSymbolicLink()) throw new HomeError(`${shown(dir)} is a symbolic link, not a folder`);
  if (!st.isDirectory()) throw new HomeError(`${shown(dir)} is not a folder`);
  checkPrivate(dir, st, "0700");
  return true;
}

/** `privateDir`, and the folder made when it is missing. */
export async function makePrivateDir(dir: string): Promise<void> {
  if (await privateDir(dir)) return;
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await privateDir(dir);
}

/** The file's text, null when there is none; one that others can read, or that is no file of the person's, is refused. */
export async function readPrivate(path: string): Promise<string | null> {
  let file: FileHandle;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (e) {
    if (codeOf(e) === "ENOENT") return null;
    if (codeOf(e) === "ELOOP") throw new HomeError(`${shown(path)} is a symbolic link`);
    throw e;
  }
  try {
    const st = await file.stat();
    if (!st.isFile()) throw new HomeError(`${shown(path)} is not a regular file`);
    checkPrivate(path, st, "0600");
    return await file.readFile("utf8");
  } finally {
    await file.close();
  }
}

function checkPrivate(path: string, st: Stats, mode: string): void {
  if (process.getuid !== undefined && st.uid !== process.getuid())
    throw new HomeError(`${shown(path)} belongs to another user`);
  if ((st.mode & 0o077) !== 0) throw new HomeError(`${shown(path)} can be opened by others: its mode must be ${mode}`);
}

/** Whether the lock's entry is there and not too old. One from the future, after the clock was set back, is old too. */
async function isFresh(entry: string): Promise<boolean> {
  try {
    return Math.abs(Date.now() - (await stat(entry)).mtimeMs) <= LOCK_MS;
  } catch (e) {
    if (codeOf(e) === "ENOENT") return false;
    throw e;
  }
}

function alive(pid: number): boolean {
  if (!(pid > 0)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return codeOf(e) !== "ESRCH";
  }
}

/** The connection a file's text holds, else null. The parser's own error would quote the text. */
function savedOf(text: string): Saved | null {
  let read: unknown;
  try {
    read = JSON.parse(text);
  } catch {
    return null;
  }
  const { id, server, refresh, access, expiresAt, paused, sharing } = (read ?? {}) as Record<string, unknown>;
  if (typeof id !== "string" || id === "") return null;
  if (typeof server !== "string" || originOf(server) !== server) return null;
  if (typeof refresh !== "string" || !TOKEN_TEXT.test(refresh)) return null;
  if (typeof access !== "string" || !TOKEN_TEXT.test(access)) return null;
  if (typeof expiresAt !== "number" || typeof paused !== "boolean") return null;
  if (sharing !== null && typeof sharing !== "boolean") return null;
  return { id, server, refresh, access, expiresAt, paused, sharing };
}
