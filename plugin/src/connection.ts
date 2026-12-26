// The plugin's one connection to a Reviewsmith server (R-304, R-297): made with a link and a code, shared by the
// Claude Code sessions of the computer through `Home`. No error here holds a token, a code or the server's words.
import { randomUUID } from "node:crypto";
import { originOf } from "./address.ts";
import { type Home, LockLost, type Saved, TOKEN_TEXT } from "./home.ts";

/** The server's name for this program (its `TOOL_CLIENTS`). */
const CLIENT_ID = "reviewsmith-plugin";
const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
/** A token with less than this left is refreshed first. */
const EARLY_MS = 60_000;
/** Each of a refresh's two tries, so both end well before the lock is taken over (30 s, `Home`). */
const ANSWER_MS = 8000;
const SLOW_DOWN_MS = 5000;
/** What the server says of its pace and a code's life is taken within these. */
const MIN_POLL_MS = 5000;
const MAX_POLL_MS = 60_000;
const MAX_CODE_MS = 30 * 60_000;
/** The server keeps an answer given at the last moment this long after the code's own time. */
const LAST_ANSWER_MS = 60_000;

/** A lock lost to another session is waited for again this often. */
const LOCK_TRIES = 3;

/** There is no connection, or the server no longer takes it: the person must connect. */
export class NotConnected extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NotConnected";
  }
}

/** The server was not reached or answered something unforeseen; the connection is kept. */
export class ConnectionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConnectionError";
  }
}

/** No usable answer came: the server may have done what was asked, so the same is asked again. */
class NoAnswer extends ConnectionError {}

export type DeviceStart = {
  /** The page to open; it does not hold the code. */
  link: string;
  code: string;
  /** Rejects when the server cannot be asked further or the connection cannot be kept. */
  done: Promise<DeviceEnd>;
};

/**
 * "unknown": the code is not good any more, and a poll before got no answer. The server may have made a
 * connection then, which the account page lists and nobody uses.
 */
export type DeviceEnd = "connected" | "denied" | "expired" | "unknown";

type Tokens = Pick<Saved, "refresh" | "access" | "expiresAt">;
/** `body` is null when it was broken off or is no JSON object. */
type FormAnswer = { status: number; body: Record<string, unknown> | null };

export class Connection {
  private readonly home: Home;
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;
  /** Tokens that could not be stored yet, by the refresh token in the file, which is used up. */
  private readonly unstored = new Map<string, Tokens>();
  /** The refreshes and polls under way whose tokens would be lost with the process. */
  private readonly busy = new Set<Promise<void>>();
  private closing = false;

  constructor(home: Home, fetchFn: typeof fetch = fetch, now: () => number = Date.now) {
    this.home = home;
    this.fetchFn = fetchFn;
    this.now = now;
  }

  /**
   * Before the process ends: no refresh and no poll is begun any more, and it resolves once those sent are done
   * and what they brought is stored, each within its own limits. At once when none runs.
   */
  async close(): Promise<void> {
    this.closing = true;
    while (this.busy.size > 0) await Promise.all(this.busy);
  }

  /** `close` waits until the returned function is called. */
  private hold(): () => void {
    let done: () => void = () => undefined;
    const work = new Promise<void>((resolve) => {
      done = resolve;
    });
    this.busy.add(work);
    return () => {
      this.busy.delete(work);
      done();
    };
  }

  /**
   * Asks `server` for a code and waits in the background (`done`) for the person to allow it. The kept
   * connection stays in use until then, and is not ended at its server. Once `signal` aborts the code is given
   * up: it is not asked about again and nothing is kept, and `done` ends as "expired".
   */
  async start(server: string, signal?: AbortSignal): Promise<DeviceStart> {
    const origin = originOf(server);
    if (origin === null)
      throw new ConnectionError("The address must start with https://, or be http:// on this computer (localhost)");
    // A folder or file that is refused is said now, not after the person typed the code.
    await this.home.read();
    const asked = await this.form(origin, "/oauth/device", {});
    if (asked.status !== 200) throw unforeseen(origin, asked);
    const { device_code, user_code, verification_uri, expires_in, interval } = asked.body ?? {};
    if (
      !isToken(device_code) ||
      typeof user_code !== "string" ||
      !/^[A-Z0-9-]{1,32}$/.test(user_code) ||
      !isToken(verification_uri) ||
      !verification_uri.startsWith(`${origin}/`) ||
      !isSeconds(expires_in)
    )
      throw unforeseen(origin, asked);
    const every = Math.min(Math.max(isSeconds(interval) ? interval * 1000 : 0, MIN_POLL_MS), MAX_POLL_MS);
    const until = this.now() + Math.min(expires_in * 1000, MAX_CODE_MS) + LAST_ANSWER_MS;
    const done = this.allowed(origin, device_code, every, until, signal);
    // A caller that never looks at it must not end the session.
    done.catch(() => undefined);
    return { link: verification_uri, code: user_code, done };
  }

  /**
   * Sends `body` as JSON with the bearer token, refreshed first when under a minute is left, and once on a 401.
   * Any answer but a 401 or a redirect is the caller's. Throws `NotConnected`, `ConnectionError`, a `HomeError`,
   * or `signal`'s reason. `sendMs` limits each sending and its answer, not the refresh before it.
   */
  async post(path: string, body: unknown, signal?: AbortSignal, sendMs?: number): Promise<Response> {
    const { saved: file, problem } = await this.home.look();
    if (file === null) throw notConnected(problem);
    let saved = this.newest(file);
    const early = !this.lasts(saved);
    if (early || saved !== file) saved = await orAbort(this.refreshed(early ? saved : null), signal);
    let res = await this.send(saved, path, body, signal, sendMs);
    if (res.status === 401 && !early) {
      await res.body?.cancel();
      saved = await orAbort(this.refreshed(saved), signal);
      res = await this.send(saved, path, body, signal, sendMs);
    }
    if (res.status !== 401) return res;
    await res.body?.cancel();
    throw new NotConnected(`${saved.server} does not take this connection. Run /reviewsmith:connect again.`);
  }

  private send(saved: Saved, path: string, body: unknown, cancel?: AbortSignal, ms?: number): Promise<Response> {
    const limits = [cancel, ms === undefined ? undefined : AbortSignal.timeout(ms)].filter((s) => s !== undefined);
    const signal = limits.length > 1 ? AbortSignal.any(limits) : limits[0];
    return this.reach(saved.server, path, {
      headers: {
        Authorization: `Bearer ${saved.access}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify(body),
      ...(signal === undefined ? {} : { signal }),
    });
  }

  /** What the file holds, with the tokens this session got since and could not store. */
  private newest(file: Saved): Saved {
    const tokens = this.unstored.get(file.refresh);
    return tokens === undefined ? file : { ...file, ...tokens };
  }

  private lasts(saved: Saved): boolean {
    return saved.expiresAt - this.now() >= EARLY_MS;
  }

  /**
   * The connection with new tokens, as those of `old` are too old or were refused; null: any that last will do,
   * and are stored if they are not yet. One session at a time under the file's lock, and the file read first: a
   * token another session got meanwhile is used, and nothing is sent (a refresh token used twice ends the
   * connection, R-297). Tokens that cannot be stored are used all the same.
   */
  private async refreshed(old: Saved | null): Promise<Saved> {
    const good = (saved: Saved) => this.lasts(saved) && saved.refresh !== old?.refresh;
    let release: (() => void) | undefined;
    try {
      for (let tries = 1; ; tries++) {
        try {
          let replaced = "";
          const kept = await this.home.change(async (file, held) => {
            if (file === null) return null;
            replaced = file.refresh;
            const now = this.newest(file);
            if (good(now)) return now;
            if (this.closing) throw new ConnectionError("The plugin is ending.");
            release ??= this.hold();
            const tokens = await this.refresh(now, held);
            if (tokens === "refused") return null;
            this.unstored.set(file.refresh, tokens);
            return { ...file, ...tokens };
          });
          this.unstored.delete(replaced);
          if (kept === null) throw notConnected((await this.home.look()).problem);
          return kept;
        } catch (e) {
          if (e instanceof NotConnected) throw e;
          if (e instanceof LockLost && tries < LOCK_TRIES) continue;
          const file = await this.home.read().catch(() => null);
          const now = file === null ? null : this.newest(file);
          if (now !== null && now !== file && good(now)) return now;
          throw e;
        }
      }
    } finally {
      release?.();
    }
  }

  /**
   * New tokens for `saved`, or "refused" when its connection has ended. Without an answer the same token is sent
   * once more at once: the server takes it for 60 s after its use, and later ends the connection for it. So
   * `held` is asked before each: while this process was stopped another session may have used it.
   */
  private async refresh(saved: Saved, held: () => Promise<void>): Promise<Tokens | "refused"> {
    const ask = async () => {
      await held();
      const at = this.now();
      const answer = await this.form(saved.server, "/oauth/token", {
        grant_type: "refresh_token",
        refresh_token: saved.refresh,
      });
      if (errorOf(answer) === "invalid_grant") return "refused";
      const tokens = tokensOf(answer, at);
      if (tokens !== null) return tokens;
      if (answer.status === 200 || answer.status >= 500) throw new NoAnswer(unforeseen(saved.server, answer).message);
      throw unforeseen(saved.server, answer);
    };
    try {
      return await ask();
    } catch (e) {
      if (!(e instanceof NoAnswer)) throw e;
      return await ask();
    }
  }

  private async allowed(
    server: string,
    deviceCode: string,
    every: number,
    until: number,
    signal: AbortSignal | undefined,
  ): Promise<DeviceEnd> {
    let wait = every;
    // A poll got no answer, and none since said that the code still waits.
    let unsure = false;
    for (;;) {
      // It keeps no process alive: a session that ends does not wait for the person.
      await new Promise((resolve) => setTimeout(resolve, wait).unref());
      if (signal?.aborted) return "expired";
      if (this.now() >= until) return unsure ? "unknown" : "expired";
      if (this.closing) return "expired";
      let answer: FormAnswer | "connected" | "expired";
      try {
        answer = await this.poll(server, deviceCode, signal);
      } catch (e) {
        if (!(e instanceof NoAnswer)) throw e;
        unsure = true;
        continue;
      }
      if (typeof answer === "string") return answer;
      const error = errorOf(answer);
      if (error === "access_denied") return "denied";
      // `invalid_grant`: allowed, but the connection was gone before its tokens were asked for.
      if (error === "expired_token" || error === "invalid_grant") return unsure ? "unknown" : "expired";
      if (error === "slow_down" || error === "authorization_pending") {
        unsure = false;
        if (error === "slow_down") wait += SLOW_DOWN_MS;
      } else if (answer.body === null || answer.status === 200 || answer.status === 429 || answer.status >= 500) {
        unsure = true;
      } else {
        throw unforeseen(server, answer);
      }
    }
  }

  /**
   * Asks once whether the code was allowed, and keeps the connection if so. `close` waits for all of it: the
   * code is used up by then, and its tokens come only once.
   */
  private async poll(
    server: string,
    deviceCode: string,
    signal: AbortSignal | undefined,
  ): Promise<FormAnswer | "connected" | "expired"> {
    const release = this.hold();
    try {
      const at = this.now();
      const answer = await this.form(server, "/oauth/token", { grant_type: DEVICE_GRANT, device_code: deviceCode });
      // Given up while the poll was on its way.
      if (signal?.aborted) return "expired";
      const tokens = tokensOf(answer, at);
      if (tokens === null) return answer;
      await this.keep({ id: randomUUID(), server, ...tokens, paused: false, sharing: null });
      return "connected";
    } finally {
      release();
    }
  }

  /** Stores a new connection in the place of any other. */
  private async keep(saved: Saved): Promise<void> {
    for (let tries = 1; ; tries++) {
      try {
        await this.home.change(() => saved);
        return;
      } catch (e) {
        if (!(e instanceof LockLost) || tries === LOCK_TRIES) throw e;
      }
    }
  }

  /** A form to one of the sign-in's addresses, as this program and for this server's `/mcp`. */
  private async form(server: string, path: string, fields: Record<string, string>): Promise<FormAnswer> {
    const res = await this.reach(server, path, {
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: CLIENT_ID, resource: `${server}/mcp`, ...fields }).toString(),
      signal: AbortSignal.timeout(ANSWER_MS),
    });
    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      // Broken off or no JSON: the status says the rest.
    }
    return { status: res.status, body: typeof body === "object" && body !== null ? { ...body } : null };
  }

  /** The answer of `server`, which must not be a redirect: neither a token nor a code goes anywhere else. */
  private async reach(server: string, path: string, init: RequestInit): Promise<Response> {
    let res: Response;
    try {
      res = await this.fetchFn(`${server}${path}`, { ...init, method: "POST", redirect: "manual" });
    } catch (e) {
      const { signal } = init;
      const timedOut = signal?.aborted && (signal.reason as Error | undefined)?.name === "TimeoutError";
      if (signal?.aborted && !timedOut) throw signal.reason;
      throw new NoAnswer(`${server} cannot be reached (${timedOut ? "no answer in time" : causeOf(e)}).`);
    }
    if (res.type !== "opaqueredirect" && (res.status < 300 || res.status > 399)) return res;
    await res.body?.cancel();
    throw new ConnectionError(`${server} answered with a redirect, which is not followed.`);
  }
}

function notConnected(problem: string | null): NotConnected {
  const why = problem === null ? "" : ` (${problem})`;
  return new NotConnected(`Not connected to Reviewsmith${why}. Run /reviewsmith:connect <server address>.`);
}

/** `work`'s end, or `signal`'s reason as soon as it aborts; `work` itself goes on. */
async function orAbort<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return work;
  let abort: () => void = () => undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  });
  try {
    return await Promise.race([work, aborted]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

const isToken = (value: unknown): value is string => typeof value === "string" && TOKEN_TEXT.test(value);
const isSeconds = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value > 0;

/** The tokens of an answer asked for at `at`; null when it has none. */
function tokensOf({ status, body }: FormAnswer, at: number): Tokens | null {
  const { access_token, refresh_token, expires_in } = body ?? {};
  if (status !== 200 || !isToken(access_token) || !isToken(refresh_token) || !isSeconds(expires_in)) return null;
  return { access: access_token, refresh: refresh_token, expiresAt: at + expires_in * 1000 };
}

/** The OAuth name of a refusal; null for any other answer. */
function errorOf({ status, body }: FormAnswer): string | null {
  return status !== 200 && typeof body?.error === "string" ? body.error : null;
}

function unforeseen(server: string, answer: FormAnswer): ConnectionError {
  if (answer.status === 404)
    return new ConnectionError(`${server} takes no connections: its connected tools are off, or it is another server.`);
  if (errorOf(answer) === "invalid_target")
    return new ConnectionError(`${server} goes by another address: use the address you open Reviewsmith at.`);
  if (errorOf(answer) === "temporarily_unavailable")
    return new ConnectionError("Too many programs are waiting for a code there. Try again in 10 minutes.");
  if (answer.status === 200) return new ConnectionError(`${server} answered, but not as Reviewsmith does.`);
  return new ConnectionError(`${server} answered ${answer.status}.`);
}

/** The system's code of a failed request (`ECONNREFUSED`): its message may name more than that. */
function causeOf(e: unknown): string {
  const code = ((e as Error | null)?.cause as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === "string" && /^[A-Z0-9_]+$/.test(code) ? code : "the request failed";
}
