import { chmodSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Connection, ConnectionError, NotConnected } from "../plugin/src/connection.ts";
import { Home, HomeError, type Saved } from "../plugin/src/home.ts";

const SERVER = "https://reviewsmith.example";
const START = Date.parse("2026-12-25T12:00:00Z");
const HOUR = 60 * 60_000;
const SAVED: Saved = {
  id: "connection-1",
  server: SERVER,
  refresh: "refresh-secret-1",
  access: "access-secret-1",
  expiresAt: START + HOUR,
  paused: false,
  sharing: true,
};
const EXPIRED: Saved = { ...SAVED, expiresAt: START + 59_000 };
const GRANT = "urn:ietf:params:oauth:grant-type:device_code";

type Call = { url: string; auth: string | null; body: string; init: RequestInit };
type Answer = Response | Error | ((call: Call) => Response | Promise<Response>);

let dir: string;
let home: Home;
let clock: number;
let calls: Call[];
let answers: Answer[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "rd-plugin-connection-"));
  home = new Home(join(dir, "home"));
  clock = START;
  calls = [];
  answers = [];
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

/** Answers each request with the next of `answers`. */
const fetchFn: typeof fetch = async (input, init = {}) => {
  const call = {
    url: String(input),
    auth: new Headers(init.headers).get("Authorization"),
    body: String(init.body),
    init,
  };
  calls.push(call);
  const answer = answers.shift();
  if (answer === undefined) throw new Error("a request too many");
  if (answer instanceof Error) throw answer;
  return answer instanceof Response ? answer : answer(call);
};
const connection = () => new Connection(home, fetchFn, () => clock);
const json = (body: unknown, status = 200) => Response.json(body, { status });
const refusedWith = (error: string, status = 400) => json({ error, error_description: "secret words" }, status);
const tokens = (n: number) =>
  json({
    access_token: `access-secret-${n}`,
    refresh_token: `refresh-secret-${n}`,
    token_type: "Bearer",
    expires_in: 3600,
  });
const fields = (call: Call | undefined) => Object.fromEntries(new URLSearchParams(call?.body));
const lost = () => new TypeError("fetch failed", { cause: Object.assign(new Error("x"), { code: "ECONNRESET" }) });

/** The error `work` ends with; none may hold a token, a code or the server's own words. */
async function failure(work: Promise<unknown>): Promise<Error> {
  const error = await work.then(
    () => null,
    (e: unknown) => e,
  );
  if (!(error instanceof Error)) throw new Error("it did not fail");
  expect(`${error.stack} ${JSON.stringify(error)} ${String(error.cause)}`).not.toContain("secret");
  return error;
}

describe("a request", () => {
  it("goes to the server with the token, as JSON, and follows no redirect", async () => {
    await home.change(() => SAVED);
    answers = [json({ ok: 1 })];
    const res = await connection().post("/mcp", { a: "ż" });
    expect(await res.json()).toEqual({ ok: 1 });
    const [call] = calls;
    expect(call).toMatchObject({ url: `${SERVER}/mcp`, auth: "Bearer access-secret-1", body: '{"a":"ż"}' });
    expect(call?.init).toMatchObject({ method: "POST", redirect: "manual" });
    const headers = new Headers(call?.init.headers);
    expect(headers.get("Content-Type")).toBe("application/json");
    expect(headers.get("Accept")).toBe("application/json, text/event-stream");
  });

  it("without a connection throws NotConnected and sends nothing", async () => {
    expect(await failure(connection().post("/mcp", {}))).toBeInstanceOf(NotConnected);
    expect(calls).toEqual([]);
  });

  it("gives every other answer to the caller", async () => {
    await home.change(() => SAVED);
    answers = [json({}, 429), json({}, 500)];
    expect((await connection().post("/mcp", {})).status).toBe(429);
    expect((await connection().post("/mcp", {})).status).toBe(500);
  });

  it("fails at a redirect, and when the server does not answer", async () => {
    await home.change(() => SAVED);
    answers = [new Response(null, { status: 307, headers: { location: "https://elsewhere.example/mcp" } }), lost()];
    expect(await failure(connection().post("/mcp", {}))).toBeInstanceOf(ConnectionError);
    const error = await failure(connection().post("/mcp", {}));
    expect(error).toBeInstanceOf(ConnectionError);
    expect(error.message).toBe(`${SERVER} cannot be reached (ECONNRESET).`);
    expect(await home.read()).toEqual(SAVED);
  });

  it("ends with the caller's own reason when the caller gives up", async () => {
    await home.change(() => SAVED);
    const stop = new AbortController();
    answers = [
      ({ init }) =>
        new Promise((_, reject) => init.signal?.addEventListener("abort", () => reject(init.signal?.reason))),
    ];
    const waiting = connection().post("/mcp/selection", {}, stop.signal);
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    stop.abort();
    await expect(waiting).rejects.toBe(stop.signal.reason);
  });
});

describe("a refresh", () => {
  it("comes first when under a minute is left, and is kept", async () => {
    await home.change(() => ({ ...EXPIRED, paused: true }));
    answers = [tokens(2), json({}), json({})];
    const one = connection();
    await one.post("/mcp", {});
    expect(calls[0]?.url).toBe(`${SERVER}/oauth/token`);
    expect(calls[0]?.init).toMatchObject({ method: "POST", redirect: "manual" });
    expect(fields(calls[0])).toEqual({
      client_id: "reviewsmith-plugin",
      resource: `${SERVER}/mcp`,
      grant_type: "refresh_token",
      refresh_token: "refresh-secret-1",
    });
    expect(calls[1]?.auth).toBe("Bearer access-secret-2");
    expect(await home.read()).toEqual({
      ...SAVED,
      paused: true,
      access: "access-secret-2",
      refresh: "refresh-secret-2",
      expiresAt: START + HOUR,
    });
    await one.post("/mcp", {});
    expect(calls).toHaveLength(3);
  });

  it("does not come while a minute is left", async () => {
    await home.change(() => ({ ...SAVED, expiresAt: START + 60_000 }));
    answers = [json({})];
    await connection().post("/mcp", {});
    expect(calls).toHaveLength(1);
  });

  it("follows one 401, and the request is sent again; a 401 that stays is NotConnected and forgets nothing", async () => {
    await home.change(() => SAVED);
    answers = [json({}, 401), tokens(2), json({ ok: 1 })];
    expect((await connection().post("/mcp", { a: 1 })).status).toBe(200);
    expect(calls.map((c) => c.body)).toEqual(['{"a":1}', expect.any(String), '{"a":1}']);
    answers = [json({}, 401), tokens(3), json({}, 401)];
    expect(await failure(connection().post("/mcp", {}))).toBeInstanceOf(NotConnected);
    expect((await home.read())?.refresh).toBe("refresh-secret-3");
  });

  it("is one for two sessions at the same moment, and both get an answer", async () => {
    await home.change(() => EXPIRED);
    const other = new Connection(new Home(join(dir, "home")), fetchFn, () => clock);
    answers = [tokens(2), json({}), json({})];
    const both = await Promise.all([connection().post("/mcp", {}), other.post("/mcp", {})]);
    expect(both.map((r) => r.status)).toEqual([200, 200]);
    expect(calls.map((c) => c.url)).toEqual([`${SERVER}/oauth/token`, `${SERVER}/mcp`, `${SERVER}/mcp`]);
  });

  it("is not sent after a 401 when another session refreshed meanwhile", async () => {
    await home.change(() => SAVED);
    answers = [
      async () => {
        await home.change((now) => now && { ...now, access: "access-secret-9", refresh: "refresh-secret-9" });
        return json({}, 401);
      },
      json({}),
    ];
    await connection().post("/mcp", {});
    expect(calls.map((c) => c.auth)).toEqual(["Bearer access-secret-1", "Bearer access-secret-9"]);
  });

  it.each([
    ["was lost", () => lost()],
    ["broke off", () => new Response('{"access_token":"access-sec', { status: 200 })],
    ["came as a 502", () => new Response("secret page", { status: 502 })],
  ])("whose answer %s is sent again at once with the same token", async (_, first) => {
    await home.change(() => EXPIRED);
    answers = [first(), tokens(2), json({})];
    await connection().post("/mcp", {});
    expect([fields(calls[0]), fields(calls[1])].map((f) => f.refresh_token)).toEqual([
      "refresh-secret-1",
      "refresh-secret-1",
    ]);
  });

  it("the server does not answer fails, forgets nothing, and the next request sends the same token", async () => {
    await home.change(() => EXPIRED);
    answers = [lost(), lost(), tokens(2), json({})];
    expect(await failure(connection().post("/mcp", {}))).toBeInstanceOf(ConnectionError);
    expect(await home.read()).toEqual(EXPIRED);
    await connection().post("/mcp", {});
    expect(fields(calls[2]).refresh_token).toBe("refresh-secret-1");
  });

  it("the server leaves hanging ends well within the lock's 30 s", async () => {
    const limits = vi.spyOn(AbortSignal, "timeout");
    try {
      await home.change(() => EXPIRED);
      answers = [lost(), lost()];
      await failure(connection().post("/mcp", {}));
      expect(calls.map((c) => c.init.signal)).toEqual(limits.mock.results.map((r) => r.value));
      const total = limits.mock.calls.reduce((sum, [ms]) => sum + ms, 0);
      expect(total).toBeGreaterThan(0);
      expect(total).toBeLessThanOrEqual(20_000);
    } finally {
      limits.mockRestore();
    }
  });

  it("refused with invalid_grant forgets the tokens", async () => {
    await home.change(() => EXPIRED);
    answers = [refusedWith("invalid_grant")];
    expect(await failure(connection().post("/mcp", {}))).toBeInstanceOf(NotConnected);
    expect(await home.read()).toBeNull();
  });

  it.each([
    ["another error", () => refusedWith("invalid_target")],
    ["connected tools switched off", () => json({}, 404)],
    ["a redirect", () => new Response(null, { status: 302, headers: { location: "https://login.example" } })],
  ])("refused with %s forgets nothing", async (_, answer) => {
    await home.change(() => EXPIRED);
    answers = [answer()];
    expect(await failure(connection().post("/mcp", {}))).toBeInstanceOf(ConnectionError);
    expect(calls).toHaveLength(1);
    expect(await home.read()).toEqual(EXPIRED);
  });

  it("goes on and is kept when its caller gives up", async () => {
    await home.change(() => EXPIRED);
    const stop = new AbortController();
    let answer: (res: Response) => void = () => undefined;
    answers = [
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    ];
    const waiting = connection().post("/mcp", {}, stop.signal);
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    stop.abort();
    await expect(waiting).rejects.toBe(stop.signal.reason);
    answer(tokens(2));
    await vi.waitFor(async () => expect((await home.read())?.access).toBe("access-secret-2"));
    expect(calls).toHaveLength(1);
  });

  it("whose first try hung until another session refreshed sends the used token to nobody", async () => {
    await home.change(() => EXPIRED);
    answers = [
      () => {
        const lock = join(dir, "home", "lock");
        for (const name of readdirSync(lock)) rmSync(join(lock, name));
        const theirs = { ...SAVED, access: "access-secret-2", refresh: "refresh-secret-2" };
        writeFileSync(join(dir, "home", "connection.json"), JSON.stringify(theirs));
        throw lost();
      },
      json({}),
    ];
    await connection().post("/mcp", {});
    expect(calls.map((c) => c.url)).toEqual([`${SERVER}/oauth/token`, `${SERVER}/mcp`]);
    expect(calls[1]?.auth).toBe("Bearer access-secret-2");
  });

  it("whose tokens cannot be stored uses them, sends the old one never again, and stores them once it can", async () => {
    await home.change(() => EXPIRED);
    const folder = join(dir, "home");
    const one = connection();
    answers = [
      () => {
        chmodSync(folder, 0o500);
        return tokens(2);
      },
      json({}),
      json({}),
      json({}),
    ];
    try {
      await one.post("/mcp", {});
      expect((await home.read())?.refresh).toBe("refresh-secret-1");
      await one.post("/mcp", {});
    } finally {
      chmodSync(folder, 0o700);
    }
    await one.post("/mcp", {});
    expect(calls.map((c) => c.auth)).toEqual([null, ...Array(3).fill("Bearer access-secret-2")]);
    expect((await home.read())?.refresh).toBe("refresh-secret-2");
  });

  it("of tokens that were never stored sends the newest one", async () => {
    await home.change(() => EXPIRED);
    const folder = join(dir, "home");
    const one = connection();
    answers = [
      () => {
        chmodSync(folder, 0o500);
        return tokens(2);
      },
      json({}),
    ];
    try {
      await one.post("/mcp", {});
    } finally {
      chmodSync(folder, 0o700);
    }
    clock += 2 * HOUR;
    answers = [tokens(3), json({})];
    await one.post("/mcp", {});
    expect(fields(calls[2]).refresh_token).toBe("refresh-secret-2");
    expect(await home.read()).toMatchObject({ refresh: "refresh-secret-3", access: "access-secret-3" });
  });

  it("whose lock was taken over meanwhile still keeps its new tokens, with what else changed", async () => {
    await home.change(() => EXPIRED);
    answers = [
      () => {
        const lock = join(dir, "home", "lock");
        for (const name of readdirSync(lock)) rmSync(join(lock, name));
        writeFileSync(join(dir, "home", "connection.json"), JSON.stringify({ ...EXPIRED, paused: true }));
        return tokens(2);
      },
      json({}),
    ];
    await connection().post("/mcp", {});
    expect(await home.read()).toMatchObject({ refresh: "refresh-secret-2", paused: true });
  });
});

describe("connecting with a code", () => {
  const asked = (more = {}) =>
    json({
      device_code: "device-secret",
      user_code: "BCDF-GHJK",
      verification_uri: `${SERVER}/connect`,
      expires_in: 600,
      interval: 5,
      ...more,
    });
  const waits = () => refusedWith("authorization_pending");
  const polls = () => calls.length - 1;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });
  /** `seconds` pass, for the timers and the clock. */
  async function pass(seconds: number): Promise<void> {
    clock += seconds * 1000;
    await vi.advanceTimersByTimeAsync(seconds * 1000);
  }

  it.each([
    ["https://Reviewsmith.example", "https://reviewsmith.example"],
    [" https://reviewsmith.example:8443/acme/shop/12?tab=changes#x ", "https://reviewsmith.example:8443"],
    ["https://someone:pass@reviewsmith.example/", "https://reviewsmith.example"],
    ["http://localhost:4871", "http://localhost:4871"],
    ["http://127.0.0.1:4871/", "http://127.0.0.1:4871"],
    ["http://[::1]:4871", "http://[::1]:4871"],
  ])("keeps %s as its origin", async (given, origin) => {
    answers = [asked({ verification_uri: `${origin}/connect` })];
    const { link, code } = await connection().start(given);
    expect({ link, code }).toEqual({ link: `${origin}/connect`, code: "BCDF-GHJK" });
    expect(calls[0]?.url).toBe(`${origin}/oauth/device`);
    expect(calls[0]?.init.redirect).toBe("manual");
    expect(fields(calls[0])).toEqual({ client_id: "reviewsmith-plugin", resource: `${origin}/mcp` });
  });

  it.each([
    "",
    "reviewsmith.example",
    "http://reviewsmith.example",
    "http://localhost.example",
    "http://127.0.0.1.example",
    "ftp://localhost",
    "file:///etc/passwd",
    "https://",
    "http://someone:secret@reviewsmith.example",
  ])("refuses the address %j and sends nothing", async (given) => {
    expect((await failure(connection().start(given))).message).toMatch(/^The address must/);
    expect(calls).toEqual([]);
  });

  it.each([
    ["no connected tools", () => json({}, 404), /connected tools are off/],
    [
      "too many waiting",
      () => refusedWith("temporarily_unavailable", 503),
      /^Too many programs are waiting for a code there. Try again in 10 minutes.$/,
    ],
    ["another address", () => refusedWith("invalid_target"), /address you open Reviewsmith at/],
    ["no answer", lost, /cannot be reached/],
    ["a page", () => new Response("<html>secret"), /not as Reviewsmith does/],
    ["a link elsewhere", () => asked({ verification_uri: "https://elsewhere.example/connect" }), /not as Reviewsmith/],
    ["a redirect", () => new Response(null, { status: 302, headers: { location: "/x" } }), /redirect/],
  ])("fails with a sentence at %s", async (_, answer, sentence) => {
    answers = [answer()];
    const error = await failure(connection().start(SERVER));
    expect(error).toBeInstanceOf(ConnectionError);
    expect(error.message).toMatch(sentence);
  });

  it("asks for no code when the connection could not be kept", async () => {
    await home.change(() => SAVED);
    chmodSync(join(dir, "home", "connection.json"), 0o644);
    expect(await failure(connection().start(SERVER))).toBeInstanceOf(HomeError);
    expect(calls).toEqual([]);
  });

  it("asks every 5 s until it is allowed, and only then replaces the old connection", async () => {
    const old: Saved = { ...SAVED, server: "https://old.example", paused: true };
    await home.change(() => old);
    answers = [asked(), waits(), tokens(5)];
    const { done } = await connection().start(SERVER);
    await pass(4.9);
    expect(polls()).toBe(0);
    await pass(0.1);
    expect(polls()).toBe(1);
    expect(fields(calls[1])).toEqual({
      client_id: "reviewsmith-plugin",
      resource: `${SERVER}/mcp`,
      grant_type: GRANT,
      device_code: "device-secret",
    });
    expect(await home.read()).toEqual(old);
    await pass(5);
    expect(await done).toBe("connected");
    expect(await home.read()).toEqual({
      // Not the old one's: the sessions tell by it that this is another connection.
      id: expect.stringMatching(/^[0-9a-f-]{36}$/),
      server: SERVER,
      refresh: "refresh-secret-5",
      access: "access-secret-5",
      expiresAt: START + 10_000 + HOUR,
      paused: false,
      // The server has not said yet.
      sharing: null,
    });
    expect(calls.map((c) => new URL(c.url).origin)).toEqual([SERVER, SERVER, SERVER]);
  });

  it.each([
    [0.001, 5],
    [7, 7],
    [86_400, 60],
  ])("told to ask every %d s it asks after %d s", async (interval, seconds) => {
    answers = [asked({ interval }), waits()];
    await connection().start(SERVER);
    await pass(seconds - 0.1);
    expect(polls()).toBe(0);
    await pass(0.1);
    expect(polls()).toBe(1);
  });

  it("gives a code up after half an hour, however long the server says it is good", async () => {
    answers = [asked({ interval: 60, expires_in: 1e9 }), ...Array.from({ length: 40 }, waits)];
    const { done } = await connection().start(SERVER);
    let end: string | undefined;
    void done.then((how) => {
      end = how;
    });
    for (let i = 0; i < 29; i++) await pass(60);
    expect(end).toBeUndefined();
    for (let i = 0; i < 4; i++) await pass(60);
    expect(end).toBe("expired");
  });

  it("slow_down adds 5 s for good", async () => {
    answers = [asked(), refusedWith("slow_down"), waits(), waits()];
    await connection().start(SERVER);
    await pass(5);
    expect(polls()).toBe(1);
    await pass(9);
    expect(polls()).toBe(1);
    await pass(1);
    expect(polls()).toBe(2);
    await pass(9);
    expect(polls()).toBe(2);
    await pass(1);
    expect(polls()).toBe(3);
  });

  it.each([
    ["access_denied", "denied"],
    ["expired_token", "expired"],
    ["invalid_grant", "expired"],
  ])("%s ends as %s and leaves the old connection", async (error, end) => {
    await home.change(() => SAVED);
    answers = [asked(), refusedWith(error)];
    const { done } = await connection().start(SERVER);
    await pass(5);
    expect(await done).toBe(end);
    expect(await home.read()).toEqual(SAVED);
  });

  it("goes on when an answer is lost or the server fails, and ends by itself if it never comes back", async () => {
    const broken = new Response('{"access_token":"access-sec', { status: 200 });
    const busy = new Response("<html>secret", { status: 429 });
    answers = [asked(), lost(), json({}, 500), broken, busy, new Response("secret", { status: 403 }), tokens(2)];
    const { done } = await connection().start(SERVER);
    for (let i = 0; i < 6; i++) await pass(5);
    expect(await done).toBe("connected");

    answers = [asked(), ...Array.from({ length: 200 }, lost)];
    const second = await connection().start(SERVER);
    let end: string | undefined;
    void second.done.then((how) => {
      end = how;
    });
    for (let i = 0; i < 119; i++) await pass(5);
    expect(end).toBeUndefined();
    for (let i = 0; i < 15; i++) await pass(5);
    expect(end).toBe("unknown");
  });

  it.each([
    ["expired_token", [lost], "unknown"],
    ["invalid_grant", [lost], "unknown"],
    // The code was still waiting after the lost answer, so that poll made nothing.
    ["expired_token", [lost, waits], "expired"],
  ] as const)("%s after polls without an answer (%#) ends as told", async (error, before, end) => {
    answers = [asked(), ...before.map((answer) => answer()), refusedWith(error)];
    const { done } = await connection().start(SERVER);
    for (let i = 0; i <= before.length; i++) await pass(5);
    expect(await done).toBe(end);
  });

  it("tokens just received are kept when the lock is lost while they are stored", async () => {
    answers = [asked(), tokens(2)];
    const change = home.change.bind(home);
    const spy = vi.spyOn(home, "change").mockImplementationOnce((f) =>
      change(async (now, held) => {
        const next = await f(now, held);
        const lock = join(dir, "home", "lock");
        for (const name of readdirSync(lock)) rmSync(join(lock, name));
        return next;
      }),
    );
    const { done } = await connection().start(SERVER);
    await pass(5);
    expect(await done).toBe("connected");
    expect(spy).toHaveBeenCalledTimes(2);
    expect((await home.read())?.refresh).toBe("refresh-secret-2");
  });

  it("an answer it cannot go on from fails `done`, which a caller may leave unread", async () => {
    answers = [asked(), refusedWith("invalid_client"), asked(), refusedWith("invalid_client")];
    await connection().start(SERVER);
    await pass(5);
    const { done } = await connection().start(SERVER);
    await pass(5);
    expect(await failure(done)).toBeInstanceOf(ConnectionError);
  });
});

it.each(["", " and is stored"])("does not end before a sign-in's poll under way is answered%s", async (stored) => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  let answer: (res: Response) => void = () => undefined;
  answers = [
    json({ device_code: "d", user_code: "BCDF-GHJK", verification_uri: `${SERVER}/connect`, expires_in: 600 }),
    () => new Promise<Response>((resolve) => (answer = resolve)),
  ];
  const c = connection();
  const { done } = await c.start(SERVER);
  await vi.advanceTimersByTimeAsync(5000);
  expect(calls).toHaveLength(2);
  let ended = false;
  const closing = c.close().then(() => {
    ended = true;
  });
  await vi.advanceTimersByTimeAsync(1000);
  expect(ended).toBe(false);
  answer(stored ? tokens(2) : refusedWith("authorization_pending"));
  await closing;
  // At the very moment it may end.
  expect((await home.read())?.refresh).toBe(stored ? "refresh-secret-2" : undefined);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(await done).toBe(stored ? "connected" : "expired");
  expect(calls).toHaveLength(2);
});

it("sends no refresh once it is closing, as its answer would be lost", async () => {
  await home.change(() => EXPIRED);
  const c = connection();
  await c.close();
  await failure(c.post("/mcp", {}));
  expect(calls).toEqual([]);
  expect(await home.read()).toEqual(EXPIRED);
});
