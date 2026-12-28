import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Connection, ConnectionError, NotConnected } from "../plugin/src/connection.ts";
import { Editor, type SharedSelection } from "../plugin/src/editor.ts";
import { Home, HomeError, type Saved } from "../plugin/src/home.ts";
import { type Loop, type LoopOptions, runLoop } from "../plugin/src/loop.ts";
import { GitFailed } from "../plugin/src/repos.ts";
import { programTools } from "../plugin/src/tools.ts";
import { FakeClaude, type Lock, locks } from "./fake-claude-editor.ts";

const SAVED: Saved = {
  id: "connection-1",
  server: "https://reviewsmith.example",
  refresh: "refresh-secret",
  access: "access-secret",
  expiresAt: Date.now() + 24 * 60 * 60_000,
  paused: false,
  sharing: true,
};
const LINES: SharedSelection = { label: "/acme/shop#12 @ feat 71bd025/src/cart.ts", from: 3, to: 4, text: "a\nb" };
const answer = (version: string, selection: SharedSelection | null = null, sharing = true) =>
  Response.json({ version, selection, sharing });
const off = () => answer("off", null, false);
const none = () => answer("none");

type Sent = {
  body: { repos: string[]; seen: string; paused: boolean };
  signal: AbortSignal;
  /** Milliseconds a wait may take. */
  limit: number | undefined;
  answer(res: Response): void;
  fail(e: unknown): void;
};

/** A server's waiting address: each request is held until the test answers it, or its caller gives it up. */
function waits() {
  const sent: Sent[] = [];
  const post = (_path: string, body: unknown, signal?: AbortSignal | null, limit?: number) =>
    new Promise<Response>((resolve, reject) => {
      if (!signal) throw new Error("a wait nobody can end");
      sent.push({ body: body as Sent["body"], signal, limit, answer: resolve, fail: reject });
      signal.addEventListener("abort", () => reject(signal.reason));
    });
  /** The one under way. */
  const now = (): Sent => {
    const open = sent.filter((s) => !s.signal.aborted);
    const last = open.at(-1);
    if (last === undefined) throw new Error("nobody waits");
    return last;
  };
  return { sent, post, now };
}

let written: string[];
beforeEach(() => {
  written = [];
  vi.spyOn(process.stderr, "write").mockImplementation((text) => {
    written.push(String(text));
    return true;
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("the wait at the server", () => {
  let server: ReturnType<typeof waits>;
  let file: Saved | null;
  let unreadable: Error | null;
  let editor: { owner: boolean; start: () => Promise<void>; calls: string[]; shown: (SharedSelection | null)[] };
  let loop: Loop;
  let ending: AbortController;
  let followed: (string | null)[];
  let changes: number;

  beforeEach(() => {
    vi.useFakeTimers({ now: Date.parse("2026-12-25T12:00:00Z") });
    server = waits();
    file = { ...SAVED };
    unreadable = null;
    followed = [];
    changes = 0;
    ending = new AbortController();
    editor = { owner: true, start: () => Promise.resolve(), calls: [], shown: [] };
  });
  afterEach(async () => {
    ending.abort();
    await loop.done;
  });

  const settle = () => vi.advanceTimersByTimeAsync(0);
  const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

  async function begin(more: Partial<LoopOptions> = {}): Promise<void> {
    loop = runLoop({
      connection: { post: server.post },
      home: {
        read: async () => {
          if (unreadable !== null) throw unreadable;
          return file;
        },
        change: async (f) => {
          changes++;
          file = await f(file, () => Promise.resolve());
          return file;
        },
      },
      editor: {
        get owner() {
          return editor.owner;
        },
        start: () => {
          editor.calls.push("start");
          return editor.start();
        },
        setOpen: async (open) => {
          editor.calls.push(open ? "open" : "close");
        },
        show: (selection) => {
          editor.shown.push(selection);
        },
        stop: async () => {
          editor.calls.push("stop");
        },
      },
      repos: async () => ["acme/shop"],
      signal: ending.signal,
      follow: (to) => followed.push(to),
      ...more,
    });
    await settle();
  }

  it("is one at a time, for the folder's repositories, and tells the version it saw last", async () => {
    await begin();
    // Open from what was last known, before the server said anything.
    expect(editor.calls).toEqual(["start", "open"]);
    expect(server.sent).toHaveLength(1);
    expect(server.now()).toMatchObject({ body: { repos: ["acme/shop"], seen: "", paused: false } });
    expect(server.now().limit).toBeGreaterThanOrEqual(60_000);
    server.now().answer(answer("v1", LINES));
    await settle();
    expect(editor.shown).toEqual([LINES]);
    expect(server.sent.map((s) => s.body.seen)).toEqual(["", "v1"]);
    // Nothing new: it is not sent to Claude Code again, which would take it for a new selection.
    await pass(25_000);
    server.now().answer(answer("v1", LINES));
    await settle();
    expect(editor.shown).toEqual([LINES]);
    expect(server.sent.map((s) => s.body.seen)).toEqual(["", "v1", "v1"]);
    server.now().answer(none());
    await settle();
    expect(editor.shown).toEqual([LINES, null]);
    expect(changes).toBe(0);
  });

  it.each([
    ["the same", () => none()],
    ["something new", (n: number) => answer(`v${n}`, LINES)],
    ["sharing off and on", (n: number) => (n % 2 ? off() : none())],
  ])("does not spin with a server that at once answers %s", async (_, next) => {
    await begin();
    let answered = 0;
    for (let ms = 0; ms < 10_000; ms += 20) {
      if (server.sent.length > answered) server.sent[answered++]?.answer(next(answered));
      await pass(20);
    }
    expect(server.sent.length).toBeGreaterThan(10);
    expect(server.sent.length).toBeLessThan(25);
  });

  it("shows a person's quick selections at once", async () => {
    await begin();
    for (let i = 1; i <= 8; i++) {
      server.now().answer(answer(`v${i}`, { ...LINES, from: i }));
      await settle();
      expect(editor.shown.at(-1)?.from).toBe(i);
      await pass(150);
      expect(server.now().body.seen).toBe(`v${i}`);
    }
  });

  it("clears lines the server has not confirmed for 35 s, and shows them again once it does", async () => {
    await begin();
    server.now().answer(answer("v1", LINES));
    await pass(30_000);
    expect(editor.shown).toEqual([LINES]);
    // The network is gone without a word: the wait is still under way.
    await pass(10_000);
    expect(editor.shown).toEqual([LINES, null]);
    expect(server.sent).toHaveLength(2);
    server.now().answer(answer("v1", LINES));
    await settle();
    expect(editor.shown).toEqual([LINES, null, LINES]);
  });

  it.each([8, -8])("clears the lines when the clock jumped by %d hours, as after a sleep", async (hours) => {
    await begin();
    server.now().answer(answer("v1", LINES));
    await settle();
    vi.setSystemTime(Date.now() + hours * 60 * 60_000);
    await pass(5000);
    expect(editor.shown).toEqual([LINES, null]);
  });

  it("clears nothing while quiet waits end after their 25 s", async () => {
    await begin();
    for (let i = 0; i < 5; i++) {
      server.now().answer(answer("v1", LINES));
      await pass(25_000);
    }
    expect(editor.shown).toEqual([LINES]);
  });

  it("drops a read of the kept state that a later one has overtaken", async () => {
    const held: ((saved: Saved) => void)[] = [];
    let hold = false;
    const read = () => (hold ? new Promise<Saved>((resolve) => held.push(resolve)) : Promise.resolve(SAVED));
    await begin({ home: { read, change: () => Promise.reject(new HomeError("no")) } });
    hold = true;
    await pass(10_000);
    expect(held).toHaveLength(2);
    held[1]?.({ ...SAVED, paused: true });
    await settle();
    held[0]?.(SAVED);
    await settle();
    expect(editor.calls).toEqual(["start", "open", "close"]);
  });

  it("stores a diff's pause at once after a store that was under way", async () => {
    const kept: Saved[] = [];
    const go: (() => void)[] = [];
    let now: Saved = { ...SAVED, sharing: false };
    const change: Home["change"] = async (f) => {
      now = (await f(now, async () => undefined)) as Saved;
      kept.push(now);
      const done = now;
      await new Promise<void>((resolve) => go.push(resolve));
      return done;
    };
    await begin({ home: { read: async () => now, change } });
    server.now().answer(none());
    await settle();
    expect(kept).toEqual([SAVED]);
    loop.onDiff();
    await settle();
    expect(kept).toHaveLength(1);
    go[0]?.();
    await settle();
    expect(kept).toEqual([SAVED, { ...SAVED, paused: true }]);
    go[1]?.();
    await pass(20_000);
    expect(kept).toHaveLength(2);
  });

  describe("a diff before this program has seen that another session connected again", () => {
    const AGAIN: Saved = { ...SAVED, id: "connection-2" };
    /** The file, whose reads are held while `hold`. */
    let held: { resolve: (saved: Saved | null) => void; reject: (e: unknown) => void }[];
    let hold: boolean;
    const home = (): LoopOptions["home"] => ({
      read: () => (hold ? new Promise((resolve, reject) => held.push({ resolve, reject })) : Promise.resolve(file)),
      change: async (f) => {
        file = await f(file, () => Promise.resolve());
        return file;
      },
    });
    beforeEach(() => {
      held = [];
      hold = false;
    });

    it("is paused, and the editor stays closed", async () => {
      await begin();
      file = AGAIN;
      loop.onDiff();
      expect(editor.calls).toEqual(["start", "open", "close"]);
      await pass(20_000);
      expect(file).toEqual({ ...AGAIN, paused: true });
      expect(editor.calls).toEqual(["start", "open", "close"]);
      expect(server.now().body.paused).toBe(true);
    });

    it("is not opened by a look or an answer that comes before the file is read", async () => {
      await begin({ home: home() });
      file = AGAIN;
      hold = true;
      loop.onDiff();
      hold = false;
      await pass(5000);
      server.now().answer(answer("v1", LINES));
      await settle();
      expect(editor.calls).toEqual(["start", "open", "close"]);
      expect(loop.known(AGAIN).paused).toBe(true);
      held[0]?.resolve(AGAIN);
      await pass(20_000);
      expect(file).toEqual({ ...AGAIN, paused: true });
      expect(editor.calls).toEqual(["start", "open", "close"]);
      expect(editor.shown).toEqual([]);
    });

    it("is not opened by a look begun before it", async () => {
      const change = () => Promise.reject(new HomeError("full"));
      await begin({ home: { ...home(), change } });
      hold = true;
      loop.onOwner();
      hold = false;
      file = AGAIN;
      loop.onDiff();
      await settle();
      held[0]?.resolve(SAVED);
      await pass(20_000);
      expect(editor.calls).toEqual(["start", "open", "close"]);
    });

    it("pauses the connection it knows when the file cannot be read", async () => {
      await begin({ home: home() });
      hold = true;
      loop.onDiff();
      hold = false;
      held[0]?.reject(new HomeError("no"));
      await settle();
      expect(file).toEqual({ ...SAVED, paused: true });
      expect(editor.calls).toEqual(["start", "open", "close"]);
    });

    it("is stored though the session ends at once", async () => {
      await begin({ home: home() });
      file = AGAIN;
      loop.onDiff();
      ending.abort();
      await loop.done;
      expect(file).toEqual({ ...AGAIN, paused: true });
    });
  });

  it("knows of sharing and a pause that cannot be stored", async () => {
    const kept = { ...SAVED, sharing: false };
    await begin({ home: { read: async () => kept, change: () => Promise.reject(new HomeError("full")) } });
    expect(loop.known(kept)).toEqual({ sharing: false, paused: false });
    server.now().answer(none());
    await settle();
    expect(loop.known(kept)).toEqual({ sharing: true, paused: false });
    loop.onDiff();
    await settle();
    expect(loop.known(kept)).toEqual({ sharing: true, paused: true });
    expect(loop.known({ ...kept, id: "connection-2" })).toEqual({ sharing: false, paused: false });
  });

  it("stores one thing at a time, and ends within seconds though the file is never free", async () => {
    const change = vi.fn(() => new Promise<never>(() => undefined));
    await begin({ home: { read: async () => file, change } });
    loop.onDiff();
    await pass(20_000);
    expect(change).toHaveBeenCalledTimes(1);
    let ended = false;
    void loop.done.then(() => {
      ended = true;
    });
    ending.abort();
    await pass(5000);
    expect(ended).toBe(true);
  });

  it.each([
    ["no connection", () => ({ kept: null, repos: ["acme/shop"] })],
    ["no GitHub repository", () => ({ kept: SAVED, repos: [] })],
  ])("and the port are left alone with %s, but the kept state is followed", async (_, given) => {
    const { kept, repos } = given();
    file = kept;
    await begin({ repos: async () => repos });
    await pass(20_000);
    expect(editor.calls).toEqual([]);
    expect(server.sent).toEqual([]);
    expect(new Set(followed)).toEqual(new Set([kept?.server ?? null]));
  });

  it("asks git again when it failed, one at a time, and says how it went", async () => {
    let asked = 0;
    let end: (() => void) | undefined;
    const repos = () => {
      asked++;
      if (asked === 1) return Promise.reject(new GitFailed());
      return new Promise<string[]>((resolve) => {
        end = () => resolve(["acme/shop"]);
      });
    };
    await begin({ repos });
    expect(loop.repos).toBe("failed");
    expect(editor.calls).toEqual([]);
    await pass(30_000);
    expect(asked).toBe(2);
    await pass(60_000);
    expect(asked).toBe(2);
    end?.();
    await settle();
    expect(loop.repos).toBe("some");
    expect(editor.calls).toEqual(["start", "open"]);
    await pass(60_000);
    expect(asked).toBe(2);
    expect(written).toEqual([]);
  });

  it("asks git again, once a minute, while the folder has no GitHub repository", async () => {
    let remotes: string[] = [];
    const repos = vi.fn(async () => remotes);
    await begin({ repos });
    await pass(50_000);
    expect(loop.repos).toBe("none");
    expect(repos).toHaveBeenCalledTimes(1);
    // The person clones into it, or adds the remote.
    remotes = ["acme/shop"];
    await pass(15_000);
    expect(repos).toHaveBeenCalledTimes(2);
    expect(loop.repos).toBe("some");
    expect(server.now().body.repos).toEqual(["acme/shop"]);
    await pass(120_000);
    expect(repos).toHaveBeenCalledTimes(2);
  });

  it("knows why the last wait failed until one is answered", async () => {
    await begin();
    expect(loop.problem).toBeNull();
    const fails: [() => void, string][] = [
      [() => server.now().answer(new Response("", { status: 400 })), `${SAVED.server} answered 400`],
      [() => server.now().answer(new Response("", { status: 429 })), `${SAVED.server} answered 429`],
      [() => server.now().answer(new Response("<html>")), `${SAVED.server} gave no whole answer`],
      [() => server.now().fail(new ConnectionError("It cannot be reached (X).")), "It cannot be reached (X)"],
      [() => server.now().fail(new RangeError("/home/someone/secret")), "the plugin failed (RangeError)"],
    ];
    for (const [fail, problem] of fails) {
      fail();
      await settle();
      expect(loop.problem).toBe(problem);
      // Also while the next one is under way.
      await pass(15_000);
      expect(loop.problem).toBe(problem);
    }
    // A pause begins another wait, which has brought nothing yet either.
    loop.onDiff();
    await settle();
    expect(loop.problem).toBe("the plugin failed (RangeError)");
    server.now().answer(none());
    await settle();
    expect(loop.problem).toBeNull();
    server.now().fail(new NotConnected("The server does not take it."));
    await settle();
    expect(loop.problem).toBe("The server does not take it");
  });

  it("asks after a failed wait so that the server answers at once, and keeps what is shown", async () => {
    await begin();
    server.now().answer(answer("v1", LINES));
    await settle();
    expect(server.now().body.seen).toBe("v1");
    // One failed wait: the lines stay on show.
    server.now().answer(new Response("", { status: 503 }));
    await pass(1000);
    expect(loop.problem).toBe(`${SAVED.server} answered 503`);
    // The server holds a wait that tells the version it has for 25 s, and no version of its own is empty.
    expect(server.now().body.seen).toBe("");
    server.now().answer(answer("v1", LINES));
    await settle();
    expect(loop.problem).toBeNull();
    // The same lines are not shown a second time, and the next wait is held as ever.
    expect(editor.shown).toEqual([LINES]);
    expect(server.now().body.seen).toBe("v1");
  });

  it("tells whose waits are answered, and of none that fails", async () => {
    const answered = vi.fn();
    await begin({ answered });
    server.now().answer(new Response("", { status: 503 }));
    await pass(1000);
    expect(answered).not.toHaveBeenCalled();
    server.now().answer(none());
    await settle();
    expect(answered.mock.calls).toEqual([[SAVED.server]]);
  });

  it("keeps the editor closed while the server never said whether lines are shared, and stores its answer", async () => {
    file = { ...SAVED, sharing: null };
    await begin();
    expect(editor.calls).toEqual(["start"]);
    expect(loop.known(file)).toEqual({ sharing: null, paused: false });
    server.now().answer(off());
    await settle();
    expect(file.sharing).toBe(false);
    expect(editor.calls).toEqual(["start"]);
  });

  it("starts within 5 s of a connection made by another session", async () => {
    file = null;
    await begin();
    file = { ...SAVED, sharing: false };
    await pass(5000);
    expect(editor.calls).toEqual(["start"]);
    expect(server.sent).toHaveLength(1);
    expect(followed).toEqual([null, SAVED.server]);
  });

  it("ends at once when the folder goes to another program, and begins anew when it comes", async () => {
    await begin();
    server.now().answer(answer("v1", LINES));
    await settle();
    const [, held] = server.sent;
    editor.owner = false;
    loop.onOwner();
    expect(held?.signal.aborted).toBe(true);
    expect(editor.shown.at(-1)).toBeNull();
    await pass(60_000);
    expect(server.sent).toHaveLength(2);
    editor.owner = true;
    loop.onOwner();
    expect(server.sent).toHaveLength(3);
    expect(server.now().body.seen).toBe("");
  });

  it("learns at once, not at the next look, that the owner before had paused", async () => {
    editor.owner = false;
    await begin();
    expect(server.sent).toEqual([]);
    file = { ...SAVED, paused: true };
    editor.owner = true;
    loop.onOwner();
    await settle();
    expect(editor.calls.at(-1)).toBe("close");
    expect(server.now().body.paused).toBe(true);
  });

  it("stores what the server says of sharing, only when it changed, and follows it", async () => {
    await begin();
    server.now().answer(answer("v1", LINES));
    await settle();
    server.now().answer(off());
    await settle();
    expect(editor.calls).toEqual(["start", "open", "close"]);
    expect(editor.shown.at(-1)).toBeNull();
    expect(file?.sharing).toBe(false);
    expect(server.now().body.seen).toBe("off");
    server.now().answer(answer("v2", LINES));
    await settle();
    expect(editor.calls.at(-1)).toBe("open");
    expect(editor.shown.at(-1)).toEqual(LINES);
    expect(file).toEqual(SAVED);
    expect(changes).toBe(2);
  });

  it("clears the prompt box after two failures, and goes on after 1, 2, 5, then every 15 s", async () => {
    await begin();
    server.now().answer(answer("v1", LINES));
    await settle();
    const fails = [
      () => server.now().fail(new ConnectionError("no")),
      () => server.now().answer(new Response("", { status: 503 })),
      () => server.now().answer(new Response("<html>")),
      () => server.now().answer(Response.json({ version: "x" })),
      () => server.now().fail(new HomeError("no")),
    ];
    for (const [i, pause] of [1000, 2000, 5000, 15_000, 15_000].entries()) {
      fails[i]?.();
      const before = server.sent.length;
      await pass(pause - 1);
      expect(server.sent).toHaveLength(before);
      expect(editor.shown).toEqual(i === 0 ? [LINES] : [LINES, null]);
      await pass(1);
      expect(server.sent).toHaveLength(before + 1);
    }
    // Still open, and what is still selected is shown again.
    expect(server.now().body.seen).toBe("");
    server.now().answer(answer("v1", LINES));
    await settle();
    expect(editor.shown).toEqual([LINES, null, LINES]);
    expect(editor.calls).toEqual(["start", "open"]);
    // Counted anew.
    server.now().fail(new ConnectionError("no"));
    await pass(1000);
    // One failure clears nothing, and the wait after it asks for what the server has now.
    expect(editor.shown).toEqual([LINES, null, LINES]);
    expect(server.now().body.seen).toBe("");
    expect(written).toEqual([]);
  });

  it.each([
    ["7", 7000],
    [new Date(Date.parse("2026-12-25T12:00:09Z")).toUTCString(), 9000],
    [null, 15_000],
    ["soon", 15_000],
    ["0", 1000],
    ["99999999", 600_000],
  ])("waits out a 429 with Retry-After %s", async (header, pause) => {
    await begin();
    const headers = header === null ? {} : { "Retry-After": header };
    server.now().answer(new Response("", { status: 429, headers }));
    await pass(pause - 1);
    expect(server.sent).toHaveLength(1);
    await pass(1);
    expect(server.sent).toHaveLength(2);
  });

  it("leaves nothing on show during a long Retry-After", async () => {
    await begin();
    server.now().answer(answer("v1", LINES));
    await settle();
    server.now().answer(new Response("", { status: 429, headers: { "Retry-After": "60" } }));
    await settle();
    expect(editor.shown).toEqual([LINES, null]);
  });

  it("tells an unforeseen error by name alone and once, and goes on", async () => {
    await begin();
    for (const pause of [1000, 2000]) {
      server.now().fail(new RangeError("/home/someone/secret"));
      await pass(pause);
    }
    expect(server.sent).toHaveLength(3);
    expect(written).toEqual(["The Reviewsmith plugin: waiting for selected lines failed (RangeError)\n"]);
  });

  it("closes for a diff before it returns, stores the pause, and tells the server at once", async () => {
    await begin();
    server.now().answer(answer("v1", LINES));
    await settle();
    const [, held] = server.sent;
    loop.onDiff();
    expect(editor.calls.at(-1)).toBe("close");
    expect(held?.signal.aborted).toBe(true);
    expect(server.now().body).toEqual({ repos: ["acme/shop"], seen: "", paused: true });
    await settle();
    expect(file?.paused).toBe(true);
    // Lines selected while it is paused are shown neither now nor from memory later.
    server.now().answer(answer("v2", LINES));
    await settle();
    expect(editor.shown).toEqual([LINES, null]);
    file = { ...SAVED };
    await pass(5000);
    expect(editor.calls.at(-1)).toBe("open");
    expect(server.now().body).toMatchObject({ seen: "", paused: false });
  });

  it("stays paused when the pause cannot be stored, and tries again", async () => {
    await begin();
    const change = vi.fn().mockRejectedValue(new HomeError("full"));
    ending.abort();
    await loop.done;
    ending = new AbortController();
    editor.calls = [];
    await begin({ home: { read: async () => file, change } });
    loop.onDiff();
    await pass(10_000);
    expect(change).toHaveBeenCalledTimes(3);
    expect(editor.calls).toEqual(["start", "open", "close"]);
    // Connecting anew ends it.
    file = { ...SAVED, id: "connection-2" };
    await pass(5000);
    expect(editor.calls.at(-1)).toBe("open");
    expect(change).toHaveBeenCalledTimes(4);
    await pass(5000);
    expect(change).toHaveBeenCalledTimes(4);
  });

  it.each([
    ["another server", { server: "https://other.example" }],
    ["the same server", {}],
  ])("drops an answer for the connection before, and its version, after a new one to %s", async (_, more) => {
    await begin();
    server.now().answer(answer("v1", LINES));
    await settle();
    const old = server.now();
    file = { ...SAVED, id: "connection-2", sharing: false, ...more };
    // Before the next look.
    old.answer(answer("v2", { ...LINES, text: "of the one before" }));
    await settle();
    expect(editor.shown).toEqual([LINES, null]);
    expect(editor.calls.at(-1)).toBe("close");
    expect(file.sharing).toBe(false);
    expect(server.now().body.seen).toBe("");
  });

  it("ends with a connection the server refuses, and tries one that is still kept 5 minutes later", async () => {
    await begin();
    server.now().fail(new NotConnected("no"));
    await settle();
    expect(editor.calls).toEqual(["start", "open", "stop"]);
    expect(followed.at(-1)).toBeNull();
    await pass(4 * 60_000);
    expect(server.sent).toHaveLength(1);
    await pass(60_000 + 5000);
    expect(server.sent).toHaveLength(2);
    server.now().fail(new NotConnected("no"));
    await settle();
    // A new connection does not wait for that.
    file = { ...SAVED, id: "connection-2" };
    await pass(5000);
    expect(server.sent).toHaveLength(3);
    expect(followed.at(-1)).toBe(SAVED.server);
  });

  it("shares nothing while the kept state cannot be read", async () => {
    await begin();
    unreadable = new HomeError("others can read it");
    await pass(5000);
    expect(editor.calls).toEqual(["start", "open", "stop"]);
    expect(server.sent[0]?.signal.aborted).toBe(true);
    unreadable = null;
    await pass(5000);
    expect(editor.calls.slice(3)).toEqual(["start", "open"]);
  });

  it("starts an editor that could not start again at the next look", async () => {
    let fails = true;
    editor.start = () => (fails ? Promise.reject(new HomeError("the port file")) : Promise.resolve());
    await begin();
    expect(editor.calls).toEqual(["start"]);
    expect(server.sent).toEqual([]);
    fails = false;
    await pass(5000);
    expect(editor.calls).toEqual(["start", "start", "open"]);
    expect(server.sent).toHaveLength(1);
  });

  it("ends with everything when it is told to, once a pause is stored", async () => {
    await begin();
    loop.onDiff();
    ending.abort();
    await loop.done;
    expect(file?.paused).toBe(true);
    expect(editor.calls.at(-1)).toBe("stop");
    expect(server.sent.every((s) => s.signal.aborted)).toBe(true);
    const asked = server.sent.length;
    await pass(60_000);
    expect(server.sent).toHaveLength(asked);
  });
});

describe("with the real editor and the kept file", () => {
  let root: string;
  let claudeDir: string;
  let home: Home;
  let server: ReturnType<typeof waits>;
  let programs: { ending: AbortController; loop: Loop }[];
  let claudes: FakeClaude[];
  /** The server's answer to a refresh, once a wait was answered 401. */
  let refresh: () => Response;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "rd-loop-")));
    claudeDir = join(root, "claude");
    home = new Home(join(root, "home"));
    server = waits();
    programs = [];
    claudes = [];
    refresh = () => Response.json({ error: "invalid_grant" }, { status: 400 });
  });
  afterEach(async () => {
    for (const claude of claudes) claude.close();
    for (const { ending } of programs) ending.abort();
    await Promise.all(programs.map(({ loop }) => loop.done));
    rmSync(root, { recursive: true, force: true });
  });

  function program(name: string) {
    const folder = join(root, name);
    mkdirSync(folder, { recursive: true });
    const ending = new AbortController();
    const fetchFn: typeof fetch = async (input, init = {}) =>
      String(input).endsWith("/oauth/token")
        ? refresh()
        : String(input).endsWith("/mcp")
          ? Response.json({ jsonrpc: "2.0", id: JSON.parse(String(init.body)).id, result: { tools: [] } })
          : server.post(String(input), JSON.parse(String(init.body)), init.signal);
    const editor: Editor = new Editor({
      folder,
      claudeDir,
      home: join(root, "home"),
      onDiff: () => loop.onDiff(),
      onOwner: () => loop.onOwner(),
    });
    const connection = new Connection(home, fetchFn);
    const loop: Loop = runLoop({
      connection,
      home,
      editor,
      repos: async () => [`acme/${name}`],
      signal: ending.signal,
    });
    /** `/reviewsmith:connect` to the server that is connected. */
    const connect = () => programTools(connection, home, editor).call("connect", { address: SAVED.server });
    const made = { editor, loop, ending, connect };
    programs.push(made);
    return made;
  }
  const waitOf = (name: string) => {
    const wait = server.sent.filter((s) => !s.signal.aborted && s.body.repos[0] === `acme/${name}`).at(-1);
    expect(wait).toBeDefined();
    return wait as Sent;
  };
  const lockOf = (name: string): Lock | undefined =>
    locks(claudeDir).find((lock) => lock.workspaceFolders.includes(join(root, name)));
  const until = (f: () => void) => vi.waitFor(f, { timeout: 10_000, interval: 5 });
  async function claudeIn(name: string): Promise<FakeClaude> {
    await until(() => expect(lockOf(name)).toBeDefined());
    const claude = await FakeClaude.connect(lockOf(name) as Lock);
    claudes.push(claude);
    await until(() => expect(claude.selections).toHaveLength(1));
    return claude;
  }

  it("a selection reaches Claude Code when the server answers", async () => {
    await home.change(() => SAVED);
    program("shop");
    const claude = await claudeIn("shop");
    await until(() => waitOf("shop"));
    waitOf("shop").answer(answer("v1", LINES));
    await until(() => expect(claude.selections).toHaveLength(2));
    expect(claude.selections[1]).toMatchObject({ filePath: LINES.label, text: LINES.text });
  });

  it("sharing off removes the lock file, and on brings it back without a restart", async () => {
    await home.change(() => SAVED);
    program("shop");
    const claude = await claudeIn("shop");
    await until(() => waitOf("shop"));
    waitOf("shop").answer(off());
    await claude.closed;
    await until(() => expect(lockOf("shop")).toBeUndefined());
    await until(async () => expect((await home.read())?.sharing).toBe(false));
    await until(() => expect(waitOf("shop").body.seen).toBe("off"));
    waitOf("shop").answer(none());
    await until(() => expect(lockOf("shop")).toBeDefined());
  });

  it("a diff closes the programs of other folders too, within 5 s", async () => {
    await home.change(() => SAVED);
    program("shop");
    program("tools");
    const claude = await claudeIn("shop");
    const other = await claudeIn("tools");
    const from = performance.now();
    expect(await claude.ask("tools/call", { name: "openDiff", arguments: {} })).toMatchObject({
      result: { isError: true },
    });
    await claude.closed;
    await other.closed;
    // Its look every 5 s, and what a busy machine adds.
    expect(performance.now() - from).toBeLessThan(15_000);
    await until(() => expect(locks(claudeDir)).toEqual([]));
    expect(await home.read()).toEqual({ ...SAVED, paused: true });
    await until(() => expect([waitOf("shop"), waitOf("tools")].map((w) => w.body.paused)).toEqual([true, true]));
  });

  it("connecting again ends a pause that could not be stored", async () => {
    await home.change(() => SAVED);
    const { connect } = program("shop");
    const claude = await claudeIn("shop");
    vi.spyOn(home, "change").mockRejectedValueOnce(new HomeError("full"));
    await claude.ask("tools/call", { name: "openDiff", arguments: {} });
    await claude.closed;
    await until(() => expect(lockOf("shop")).toBeUndefined());
    await until(() => expect(home.change).toHaveBeenCalled());
    expect(await connect()).toMatchObject({ content: [{ text: expect.stringContaining("not paused") }] });
    await until(() => expect(lockOf("shop")).toBeDefined());
    expect((await home.read())?.paused).toBe(false);
    expect(waitOf("shop").body.paused).toBe(false);
  });

  it("connecting again ends a pause that still waits for the file", async () => {
    await home.change(() => SAVED);
    const { connect } = program("shop");
    const claude = await claudeIn("shop");
    let free: (() => void) | undefined;
    const other = new Home(join(root, "home")).change(async (now) => {
      await new Promise<void>((resolve) => {
        free = resolve;
      });
      return now;
    });
    await until(() => expect(free).toBeDefined());
    // The pause begins its store first; which of the two then gets the file is left to chance, so it is made
    // certain here: connect goes first.
    const change = home.change.bind(home);
    let connected: () => void = () => undefined;
    const after = new Promise<void>((resolve) => {
      connected = resolve;
    });
    vi.spyOn(home, "change").mockImplementationOnce(async (f) => {
      await after;
      return change(f);
    });
    await claude.ask("tools/call", { name: "openDiff", arguments: {} });
    await claude.closed;
    await until(() => expect(home.change).toHaveBeenCalled());
    const connecting = connect();
    free?.();
    await Promise.all([other, connecting]);
    connected();
    await until(() => expect(lockOf("shop")).toBeDefined());
    // Past the next look, which stores what is still held.
    await new Promise((resolve) => setTimeout(resolve, 5500));
    expect((await home.read())?.paused).toBe(false);
    expect(lockOf("shop")).toBeDefined();
  });

  it("a 401 after a refresh stops the editor and gives the port up", async () => {
    await home.change(() => SAVED);
    const { editor } = program("shop");
    const claude = await claudeIn("shop");
    await until(() => waitOf("shop"));
    refresh = () => Response.json({ access_token: "access-2", refresh_token: "refresh-2", expires_in: 3600 });
    waitOf("shop").answer(new Response("", { status: 401 }));
    await until(() => expect(server.sent).toHaveLength(2));
    waitOf("shop").answer(new Response("", { status: 401 }));
    await claude.closed;
    await until(() => expect(editor.owner).toBe(false));
    expect(readdirSync(join(claudeDir, "ide"))).toEqual([]);
  });

  it("one program of a folder waits, and the other does once the first has gone", async () => {
    await home.change(() => SAVED);
    const first = program("shop");
    await until(() => waitOf("shop"));
    program("shop");
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(server.sent).toHaveLength(1);
    first.ending.abort();
    await first.loop.done;
    expect(server.sent[0]?.signal.aborted).toBe(true);
    await until(() => waitOf("shop"));
    expect(server.sent).toHaveLength(2);
    expect(existsSync(join(claudeDir, "ide"))).toBe(true);
    await until(() => expect(lockOf("shop")).toBeDefined());
  });
});
