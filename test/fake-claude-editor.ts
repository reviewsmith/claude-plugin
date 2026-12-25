/**
 * Claude Code's side of its editor connection, for the plugin's tests: finds a lock file, connects with Node's
 * `WebSocket` as Claude Code does, and keeps what arrives. It never looks outside the folder it is given.
 */
import { readdirSync, readFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";

export type Lock = {
  port: number;
  pid: number;
  workspaceFolders: string[];
  ideName: string;
  transport: string;
  authToken: string;
};
export type SelectionChanged = {
  text: string;
  filePath: string;
  fileUrl: string;
  selection: {
    start: { line: number; character: number };
    end: { line: number; character: number };
    isEmpty: boolean;
  };
};
type Message = { id?: number; method?: string; params?: unknown; result?: unknown; error?: unknown };

export const TOKEN_HEADER = "x-claude-code-ide-authorization";

/** The lock files under `claudeDir`, as Claude Code finds them. */
export function locks(claudeDir: string): Lock[] {
  let names: string[];
  try {
    names = readdirSync(join(claudeDir, "ide"));
  } catch {
    return [];
  }
  return names
    .filter((name) => name.endsWith(".lock"))
    .map((name) => ({
      ...JSON.parse(readFileSync(join(claudeDir, "ide", name), "utf8")),
      port: Number.parseInt(name, 10),
    }));
}

/** The status a WebSocket handshake with these headers is answered with; 101 when it is let in. */
export function knock(port: number, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request({
      host: "127.0.0.1",
      port,
      agent: false,
      headers: {
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
        ...headers,
      },
    });
    req.on("upgrade", (_res, socket) => {
      socket.destroy();
      resolve(101);
    });
    req.on("response", (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on("error", reject);
    req.end();
  });
}

export class FakeClaude {
  readonly messages: Message[] = [];
  /** The code the connection closed with. */
  readonly closed: Promise<number>;
  readonly protocol: string;
  private readonly socket: WebSocket;
  private id = 0;

  private constructor(socket: WebSocket) {
    this.socket = socket;
    this.protocol = socket.protocol;
    this.closed = new Promise((resolve) => socket.addEventListener("close", (e) => resolve(e.code)));
    socket.addEventListener("message", (e) => this.messages.push(JSON.parse(String(e.data))));
  }

  /** Connects to `lock` and shakes hands as Claude Code does. */
  static async connect(lock: Pick<Lock, "port" | "authToken">): Promise<FakeClaude> {
    const socket = new WebSocket(`ws://127.0.0.1:${lock.port}`, {
      protocols: ["mcp"],
      headers: { [TOKEN_HEADER]: lock.authToken },
    } as unknown as string[]);
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener("open", () => resolve());
      socket.addEventListener("error", () => reject(new Error("not let in")));
    });
    const claude = new FakeClaude(socket);
    await claude.ask("initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "claude-code", version: "0" },
    });
    claude.say({ method: "notifications/initialized" });
    claude.say({ method: "ide_connected", params: { pid: process.pid } });
    return claude;
  }

  /** The `selection_changed` that came, the oldest first. */
  get selections(): SelectionChanged[] {
    return this.messages.filter((m) => m.method === "selection_changed").map((m) => m.params as SelectionChanged);
  }

  say(message: Message): void {
    this.socket.send(JSON.stringify({ jsonrpc: "2.0", ...message }));
  }

  /** The whole answer to a request; fails when the connection closes without one. */
  async ask(method: string, params?: unknown): Promise<Message> {
    const id = ++this.id;
    const answered = new Promise<Message>((resolve, reject) => {
      this.socket.addEventListener("message", (e) => {
        const message = JSON.parse(String(e.data));
        if (message.id === id && message.method === undefined) resolve(message);
      });
      this.socket.addEventListener("close", () => reject(new Error("closed without an answer")));
    });
    this.say({ id, method, params });
    return answered;
  }

  close(): void {
    this.socket.close();
  }
}
