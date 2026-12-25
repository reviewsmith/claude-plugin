// The WebSocket server on raw sockets, so that every frame is the test's own.
import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import { type AddressInfo, connect, type Socket } from "node:net";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { acceptWebSocket, type WebSocketConnection } from "../plugin/src/websocket.ts";

let server: Server;
let port: number;
let got: string[];
let gone: number;
let connection: WebSocketConnection | null;
let raws: Socket[];

beforeEach(async () => {
  got = [];
  gone = 0;
  connection = null;
  raws = [];
  server = createServer();
  server.on("upgrade", (req, socket, head) => {
    connection = acceptWebSocket(req, socket as Socket, head, {
      text: (text) => got.push(text),
      gone: () => gone++,
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});
afterEach(async () => {
  vi.useRealTimers();
  for (const raw of raws) raw.destroy();
  await new Promise((resolve) => server.close(resolve));
});

type Frame = { op: number; payload: Buffer };

/** The bytes of a client's frame. `first` is its whole first byte. */
function frame(first: number, payload: Buffer | string, masked = true): Buffer {
  const body = Buffer.from(payload as string);
  const mask = randomBytes(4);
  const bit = masked ? 0x80 : 0;
  let head: Buffer;
  if (body.length < 126) head = Buffer.from([first, bit | body.length]);
  else if (body.length < 65536) head = Buffer.from([first, bit | 126, body.length >> 8, body.length & 255]);
  else {
    head = Buffer.alloc(10);
    head[0] = first;
    head[1] = bit | 127;
    head.writeBigUInt64BE(BigInt(body.length), 2);
  }
  if (!masked) return Buffer.concat([head, body]);
  return Buffer.concat([head, mask, body.map((byte, i) => byte ^ (mask[i & 3] as number))]);
}

/** Opens a connection; `with_` goes out in the same write as the handshake. */
async function open(with_: Buffer = Buffer.alloc(0), headers = "Sec-WebSocket-Protocol: other, mcp\r\n") {
  const raw = connect({ port, host: "127.0.0.1", allowHalfOpen: true });
  raws.push(raw);
  raw.on("error", () => undefined);
  let bytes = Buffer.alloc(0);
  let ended = false;
  raw.on("data", (chunk) => {
    bytes = Buffer.concat([bytes, chunk]);
  });
  raw.on("end", () => {
    ended = true;
  });
  raw.write(
    Buffer.concat([
      Buffer.from(
        `GET / HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n` +
          `Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n${headers}\r\n`,
      ),
      with_,
    ]),
  );
  await vi.waitFor(() => expect(bytes.includes("\r\n\r\n")).toBe(true), { timeout: 10_000 });
  const at = bytes.indexOf("\r\n\r\n") + 4;
  const answer = bytes.subarray(0, at).toString();
  bytes = bytes.subarray(at);
  /** The whole frames that came. */
  const frames = (): Frame[] => {
    const all: Frame[] = [];
    for (let i = 0; i + 2 <= bytes.length; ) {
      const first = bytes[i] as number;
      expect(first & 0xf0).toBe(0x80);
      let size = bytes[i + 1] as number;
      i += 2;
      if (size === 126) {
        size = bytes.readUInt16BE(i);
        i += 2;
      } else if (size === 127) {
        size = Number(bytes.readBigUInt64BE(i));
        i += 8;
      }
      if (i + size > bytes.length) break;
      all.push({ op: first & 15, payload: bytes.subarray(i, i + size) });
      i += size;
    }
    return all;
  };
  /** The code of the server's close frame, once it also ended the stream. */
  const closeCode = async () => {
    await vi.waitFor(() => expect(ended).toBe(true), { timeout: 10_000 });
    const last = frames().at(-1);
    expect(last?.op).toBe(8);
    return last?.payload.length ? last.payload.readUInt16BE(0) : null;
  };
  return { raw, answer, frames, closeCode };
}

it("shakes hands as the standard says and echoes only the subprotocol mcp", async () => {
  const client = await open();
  expect(client.answer).toMatch(/^HTTP\/1\.1 101 /);
  // The standard's own example.
  expect(client.answer).toContain("Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=\r\n");
  expect(client.answer).toContain("Sec-WebSocket-Protocol: mcp\r\n");
  expect((await open(undefined, "")).answer).not.toContain("Sec-WebSocket-Protocol");
});

it.each([125, 126, 65_535, 65_536, 70_000, 1024 * 1024])("carries a message of %i bytes both ways", async (size) => {
  const client = await open();
  const text = "x".repeat(size);
  client.raw.write(frame(0x81, text));
  await vi.waitFor(() => expect(got).toHaveLength(1), { timeout: 10_000 });
  expect(got[0] === text).toBe(true);
  connection?.send(text);
  await vi.waitFor(() => expect(client.frames()).toHaveLength(1), { timeout: 10_000 });
  expect(client.frames()[0]?.payload.toString() === text).toBe(true);
});

it("reads frames cut anywhere, several in one piece, and one that comes with the handshake", async () => {
  const client = await open(frame(0x81, "first"));
  const bytes = Buffer.concat([frame(0x81, "zażółć"), frame(0x81, "y".repeat(200)), frame(0x81, "")]);
  client.raw.setNoDelay(true);
  for (const byte of bytes) {
    client.raw.write(Buffer.from([byte]));
    await new Promise((resolve) => setImmediate(resolve));
  }
  client.raw.write(Buffer.concat([frame(0x81, "a"), frame(0x81, "b")]));
  await vi.waitFor(() => expect(got).toEqual(["first", "zażółć", "y".repeat(200), "", "a", "b"]), { timeout: 10_000 });
});

it("puts a message in fragments together, also with a ping between them and a letter cut in two", async () => {
  const client = await open();
  const word = Buffer.from("ż");
  client.raw.write(
    Buffer.concat([
      frame(0x01, Buffer.concat([Buffer.from("a"), word.subarray(0, 1)])),
      frame(0x89, "are you there"),
      frame(0x00, word.subarray(1)),
      frame(0x80, "b"),
    ]),
  );
  await vi.waitFor(() => expect(got).toEqual(["ażb"]), { timeout: 10_000 });
  expect(client.frames().map((f) => [f.op, f.payload.toString()])).toEqual([[10, "are you there"]]);
});

it("answers a close with its code, and ends", async () => {
  const client = await open();
  client.raw.write(Buffer.concat([frame(0x88, Buffer.from([0x03, 0xe9])), frame(0x81, "after")]));
  expect(await client.closeCode()).toBe(1001);
  expect(got).toEqual([]);
  expect(gone).toBe(1);
  const bare = await open();
  bare.raw.write(frame(0x88, ""));
  expect(await bare.closeCode()).toBeNull();
});

const huge = Buffer.alloc(14);
huge.writeUInt16BE(0x81ff);
huge.writeBigUInt64BE(1024n * 1024n + 1n, 2);
const endless = Buffer.from(huge);
endless.fill(0xff, 2, 10);
const long = Buffer.from([0x81, 0xfe, 0, 5, 0, 0, 0, 0, 1, 1, 1, 1, 1]);

it.each<[string, Buffer, number]>([
  ["an unmasked frame", frame(0x81, "hello", false), 1002],
  ["a reserved bit", frame(0xc1, "hello"), 1002],
  ["an unknown opcode", frame(0x83, "hello"), 1002],
  ["an unknown control opcode", frame(0x8b, "hello"), 1002],
  ["a ping in fragments", frame(0x09, "hello"), 1002],
  ["a ping over 125 bytes", frame(0x89, "x".repeat(126)), 1002],
  ["a continuation of nothing", frame(0x80, "hello"), 1002],
  ["a new message inside another", Buffer.concat([frame(0x01, "a"), frame(0x81, "b")]), 1002],
  ["a length written longer than needed", long, 1002],
  ["a length with its top bit set", endless, 1002],
  ["a close of one byte", frame(0x88, "x"), 1002],
  ["a close with a code nobody may send", frame(0x88, Buffer.from([0x03, 0xed])), 1002],
  ["a close whose reason is no UTF-8", frame(0x88, Buffer.from([0x03, 0xe8, 0xff])), 1007],
  ["bad UTF-8", frame(0x81, Buffer.from([0xc3, 0x28])), 1007],
  ["binary data", frame(0x82, "hello"), 1003],
  ["a frame over 1 MiB, before its bytes come", huge, 1009],
  [
    "fragments over 1 MiB together",
    Buffer.concat([frame(0x01, "x".repeat(600_000)), frame(0x80, "x".repeat(600_000))]),
    1009,
  ],
])("closes the connection on %s", async (_what, bytes, code) => {
  const client = await open();
  client.raw.write(Buffer.concat([bytes, frame(0x81, "after")]));
  expect(await client.closeCode()).toBe(code);
  expect(got).toEqual([]);
  expect(gone).toBe(1);
});

it("sends nothing after its close, and lets go of a client that does not answer it", async () => {
  const client = await open();
  connection?.close(1000);
  connection?.close(1001);
  connection?.send("after");
  expect(gone).toBe(1);
  expect(await client.closeCode()).toBe(1000);
  expect(client.frames()).toHaveLength(1);
  // The client keeps its half open.
  await vi.waitFor(async () => {
    const open = await new Promise<number>((resolve) => server.getConnections((_e, n) => resolve(n)));
    expect(open).toBe(0);
  });
});

it("drops a client that stops reading instead of keeping what it did not take", async () => {
  const client = await open();
  client.raw.pause();
  const text = "x".repeat(100_000);
  for (let i = 0; i < 1000 && gone === 0; i++) {
    connection?.send(text);
    await new Promise((resolve) => setImmediate(resolve));
  }
  expect(gone).toBe(1);
});

it("drops a client that answers no ping, and keeps one that does", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const client = await open();
  const pings = () => client.frames().filter((f) => f.op === 9).length;
  for (let i = 1; i <= 4; i++) {
    vi.advanceTimersByTime(30_000);
    await vi.waitFor(() => expect(pings()).toBe(i), { timeout: 10_000 });
    client.raw.write(Buffer.concat([frame(0x8a, ""), frame(0x81, `${i}`)]));
    await vi.waitFor(() => expect(got).toHaveLength(i), { timeout: 10_000 });
  }
  expect(gone).toBe(0);
  // One unanswered ping may be the computer waking up.
  vi.advanceTimersByTime(60_000);
  expect(gone).toBe(0);
  vi.advanceTimersByTime(30_000);
  expect(gone).toBe(1);
  expect(vi.getTimerCount()).toBe(0);
});

it("counts a client that vanished as gone", async () => {
  const client = await open();
  client.raw.resetAndDestroy();
  await vi.waitFor(() => expect(gone).toBe(1), { timeout: 10_000 });
  await open();
  raws.at(-1)?.end();
  await vi.waitFor(() => expect(gone).toBe(2), { timeout: 10_000 });
});

it.each([
  ["another version", "13", "8", 426],
  ["a broken key", "dGhlIHNhbXBsZSBub25jZQ==", "short", 400],
])("refuses a handshake with %s", async (_what, from, to, status) => {
  const raw = connect(port, "127.0.0.1");
  raws.push(raw);
  let answer = "";
  raw.on("data", (chunk) => {
    answer += chunk;
  });
  raw.write(
    (
      "GET / HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\n" +
      "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n"
    ).replace(from, to),
  );
  await vi.waitFor(() => expect(answer).toMatch(new RegExp(`^HTTP/1.1 ${status} `)), { timeout: 10_000 });
  expect(connection).toBeNull();
});
