// The server's side of a WebSocket (RFC 6455), as much as Claude Code's editor connection needs: text messages,
// no extension. Who may connect is the caller's to check first.
import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Socket } from "node:net";

/** A longer message, in one frame or several, closes the connection; so does more than this unsent. */
const MAX_BYTES = 1024 * 1024;
/** A ping goes out this often; a client that sent nothing in `MAX_SILENT` of these is gone. */
const PING_MS = 30_000;
/** Two, as the first may only have been the computer waking up. */
const MAX_SILENT = 2;
/** How long a client may take to end its side. */
const END_MS = 1000;

const CONTINUATION = 0;
const TEXT = 1;
const BINARY = 2;
const CLOSE = 8;
const PING = 9;
const PONG = 10;

const REASONS: Record<number, string> = {
  400: "Bad Request",
  401: "Unauthorized",
  403: "Forbidden",
  426: "Upgrade Required",
  503: "Service Unavailable",
};

export type WebSocketEvents = {
  text(text: string): void;
  /** Once, when the connection is no longer in use: closed by either side, broken or silent. */
  gone(): void;
};

/** Answers a handshake with `status` and ends the connection. */
export function refuse(socket: Socket, status: number, header = ""): void {
  // Nobody else listens once the HTTP server has given the socket away.
  socket.on("error", () => undefined);
  socket.write(`HTTP/1.1 ${status} ${REASONS[status]}\r\n${header}Connection: close\r\nContent-Length: 0\r\n\r\n`);
  endSoon(socket);
}

/** Ends our side once all is written, and the whole socket when the client does not end its own in time. */
function endSoon(socket: Socket): void {
  const timer = setTimeout(() => socket.destroy(), END_MS);
  socket.once("close", () => clearTimeout(timer));
  socket.end();
  // Unread bytes would hold back the client's end.
  socket.resume();
}

/** Completes the handshake of `req`; null when it is none, which is then refused. `head` came with it. */
export function acceptWebSocket(
  req: IncomingMessage,
  socket: Socket,
  head: Buffer,
  events: WebSocketEvents,
): WebSocketConnection | null {
  const key = req.headers["sec-websocket-key"] ?? "";
  if (req.method !== "GET" || req.headers.upgrade?.toLowerCase() !== "websocket" || !/^[\w+/]{22}==$/.test(key)) {
    refuse(socket, 400);
    return null;
  }
  if (req.headers["sec-websocket-version"] !== "13") {
    refuse(socket, 426, "Sec-WebSocket-Version: 13\r\n");
    return null;
  }
  const accept = createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
  const offered = (req.headers["sec-websocket-protocol"] ?? "").split(",").map((name) => name.trim());
  socket.write(
    `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n` +
      `${offered.includes("mcp") ? "Sec-WebSocket-Protocol: mcp\r\n" : ""}\r\n`,
  );
  return new WebSocketConnection(socket, head, events);
}

/** What the standard gives a close: its code. */
class Broken extends Error {
  readonly code: number;
  constructor(code: number) {
    super("broken WebSocket frame");
    this.code = code;
  }
}

export class WebSocketConnection {
  private readonly socket: Socket;
  private readonly events: WebSocketEvents;
  private readonly pinging: NodeJS.Timeout;
  private open = true;
  /** The pings since the client last sent something. */
  private silent = 0;
  /** What came and is not read yet, and how much of it the next step needs. */
  private pieces: Buffer[] = [];
  private size = 0;
  private needed = 2;
  /** The message whose fragments are coming, else null. */
  private message: Buffer[] | null = null;
  private messageSize = 0;

  constructor(socket: Socket, head: Buffer, events: WebSocketEvents) {
    this.socket = socket;
    this.events = events;
    socket.setTimeout(0);
    socket.setNoDelay(true);
    this.pinging = setInterval(() => this.ping(), PING_MS);
    socket.on("error", () => this.drop());
    socket.on("close", () => this.drop());
    socket.on("end", () => this.drop());
    // Those that came with the handshake first, but not before the caller has this connection.
    if (head.length > 0) socket.unshift(head);
    socket.on("data", (bytes: Buffer) => this.take(bytes));
  }

  send(text: string): void {
    this.write(TEXT, Buffer.from(text));
  }

  /** Says goodbye with `code` (none: an empty close) and ends the connection. */
  close(code: number | null): void {
    if (!this.open) return;
    const payload = Buffer.alloc(code === null ? 0 : 2);
    if (code !== null) payload.writeUInt16BE(code);
    this.write(CLOSE, payload);
    if (this.leave()) endSoon(this.socket);
  }

  /** Ends it without a word: nobody is there to read one. */
  private drop(): void {
    this.leave();
    this.socket.destroy();
  }

  /** False when it was over already. */
  private leave(): boolean {
    if (!this.open) return false;
    this.open = false;
    clearInterval(this.pinging);
    this.pieces = [];
    this.message = null;
    this.events.gone();
    return true;
  }

  private ping(): void {
    if (this.silent >= MAX_SILENT) {
      this.drop();
      return;
    }
    this.silent++;
    this.write(PING, Buffer.alloc(0));
  }

  private write(op: number, payload: Buffer): void {
    if (!this.open) return;
    const size = payload.length;
    let head: Buffer;
    if (size < 126) {
      head = Buffer.from([0x80 | op, size]);
    } else if (size < 65_536) {
      head = Buffer.from([0x80 | op, 126, size >> 8, size & 255]);
    } else {
      head = Buffer.alloc(10);
      head[0] = 0x80 | op;
      head[1] = 127;
      head.writeBigUInt64BE(BigInt(size), 2);
    }
    this.socket.write(Buffer.concat([head, payload]));
    // A client that does not read: what it leaves would pile up here.
    if (this.socket.writableLength > MAX_BYTES + 1024) this.drop();
  }

  private take(bytes: Buffer): void {
    if (!this.open) return;
    this.silent = 0;
    this.pieces.push(bytes);
    this.size += bytes.length;
    // Joined only when there is enough, so a long frame in many pieces is copied once.
    if (this.size < this.needed) return;
    let rest: Buffer = Buffer.concat(this.pieces);
    try {
      while (this.open) {
        const used = this.read(rest);
        if (used === 0) break;
        rest = rest.subarray(used);
        this.needed = 2;
      }
    } catch (e) {
      if (!(e instanceof Broken)) throw e;
      this.close(e.code);
    }
    this.pieces = this.open ? [rest] : [];
    this.size = rest.length;
  }

  /** Reads one frame from the start of `bytes`: its size, or 0 and `needed` set when it is not all there. */
  private read(bytes: Buffer): number {
    const wants = (size: number) => {
      this.needed = size;
      return bytes.length < size;
    };
    if (wants(2)) return 0;
    const first = bytes.readUInt8(0);
    const second = bytes.readUInt8(1);
    const last = (first & 0x80) !== 0;
    const op = first & 15;
    // The reserved bits are for extensions, and none was agreed on.
    if ((first & 0x70) !== 0 || (second & 0x80) === 0) throw new Broken(1002);
    if (op > PONG || (op > BINARY && op < CLOSE)) throw new Broken(1002);
    let size = second & 127;
    if (op >= CLOSE && (!last || size > 125)) throw new Broken(1002);
    let at = 2;
    if (size === 126) {
      if (wants(4)) return 0;
      size = bytes.readUInt16BE(2);
      at = 4;
      if (size < 126) throw new Broken(1002);
    } else if (size === 127) {
      if (wants(10)) return 0;
      const long = bytes.readBigUInt64BE(2);
      at = 10;
      if (long < 65_536n || long >= 1n << 63n) throw new Broken(1002);
      if (long > BigInt(MAX_BYTES)) throw new Broken(1009);
      size = Number(long);
    }
    if (op < CLOSE) {
      if ((op === CONTINUATION) !== (this.message !== null)) throw new Broken(1002);
      if (op === BINARY) throw new Broken(1003);
      if (this.messageSize + size > MAX_BYTES) throw new Broken(1009);
    }
    if (wants(at + 4 + size)) return 0;
    const payload = Buffer.from(bytes.subarray(at + 4, at + 4 + size));
    for (let i = 0; i < size; i++) payload[i] = (payload[i] as number) ^ (bytes[at + (i & 3)] as number);
    this.frame(op, last, payload);
    return at + 4 + size;
  }

  private frame(op: number, last: boolean, payload: Buffer): void {
    if (op === PING) this.write(PONG, payload);
    if (op === CLOSE) this.close(codeIn(payload));
    if (op >= CLOSE) return;
    this.message ??= [];
    if (payload.length > 0) this.message.push(payload);
    this.messageSize += payload.length;
    if (!last) return;
    const whole = Buffer.concat(this.message);
    this.message = null;
    this.messageSize = 0;
    this.events.text(textOf(whole));
  }
}

/** The code of a client's close, which is sent back; null when it gave none. */
function codeIn(payload: Buffer): number | null {
  if (payload.length === 0) return null;
  if (payload.length === 1) throw new Broken(1002);
  const code = payload.readUInt16BE(0);
  const known = (code >= 1000 && code <= 1003) || (code >= 1007 && code <= 1014) || (code >= 3000 && code <= 4999);
  if (!known) throw new Broken(1002);
  textOf(payload.subarray(2));
  return code;
}

function textOf(bytes: Buffer): string {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new Broken(1007);
  }
}
