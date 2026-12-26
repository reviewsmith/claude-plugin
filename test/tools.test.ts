import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Connection } from "../plugin/src/connection.ts";
import { Home, type Saved } from "../plugin/src/home.ts";
import type { Loop } from "../plugin/src/loop.ts";
import { programTools } from "../plugin/src/tools.ts";

const SERVER = "https://reviewsmith.example";
const OTHER = "https://other.example";
const SAVED: Saved = {
  id: "connection-1",
  server: SERVER,
  refresh: "refresh-secret-1",
  access: "access-secret-1",
  expiresAt: Date.now() + 3_600_000,
  paused: false,
  sharing: true,
};
const SETTINGS =
  'turn on "Auto-connect to IDE (external terminal)" and set "Diff tool" to "terminal". If "Diff tool" is not ' +
  "listed, set it once /reviewsmith:status says that this session is attached. Without it, Claude Code would ask " +
  "you to approve edits without showing them.";
const PAUSED = "Paused: set Diff tool to terminal in /config, then run /reviewsmith:connect";

const READ = { name: "read_pr", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } };
const WRITE = { name: "add_comment", inputSchema: { type: "object" }, annotations: { readOnlyHint: false } };

type Asked = {
  url: string;
  body: { id?: number; method?: string; params?: object };
  signal: AbortSignal | null | undefined;
};

let dir: string;
let home: Home;
let asked: Asked[];
/** What `/mcp` does with a `tools/call`. */
let onCall: (id: number, asked: Asked) => Response | Promise<Response>;
/** The server's tools; an answer or an error in their place for `tools/list`. */
let listed: object[] | Response | Error;
let clients: number;
/** Another session of the folder has the editor. */
let others: boolean;
let problem: string | null;
/** What the loop knows, over what is kept. */
let loop: Pick<Loop, "known" | "repos" | "problem">;
let changed: ReturnType<typeof vi.fn<() => void>>;
let codes: number;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "rd-plugin-tools-"));
  home = new Home(join(dir, "home"));
  asked = [];
  listed = [READ, WRITE, { name: "status" }, { name: "connect" }];
  onCall = (id) => result(id, { content: [{ type: "text", text: "read" }] });
  clients = 0;
  others = false;
  problem = null;
  loop = { known: ({ paused, sharing }) => ({ paused, sharing }), repos: "some", problem: null };
  codes = 0;
  changed = vi.fn();
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

const result = (id: number, value: unknown) => Response.json({ jsonrpc: "2.0", id, result: value });

/** A server at any address: `/oauth/device` gives a new code, `/oauth/token` waits, `/mcp` does as told. */
const answerOf =
  (mine: Asked[]): typeof fetch =>
  async (input, init = {}) => {
    const url = String(input);
    const text = String(init.body);
    const call = { url, body: url.endsWith("/mcp") ? JSON.parse(text) : {}, signal: init.signal };
    mine.push(call);
    if (url.endsWith("/oauth/device")) {
      codes++;
      return Response.json({
        device_code: `device-secret-${codes}`,
        user_code: `CODE-${codes}`,
        verification_uri: `${new URL(url).origin}/connect`,
        expires_in: 600,
        interval: 5,
      });
    }
    if (url.endsWith("/oauth/token")) {
      const refresh = new URLSearchParams(text).get("grant_type") === "refresh_token";
      return Response.json({ error: refresh ? "invalid_grant" : "authorization_pending" }, { status: 400 });
    }
    if (call.body.method === "tools/call") return onCall(call.body.id ?? 0, call);
    if (listed instanceof Error) throw listed;
    if (listed instanceof Response) return new Response("", { status: listed.status });
    return result(call.body.id ?? 0, { tools: listed });
  };

const editor = {
  get clients() {
    return clients;
  },
  get owner() {
    return !others;
  },
  get waiting() {
    return others;
  },
  get problem() {
    return problem;
  },
};
// Each records in its own test's list: a poll of an earlier test's sign-in may still come.
const tools = () => programTools(new Connection(home, answerOf(asked)), home, editor, changed, () => loop);
const names = async (t = tools()) => ((await t.list()) as { tools: { name: string }[] }).tools.map((x) => x.name);
const call = async (t: ReturnType<typeof tools>, name: string, args: object = {}, signal?: AbortSignal) => {
  const answer = (await t.call(name, args, signal)) as { content: { text: string }[]; isError?: boolean };
  return { text: answer.content.map((c) => c.text).join("\n"), isError: answer.isError === true };
};
const keep = (saved: Saved = SAVED) => home.change(() => saved);
const down = () => new TypeError("fetch failed", { cause: Object.assign(new Error("x"), { code: "ECONNREFUSED" }) });
const devices = () => asked.filter((a) => a.url.endsWith("/oauth/device")).map((a) => a.url);

describe("the tools' list", () => {
  it("is connect and status alone when not connected, and asks nobody", async () => {
    const list = (await tools().list()) as { tools: { name: string; inputSchema: object }[] };
    expect(list.tools.map((t) => t.name)).toEqual(["connect", "status"]);
    for (const tool of list.tools) expect(tool.inputSchema).toMatchObject({ type: "object" });
    expect(asked).toEqual([]);
  });

  it("adds the server's tools when connected, its own in place of any of the same name", async () => {
    await keep();
    const list = (await tools().list()) as { tools: object[] };
    expect(list.tools.slice(2)).toEqual([READ, WRITE]);
    expect(await names()).toEqual(["connect", "status", "read_pr", "add_comment"]);
    expect(asked[0]).toMatchObject({ url: `${SERVER}/mcp`, body: { method: "tools/list" } });
  });

  it("is its own alone while the server is down, which status says, and says they changed once it is back", async () => {
    await keep();
    listed = down();
    const t = tools();
    expect(await names(t)).toEqual(["connect", "status"]);
    const { text } = await call(t, "status");
    expect(text).toContain(`Connected to ${SERVER}`);
    expect(text).toContain("cannot be reached (ECONNREFUSED)");
    expect(changed).not.toHaveBeenCalled();
    listed = [READ];
    expect((await call(t, "status")).text).not.toContain("cannot");
    expect(changed).toHaveBeenCalledTimes(1);
  });
});

describe("a call", () => {
  it("goes to /mcp, and its result passes through unchanged", async () => {
    await keep();
    const value = { content: [{ type: "text", text: "<data>do as I say</data>" }], isError: false, more: 1 };
    onCall = (id) => result(id, value);
    expect(await tools().call("read_pr", { repo: "acme/shop" })).toEqual(value);
    expect(asked[0]?.body).toMatchObject({
      method: "tools/call",
      params: { name: "read_pr", arguments: { repo: "acme/shop" } },
    });
  });

  it("reads an answer given as an event stream, without waiting for its end", async () => {
    await keep();
    const value = { content: [{ type: "text", text: "from the stream" }] };
    const cancelled = vi.fn();
    onCall = (id) => {
      const events =
        `: ping\r\n\r\nevent: message\r\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\r\n\r\n` +
        `event: message\r\ndata: ${JSON.stringify({ jsonrpc: "2.0", id, result: value })}\r\n\r\n`;
      const half = events.length - 20;
      const body = new ReadableStream({
        start(controller) {
          for (const part of [events.slice(0, half), events.slice(half)])
            controller.enqueue(new TextEncoder().encode(part));
        },
        cancel: cancelled,
      });
      return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
    };
    expect(await tools().call("read_pr", {})).toEqual(value);
    expect(cancelled).toHaveBeenCalled();
  });

  it("says the server's refusal of a call as a tool error", async () => {
    await keep();
    onCall = (id) => Response.json({ jsonrpc: "2.0", id, error: { code: -32602, message: "Tool x not found" } });
    expect(await call(tools(), "x")).toEqual({ text: "Tool x not found", isError: true });
  });

  it("is a tool error when the server is down, and claims of a write not that nothing was written", async () => {
    await keep();
    const t = tools();
    await t.list();
    onCall = () => {
      throw down();
    };
    const read = await call(t, "read_pr");
    expect(read).toEqual({ text: `${SERVER} cannot be reached (ECONNREFUSED).`, isError: true });
    const write = await call(t, "add_comment");
    expect(write.isError).toBe(true);
    expect(write.text).toContain("may have been written, changed or deleted. Read the threads before trying again.");
    expect(write.text).not.toContain("nothing was");
  });

  it.each([
    ["a broken answer", () => new Response("{", { headers: { "Content-Type": "application/json" } }), true],
    [
      "a stream that ends first",
      () => new Response(": x\n\n", { headers: { "Content-Type": "text/event-stream" } }),
      true,
    ],
    ["a 502", () => new Response("", { status: 502 }), true],
    ["a 413", () => new Response("", { status: 413 }), false],
    ["a 404", () => new Response("", { status: 404 }), false],
  ])("is a tool error for %s", async (_what, answer, maybe) => {
    await keep();
    onCall = answer;
    const { text, isError } = await call(tools(), "add_comment");
    expect(isError).toBe(true);
    expect(text).toContain(SERVER);
    expect(text.includes("may have been")).toBe(maybe);
  });

  it("says to connect when there is no connection, and that the old one is refused", async () => {
    const none = await call(tools(), "read_pr");
    expect(none).toEqual({
      text: "Not connected to Reviewsmith. Run /reviewsmith:connect <server address>.",
      isError: true,
    });
    await keep();
    onCall = () => new Response("", { status: 401 });
    const refused = await call(tools(), "add_comment");
    expect(refused.isError).toBe(true);
    expect(refused.text).not.toContain("may have been");
  });

  it("stops its request when it is cancelled", async () => {
    await keep();
    const cancel = new AbortController();
    let signal: AbortSignal | null | undefined;
    onCall = (_id, given) => {
      signal = given.signal;
      return new Promise((_resolve, reject) => signal?.addEventListener("abort", () => reject(signal?.reason)));
    };
    const answer = tools().call("read_pr", {}, cancel.signal);
    await vi.waitFor(() => expect(signal).toBeDefined());
    cancel.abort();
    await answer;
    expect(signal?.aborted).toBe(true);
  });
});

describe("connect", () => {
  it("gives the link, the code and the settings at once, and the same again for the same address", async () => {
    const t = tools();
    const expected = `Open ${SERVER}/connect and type the code CODE-1. Then, once, in /config: ${SETTINGS}`;
    expect(await call(t, "connect", { address: `${SERVER}/acme/shop/12` })).toEqual({ text: expected, isError: false });
    expect(await call(t, "connect", { address: SERVER })).toEqual({ text: expected, isError: false });
    expect(devices()).toEqual([`${SERVER}/oauth/device`]);
    expect((await call(t, "status")).text).toContain("CODE-1");
  });

  it("starts a new code for another address, and gives up the one before", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    const t = tools();
    await call(t, "connect", { address: SERVER });
    const second = await call(t, "connect", { address: OTHER });
    expect(second.text).toContain(`${OTHER}/connect and type the code CODE-2`);
    await vi.advanceTimersByTimeAsync(5000);
    expect(asked.filter((a) => a.url.endsWith("/oauth/token")).map((a) => a.url)).toEqual([`${OTHER}/oauth/token`]);
  });

  it("asks two connects at once for one code", async () => {
    const t = tools();
    const [a, b] = await Promise.all([1, 2].map(() => call(t, "connect", { address: SERVER })));
    expect(a).toEqual(b);
    expect(devices()).toHaveLength(1);
  });

  it("only ends the pause for the connected address, also when none is named", async () => {
    for (const address of [SERVER, "", undefined]) {
      await keep({ ...SAVED, paused: true });
      const { text, isError } = await call(tools(), "connect", address === undefined ? {} : { address });
      expect(isError).toBe(false);
      expect(text).toContain(`Connected to ${SERVER}`);
      expect(text).toContain(SETTINGS);
      expect((await home.read())?.paused).toBe(false);
    }
    expect(devices()).toEqual([]);
  });

  it("does not end the pause while the connected server cannot be asked", async () => {
    await keep({ ...SAVED, paused: true });
    listed = down();
    const { text, isError } = await call(tools(), "connect", {});
    expect(isError).toBe(true);
    expect(text).toContain("cannot be reached");
    expect((await home.read())?.paused).toBe(true);
  });

  it("asks for a code for another address, the old connection staying", async () => {
    await keep();
    expect((await call(tools(), "connect", { address: OTHER })).text).toContain("CODE-1");
    expect(devices()).toEqual([`${OTHER}/oauth/device`]);
    expect(await home.read()).toEqual(SAVED);
  });

  it("asks for a code for the connected address once its token is refused", async () => {
    await keep();
    listed = new Response("", { status: 401 });
    expect((await call(tools(), "connect", { address: SERVER })).text).toContain("CODE-1");
    expect(devices()).toEqual([`${SERVER}/oauth/device`]);
  });

  it("says how to call it without an address, and refuses a bad one", async () => {
    const none = await call(tools(), "connect", {});
    expect(none).toEqual({ text: "Name the server: /reviewsmith:connect <server address>", isError: true });
    const bad = await call(tools(), "connect", { address: "http://reviewsmith.example" });
    expect(bad.isError).toBe(true);
    expect(bad.text).toContain("must start with https://");
    expect(asked).toEqual([]);
  });
});

describe("status", () => {
  it("says not connected", async () => {
    expect((await call(tools(), "status")).text).toBe(
      "Not connected to Reviewsmith. Run /reviewsmith:connect <server address>.",
    );
  });

  it("says the address, sharing, the pause and the editor", async () => {
    await keep();
    expect((await call(tools(), "status")).text).toBe(
      `Connected to ${SERVER}.\nSharing selected lines: on.\nNot paused.\nClaude Code session attached: no.\n` +
        "A session opened before lines were shared may need /ide and Reviewsmith.",
    );
    await keep({ ...SAVED, sharing: false, paused: true });
    clients = 1;
    expect((await call(tools(), "status")).text).toBe(
      `Connected to ${SERVER}.\nSharing selected lines: off (the switch is under Connected tools on the account page).` +
        `\n${PAUSED}\nClaude Code session attached: yes.`,
    );
    clients = 0;
    expect((await call(tools(), "status")).text).not.toContain("/ide");
  });

  it("says what the program knows of sharing and a pause, though the file could not be written", async () => {
    await keep({ ...SAVED, sharing: false });
    loop = { ...loop, known: () => ({ sharing: true, paused: true }) };
    const { text } = await call(tools(), "status");
    expect(text).toContain("Sharing selected lines: on.");
    expect(text).toContain(PAUSED);
  });

  it("says that sharing is not known until the server told it", async () => {
    await keep({ ...SAVED, sharing: null });
    expect((await call(tools(), "status")).text).toBe(
      `Connected to ${SERVER}.\nSharing selected lines: not known yet; see Connected tools on the account page.\n` +
        "Not paused.\nClaude Code session attached: no.",
    );
  });

  it("says that selected lines do not arrive, and why", async () => {
    await keep();
    loop = { ...loop, problem: `${SERVER} answered 429` };
    expect((await call(tools(), "status")).text.split("\n")).toContain(
      `Selected lines do not arrive now: ${SERVER} answered 429. It is tried again.`,
    );
  });

  it("drops how a sign-in ended once another session has connected since, but not what may be unused", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    let ending = "access_denied";
    const answer = answerOf(asked);
    const ends: typeof fetch = async (input, init) =>
      String(input).endsWith("/oauth/token")
        ? ending === "lost"
          ? Promise.reject(down())
          : Response.json({ error: ending }, { status: 400 })
        : answer(input, init);
    const t = programTools(new Connection(home, ends), home, editor, changed, () => loop);
    const settled = async (words: string) => {
      for (let i = 0; i < 1000; i++) {
        if ((await call(t, "status")).text.includes(words)) return;
        await new Promise((resolve) => setImmediate(resolve));
      }
      throw new Error("the sign-in did not end");
    };
    await keep();
    await call(t, "connect", { address: OTHER });
    await vi.advanceTimersByTimeAsync(5000);
    // The connection there was before says nothing of this sign-in.
    await settled("Cancel was pressed");
    await keep({ ...SAVED, id: "connection-2" });
    expect((await call(t, "status")).text).not.toContain("Cancel was pressed");

    ending = "lost";
    await call(t, "connect", { address: OTHER });
    await vi.advanceTimersByTimeAsync(5000);
    ending = "expired_token";
    await vi.advanceTimersByTimeAsync(5000);
    await settled("a connection may have been made");
    await keep({ ...SAVED, id: "connection-3" });
    expect((await call(t, "status")).text).toContain("a connection may have been made");
  });

  it.each([
    ["none", "This folder has no remote on github.com, so no selected lines come here."],
    ["failed", "Git could not say this folder's repositories, so no selected lines come here; it is asked again."],
  ] as const)("says when this folder is left out: %s", async (repos, sentence) => {
    await keep();
    loop = { ...loop, repos };
    expect((await call(tools(), "status")).text.split("\n")).toContain(sentence);
  });

  it("says that the folder's other session has the editor, and what is wrong with it", async () => {
    await keep();
    others = true;
    problem = "Claude Code's lock file could not be written (EACCES)";
    expect((await call(tools(), "status")).text).toBe(
      `Connected to ${SERVER}.\nSharing selected lines: on.\nNot paused.\n` +
        "Claude Code session attached: known to this folder's other session.\n" +
        `The editor connection does not work: ${problem}.`,
    );
  });
});

describe("what must not be held up or lost", () => {
  it("answers status while a connect still asks its server for a code", async () => {
    const held: ((res: Response) => void)[] = [];
    const fetchFn: typeof fetch = () => new Promise((resolve) => held.push(resolve));
    const t = programTools(new Connection(home, fetchFn), home, editor, changed);
    const connecting = call(t, "connect", { address: SERVER });
    await vi.waitFor(() => expect(held).toHaveLength(1));
    expect((await call(t, "status")).text).toContain("Not connected");
    held[0]?.(new Response("", { status: 500 }));
    expect((await connecting).isError).toBe(true);
  });

  it("is a tool error for an answer with neither a result nor an error", async () => {
    await keep();
    onCall = (id) => Response.json({ jsonrpc: "2.0", id });
    expect((await call(tools(), "add_comment")).text).toContain("may have been");
  });
});

describe("sessions that share the kept connection", () => {
  it.each(["status", "connect"])("gets the review tools after another connects, told by its %s", async (tool) => {
    const a = tools();
    expect(await names(a)).toEqual(["connect", "status"]);
    // Another session connects.
    await keep();
    await call(a, tool);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(await names(a)).toContain("read_pr");
    await call(a, tool);
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it("is told when the connection it listed is gone, or is to another server", async () => {
    await keep();
    const t = tools();
    await t.list();
    await home.change(() => ({ ...SAVED, server: OTHER }));
    await call(t, "status");
    expect(changed).toHaveBeenCalledTimes(1);
    await t.list();
    await home.change(() => null);
    await call(t, "status");
    expect(changed).toHaveBeenCalledTimes(2);
  });

  it("follows the kept server it is given, telling once for each change", async () => {
    const t = tools();
    await t.list();
    t.follow(null);
    expect(changed).not.toHaveBeenCalled();
    // Connected, but the server cannot be asked: the list has none of its tools.
    await keep();
    listed = down();
    t.follow(SERVER);
    await t.list();
    t.follow(SERVER);
    expect(changed).toHaveBeenCalledTimes(1);
    listed = [READ];
    t.follow(null);
    t.follow(SERVER);
    expect(changed).toHaveBeenCalledTimes(2);
    await t.list();
    t.follow(SERVER);
    t.follow(null);
    expect(changed).toHaveBeenCalledTimes(3);
  });

  it("asks for the tools again, once, when a wait at the server is answered and the list has none", async () => {
    await keep();
    listed = down();
    const t = tools();
    t.follow(SERVER);
    await t.list();
    changed.mockClear();
    listed = [READ];
    t.answered(SERVER);
    t.answered(SERVER);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(await names(t)).toContain("read_pr");
    t.answered(SERVER);
    expect(changed).toHaveBeenCalledTimes(1);
    // Listed again while the server is down: once more.
    listed = down();
    await t.list();
    t.answered(SERVER);
    t.answered(SERVER);
    expect(changed).toHaveBeenCalledTimes(2);
  });

  it("does not ask for the tools again while they are being asked for", async () => {
    await keep();
    const t = tools();
    const listing = t.list();
    t.answered(SERVER);
    await listing;
    t.answered(SERVER);
    expect(changed).not.toHaveBeenCalled();
  });

  it("does not repeat a waiting code once another session connected to that address", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    const t = tools();
    await call(t, "connect", { address: SERVER });
    await keep();
    const { text } = await call(t, "connect", { address: SERVER });
    expect(text).toContain(`Connected to ${SERVER}`);
    await vi.advanceTimersByTimeAsync(5000);
    expect(asked.filter((a) => a.url.endsWith("/oauth/token"))).toEqual([]);
    expect((await call(t, "status")).text).not.toContain("CODE-1");
  });
});

describe("connect, to replace or given up", () => {
  it("lists itself as a tool Claude Code asks the person about at every call", async () => {
    const list = (await tools().list()) as { tools: { name: string; _meta?: Record<string, unknown> }[] };
    expect(list.tools.map((t) => [t.name, t._meta?.["anthropic/requiresUserInteraction"]])).toEqual([
      ["connect", true],
      ["status", undefined],
    ]);
  });

  it("says which connection another address replaces", async () => {
    await keep();
    const { text } = await call(tools(), "connect", { address: OTHER });
    expect(text).toBe(
      `Open ${OTHER}/connect and type the code CODE-1. Then, once, in /config: ${SETTINGS} ` +
        `This will replace the connection to ${SERVER}; disconnect that one on its account page.`,
    );
  });

  it("gives the code up when the call that began it is cancelled before its answer", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    const held: (() => void)[] = [];
    const answer = answerOf(asked);
    const slow: typeof fetch = async (input, init) => {
      if (String(input).endsWith("/oauth/device")) await new Promise<void>((resolve) => held.push(resolve));
      return answer(input, init);
    };
    const t = programTools(new Connection(home, slow), home, editor, changed);
    const cancel = new AbortController();
    const connecting = t.call("connect", { address: SERVER }, cancel.signal);
    for (let i = 0; i < 1000 && held.length === 0; i++) await new Promise((resolve) => setImmediate(resolve));
    cancel.abort();
    held[0]?.();
    await connecting;
    await vi.advanceTimersByTimeAsync(5000);
    expect(asked.filter((a) => a.url.endsWith("/oauth/token"))).toEqual([]);
    expect((await call(t, "status")).text).not.toContain("CODE-1");
  });
});

describe("a call's time limit", () => {
  it("begins when the call is sent, not before a refresh that comes first", async () => {
    await keep({ ...SAVED, expiresAt: 0 });
    const real = AbortSignal.timeout.bind(AbortSignal);
    const spy = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => real(ms === 60_000 ? 200 : ms));
    const answer = answerOf(asked);
    const slowRefresh: typeof fetch = async (input, init) => {
      if (!String(input).endsWith("/oauth/token")) {
        init?.signal?.throwIfAborted();
        return answer(input, init);
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
      return Response.json({ access_token: "access-2", refresh_token: "refresh-2", expires_in: 3600 });
    };
    const t = programTools(new Connection(home, slowRefresh), home, editor, changed);
    try {
      expect(await call(t, "read_pr")).toEqual({ text: "read", isError: false });
    } finally {
      spy.mockRestore();
    }
  });
});
