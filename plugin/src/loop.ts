// From the server to Claude Code (R-305, R-306, R-307): waits at the server for the lines selected in Reviewsmith
// and shows them in the editor, which is open only while the person shares and the plugin is not paused.
import { type Connection, ConnectionError, NotConnected } from "./connection.ts";
import type { Editor, SharedSelection } from "./editor.ts";
import { type Home, HomeError, type Saved } from "./home.ts";
import { GitFailed } from "./repos.ts";

const PATH = "/mcp/selection";
/** What other sessions changed is looked at this often. */
const LOOK_MS = 5000;
/** Above the 55 s a wait can last while GitHub hangs. */
const WAIT_MS = 65_000;
/** The pauses after failed waits in a row; the last one for every further. */
const PAUSES_MS = [1000, 2000, 5000, 15_000];
/** A `Retry-After` is followed up to this. */
const MAX_PAUSE_MS = 10 * 60_000;
/** After so many failed waits in a row what is shown may be long gone. */
const MISSES = 2;
/** A wait that works is answered within 25 s; without an answer for this long what is shown may be long gone. */
const HEARD_MS = 35_000;
/** So many waits may follow each other at once, as a person's quick selections do; then one each `REST_MS`. */
const QUICK = 10;
const REST_MS = 1000;
/** The end waits no longer than this for a store: another session may hold the file for a minute. */
const LAST_STORE_MS = 3000;
/** A connection whose new tokens the server refused is tried again after this. */
const REFUSED_MS = 5 * 60_000;
const MAX_VERSION = 100;
/** A folder without a GitHub repository is asked about again this often: it may become a clone of one. */
const NONE_MS = 60_000;

export type LoopOptions = {
  connection: Pick<Connection, "post">;
  home: Pick<Home, "read" | "change">;
  editor: Pick<Editor, "owner" | "start" | "setOpen" | "show" | "stop">;
  /** Reads the repositories of the session's folder (`reposOf`). With none the editor never starts. */
  repos: () => Promise<string[]>;
  /** Ends the loop, and the editor with it. */
  signal: AbortSignal;
  /** Told at every look the server of the kept connection, null without one. */
  follow?: (server: string | null) => void;
  /** Told of the server at every good answer to a wait. */
  answered?: (server: string) => void;
};

/** The editor tells the loop of these; neither throws. */
export type Loop = {
  /** Claude Code asked for a diff: closed when this returns, and paused on this computer (R-307). */
  onDiff(): void;
  /** The folder's port was taken or given up. */
  onOwner(): void;
  /** Sharing and the pause of `saved`, with what is not in the file yet. */
  known(saved: Saved): Pick<Saved, "paused" | "sharing">;
  /** Whether the folder has a repository on github.com; null until git has answered. */
  readonly repos: "some" | "none" | "failed" | null;
  /** Why the last wait at the server brought nothing, in words fit to be shown; null once one did. */
  readonly problem: string | null;
  /** Resolves once the editor is stopped and what was being stored is, if that takes no longer than 3 s. */
  done: Promise<void>;
};

type Answer = { version: string; selection: SharedSelection | null; sharing: boolean };
/** The one wait at the server, for one connection and one word on the pause. */
type Wait = { id: string; paused: boolean; stop: AbortController; misses: number; problem: string | null };

export function runLoop(options: LoopOptions): Loop {
  const { connection, home, editor, repos: readRepos, signal, follow, answered } = options;
  let repos: string[] = [];
  let found: Loop["repos"] = null;
  let finding = false;
  /** When git was last asked. */
  let looked = 0;
  /** The kept connection as last read; null also when it cannot be read. */
  let saved: Saved | null = null;
  /** What the server last said to this program's own wait, which is newer than the file. */
  let told: { id: string; sharing: boolean } | null = null;
  /** The connection whose pause is not in the file yet. */
  let pausing: string | null = null;
  /** Diffs whose connection is being read from the file; nothing opens the editor meanwhile. */
  let diffs = 0;
  let pauses: Promise<unknown> = Promise.resolve();
  /** The one store under way. */
  let storing: Promise<void> | null = null;
  let refused: { id: string; until: number; problem: string } | null = null;
  /** The editor's run: from before its start to its stop. */
  let run: { started: boolean; open: boolean } | null = null;
  let wait: Wait | null = null;
  /** The version last answered; empty when nothing the server said is shown any more. */
  let seen = "";
  /** The time of the last good answer, by the clock that goes on while the computer sleeps. */
  let heard = 0;
  /** The waits that may follow at once, as of `counted`. */
  let quick = QUICK;
  let counted = performance.now();
  /** Reads and stores of the file are numbered; one that a later one has overtaken is dropped. */
  let begun = 0;
  let latest = 0;
  const reported = new Set<string>();

  /** An error nobody foresaw, by its name alone, once for each: its words may hold a path. */
  function report(e: unknown): void {
    const kind = kindOf(e);
    if (reported.has(kind)) return;
    reported.add(kind);
    process.stderr.write(`The Reviewsmith plugin: waiting for selected lines failed (${kind})\n`);
  }

  function clear(): void {
    // Whatever is shown has its version here.
    if (seen === "") return;
    seen = "";
    editor.show(null);
  }

  /** Brings the editor and the wait to what is known now. Closing takes effect before it returns. */
  function sync(): void {
    if (signal.aborted) return;
    if (refused !== null && (refused.id !== saved?.id || performance.now() >= refused.until)) refused = null;
    const kept = refused === null && repos.length > 0 ? saved : null;
    if (kept === null) leave();
    else if (run === null) join();
    const { paused, sharing } = kept === null ? { paused: false, sharing: false } : known(kept);
    if (run?.started) setOpen(run, sharing === true && !paused);

    const wanted = kept !== null && run?.started && editor.owner ? kept : null;
    if (wait !== null && wait.id === wanted?.id && wait.paused === paused) return;
    // Lines of another connection are not left on show, nor is its version told to the server.
    if (wait !== null && wait.id !== wanted?.id) clear();
    const problem = wait !== null && wait.id === wanted?.id ? wait.problem : null;
    wait?.stop.abort();
    wait = null;
    if (wanted === null) {
      told = null;
      return;
    }
    wait = { id: wanted.id, paused, stop: new AbortController(), misses: 0, problem };
    waiting(wait).catch(report);
  }

  function known({ id, paused, sharing }: Saved): Pick<Saved, "paused" | "sharing"> {
    return { paused: paused || diffs > 0 || id === pausing, sharing: told?.id === id ? told.sharing : sharing };
  }

  /** `next` is what the file holds now. */
  function know(next: Saved | null): void {
    saved = next;
    // Stored, or gone with its connection: connecting anew ends a pause.
    if (next !== null && (next.id !== pausing || next.paused)) pausing = null;
    sync();
  }

  function setOpen(mine: NonNullable<typeof run>, open: boolean): void {
    if (mine.open === open) return;
    mine.open = open;
    // What was selected before the editor closed is asked for again, and never shown from memory.
    clear();
    // The editor tries again by itself, and `status` says what is wrong.
    editor.setOpen(open).catch(unforeseen);
  }

  function join(): void {
    const mine = { started: false, open: false };
    run = mine;
    editor.start().then(
      () => {
        if (run !== mine) return;
        mine.started = true;
        sync();
      },
      (e) => {
        unforeseen(e);
        // The next look starts it again.
        if (run === mine) run = null;
      },
    );
  }

  function leave(): void {
    if (run === null) return;
    run = null;
    clear();
    editor.stop().catch(unforeseen);
  }

  function unforeseen(e: unknown): void {
    if (!(e instanceof HomeError)) report(e);
  }

  /**
   * Pauses the connection in the file, as another session may have connected again since the last look. One made
   * after this read has another `id` and is not paused.
   */
  async function pause(): Promise<void> {
    const mine = ++begun;
    let id = saved?.id ?? null;
    let read: Saved | null | undefined;
    try {
      read = await home.read();
      id = read?.id ?? null;
    } catch (e) {
      unforeseen(e);
    }
    diffs--;
    pausing = id;
    if (read !== undefined && mine > latest) {
      latest = mine;
      know(read);
    } else sync();
    store();
  }

  /** Asks git, one at a time; a failure is asked about again at the next look. */
  function find(): void {
    if (finding) return;
    finding = true;
    looked = performance.now();
    readRepos()
      .then(
        (list) => {
          repos = list;
          found = list.length > 0 ? "some" : "none";
          sync();
        },
        (e) => {
          found = "failed";
          if (!(e instanceof GitFailed)) report(e);
        },
      )
      .catch(report)
      .finally(() => {
        finding = false;
      });
  }

  const lookNow = () => void look().catch(report);

  async function look(): Promise<void> {
    const mine = ++begun;
    let read: Saved | null = null;
    try {
      read = await home.read();
    } catch (e) {
      // Whether it is paused cannot be known: nothing is shared.
      unforeseen(e);
    }
    if (signal.aborted || mine < latest) return;
    latest = mine;
    know(read);
    follow?.(refused === null ? (saved?.server ?? null) : null);
  }

  /**
   * Puts what is known of the kept connection into the file, one store at a time: a pause that fails is tried
   * again at the next look, sharing at the next answer. What is known is of one connection's `id`: once the
   * person has connected again nothing of before is written.
   */
  function store(): void {
    if (storing !== null) return;
    storing = home
      .change((now) => {
        if (now === null) return now;
        const { sharing } = known(now);
        // Not a pause whose connection is still being read: this may be a later one.
        const paused = now.paused || now.id === pausing;
        return paused === now.paused && sharing === now.sharing ? now : { ...now, paused, sharing };
      })
      .then((kept) => {
        // Reads begun before this may be older than it.
        latest = ++begun;
        if (!signal.aborted) know(kept);
        // A diff that came after the file was written.
        return kept !== null && pausing !== null;
      })
      .catch(unforeseen)
      .then((again) => {
        storing = null;
        if (again && !signal.aborted) store();
      });
  }

  async function waiting(mine: Wait): Promise<void> {
    while (!mine.stop.signal.aborted) {
      let pause: number;
      try {
        pause = await once(mine);
      } catch (e) {
        if (mine.stop.signal.aborted) return;
        if (e instanceof NotConnected) {
          // The connection may still be in the file, when the server gave new tokens and did not take them.
          refused = { id: mine.id, until: performance.now() + REFUSED_MS, problem: sentence(e.message) };
          sync();
          lookNow();
          return;
        }
        const foreseen = e instanceof ConnectionError || e instanceof HomeError;
        if (!foreseen) report(e);
        pause = missed(mine, foreseen ? e.message : `the plugin failed (${kindOf(e)})`);
      }
      if (pause > 0) await sleep(pause, mine.stop.signal);
    }
  }

  /** One wait at the server; how long to pause after it. */
  async function once(mine: Wait): Promise<number> {
    // After a failed wait the server is asked for what it has now, which it answers at once (no version of its
    // is empty): a wait that tells the version shown is held for 25 s, and `problem` would say for as long that
    // nothing arrives. What is shown stays, and is shown anew only when the answer has another version.
    const body = { repos, seen: mine.problem === null ? seen : "", paused: mine.paused };
    const res = await connection.post(PATH, body, mine.stop.signal, WAIT_MS);
    if (!res.ok) {
      await res.body?.cancel();
      if (mine.stop.signal.aborted) return 0;
      return missed(mine, `${serverOf()} answered ${res.status}`, res.status === 429 ? retryAfter(res) : null);
    }
    const answer = await answerOf(res);
    if (mine.stop.signal.aborted) return 0;
    if (answer === null) return missed(mine, `${serverOf()} gave no whole answer`);
    // What another session changed meanwhile comes first: it ends this wait, and the answer is dropped.
    await look();
    if (mine.stop.signal.aborted) return 0;
    mine.misses = 0;
    mine.problem = null;
    heard = Date.now();
    told = { id: mine.id, sharing: answer.sharing };
    sync();
    if (mine.stop.signal.aborted) return 0;
    if (answer.version !== seen) {
      seen = answer.version;
      if (run?.open) editor.show(answer.selection);
    }
    if (saved?.sharing !== answer.sharing) store();
    if (saved !== null) answered?.(saved.server);
    return rest();
  }

  const serverOf = () => saved?.server ?? "Reviewsmith";

  /** How long to pause before the next wait, so that no server can keep the program busy. */
  function rest(): number {
    const now = performance.now();
    quick = Math.min(QUICK, quick + (now - counted) / REST_MS) - 1;
    counted = now;
    return Math.max(0, -quick * REST_MS);
  }

  /** A wait that brought no answer, and why; how long to pause, `asked` when the server said so. */
  function missed(mine: Wait, why: string, asked: number | null = null): number {
    mine.problem = sentence(why);
    const pause = asked ?? (PAUSES_MS[Math.min(mine.misses, PAUSES_MS.length - 1)] as number);
    mine.misses++;
    // Nothing would be heard of a deselection.
    if (mine.misses >= MISSES || pause > (PAUSES_MS.at(-1) as number)) clear();
    return pause;
  }

  async function runs(): Promise<void> {
    const ended = new Promise<void>((resolve) => {
      if (signal.aborted) resolve();
      else signal.addEventListener("abort", () => resolve(), { once: true });
    });
    lookNow();
    find();
    const timer = setInterval(() => {
      // After a sleep, or a network that went without a word. Either way round: a clock can be set back.
      if (Math.abs(Date.now() - heard) > HEARD_MS) clear();
      if (pausing !== null) store();
      if (found === "failed" || (found === "none" && performance.now() - looked >= NONE_MS)) find();
      lookNow();
    }, LOOK_MS);
    await ended;
    clearInterval(timer);
    wait?.stop.abort();
    const over = new AbortController();
    const last = Promise.race([pauses.then(() => storing), sleep(LAST_STORE_MS, over.signal)]);
    await Promise.all([editor.stop().catch(unforeseen), last]);
    over.abort();
  }

  return {
    onDiff: () => {
      diffs++;
      sync();
      pauses = Promise.all([pauses, pause().catch(report)]);
    },
    onOwner: () => {
      sync();
      // The owner before may have paused since the last look.
      lookNow();
    },
    known,
    get repos() {
      return found;
    },
    get problem() {
      return refused?.problem ?? wait?.problem ?? null;
    },
    done: runs(),
  };
}

/** What an error is called, when that can be shown. */
function kindOf(e: unknown): string {
  const { code, name } = (e ?? {}) as { code?: unknown; name?: unknown };
  const kind = [code, name].find((word) => typeof word === "string" && /^\w+$/.test(word));
  return kind === undefined ? "unknown" : String(kind);
}

/** `words` without a full stop at their end: they stand inside a line of `status`. */
const sentence = (words: string) => words.replace(/\.$/, "");

/** What the server answered; null when it is no answer of this route's. */
async function answerOf(res: Response): Promise<Answer | null> {
  let text: string;
  let read: unknown;
  try {
    text = await res.text();
    read = JSON.parse(text);
  } catch {
    // Broken off, out of time, or no JSON.
    return null;
  }
  const { version, selection, sharing } = (read ?? {}) as Record<string, unknown>;
  if (typeof version !== "string" || version.length > MAX_VERSION || typeof sharing !== "boolean") return null;
  if (selection === null) return { version, selection, sharing };
  const { label, from, to, text: lines } = (selection ?? {}) as Record<string, unknown>;
  if (typeof label !== "string" || typeof lines !== "string") return null;
  if (!Number.isInteger(from) || !Number.isInteger(to)) return null;
  return { version, selection: { label, from: from as number, to: to as number, text: lines }, sharing };
}

/** How long a 429 asks to wait, in seconds or as a date; the longest of our own pauses when it does not say. */
function retryAfter(res: Response): number {
  const header = res.headers.get("Retry-After")?.trim() ?? "";
  const ms = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now();
  if (Number.isNaN(ms)) return PAUSES_MS.at(-1) as number;
  return Math.min(Math.max(ms, PAUSES_MS[0] as number), MAX_PAUSE_MS);
}

/** `ms` pass, or `signal` aborts. */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done);
  });
}
