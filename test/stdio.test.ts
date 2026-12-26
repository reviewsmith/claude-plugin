import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { type Handlers, serveStdio } from "../plugin/src/stdio.ts";

function started(handlers: Partial<Handlers> = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  let written = "";
  output.on("data", (chunk) => {
    written += chunk;
  });
  const served = serveStdio(
    { list: async () => ({ tools: [] }), call: async () => ({ content: [] }), ...handlers },
    input,
    output,
  );
  const sent = () =>
    written
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line));
  const say = (message: object) => input.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  /** The answers, once there are `n` messages. */
  const answers = async (n: number) => {
    await vi.waitFor(() => expect(sent().length).toBeGreaterThanOrEqual(n));
    return sent();
  };
  return { input, output, served, say, sent, answers };
}

const initialize = (protocolVersion: string) => ({
  id: 1,
  method: "initialize",
  params: { protocolVersion, capabilities: {}, clientInfo: { name: "claude-code", version: "0" } },
});

describe("serveStdio", () => {
  it("answers initialize, ping and an unknown method, and no notification", async () => {
    const { say, answers } = started();
    say(initialize("2025-06-18"));
    say({ method: "notifications/initialized" });
    say({ id: 2, method: "ping" });
    say({ id: "three", method: "resources/list" });
    const [first, ...rest] = await answers(3);
    expect(first).toMatchObject({
      jsonrpc: "2.0",
      id: 1,
      result: {
        protocolVersion: "2025-06-18",
        capabilities: { tools: { listChanged: true } },
        serverInfo: { name: "reviewsmith" },
      },
    });
    expect(rest).toEqual([
      { jsonrpc: "2.0", id: 2, result: {} },
      { jsonrpc: "2.0", id: "three", error: { code: -32601, message: "Method not found" } },
    ]);
  });

  // 2025-03-26 asks a server to take batches.
  it.each(["2099-01-01", "2025-03-26"])("offers its newest protocol version for %s", async (version) => {
    const { say, answers } = started();
    say(initialize(version));
    expect((await answers(1))[0].result.protocolVersion).toBe("2025-11-25");
  });

  it("refuses a message with an id and nothing to do, and takes an answer in silence", async () => {
    const { say, answers } = started();
    say({ id: 4 });
    say({ id: 5, result: {} });
    say({ id: 6, error: { code: 1, message: "x" } });
    say({ id: 7, method: "ping" });
    expect((await answers(2)).map((m) => [m.id, m.error?.code])).toEqual([
      [4, -32600],
      [7, undefined],
    ]);
  });

  it("reads a long line that comes in small pieces", async () => {
    const call = vi.fn(async (_name: string, args: unknown) => ({ length: (args as { a: string }).a.length }));
    const { input, answers } = started({ call });
    const params = { name: "n", arguments: { a: "x".repeat(3_000_000) } };
    const line = `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params })}\n`;
    for (let at = 0; at < line.length; at += 1000) input.write(line.slice(at, at + 1000));
    expect((await answers(1))[0].result).toEqual({ length: 3_000_000 });
  });

  it("refuses a line over 4 MB, once, and reads the next", async () => {
    const call = vi.fn(async () => ({}));
    const { input, say, answers } = started({ call });
    input.write('{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"');
    for (let i = 0; i < 6; i++) input.write("x".repeat(1024 * 1024));
    input.write('"}}\n');
    say({ id: 2, method: "ping" });
    expect(await answers(2)).toEqual([
      { jsonrpc: "2.0", id: null, error: { code: -32600, message: "The message is over 4 MB" } },
      { jsonrpc: "2.0", id: 2, result: {} },
    ]);
    expect(call).not.toHaveBeenCalled();
  });

  it("ends when it is told to", async () => {
    const { served } = started();
    served.close();
    await served.closed;
  });

  it("reads a message split over two chunks, two in one, and text outside ASCII cut inside a letter", async () => {
    const call = vi.fn(async (_name: string, args: unknown) => ({ args }));
    const { input, answers } = started({ call });
    const line = Buffer.from(
      `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "n", arguments: { a: "żółć\u2028x" } } })}\r\n`,
    );
    const cut = line.indexOf(Buffer.from("ż")) + 1;
    input.write(line.subarray(0, cut));
    input.write(line.subarray(cut));
    input.write(`{"jsonrpc":"2.0","id":2,"method":"ping"}\n{"jsonrpc":"2.0","id":3,"method":"ping"}\n`);
    const got = await answers(3);
    expect(got.find((m) => m.id === 1).result).toEqual({ args: { a: "żółć\u2028x" } });
    expect(got.map((m) => m.id).sort()).toEqual([1, 2, 3]);
  });

  it("says what it cannot read", async () => {
    const { input, answers } = started();
    input.write("not json\n[]\n");
    expect((await answers(2)).map((m) => [m.id, m.error.code])).toEqual([
      [null, -32700],
      [null, -32600],
    ]);
  });

  it("answers others while a call is under way", async () => {
    const { say, answers } = started({ call: () => new Promise(() => undefined) });
    say({ id: 1, method: "tools/call", params: { name: "slow" } });
    say({ id: 2, method: "ping" });
    say({ id: 3, method: "tools/list" });
    expect((await answers(2)).map((m) => m.id)).toEqual([2, 3]);
  });

  it("aborts a cancelled call and does not answer it", async () => {
    let signal: AbortSignal | undefined;
    const { say, answers, sent } = started({
      call: (_name, _args, given) => {
        signal = given;
        return new Promise((resolve) => given?.addEventListener("abort", () => resolve({ late: true })));
      },
    });
    say({ id: 7, method: "tools/call", params: { name: "slow" } });
    say({ method: "notifications/cancelled", params: { requestId: 7 } });
    say({ id: 8, method: "ping" });
    await answers(1);
    await vi.waitFor(() => expect(signal?.aborted).toBe(true));
    expect(sent().map((m) => m.id)).toEqual([8]);
  });

  it("says an unforeseen failure by its name alone", async () => {
    const { say, answers } = started({
      call: async () => {
        throw new TypeError("secret /home/x");
      },
    });
    say({ id: 1, method: "tools/call", params: { name: "n" } });
    expect((await answers(1))[0].error).toEqual({ code: -32603, message: "The plugin failed (TypeError)." });
  });

  it("says that the tools changed, once it was asked to initialize", async () => {
    const { say, served, answers, sent } = started();
    served.changed();
    say(initialize("2025-11-25"));
    await answers(1);
    served.changed();
    expect(sent().map((m) => m.method)).toEqual([undefined, "notifications/tools/list_changed"]);
  });

  it("ends when its input ends, aborting what is under way", async () => {
    let signal: AbortSignal | undefined;
    const { say, input, served, sent } = started({
      call: (_name, _args, given) => {
        signal = given;
        return new Promise(() => undefined);
      },
    });
    say({ id: 1, method: "tools/call", params: { name: "slow" } });
    await vi.waitFor(() => expect(signal).toBeDefined());
    input.end();
    await served.closed;
    expect(signal?.aborted).toBe(true);
    served.changed();
    expect(sent()).toEqual([]);
  });

  it("ends when its output breaks", async () => {
    const { output, served } = started();
    output.destroy(Object.assign(new Error("x"), { code: "EPIPE" }));
    await served.closed;
  });
});
