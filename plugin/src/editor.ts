// The plugin as an editor of Claude Code (R-306, R-307): a WebSocket server on 127.0.0.1, found through a lock
// file, that sends the lines selected in Reviewsmith. The protocol is unofficial; what is known of it is in
// `AGENTS.md` of the plugin's repository.
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { lstat, mkdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, request, type Server } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { asHomeError, codeOf, HomeError } from "./home.ts";
import { type Kept, Ports, sameKept } from "./ports.ts";
import { acceptWebSocket, refuse, type WebSocketConnection } from "./websocket.ts";

/** Lines selected in Reviewsmith, as the server tells them (its `src/shared/selection.ts`): 1-based, both ends in. */
export type SharedSelection = { label: string; from: number; to: number; text: string };

export type EditorOptions = {
  /** The session's folder: the sessions of one folder share an editor. */
  folder: string;
  /** Claude Code's own folder. Only the editor's lock file is touched there. */
  claudeDir: string;
  /** The plugin's folder (`homeDir`), where the folder's port and token are kept. */
  home: string;
  /** Claude Code asked to show a diff, which hides it from the person (R-307). */
  onDiff: () => void;
  /** `owner` changed. */
  onOwner?: () => void;
};

/** How often a waiting program tries the port, and the owner looks whether it still is one. */
const TICK_MS = 1000;
/** The same while somebody who proves nothing holds the port. */
const DOUBT_MS = 250;
/** After so long, and so many tries, the port is a stranger's. */
const STRANGER_MS = 3000;
const STRANGER_TRIES = 3;
const PROOF_MS = 1000;
/** Claude Code listens for selections a moment after it says it is ready. */
const GREET_MS = 50;
/** How long `stop` waits for connections to end by themselves. */
const LINGER_MS = 500;

const TOKEN_HEADER = "x-claude-code-ide-authorization";
const CHALLENGE_HEADER = "x-reviewsmith-challenge";

type Session = { socket: WebSocketConnection; ready: boolean; greeting?: NodeJS.Timeout };
/** The port while it is this program's. `lock` is null while it is not known what a program before left. */
type Held = { kept: Kept; server: Server; sockets: Set<Socket>; lock: boolean | null };
type Bound = Pick<Held, "server" | "sockets">;

export class Editor {
  private readonly options: EditorOptions;
  private readonly sessions = new Set<Session>();
  private held: Held | null = null;
  private open = false;
  private selection: SharedSelection | null = null;
  private running = false;
  private ending = new AbortController();
  private timer: NodeJS.Timeout | undefined;
  /** Every change of the port and the lock file, one after the other. */
  private work: Promise<unknown> = Promise.resolve();
  private folder = "";
  private ports: Ports | null = null;
  private starting: Promise<void> | null = null;
  private wrong: string | null = null;
  /** The session whose `openDiff` is being answered: it still gets its answer, and is then closed. */
  private asking: Session | null = null;
  /** Looks at a port in use that brought no proof. `answered`: somebody was there, who may be a stranger. */
  private doubt: { kept: Kept; since: number; tries: number; answered: boolean } | null = null;

  constructor(options: EditorOptions) {
    this.options = options;
  }

  /** Whether this program holds the folder's port. */
  get owner(): boolean {
    return this.held !== null;
  }

  /** Whether another program holds the port, whose sessions this one does not know. */
  get waiting(): boolean {
    return this.running && this.held === null;
  }

  /** The Claude Code sessions connected to this program. */
  get clients(): number {
    return this.sessions.size;
  }

  /** Why the last look at the port or the lock file failed, in words that can be shown; null when it did not. */
  get problem(): string | null {
    return this.wrong;
  }

  /**
   * Takes the folder's port, or waits for it while another program of the folder has it: `owner` says which. When
   * the kept port cannot be read or written it throws a `HomeError`, and nothing runs.
   */
  start(): Promise<void> {
    this.starting ??= this.begin();
    return this.starting;
  }

  private async begin(): Promise<void> {
    this.running = true;
    const ending = new AbortController();
    this.ending = ending;
    try {
      await this.next(async () => {
        this.folder = await realpath(this.options.folder);
        this.ports = new Ports(this.options.home, this.folder);
        await this.step();
        this.wrong = null;
      });
    } catch (e) {
      const error = asHomeError(e);
      // Not when it was stopped and started again meanwhile.
      if (this.ending === ending) {
        await this.stop().catch(() => undefined);
        this.wrong = error.message;
      }
      throw error;
    }
    this.schedule();
  }

  /**
   * Whether sessions may connect. Closing refuses them, and ends those that are connected, from this moment; the
   * lock file goes next, and the port stays. A lock file that cannot be written is told, and tried again.
   */
  async setOpen(open: boolean): Promise<void> {
    this.open = open;
    if (!open) this.dismiss();
    await this.next(() => this.putLock());
  }

  /** Ends all of it: the sessions, the lock file, the port. It can be started again, and is then closed. */
  async stop(): Promise<void> {
    this.running = false;
    this.open = false;
    this.selection = null;
    this.starting = null;
    this.dismiss();
    clearTimeout(this.timer);
    this.ending.abort();
    await this.next(async () => {
      this.doubt = null;
      this.wrong = null;
      await this.release();
    });
  }

  /** Shows `selection` in every session, now and when one connects later; null clears it. */
  show(selection: SharedSelection | null): void {
    this.selection = selection;
    for (const session of this.sessions) if (session.ready) this.greet(session);
  }

  private next<T>(f: () => Promise<T>): Promise<T> {
    const done = this.work.then(f);
    this.work = done.catch(() => undefined);
    return done;
  }

  private schedule(): void {
    clearTimeout(this.timer);
    if (!this.running) return;
    this.timer = setTimeout(
      async () => {
        // What fails here is tried again.
        try {
          await this.next(() => this.step());
          this.wrong = null;
        } catch (e) {
          if (this.running) this.wrong = asHomeError(e).message;
        }
        this.schedule();
      },
      this.doubt === null ? TICK_MS : DOUBT_MS,
    );
  }

  /** One look at the port. */
  private async step(): Promise<void> {
    if (!this.running || this.ports === null) return;
    let kept: Kept | null;
    try {
      kept = await this.ports.read();
    } catch (e) {
      // Others could read the token.
      if (e instanceof HomeError) await this.release();
      throw e;
    }
    if (this.held !== null) {
      // The plugin's folder was removed.
      if (kept === null && (await this.ports.publish(this.held.kept))) kept = this.held.kept;
      if (sameKept(kept, this.held.kept)) return this.putLock();
      // This program was stopped for so long that another gave its port up.
      await this.release();
    }
    if (kept === null || kept.port === 0) return this.takeNew((kept?.n ?? 0) + 1);
    const bound = await this.listen(kept.port);
    if (bound === null) return this.waitFor(kept);
    const doubted = this.doubt?.answered === true && sameKept(this.doubt.kept, kept);
    if (!doubted && sameKept(await this.ports.read(), kept)) return this.hold(bound, kept);
    await close(bound);
    // Claude Code connects again at once when the owner goes, and gives the token to whoever has the port then. So
    // the token is not used again; and the port neither, as a lock file of its name may be another editor's now.
    if (doubted) await this.takeNew(kept.n + 1);
  }

  /**
   * The port is in use: by the folder's owner, or by a stranger, who is left to have it after a while. The lock file
   * of an owner that was killed then stays: it may be the stranger's by now, and Claude Code removes that of a
   * program that is gone at its next start. The owner is asked on each look: a proof from before could hide a
   * stranger who came since.
   */
  private async waitFor(kept: Kept): Promise<void> {
    const now = performance.now();
    const answer = await askOwner(kept, this.ending.signal);
    if (answer === "proof") {
      this.doubt = null;
      return;
    }
    if (this.doubt === null || !sameKept(this.doubt.kept, kept))
      this.doubt = { kept, since: now, tries: 0, answered: false };
    this.doubt.tries++;
    if (answer === "no proof") this.doubt.answered = true;
    if (this.doubt.tries < STRANGER_TRIES || performance.now() - this.doubt.since < STRANGER_MS) return;
    await this.takeNew(kept.n + 1);
  }

  /** A port nobody has, with a new token; unless another program of the folder is first. */
  private async takeNew(n: number): Promise<void> {
    if (!this.running || this.ports === null) return;
    const bound = await this.listen(0);
    if (bound === null) return;
    const kept = { n, port: (bound.server.address() as AddressInfo).port, token: randomBytes(32).toString("hex") };
    try {
      // Another editor's lock file, left behind: its name is not ours to use.
      if (!(await exists(this.lockFile(kept.port))) && (await this.ports.publish(kept))) return this.hold(bound, kept);
    } catch (e) {
      await close(bound);
      throw e;
    }
    await close(bound);
  }

  private async hold(bound: Bound, kept: Kept): Promise<void> {
    this.held = { ...bound, kept, lock: null };
    this.doubt = null;
    this.options.onOwner?.();
    await this.putLock();
  }

  /** Gives the port up: the lock file goes first, so nobody is sent to a port that is not ours. */
  private async release(): Promise<void> {
    const held = this.held;
    if (held === null) return;
    try {
      await this.removeLock(held);
    } finally {
      this.held = null;
      this.dismiss();
      this.options.onOwner?.();
      await close(held);
    }
  }

  private dismiss(): void {
    for (const session of this.sessions) if (session !== this.asking) session.socket.close(1001);
  }

  // --- The lock file. Only the port's owner touches the one of its port.

  private lockFile(port: number): string {
    return join(this.options.claudeDir, "ide", `${port}.lock`);
  }

  /** Brings the lock file to what `open` says. Claude Code may have removed it, taking its program for dead. */
  private async putLock(): Promise<void> {
    const held = this.held;
    if (held === null) return;
    if (!this.open) return this.removeLock(held);
    const path = this.lockFile(held.kept.port);
    if (held.lock && (await exists(path))) return;
    const text = JSON.stringify({
      pid: process.pid,
      // Claude Code compares its own folder with these, which may be written either way.
      workspaceFolders: [...new Set([this.options.folder, this.folder])],
      ideName: "Reviewsmith",
      transport: "ws",
      authToken: held.kept.token,
    });
    try {
      await mkdir(join(this.options.claudeDir, "ide"), { recursive: true, mode: 0o700 });
      // Whole from the moment it has its name. A half-written one of a killed program is ours too.
      await rm(`${path}.tmp`, { force: true });
      await writeFile(`${path}.tmp`, text, { mode: 0o600, flag: "wx" });
      await rename(`${path}.tmp`, path);
    } catch (e) {
      throw lockError("written", e);
    }
    held.lock = true;
  }

  private async removeLock(held: Held): Promise<void> {
    if (held.lock === false) return;
    const path = this.lockFile(held.kept.port);
    try {
      await rm(path, { force: true });
      await rm(`${path}.tmp`, { force: true });
    } catch (e) {
      // `claudeDir` is no folder: there is no file.
      if (codeOf(e) !== "ENOTDIR") throw lockError("removed", e);
    }
    held.lock = false;
  }

  // --- The server.

  /** A server on `port` (0: any free one), or null when the port is in use. */
  private listen(port: number): Promise<Bound | null> {
    const server = createServer({ headersTimeout: 5000, requestTimeout: 5000 });
    const sockets = new Set<Socket>();
    server.on("connection", (socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
    });
    server.on("request", (req, res) => {
      const challenge = req.headers[CHALLENGE_HEADER];
      res.setHeader("Connection", "close");
      if (foreign(req)) res.writeHead(403).end();
      else if (req.url !== "/owner" || typeof challenge !== "string" || this.held === null) res.writeHead(404).end();
      else res.end(proofOf(this.held.kept.token, challenge));
    });
    server.on("upgrade", (req, socket, head) => this.connect(req, socket as Socket, head));
    return new Promise((resolve, reject) => {
      // Kept for the server's life: a connection that cannot be taken, with no file left, is told here too.
      server.on("error", (e) => {
        if (codeOf(e) === "EADDRINUSE" || codeOf(e) === "EACCES") resolve(null);
        else reject(e);
      });
      server.listen({ host: "127.0.0.1", port, exclusive: true }, () => resolve({ server, sockets }));
    });
  }

  private connect(req: IncomingMessage, socket: Socket, head: Buffer): void {
    const status = this.refusal(req);
    if (status !== null) {
      refuse(socket, status);
      return;
    }
    let session: Session | null = null;
    const connection = acceptWebSocket(req, socket, head, {
      text: (text) => {
        if (session !== null) this.answer(session, text);
      },
      gone: () => {
        if (session === null) return;
        clearTimeout(session.greeting);
        this.sessions.delete(session);
      },
    });
    if (connection === null) return;
    session = { socket: connection, ready: false };
    this.sessions.add(session);
  }

  /** The status a handshake is refused with, before anything else is said; null lets it in. */
  private refusal(req: IncomingMessage): number | null {
    if (foreign(req)) return 403;
    if (this.held === null) return 503;
    if (!same(String(req.headers[TOKEN_HEADER] ?? ""), this.held.kept.token)) return 401;
    return this.open ? null : 503;
  }

  // --- What Claude Code says: MCP, with the program as the server.

  private answer(session: Session, text: string): void {
    const { socket } = session;
    const send = (message: object) => socket.send(JSON.stringify({ jsonrpc: "2.0", ...message }));
    let message: { id?: unknown; method?: unknown; params?: Record<string, unknown> } | null;
    try {
      message = JSON.parse(text);
    } catch {
      send({ id: null, error: { code: -32700, message: "Parse error" } });
      return;
    }
    // An answer to a request is taken in silence: none is made.
    if (typeof message !== "object" || message === null || typeof message.method !== "string") return;
    const { id, method, params } = message;
    if (method === "notifications/initialized") this.welcome(session);
    const diff = method === "tools/call" && params?.name === "openDiff";
    if (diff) this.askedForDiff(session);
    if (typeof id === "string" || typeof id === "number") send({ id, result: resultOf(method, params ?? {}) });
    if (diff) socket.close(1000);
  }

  private welcome(session: Session): void {
    clearTimeout(session.greeting);
    session.greeting = setTimeout(() => {
      session.ready = true;
      this.greet(session);
    }, GREET_MS);
  }

  private askedForDiff(session: Session): void {
    this.asking = session;
    try {
      this.options.onDiff();
    } catch {
      // Whoever was to pause it could not: at least nobody connects again.
      void this.setOpen(false).catch(() => undefined);
    } finally {
      this.asking = null;
    }
  }

  private greet(session: Session): void {
    if (!this.open) return;
    session.socket.send(
      JSON.stringify({ jsonrpc: "2.0", method: "selection_changed", params: changed(this.selection) }),
    );
  }
}

/** The answer to a request of Claude Code: always a valid one, that does nothing. */
function resultOf(method: string, params: Record<string, unknown>): object {
  switch (method) {
    case "initialize":
      return {
        protocolVersion: typeof params.protocolVersion === "string" ? params.protocolVersion : "2025-11-25",
        capabilities: { tools: {} },
        serverInfo: { name: "Reviewsmith", version: "1" },
      };
    case "tools/list":
      return { tools: [] };
    case "tools/call":
      // A failed call leaves the edit to the question in the terminal; the words an editor may answer with
      // (`FILE_SAVED`, `DIFF_REJECTED`) would decide it.
      if (params.name === "openDiff")
        return { isError: true, content: [{ type: "text", text: "Reviewsmith does not show diffs" }] };
      return { content: [] };
    case "prompts/list":
      return { prompts: [] };
    case "resources/list":
      return { resources: [] };
    case "resources/templates/list":
      return { resourceTemplates: [] };
    default:
      return {};
  }
}

/** What Claude Code is sent for a selection. An empty path clears its prompt box. */
function changed(selection: SharedSelection | null): object {
  if (selection === null) {
    const start = { line: 0, character: 0 };
    return { text: "", filePath: "", fileUrl: "", selection: { start, end: start, isEmpty: true } };
  }
  const { label, from, to, text } = selection;
  const lastLine = text.slice(text.lastIndexOf("\n") + 1);
  return {
    text,
    filePath: label,
    fileUrl: pathToFileURL(label, { windows: false }).href,
    selection: {
      start: { line: from - 1, character: 0 },
      // At character 0 Claude Code would not count the last line.
      end: { line: to - 1, character: Math.max(1, lastLine.length) },
      isEmpty: false,
    },
  };
}

/** A web page's request: a browser names the page, or was led here by a name of the page's own. */
function foreign(req: IncomingMessage): boolean {
  const { origin, host } = req.headers;
  const port = req.socket.localPort;
  return origin !== undefined || (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`);
}

/** In a time that tells nothing about either. */
function same(a: string, b: string): boolean {
  const hash = (text: string) => createHash("sha256").update(text).digest();
  return timingSafeEqual(hash(a), hash(b));
}

/** What only a program that knows the token can answer; it does not give the token away. */
function proofOf(token: string, challenge: string): string {
  return createHmac("sha256", token).update(`reviewsmith editor owner ${challenge}`).digest("hex");
}

/** Asks whoever holds the port to prove that it is a program of the same folder. A stranger there learns no token. */
function askOwner(kept: Kept, ending: AbortSignal): Promise<"proof" | "no proof" | "nobody"> {
  const challenge = randomBytes(32).toString("hex");
  const signal = AbortSignal.any([ending, AbortSignal.timeout(PROOF_MS)]);
  return new Promise((resolve) => {
    const headers = { [CHALLENGE_HEADER]: challenge };
    const req = request({ host: "127.0.0.1", port: kept.port, path: "/owner", agent: false, headers, signal });
    req.on("error", (e) => resolve(codeOf(e) === "ECONNREFUSED" ? "nobody" : "no proof"));
    req.on("response", (res) => {
      let answer = "";
      res.setEncoding("latin1");
      res.on("data", (chunk: string) => {
        answer += chunk;
        if (answer.length > 64) res.destroy();
      });
      res.on("error", () => undefined);
      res.on("close", () => resolve(same(answer, proofOf(kept.token, challenge)) ? "proof" : "no proof"));
    });
    req.end();
  });
}

/** Ends the server; connections that do not end by themselves are cut. */
async function close({ server, sockets }: Bound): Promise<void> {
  const timer = setTimeout(() => {
    for (const socket of sockets) socket.destroy();
  }, LINGER_MS);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  clearTimeout(timer);
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (e) {
    if (codeOf(e) === "ENOENT" || codeOf(e) === "ENOTDIR") return false;
    throw e;
  }
}

/** Without the path, which holds a login. */
function lockError(what: string, e: unknown): HomeError {
  return new HomeError(`Claude Code's lock file could not be ${what} (${codeOf(e) ?? "unknown"})`);
}
